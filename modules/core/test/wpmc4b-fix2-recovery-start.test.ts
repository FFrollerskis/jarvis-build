import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_RATE_DEFAULTS, recoveryContactSecretKey, type RecoveryInitiationChannel, type RecoveryRateLimits } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryNotifier, RecoveryService, type RecoveryServiceOptions } from "@jarvis/core";
import { FakeRecoveryTransport } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";
import { addActiveContact, attemptCount, auditOf, shiftRecovery } from "./support/wpmc4b-db.ts";
import { CONTACT_PATH, OWNER_CHAT, SUBJECT_CHAT, channelEnv, recoveryWorldFactory, type RecoveryWorld, type RecoveryWorldOptions } from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b FIKS-RUNDE 2 (delta-reviewene A og B): starten av en recovery, rategrensene og de tilhørende testhullene, mot EKTE Postgres som runtime-rolle (RLS).
 *  A. (A-M1; reviewer A N1/N2 med snudd utfall) tenant-taket teller kun utfall mot ekte subjekter: ukjente person-id-er og nektede forsøk kan ikke tømme tenantens uautentiserte kvote, og en flom av dem kan ikke mette lageret for de tellende tikkene (`record_cap` per kategori)
 *  B. (A-L2, reviewer A: X18, X22, X25/X26, X33, X39, X06) testhullene: plattformtelleren, revisjonen følger tikket, kvoter og tak per klasse, serverhemmelighetens minstelengde, `advance` uten subjektkontakt, bekreftelse mens utsendelsen pågår, bekreftelsesfristen på selve bekreftelsen
 *  C. (A-L3b) offerets egen uautentiserte start mens en ubekreftet rad fra en angriper er åpen: stille `already_open`, og kodeinnehaveren bekrefter den ÅPNE raden
 *  D. (A-M2, tjenestesiden) `deviceTrusted`: kun en `trusted`, ikke tilbakekalt enhet som tilhører personen.
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let mk: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfx2s");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfx2s");
  h = mc4aHelpers(db, "mc4bfx2s");
  mk = recoveryWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

/** HMAC-nøkkelen kilde-/subjektreferansene avledes med (bygget ved kjøring; kun test; minst 32 tegn). */
const SOURCE_KEY = ["fx2key", "k".repeat(36)].join("-");
const US = String.fromCharCode(31);
const hmacRef = (domain: "source" | "subject", tenant: string, value: string): string => createHmac("sha256", Buffer.from(SOURCE_KEY, "utf8")).update(`${domain}${US}${tenant}${US}${value}`, "utf8").digest("hex");
const BASE = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
const HOUR = 3_600_000;
/** Løse kvoter (store tak, pause 1 s): kun grensen en test overstyrer kan slå inn. */
const loose = (over: Partial<RecoveryRateLimits> = {}): RecoveryRateLimits => ({
  ...RECOVERY_RATE_DEFAULTS, floor_pause_s: 1, per_subject: { max: 10_000, window_s: 86_400 }, per_source: { max: 10_000, window_s: 3_600 }, per_tenant: { max: 10_000, window_s: 3_600, record_cap: 100_000 }, platform: { max: 10_000, window_s: 3_600 }, ...over
});
const world = (limits?: RecoveryRateLimits, extra: Partial<RecoveryServiceOptions> = {}): Promise<RecoveryWorld> => mk({ service: { sourceKey: SOURCE_KEY, ...(limits === undefined ? {} : { limits }), ...extra } });

/** Et nytt medlem (brukbart medlemskap og en enhet) i verdenens tenant; `contact` gir en aktiv kontakt med verdien under det avledede navnet. */
async function member(w: RecoveryWorld, opts: { contact?: boolean } = {}): Promise<SigningCast> {
  const cast = await newSigningCast(db, "mc4bf2");
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [cast.person, w.org.tenant]);
  await h.addDevice(cast, w.org);
  if (opts.contact === true) {
    await addActiveContact(db, w.org.tenant, cast.person, "telegram", CONTACT_PATH);
    w.secrets.set(CONTACT_PATH, recoveryContactSecretKey(w.org.tenant, cast.person), SUBJECT_CHAT);
  }
  return cast;
}
/** Ett forsøk på det injiserte tidspunktet (`null` = databasens klokke); lesing og skriving av teller-lageret følger samme klokke. */
function attempt(w: RecoveryWorld, atMs: number | null, over: Partial<{ via: RecoveryInitiationChannel; source: string; person: string }> = {}) {
  w.clock.ms = atMs;
  return w.service.request({ tenant_id: w.org.tenant, person_id: over.person ?? w.cast.person, kind: "lost_device", via: over.via ?? "unauthenticated_web", source: over.source ?? "src-default" });
}
/** Skriver et tikk direkte i teller-lageret (admin) for en person, `agoMs` før `BASE`; referansene er HMAC som tjenesten selv ville laget. */
async function seedTick(w: RecoveryWorld, via: "unauthenticated_web" | "authenticated_session", agoMs: number, over: { person?: string; outcome?: string } = {}): Promise<void> {
  await admin.query("INSERT INTO recovery_attempts (tenant_id, attempt_id, at, via, subject_ref, source_ref, outcome) VALUES ($1, $2, to_timestamp($3::double precision / 1000.0), $4, $5, $6, $7)", [
    w.org.tenant, `att-${randomUUID()}`, BASE - agoMs, via, hmacRef("subject", w.org.tenant, over.person ?? w.cast.person), hmacRef("source", w.org.tenant, `seed-${randomUUID()}`), over.outcome ?? "already_open"
  ]);
}
/** En ekstra tjeneste mot SAMME verden (samme kontakter, tillit og database), med en egen transport og egne valg. */
function serviceWith(w: RecoveryWorld, transport: FakeRecoveryTransport, opts: Partial<RecoveryServiceOptions> = {}): RecoveryService {
  const channel = new EnvAlertChannelConfigSource(channelEnv());
  return new RecoveryService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: transport } }), contacts: new PgRecoveryContactSource({ pool: app, channel, secrets: w.secrets }), trustSignals: w.trust, ...opts });
}
const rowOf = async (tenant: string, recoveryId: string): Promise<Record<string, unknown>> => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId])).rows[0] as Record<string, unknown>;
const trustOf = async (tenant: string, person: string): Promise<Array<{ device_id: string; trust_state: string; trust_reason_code: string }>> =>
  (await admin.query("SELECT device_id, trust_state, trust_reason_code FROM devices WHERE tenant_id = $1 AND person_id = $2 ORDER BY device_id", [tenant, person])).rows as Array<{ device_id: string; trust_state: string; trust_reason_code: string }>;
const confirmCode = (text: string): string => /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
const waitFor = async (condition: () => boolean, ms = 15_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error("waitFor: tidsavbrudd");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("A: tenant-taket teller kun utfall mot ekte subjekter (A-M1; reviewer A N1/N2 snudd)", () => {
  it("N1: 70 forsøk med UKJENTE person-id-er fra ÉN kilde (standardgrenser) tømmer ikke tenantens uautentiserte kvote: en legitim uautentisert start går, og en autentisert start og operatøren er upåvirket", async () => {
    const w = await world();
    for (let i = 0; i < 70; i += 1) {
      expect(await attempt(w, null, { person: `person-ukjent-${i}`, source: "203.0.113.9" }), `ukjent ${i}`).toEqual({ ok: false, code: "membership_unusable" });
    }
    expect(await attemptCount(db, w.org.tenant, { outcome: "membership_unusable" })).toBe(70);
    // taket (60/t) er passert i antall tikk, men INGEN av dem er mot et ekte subjekt: det legitime forsøket går
    expect(await attempt(w, null, { source: "198.51.100.1" })).toMatchObject({ ok: true });
    const authenticated = await member(w);
    expect(await attempt(w, null, { via: "authenticated_session", person: authenticated.person, source: "sess-n1" })).toMatchObject({ ok: true });
    const operator = await member(w);
    expect(await attempt(w, null, { via: "operator_cli", person: operator.person, source: "" })).toMatchObject({ ok: true });
  });

  it("nektede forsøk (`rate_limited`) teller ikke mot tenant-taket: tikkene lagres, men når de tellende er ute av vinduet er tenanten åpen igjen (kontroll: ett ms før er taket fortsatt nådd)", async () => {
    const w = await world(loose({ per_tenant: { max: 3, window_s: 3_600, record_cap: 100 } }));
    const people = await Promise.all(Array.from({ length: 10 }, () => member(w)));
    const at = (index: number, when: number) => attempt(w, when, { person: (people[index] as SigningCast).person, source: `ip-${index}` });
    // tre tellende tikk: ekte medlemmer uten kontakt (`no_contact`)
    for (let i = 0; i < 3; i += 1) expect(await at(i, BASE), `tellende ${i}`).toEqual({ ok: false, code: "no_contact" });
    // fem nektede forsøk en halv time senere: lagres (egen kategori), teller ikke
    for (let i = 3; i < 8; i += 1) expect(await at(i, BASE + HOUR / 2), `nektet ${i}`).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
    expect(await attemptCount(db, w.org.tenant, { outcome: "rate_limited" })).toBe(5);
    // de tre første er ett ms for unge til å falle ut: taket er nådd
    expect(await at(8, BASE + HOUR - 1)).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
    // en time og ett sekund etter de tre første er de ute av vinduet; de nektede (i vinduet) teller ikke: forsøket slipper gjennom til `no_contact`
    expect(await at(9, BASE + HOUR + 1_000)).toEqual({ ok: false, code: "no_contact" });
  });

  it("`record_cap` er PER KATEGORI: en flom av ukjente id-er fyller kun sin egen kategori, så et legitimt forsøk fortsatt lagres (tikket finnes, og gulv-pausen virker); uten kategoriene kunne en angriper først mettet lageret og så gått forbi alle kvotene", async () => {
    const w = await world(loose({ per_tenant: { max: 3, window_s: 3_600, record_cap: 5 } }));
    for (let i = 0; i < 12; i += 1) expect(await attempt(w, BASE, { person: `person-flom-${i}`, source: `ip-flom-${i}` })).toEqual({ ok: false, code: "membership_unusable" });
    // lageret vokser aldri forbi taket for sin kategori
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "membership_unusable" })).toBe(5);
    expect(await attempt(w, BASE + 10, { source: "ip-legit" })).toMatchObject({ ok: true });
    expect(await attemptCount(db, w.org.tenant, { outcome: "started" })).toBe(1);
    // tikket er EFFEKTIVT: pausen (1 s i disse grensene) gjelder for subjektet 500 ms senere (uten et lagret tikk ville svaret vært `already_open`)
    expect(await attempt(w, BASE + 510, { source: "ip-legit-2" })).toEqual({ ok: false, code: "recovery_pause" });
    // de tellende utfallene har sitt eget tak og sin egen tenantgrense: ekte medlemmer uten kontakt fyller tenant-taket (3: `started` + 2) og nektes deretter
    const others = await Promise.all(Array.from({ length: 4 }, () => member(w)));
    expect(await attempt(w, BASE + 600, { person: (others[0] as SigningCast).person, source: "ip-o0" })).toEqual({ ok: false, code: "no_contact" });
    expect(await attempt(w, BASE + 601, { person: (others[1] as SigningCast).person, source: "ip-o1" })).toEqual({ ok: false, code: "no_contact" });
    expect(await attempt(w, BASE + 602, { person: (others[2] as SigningCast).person, source: "ip-o2" })).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
  });

  it("(reviewer A X25/X26) lagertaket og tenant-taket gjelder KLASSEN: tre autentiserte tikk (tak 3) hindrer verken at et uautentisert tikk lagres eller at et uautentisert forsøk slipper gjennom tenant-taket (3)", async () => {
    const w = await world(loose({ per_tenant: { max: 3, window_s: 3_600, record_cap: 3 } }));
    for (let i = 0; i < 3; i += 1) await seedTick(w, "authenticated_session", 60_000 + i, { person: `person-auth-seed-${i}` });
    const victim = await member(w, { contact: true });
    expect(await attempt(w, BASE, { person: victim.person, source: "ip-1" })).toMatchObject({ ok: true });
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web" })).toBe(1);
    expect(await attemptCount(db, w.org.tenant, { via: "authenticated_session" })).toBe(3);
  });

  it("`signal_failed` (kun en autentisert start kan gi det) hører til den TELLENDE kategorien for `record_cap`: tikket lagres så lenge DEN kategorien har plass (selv om den andre er full), og lagres ikke når den tellende kategorien er full", async () => {
    const failing: Partial<RecoveryServiceOptions> = { trustSignals: { handleOn: () => Promise.reject(new Error("nede")) } };
    const limits = loose({ per_tenant: { max: 3, window_s: 3_600, record_cap: 2 } });
    // den IKKE-tellende kategorien er full (to tikk), den tellende er tom: tikket lagres
    const open = await world(limits, failing);
    for (let i = 0; i < 2; i += 1) await seedTick(open, "authenticated_session", 60_000 + i, { outcome: "membership_unusable" });
    expect(await attempt(open, BASE, { via: "authenticated_session", source: "sess-sf-a" })).toEqual({ ok: false, code: "signal_failed" });
    expect(await attemptCount(db, open.org.tenant, { via: "authenticated_session", outcome: "signal_failed" })).toBe(1);
    // den tellende kategorien er full (to tikk), den ikke-tellende er tom: tikket lagres IKKE (taket er per kategori)
    const full = await world(limits, failing);
    for (let i = 0; i < 2; i += 1) await seedTick(full, "authenticated_session", 60_000 + i, { outcome: "already_open" });
    expect(await attempt(full, BASE, { via: "authenticated_session", source: "sess-sf-b" })).toEqual({ ok: false, code: "signal_failed" });
    expect(await attemptCount(db, full.org.tenant, { via: "authenticated_session", outcome: "signal_failed" })).toBe(0);
  });
});

describe("B: testhull fra reviewer A (X06, X18, X22, X33, X39)", () => {
  it("(X18) plattformtelleren øker KUN for uautentiserte starter: tre autentiserte starter fyller ikke plattformgrensen (2), så to uautentiserte starter går og den tredje nektes", async () => {
    const w = await world(loose({ platform: { max: 2, window_s: 3_600 } }));
    for (let i = 0; i < 3; i += 1) {
      const person = await member(w);
      expect(await attempt(w, BASE, { via: "authenticated_session", person: person.person, source: `sess-${i}` }), `autentisert ${i}`).toMatchObject({ ok: true });
    }
    const people = await Promise.all(Array.from({ length: 3 }, () => member(w, { contact: true })));
    expect(await attempt(w, BASE, { person: (people[0] as SigningCast).person, source: "ip-0" })).toMatchObject({ ok: true });
    expect(await attempt(w, BASE, { person: (people[1] as SigningCast).person, source: "ip-1" })).toMatchObject({ ok: true });
    expect(await attempt(w, BASE, { person: (people[2] as SigningCast).person, source: "ip-2" })).toEqual({ ok: false, code: "recovery_platform_rate_limited" });
  });

  it("(X22) revisjonsraden for et avvist forsøk skrives kun når tikket ble lagret: tolv nektede forsøk mot et lager med tak 4 gir fire tikk og fire revisjonsrader (ikke tolv)", async () => {
    const w = await world(loose({ per_tenant: { max: 1, window_s: 3_600, record_cap: 4 } }));
    const people = await Promise.all(Array.from({ length: 13 }, () => member(w)));
    expect(await attempt(w, BASE, { person: (people[0] as SigningCast).person, source: "ip-0" })).toEqual({ ok: false, code: "no_contact" });
    for (let i = 1; i < 13; i += 1) expect(await attempt(w, BASE, { person: (people[i] as SigningCast).person, source: `ip-${i}` }), `nektet ${i}`).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
    expect(await attemptCount(db, w.org.tenant, { outcome: "rate_limited" })).toBe(4);
    expect(await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.rate_limited)).toHaveLength(4);
  });

  it("(X33) en serverhemmelighet under 32 tegn brukes ALDRI (en tilfeldig nøkkel per instans): to instanser med samme korte nøkkel gir ULIKE referanser, med en nøkkel på 32 tegn LIKE", async () => {
    const run = async (sourceKey: string): Promise<number> => {
      const w = await mk();
      const person = await member(w);
      const transport = new FakeRecoveryTransport();
      for (const service of [serviceWith(w, transport, { sourceKey, limits: loose() }), serviceWith(w, transport, { sourceKey, limits: loose() })]) {
        expect(await service.request({ tenant_id: w.org.tenant, person_id: person.person, kind: "lost_device", via: "unauthenticated_web", source: "ip-x33" })).toMatchObject({ ok: false });
      }
      return (await admin.query("SELECT count(DISTINCT subject_ref)::int AS n FROM recovery_attempts WHERE tenant_id = $1", [w.org.tenant])).rows[0].n as number;
    };
    expect(await run("k".repeat(31))).toBe(2);
    expect(await run("k".repeat(32))).toBe(1);
  });

  it("(X39) `advance` blokkerer en uautentisert start hvis subjektets kontakt forsvant mellom `request` og `advance` (`blocked_notification`/`no_recipient`; aldri en rad som står `notifying`), og ingenting sendes til subjektet", async () => {
    const w = await world();
    const out = await attempt(w, null, { source: "ip-x39" });
    if (!out.ok) throw new Error("forventet ok");
    await admin.query("UPDATE recovery_contacts SET state = 'removed' WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.cast.person]);
    expect(await w.service.advance(w.org.tenant, out.recovery_id)).toEqual({ ok: true, state: "blocked_notification" });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "blocked_notification", last_reason_code: "no_recipient" });
    expect(w.transport.textsTo(SUBJECT_CHAT)).toEqual([]);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ reason: "no_recipient" });
  });

  it("(X06) kodeholderen kan bekrefte MENS utsendelsen pågår (raden står `notifying`): bekreftelsen går, og når utsendelsen er ferdig står raden i `cooling_off` med bekreftelsen i behold", async () => {
    class GatedTransport extends FakeRecoveryTransport {
      /** Mottakeren hvis melding holdes tilbake (til `release`), og om den er nådd. */
      holdFor: string | null = null;
      reached = false;
      release: () => void = () => undefined;
      private readonly gate = new Promise<void>((resolve) => {
        this.release = resolve;
      });
      override async send(...args: Parameters<FakeRecoveryTransport["send"]>): ReturnType<FakeRecoveryTransport["send"]> {
        if (this.holdFor !== null && args[0].recipient === this.holdFor) {
          this.reached = true;
          await this.gate;
        }
        return super.send(...args);
      }
    }
    const w = await world();
    const gated = new GatedTransport();
    gated.holdFor = OWNER_CHAT;
    const service = serviceWith(w, gated, { sourceKey: SOURCE_KEY, limits: loose() });
    const out = await service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "ip-x06" });
    if (!out.ok) throw new Error("forventet ok");
    const advancing = service.advance(w.org.tenant, out.recovery_id);
    // plattformen og subjektet er varslet (subjektet har koden); org-eierens melding holdes tilbake: raden står `notifying`
    await waitFor(() => gated.reached);
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("notifying");
    const code = confirmCode(gated.textsTo(SUBJECT_CHAT)[0] ?? "");
    expect(code).not.toBe("");
    // varslene om bekreftelsen går i bakgrunnen (`defer`, som i ruten): org-eierens melding er fortsatt holdt tilbake
    const deferred: Array<Promise<unknown>> = [];
    expect(await service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: code, defer: (task) => void deferred.push(task()) })).toEqual({ ok: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "notifying", last_reason_code: "contact_confirmed" });
    expect((await rowOf(w.org.tenant, out.recovery_id))["contact_confirmed_at"]).toBeInstanceOf(Date);
    expect((await trustOf(w.org.tenant, w.cast.person)).every((d) => d.trust_state === "limited")).toBe(true);
    gated.release();
    expect(await advancing).toEqual({ ok: true, state: "cooling_off" });
    await Promise.all(deferred);
    expect(deferred).toHaveLength(1);
    expect((await rowOf(w.org.tenant, out.recovery_id))["contact_confirmed_at"]).toBeInstanceOf(Date);
  });

  it("(X06b) bekreftelsesfristen gjelder selve bekreftelsen (databasens klokke): en kode brukt ETTER fristen avvises og rører ingenting (enhetene står `trusted`, raden ubekreftet) selv om sveipet ikke har utløpt raden ennå, mens samme kode et minutt FØR fristen virker", async () => {
    const started = async (source: string): Promise<{ w: RecoveryWorld; recoveryId: string; code: string; left: number }> => {
      const w = await world();
      const out = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source });
      if (!out.ok) throw new Error(`forventet ok: ${JSON.stringify(out)}`);
      const code = confirmCode(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
      expect(code).not.toBe("");
      const left = Number((await admin.query("SELECT EXTRACT(EPOCH FROM (confirm_deadline - clock_timestamp()))::double precision AS s FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, out.recovery_id])).rows[0].s);
      return { w, recoveryId: out.recovery_id, code, left };
    };
    // ETTER fristen: en kode som var gyldig er nå avvist, og ingenting er rørt
    const late = await started("ip-x06b-late");
    await shiftRecovery(db, late.w.org.tenant, late.recoveryId, Math.ceil(late.left) + 60);
    expect(await late.w.service.confirmWithToken({ tenant_id: late.w.org.tenant, recovery_id: late.recoveryId, token: late.code })).toEqual({ ok: false });
    expect((await rowOf(late.w.org.tenant, late.recoveryId))["contact_confirmed_at"]).toBeNull();
    expect((await trustOf(late.w.org.tenant, late.w.cast.person)).every((d) => d.trust_state === "trusted")).toBe(true);
    // FØR fristen: samme kode virker
    const early = await started("ip-x06b-early");
    await shiftRecovery(db, early.w.org.tenant, early.recoveryId, Math.floor(early.left) - 60);
    expect(await early.w.service.confirmWithToken({ tenant_id: early.w.org.tenant, recovery_id: early.recoveryId, token: early.code })).toEqual({ ok: true });
    expect((await rowOf(early.w.org.tenant, early.recoveryId))["contact_confirmed_at"]).toBeInstanceOf(Date);
  });
});

describe("C: offerets egen uautentiserte start mens en ubekreftet rad fra en angriper er åpen (A-L3b)", () => {
  it("offerets forsøk gir et STILLE `already_open` (ingen ny melding, ingenting rørt), og kodeinnehaveren har koden til den ÅPNE raden og bekrefter den: enhetene nedgraderes først da", async () => {
    const w = await world();
    const attacker = await w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "203.0.113.50" });
    expect(attacker).toMatchObject({ ok: true, state: "cooling_off" });
    if (!attacker.ok) return;
    expect((await trustOf(w.org.tenant, w.cast.person)).every((d) => d.trust_state === "trusted")).toBe(true);
    const code = confirmCode(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    expect(code).not.toBe("");
    // offeret starter selv (en annen kilde, etter pausen): stille `already_open`; ingen ny melding og ingen ny rad
    w.clock.ms = Date.now() + 2 * HOUR;
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "198.51.100.77" })).toEqual({ ok: false, code: "already_open" });
    expect(w.transport.textsTo(SUBJECT_CHAT)).toHaveLength(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.cast.person])).rows[0].n).toBe(1);
    expect((await trustOf(w.org.tenant, w.cast.person)).every((d) => d.trust_state === "trusted")).toBe(true);
    // kodeinnehaveren bekrefter den ÅPNE raden
    expect(await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: attacker.recovery_id, token: code })).toEqual({ ok: true });
    expect((await rowOf(w.org.tenant, attacker.recovery_id))["contact_confirmed_at"]).toBeInstanceOf(Date);
    expect((await trustOf(w.org.tenant, w.cast.person)).every((d) => d.trust_state === "limited" && d.trust_reason_code === "recovery_started")).toBe(true);
  });
});

describe("D: `deviceTrusted` (A-M2, tjenestesiden): kun en `trusted`, ikke tilbakekalt enhet som tilhører personen", () => {
  it("trusted = sann; limited, revoked, ukjent enhet, en annen persons enhet, en annen tenant og ugyldig input = usann; en gjenopprettet enhet er sann igjen", async () => {
    const w = await mk();
    const mine = w.org.device;
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, mine)).toBe(true);
    await h.forceState(mine, "limited", "owner", "owner_downgraded");
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, mine)).toBe(false);
    await h.forceState(mine, "trusted", "owner", "owner_restored");
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, mine)).toBe(true);
    // en annen persons enhet (eierens) er ikke subjektets, og omvendt er den sann for eieren selv
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, w.ownerDevice)).toBe(false);
    expect(await w.service.deviceTrusted(w.org.tenant, w.owner.person, w.ownerDevice)).toBe(true);
    // ukjent enhet, ugyldig input og en ANNEN tenant (RLS: enheten finnes ikke der)
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, "dev-finnes-ikke")).toBe(false);
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, "")).toBe(false);
    expect(await w.service.deviceTrusted(w.org.tenant, "", mine)).toBe(false);
    expect(await w.service.deviceTrusted("", w.cast.person, mine)).toBe(false);
    const other = await mk();
    expect(await w.service.deviceTrusted(other.org.tenant, w.cast.person, mine)).toBe(false);
    // tilbakekalt: nøkkelen er borte og enheten er `revoked`
    await h.revokeLegacy(mine);
    expect(await w.service.deviceTrusted(w.org.tenant, w.cast.person, mine)).toBe(false);
    // `AND revoked_at IS NULL` i oppslaget er et ANDRE vern, ikke det eneste: databasen (CHECK `devices_trust_revoked_sync_ck`) lar aldri en tilbakekalt enhet stå som `trusted`
    expect((await h.row(mine)).trust_state).toBe("revoked");
    await expect(admin.query("UPDATE devices SET trust_state = 'trusted' WHERE tenant_id = $1 AND device_id = $2", [w.org.tenant, mine])).rejects.toThrow();
    expect((await h.row(mine)).trust_state).toBe("revoked");
  });
});
