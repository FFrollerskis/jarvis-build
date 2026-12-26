import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { STEP_UP_DEVICE_KINDS, type DeviceProofPurpose } from "@jarvis/contracts";
import {
  CHALLENGE_TTL_MS, ChannelSessionAuthority, DeviceEnrollmentService, DeviceService, IdentityService, SessionGrantService, SessionService, VoiceSessionAuthority,
  createEnrollmentTicket, createPool, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SECFIX2 (fiksrunde 1, F7): UAVHENGIG tabelltest av enhetsbeviset. Signeringen under er skrevet HER fra formatspesifikasjonen (ikke via `signDeviceProof`/`buildDeviceProofMessage`), slik at tjeneren sjekkes mot en annen
 * implementasjon av formatet enn den den selv bruker. Ekte embedded Postgres, ekte RLS (app-rolle), ekte Ed25519.
 *   M1  utstedt formål x signert formål x forbruker (27), og replay mot alle tre forbrukere
 *   M2  enkeltavvik fra den lovlige veien for hver forbruker, alle like ugjennomsiktige
 *   E1  (autoriserende enhet x målrad x modus) uttømmende: et enhetsbevis oppretter kun en NY rad; enhver eksisterende rad krever billett
 *   E1T billettveien (bundet/ubundet/annen enhet) uendret
 *   REV revisjonen av avslag, verifyChallenge fail-closed, personbinding mot alle tre forbrukere
 *   CNT countUnreviewedStepUpDevices mot ekte DB, inkl. rader uten de nye revisjonsfeltene
 *   RACE samtidighet (inkludert en deterministisk TOCTOU for regel E1)
 */
const T1 = "tenant-im1";
const T2 = "tenant-im2";
const P1 = "person-im1";
const P2 = "person-im2";
const SPACE = "personal";
type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const PURPOSES: DeviceProofPurpose[] = ["session", "voice_session", "enroll"];

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let devices: DeviceService;
let channelAuthority: ChannelSessionAuthority;
let voiceAuthority: VoiceSessionAuthority;
const enrollers: Record<string, DeviceEnrollmentService> = {};
let counter = 0;
const fresh = (p: string): string => `${p}-${++counter}`;
const newKey = (): KeyPair => generateKeyPairSync("ed25519") as unknown as KeyPair;
const pemOf = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();
const derDigest = (k: { publicKey: KeyObject }): string => createHash("sha256").update(k.publicKey.export({ type: "spki", format: "der" })).digest("hex");
const fpOf = (pem: string): string => createHash("sha256").update(pem, "utf8").digest("hex");

/** Meldingsformatet slik spesifikasjonen sier det (skrevet uavhengig av byggerens kode). */
const message = (purpose: string, challenge: string, digest?: string): string => ["jarvis.device-proof.v1", purpose, challenge, ...(digest === undefined ? [] : [digest])].join("\n");
const signMsg = (k: KeyPair, msg: string): string => nodeSign(null, Buffer.from(msg, "utf8"), k.privateKey).toString("base64");

interface Opts { person?: string; tenant?: string; keyless?: boolean; source?: string; revoked?: boolean }
async function mkDevice(id: string, kind = "web_browser", o: Opts = {}): Promise<KeyPair> {
  const k = newKey();
  await adminPool.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [id, o.tenant ?? T1, o.person ?? P1, `label-${kind}`, o.keyless === true ? null : pemOf(k), kind, kind === "legacy_unknown" ? "unclassified" : (o.source ?? "trusted_provisioning")]
  );
  if (o.revoked === true) {
    await adminPool.query("UPDATE devices SET revoked_at = now(), revoked_key_fingerprint = $2, revoked_reason = 'test', public_key_pem = NULL WHERE device_id = $1", [id, fpOf(pemOf(k))]);
  }
  return k;
}
type Row = { key: string | null; revoked: boolean; kind: string; source: string };
const rowOf = async (id: string): Promise<Row | null> => {
  const r = await adminPool.query("SELECT public_key_pem, revoked_at, device_kind, device_kind_source FROM devices WHERE device_id = $1", [id]);
  return r.rowCount === 0 ? null : { key: (r.rows[0].public_key_pem as string | null)?.trim() ?? null, revoked: r.rows[0].revoked_at !== null, kind: r.rows[0].device_kind, source: r.rows[0].device_kind_source };
};
const auditRows = async (id: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown> }>> =>
  (await adminPool.query("SELECT decision, reason, payload FROM audit_events WHERE device_id = $1 AND type = $2 ORDER BY audit_id", [id, type])).rows;
const changed = (a: Row | null, b: Row | null): boolean => JSON.stringify(a) !== JSON.stringify(b);

type Proof = { challenge: string; signature: string };
const evidence = (deviceId: string, proof: Proof, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ person_id: P1, tenant_id: T1, device_id: deviceId, memory_space: SPACE, device_proof: proof, ...over });

/** Presenterer et bevis for en forbruker; returnerer «OK» eller «FAIL:<reason>». */
async function present(consumer: DeviceProofPurpose, deviceId: string, proof: Proof, o: { evidenceOver?: Record<string, unknown>; newKey?: KeyPair; mode?: string; targetId?: string } = {}): Promise<string> {
  if (consumer === "session") {
    const r = await channelAuthority.authorize("web", evidence(deviceId, proof, o.evidenceOver));
    return r.ok ? "OK" : `FAIL:${r.reason}`;
  }
  if (consumer === "voice_session") {
    const r = await voiceAuthority.authorize(evidence(deviceId, proof, o.evidenceOver));
    return r.ok ? "OK" : `FAIL:${r.reason}`;
  }
  const key = o.newKey ?? newKey();
  const over = o.evidenceOver ?? {};
  const r = await (enrollers[o.mode ?? "observe"] as DeviceEnrollmentService).enroll({
    tenant_id: (over["tenant_id"] as string | undefined) ?? T1, person_id: (over["person_id"] as string | undefined) ?? P1,
    device: { device_id: o.targetId ?? fresh("im-new"), public_key_pem: pemOf(key) },
    enrollment: { kind: "device_proof", authorizing_device_id: (over["device_id"] as string | undefined) ?? deviceId, ...proof }
  });
  return r.ok ? "OK" : `FAIL:${r.reason}`;
}
const OPAQUE: Record<DeviceProofPurpose, string> = { session: "FAIL:device_proof_invalid", voice_session: "FAIL:device_proof_invalid", enroll: "FAIL:authorizing_device_proof_invalid" };
const failuresByConsumer: Record<string, Set<string>> = { session: new Set(), voice_session: new Set(), enroll: new Set() };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-im-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 8 });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_im LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_im");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T1}','IM1','person'), ('${T2}','IM2','person');
    INSERT INTO people (person_id, display_name) VALUES ('${P1}','IM P1'), ('${P2}','IM P2');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${P1}','${T1}'), ('${P2}','${T1}'), ('${P2}','${T2}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-im1','${T1}','${SPACE}'), ('sp-im2','${T2}','${SPACE}');`);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_im", password: "pw2" });
  devices = new DeviceService(appPool);
  const grants = new SessionGrantService(appPool);
  enrollers["plain"] = new DeviceEnrollmentService({ pool: appPool, devices, grants });
  enrollers["observe"] = new DeviceEnrollmentService({ pool: appPool, devices, grants, channelBindingMode: "observe" });
  enrollers["enforce"] = new DeviceEnrollmentService({ pool: appPool, devices, grants, channelBindingMode: "enforce" });
  const deps = { pool: appPool, devices, sessions: new SessionService(appPool), identity: new IdentityService(appPool), grants };
  channelAuthority = new ChannelSessionAuthority(deps);
  voiceAuthority = new VoiceSessionAuthority(deps);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("M1: utstedt x signert x forbruker (27): kun (p,p,p) lykkes; replay mot alle tre avslås", () => {
  for (const issued of PURPOSES) for (const signed of PURPOSES) for (const consumer of PURPOSES) {
    it(`issued=${issued} signed=${signed} consumer=${consumer}`, async () => {
      const id = fresh("im-m1");
      const k = await mkDevice(id);
      const nk = newKey();
      const challenge = devices.issueChallenge(id, issued);
      const proof = { challenge, signature: signMsg(k, message(signed, challenge, signed === "enroll" ? derDigest(nk) : undefined)) };
      const outcome = await present(consumer, id, proof, { newKey: nk });
      const legal = issued === signed && signed === consumer;
      expect(outcome === "OK", `${issued}/${signed}/${consumer}: ${outcome}`).toBe(legal);
      if (!legal) {
        expect(outcome).toBe(OPAQUE[consumer]);
        failuresByConsumer[consumer]?.add(outcome);
      }
      for (const again of PURPOSES) expect(await present(again, id, proof, { newKey: nk }), `replay ${again}`).toBe(OPAQUE[again]);
    }, 60_000);
  }
});

describe("M2: enkeltavvik fra den lovlige veien (per forbruker): alle avslag er like ugjennomsiktige", () => {
  for (const consumer of PURPOSES) {
    const digestFor = (nk: KeyPair): string | undefined => (consumer === "enroll" ? derDigest(nk) : undefined);
    const legal = async (id: string, k: KeyPair, nk: KeyPair): Promise<Proof> => {
      const challenge = devices.issueChallenge(id, consumer);
      return { challenge, signature: signMsg(k, message(consumer, challenge, digestFor(nk))) };
    };
    it(`${consumer}: kontroll: den lovlige veien gir OK`, async () => {
      const id = fresh("im-m2c"); const k = await mkDevice(id); const nk = newKey();
      expect(await present(consumer, id, await legal(id, k, nk), { newKey: nk })).toBe("OK");
    });
    const deviations: Array<[string, (id: string, k: KeyPair, nk: KeyPair) => Promise<string>]> = [
      ["challenge utstedt for A, bevis presentert for B (B har gyldig nøkkel, signert av B)", async (id, _k, nk) => {
        const bId = fresh("im-m2b"); const bk = await mkDevice(bId);
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, bId, { challenge, signature: signMsg(bk, message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["challenge utstedt for A, bevis presentert for B (signert av A)", async (id, k, nk) => {
        const bId = fresh("im-m2b"); await mkDevice(bId);
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, bId, { challenge, signature: signMsg(k, message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["riktig enhet, signert av en ANNEN enhets nøkkel", async (id, _k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge, signature: signMsg(newKey(), message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["annen person (medlem av samme tenant) påstås", async (id, k, nk) => present(consumer, id, await legal(id, k, nk), { newKey: nk, evidenceOver: { person_id: P2 } })],
      ["annen tenant påstås (T2) med en person som er medlem der", async (id, k, nk) => present(consumer, id, await legal(id, k, nk), { newKey: nk, evidenceOver: { person_id: P2, tenant_id: T2 } })],
      ["annen tenant påstås (T2) med riktig person", async (id, k, nk) => present(consumer, id, await legal(id, k, nk), { newKey: nk, evidenceOver: { tenant_id: T2 } })],
      ["signatur over den rå challenge-strengen (gammelt format)", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge, signature: nodeSign(null, Buffer.from(challenge, "utf8"), k.privateKey).toString("base64") }, { newKey: nk });
      }],
      ["signatur over melding med feil domene (v2)", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        const m = ["jarvis.device-proof.v2", consumer, challenge, ...(digestFor(nk) ? [digestFor(nk) as string] : [])].join("\n");
        return present(consumer, id, { challenge, signature: signMsg(k, m) }, { newKey: nk });
      }],
      ["signatur med avsluttende linjeskift", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge, signature: signMsg(k, `${message(consumer, challenge, digestFor(nk))}\n`) }, { newKey: nk });
      }],
      ["signatur med CRLF", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, digestFor(nk)).replace(/\n/g, "\r\n")) }, { newKey: nk });
      }],
      ["manglende/tom signatur (skjemaavvisning FØR beviset vurderes)", async (id, _k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        const r = await present(consumer, id, { challenge, signature: "" }, { newKey: nk });
        expect(r).toBe(consumer === "enroll" ? "FAIL:malformed_request" : "FAIL:malformed_evidence");
        return OPAQUE[consumer]; // skal ikke telle med i ugjennomsiktighetsmengden
      }],
      ["signatur av null bytes (64 stk)", async (id, _k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge, signature: Buffer.alloc(64).toString("base64") }, { newKey: nk });
      }],
      ["ukjent challenge", async (id, k, nk) => present(consumer, id, { challenge: "chal-00000000-0000-4000-8000-000000000000", signature: signMsg(k, message(consumer, "chal-00000000-0000-4000-8000-000000000000", digestFor(nk))) }, { newKey: nk })],
      ["challenge med store bokstaver (case-variant)", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer).toUpperCase();
        return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["challenge med etterfølgende blank", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        return present(consumer, id, { challenge: `${challenge} `, signature: signMsg(k, message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["feil signatur FØRST (brenner challengen), riktig etterpå", async (id, k, nk) => {
        const challenge = devices.issueChallenge(id, consumer);
        expect(await present(consumer, id, { challenge, signature: signMsg(k, "feil") }, { newKey: nk })).toBe(OPAQUE[consumer]);
        return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, digestFor(nk))) }, { newKey: nk });
      }],
      ["replay etter vellykket bruk", async (id, k, nk) => {
        const proof = await legal(id, k, nk);
        expect(await present(consumer, id, proof, { newKey: nk })).toBe("OK");
        return present(consumer, id, proof, { newKey: nk });
      }],
      ["utløpt (levetiden pluss ett sekund)", async (id, k, nk) => {
        const proof = await legal(id, k, nk);
        const real = Date.now();
        const spy = vi.spyOn(Date, "now").mockImplementation(() => real + CHALLENGE_TTL_MS + 1000);
        try { return await present(consumer, id, proof, { newKey: nk }); } finally { spy.mockRestore(); }
      }],
      ["enheten tilbakekalt etter utstedelse", async (id, k, nk) => {
        const proof = await legal(id, k, nk);
        await adminPool.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL, revoked_reason = 'test', revoked_key_fingerprint = 'x' WHERE device_id = $1", [id]);
        return present(consumer, id, proof, { newKey: nk });
      }],
      ["nøkkelen rotert etter utstedelse (gammel nøkkel signerer)", async (id, k, nk) => {
        const proof = await legal(id, k, nk);
        await adminPool.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [id, pemOf(newKey())]);
        return present(consumer, id, proof, { newKey: nk });
      }]
    ];
    if (consumer === "enroll") {
      deviations.push(
        ["feil avtrykk signert (avtrykket til en ANNEN nøkkel)", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, derDigest(newKey()))) }, { newKey: nk });
        }],
        ["manglende avtrykk i signert melding (3 linjer)", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge)) }, { newKey: nk });
        }],
        ["avtrykk av PEM-tekst i stedet for SPKI DER", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, fpOf(pemOf(nk)))) }, { newKey: nk });
        }],
        ["avtrykk med store bokstaver", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, derDigest(nk).toUpperCase())) }, { newKey: nk });
        }],
        ["bevis for nøkkel X, forespørsel innrullerer nøkkel Y", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, derDigest(nk))) }, { newKey: newKey() });
        }]
      );
    } else {
      deviations.push(
        ["signert melding har et 4. linje-avtrykk (ekstra)", async (id, k, nk) => {
          const challenge = devices.issueChallenge(id, consumer);
          return present(consumer, id, { challenge, signature: signMsg(k, message(consumer, challenge, derDigest(nk))) }, { newKey: nk });
        }]
      );
    }
    for (const [name, run] of deviations) {
      it(`${consumer}: avvik «${name}» gir ugjennomsiktig avslag`, async () => {
        const id = fresh("im-m2");
        const k = await mkDevice(id);
        const outcome = await run(id, k, newKey());
        failuresByConsumer[consumer]?.add(outcome);
        expect(outcome).toBe(OPAQUE[consumer]);
      }, 60_000);
    }
  }
  it("ugjennomsiktighet: nøyaktig ÉN avslagsverdi per forbruker, på tvers av alle avvik", () => {
    for (const c of PURPOSES) expect([...(failuresByConsumer[c] as Set<string>)], c).toEqual([OPAQUE[c]]);
  });
});

/** Egen fasit for regel R-B (kun for å forutsi BEGRUNNELSEN i enforce). */
const STEP = new Set<string>(STEP_UP_DEVICE_KINDS);
const VERIFIED = new Set(["enrollment_ticket", "trusted_provisioning"]);
const rbDenies = (aKind: string, aSrc: string, tKind: string): boolean => !STEP.has(aKind) || (STEP.has(tKind) && !VERIFIED.has(aSrc));

describe("E1: (autoriserende enhet x målrad x modus) uttømmende, device_proof: kun en NY rad kan opprettes", () => {
  const AUTH = [
    { kind: "web_browser", src: "trusted_provisioning" }, { kind: "iphone", src: "trusted_provisioning" }, { kind: "watch", src: "trusted_provisioning" },
    { kind: "web_browser", src: "legacy_label" }, { kind: "legacy_unknown", src: "unclassified" }, { kind: "service", src: "trusted_provisioning" }
  ] as const;
  type TargetType = "own" | "otherKeyedStepUp" | "otherKeyedNonStepUp" | "otherKeylessSeedNonStepUp" | "otherKeylessSeedStepUp" | "newRow" | "revoked" | "otherPersonRow" | "otherTenantRow";
  const TARGETS: TargetType[] = ["own", "otherKeyedStepUp", "otherKeyedNonStepUp", "otherKeylessSeedNonStepUp", "otherKeylessSeedStepUp", "newRow", "revoked", "otherPersonRow", "otherTenantRow"];
  const MODES = ["plain", "observe", "enforce"] as const;

  async function setupTarget(type: TargetType, authId: string): Promise<{ id: string; kind: string | null; before: Row | null }> {
    switch (type) {
      case "own": return { id: authId, kind: null, before: await rowOf(authId) };
      case "otherKeyedStepUp": { const id = fresh("im-tk"); await mkDevice(id, "iphone", { source: "enrollment_ticket" }); return { id, kind: "iphone", before: await rowOf(id) }; }
      case "otherKeyedNonStepUp": { const id = fresh("im-tn"); await mkDevice(id, "watch"); return { id, kind: "watch", before: await rowOf(id) }; }
      case "otherKeylessSeedNonStepUp": { const id = fresh("im-ts"); await mkDevice(id, "service", { keyless: true }); return { id, kind: "service", before: await rowOf(id) }; }
      case "otherKeylessSeedStepUp": { const id = fresh("im-tw"); await mkDevice(id, "web_browser", { keyless: true }); return { id, kind: "web_browser", before: await rowOf(id) }; }
      case "newRow": return { id: fresh("im-tnew"), kind: null, before: null };
      case "revoked": { const id = fresh("im-trev"); await mkDevice(id, "iphone", { revoked: true, source: "enrollment_ticket" }); return { id, kind: "iphone", before: await rowOf(id) }; }
      case "otherPersonRow": { const id = fresh("im-tp"); await mkDevice(id, "iphone", { person: P2, source: "enrollment_ticket" }); return { id, kind: "iphone", before: await rowOf(id) }; }
      case "otherTenantRow": { const id = fresh("im-tt"); await mkDevice(id, "iphone", { person: P2, tenant: T2, source: "enrollment_ticket" }); return { id, kind: "iphone", before: await rowOf(id) }; }
    }
  }

  for (const mode of MODES) for (const a of AUTH) for (const t of TARGETS) {
    it(`mode=${mode} auth=${a.kind}/${a.src} target=${t}`, async () => {
      const authId = fresh("im-auth");
      const ak = await mkDevice(authId, a.kind, { source: a.src });
      const target = await setupTarget(t, authId);
      const nk = newKey();
      const challenge = devices.issueChallenge(authId, "enroll");
      const proof = { challenge, signature: signMsg(ak, message("enroll", challenge, derDigest(nk))) };
      const r = await (enrollers[mode] as DeviceEnrollmentService).enroll({
        tenant_id: T1, person_id: P1, device: { device_id: target.id, public_key_pem: pemOf(nk) },
        enrollment: { kind: "device_proof", authorizing_device_id: authId, ...proof }
      });
      const after = await rowOf(target.id);
      const enforce = mode === "enforce";
      const rb = target.kind !== null && t !== "own" && rbDenies(a.kind, a.src, target.kind);
      // WP-SECFIX20: bare en verifisert enhetstype med step-up-kanal kan opprette en ny enhet, i alle moduser.
      const vouchesNew = STEP.has(a.kind) && VERIFIED.has(a.src);
      let expected: string;
      switch (t) {
        case "newRow": expected = vouchesNew ? "OK:new" : "FAIL:authorizing_device_kind_not_allowed"; break;
        case "revoked": expected = "FAIL:device_revoked"; break;
        case "otherPersonRow": case "otherTenantRow": expected = vouchesNew ? "FAIL:device_owned_by_other_principal" : "FAIL:authorizing_device_kind_not_allowed"; break;
        default: expected = enforce && rb ? "FAIL:authorizing_device_kind_not_allowed" : "FAIL:enrollment_ticket_required"; // også enhetens EGEN rad
      }
      const got = r.ok ? (r.rotated ? "OK:rotated" : "OK:new") : `FAIL:${r.reason}`;
      expect(got).toBe(expected);
      if (expected === "OK:new") {
        expect(after?.key).toBe(pemOf(nk).trim());
        expect(after).toMatchObject({ kind: "legacy_unknown", source: "unclassified" });
        expect((await adminPool.query("SELECT approved_by_device_id FROM devices WHERE device_id = $1", [target.id])).rows[0]?.approved_by_device_id).toBe(authId);
        const enrolled = await auditRows(target.id, "device.enrolled");
        expect(enrolled).toHaveLength(1);
        expect(enrolled[0]?.payload).toMatchObject({
          enrollment_method: "device_proof", authorizing_device_id: authId, rotated: false, new_key_fingerprint: fpOf(pemOf(nk)), previous_key_fingerprint: null
        });
        expect(await auditRows(target.id, "device.enrollment_denied")).toHaveLength(0);
      } else {
        expect(changed(after, target.before), "raden skal være urørt ved avslag").toBe(false);
        const denied = await auditRows(target.id, "device.enrollment_denied");
        expect(denied).toHaveLength(1);
        expect(denied[0]).toMatchObject({ decision: "DENY", reason: expected.slice(5) });
        expect(await auditRows(target.id, "device.enrolled")).toHaveLength(0);
        if (expected === "FAIL:enrollment_ticket_required") {
          expect(denied[0]?.payload).toMatchObject({
            rule: "device_proof_existing_row", mode: enforce ? "enforce" : "observe", authorizing_device_id: authId, authorizing_device_kind: a.kind,
            target_device_kind: target.kind ?? a.kind, target_had_key: target.before?.key !== null,
            previous_key_fingerprint: target.before?.key !== null ? fpOf(`${target.before?.key}\n`) : null, attempted_key_fingerprint: fpOf(pemOf(nk))
          });
          const would = await auditRows(target.id, "device.enrollment_would_deny");
          expect(would, "would_deny: kun utenfor enforce og kun når regel R-B ville nektet").toHaveLength(!enforce && rb ? 1 : 0);
          if (!enforce && rb) expect(would[0]?.payload).toMatchObject({ mode: "observe", authorizing_device_kind: a.kind });
        }
      }
    }, 90_000);
  }
});

describe("E1T: billettveien er uendret: bundet, ubundet (gjelder personen), bundet til en annen enhet", () => {
  const MODES = ["plain", "observe", "enforce"] as const;
  type TT = "own_keyed" | "other_keyed" | "other_keyless_seed" | "newRow" | "revoked" | "otherPersonRow" | "otherTenantRow";
  const TARGETS: TT[] = ["own_keyed", "other_keyed", "other_keyless_seed", "newRow", "revoked", "otherPersonRow", "otherTenantRow"];
  const VARIANTS = ["bound", "unbound", "boundToOtherDevice", "boundNoKind"] as const;
  for (const mode of MODES) for (const t of TARGETS) for (const variant of VARIANTS) {
    it(`ticket mode=${mode} target=${t} variant=${variant}`, async () => {
      const id = fresh("im-tkt");
      let existing = true;
      switch (t) {
        case "own_keyed": case "other_keyed": await mkDevice(id, "web_browser", { source: "trusted_provisioning" }); break;
        case "other_keyless_seed": await mkDevice(id, "service", { keyless: true }); break;
        case "newRow": existing = false; break;
        case "revoked": await mkDevice(id, "iphone", { revoked: true }); break;
        case "otherPersonRow": await mkDevice(id, "iphone", { person: P2 }); break;
        case "otherTenantRow": await mkDevice(id, "iphone", { person: P2, tenant: T2 }); break;
      }
      const beforeRow = existing ? await rowOf(id) : null;
      const nk = newKey();
      const ticket = await createEnrollmentTicket(adminPool, {
        tenant_id: T1, person_id: P1,
        ...(variant === "bound" || variant === "boundNoKind" ? { device_id: id } : variant === "boundToOtherDevice" ? { device_id: `${id}-annen` } : {}),
        ...(variant === "boundNoKind" ? {} : { device_kind: "iphone" as const })
      });
      const r = await (enrollers[mode] as DeviceEnrollmentService).enroll({ tenant_id: T1, person_id: P1, device: { device_id: id, public_key_pem: pemOf(nk) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
      const after = await rowOf(id);
      const got = r.ok ? (r.rotated ? "OK:rotated" : "OK:new") : `FAIL:${r.reason}`;
      let expected: string;
      if (variant === "boundToOtherDevice") expected = "FAIL:enrollment_ticket_invalid";
      else if (t === "revoked") expected = "FAIL:device_revoked";
      else if (t === "otherPersonRow" || t === "otherTenantRow") expected = "FAIL:device_owned_by_other_principal";
      else if (t === "newRow" || t === "other_keyless_seed") expected = "OK:new"; // en nøkkelløs seed-rad regnes ikke som rotasjon
      else expected = "OK:rotated";
      expect(got).toBe(expected);
      if (expected.startsWith("OK")) {
        expect(after?.key).toBe(pemOf(nk).trim());
        const enrolled = await auditRows(id, "device.enrolled");
        expect(enrolled).toHaveLength(1);
        expect(enrolled[0]?.payload).toMatchObject({ enrollment_method: "enrollment_ticket", authorizing_device_id: null, new_key_fingerprint: fpOf(pemOf(nk)) });
        if (variant === "boundNoKind") expect(after?.kind, "billett uten type endrer ikke typen på en eksisterende rad").toBe(beforeRow === null ? "legacy_unknown" : beforeRow.kind);
        else expect(after).toMatchObject({ kind: "iphone", source: "enrollment_ticket" });
      } else {
        expect(changed(after, beforeRow), "raden urørt").toBe(false);
        const used = await adminPool.query("SELECT consumed_at FROM device_enrollment_tickets WHERE ticket_id = $1", [createHash("sha256").update(ticket.ticket, "utf8").digest("hex")]);
        expect(used.rows[0]?.consumed_at, "billetten er ikke konsumert ved avslag").toBeNull();
      }
    }, 90_000);
  }
});

describe("REV: revisjon av avslag, fail-closed verifisering og personbinding", () => {
  it("ugyldig bevis ved innrulling revideres som device.enrollment_denied med årsaken authorizing_device_proof_invalid, og ingen rad opprettes", async () => {
    const id = fresh("im-rev"); const k = await mkDevice(id);
    const target = fresh("im-rev-target");
    const nk = newKey();
    const challenge = devices.issueChallenge(id, "session"); // feil formål for innrulling
    const outcome = await present("enroll", id, { challenge, signature: signMsg(k, message("session", challenge)) }, { newKey: nk, targetId: target });
    expect(outcome).toBe("FAIL:authorizing_device_proof_invalid");
    const denied = await auditRows(target, "device.enrollment_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ decision: "DENY", reason: "authorizing_device_proof_invalid" });
    expect(await auditRows(target, "device.enrolled")).toHaveLength(0);
    expect(await rowOf(target)).toBeNull();
    // et bevis med riktig formål men en annen nøkkel enn den som innrulleres er også revidert
    const target2 = fresh("im-rev-target");
    const c2 = devices.issueChallenge(id, "enroll");
    expect(await present("enroll", id, { challenge: c2, signature: signMsg(k, message("enroll", c2, derDigest(newKey()))) }, { newKey: nk, targetId: target2 })).toBe("FAIL:authorizing_device_proof_invalid");
    expect(await auditRows(target2, "device.enrollment_denied")).toHaveLength(1);
  });

  it("verifyChallenge feiler lukket: en melding som ikke lar seg bygge (enroll uten eller med ugyldig nøkkelavtrykk) og en ugyldig binding gir null selv med en gyldig signatur over den rå challengen, aldri en aksept og aldri et kast", async () => {
    const id = fresh("im-v"); const k = await mkDevice(id);
    const rawSig = (c: string): string => nodeSign(null, Buffer.from(c, "utf8"), k.privateKey).toString("base64");
    const c1 = devices.issueChallenge(id, "enroll");
    expect(await devices.verifyChallenge(T1, id, c1, rawSig(c1), { purpose: "enroll" }, P1)).toBeNull();
    const c2 = devices.issueChallenge(id, "enroll");
    expect(await devices.verifyChallenge(T1, id, c2, rawSig(c2), { purpose: "enroll", enrolled_key_sha256: "not-a-digest" }, P1)).toBeNull();
    const c3 = devices.issueChallenge(id, "session");
    expect(await devices.verifyChallenge(T1, id, c3, rawSig(c3), { purpose: "session", enrolled_key_sha256: derDigest(newKey()) }, P1)).toBeNull();
    // en manglende eller ugyldig binding (ikke et objekt) er aldri en aksept og aldri en feil som kaster: det gamle kallformatet `(tenant, enhet, challenge, signatur, person)` gir null
    for (const binding of [null, undefined, "session", 7, [] as unknown[]]) {
      const c = devices.issueChallenge(id, "session");
      const call = devices.verifyChallenge.bind(devices) as unknown as (...args: unknown[]) => Promise<string | null>;
      expect(await call(T1, id, c, signMsg(k, message("session", c)), binding, P1), JSON.stringify(binding)).toBeNull();
    }
    // kontroll: den riktige meldingen verifiserer og gir nøkkelens avtrykk
    const c4 = devices.issueChallenge(id, "session");
    expect(await devices.verifyChallenge(T1, id, c4, signMsg(k, message("session", c4)), { purpose: "session" }, P1)).toBe(fpOf(pemOf(k)));
  });

  it("alle fire radtilstander (kjent, tilbakekalt, nøkkelløs, ukjent) x tre formål gir null for en ugyldig signatur", async () => {
    const known = fresh("im-o-known"); await mkDevice(known);
    const revoked = fresh("im-o-rev"); await mkDevice(revoked, "web_browser", { revoked: true });
    const keyless = fresh("im-o-keyless"); await mkDevice(keyless, "service", { keyless: true });
    const garbage = Buffer.alloc(64, 7).toString("base64");
    for (const id of [known, revoked, keyless, "im-o-unknown"]) {
      for (const purpose of PURPOSES) {
        const challenge = devices.issueChallenge(id, purpose);
        const binding = purpose === "enroll" ? { purpose, enrolled_key_sha256: derDigest(newKey()) } : { purpose };
        expect(await devices.verifyChallenge(T1, id, challenge, garbage, binding, P1), `${id}/${purpose}`).toBeNull();
      }
    }
  });

  it("alle tre forbrukere binder beviset til den påståtte personen og til riktig formål: verifyChallenge kalles med (tenant, enhet, challenge, signatur, binding, person)", async () => {
    const id = fresh("im-wire"); const k = await mkDevice(id);
    const spy = vi.spyOn(devices, "verifyChallenge");
    try {
      const c1 = devices.issueChallenge(id, "session");
      const p1 = { challenge: c1, signature: signMsg(k, message("session", c1)) };
      expect(await present("session", id, p1)).toBe("OK");
      expect(spy).toHaveBeenLastCalledWith(T1, id, p1.challenge, p1.signature, { purpose: "session" }, P1);

      const c2 = devices.issueChallenge(id, "voice_session");
      const p2 = { challenge: c2, signature: signMsg(k, message("voice_session", c2)) };
      expect(await present("voice_session", id, p2)).toBe("OK");
      expect(spy).toHaveBeenLastCalledWith(T1, id, p2.challenge, p2.signature, { purpose: "voice_session" }, P1);

      const nk = newKey();
      const c3 = devices.issueChallenge(id, "enroll");
      const p3 = { challenge: c3, signature: signMsg(k, message("enroll", c3, derDigest(nk))) };
      expect(await present("enroll", id, p3, { newKey: nk })).toBe("OK");
      expect(spy).toHaveBeenLastCalledWith(T1, id, p3.challenge, p3.signature, { purpose: "enroll", enrolled_key_sha256: derDigest(nk) }, P1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("CNT: countUnreviewedStepUpDevices mot ekte DB", () => {
  const CT = "tenant-im-cnt";
  const CT2 = "tenant-im-cnt2";
  const CP = "person-im-cnt";
  let n = 0;
  async function setup(): Promise<void> {
    await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${CT}','C','person'), ('${CT2}','C2','person') ON CONFLICT DO NOTHING`);
    await adminPool.query(`INSERT INTO people (person_id, display_name) VALUES ('${CP}','C') ON CONFLICT DO NOTHING`);
    await adminPool.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${CP}','${CT}'), ('${CP}','${CT2}') ON CONFLICT DO NOTHING`);
  }
  async function dev(kind: string, source: string, o: { tenant?: string; revoked?: boolean } = {}): Promise<string> {
    const id = `cnt-${++n}`;
    await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1,$2,$3,'x',$4,$5,$6)", [id, o.tenant ?? CT, CP, pemOf(newKey()), kind, kind === "legacy_unknown" ? "unclassified" : source]);
    if (o.revoked === true) await adminPool.query("UPDATE devices SET revoked_at = now(), public_key_pem = NULL, revoked_reason='t', revoked_key_fingerprint='x' WHERE device_id = $1", [id]);
    return id;
  }
  async function enrolled(id: string, payload: Record<string, unknown>, tenant = CT): Promise<void> {
    await adminPool.query("INSERT INTO audit_events (tenant_id, person_id, device_id, type, decision, payload) VALUES ($1,$2,$3,'device.enrolled','ALLOW',$4::jsonb)", [tenant, CP, id, JSON.stringify(payload)]);
  }
  it("tellemodellen: legacy_label, annen enhets device_proof (siste), egen rotasjon, billett etterpå, gamle rader uten felt, ikke-step-up, tilbakekalt, annen tenant", async () => {
    await setup();
    const base = await devices.countUnreviewedStepUpDevices(CT);
    expect(base).toBe(0);
    const step = [...STEP][0] as string;
    const nonStep = ["watch", "service", "voice_gateway", "legacy_unknown"].find((k) => !STEP.has(k)) as string;
    const delta = async (label: string, expected: number): Promise<void> => expect((await devices.countUnreviewedStepUpDevices(CT)) - base, label).toBe(expected);
    await dev(step, "legacy_label"); await delta("legacy_label step-up", 1);
    const a = await dev(step, "trusted_provisioning"); await delta("trusted, ingen audit", 1);
    await enrolled(a, { enrollment_method: "enrollment_ticket", authorizing_device_id: null }); await delta("trusted + siste = billett", 1);
    const b = await dev(step, "trusted_provisioning");
    await enrolled(b, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await delta("siste = device_proof fra annen", 2);
    const c = await dev(step, "trusted_provisioning");
    await enrolled(c, { enrollment_method: "device_proof", authorizing_device_id: c }); await delta("siste = egen rotasjon (ikke telt)", 2);
    const d = await dev(step, "trusted_provisioning");
    await enrolled(d, { enrollment_method: "device_proof" }); await delta("gammel rad uten authorizing_device_id (telt, konservativt)", 3);
    const e = await dev(step, "trusted_provisioning");
    await enrolled(e, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await enrolled(e, { enrollment_method: "enrollment_ticket", authorizing_device_id: null }); await delta("annen-bevis, SÅ billett (ryddet)", 3);
    const f = await dev(step, "trusted_provisioning");
    await enrolled(f, { enrollment_method: "enrollment_ticket", authorizing_device_id: null }); await enrolled(f, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await delta("billett, SÅ annen-bevis (telt)", 4);
    const g = await dev(step, "trusted_provisioning");
    await enrolled(g, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await enrolled(g, { enrollment_method: "device_proof", authorizing_device_id: g }); await delta("annen-bevis, SÅ egen rotasjon (ryddet)", 4);
    const h = await dev(nonStep, "trusted_provisioning");
    await enrolled(h, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await delta("ikke-step-up (aldri telt)", 4);
    const i = await dev(step, "trusted_provisioning", { revoked: true });
    await enrolled(i, { enrollment_method: "device_proof", authorizing_device_id: "annen" }); await delta("tilbakekalt (aldri telt)", 4);
    const j = await dev(step, "trusted_provisioning", { tenant: CT2 });
    await enrolled(j, { enrollment_method: "device_proof", authorizing_device_id: "annen" }, CT2); await delta("annen tenant (ikke telt i denne)", 4);
    const k = await dev(step, "trusted_provisioning");
    await enrolled(k, { enrollment_method: "trusted_provisioning" }); await delta("annen metode (ikke telt)", 4);
    const l = await dev(step, "trusted_provisioning");
    await adminPool.query("INSERT INTO audit_events (tenant_id, person_id, device_id, type, decision, payload) VALUES ($1,$2,$3,'device.enrollment_denied','DENY','{\"enrollment_method\":\"device_proof\"}'::jsonb)", [CT, CP, l]); await delta("denied-hendelse påvirker ikke", 4);
    const m = await dev(step, "trusted_provisioning");
    await enrolled(m, { enrollment_method: "device_proof", authorizing_device_id: "" }); await delta("authorizing_device_id tom streng (telt: forskjellig fra device_id)", 5);
    const o = await dev(step, "trusted_provisioning");
    await enrolled(o, { enrollment_method: "device_proof", authorizing_device_id: null }); await delta("authorizing_device_id JSON-null med device_proof (telt: konservativt)", 6);
    expect(await devices.countUnreviewedStepUpDevices(CT2)).toBe(1);
  }, 120_000);
});

describe("RACE: samtidighet", () => {
  it("20 parallelle /session-autorisasjoner med SAMME (challenge, signatur): nøyaktig én vinner", async () => {
    const id = fresh("im-race"); const k = await mkDevice(id);
    const challenge = devices.issueChallenge(id, "session");
    const proof = { challenge, signature: signMsg(k, message("session", challenge)) };
    const results = await Promise.all(Array.from({ length: 20 }, () => present("session", id, proof)));
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(new Set(results.filter((r) => r !== "OK"))).toEqual(new Set(["FAIL:device_proof_invalid"]));
  }, 60_000);

  it("to samtidige innrulleringer av SAMME nye device_id fra to ulike autoriserende enheter: én vinner, taperen overskriver aldri; raden har vinnerens nøkkel", async () => {
    for (let i = 0; i < 12; i += 1) {
      const a = fresh("im-ra"); const b = fresh("im-rb");
      const ka = await mkDevice(a); const kb = await mkDevice(b);
      const target = fresh("im-rt");
      const na = newKey(); const nb = newKey();
      const mk = (id: string, key: KeyPair, nk: KeyPair): Proof => { const c = devices.issueChallenge(id, "enroll"); return { challenge: c, signature: signMsg(key, message("enroll", c, derDigest(nk))) }; };
      const pa = mk(a, ka, na); const pb = mk(b, kb, nb);
      const go = (auth: string, proof: Proof, nk: KeyPair): ReturnType<DeviceEnrollmentService["enroll"]> =>
        (enrollers["observe"] as DeviceEnrollmentService).enroll({ tenant_id: T1, person_id: P1, device: { device_id: target, public_key_pem: pemOf(nk) }, enrollment: { kind: "device_proof", authorizing_device_id: auth, ...proof } });
      const [ra, rb] = await Promise.all([go(a, pa, na), go(b, pb, nb)]);
      expect([ra, rb].filter((r) => r.ok).length, `iterasjon ${i}: ${JSON.stringify([ra, rb])}`).toBe(1);
      expect((await rowOf(target))?.key).toBe((ra.ok ? pemOf(na) : pemOf(nb)).trim());
      const loser = ra.ok ? rb : ra;
      expect(loser).toMatchObject({ ok: false });
      expect(["device_owned_by_other_principal", "enrollment_ticket_required"]).toContain((loser as { reason: string }).reason);
    }
  }, 180_000);

  it("A og B forsøker samtidig å bytte nøkkel på A med hvert sitt bevis: begge nektes (kun billett bytter nøkkel), og A beholder sin nøkkel", async () => {
    for (let i = 0; i < 8; i += 1) {
      const a = fresh("im-sa"); const b = fresh("im-sb");
      const ka = await mkDevice(a); const kb = await mkDevice(b);
      const na = newKey(); const attacker = newKey();
      const ca = devices.issueChallenge(a, "enroll"); const cb = devices.issueChallenge(b, "enroll");
      const pa = { challenge: ca, signature: signMsg(ka, message("enroll", ca, derDigest(na))) };
      const pb = { challenge: cb, signature: signMsg(kb, message("enroll", cb, derDigest(attacker))) };
      const [ra, rb] = await Promise.all([
        (enrollers["observe"] as DeviceEnrollmentService).enroll({ tenant_id: T1, person_id: P1, device: { device_id: a, public_key_pem: pemOf(na) }, enrollment: { kind: "device_proof", authorizing_device_id: a, ...pa } }),
        (enrollers["observe"] as DeviceEnrollmentService).enroll({ tenant_id: T1, person_id: P1, device: { device_id: a, public_key_pem: pemOf(attacker) }, enrollment: { kind: "device_proof", authorizing_device_id: b, ...pb } })
      ]);
      expect(ra, `iterasjon ${i}`).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      expect(rb, `iterasjon ${i}`).toEqual({ ok: false, reason: "enrollment_ticket_required" });
      expect((await rowOf(a))?.key).toBe(pemOf(ka).trim());
    }
  }, 180_000);

  it("TOCTOU: en rad som opprettes i vinduet mellom `målraden er null` og skrivingen: device_proof taper mot en samtidig billett-innrulling av SAMME device_id, og billettens nøkkel består", async () => {
    class GatedDevices extends DeviceService {
      armed: { reached: () => void; gate: Promise<void> } | null = null;
      override async lockEnrollmentTargetOn(...args: Parameters<DeviceService["lockEnrollmentTargetOn"]>): ReturnType<DeviceService["lockEnrollmentTargetOn"]> {
        const target = await super.lockEnrollmentTargetOn(...args);
        const a = this.armed;
        if (a !== null && target === null) { this.armed = null; a.reached(); await a.gate; }
        return target;
      }
    }
    const gated = new GatedDevices(appPool);
    const grants = new SessionGrantService(appPool);
    const proofSide = new DeviceEnrollmentService({ pool: appPool, devices: gated, grants });
    const ticketSide = new DeviceEnrollmentService({ pool: appPool, devices: new DeviceService(appPool), grants });
    const authId = fresh("im-gate-auth"); const authKey = await mkDevice(authId, "iphone", { source: "enrollment_ticket" });
    const target = fresh("im-gate-target");
    const proofKey = newKey(); const ticketKey = newKey();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reachedResolve!: () => void;
    const reached = new Promise<void>((resolve) => { reachedResolve = resolve; });
    gated.armed = { reached: reachedResolve, gate };
    const challenge = gated.issueChallenge(authId, "enroll");
    const t1 = proofSide.enroll({
      tenant_id: T1, person_id: P1, device: { device_id: target, public_key_pem: pemOf(proofKey) },
      enrollment: { kind: "device_proof", authorizing_device_id: authId, challenge, signature: signMsg(authKey, message("enroll", challenge, derDigest(proofKey))) }
    });
    await reached; // T1 har lest målraden (null) og står stille inne i transaksjonen
    const ticket = await createEnrollmentTicket(adminPool, { tenant_id: T1, person_id: P1, device_id: target, device_kind: "web_browser" });
    const r2 = await ticketSide.enroll({ tenant_id: T1, person_id: P1, device: { device_id: target, public_key_pem: pemOf(ticketKey) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
    expect(r2.ok, "billett-innrullingen lykkes").toBe(true);
    release();
    const r1 = await t1;
    expect(r1.ok, "device_proof-innrullingen må tape").toBe(false);
    expect((await rowOf(target))?.key, "billettens nøkkel består").toBe(pemOf(ticketKey).trim());
  }, 120_000);
});
