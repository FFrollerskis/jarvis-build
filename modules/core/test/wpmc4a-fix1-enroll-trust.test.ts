import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { deviceKeyDigestFromPem, signDeviceProof } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, DeviceEnrollmentService, DeviceService, DeviceTrustService, createEnrollmentTicket, trustObservationFailureCount, type DeviceAuthorityDeps
} from "@jarvis/core";
import { startMc3Db, mc3Fixtures, pemOf, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { deviceProofFor, mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";

/**
 * WP-MC4a fiks-runde 1 (B-H1): `/devices/register` med `device_proof` er den TREDJE ruten som tar imot et enhetsbevis (ved siden av `/session/authorize` og `/voice/session/authorize`), og den vurderte før IKKE den autoriserende enhetens tillit: en `limited`
 * enhet kunne re-nøkle en `trusted` søsterenhet og umiddelbart få et `signed` grant (klasse D). Nå er det å vitne for en enhet klasse D: `enforce` nekter (`authorizing_device_proof_invalid`, alt rulles tilbake, klienten lærer aldri hvorfor), `observe` skriver
 * `device.trust_would_deny` (flate `enroll`) og gir samme svar som før, flagget AV kjører nøyaktig dagens SQL. Inverterte reviewer-prober RB-1 (+ kontrollene).
 */
let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("wpmc4afix1et");
  admin = db.admin;
  app = db.app;
  fx = mc3Fixtures(db, "mc4afix1et");
  h = mc4aHelpers(db, "mc4afix1et");
}, 300_000);
afterAll(async () => { await db?.stop(); }, 120_000);

type Mode = "off" | "observe" | "enforce";
const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

function services(mode: Mode) {
  const gate = mode === "off" ? undefined : new DeviceTrustService(app, { mode });
  const svc = fx.services({ grantOpts: gate !== undefined ? { deviceTrust: gate } : {} });
  const enrollment = new DeviceEnrollmentService({ pool: app, devices: svc.devices, grants: svc.grants, channelBindingMode: "enforce", membershipV2: true, ...(gate !== undefined ? { deviceTrust: gate } : {}) });
  const deps: DeviceAuthorityDeps = { pool: app, sessions: svc.sessions, identity: svc.identity, grants: svc.grants, devices: svc.devices };
  return { svc, enrollment, deps, gate };
}

interface World { cast: SigningCast; org: Org; mac: string; macKey: KeyObject; attackerKey: KeyObject }
/** Personen har en verifisert iphone (nøkkelen testen kan signere med) og en verifisert mac (en annen nøkkel) i samme tenant. */
async function world(): Promise<World> {
  const cast = await newSigningCast(db, "mc4afix1et");
  const org = await fx.addOrg(cast, { deviceKind: "iphone" });
  const macKey = generateKeyPairSync("ed25519");
  const mac = await h.addDevice(cast, org, { pem: pemOf(macKey), deviceKind: "mac" });
  return { cast, org, mac, macKey: macKey.privateKey, attackerKey: generateKeyPairSync("ed25519").privateKey };
}

/** Enhetsbeviset `authorizing` gir for en innrulling av `target` med en ny nøkkel. */
function vouchRequest(w: World, devices: DeviceService, authorizing: string, signWith: KeyObject, target: string, newPem: string) {
  const challenge = devices.issueChallenge(authorizing, "enroll");
  const signature = signDeviceProof(signWith, { purpose: "enroll", challenge, enrolled_key_sha256: deviceKeyDigestFromPem(newPem) });
  return { tenant_id: w.org.tenant, person_id: w.cast.person, device: { device_id: target, public_key_pem: newPem }, enrollment: { kind: "device_proof" as const, authorizing_device_id: authorizing, challenge, signature } };
}
const keyOf = async (deviceId: string): Promise<string | null> => (await admin.query("SELECT public_key_pem FROM devices WHERE device_id = $1", [deviceId])).rows[0]?.public_key_pem ?? null;
const auditRows = async (tenant: string, type: string) => (await admin.query("SELECT device_id, decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows as Array<{ device_id: string | null; decision: string | null; reason: string | null; payload: Record<string, unknown> }>;

describe("A: enforce (RB-1 invertert)", () => {
  it("en LIMITED iphone kan IKKE re-nøkle en TRUSTED mac: avslaget er `authorizing_device_proof_invalid`, mac-nøkkelen er uendret, ingenting er skrevet, og angriperens nøkkel gir ikke et grant", async () => {
    const w = await world();
    await h.forceState(w.org.device, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const { svc, enrollment, deps } = services("enforce");
    const attacker = generateKeyPairSync("ed25519");
    const macBefore = await keyOf(w.mac);
    const grantsBefore = (await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.org.tenant])).rows[0].n as number;
    const out = await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, w.mac, pemOf(attacker)));
    expect(out).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect(await keyOf(w.mac)).toBe(macBefore);
    expect(await auditRows(w.org.tenant, "device.enrolled")).toHaveLength(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM session_grants WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(grantsBefore);
    // angriperen får ikke et signert grant på mac (nøkkelen er ikke registrert)
    const channel = new ChannelSessionAuthority(deps);
    const stolen = await channel.authorize("desktop", deviceProofFor(svc.devices, { ...w.cast, privateKey: attacker.privateKey }, w.org.tenant, w.mac));
    expect(stolen.ok).toBe(false);
    // revisjonen: `device.enrollment_denied` (klientens grunn + intern nyttelast) og `device.trust_denied` på den autoriserende enheten (MC-13a-kroken)
    const denied = await auditRows(w.org.tenant, "device.enrollment_denied");
    expect(denied.at(-1)).toMatchObject({ device_id: w.mac, decision: "DENY", reason: "authorizing_device_proof_invalid" });
    const payload = { mode: "enforce", surface: "enroll", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" };
    expect(denied.at(-1)?.payload).toEqual(payload);
    const trustDenied = await auditRows(w.org.tenant, "device.trust_denied");
    expect(trustDenied.at(-1)).toMatchObject({ device_id: w.org.device, decision: "DENY", reason: "device_trust_limited", payload });
  });

  it("en LIMITED enhet kan heller ikke opprette en NY enhet eller re-nøkle seg selv (å vitne er klasse D)", async () => {
    const w = await world();
    await h.forceState(w.org.device, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const { svc, enrollment } = services("enforce");
    const fresh = `d-fix1et-new-${fx.next()}`;
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, fresh, pemOf(generateKeyPairSync("ed25519"))))).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect((await admin.query("SELECT count(*)::int AS n FROM devices WHERE device_id = $1", [fresh])).rows[0].n).toBe(0);
    const before = await keyOf(w.org.device);
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, w.org.device, pemOf(generateKeyPairSync("ed25519"))))).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect(await keyOf(w.org.device)).toBe(before);
  });

  it("kontroll: en TRUSTED, verifisert iphone kan fortsatt opprette nye enheter (ingen tillitsrevisjon); å re-nøkle mac-en ELLER sin egen rad krever derimot eierens billett (WP-SECFIX2)", async () => {
    const w = await world();
    const { svc, enrollment } = services("enforce");
    const macBefore = await keyOf(w.mac);
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, w.mac, pemOf(generateKeyPairSync("ed25519"))))).toEqual({ ok: false, reason: "enrollment_ticket_required" });
    expect(await keyOf(w.mac)).toBe(macBefore);
    const fresh = `d-fix1et-ok-${fx.next()}`;
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, fresh, pemOf(generateKeyPairSync("ed25519"))))).toMatchObject({ ok: true, rotated: false });
    // Flippet (F1, fiksrunde 1): en enhet kan ikke lenger bytte sin EGEN nøkkel med et bevis alene; nøkkelen er uendret.
    const ownBefore = await keyOf(w.org.device);
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, w.org.device, pemOf(generateKeyPairSync("ed25519"))))).toEqual({ ok: false, reason: "enrollment_ticket_required" });
    expect(await keyOf(w.org.device)).toBe(ownBefore);
    expect(await auditRows(w.org.tenant, "device.trust_denied")).toHaveLength(0);
    expect(await auditRows(w.org.tenant, "device.trust_would_deny")).toHaveLength(0);
  });

  it("en enhet UTEN verifisert innrullingsmåte (gammel etikett) kan ikke vitne i enforce (klasse D krever posture): `device_posture_missing` i revisjonen, samme klientavslag", async () => {
    const cast = await newSigningCast(db, "mc4afix1et");
    const org = await fx.addOrg(cast);
    const w: World = { cast, org, mac: "", macKey: cast.privateKey, attackerKey: cast.privateKey };
    expect(await h.row(org.device)).toMatchObject({ trust_state: "trusted" });
    const { svc, enrollment } = services("enforce");
    const fresh = `d-fix1et-legacy-${fx.next()}`;
    expect(await enrollment.enroll(vouchRequest(w, svc.devices, org.device, cast.privateKey, fresh, pemOf(generateKeyPairSync("ed25519"))))).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect((await auditRows(org.tenant, "device.trust_denied")).at(-1)).toMatchObject({ device_id: org.device, reason: "device_posture_missing", payload: { surface: "enroll", state: "trusted", class: "D", reason: "device_posture_missing" } });
  });

  it("en TILBAKEKALT enhet kan aldri vitne (nøkkelen er borte: beviset feiler FØR trust-vurderingen, ingen trust-rader), og billett-innrulling vurderer aldri en autoriserende enhet", async () => {
    const w = await world();
    const { svc, enrollment } = services("enforce");
    const request = vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, w.mac, pemOf(generateKeyPairSync("ed25519")));
    await h.revokeLegacy(w.org.device);
    expect(await enrollment.enroll(request)).toEqual({ ok: false, reason: "authorizing_device_proof_invalid" });
    expect(await auditRows(w.org.tenant, "device.trust_denied")).toHaveLength(0);
    // billett (eierhandling): fungerer for en person hvis ENESTE gjenværende enheter er limited; ingen trust-vurdering, og tilliten til den limited enheten gjenopprettes IKKE (B-I9)
    const limited = await h.addDevice(w.cast, w.org, { pem: pemOf(generateKeyPairSync("ed25519")), deviceKind: "iphone" });
    await h.forceState(limited, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const ticket = await createEnrollmentTicket(admin, { tenant_id: w.org.tenant, person_id: w.cast.person, device_id: limited, device_kind: "iphone" });
    const rekey = await enrollment.enroll({ tenant_id: w.org.tenant, person_id: w.cast.person, device: { device_id: limited, public_key_pem: pemOf(generateKeyPairSync("ed25519")) }, enrollment: { kind: "enrollment_ticket", ticket: ticket.ticket } });
    expect(rekey).toMatchObject({ ok: true, rotated: true });
    expect(await h.row(limited)).toMatchObject({ trust_state: "limited", trust_state_source: "owner", trust_reason_code: "owner_downgraded" });
  });
});

describe("B: observe og flagget AV (differensial)", () => {
  async function run(mode: Mode) {
    const w = await world();
    await h.forceState(w.org.device, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const { svc, enrollment } = services(mode);
    const newKey = pemOf(generateKeyPairSync("ed25519"));
    // WP-SECFIX2: et bevis kan bare opprette en NY enhetsrad (å vitne for en eksisterende rad, også den egne, krever eierens billett i alle moduser), så differensialen vitner for en NY enhet (samme tillitsvurdering, samme skriving)
    const target = `d-fix1et-diff-${fx.next()}`;
    const out = await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, target, newKey));
    const types = (await admin.query("SELECT type, decision, reason, device_id FROM audit_events WHERE tenant_id = $1 ORDER BY audit_id", [w.org.tenant])).rows as Array<{ type: string; decision: string | null; reason: string | null; device_id: string | null }>;
    return { w, out, target, key: await keyOf(target), newKey, types };
  }

  it("observe: samme svar, samme nøkkelendring og samme revisjon som flagget AV, pluss nøyaktig én `device.trust_would_deny` (flate `enroll`, decision ALLOW) på den autoriserende enheten", async () => {
    const off = await run("off");
    const observe = await run("observe");
    expect(off.out).toMatchObject({ ok: true, rotated: false });
    expect(observe.out).toMatchObject({ ok: true, rotated: false, revoked_grants: (off.out as { revoked_grants: number }).revoked_grants });
    expect(observe.key).toBe(observe.newKey);
    expect(off.key).toBe(off.newKey);
    // samme revisjon i samme rekkefølge (typer, avgjørelser og årsaker), bortsett fra observasjonsraden
    const strip = (rows: Array<{ type: string; decision: string | null; reason: string | null }>): string[] => rows.filter((t) => t.type !== "device.trust_would_deny").map((t) => `${t.type}/${t.decision}/${t.reason}`);
    expect(strip(observe.types)).toEqual(strip(off.types));
    const would = observe.types.filter((t) => t.type === "device.trust_would_deny");
    expect(would).toHaveLength(1);
    expect(would[0]).toMatchObject({ decision: "ALLOW", reason: "device_trust_limited", device_id: observe.w.org.device });
    const payload = (await auditRows(observe.w.org.tenant, "device.trust_would_deny"))[0]?.payload;
    expect(payload).toEqual({ mode: "observe", surface: "enroll", state: "limited", requested_strength: "signed", class: "D", decision: "deny", reason: "device_trust_limited" });
    expect(off.types.some((t) => t.type.startsWith("device.trust_") && t.type !== "device.trust_changed")).toBe(false);
  });

  it("observe: en feil i revisjonsskrivingen (B-L2) endrer ikke utfallet: innrullingen lykkes, feilen telles, og transaksjonen er hel", async () => {
    const w = await world();
    await h.forceState(w.org.device, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const { svc, enrollment } = services("observe");
    await admin.query("CREATE OR REPLACE FUNCTION zz_fix1et_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'zz_fix1et_audit_failure'; END $$");
    await admin.query("CREATE TRIGGER zz_fix1et_fail_trg BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.type = 'device.trust_would_deny') EXECUTE FUNCTION zz_fix1et_fail()");
    try {
      const failuresBefore = trustObservationFailureCount();
      const newKey = pemOf(generateKeyPairSync("ed25519"));
      const target = `d-fix1et-obsfail-${fx.next()}`;
      const out = await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, target, newKey));
      expect(out).toMatchObject({ ok: true, rotated: false });
      expect(await keyOf(target)).toBe(newKey);
      expect(await auditRows(w.org.tenant, "device.enrolled")).toHaveLength(1);
      expect(await auditRows(w.org.tenant, "device.trust_would_deny")).toHaveLength(0);
      expect(trustObservationFailureCount()).toBe(failuresBefore + 1);
    } finally {
      await admin.query("DROP TRIGGER zz_fix1et_fail_trg ON audit_events");
    }
  });

  it("flagget AV: en limited enhet kan vitne som på main (ingen gate, ingen trust-rad), og setningsrekken har INGEN trust-/evidens-/savepoint-setning", async () => {
    const w = await world();
    await h.forceState(w.org.device, "limited", "owner", "owner_downgraded", `person:${w.cast.person}`);
    const { svc, enrollment } = services("off");
    const request = vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, `d-fix1et-off-${fx.next()}`, pemOf(generateKeyPairSync("ed25519")));
    const spy = vi.spyOn(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }, "query");
    let sql: string[];
    try {
      expect(await enrollment.enroll(request)).toMatchObject({ ok: true, rotated: false });
      sql = spy.mock.calls.map((c) => norm(typeof c[0] === "string" ? c[0] : typeof c[0] === "object" && c[0] !== null && typeof (c[0] as { text?: unknown }).text === "string" ? (c[0] as { text: string }).text : "")).filter((s) => s.length > 0);
    } finally {
      spy.mockRestore();
    }
    expect(sql.filter((s) => /trust_state|device_posture_evidence|SAVEPOINT|device_trust_events|would_deny/i.test(s) && !/UPDATE devices SET public_key_pem|INSERT INTO devices|INSERT INTO audit_events/.test(s))).toEqual([]);
    expect(sql[0]).toBe("BEGIN");
    expect(sql.at(-1)).toBe("COMMIT");
    // ordrett: den eksisterende innrullingsrekken (BEGIN, tenant, medlemskap, radlås, nøkkellås, revokert-sjekker, målrad, registrering, grants, revisjon, COMMIT)
    expect(sql.filter((s) => /^SELECT .* FROM person_tenants/.test(s))).toHaveLength(1);
    expect(sql.filter((s) => /FOR UPDATE/.test(s)).length).toBe(3);
  });
});

describe("C: trust-flatene som autoriserer på en enhet er kartlagt (B-H1: «søk systematisk etter flere flater»)", () => {
  it("de to nye avhengighetene er valgfrie og uten effekt når de utelates: DeviceEnrollmentDeps.deviceTrust === undefined kjører ingen gate", async () => {
    const w = await world();
    const { svc } = services("off");
    const enrollment = new DeviceEnrollmentService({ pool: app, devices: svc.devices, grants: svc.grants, deviceTrust: undefined });
    const out = await enrollment.enroll(vouchRequest(w, svc.devices, w.org.device, w.cast.privateKey, `d-fix1et-opt-${fx.next()}`, pemOf(generateKeyPairSync("ed25519"))));
    expect(out).toMatchObject({ ok: true });
  });
});
