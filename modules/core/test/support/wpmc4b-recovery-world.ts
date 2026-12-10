import type pg from "pg";
import { signRecoveryApproval, type RecoveryApprovalPayload, type SignedRecoveryApproval } from "@jarvis/contracts";
import { DeviceTrustService, EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryAdminService, RecoveryNotifier, RecoveryService, type RecoveryServiceOptions } from "@jarvis/core";
import { FakeIdentityRecoveryPort, FakeRecoverySecretReader, FakeRecoveryTransport, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import type { Fixtures, Mc3Db, Org } from "./wpmc3-fix1-db.ts";
import { newSigningCast, type Mc4aHelpers, type SigningCast } from "./wpmc4a-db.ts";
import { addActiveContact, shiftRecovery } from "./wpmc4b-db.ts";

/**
 * WP-MC4b: en komplett verden for recovery-testene (admin, kontakter, succession): én organisasjon med subjekt, org-eier (med en signerende enhet), runtime-tjeneste og admin-tjeneste mot SAMME database, falske transporter og en
 * Telegram-plattformkanal. Alt sammensettes ved kjøring (ingen bokstavelige hemmeligheter). Kun testhjelper.
 */
export const PLATFORM_CHAT = "910000111";
export const SUBJECT_CHAT = "920000222";
export const OWNER_CHAT = "930000333";
export const CONTACT_PATH = "/recovery/contacts";
export const BOT_CREDENTIAL = `${"7".repeat(9)}:${"Qz".repeat(16)}`;
export const channelEnv = (): Record<string, string> => ({ JARVIS_SECEVENTS_CHANNEL: "telegram", JARVIS_SECEVENTS_RECIPIENT: PLATFORM_CHAT, JARVIS_SECEVENTS_CREDENTIAL: BOT_CREDENTIAL });

export interface RecoveryWorld {
  cast: SigningCast;
  owner: SigningCast;
  ownerDevice: string;
  org: Org;
  sink: RecordingRecoverySignalSink;
  adminSink: RecordingRecoverySignalSink;
  transport: FakeRecoveryTransport;
  secrets: FakeRecoverySecretReader;
  idp: FakeIdentityRecoveryPort;
  service: RecoveryService;
  admin: RecoveryAdminService;
  trust: DeviceTrustService;
  clock: { ms: number | null };
}

export interface RecoveryWorldOptions {
  subjectContact?: boolean;
  ownerContact?: boolean;
  coolingOffS?: number | null;
  service?: Partial<RecoveryServiceOptions>;
}

export function recoveryWorldFactory(db: Mc3Db, fx: Fixtures, h: Mc4aHelpers, adminPool: pg.Pool, appPool: pg.Pool) {
  return async function recoveryWorld(opts: RecoveryWorldOptions = {}): Promise<RecoveryWorld> {
    const cast = await newSigningCast(db, "mc4brw");
    const owner = await newSigningCast(db, "mc4brw");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: null } });
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, org_roles) VALUES ($1, $2, 'owner', 'active', ARRAY['owner']::text[])", [owner.person, org.tenant]);
    await adminPool.query("UPDATE organizations SET owner_person_id = $2 WHERE tenant_id = $1", [org.tenant, owner.person]);
    const ownerDevice = await h.addDevice(owner, org, { pem: owner.pem, deviceKind: "iphone" });
    const secrets = new FakeRecoverySecretReader();
    if (opts.subjectContact !== false) {
      await addActiveContact(db, org.tenant, cast.person, "telegram", CONTACT_PATH, "SUBJECT_CHAT");
      secrets.set(CONTACT_PATH, "SUBJECT_CHAT", SUBJECT_CHAT);
    }
    if (opts.ownerContact !== false) {
      await addActiveContact(db, org.tenant, owner.person, "telegram", CONTACT_PATH, "OWNER_CHAT");
      secrets.set(CONTACT_PATH, "OWNER_CHAT", OWNER_CHAT);
    }
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const transport = new FakeRecoveryTransport();
    const sink = new RecordingRecoverySignalSink();
    const adminSink = new RecordingRecoverySignalSink();
    const trust = new DeviceTrustService(appPool, { mode: "enforce" });
    const clock: { ms: number | null } = { ms: null };
    const service = new RecoveryService({
      pool: appPool, notifier: new RecoveryNotifier({ channel, transports: { telegram: transport } }), contacts: new PgRecoveryContactSource({ pool: appPool, channel, secrets }), trustSignals: trust, signals: sink,
      coolingOffS: opts.coolingOffS ?? null, clock: () => clock.ms as number, ...(opts.service ?? {})
    });
    const idp = new FakeIdentityRecoveryPort();
    const admin = new RecoveryAdminService({ adminPool, runtime: service, identity: idp, signals: adminSink });
    return { cast, owner, ownerDevice, org, sink, adminSink, transport, secrets, idp, service, admin, trust, clock };
  };
}

/** Starter en recovery og bringer den til `awaiting_approval` (nedkjølingen flyttes bakover; `tick` av databasens klokke). */
export async function toAwaitingApproval(db: Mc3Db, w: RecoveryWorld, kind: "lost_device" | "new_passkey" | "account_recovery" = "lost_device"): Promise<string> {
  const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind, via: "authenticated_session", source: `sess-${w.org.session}` });
  if (!out.ok || out.state !== "cooling_off") throw new Error(`forventet cooling_off: ${JSON.stringify(out)}`);
  await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_401);
  await w.service.tick();
  return out.recovery_id;
}

/** Et signert eier-godkjenning for en recovery (feltene kan overstyres; standard: eierens enhet, `approve`, gyldig i 5 minutter). */
export function ownerApproval(w: RecoveryWorld, recoveryId: string, patch: Partial<RecoveryApprovalPayload> = {}, key = w.owner.privateKey, nowMs = Date.now()): SignedRecoveryApproval {
  const payload: RecoveryApprovalPayload = {
    contract_version: 1, tenant_id: w.org.tenant, recovery_id: recoveryId, subject_person_id: w.cast.person, kind: "lost_device", approver_person_id: w.owner.person, approver_kind: "org_owner",
    approving_device_id: w.ownerDevice, decision: "approve", nonce: `nonce-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`,
    issued_at: new Date(nowMs - 1_000).toISOString(), expires_at: new Date(nowMs + 300_000).toISOString(), ...patch
  };
  return signRecoveryApproval(key, payload);
}
