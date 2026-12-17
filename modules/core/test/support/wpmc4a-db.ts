import { generateKeyPairSync, type KeyObject } from "node:crypto";
import type pg from "pg";
import { signDeviceProof } from "@jarvis/contracts";
import { fingerprintPem, type DeviceService } from "@jarvis/core";
import type { Cast, Mc3Db, Org } from "./wpmc3-fix1-db.ts";
import { pemOf } from "./wpmc3-fix1-db.ts";

/** En person med en nøkkel testen KAN signere med (MC-3-selens `Cast` beholder bare den offentlige nøkkelen). `addOrg(cast)` bruker `cast.pem` som enhetens nøkkel. */
export interface SigningCast extends Cast {
  readonly privateKey: KeyObject;
}

let signingSeq = 0;
export async function newSigningCast(db: Mc3Db, prefix: string): Promise<SigningCast> {
  signingSeq += 1;
  const person = `p-${prefix}-s${signingSeq}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const k = generateKeyPairSync("ed25519");
  const pem = pemOf(k);
  return { person, pem, fingerprint: fingerprintPem(pem), orgs: [], privateKey: k.privateKey };
}

/**
 * Enhetsbeviset (utfordring + signatur) en klient sender til `ChannelSessionAuthority`/`VoiceSessionAuthority`: samme form som i S1-testene. WP-SECFIX2 (F1-5): beviset er bundet til formålet; `session` (standard) for kanalautoriteten, `voice_session` for taleautoriteten.
 */
export function deviceProofFor(
  devices: DeviceService, cast: SigningCast, tenant: string, deviceId: string, memorySpace: "business" | "personal" = "business", purpose: "session" | "voice_session" = "session"
) {
  const challenge = devices.issueChallenge(deviceId, purpose);
  return {
    person_id: cast.person, tenant_id: tenant, device_id: deviceId, memory_space: memorySpace,
    device_proof: { challenge, signature: signDeviceProof(cast.privateKey, { purpose, challenge }) }
  };
}

/**
 * WP-MC4a: små hjelpere oppå MC-3-selen (`wpmc3-fix1-db.ts`) for device trust-testene: flere enheter pr person, direkte lesing av tilstand/historikk/revisjon som admin, og en tilbakekalling gjennom den ELDRE SQL-en (som `revokeDeviceKeyOn`).
 * Alt er sammensatt ved kjøring; ingen faste verdier som ligner hemmeligheter. Kun testhjelper.
 */
export interface TrustRow {
  trust_state: string;
  trust_state_source: string;
  trust_reason_code: string;
  trust_changed_by: string | null;
  trust_changed_at: Date | null;
  revoked_at: Date | null;
}

export interface TrustEvent {
  event_id: string;
  device_id: string;
  from_state: string | null;
  to_state: string;
  source: string;
  reason_code: string;
  actor_ref: string;
  correlation: string | null;
}

export function mc4aHelpers(db: Mc3Db, prefix: string) {
  const { admin } = db;
  let seq = 0;
  const next = (): number => {
    seq += 1;
    return seq;
  };

  /** En ekstra enhet for personen i en organisasjon (egen nøkkel som standard), skrevet med ELDRE kolonner (akkurat det eldre kode skriver). */
  async function addDevice(cast: Cast, org: Org, opts: { pem?: string; revoked?: boolean; keyless?: boolean; deviceKind?: string } = {}): Promise<string> {
    const id = `d-${prefix}-x${next()}`;
    const pem = opts.keyless === true ? null : opts.pem ?? pemOf(generateKeyPairSync("ed25519"));
    const revokedAt = opts.revoked === true ? "now()" : "NULL";
    if (opts.deviceKind === undefined) {
      await admin.query(`INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at) VALUES ($1, $2, $3, 'web', $4, ${revokedAt})`, [id, org.tenant, cast.person, pem]);
    } else {
      await admin.query(
        `INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, revoked_at, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, ${revokedAt}, $5, 'trusted_provisioning')`,
        [id, org.tenant, cast.person, pem, opts.deviceKind]
      );
    }
    return id;
  }

  const row = async (deviceId: string): Promise<TrustRow> =>
    (await admin.query("SELECT trust_state, trust_state_source, trust_reason_code, trust_changed_by, trust_changed_at, revoked_at FROM devices WHERE device_id = $1", [deviceId])).rows[0] as TrustRow;

  const state = async (deviceId: string): Promise<string> => (await row(deviceId)).trust_state;

  const events = async (deviceId: string): Promise<TrustEvent[]> =>
    (await admin.query("SELECT event_id, device_id, from_state, to_state, source, reason_code, actor_ref, correlation FROM device_trust_events WHERE device_id = $1 ORDER BY event_id", [deviceId])).rows as TrustEvent[];

  const audits = async (tenant: string, type: string, deviceId?: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; device_id: string | null }>> =>
    (await admin.query(
      `SELECT decision, reason, payload, person_id, device_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ${deviceId === undefined ? "" : "AND device_id = $3"} ORDER BY audit_id`,
      deviceId === undefined ? [tenant, type] : [tenant, type, deviceId]
    )).rows as Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; device_id: string | null }>;

  /** Eier-nedgradering som admin (omgår tjenesten; setter tillatelsen databasevakten krever), for å sette opp en tilstand i en test. */
  async function forceState(deviceId: string, to: "trusted" | "limited", source: "owner" | "posture_policy" | "signal", reason: string, actor: string | null = source === "owner" ? "person:test" : null): Promise<void> {
    const client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.device_trust_change', 'on', true)");
      await client.query("UPDATE devices SET trust_state = $2, trust_state_source = $3, trust_reason_code = $4, trust_changed_by = $5 WHERE device_id = $1", [deviceId, to, source, reason, actor]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Tilbakekaller nøkkelen gjennom den ELDRE SQL-en (kun `revoked_at`/`revoked_reason`), som `DeviceService.revokeDeviceKeyOn`; databasevakten synkroniserer `trust_state`. */
  async function revokeLegacy(deviceId: string, reason = "test"): Promise<void> {
    await admin.query("UPDATE devices SET revoked_at = now(), revoked_reason = $2, public_key_pem = NULL WHERE device_id = $1 AND revoked_at IS NULL", [deviceId, reason]);
  }

  const fingerprintFor = (pem: string): string => fingerprintPem(pem);

  async function posture(tenant: string, deviceId: string): Promise<Array<{ evidence_kind: string; value: string; source: string; observed_ms: number; expires_ms: number }>> {
    return (await admin.query(
      `SELECT evidence_kind, value, source, (EXTRACT(EPOCH FROM observed_at) * 1000)::bigint::float8 AS observed_ms, (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint::float8 AS expires_ms
         FROM device_posture_evidence WHERE tenant_id = $1 AND device_id = $2 ORDER BY evidence_kind, source`,
      [tenant, deviceId]
    )).rows as Array<{ evidence_kind: string; value: string; source: string; observed_ms: number; expires_ms: number }>;
  }

  /** Verifiserer at historikkens kjede er ubrutt: første rad har `from_state` null, hver rad starter der forrige endte, og siste rad er enhetens nåværende tilstand. */
  async function expectConsistentChain(deviceId: string): Promise<TrustEvent[]> {
    const chain = await events(deviceId);
    // En ny enhet har ingen rad før den endres første gang (starter som `trusted`); en bakfylt enhet har en første rad med `from_state` NULL.
    let previous: string | null = "trusted";
    let first = true;
    for (const event of chain) {
      const startsHere = first && event.from_state === null;
      if (!startsHere && event.from_state !== previous) throw new Error(`event_chain_broken:${deviceId}:${event.event_id}`);
      previous = event.to_state;
      first = false;
    }
    const current = await state(deviceId);
    if (previous !== current) throw new Error(`event_chain_end_mismatch:${deviceId}`);
    return chain;
  }

  return { addDevice, row, state, events, audits, forceState, revokeLegacy, fingerprintFor, posture, expectConsistentChain, next };
}

export type Mc4aHelpers = ReturnType<typeof mc4aHelpers>;

/** Kjører `fn` på en tenant-transaksjon som runtime-rollen (RLS), og ruller tilbake til slutt: for å se hva en ELLER FLERE setninger i samme transaksjon ser. */
export async function inRolledBackTenantTx<T>(pool: pg.Pool, tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}
