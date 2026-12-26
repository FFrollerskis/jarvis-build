import { createHash, createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_CANCEL_TOKEN_RE, RECOVERY_CONFIRM_TOKEN_RE, RECOVERY_RATE_DEFAULTS, recoveryContactSecretKey, type RecoveryInitiationChannel } from "@jarvis/contracts";
import { ConfirmationStore, DeviceTrustService, EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryNotifier, RecoveryService, withTenantTransaction, type RecoveryServiceOptions } from "@jarvis/core";
import { FakeRecoverySecretReader, FakeRecoveryTransport, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";
import { addActiveContact, attemptCount, auditOf, setOrgLifecycle, shiftAttempts, shiftRecovery } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b K5/K6/K8/K9 (DV6, D-MC-14): recovery-tjenesten (runtime-banen) mot EKTE Postgres som runtime-rolle (RLS) og en ekte `DeviceTrustService`.
 *  A. start: `recovery_started` nedgraderer subjektets enheter (autentisert start), ventende bekreftelser utløper, revisjon og signal · B. varsling og nedkjøling (databasens klokke) · C. varsling som feiler er ALDRI stille (`blocked_notification`)
 *  D. rategrenser (teller-lager, alle utfall) og én åpen · E. avbrudd (kun engangs-token; det autentiserte avbruddet er fjernet) · F. tick (nedkjøling utløpt, utløp, gammel notifying) · G. ingen PII/token i noe lager · H. kryss-tenant og tilgangsregler.
 * Den uautentiserte flyten (bekreftelse, utløp uten effekt, nedgradering først etter bekreftelse) og reviewernes DoS-prober ligger i `wpmc4b-fix1-recovery-confirm.test.ts` (fiks-runde 1, A-HIGH-1/B-H1).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;

beforeAll(async () => {
  db = await startMc3Db("mc4brec");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4brec");
  h = mc4aHelpers(db, "mc4brec");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

// Verdier sammensettes ved kjøring (aldri bokstavelige hemmeligheter): chat-id-er er tall, nøkkelen er satt sammen av biter.
const PLATFORM_CHAT = "910000111";
const SUBJECT_CHAT = "920000222";
const OWNER_CHAT = "930000333";
const BOT_CREDENTIAL = `${"7".repeat(9)}:${"Qz".repeat(16)}`;
const PATH = "/recovery/contacts";
/** Et oppdiktet SMS-nummer (bygget ved kjøring; ingen ekte kontaktinfo i repoet). */
const FAKE_SMS_NUMBER = `+47${"9".repeat(8)}`;
/** HMAC-nøkkelen kilde-/subjektreferansene avledes med (bygget ved kjøring; kun test). */
const SOURCE_KEY = ["testkey", "k".repeat(36)].join("-");
const US = String.fromCharCode(31);
/** Den forventede referansen: HMAC-SHA256 (hex) av `<domene> US <tenant> US <verdi>` (domene `source` eller `subject`). */
const hmacRef = (domain: "source" | "subject", tenant: string, value: string): string => createHmac("sha256", Buffer.from(SOURCE_KEY, "utf8")).update(`${domain}${US}${tenant}${US}${value}`, "utf8").digest("hex");

interface World {
  cast: SigningCast;
  owner: SigningCast;
  org: Org;
  sink: RecordingRecoverySignalSink;
  transport: FakeRecoveryTransport;
  secrets: FakeRecoverySecretReader;
  service: RecoveryService;
  trust: DeviceTrustService;
  clock: { ms: number | null };
  subjectContact: string | null;
}

const channelEnv = (): Record<string, string> => ({ JARVIS_SECEVENTS_CHANNEL: "telegram", JARVIS_SECEVENTS_RECIPIENT: PLATFORM_CHAT, JARVIS_SECEVENTS_CREDENTIAL: BOT_CREDENTIAL });

async function world(opts: { subjectContact?: boolean; ownerContact?: boolean; platform?: boolean; coolingOffS?: number | null; service?: Partial<RecoveryServiceOptions>; trustMode?: "observe" | "enforce" } = {}): Promise<World> {
  const cast = await newSigningCast(db, "mc4brec");
  const owner = await newSigningCast(db, "mc4brec");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: null } });
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, org_roles) VALUES ($1, $2, 'owner', 'active', ARRAY['owner']::text[])", [owner.person, org.tenant]);
  await admin.query("UPDATE organizations SET owner_person_id = $2 WHERE tenant_id = $1", [org.tenant, owner.person]);
  const secrets = new FakeRecoverySecretReader();
  let subjectContact: string | null = null;
  if (opts.subjectContact !== false) {
    subjectContact = await addActiveContact(db, org.tenant, cast.person, "telegram", PATH);
    secrets.set(PATH, recoveryContactSecretKey(org.tenant, cast.person), SUBJECT_CHAT);
  }
  if (opts.ownerContact !== false) {
    await addActiveContact(db, org.tenant, owner.person, "telegram", PATH);
    secrets.set(PATH, recoveryContactSecretKey(org.tenant, owner.person), OWNER_CHAT);
  }
  const channel = new EnvAlertChannelConfigSource(opts.platform === false ? {} : channelEnv());
  const transport = new FakeRecoveryTransport();
  const sink = new RecordingRecoverySignalSink();
  const trust = new DeviceTrustService(app, { mode: opts.trustMode ?? "enforce" });
  const clock: { ms: number | null } = { ms: null };
  // `clock.ms = null` betyr databasens klokke; en test setter en verdi for å flytte «nå» (rategrenser regnes da fra den).
  const service = new RecoveryService({
    pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: transport } }), contacts: new PgRecoveryContactSource({ pool: app, channel, secrets }), trustSignals: trust, signals: sink,
    coolingOffS: opts.coolingOffS ?? null, clock: () => clock.ms as number, sourceKey: SOURCE_KEY, ...(opts.service ?? {})
  });
  return { cast, owner, org, sink, transport, secrets, service, trust, clock, subjectContact };
}

const ask = (w: World, over: Partial<{ via: RecoveryInitiationChannel; source: string; kind: "lost_device" | "new_passkey" | "account_recovery"; person: string }> = {}) =>
  w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: over.person ?? w.cast.person, kind: over.kind ?? "lost_device", via: over.via ?? "authenticated_session", source: over.source ?? `sess-${w.org.session}` });
const rowOf = async (tenant: string, recoveryId: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId])).rows[0] as Record<string, unknown>;
const notificationsOf = async (tenant: string, recoveryId: string) => (await admin.query("SELECT seq, target_role, contact_ref, channel_kind, purpose, state, outcome_code FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2 ORDER BY seq", [tenant, recoveryId])).rows as Array<{ seq: number; target_role: string; contact_ref: string | null; channel_kind: string; purpose: string; state: string; outcome_code: string | null }>;
const tokenIn = (text: string): string => /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
const confirmTokenIn = (text: string): string => /bekreft-kode: (rcf_[0-9a-f]{48})/.exec(text)?.[1] ?? "";

describe("A: start", () => {
  it("en autentisert forespørsel oppretter en `requested`-rad, revisjon med faste koder og signalet recovery_started; subjektets enheter blir `limited` (årsak recovery_started), andres er urørt", async () => {
    const w = await world();
    const second = await h.addDevice(w.cast, w.org, { deviceKind: "web_browser" });
    const bystander = await newSigningCast(db, "mc4brec");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [bystander.person, w.org.tenant]);
    const otherDevice = await h.addDevice(bystander, w.org, { deviceKind: "web_browser" });
    const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "sess-x" });
    expect(out).toMatchObject({ ok: true, kind: "lost_device", state: "requested" });
    if (!out.ok) return;
    expect(out.recovery_id).toMatch(/^rec-[0-9a-f-]{36}$/);
    for (const device of [w.org.device, second]) {
      expect(await h.row(device)).toMatchObject({ trust_state: "limited", trust_state_source: "signal", trust_reason_code: "recovery_started" });
    }
    expect((await h.row(otherDevice)).trust_state).toBe("trusted");
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row).toMatchObject({ state: "requested", kind: "lost_device", initiated_via: "authenticated_session", cooling_off_s: 86_400, last_reason_code: "requested", cancel_token_hash: null });
    expect(String(row["source_ref"])).toMatch(/^[0-9a-f]{64}$/);
    const audit = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.requested);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "ALLOW", reason: "requested", person_id: w.cast.person, payload: { kind: "lost_device", state: "requested", via: "authenticated_session", recovery_id: out.recovery_id } });
    expect(w.sink.signals).toEqual([expect.objectContaining({ kind: "recovery_started", tenant_id: w.org.tenant, code: "recovery_started", recovery_id: out.recovery_id, person_id: w.cast.person })]);
  });

  it("ventende og godkjente, ubrukte bekreftelser for subjektet utløper; en annen persons og en forbrukt er urørt", async () => {
    const w = await world();
    const mk = async (person: string, status: string, consumed = false): Promise<string> => {
      const id = `conf-${createHash("sha256").update(`${person}${status}${consumed}${Math.random()}`).digest("hex").slice(0, 32)}`;
      await admin.query(
        `INSERT INTO action_confirmations (confirmation_id, tenant_id, person_id, tool_id, action, call_fingerprint, binding_hash, nonce, summary, taint_reasons, expires_at, status, consumed_at)
         VALUES ($1, $2, $3, 'tool_x', 'act_a', $4, $5, $7, '{}'::jsonb, '{}', now() + interval '5 minutes', $6, ${consumed ? "now()" : "NULL"})`,
        [id, w.org.tenant, person, createHash("sha256").update(id).digest("hex"), createHash("sha256").update(`b${id}`).digest("hex"), status, id]
      );
      return id;
    };
    const bystander = await newSigningCast(db, "mc4brec");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [bystander.person, w.org.tenant]);
    const pending = await mk(w.cast.person, "pending");
    const approved = await mk(w.cast.person, "approved");
    const consumed = await mk(w.cast.person, "consumed", true);
    const others = await mk(bystander.person, "pending");
    await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    const status = async (id: string) => (await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;
    expect([await status(pending), await status(approved), await status(consumed), await status(others)]).toEqual(["expired", "expired", "consumed", "pending"]);
  });

  it("WP-MC7b: et kort under behandling (tatt, ikke utført) utløper også, så gjenoppretting aldri gjenoppliver det; et utført kort er urørt", async () => {
    const w = await world();
    const store = new ConfirmationStore(app);
    const who = { tenant_id: w.org.tenant, person_id: w.cast.person, device_id: w.org.device };
    const take = async (n: number): Promise<string> => {
      const created = await store.requestPending({ tool_id: "tool_x", action: "act_a", parameters: { n } }, who, ["wpmc7b"]);
      expect(await store.approveAndTake(who, created.confirmation_id)).not.toBeNull();
      return created.confirmation_id;
    };
    const inFlight = await take(1);
    const executed = await take(2);
    await store.recordResult(who, executed, { ok: true });
    // en annen persons kort under behandling (org-eieren) røres ikke
    const otherWho = { tenant_id: w.org.tenant, person_id: w.owner.person, device_id: w.org.device };
    const others = await store.requestPending({ tool_id: "tool_x", action: "act_a", parameters: { n: 3 } }, otherWho, ["wpmc7b"]);
    expect(await store.approveAndTake(otherWho, others.confirmation_id)).not.toBeNull();
    await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    const status = async (id: string) => (await admin.query("SELECT status FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0].status as string;
    expect([await status(inFlight), await status(executed), await status(others.confirmation_id)]).toEqual(["expired", "consumed", "consumed"]);
    expect(await store.restoreUnexecuted(who, inFlight)).toBe(false);
  });

  it("succession og ugyldig input startes aldri her (ingen rad, ingen nedgradering)", async () => {
    const w = await world();
    for (const bad of [{ kind: "succession" }, { kind: "other" }, { person: "" }, { tenant: "T-Stor" }]) {
      const out = await w.service.request({ tenant_id: bad.tenant ?? w.org.tenant, person_id: bad.person ?? w.cast.person, kind: (bad.kind ?? "lost_device") as never, via: "authenticated_session" });
      expect(out, JSON.stringify(bad)).toEqual({ ok: false, code: "input_invalid" });
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect((await h.row(w.org.device)).trust_state).toBe("trusted");
    expect(w.sink.count).toBe(0);
  });

  it("en recovery uten brukbart medlemskap (suspendert) nektes UTEN rad, uten nedgradering og uten signal", async () => {
    const w = await world();
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'test' WHERE person_id = $1 AND tenant_id = $2", [w.cast.person, w.org.tenant]);
    expect(await ask(w)).toEqual({ ok: false, code: "membership_unusable" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect((await h.row(w.org.device)).trust_state).toBe("trusted");
    expect(w.sink.count).toBe(0);
    // en person som ikke er medlem av tenanten i det hele tatt gir samme kode (ingen orakel mellom «finnes ikke» og «suspendert»)
    const stranger = await newSigningCast(db, "mc4brec");
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: stranger.person, kind: "lost_device", via: "unauthenticated_web", source: "x" })).toEqual({ ok: false, code: "membership_unusable" });
  });

  it("(fiks-runde 1, C02/SV12) organisasjonens livssyklus teller: en suspendert og en offboarding-organisasjon har økter og kan starte recovery (veien tilbake); en arkivert/slettet-ventende har ingen runtime: membership_unusable UTEN rad, nedgradering og signal", async () => {
    // økter tillatt: suspended og offboarding
    for (const path of [["suspended"], ["offboarding"]] as const) {
      const w = await world();
      let from = "active";
      for (const to of path) { await setOrgLifecycle(db, w.org.tenant, from, to); from = to; }
      const out = await ask(w);
      expect(out, path.join(">")).toMatchObject({ ok: true });
      expect((await h.row(w.org.device)).trust_state, path.join(">")).toBe("limited");
    }
    // ingen økter: archived og delete_pending (begge nås kun via offboarding og archived)
    const dead = await world();
    await setOrgLifecycle(db, dead.org.tenant, "active", "offboarding");
    await setOrgLifecycle(db, dead.org.tenant, "offboarding", "archived");
    for (const [state, from] of [["archived", "offboarding"], ["delete_pending", "archived"]] as const) {
      if (state === "delete_pending") await setOrgLifecycle(db, dead.org.tenant, from, state);
      for (const via of ["authenticated_session", "unauthenticated_web"] as const) {
        expect(await dead.service.request({ tenant_id: dead.org.tenant, person_id: dead.cast.person, kind: "lost_device", via, source: `src-${state}-${via}` }), `${state}/${via}`).toEqual({ ok: false, code: "membership_unusable" });
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [dead.org.tenant])).rows[0].n, state).toBe(0);
      expect((await h.row(dead.org.device)).trust_state, state).toBe("trusted");
      expect(dead.sink.count, state).toBe(0);
    }
    expect(await attemptCount(db, dead.org.tenant, { outcome: "membership_unusable" })).toBe(4);
    // kontroll: det er livssyklusen alene som nekter (samme person, samme tenant; en aktiv organisasjon godtar)
    const alive = await world();
    expect(await ask(alive)).toMatchObject({ ok: true });
  });

  it("feiler nedgraderingen (recovery_started), opprettes INGENTING og koden er signal_failed", async () => {
    const w = await world({ service: { trustSignals: { handleOn: () => Promise.reject(new Error("nede")) } } });
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session" })).toEqual({ ok: false, code: "signal_failed" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect(w.sink.kinds()).toEqual(["recovery_blocked_notification"]);
    // forsøket telles likevel (alle utfall), og INGENTING annet er skrevet: ingen revisjon av en start, ingen nedgradering
    expect(await attemptCount(db, w.org.tenant, { via: "authenticated_session", outcome: "signal_failed" })).toBe(1);
    expect(await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.requested)).toEqual([]);
    expect((await h.row(w.org.device)).trust_state).toBe("trusted");
  });

  it("signalet går på SAMME transaksjon som raden: et signal som kaster ETTER at nedgraderingen er gjort ruller også nedgraderingen tilbake (aldri en nedgradering uten recovery)", async () => {
    let usedClient: pg.PoolClient | undefined;
    const real = new DeviceTrustService(app, { mode: "enforce" });
    const w = await world({
      service: {
        trustSignals: {
          handleOn: async (client, signal) => {
            usedClient = client;
            await real.handleOn(client, signal);
            throw new Error("nede etter nedgraderingen");
          }
        }
      }
    });
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session" })).toEqual({ ok: false, code: "signal_failed" });
    expect(usedClient).toBeDefined();
    expect((await h.row(w.org.device)).trust_state).toBe("trusted");
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
  });

  it("uautentisert: krever en AKTIV kontakt (ellers `no_contact`, ingen rad, ingen nedgradering); med kontakt godtas den, og kilden lagres kun som HMAC (serverhemmelighet, domene og tenant bundet), aldri som en rå IP eller en enkel hash", async () => {
    const without = await world({ subjectContact: false });
    expect(await ask(without, { via: "unauthenticated_web", source: "203.0.113.7" })).toEqual({ ok: false, code: "no_contact" });
    expect((await h.row(without.org.device)).trust_state).toBe("trusted");
    const w = await world();
    const out = await ask(w, { via: "unauthenticated_web", source: "203.0.113.7" });
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) return;
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["initiated_via"]).toBe("unauthenticated_web");
    expect(row["source_ref"]).toBe(hmacRef("source", w.org.tenant, "203.0.113.7"));
    // en enkel hash (som en angriper kunne slå opp i en regnbuetabell over IP-er) er det IKKE, og domenet skiller kilde fra subjekt
    expect(row["source_ref"]).not.toBe(createHash("sha256").update(`${w.org.tenant}|203.0.113.7`).digest("hex"));
    expect(row["source_ref"]).not.toBe(hmacRef("subject", w.org.tenant, "203.0.113.7"));
    const attempts = (await admin.query("SELECT via, subject_ref, source_ref, outcome FROM recovery_attempts WHERE tenant_id = $1", [w.org.tenant])).rows;
    expect(attempts).toEqual([{ via: "unauthenticated_web", subject_ref: hmacRef("subject", w.org.tenant, w.cast.person), source_ref: hmacRef("source", w.org.tenant, "203.0.113.7"), outcome: "started" }]);
    expect(JSON.stringify(await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant]).then((r) => r.rows))).not.toContain("203.0.113.7");
    expect(JSON.stringify(attempts)).not.toContain("203.0.113.7");
    expect(JSON.stringify(attempts)).not.toContain(w.cast.person);
    // en operatør (admin) og en autentisert sesjon trenger ikke kontakt
    const bare = await world({ subjectContact: false });
    expect(await ask(bare, { via: "operator_cli", source: "" })).toMatchObject({ ok: true });
  });
});

describe("B: varsling og nedkjøling", () => {
  it("hele løpet: requested -> notifying -> cooling_off; plattform, subjekt og org-eier varslet; nedkjølingen slutter 24 t frem på DATABASENS klokke; stegene og revisjonen er faste koder", async () => {
    const w = await world();
    const out = await ask(w);
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    if (!out.ok) return;
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["state"]).toBe("cooling_off");
    expect(row["last_reason_code"]).toBe("notifications_delivered");
    expect([...(row["verification_steps"] as string[])].sort()).toEqual(["org_owner_notified", "platform_notified", "subject_contact_notified"]);
    expect(String(row["cancel_token_hash"])).toMatch(/^[0-9a-f]{64}$/);
    const left = (await admin.query("SELECT EXTRACT(EPOCH FROM (cooling_off_until - clock_timestamp()))::float8 AS s FROM recovery_requests WHERE recovery_id = $1", [out.recovery_id])).rows[0].s as number;
    expect(left).toBeGreaterThan(86_400 - 10);
    expect(left).toBeLessThanOrEqual(86_400);
    const rows = await notificationsOf(w.org.tenant, out.recovery_id);
    expect(rows.map((r) => [r.target_role, r.state, r.purpose, r.channel_kind, r.outcome_code])).toEqual([["platform", "sent", "requested", "telegram", null], ["subject", "sent", "requested", "telegram", null], ["org_owner", "sent", "requested", "telegram", null]]);
    expect(rows[0]?.contact_ref).toBeNull();
    expect(rows[1]?.contact_ref).toBe(w.subjectContact);
    const audits = [await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.notified), await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cooling_off)];
    expect(audits[0]).toHaveLength(1);
    expect(audits[0]?.[0]).toMatchObject({ decision: "ALLOW", reason: "notifications_delivered", payload: { kind: "lost_device", state: "cooling_off", sent: 3 } });
    expect(audits[1]).toHaveLength(1);
  });

  it("meldingene: plattform og org-eier får den korte malen UTEN tenant, id eller token; subjektet får organisasjon, id og engangskoden; ÉN melding per mottaker", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    expect(w.transport.sent).toHaveLength(3);
    const platform = w.transport.textsTo(PLATFORM_CHAT)[0] ?? "";
    const owner = w.transport.textsTo(OWNER_CHAT)[0] ?? "";
    const subject = w.transport.textsTo(SUBJECT_CHAT)[0] ?? "";
    const shortRef = createHash("sha256").update(out.recovery_id).digest("hex").slice(0, 12);
    for (const text of [platform, owner]) {
      expect(text).toBe(`JARVIS GJENOPPRETTING; STARTET; type: lost_device; tid: ${text.slice(text.indexOf("tid: ") + 5, text.indexOf("; ref:"))}; ref: ${shortRef}`);
      expect(text).not.toContain(w.org.tenant);
      expect(text).not.toContain(out.recovery_id);
      expect(text).not.toContain("rct_");
    }
    expect(subject).toContain(`org: ${w.org.tenant}`);
    expect(subject).toContain(`ref: ${out.recovery_id}`);
    const token = tokenIn(subject);
    expect(token).toMatch(RECOVERY_CANCEL_TOKEN_RE);
    // databasen har KUN hashen av tokenet
    expect((await rowOf(w.org.tenant, out.recovery_id))["cancel_token_hash"]).toBe(createHash("sha256").update(token).digest("hex"));
    // legitimasjonen er plattformkanalens (samme for alle mottakere), og adressene er mottakernes
    expect(new Set(w.transport.sent.map((s) => s.credential))).toEqual(new Set([BOT_CREDENTIAL]));
    expect(w.transport.sent.map((s) => s.recipient).sort()).toEqual([OWNER_CHAT, PLATFORM_CHAT, SUBJECT_CHAT].sort());
  });

  it("uten org-eier-kontakt og uten subjektkontakt varsles kun plattformen (ikke en feil); recovery går likevel videre til cooling_off, men uten engangskode til noen", async () => {
    const w = await world({ subjectContact: false, ownerContact: false });
    const out = await ask(w);
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    expect(w.transport.sent).toHaveLength(1);
    expect(w.transport.sent[0]?.recipient).toBe(PLATFORM_CHAT);
    expect(JSON.stringify(w.transport.sent)).not.toContain("rct_");
    if (out.ok) expect([...((await rowOf(w.org.tenant, out.recovery_id))["verification_steps"] as string[])]).toEqual(["platform_notified"]);
  });

  it("en konfigurert nedkjøling (172800 s) brukes, og et gulv under 3600 s er en konstruksjonsfeil i konfigurasjonen (kontrakten), aldri stille hevet", async () => {
    const w = await world({ coolingOffS: 172_800 });
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    expect((await rowOf(w.org.tenant, out.recovery_id))["cooling_off_s"]).toBe(172_800);
    const bad = await world({ coolingOffS: 3_599 });
    expect(await ask(bad)).toEqual({ ok: false, code: "cooling_off_invalid" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [bad.org.tenant])).rows[0].n).toBe(0);
  });

  it("advance er idempotent: en andre kjøring på en rad som ikke er `requested` gjør ingenting og sender ingenting", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const before = w.transport.sent.length;
    expect(await w.service.advance(w.org.tenant, out.recovery_id)).toEqual({ ok: false, code: "not_requested" });
    expect(await w.service.advance(w.org.tenant, "rec-00000000-0000-0000-0000-000000000000")).toEqual({ ok: false, code: "not_found" });
    expect(await w.service.advance("T-ugyldig", out.recovery_id)).toEqual({ ok: false, code: "not_found" });
    expect(w.transport.sent).toHaveLength(before);
  });
});

describe("C: en varsling som feiler er ALDRI stille (blocked_notification, forløpet går ikke videre)", () => {
  const blockedWith = async (w: World, reason: string): Promise<string> => {
    const out = await ask(w);
    expect(out).toMatchObject({ ok: true, state: "blocked_notification" });
    if (!out.ok) throw new Error("forventet ok");
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["state"]).toBe("blocked_notification");
    expect(row["last_reason_code"]).toBe(reason);
    expect(row["cooling_off_until"]).toBeNull();
    const audit = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked);
    expect(audit.at(-1)).toMatchObject({ decision: "DENY", reason, payload: { state: "blocked_notification", code: reason, recovery_id: out.recovery_id } });
    expect(w.sink.signals.filter((s) => s.kind === "recovery_blocked_notification")).toHaveLength(1);
    return out.recovery_id;
  };

  it("plattformtransporten feiler: blokkert (notification_failed), raden er `failed` med en lukket kode, og et flyktig svar prøves to ganger", async () => {
    const w = await world();
    w.transport.failures.set(PLATFORM_CHAT, "transport_unreachable");
    const id = await blockedWith(w, "notification_failed");
    expect(w.transport.attempts.get(PLATFORM_CHAT)).toBe(2);
    const rows = await notificationsOf(w.org.tenant, id);
    expect(rows.find((r) => r.target_role === "platform")).toMatchObject({ state: "failed", outcome_code: "transport_unreachable" });
  });

  it("en avvist melding prøves ikke på nytt (ett forsøk), og en transport som kaster er en feil, aldri et unntak ut", async () => {
    const w = await world();
    w.transport.failures.set(PLATFORM_CHAT, "transport_rejected");
    await blockedWith(w, "notification_failed");
    expect(w.transport.attempts.get(PLATFORM_CHAT)).toBe(1);
    const thrower = await world();
    thrower.transport.throwing.add(PLATFORM_CHAT);
    await blockedWith(thrower, "notification_failed");
  });

  it("plattformkanalen er ikke konfigurert: blokkert (no_recipient); ingen melding går ut til noen", async () => {
    const w = await world({ platform: false });
    await blockedWith(w, "no_recipient");
    expect(w.transport.sent).toEqual([]);
  });

  it("DELVIS feil er fortsatt blokkert: plattformen er levert, men subjektets melding feilet (en registrert kontakt som ikke nås hoppes aldri over)", async () => {
    const w = await world();
    w.transport.failures.set(SUBJECT_CHAT, "transport_unreachable");
    const id = await blockedWith(w, "notification_failed");
    const rows = await notificationsOf(w.org.tenant, id);
    expect(rows.map((r) => [r.target_role, r.state])).toEqual([["platform", "sent"], ["subject", "failed"], ["org_owner", "sent"]]);
  });

  it("en kontakt hvis hemmelighet er utilgjengelig eller mangler er en feilet rad (blokkert), ikke en hoppet-over", async () => {
    const down = await world();
    down.secrets.unavailableFor.add(`${PATH}|${recoveryContactSecretKey(down.org.tenant, down.cast.person)}`);
    const id = await blockedWith(down, "notification_failed");
    expect((await notificationsOf(down.org.tenant, id)).find((r) => r.target_role === "subject")).toMatchObject({ state: "failed", outcome_code: "contact_unavailable" });
    const missing = await world();
    missing.secrets.values.delete(`${PATH}|${recoveryContactSecretKey(missing.org.tenant, missing.owner.person)}`);
    const id2 = await blockedWith(missing, "notification_failed");
    expect((await notificationsOf(missing.org.tenant, id2)).find((r) => r.target_role === "org_owner")).toMatchObject({ state: "failed", outcome_code: "contact_missing" });
    const badShape = await world();
    badShape.secrets.set(PATH, recoveryContactSecretKey(badShape.org.tenant, badShape.cast.person), "ikke-en-chat-id");
    const id3 = await blockedWith(badShape, "notification_failed");
    expect((await notificationsOf(badShape.org.tenant, id3)).find((r) => r.target_role === "subject")).toMatchObject({ state: "failed", outcome_code: "contact_invalid" });
  });

  it("en kontakt med en annen kanaltype enn plattformkanalen kan ikke leveres (én legitimasjon): blokkert", async () => {
    const w = await world({ subjectContact: false });
    await addActiveContact(db, w.org.tenant, w.cast.person, "sms", PATH);
    w.secrets.set(PATH, recoveryContactSecretKey(w.org.tenant, w.cast.person), FAKE_SMS_NUMBER);
    const id = await blockedWith(w, "notification_failed");
    expect((await notificationsOf(w.org.tenant, id)).find((r) => r.target_role === "subject")).toMatchObject({ state: "failed", outcome_code: "channel_config_invalid" });
  });

  it("en blokkert recovery kan ikke gå videre (terminal), og en ny kan først startes etter gulv-pausen", async () => {
    const w = await world();
    w.transport.failures.set(PLATFORM_CHAT, "transport_rejected");
    const id = await blockedWith(w, "notification_failed");
    for (const target of ["cooling_off", "awaiting_approval", "approved", "completed", "notifying", "requested"]) {
      await expect(admin.query("UPDATE recovery_requests SET state = $2 WHERE recovery_id = $1", [id, target]), target).rejects.toMatchObject({ code: "23514" });
    }
    expect(await ask(w)).toEqual({ ok: false, code: "recovery_pause" });
  });

  it("en signalmottaker som kaster endrer ikke løpet (feilen telles)", async () => {
    const sink = new RecordingRecoverySignalSink(new Error("mottakeren er nede"));
    const w = await world({ service: { signals: sink } });
    expect(await ask(w)).toMatchObject({ ok: true, state: "cooling_off" });
    expect(w.service.stats().signal_failures).toBeGreaterThanOrEqual(1);
  });
});

describe("D: rategrenser (teller-lager for ALLE utfall, per klasse) og én åpen", () => {
  /** Ett forsøk (tenanten og subjektet fra verdenen) på det injiserte tidspunktet; lesing OG skriving av teller-lageret følger samme klokke. */
  const attempt = async (w: World, atMs: number | null, over: Partial<{ via: RecoveryInitiationChannel; source: string; person: string }> = {}) => {
    w.clock.ms = atMs;
    return w.service.request({ tenant_id: w.org.tenant, person_id: over.person ?? w.cast.person, kind: "lost_device", via: over.via ?? "authenticated_session", source: over.source ?? "sess-a" });
  };
  /** Avslutter en åpen recovery som operatør (admin; avbruddet har ingen autentisert vei lenger), så neste forsøk ikke møter åpen-sperren. */
  const closeOpen = async (w: World, person = w.cast.person): Promise<void> => {
    await admin.query("UPDATE recovery_requests SET state = 'cancelled', last_reason_code = 'cancelled_by_owner' WHERE tenant_id = $1 AND person_id = $2 AND state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')", [w.org.tenant, person]);
  };
  const BASE = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const members = async (w: World, n: number): Promise<SigningCast[]> => {
    const out: SigningCast[] = [];
    for (let i = 0; i < n; i += 1) {
      const person = await newSigningCast(db, "mc4brec");
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person.person, w.org.tenant]);
      out.push(person);
    }
    return out;
  };

  it("gulv-pausen (autentisert klasse): en ny forespørsel under 600 s etter forrige FORSØK (alle utfall) nektes, ved nøyaktig 600 s går den; også en nektet forsøk starter pausen på nytt", async () => {
    const w = await world();
    let last = BASE;
    expect(await attempt(w, last)).toMatchObject({ ok: true });
    // under 600 s etter FORRIGE tikk er det pause, og hvert nektet forsøk er selv et tikk som starter pausen på nytt
    for (const gap of [599_999, 1, 599_999]) {
      last += gap;
      expect(await attempt(w, last), `${gap} ms etter forrige tikk`).toEqual({ ok: false, code: "recovery_pause" });
    }
    // nøyaktig 600 s etter forrige tikk er pausen over: da er det åpen-sperren som gjelder (og forsøket telles som already_open)
    last += 600_000;
    expect(await attempt(w, last)).toEqual({ ok: false, code: "already_open" });
    expect(w.sink.kinds().filter((k) => k === "recovery_rate_limited")).toHaveLength(3);
    const limited = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.rate_limited);
    expect(limited).toHaveLength(3);
    expect(limited[0]).toMatchObject({ decision: "DENY", reason: "recovery_pause", payload: { code: "recovery_pause" } });
    expect(await attemptCount(db, w.org.tenant, { via: "authenticated_session" })).toBe(5);
    expect(await attemptCount(db, w.org.tenant, { outcome: "rate_limited" })).toBe(3);
    expect(await attemptCount(db, w.org.tenant, { outcome: "already_open" })).toBe(1);
    expect(await attemptCount(db, w.org.tenant, { outcome: "started" })).toBe(1);
  });

  it("subjekt (uautentisert klasse): 3 forsøk per døgn fra SAMME kilde (startede fra enhver kilde og alle utfall fra forsøkets egen kilde teller, også already_open; WP-SECFIX6, R12); det 4. nektes, og vinduet er ekskluderende ved likhet (nøyaktig ett døgn gammelt teller ikke)", async () => {
    const seed = async (): Promise<World> => {
      const w = await world();
      expect(await attempt(w, BASE, { via: "unauthenticated_web", source: "ip-1" })).toMatchObject({ ok: true });
      for (const [i, outcome] of [[1, "already_open"], [2, "already_open"]] as const) {
        expect(await attempt(w, BASE + i * 700_000, { via: "unauthenticated_web", source: "ip-1" }), outcome).toEqual({ ok: false, code: "already_open" });
      }
      return w;
    };
    const w = await seed();
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web" })).toBe(3);
    expect(await attempt(w, BASE + 3 * 700_000, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    // 1 ms før det eldste faller ut: fortsatt nådd; nøyaktig ved utløpet: to igjen i vinduet, så det er plass (egen verden: det nektede forsøket over er selv et tikk som starter pausen på nytt)
    const edge = await seed();
    expect(await attempt(edge, BASE + DAY - 1, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    const free = await seed();
    expect(await attempt(free, BASE + DAY, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "already_open" });
    // kvoten er KUN for den uautentiserte klassen: tre uautentiserte forsøk stopper aldri en autentisert start (eller operatøren) for samme subjekt
    const victim = await seed();
    await closeOpen(victim);
    expect(await attempt(victim, BASE + 4 * 700_000, { via: "authenticated_session", source: "sess-legit" })).toMatchObject({ ok: true });
  });

  it("kilde: 5 forsøk per time fra samme kilde (på tvers av subjekter i tenanten); det 6. nektes, vinduet er ekskluderende ved likhet; en annen kilde og en annen tenant (samme kildestreng) påvirkes ikke", async () => {
    const w = await world();
    const people = await members(w, 8);
    const from = (index: number, atMs: number, source: string) => attempt(w, atMs, { person: (people[index] as SigningCast).person, source });
    for (let i = 0; i < 5; i += 1) expect((await from(i, BASE, "samme-kilde")).ok, `forespørsel ${i}`).toBe(true);
    expect(await from(5, BASE + HOUR - 1, "samme-kilde")).toEqual({ ok: false, code: "recovery_source_rate_limited" });
    // ved nøyaktig én time er de fem første falt ut av vinduet (kun det nektede forsøket står igjen)
    expect((await from(6, BASE + HOUR, "samme-kilde")).ok).toBe(true);
    expect((await from(7, BASE, "annen-kilde")).ok).toBe(true);
    const other = await world();
    other.clock.ms = BASE;
    expect((await other.service.request({ tenant_id: other.org.tenant, person_id: other.cast.person, kind: "lost_device", via: "authenticated_session", source: "samme-kilde" })).ok).toBe(true);
    // kilden er skopet per tenant og per klasse: de fem tikkene over er `authenticated_session`, så en uautentisert start fra samme kildestreng er ikke berørt
    const fresh = await world();
    fresh.clock.ms = BASE;
    for (let i = 0; i < 5; i += 1) {
      const [person] = await members(fresh, 1);
      expect((await fresh.service.request({ tenant_id: fresh.org.tenant, person_id: (person as SigningCast).person, kind: "lost_device", via: "authenticated_session", source: "klasse-kilde" })).ok).toBe(true);
    }
    expect(await fresh.service.request({ tenant_id: fresh.org.tenant, person_id: fresh.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "klasse-kilde" })).toMatchObject({ ok: true });
  });

  it("tenant (uautentisert klasse): taket per time nektes uansett kilde og subjekt, og lageret vokser ALDRI forbi record_cap, per KATEGORI (tellende utfall for seg, nektede og ukjente for seg: fiks-runde 2, A-M1); en autentisert start og operatøren er upåvirket", async () => {
    const limits = { ...RECOVERY_RATE_DEFAULTS, per_subject: { max: 1000, window_s: 86_400 }, per_source: { max: 1000, window_s: 3_600 }, per_tenant: { max: 3, window_s: 3_600, record_cap: 5 }, platform: { max: 1000, window_s: 3_600 } };
    const w = await world({ service: { limits } });
    const people = await members(w, 10);
    const unauth = (index: number) => attempt(w, BASE, { via: "unauthenticated_web", person: (people[index] as SigningCast).person, source: `ip-${index}` });
    // medlemmene har ingen kontakt: `no_contact` er et UTFALL mot et ekte subjekt som teller mot tenant-taket (uten å sende noe)
    for (let i = 0; i < 3; i += 1) expect(await unauth(i), `forsøk ${i}`).toEqual({ ok: false, code: "no_contact" });
    for (let i = 3; i < 10; i += 1) expect(await unauth(i), `nektet ${i}`).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
    // record_cap = 5 per kategori: de tre tellende er lagret, og av de sju nektede (en egen kategori) er kun de fem første lagret
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "no_contact" })).toBe(3);
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web", outcome: "rate_limited" })).toBe(5);
    expect(await attemptCount(db, w.org.tenant, { via: "unauthenticated_web" })).toBe(8);
    expect(w.transport.sent).toEqual([]);
    // en autentisert start for subjektet er upåvirket av flommen, og operatøren er unntatt
    expect(await attempt(w, BASE + HOUR, { via: "authenticated_session", source: "sess-legit" })).toMatchObject({ ok: true });
    expect(await attempt(w, BASE + HOUR, { via: "operator_cli", source: "" })).toMatchObject({ ok: false, code: "already_open" });
    // vinduet er en time: etter det er det plass igjen
    expect(await attempt(w, BASE + 2 * HOUR, { via: "unauthenticated_web", person: (people[0] as SigningCast).person, source: "ip-0" })).toEqual({ ok: false, code: "no_contact" });
  });

  it("plattform (uautentisert klasse, kun i prosessen): startene som faktisk sender varsler er begrenset per time uansett tenant; en autentisert start og operatøren er upåvirket", async () => {
    const limits = { ...RECOVERY_RATE_DEFAULTS, platform: { max: 2, window_s: 3_600 } };
    const a = await world({ service: { limits } });
    // telleren er ÉN instans sin (i prosessen): tre forskjellige personer i ÉN verden, alle med kontakt
    const people = await members(a, 3);
    for (const person of people) {
      const key = recoveryContactSecretKey(a.org.tenant, person.person);
      await addActiveContact(db, a.org.tenant, person.person, "telegram", PATH, key);
      a.secrets.set(PATH, key, SUBJECT_CHAT);
    }
    const go = (index: number) => attempt(a, BASE, { via: "unauthenticated_web", person: (people[index] as SigningCast).person, source: `ip-${index}` });
    expect(await go(0)).toMatchObject({ ok: true });
    expect(await go(1)).toMatchObject({ ok: true });
    expect(await go(2)).toEqual({ ok: false, code: "recovery_platform_rate_limited" });
    expect((await attempt(a, BASE + 1_000, { via: "authenticated_session", source: "sess-ok" })).ok).toBe(true);
    // vinduet er en time: nøyaktig en time etter de to første er plassen frigjort
    expect(await attempt(a, BASE + HOUR, { via: "unauthenticated_web", person: (people[2] as SigningCast).person, source: "ip-9" })).toMatchObject({ ok: true });
  });

  it("operatør (operator_cli) er UNNTATT subjekt-, kilde- og pausegrensene (en angriper kan aldri sperre en nødstart) og telles ikke; revisjon beholdes", async () => {
    const w = await world();
    // tre uautentiserte forsøk fra samme kilde (alle utfall fra forsøkets egen kilde teller; WP-SECFIX6, R12) fyller subjektkvoten og pausen
    expect(await attempt(w, BASE, { via: "unauthenticated_web", source: "ip-1" })).toMatchObject({ ok: true });
    expect(await attempt(w, BASE + 700_000, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "already_open" });
    expect(await attempt(w, BASE + 1_400_000, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "already_open" });
    expect(await attempt(w, BASE + 1_400_001, { via: "unauthenticated_web", source: "ip-1" })).toEqual({ ok: false, code: "recovery_pause" });
    const before = await attemptCount(db, w.org.tenant);
    // operatøren avløser den ubekreftede forespørselen og går rett gjennom
    const out = await attempt(w, BASE + 1_400_002, { via: "operator_cli", source: "" });
    expect(out).toMatchObject({ ok: true });
    expect(await attemptCount(db, w.org.tenant)).toBe(before);
    expect(await attemptCount(db, w.org.tenant, { via: "operator_cli" })).toBe(0);
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.requested)).at(-1)).toMatchObject({ payload: { via: "operator_cli" } });
    // ... og en andre operatørstart rett etter får åpen-sperren (ikke en rategrense)
    const blockedBefore = (await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).length;
    expect(await attempt(w, BASE + 1_400_003, { via: "operator_cli", source: "" })).toEqual({ ok: false, code: "already_open" });
    // (fiks-runde 1, RL01) revisjonen beholdes også for en unntatt start: det avviste forsøket er en `recovery.blocked`-rad (ingen tikk lagres)
    const blocked = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked);
    expect(blocked).toHaveLength(blockedBefore + 1);
    expect(blocked.at(-1)).toMatchObject({ decision: "DENY", reason: "already_open", person_id: w.cast.person, payload: { code: "already_open", via: "operator_cli" } });
    expect(await attemptCount(db, w.org.tenant, { via: "operator_cli" })).toBe(0);
  });

  /** Skriver et tikk direkte i teller-lageret (admin) for subjektet i verdenen, `agoMs` før `BASE`; referansene er HMAC som tjenesten selv ville laget. */
  const seedTick = async (w: World, via: "unauthenticated_web" | "authenticated_session", agoMs: number, over: { person?: string; sourceTag?: string } = {}): Promise<void> => {
    await admin.query("INSERT INTO recovery_attempts (tenant_id, attempt_id, at, via, subject_ref, source_ref, outcome) VALUES ($1, $2, to_timestamp($3::double precision / 1000.0), $4, $5, $6, 'already_open')", [
      w.org.tenant, `att-${randomUUID()}`, BASE - agoMs, via, hmacRef("subject", w.org.tenant, over.person ?? w.cast.person), hmacRef("source", w.org.tenant, over.sourceTag ?? `seed-${randomUUID()}`)
    ]);
  };

  it("(fiks-runde 1, RL10/RL15) klassene er isolert: autentiserte forsøk for subjektet teller verken mot den uautentiserte subjektkvoten eller pausen, og et uautentisert forsøk starter ingen pause for en autentisert start; samme klasse og kilde gir pause, en annen kilde gjør ikke (WP-SECFIX6, R12)", async () => {
    // (1) tre AUTENTISERTE tikk (eldre enn pausen, innenfor døgnet) fyller ikke den uautentiserte subjektkvoten på 3
    const quota = await world();
    for (let i = 0; i < 3; i += 1) await seedTick(quota, "authenticated_session", 3 * HOUR + i);
    expect(await attempt(quota, BASE, { via: "unauthenticated_web", source: "ip-iso-1" })).toMatchObject({ ok: true });
    // (2) et autentisert tikk for 60 s siden starter ingen pause for en uautentisert forespørsel
    const pauseA = await world();
    await seedTick(pauseA, "authenticated_session", 60_000);
    expect(await attempt(pauseA, BASE, { via: "unauthenticated_web", source: "ip-iso-2" })).toMatchObject({ ok: true });
    // (3) og omvendt: et uautentisert tikk for 60 s siden starter ingen pause for en autentisert start
    const pauseB = await world();
    await seedTick(pauseB, "unauthenticated_web", 60_000);
    expect(await attempt(pauseB, BASE, { via: "authenticated_session", source: "sess-iso-3" })).toMatchObject({ ok: true });
    // kontroll: SAMME klasse OG samme kilde gir pause (ellers viste testen over ingenting); et nektet tikk fra en ANNEN kilde gir ingen pause (WP-SECFIX6, R12)
    const same = await world();
    await seedTick(same, "unauthenticated_web", 60_000, { sourceTag: "ip-iso-4" });
    expect(await attempt(same, BASE, { via: "unauthenticated_web", source: "ip-iso-4" })).toEqual({ ok: false, code: "recovery_pause" });
    const sameAuth = await world();
    await seedTick(sameAuth, "authenticated_session", 60_000, { sourceTag: "sess-iso-5" });
    expect(await attempt(sameAuth, BASE, { via: "authenticated_session", source: "sess-iso-5" })).toEqual({ ok: false, code: "recovery_pause" });
    const foreign = await world();
    await seedTick(foreign, "unauthenticated_web", 60_000);
    expect(await attempt(foreign, BASE, { via: "unauthenticated_web", source: "ip-iso-6" })).toMatchObject({ ok: true });
  });

  it("(fiks-runde 1, RL13) tenantvinduet er ekskluderende ved likhet: tre uautentiserte tikk som er NØYAKTIG én time gamle teller ikke (taket er 3), ett ms yngre teller", async () => {
    const limits = { ...RECOVERY_RATE_DEFAULTS, per_subject: { max: 1000, window_s: 86_400 }, per_source: { max: 1000, window_s: 3_600 }, per_tenant: { max: 3, window_s: 3_600, record_cap: 100 }, platform: { max: 1000, window_s: 3_600 } };
    const run = async (agoMs: number): Promise<unknown> => {
      const w = await world({ service: { limits } });
      const [person] = await members(w, 1);
      for (let i = 0; i < 3; i += 1) await seedTick(w, "unauthenticated_web", agoMs, { person: `p-seed-${i}-${randomUUID()}` });
      // medlemmet har ingen kontakt: er det ikke rategrensen som stopper, er utfallet `no_contact` (et utfall som teller, uten å sende noe)
      return attempt(w, BASE, { via: "unauthenticated_web", person: (person as SigningCast).person, source: "ip-edge" });
    };
    expect(await run(HOUR)).toEqual({ ok: false, code: "no_contact" });
    expect(await run(HOUR - 1)).toEqual({ ok: false, code: "recovery_tenant_rate_limited" });
  });

  it("én åpen per subjekt: en andre mens en er åpen gir already_open (databasens unike indeks; revisjon og signal), og etter at den første er avsluttet kan en ny startes", async () => {
    const w = await world();
    const first = await attempt(w, BASE, { source: "a" });
    if (!first.ok) throw new Error("forventet ok");
    expect(await attempt(w, BASE + 700_000, { source: "b" })).toEqual({ ok: false, code: "already_open" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ reason: "already_open", payload: { code: "already_open" } });
    expect(w.sink.kinds()).toContain("recovery_conflict");
    await closeOpen(w);
    expect(await attempt(w, BASE + 1_400_000, { source: "c" })).toMatchObject({ ok: true });
    // databasen alene stopper en duplikat selv om koden ikke gjorde det
    await expect(admin.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, 'rec-00000000-0000-0000-0000-00000000aaaa', $2, 'lost_device', 'operator_cli', 86400, now() + interval '8 days', 'corr-duplikat-1')", [w.org.tenant, w.cast.person])).rejects.toMatchObject({ code: "23505" });
  });

  it("teller-lageret: kun KJENTE tenanter får rader (en ukjent tenant gir aldri en rad), referansene er HMAC (aldri en rå id), og tick rydder rader eldre enn 25 timer og røper ikke antall for andre", async () => {
    const w = await world();
    expect(await attempt(w, null, { via: "unauthenticated_web", source: "203.0.113.9" })).toMatchObject({ ok: true });
    // en ukjent tenant: ingen rad noe sted (FK ville uansett avvist den), og ingen feil ut
    expect(await w.service.request({ tenant_id: "t-ukjent-mc4b", person_id: w.cast.person, kind: "lost_device", via: "unauthenticated_web", source: "x" })).toEqual({ ok: false, code: "membership_unusable" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_attempts WHERE tenant_id = 't-ukjent-mc4b'")).rows[0].n).toBe(0);
    const rows = (await admin.query("SELECT subject_ref, source_ref FROM recovery_attempts WHERE tenant_id = $1", [w.org.tenant])).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(w.cast.person);
    // rydding: en rad som er 26 timer gammel slettes av tick, en 24 timer gammel står igjen (subjektvinduet er 24 t)
    await shiftAttempts(db, w.org.tenant, 26 * 3_600);
    const fresh = await world();
    expect(await attempt(fresh, null, { via: "unauthenticated_web", source: "203.0.113.10" })).toMatchObject({ ok: true });
    await shiftAttempts(db, fresh.org.tenant, 24 * 3_600);
    const summary = await w.service.tick();
    expect(summary.attempts_pruned).toBeGreaterThanOrEqual(1);
    expect(await attemptCount(db, w.org.tenant)).toBe(0);
    expect(await attemptCount(db, fresh.org.tenant)).toBe(1);
  });
});

describe("E: avbrudd (KUN engangs-token, operatør og eier; det autentiserte avbruddet er fjernet)", () => {
  it("det finnes INGEN autentisert avbruddsvei i tjenesten (en `limited` enhets passive grant kunne avbryte offerets legitime recovery): kun token, operatør (admin) og eier", async () => {
    const w = await world();
    expect((w.service as unknown as Record<string, unknown>)["cancelBySubject"]).toBeUndefined();
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(w.service)).filter((name) => /cancel/i.test(name)).sort();
    expect(methods).toEqual(["cancelWhere", "cancelWithToken"]);
  });

  it("token-avbruddet: cancelled (cancelled_by_token), revisjon og signal, plattformen og org-eier varsles (AVBRUTT, uten kode), og subjektet selv ser aldri en annen kode enn den fra utsendelsen", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const token = tokenIn(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    const before = w.transport.sent.length;
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token })).toEqual({ ok: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_token" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled))[0]).toMatchObject({ decision: "ALLOW", reason: "cancelled_by_token", payload: { state: "cancelled", code: "cancelled_by_token" } });
    expect(w.sink.signals.find((s) => s.kind === "recovery_cancelled")).toMatchObject({ code: "cancelled_by_token", recovery_id: out.recovery_id });
    const after = w.transport.sent.slice(before).map((s) => s.text);
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const text of after) { expect(text).toContain("AVBRUTT"); expect(text).not.toContain("rct_"); expect(text).not.toContain("rcf_"); }
  });

  it("engangs-token: avbryter ÉN gang; replay, feil token, token for en annen recovery/tenant og en terminal recovery gir ALLE det samme svaret (`ok: false`)", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const token = tokenIn(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    const wrong = `rct_${"0".repeat(48)}`;
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: wrong })).toEqual({ ok: false });
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: "ikke-et-token" })).toEqual({ ok: false });
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: "rec-00000000-0000-0000-0000-000000000000", token })).toEqual({ ok: false });
    expect(await w.service.cancelWithToken({ tenant_id: "t-annen-tenant", recovery_id: out.recovery_id, token })).toEqual({ ok: false });
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("cooling_off");
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token })).toEqual({ ok: true });
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_token" });
    expect(row["cancel_token_used_at"]).not.toBeNull();
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token })).toEqual({ ok: false });
    // tokenet kan heller ikke avbryte en ANNEN åpen recovery for samme person (id-en er bundet)
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).filter((a) => a.reason === "cancelled_by_token")).toHaveLength(1);
    expect(JSON.stringify(await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled))).not.toContain(token);
  });

  it("et token fra en ANNEN recovery avbryter ikke denne (hashen er bundet til raden)", async () => {
    const a = await world();
    const b = await world();
    const outA = await ask(a);
    const outB = await ask(b);
    if (!outA.ok || !outB.ok) throw new Error("forventet ok");
    const tokenB = tokenIn(b.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    expect(await a.service.cancelWithToken({ tenant_id: a.org.tenant, recovery_id: outA.recovery_id, token: tokenB })).toEqual({ ok: false });
    expect((await rowOf(a.org.tenant, outA.recovery_id))["state"]).toBe("cooling_off");
  });

  it("databasen avviser å bruke et token uten at raden er avbrutt og å endre hashen etter at den er satt", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    await expect(admin.query("UPDATE recovery_requests SET cancel_token_used_at = now() WHERE recovery_id = $1", [out.recovery_id])).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("UPDATE recovery_requests SET cancel_token_hash = $2 WHERE recovery_id = $1", [out.recovery_id, "a".repeat(64)])).rejects.toMatchObject({ code: "23514" });
  });
});

describe("F: tick (nedkjøling utløpt, utløp, gammel requested/notifying)", () => {
  it("en cooling_off hvis nedkjøling er utløpt går til awaiting_approval (databasens klokke; trinnet cooling_off_elapsed) og revideres; en som ikke er utløpt røres ikke", async () => {
    const w = await world();
    const hot = await ask(w);
    if (!hot.ok) throw new Error("forventet ok");
    const waiting = await world();
    const cool = await ask(waiting);
    if (!cool.ok) throw new Error("forventet ok");
    await shiftRecovery(db, waiting.org.tenant, cool.recovery_id, 86_401);
    const summary = await w.service.tick();
    expect(summary.awaiting_approval).toBeGreaterThanOrEqual(1);
    expect((await rowOf(w.org.tenant, hot.recovery_id))["state"]).toBe("cooling_off");
    const row = await rowOf(waiting.org.tenant, cool.recovery_id);
    expect(row).toMatchObject({ state: "awaiting_approval", last_reason_code: "cooling_off_elapsed" });
    expect([...(row["verification_steps"] as string[])]).toContain("cooling_off_elapsed");
    expect(await auditOf(db, waiting.org.tenant, RECOVERY_AUDIT_TYPES.awaiting_approval)).toHaveLength(1);
    // idempotent
    expect((await w.service.tick()).awaiting_approval).toBe(0);
  });

  it("levetiden: en åpen recovery hvis utløp er passert blir expired (revisjon og signal), også i awaiting_approval", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    await shiftRecovery(db, w.org.tenant, out.recovery_id, 86_400 + 8 * 86_400 + 5);
    const summary = await w.service.tick();
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "expired", last_reason_code: "expired" });
    expect(w.sink.kinds()).toContain("recovery_expired");
    expect(await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.expired)).toHaveLength(1);
    const staged = await world();
    const second = await ask(staged);
    if (!second.ok) throw new Error("forventet ok");
    await shiftRecovery(db, staged.org.tenant, second.recovery_id, 86_401);
    await staged.service.tick();
    expect((await rowOf(staged.org.tenant, second.recovery_id))["state"]).toBe("awaiting_approval");
    await shiftRecovery(db, staged.org.tenant, second.recovery_id, 8 * 86_400);
    await staged.service.tick();
    expect((await rowOf(staged.org.tenant, second.recovery_id))["state"]).toBe("expired");
  });

  it("en `notifying`-rad som står igjen (prosessen døde midt i utsendelsen) blokkeres først etter 15 min (mange mottakere x to forsøk x 10 s kan overstige de gamle fem minuttene): utfallet er ukjent og er aldri stille", async () => {
    const w = await world();
    const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    await admin.query("UPDATE recovery_requests SET state = 'notifying' WHERE recovery_id = $1", [out.recovery_id]);
    await admin.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await admin.query("UPDATE recovery_requests SET updated_at = updated_at - interval '6 minutes' WHERE recovery_id = $1", [out.recovery_id]);
    await admin.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    // 6 minutter: utsendelsen kan fortsatt pågå (en tung kø er ikke en hengt prosess)
    expect((await w.service.tick()).blocked).toBe(0);
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("notifying");
    await admin.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await admin.query("UPDATE recovery_requests SET updated_at = updated_at - interval '10 minutes' WHERE recovery_id = $1", [out.recovery_id]);
    await admin.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    expect((await w.service.tick()).blocked).toBeGreaterThanOrEqual(1);
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "blocked_notification", last_reason_code: "notification_failed" });
    expect(w.sink.kinds()).toContain("recovery_blocked_notification");
  });

  it("en `requested`-rad som står (varslingen ble aldri startet) varsles av tick etter 60 s", async () => {
    const w = await world();
    const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    expect((await w.service.tick()).advanced).toBe(0);
    await admin.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await admin.query("UPDATE recovery_requests SET updated_at = updated_at - interval '2 minutes' WHERE recovery_id = $1", [out.recovery_id]);
    await admin.query("ALTER TABLE recovery_requests ENABLE TRIGGER recovery_requests_guard");
    expect((await w.service.tick()).advanced).toBeGreaterThanOrEqual(1);
    expect((await rowOf(w.org.tenant, out.recovery_id))["state"]).toBe("cooling_off");
  });
});

describe("G: ingen PII, token eller kilde i noe lager", () => {
  it("revisjon, signaler, recovery-rader og varsel-rader har kun faste koder og id-er: aldri chat-id, token, IP, kildesesjon eller legitimasjon", async () => {
    const w = await world();
    const out = await ask(w, { via: "unauthenticated_web", source: "198.51.100.23" });
    if (!out.ok) throw new Error("forventet ok");
    const subjectText = w.transport.textsTo(SUBJECT_CHAT)[0] ?? "";
    const token = tokenIn(subjectText);
    const confirmToken = confirmTokenIn(subjectText);
    expect(confirmToken).toMatch(RECOVERY_CONFIRM_TOKEN_RE);
    // begge kodene er bekreftet og avbrutt gjennom de ENE veiene (koden fra meldingen), så alle lagre har sett hele flyten
    await w.service.confirmWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token: confirmToken });
    await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token });
    const stores = [
      JSON.stringify((await admin.query("SELECT * FROM audit_events WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_notifications WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_attempts WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify(w.sink.signals)
    ].join("\n");
    for (const secret of [PLATFORM_CHAT, SUBJECT_CHAT, OWNER_CHAT, BOT_CREDENTIAL, "198.51.100.23", token, confirmToken, `sess-${w.org.session}`, w.cast.person]) {
      // personen står i klartekst i revisjonen og recovery-raden (id-ene er pekere); de øvrige hemmelighetene aldri
      if (secret === w.cast.person) continue;
      expect(stores, secret).not.toContain(secret);
    }
    expect(stores).not.toMatch(/rct_[0-9a-f]{8}/);
    expect(stores).not.toMatch(/rcf_[0-9a-f]{8}/);
    // teller-lageret har aldri personen eller kilden i klartekst
    expect(JSON.stringify((await admin.query("SELECT * FROM recovery_attempts WHERE tenant_id = $1", [w.org.tenant])).rows)).not.toContain(w.cast.person);
  });

  it("pekeren i recovery_contacts er den ENESTE kontaktinformasjonen databasen har (sti og nøkkelnavn), og tjenestens objekter gjengir aldri en adresse", async () => {
    const w = await world();
    const contacts = (await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1", [w.org.tenant])).rows as Array<Record<string, unknown>>;
    // nøkkelnavnet er avledet av (tenant, person): 16 hex av en hash, aldri et navn, en id eller en adresse
    expect(contacts.map((c) => [c["secret_path"], c["secret_key"]]).sort()).toEqual([[PATH, recoveryContactSecretKey(w.org.tenant, w.cast.person)], [PATH, recoveryContactSecretKey(w.org.tenant, w.owner.person)]].sort());
    for (const c of contacts) expect(String(c["secret_key"])).toMatch(/^RECOVERY_CONTACT_[0-9A-F]{16}$/);
    const source = new PgRecoveryContactSource({ pool: app, channel: new EnvAlertChannelConfigSource(channelEnv()), secrets: w.secrets });
    const found = await source.forPerson(w.org.tenant, w.cast.person, "subject");
    expect(found.status).toBe("found");
    expect(JSON.stringify(found)).not.toContain(SUBJECT_CHAT);
    expect(String(found.status === "found" ? found.recipient.address : "")).toBe("[redacted]");
    const platform = await source.platform();
    expect(JSON.stringify(platform)).not.toContain(PLATFORM_CHAT);
  });
});

describe("H: kryss-tenant og tilgang", () => {
  it("en recovery i tenant A er usynlig og uavhengig i tenant B: rategrenser, åpen-sperre, token og kontakter er tenant-skopet (RLS)", async () => {
    const a = await world();
    const outA = await ask(a);
    if (!outA.ok) throw new Error("forventet ok");
    // samme person som medlem av en andre tenant starter en egen recovery uten å bli stoppet av A (egen åpen-sperre og egne rategrenser)
    const orgB = await fx.addOrg(a.cast, { deviceKind: "web_browser", profile: { relation: "external", tier: null } });
    const channel = new EnvAlertChannelConfigSource(channelEnv());
    const transport = new FakeRecoveryTransport();
    const b = new RecoveryService({ pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: transport } }), contacts: new PgRecoveryContactSource({ pool: app, channel, secrets: a.secrets }), trustSignals: a.trust });
    const outB = await b.requestAndAdvance({ tenant_id: orgB.tenant, person_id: a.cast.person, kind: "lost_device", via: "authenticated_session", source: "annen-sesjon" });
    expect(outB).toMatchObject({ ok: true });
    const visibleToB = await withTenantTransaction(app, orgB.tenant, async (client) => (await client.query("SELECT recovery_id FROM recovery_requests")).rows as Array<{ recovery_id: string }>);
    expect(visibleToB.map((r) => r.recovery_id)).not.toContain(outA.recovery_id);
    // et token for A virker ikke mot B
    const tokenA = tokenIn(a.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    expect(await b.cancelWithToken({ tenant_id: orgB.tenant, recovery_id: outA.recovery_id, token: tokenA })).toEqual({ ok: false });
    expect((await rowOf(a.org.tenant, outA.recovery_id))["state"]).toBe("cooling_off");
  });

  it("runtime-rollen kan ikke skrive godkjenninger, aktivere succession, opprette custodians eller utstede capabilities, og ikke slette en recovery (kun admin-banen)", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const attempts: Array<[string, string, unknown[]]> = [
      ["recovery_approvals", "INSERT INTO recovery_approvals (tenant_id, recovery_id, approval_id, approver_kind, approver_ref, decision) VALUES ($1, $2, 'apr-00000000-0000-0000-0000-000000000001', 'operator', 'system:operator_cli', 'approve')", [w.org.tenant, out.recovery_id]],
      ["succession_tenants", "INSERT INTO succession_tenants (tenant_id, enabled, enabled_at, enabled_by) VALUES ($1, true, now(), 'system:test')", [w.org.tenant]],
      ["succession_custodians", "INSERT INTO succession_custodians (tenant_id, person_id, added_by) VALUES ($1, $2, 'system:test')", [w.org.tenant, w.owner.person]],
      ["succession_capabilities", "INSERT INTO succession_capabilities (tenant_id, recovery_id, person_id, capability, capability_expires_at) VALUES ($1, $2, $3, 'audit_read', now() + interval '1 day')", [w.org.tenant, out.recovery_id, w.owner.person]],
      ["delete", "DELETE FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [w.org.tenant, out.recovery_id]]
    ];
    for (const [label, sql, params] of attempts) {
      await expect(withTenantTransaction(app, w.org.tenant, (client) => client.query(sql, params)), label).rejects.toMatchObject({ code: "42501" });
    }
  });
});
