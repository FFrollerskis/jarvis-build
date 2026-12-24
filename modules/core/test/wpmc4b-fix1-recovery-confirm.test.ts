import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_CANCEL_TOKEN_RE, RECOVERY_CONFIRM_TOKEN_RE, RECOVERY_RATE_DEFAULTS } from "@jarvis/contracts";
import { CompanyLockService, DeviceTrustService, PgCompanyLockRiskSource } from "@jarvis/core";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { ageDevices, attemptCount, auditOf, shiftAttempts, shiftRecovery } from "./support/wpmc4b-db.ts";
import { OWNER_CHAT, PLATFORM_CHAT, SUBJECT_CHAT, recoveryWorldFactory, type RecoveryWorld, type RecoveryWorldOptions } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b FIKS-RUNDE 1 (A-HIGH-1 = B-H1, begge reviewere): en UAUTENTISERT `POST /recovery/request` (subjektet er kun klartekst en angriper kan kjenne) må aldri være en tjenestenektangrep mot en legitim bruker.
 * Reviewernes prober (B: P1a-P1f, P2-timing; A: R1, R1b, R2, L-D) er gjort om til PERMANENTE tester der utfallet er snudd til det riktige. Alt mot EKTE Postgres som runtime-rolle (RLS) og en ekte `DeviceTrustService`.
 *  A. en uautentisert start nedgraderer INGENTING (P1a, P1e) og utløper uten effekt · B. bekreftelsesflyten (`confirmWithToken`): nedgradering først NÅ, på samme transaksjon, engangskode, replay, feil kode, frist, signal som feiler
 *  C. `already_open` rører INGENTING (P1c, P1d, R1) · D. en autentisert/operatør-start nedgraderer ved start og avløser en ubekreftet uautentisert forespørsel · E. rategrensene sperrer aldri operatøren eller en legitim autentisert start (P1f)
 *  F. Company Lock x recovery (L-D): en ubekreftet start teller ikke som `recovery_open` · G. ingen autentisert avbruddsvei (R2) · H. utløp uten effekt (tick).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let mk: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfx1c");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfx1c");
  h = mc4aHelpers(db, "mc4bfx1c");
  mk = recoveryWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const trustOf = async (tenant: string, person: string) => (await admin.query("SELECT device_id, trust_state, trust_reason_code FROM devices WHERE tenant_id = $1 AND person_id = $2 ORDER BY device_id", [tenant, person])).rows as Array<{ device_id: string; trust_state: string; trust_reason_code: string }>;
const trustEvents = async (tenant: string, person: string): Promise<number> => Number((await admin.query("SELECT count(*)::int AS n FROM device_trust_events e JOIN devices d ON d.tenant_id = e.tenant_id AND d.device_id = e.device_id WHERE e.tenant_id = $1 AND d.person_id = $2", [tenant, person])).rows[0].n);
const auditCount = async (tenant: string, type: string): Promise<number> => (await auditOf(db, tenant, type)).length;
const rowsOf = async (tenant: string, person: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2 ORDER BY requested_at", [tenant, person])).rows as Array<Record<string, unknown>>;
const rowOf = async (tenant: string, recoveryId: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId])).rows[0] as Record<string, unknown>;
/** Startmeldingen til subjektet (den som bærer kodene): senere meldinger (BEKREFTET, AVBRUTT) har ingen kode. */
const subjectText = (w: RecoveryWorld): string => w.transport.textsTo(SUBJECT_CHAT).find((t) => t.includes("avbryt-kode")) ?? "";
const cancelCode = (text: string): string => /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
const confirmCode = (text: string): string => /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
const allTrusted = (rows: Array<{ trust_state: string }>): boolean => rows.length > 0 && rows.every((d) => d.trust_state === "trusted");
const allLimited = (rows: Array<{ trust_state: string; trust_reason_code: string }>): boolean => rows.length > 0 && rows.every((d) => d.trust_state === "limited" && d.trust_reason_code === "recovery_started");
/** Raske kvoter (store tak, pause 1 s) så en test kan gjøre mange forsøk uten å treffe en grense; klokken flyttes med `step`. */
const LOOSE = {
  ...RECOVERY_RATE_DEFAULTS, floor_pause_s: 1, per_subject: { max: 10_000, window_s: 86_400 }, per_source: { max: 10_000, window_s: 3_600 }, per_tenant: { max: 10_000, window_s: 3_600, record_cap: 100_000 }, platform: { max: 10_000, window_s: 3_600 }
};
const unauth = (w: RecoveryWorld, source: string, person = w.cast.person) => w.service.request({ tenant_id: w.org.tenant, person_id: person, kind: "lost_device", via: "unauthenticated_web", source });

describe("A: en uautentisert start nedgraderer INGENTING (reviewer B P1a/P1e, A R1): raden finnes og kontakten varsles, ingenting annet er rørt", () => {
  it("P1a: EN uautentisert forespørsel (kun tenant og person i klartekst) lar ALLE subjektets enheter stå `trusted`, uten historikkrad; raden har bekreftelsesfrist (24 t fra databasens klokke) og er ubekreftet", async () => {
    const w = await mk();
    const eventsBefore = await trustEvents(w.org.tenant, w.cast.person);
    const before = await trustOf(w.org.tenant, w.cast.person);
    expect(allTrusted(before)).toBe(true);
    const out = await unauth(w, "203.0.113.7");
    expect(out).toMatchObject({ ok: true, state: "requested" });
    if (!out.ok) return;
    expect(await trustOf(w.org.tenant, w.cast.person)).toEqual(before);
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(eventsBefore);
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row).toMatchObject({ state: "requested", initiated_via: "unauthenticated_web", contact_confirmed_at: null, confirm_token_hash: null });
    const left = (await admin.query("SELECT EXTRACT(EPOCH FROM (confirm_deadline - requested_at))::float8 AS s FROM recovery_requests WHERE recovery_id = $1", [out.recovery_id])).rows[0].s as number;
    // fristen settes av databasens klokke i INSERT-setningen, `requested_at` av innsettingsvakten et øyeblikk senere: forskjellen er under ett sekund
    expect(Math.abs(left - 86_400)).toBeLessThan(1);
    // ingen klasse D-bekreftelse er rørt heller (utløpet skjer først ved bekreftelsen)
    expect(await auditCount(w.org.tenant, RECOVERY_AUDIT_TYPES.requested)).toBe(1);
  }, 120_000);

  it("varslingen går til subjektets uavhengige kontakt med TO koder (bekreft og avbryt; kun hashene lagres), og plattformen og org-eier får den korte malen uten noen kode; enhetene er fortsatt `trusted`", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.8" });
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    if (!out.ok) return;
    const text = subjectText(w);
    expect(text).toContain(`org: ${w.org.tenant}`);
    expect(text).toContain(`ref: ${out.recovery_id}`);
    expect(text).toMatch(/er det deg\? bekreft; ikke deg\? avbryt/);
    const cancel = cancelCode(text);
    const confirm = confirmCode(text);
    expect(cancel).toMatch(RECOVERY_CANCEL_TOKEN_RE);
    expect(confirm).toMatch(RECOVERY_CONFIRM_TOKEN_RE);
    expect(cancel.slice(4)).not.toBe(confirm.slice(4));
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["cancel_token_hash"]).toBe(createHash("sha256").update(cancel).digest("hex"));
    expect(row["confirm_token_hash"]).toBe(createHash("sha256").update(confirm).digest("hex"));
    expect(JSON.stringify(row)).not.toContain(cancel);
    expect(JSON.stringify(row)).not.toContain(confirm);
    for (const chat of [PLATFORM_CHAT, OWNER_CHAT]) {
      const other = w.transport.textsTo(chat)[0] ?? "";
      expect(other, chat).toContain("STARTET");
      expect(other, chat).not.toContain("rct_");
      expect(other, chat).not.toContain("rcf_");
      expect(other, chat).not.toContain(w.org.tenant);
    }
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await attemptCount(db, w.org.tenant)).toBe(1);
  });

  it("P1b: avbrudd med koden FØR bekreftelsen: enhetene har aldri vært nedgradert (ingenting å gjenopprette), og en ny start er mulig etter gulv-pausen", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "198.51.100.1" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: cancelCode(subjectText(w)) })).toEqual({ ok: true });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_token", contact_confirmed_at: null });
    // pausen: rett etter er det en gulv-pause; etter 700 s er veien fri
    expect(await unauth(w, "198.51.100.2")).toEqual({ ok: false, code: "recovery_pause" });
    await shiftAttempts(db, w.org.tenant, 700);
    expect(await unauth(w, "198.51.100.3")).toMatchObject({ ok: true });
  }, 120_000);

  it("P1e: uten aktiv kontakt gir en uautentisert start `no_contact`: ingen rad, ingen nedgradering, og ingen varsel til noen", async () => {
    const w = await mk({ subjectContact: false });
    expect(await unauth(w, "192.0.2.90")).toEqual({ ok: false, code: "no_contact" });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await rowsOf(w.org.tenant, w.cast.person)).toEqual([]);
    expect(w.transport.sent).toEqual([]);
  });

  it("en uautentisert start mot en person som ikke er medlem (eller en ukjent tenant) gir ingen rad og ingen nedgradering, og er ikke skille mellom 'finnes ikke' og 'suspendert'", async () => {
    const w = await mk();
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: "p-finnes-ikke-fix1", kind: "lost_device", via: "unauthenticated_web", source: "x" })).toEqual({ ok: false, code: "membership_unusable" });
    expect(await w.service.request({ tenant_id: "tenant-finnes-ikke-fix1", person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "x" })).toEqual({ ok: false, code: "membership_unusable" });
    expect(await rowsOf(w.org.tenant, w.cast.person)).toEqual([]);
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  });
});

describe("B: bekreftelsen (`confirmWithToken`): nedgradering og utløp av ventende bekreftelser skjer FØRST nå, på SAMME transaksjon som bekreftelsen", () => {
  it("riktig kode: `contact_confirmed_at` settes av databasen, enhetene blir `limited` (årsak recovery_started), steget og revisjonen og signalet finnes, plattform og eier varsles (BEKREFTET), og ventende bekreftelser utløper", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.20" });
    if (!out.ok) throw new Error("forventet ok");
    const pendingId = `conf-fix1-${out.recovery_id.slice(4, 20)}`;
    await admin.query(
      `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, taint_reasons, expires_at, status)
       VALUES ($1, $2, $3, 'tool_x', 'act_a', $4, $5, $1, '{}'::jsonb, '{}', now() + interval '5 minutes', 'pending')`,
      [pendingId, w.org.tenant, w.cast.person, createHash("sha256").update(pendingId).digest("hex"), createHash("sha256").update(`b${pendingId}`).digest("hex")]
    );
    const text = subjectText(w);
    const before = w.transport.sent.length;
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmCode(text) })).toEqual({ ok: true });
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["contact_confirmed_at"]).toBeInstanceOf(Date);
    expect(Date.now() - (row["contact_confirmed_at"] as Date).getTime()).toBeLessThan(60_000);
    expect(row).toMatchObject({ state: "cooling_off", last_reason_code: "contact_confirmed" });
    expect([...(row["verification_steps"] as string[])]).toContain("contact_confirmed");
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect((await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [pendingId])).rows[0].status).toBe("expired");
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.contact_confirmed))).toHaveLength(1);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.contact_confirmed))[0]).toMatchObject({ decision: "ALLOW", reason: "contact_confirmed", payload: { code: "contact_confirmed", recovery_id: out.recovery_id } });
    expect(w.sink.signals.find((s) => s.kind === "recovery_confirmed")).toMatchObject({ code: "contact_confirmed", recovery_id: out.recovery_id, person_id: w.cast.person });
    const after = w.transport.sent.slice(before).map((s) => s.text);
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const message of after) {
      expect(message).toContain("BEKREFTET");
      expect(message).not.toContain("rct_");
      expect(message).not.toContain("rcf_");
    }
    // tilstanden følger løpet videre: en bekreftet rad går til godkjenning når nedkjølingen er ute
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_401);
    expect((await w.service.tick()).awaiting_approval).toBeGreaterThanOrEqual(1);
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("awaiting_approval");
  }, 120_000);

  it("engangskode: replay gir `ok: false` og ingen ny nedgradering (ingen ny historikkrad); en feil kode, en annen recovery, en annen tenant, en avbryt-kode og en ugyldig form gir SAMME svar og rører ingenting", async () => {
    const w = await mk();
    const other = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.21" });
    const outOther = await other.service.requestAndAdvance({ tenant_id: other.org.tenant, person_id: other.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.22" });
    if (!out.ok || !outOther.ok) throw new Error("forventet ok");
    const code = confirmCode(subjectText(w));
    const otherCode = confirmCode(subjectText(other));
    const wrongs: unknown[] = [`rcf_${"0".repeat(48)}`, otherCode, cancelCode(subjectText(w)), "ikke-en-kode", "", 42, null, undefined, `rcf_${"A".repeat(48)}`];
    for (const token of wrongs) expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token }), String(token)).toEqual({ ok: false });
    expect(await w.service.confirmWithToken({ tenant_id: other.org.tenant, recovery_id: out.recovery_id, token: code })).toEqual({ ok: false });
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: outOther.recovery_id, token: code })).toEqual({ ok: false });
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000", token: code })).toEqual({ ok: false });
    expect(await w.service.confirmWithToken({ tenant_id: "T-ugyldig", recovery_id: out.recovery_id, token: code })).toEqual({ ok: false });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect((await rowOf(w.org.tenant, out.recovery_id))["contact_confirmed_at"]).toBeNull();
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: code })).toEqual({ ok: true });
    const events = await trustEvents(w.org.tenant, w.cast.person);
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: code })).toEqual({ ok: false });
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(events);
    expect(await auditCount(w.org.tenant, RECOVERY_AUDIT_TYPES.contact_confirmed)).toBe(1);
    // den andre recoveryen er urørt
    expect(allTrusted(await trustOf(other.org.tenant, other.cast.person))).toBe(true);
  }, 120_000);

  it("koden finnes kun for en UAUTENTISERT start: en autentisert eller operatør-start har ingen bekreftelseskode, og en bekreftelse mot den gir `ok: false`", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-a" });
    if (!out.ok) throw new Error("forventet ok");
    expect(confirmCode(subjectText(w))).toBe("");
    expect((await rowOf(w.org.tenant, out.recovery_id))["confirm_token_hash"]).toBeNull();
    expect((await rowOf(w.org.tenant, out.recovery_id))["confirm_deadline"]).toBeNull();
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: `rcf_${"1".repeat(48)}` })).toEqual({ ok: false });
  });

  it("etter bekreftelsesfristen (databasens klokke) gir en kode `ok: false` og rører ingenting; ved fristen minus 1 s går den", async () => {
    const late = await mk();
    const early = await mk();
    const outLate = await late.service.requestAndAdvance({ tenant_id: late.org.tenant, person_id: late.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    const outEarly = await early.service.requestAndAdvance({ tenant_id: early.org.tenant, person_id: early.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!outLate.ok || !outEarly.ok) throw new Error("forventet ok");
    await shiftRecovery(db, late.org.tenant, outLate.recovery_id, 86_401);
    await shiftRecovery(db, early.org.tenant, outEarly.recovery_id, 86_390);
    expect(await late.service.confirmWithToken({ tenant_id: late.org.tenant, recovery_id: outLate.recovery_id, token: confirmCode(subjectText(late)) })).toEqual({ ok: false });
    expect(allTrusted(await trustOf(late.org.tenant, late.cast.person))).toBe(true);
    expect((await rowOf(late.org.tenant, outLate.recovery_id))["contact_confirmed_at"]).toBeNull();
    expect(await early.service.confirmWithToken({ tenant_id: early.org.tenant, recovery_id: outEarly.recovery_id, token: confirmCode(subjectText(early)) })).toEqual({ ok: true });
    expect(allLimited(await trustOf(early.org.tenant, early.cast.person))).toBe(true);
  }, 120_000);

  it("en konfigurert bekreftelsesfrist brukes (7200 s), og en ugyldig verdi (utenfor 3600..604800) er en konstruksjonsfeil som ikke oppretter noe", async () => {
    const w = await mk({ service: { confirmWindowS: 7_200 } });
    const out = await unauth(w, "a");
    if (!out.ok) throw new Error("forventet ok");
    expect(Math.abs(((await admin.query("SELECT EXTRACT(EPOCH FROM (confirm_deadline - requested_at))::float8 AS s FROM recovery_requests WHERE recovery_id = $1", [out.recovery_id])).rows[0].s as number) - 7_200)).toBeLessThan(1);
    for (const bad of [3_599, 604_801, 0, -1, 1.5, Number.NaN]) {
      const v = await mk({ service: { confirmWindowS: bad } });
      expect(await unauth(v, "a"), String(bad)).toEqual({ ok: false, code: "confirm_window_invalid" });
      expect(await rowsOf(v.org.tenant, v.cast.person)).toEqual([]);
    }
  }, 120_000);

  it("et signal som feiler under bekreftelsen ruller ALT tilbake (aldri en bekreftet recovery uten nedgraderingen): raden er ubekreftet, enhetene `trusted`, og koden kan brukes igjen når signalet virker", async () => {
    let failing = true;
    const real = (await mk()).trust;
    const w = await mk({
      service: {
        trustSignals: {
          handleOn: async (client, signal) => {
            const result = await real.handleOn(client, signal);
            if (failing) throw new Error("nede etter nedgraderingen");
            return result;
          }
        }
      }
    });
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!out.ok) throw new Error("forventet ok");
    const code = confirmCode(subjectText(w));
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: code })).toEqual({ ok: false });
    expect((await rowOf(w.org.tenant, out.recovery_id))["contact_confirmed_at"]).toBeNull();
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(w.sink.kinds()).toContain("recovery_blocked_notification");
    expect(await auditCount(w.org.tenant, RECOVERY_AUDIT_TYPES.contact_confirmed)).toBe(0);
    failing = false;
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: code })).toEqual({ ok: true });
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  }, 120_000);

  it("R1b: etter bekreftelse OG avbrudd med koden står enhetene `limited` (en bevisst avgjørelse: automatisk gjenoppretting er DEFERRED); eieren gjenoppretter dem med `owner_restored`", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!out.ok) throw new Error("forventet ok");
    const text = subjectText(w);
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmCode(text) })).toEqual({ ok: true });
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: cancelCode(text) })).toEqual({ ok: true });
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    for (const device of await trustOf(w.org.tenant, w.cast.person)) {
      expect((await w.trust.transition({ tenant_id: w.org.tenant, device_id: device.device_id, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: `person:${w.owner.person}` })).ok).toBe(true);
    }
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  }, 120_000);
});

describe("C: `already_open` rører INGENTING (reviewer B P1c/P1d, A R1): åpen-sjekken skjer FØR noe signal, og hvert forsøk er et tikk", () => {
  it("P1c: mens en uautentisert recovery er åpen gir 25 nye forsøk (hver 700 s etter forrige) alle `already_open` UTEN en eneste historikkrad for enhetene, og hvert forsøk er revidert og talt", async () => {
    const w = await mk({ service: { limits: LOOSE } });
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    w.clock.ms = base;
    const first = await unauth(w, "192.0.2.10");
    expect(first.ok).toBe(true);
    const eventsBefore = await trustEvents(w.org.tenant, w.cast.person);
    const blockedBefore = await auditCount(w.org.tenant, RECOVERY_AUDIT_TYPES.blocked);
    const outcomes: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      w.clock.ms = base + (i + 1) * 700_000;
      const r = await unauth(w, `192.0.2.${i + 20}`);
      outcomes.push(r.ok ? "ok" : r.code);
    }
    expect(outcomes.every((c) => c === "already_open")).toBe(true);
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(eventsBefore);
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await auditCount(w.org.tenant, RECOVERY_AUDIT_TYPES.blocked) - blockedBefore).toBe(25);
    expect((await rowsOf(w.org.tenant, w.cast.person)).length).toBe(1);
    expect(await attemptCount(db, w.org.tenant)).toBe(26);
  }, 240_000);

  it("P1c med STANDARDGRENSENE: pause under 600 s, deretter 3 forsøk per døgn fra SAMME kilde (startede fra enhver kilde og alle utfall fra forsøkets egen kilde teller; WP-SECFIX6, R12): etter tre er det subjektkvoten som stopper resten", async () => {
    const w = await mk();
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    const outcomes: string[] = [];
    for (const gap of [0, 1_000, 700_000, 1_400_000, 2_100_000, 2_800_000]) {
      w.clock.ms = base + gap;
      const r = await unauth(w, "203.0.113.1");
      outcomes.push(r.ok ? "ok" : r.code);
    }
    expect(outcomes).toEqual(["ok", "recovery_pause", "already_open", "recovery_subject_rate_limited", "recovery_subject_rate_limited", "recovery_subject_rate_limited"]);
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  }, 120_000);

  it("P1d: etter at kontaktinnehaveren har bekreftet og eieren har gjenopprettet enhetene, nedgraderer en NY forespørsel under den åpne recoveryen dem IKKE igjen (`already_open` rører ingenting)", async () => {
    const w = await mk({ service: { limits: LOOSE } });
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    w.clock.ms = base;
    const first = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "192.0.2.77" });
    if (!first.ok) throw new Error("forventet ok");
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: first.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: true });
    for (const device of await trustOf(w.org.tenant, w.cast.person)) {
      expect((await w.trust.transition({ tenant_id: w.org.tenant, device_id: device.device_id, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: `person:${w.owner.person}` })).ok).toBe(true);
    }
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    const events = await trustEvents(w.org.tenant, w.cast.person);
    w.clock.ms = base + 700_000;
    expect(await unauth(w, "192.0.2.78")).toEqual({ ok: false, code: "already_open" });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(events);
  }, 120_000);

  it("R1 (autentisert): en andre autentisert forespørsel mens en er åpen (`already_open`) nedgraderer ikke enhetene på nytt etter en eier-gjenoppretting; ingen signal, ingen historikkrad", async () => {
    const w = await mk({ service: { limits: LOOSE } });
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    w.clock.ms = base;
    const first = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-a" });
    expect(first.ok).toBe(true);
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    for (const device of await trustOf(w.org.tenant, w.cast.person)) {
      await w.trust.transition({ tenant_id: w.org.tenant, device_id: device.device_id, to: "trusted", actor: "owner", reason: "owner_restored", actor_ref: `person:${w.owner.person}` });
    }
    const events = await trustEvents(w.org.tenant, w.cast.person);
    const signals = w.sink.signals.length;
    w.clock.ms = base + 700_000;
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-b" })).toEqual({ ok: false, code: "already_open" });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(events);
    expect(w.sink.signals.slice(signals).map((s) => s.kind)).toEqual(["recovery_conflict"]);
  }, 120_000);
});

describe("C2: en avvist forespørsel KALLER ALDRI nedgraderingen (fiks-runde 1, FC07/FC08): heller ikke inni en transaksjon som siden ruller tilbake", () => {
  /** En ekte `DeviceTrustService` som teller hvert kall til `handleOn` (nedgraderingen). */
  const counting = (): { downgrades: () => number; options: RecoveryWorldOptions } => {
    const real = new DeviceTrustService(app, { mode: "enforce" });
    let calls = 0;
    return { downgrades: () => calls, options: { service: { limits: LOOSE, trustSignals: { handleOn: async (client, signal) => { calls += 1; return real.handleOn(client, signal); } } } } };
  };
  const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;

  it("en andre autentisert eller en operatørstart mens en autentisert recovery er åpen er `already_open` uten ETT kall til nedgraderingen (ingen overflødige radlåser på subjektets enheter)", async () => {
    const spy = counting();
    const w = await mk(spy.options);
    w.clock.ms = base;
    expect((await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-a" })).ok).toBe(true);
    expect(spy.downgrades()).toBe(1);
    w.clock.ms = base + 700_000;
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-b" })).toEqual({ ok: false, code: "already_open" });
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "operator_cli" })).toEqual({ ok: false, code: "already_open" });
    expect(spy.downgrades()).toBe(1);
  }, 120_000);

  it("en autentisert start mens en BEKREFTET uautentisert recovery er åpen avløser den ikke (`already_open`) og kaller ikke nedgraderingen: bekreftelsen er det eneste som nedgraderte", async () => {
    const spy = counting();
    const w = await mk(spy.options);
    w.clock.ms = base;
    const first = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "192.0.2.150" });
    if (!first.ok) throw new Error("forventet ok");
    expect(spy.downgrades()).toBe(0);
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: first.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: true });
    expect(spy.downgrades()).toBe(1);
    w.clock.ms = base + 700_000;
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-c" })).toEqual({ ok: false, code: "already_open" });
    expect(spy.downgrades()).toBe(1);
    expect((await rowOf(w.org.tenant, first.recovery_id))["state"]).toBe("cooling_off");
  }, 120_000);
});

describe("D: en autentisert, operatør- eller succession-start er AUTENTISERT: nedgraderer ved start på SAMME transaksjon som raden, og avløser en ubekreftet uautentisert forespørsel", () => {
  it("operatør (operator_cli): enhetene blir `limited` ved start, og et signal som feiler ruller raden tilbake (`signal_failed`, ingen rad)", async () => {
    const w = await mk();
    expect(await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "operator_cli" })).toMatchObject({ ok: true, state: "cooling_off" });
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    const failing = await mk({ service: { trustSignals: { handleOn: () => Promise.reject(new Error("nede")) } } });
    expect(await failing.service.request({ tenant_id: failing.org.tenant, person_id: failing.cast.person, kind: "lost_device", via: "operator_cli" })).toEqual({ ok: false, code: "signal_failed" });
    expect(await rowsOf(failing.org.tenant, failing.cast.person)).toEqual([]);
  }, 120_000);

  it("en autentisert start avløser en UBEKREFTET uautentisert forespørsel (cancelled, superseded_by_authenticated: revidert, signalert og varslet) og nedgraderer; en operatørstart gjør det samme", async () => {
    for (const via of ["authenticated_session", "operator_cli"] as const) {
      const w = await mk({ service: { limits: LOOSE } });
      const attacker = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.50" });
      if (!attacker.ok) throw new Error("forventet ok");
      expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
      const before = w.transport.sent.length;
      w.clock.ms = Date.now() + 1_000_000;
      const legit = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via, source: via === "operator_cli" ? "" : "sess-legit" });
      expect(legit, via).toMatchObject({ ok: true });
      expect(await rowOf(w.org.tenant, attacker.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "superseded_by_authenticated" });
      expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
      const cancelled = (await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).filter((a) => a.reason === "superseded_by_authenticated");
      expect(cancelled).toHaveLength(1);
      expect(w.sink.signals.find((s) => s.kind === "recovery_cancelled")).toMatchObject({ code: "superseded_by_authenticated", recovery_id: attacker.recovery_id });
      expect(w.transport.sent.slice(before).some((s) => s.text.includes("AVBRUTT"))).toBe(true);
      // den ubekreftede avløste forespørselens koder virker ikke lenger
      expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: attacker.recovery_id, token: confirmCode(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "") })).toEqual({ ok: false });
    }
  }, 240_000);

  it("en BEKREFTET uautentisert recovery avløses ALDRI av en ny start (kontaktinnehaveren har sagt ja): `already_open`", async () => {
    const w = await mk({ service: { limits: LOOSE } });
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    w.clock.ms = base;
    const first = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!first.ok) throw new Error("forventet ok");
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: first.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: true });
    w.clock.ms = base + 700_000;
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" })).toEqual({ ok: false, code: "already_open" });
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "operator_cli" })).toEqual({ ok: false, code: "already_open" });
    expect((await rowOf(w.org.tenant, first.recovery_id))["state"]).toBe("cooling_off");
  }, 120_000);
});

describe("E: rategrensene sperrer ALDRI en legitim start (reviewer B P1f/M1): operatør og succession er unntatt, og kvoten for den uautentiserte klassen kan ikke brennes av en uautentisert part mot en autentisert", () => {
  const burn = async (w: RecoveryWorld): Promise<void> => {
    for (let i = 0; i < 3; i += 1) {
      const r = await unauth(w, `203.0.113.${100 + i}`);
      expect(r.ok, `start ${i}`).toBe(true);
      if (!r.ok) return;
      // avbrutt med koden (den ene veien) og tiden flyttet forbi gulv-pausen
      await admin.query("UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'cancelled_by_owner' WHERE recovery_id = $1", [r.recovery_id]);
      await shiftAttempts(db, w.org.tenant, 700);
    }
  };

  it("P1f: tre uautentiserte starter bruker opp subjektets 3/døgn for den klassen, men en OPERATØRstart går likevel gjennom (unntatt), og den uautentiserte klassen er nektet", async () => {
    const w = await mk();
    await burn(w);
    expect(await unauth(w, "203.0.113.200")).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    const operator = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "operator_cli" });
    expect(operator).toMatchObject({ ok: true });
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  }, 120_000);

  it("P1f: ... og en NY legitim AUTENTISERT start går også gjennom (egen klasse: kun kilde og pause)", async () => {
    const w = await mk();
    await burn(w);
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-legit" })).toMatchObject({ ok: true });
    expect(allLimited(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
  }, 120_000);

  it("varselflommen mot plattformmottakeren er begrenset: bare startene som faktisk ble opprettet varsler (tre meldinger), og hvert nektet uautentisert forsøk (pause, kvote, åpen) sender INGEN melding", async () => {
    const w = await mk();
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: `ip-${i}` });
      outcomes.push(r.ok ? "ok" : r.code);
    }
    expect(outcomes).toEqual(["ok", "recovery_pause", "recovery_pause", "recovery_pause", "recovery_pause"]);
    // plattform, subjekt og org-eier: ÉN melding hver, fra den ene opprettede starten
    expect(w.transport.sent).toHaveLength(3);
    expect(new Set(w.transport.sent.map((s) => s.recipient))).toEqual(new Set([PLATFORM_CHAT, SUBJECT_CHAT, OWNER_CHAT]));
  }, 120_000);
});

describe("F: Company Lock x recovery (reviewer A L-D): en ubekreftet uautentisert start er ikke `recovery_open`, så en tredjepart kan ikke låse ut et medlem av en `elevated`/`high` organisasjon", () => {
  const lock = (): CompanyLockService => new CompanyLockService({ mode: "enforce", risk: new PgCompanyLockRiskSource(db.app) });

  it("risikokilden: `recovery_open` er usann for en ubekreftet uautentisert rad, sann for en bekreftet, en autentisert og en operatørstart", async () => {
    const risk = new PgCompanyLockRiskSource(db.app);
    const read = (w: RecoveryWorld) => risk.read({ tenant_id: w.org.tenant, person_id: w.cast.person, device_id: w.org.device });
    const a = await mk();
    expect((await read(a)).recovery_open).toBe(false);
    const out = await a.service.requestAndAdvance({ tenant_id: a.org.tenant, person_id: a.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "x" });
    if (!out.ok) throw new Error("forventet ok");
    expect((await read(a)).recovery_open).toBe(false);
    expect(await a.service.confirmWithToken({ tenant_id: a.org.tenant, recovery_id: out.recovery_id, token: confirmCode(subjectText(a)) })).toEqual({ ok: true });
    expect((await read(a)).recovery_open).toBe(true);
    for (const via of ["authenticated_session", "operator_cli"] as const) {
      const w = await mk();
      await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via, source: "s" });
      expect((await read(w)).recovery_open, via).toBe(true);
    }
  }, 120_000);

  it("L-D: elevated + lås `enforce` + device trust `enforce`: en tredjeparts start gir INGEN utelåsing; først når innehaveren bekrefter låses sesjonen, og den åpnes igjen først etter eierens gjenoppretting", async () => {
    const w = await mk();
    await admin.query("UPDATE organizations SET security_tier = 'elevated' WHERE tenant_id = $1", [w.org.tenant]);
    await ageDevices(db, w.org.tenant);
    const svc = fx.services({ grantOpts: { deviceTrust: w.trust, companyLock: lock() } });
    const grant = await fx.sourceGrant(svc, w.cast, w.org, "signed");
    const verdict = async (): Promise<string> => {
      const v = await svc.grants.verify(grant.token);
      return v.ok ? "ok" : v.reason;
    };
    expect(await verdict()).toBe("ok");
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.5" });
    if (!out.ok) throw new Error("forventet ok");
    // en ukjent tredjepart som kjenner (tenant, person) har IKKE låst noen ut
    expect(await verdict()).toBe("ok");
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: true });
    expect(await verdict()).not.toBe("ok");
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: cancelCode(subjectText(w)) })).toEqual({ ok: true });
    expect(await verdict()).not.toBe("ok");
    await h.forceState(w.org.device, "trusted", "owner", "owner_restored", `person:${w.owner.person}`);
    expect(await verdict()).toBe("ok");
  }, 240_000);
});

describe("G: INGEN autentisert avbruddsvei (reviewer A R2/MEDIUM-1): en `limited` enhets passive grant kan ikke avbryte subjektets legitime recovery; kun koden, operatøren og eieren kan", () => {
  it("tjenesten har ingen `cancelBySubject`, og koden fra en ANNEN recovery eller et annet subjekt avbryter ikke denne", async () => {
    const w = await mk();
    expect((w.service as unknown as Record<string, unknown>)["cancelBySubject"]).toBeUndefined();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    const other = await mk();
    const outOther = await other.service.requestAndAdvance({ tenant_id: other.org.tenant, person_id: other.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!outOther.ok) throw new Error("forventet ok");
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: cancelCode(subjectText(other)) })).toEqual({ ok: false });
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("cooling_off");
    // operatør (admin) og eier avbryter
    expect(await w.admin.cancelByOwner({ tenant_id: w.org.tenant, recovery_id: out.recovery_id })).toMatchObject({ ok: true });
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("cancelled");
  }, 120_000);
});

describe("H: utløp uten effekt (tick): en ubekreftet uautentisert start utløper ved bekreftelsesfristen UTEN å ha rørt en enhet, og kan aldri gå til godkjenning", () => {
  it("cooling_off + ubekreftet + nedkjølingen ute: tick flytter den IKKE til awaiting_approval (trigger og tjeneste), og ved bekreftelsesfristen blir den `expired` (unconfirmed_expired) med revisjon og signal; enhetene er aldri rørt", async () => {
    // nedkjøling 1 t, bekreftelsesfrist 24 t (standard): nedkjølingen kan være ute lenge før fristen
    const w = await mk({ coolingOffS: 3_600 });
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!out.ok) throw new Error("forventet ok");
    expect(out.state).toBe("cooling_off");
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 7_200);
    await w.service.tick();
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("cooling_off");
    // databasen alene nekter også (siste ord)
    await expect(admin.query("UPDATE recovery_requests SET state = 'awaiting_approval' WHERE recovery_id = $1", [out.recovery_id])).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("recovery_contact_not_confirmed") });
    // fristen er passert: utløpt UTEN effekt
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_400);
    const later = await w.service.tick();
    expect(later.unconfirmed_expired).toBeGreaterThanOrEqual(1);
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "expired", last_reason_code: "unconfirmed_expired", contact_confirmed_at: null });
    expect(allTrusted(await trustOf(w.org.tenant, w.cast.person))).toBe(true);
    expect(await trustEvents(w.org.tenant, w.cast.person)).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.expired)).at(-1)).toMatchObject({ reason: "expired", payload: { code: "unconfirmed_expired" } });
    // (sveipet går over ALLE tenanter: signalene til andre verdener havner også i denne sinken, så vi leter etter akkurat denne recoveryen)
    expect(w.sink.signals.find((s) => s.kind === "recovery_expired" && s.recovery_id === out.recovery_id)).toMatchObject({ code: "unconfirmed_expired", recovery_id: out.recovery_id });
    // den utløpte raden er terminal: koden virker ikke, og en NY start er mulig igjen (etter gulv-pausen)
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: false });
    await shiftAttempts(db, w.org.tenant, 700);
    expect(await unauth(w, "b")).toMatchObject({ ok: true });
  }, 240_000);

  it("en BEKREFTET start utløper ikke ved bekreftelsesfristen: den går til godkjenning når nedkjølingen er ute, og utløper først ved levetiden", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "a" });
    if (!out.ok) throw new Error("forventet ok");
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmCode(subjectText(w)) })).toEqual({ ok: true });
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_401 + 3_600);
    await w.service.tick();
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("awaiting_approval");
  }, 120_000);

  it("en autentisert recovery har ingen bekreftelsesfrist: den går til godkjenning når nedkjølingen er ute og utløper kun ved levetiden", async () => {
    const w = await mk();
    const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_401 * 2);
    await w.service.tick();
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("awaiting_approval");
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 9 * 86_400);
    await w.service.tick();
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "expired", last_reason_code: "expired" });
  }, 120_000);
});
