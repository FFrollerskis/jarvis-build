import { createHash } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, RECOVERY_CANCEL_TOKEN_RE, type RecoveryInitiationChannel } from "@jarvis/contracts";
import { DeviceTrustService, EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryNotifier, RecoveryService, withTenantTransaction, type RecoveryServiceOptions } from "@jarvis/core";
import { FakeRecoverySecretReader, FakeRecoveryTransport, RecordingRecoverySignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, newSigningCast, type Mc4aHelpers, type SigningCast } from "./support/wpmc4a-db.ts";
import { addActiveContact, auditOf, pinRequestedAt, shiftRecovery } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b K5/K6/K8/K9 (DV6, D-MC-14): recovery-tjenesten (runtime-banen) mot EKTE Postgres som runtime-rolle (RLS) og en ekte `DeviceTrustService`.
 *  A. start: `recovery_started` nedgraderer subjektets enheter, ventende bekreftelser utløper, revisjon og signal · B. varsling og nedkjøling (databasens klokke) · C. varsling som feiler er ALDRI stille (`blocked_notification`)
 *  D. rategrenser og én åpen · E. avbrudd (subjekt og engangs-token) · F. tick (nedkjøling utløpt, utløp, gammel notifying) · G. ingen PII/token i noe lager · H. kryss-tenant og tilgangsregler.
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
    subjectContact = await addActiveContact(db, org.tenant, cast.person, "telegram", PATH, "SUBJECT_CHAT");
    secrets.set(PATH, "SUBJECT_CHAT", SUBJECT_CHAT);
  }
  if (opts.ownerContact !== false) {
    await addActiveContact(db, org.tenant, owner.person, "telegram", PATH, "OWNER_CHAT");
    secrets.set(PATH, "OWNER_CHAT", OWNER_CHAT);
  }
  const channel = new EnvAlertChannelConfigSource(opts.platform === false ? {} : channelEnv());
  const transport = new FakeRecoveryTransport();
  const sink = new RecordingRecoverySignalSink();
  const trust = new DeviceTrustService(app, { mode: opts.trustMode ?? "enforce" });
  const clock: { ms: number | null } = { ms: null };
  // `clock.ms = null` betyr databasens klokke; en test setter en verdi for å flytte «nå» (rategrenser regnes da fra den).
  const service = new RecoveryService({
    pool: app, notifier: new RecoveryNotifier({ channel, transports: { telegram: transport } }), contacts: new PgRecoveryContactSource({ pool: app, channel, secrets }), trustSignals: trust, signals: sink,
    coolingOffS: opts.coolingOffS ?? null, clock: () => clock.ms as number, ...(opts.service ?? {})
  });
  return { cast, owner, org, sink, transport, secrets, service, trust, clock, subjectContact };
}

const ask = (w: World, over: Partial<{ via: RecoveryInitiationChannel; source: string; kind: "lost_device" | "new_passkey" | "account_recovery"; person: string }> = {}) =>
  w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: over.person ?? w.cast.person, kind: over.kind ?? "lost_device", via: over.via ?? "authenticated_session", source: over.source ?? `sess-${w.org.session}` });
const rowOf = async (tenant: string, recoveryId: string) => (await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, recoveryId])).rows[0] as Record<string, unknown>;
const notificationsOf = async (tenant: string, recoveryId: string) => (await admin.query("SELECT seq, target_role, contact_ref, channel_kind, purpose, state, outcome_code FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2 ORDER BY seq", [tenant, recoveryId])).rows as Array<{ seq: number; target_role: string; contact_ref: string | null; channel_kind: string; purpose: string; state: string; outcome_code: string | null }>;
const tokenIn = (text: string): string => /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";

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

  it("feiler nedgraderingen (recovery_started), opprettes INGENTING og koden er signal_failed", async () => {
    const w = await world({ service: { trustSignals: { handle: () => Promise.reject(new Error("nede")) } } });
    expect(await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session" })).toEqual({ ok: false, code: "signal_failed" });
    expect((await admin.query("SELECT count(*)::int AS n FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows[0].n).toBe(0);
    expect(w.sink.kinds()).toEqual(["recovery_blocked_notification"]);
  });

  it("uautentisert: krever en AKTIV kontakt (ellers `no_contact`, ingen rad, ingen nedgradering); med kontakt godtas den, og kilden lagres kun som hash", async () => {
    const without = await world({ subjectContact: false });
    expect(await ask(without, { via: "unauthenticated_web", source: "203.0.113.7" })).toEqual({ ok: false, code: "no_contact" });
    expect((await h.row(without.org.device)).trust_state).toBe("trusted");
    const w = await world();
    const out = await ask(w, { via: "unauthenticated_web", source: "203.0.113.7" });
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) return;
    const row = await rowOf(w.org.tenant, out.recovery_id);
    expect(row["initiated_via"]).toBe("unauthenticated_web");
    expect(row["source_ref"]).toBe(createHash("sha256").update(`${w.org.tenant}|203.0.113.7`).digest("hex"));
    expect(JSON.stringify(await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant]).then((r) => r.rows))).not.toContain("203.0.113.7");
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
    down.secrets.unavailableFor.add(`${PATH}|SUBJECT_CHAT`);
    const id = await blockedWith(down, "notification_failed");
    expect((await notificationsOf(down.org.tenant, id)).find((r) => r.target_role === "subject")).toMatchObject({ state: "failed", outcome_code: "contact_unavailable" });
    const missing = await world();
    missing.secrets.values.delete(`${PATH}|OWNER_CHAT`);
    const id2 = await blockedWith(missing, "notification_failed");
    expect((await notificationsOf(missing.org.tenant, id2)).find((r) => r.target_role === "org_owner")).toMatchObject({ state: "failed", outcome_code: "contact_missing" });
    const badShape = await world();
    badShape.secrets.set(PATH, "SUBJECT_CHAT", "ikke-en-chat-id");
    const id3 = await blockedWith(badShape, "notification_failed");
    expect((await notificationsOf(badShape.org.tenant, id3)).find((r) => r.target_role === "subject")).toMatchObject({ state: "failed", outcome_code: "contact_invalid" });
  });

  it("en kontakt med en annen kanaltype enn plattformkanalen kan ikke leveres (én legitimasjon): blokkert", async () => {
    const w = await world({ subjectContact: false });
    await addActiveContact(db, w.org.tenant, w.cast.person, "sms", PATH, "SUBJECT_SMS");
    w.secrets.set(PATH, "SUBJECT_SMS", FAKE_SMS_NUMBER);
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

describe("D: rategrenser (subjekt, kilde, gulv-pause) og én åpen", () => {
  const rate = async (w: World, atMs: number | null, source = "sess-a") => {
    w.clock.ms = atMs;
    return w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source });
  };
  const requestedAtMs = async (id: string): Promise<number> => (await admin.query("SELECT (EXTRACT(EPOCH FROM requested_at) * 1000)::float8 AS ms FROM recovery_requests WHERE recovery_id = $1", [id])).rows[0].ms as number;

  it("gulv-pausen: en ny forespørsel under 600 s etter den forrige nektes (±1 ms), også etter at den forrige er avsluttet; deretter er den åpen-sperren som gjelder", async () => {
    const w = await world({ service: { clock: () => w.clock.ms as number } });
    const first = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!first.ok) throw new Error("forventet ok");
    const at = await requestedAtMs(first.recovery_id);
    expect(await rate(w, at + 599_999)).toEqual({ ok: false, code: "recovery_pause" });
    expect(await rate(w, at + 600_001)).toEqual({ ok: false, code: "already_open" });
    expect(w.sink.kinds().filter((k) => k === "recovery_rate_limited")).toHaveLength(1);
    const limited = await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.rate_limited);
    expect(limited).toHaveLength(1);
    expect(limited[0]).toMatchObject({ decision: "DENY", reason: "recovery_pause", payload: { code: "recovery_pause" } });
  });

  it("subjekt: 3 forespørsler per døgn (alle tilstander teller); den 4. nektes (±1 ms rundt vinduet)", async () => {
    const w = await world({ service: { clock: () => w.clock.ms as number } });
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: `s${i}` });
      if (!out.ok) throw new Error(`forespørsel ${i}: ${out.code}`);
      ids.push(out.recovery_id);
      expect((await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.cast.person }, out.recovery_id)).ok).toBe(true);
      await shiftRecovery(db, w.org.tenant, out.recovery_id, 700);
    }
    const newest = await requestedAtMs(ids[2] as string);
    const oldest = await requestedAtMs(ids[0] as string);
    expect(await rate(w, newest + 700_000 + 1_000)).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    // når den eldste er falt ut av døgnvinduet er det plass igjen (2 igjen i vinduet): ±1 ms
    expect(await rate(w, oldest + 86_400_000 - 1)).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    expect(await rate(w, oldest + 86_400_000 + 1)).toMatchObject({ ok: true });
  });

  it("kilde: 5 forespørsler per time fra samme kilde (på tvers av subjekter i tenanten); den 6. nektes; en annen kilde og en annen tenant (samme kildestreng) påvirkes ikke", async () => {
    const w = await world();
    const members: SigningCast[] = [];
    for (let i = 0; i < 6; i += 1) {
      const person = await newSigningCast(db, "mc4brec");
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person.person, w.org.tenant]);
      members.push(person);
    }
    const from = (index: number, source: string) => w.service.request({ tenant_id: w.org.tenant, person_id: (members[index] as SigningCast).person, kind: "lost_device", via: "authenticated_session", source });
    for (let i = 0; i < 5; i += 1) expect((await from(i, "samme-kilde")).ok, `forespørsel ${i}`).toBe(true);
    expect(await from(5, "samme-kilde")).toEqual({ ok: false, code: "recovery_source_rate_limited" });
    expect((await from(5, "annen-kilde")).ok).toBe(true);
    const other = await world();
    expect((await other.service.request({ tenant_id: other.org.tenant, person_id: other.cast.person, kind: "lost_device", via: "authenticated_session", source: "samme-kilde" })).ok).toBe(true);
    // kilden gjelder bare innen vinduet: 1 ms etter at de første er falt ut (en time) er det plass igjen
    const first = (await admin.query("SELECT (EXTRACT(EPOCH FROM min(requested_at)) * 1000)::float8 AS ms FROM recovery_requests WHERE tenant_id = $1 AND source_ref = $2", [w.org.tenant, createHash("sha256").update(`${w.org.tenant}|samme-kilde`).digest("hex")])).rows[0].ms as number;
    w.clock.ms = first + 3_600_000 - 1;
    expect(await from(5, "samme-kilde")).toEqual({ ok: false, code: "recovery_source_rate_limited" });
  });

  it("subjektvinduet er EKSKLUDERENDE ved likhet: en forespørsel som er nøyaktig ett døgn gammel teller ikke lenger (tidspunktene er festet til hele sekunder; ±1 ms skiller ikke `>` fra `>=`)", async () => {
    const w = await world();
    const base = Math.floor((Date.now() - 20 * 86_400_000) / 1000) * 1000;
    for (let i = 0; i < 3; i += 1) {
      const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: `likhet-${i}` });
      if (!out.ok) throw new Error(`forespørsel ${i}: ${out.code}`);
      expect((await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.cast.person }, out.recovery_id)).ok).toBe(true);
      await pinRequestedAt(db, w.org.tenant, out.recovery_id, base + i * 1000);
    }
    // 1 ms før det eldste faller ut: alle tre i vinduet (taket er nådd); nøyaktig ved utløpet: den eldste er ute (to i vinduet), så det er plass
    expect(await rate(w, base + 86_400_000 - 1)).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    expect(await rate(w, base + 86_400_000)).toMatchObject({ ok: true });
  });

  it("kildevinduet er EKSKLUDERENDE ved likhet: en forespørsel som er nøyaktig én time gammel fra samme kilde teller ikke lenger (festet til hele sekunder)", async () => {
    const w = await world();
    const members: SigningCast[] = [];
    for (let i = 0; i < 6; i += 1) {
      const person = await newSigningCast(db, "mc4brec");
      await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person.person, w.org.tenant]);
      members.push(person);
    }
    const from = (index: number) => w.service.request({ tenant_id: w.org.tenant, person_id: (members[index] as SigningCast).person, kind: "lost_device", via: "authenticated_session", source: "likhet-kilde" });
    const base = Math.floor((Date.now() - 3 * 3_600_000) / 1000) * 1000;
    for (let i = 0; i < 5; i += 1) {
      const out = await from(i);
      if (!out.ok) throw new Error(`forespørsel ${i}: ${out.code}`);
      await pinRequestedAt(db, w.org.tenant, out.recovery_id, base + i * 1000);
    }
    w.clock.ms = base + 3_600_000 - 1;
    expect(await from(5)).toEqual({ ok: false, code: "recovery_source_rate_limited" });
    w.clock.ms = base + 3_600_000;
    expect((await from(5)).ok).toBe(true);
  });

  it("én åpen per subjekt: en andre mens en er åpen gir already_open (databasens unike indeks; revisjon og signal), og etter at den første er avsluttet kan en ny startes", async () => {
    const w = await world({ service: { clock: () => w.clock.ms as number } });
    const first = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "a" });
    if (!first.ok) throw new Error("forventet ok");
    const at = await requestedAtMs(first.recovery_id);
    expect(await rate(w, at + 700_000, "b")).toEqual({ ok: false, code: "already_open" });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.blocked)).at(-1)).toMatchObject({ reason: "already_open", payload: { code: "already_open" } });
    expect(w.sink.kinds()).toContain("recovery_conflict");
    await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.cast.person }, first.recovery_id);
    expect(await rate(w, at + 700_000, "c")).toMatchObject({ ok: true });
    // databasen alene stopper en duplikat selv om koden ikke gjorde det
    await expect(admin.query("INSERT INTO recovery_requests (tenant_id, recovery_id, person_id, kind, initiated_via, cooling_off_s, expires_at, correlation) VALUES ($1, 'rec-00000000-0000-0000-0000-00000000aaaa', $2, 'lost_device', 'operator_cli', 86400, now() + interval '8 days', 'corr-duplikat-1')", [w.org.tenant, w.cast.person])).rejects.toMatchObject({ code: "23505" });
  });
});

describe("E: avbrudd (subjekt og engangs-token)", () => {
  it("subjektet avbryter selv: cancelled (cancelled_by_subject), revisjon og signal, org/plattform varsles (cancelled), og en annen persons forsøk finner ingenting", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const before = w.transport.sent.length;
    expect(await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.owner.person }, out.recovery_id)).toEqual({ ok: false });
    expect(await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.cast.person }, out.recovery_id)).toEqual({ ok: true });
    expect(await rowOf(w.org.tenant, out.recovery_id)).toMatchObject({ state: "cancelled", last_reason_code: "cancelled_by_subject", cancel_token_used_at: null });
    expect(await w.service.cancelBySubject({ tenant_id: w.org.tenant, person_id: w.cast.person }, out.recovery_id)).toEqual({ ok: false });
    expect((await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled))[0]).toMatchObject({ decision: "ALLOW", reason: "cancelled_by_subject", payload: { state: "cancelled", code: "cancelled_by_subject" } });
    expect(w.sink.signals.find((s) => s.kind === "recovery_cancelled")).toMatchObject({ code: "cancelled_by_subject", recovery_id: out.recovery_id });
    const after = w.transport.sent.slice(before).map((s) => s.text);
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const text of after) { expect(text).toContain("AVBRUTT"); expect(text).not.toContain("rct_"); }
    expect((await notificationsOf(w.org.tenant, out.recovery_id)).filter((r) => r.purpose === "cancelled").length).toBe(0);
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

  it("en `notifying`-rad som står igjen (prosessen døde midt i utsendelsen) blokkeres etter 5 min: utfallet er ukjent og er aldri stille", async () => {
    const w = await world();
    const out = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: "s" });
    if (!out.ok) throw new Error("forventet ok");
    await admin.query("UPDATE recovery_requests SET state = 'notifying' WHERE recovery_id = $1", [out.recovery_id]);
    await admin.query("ALTER TABLE recovery_requests DISABLE TRIGGER recovery_requests_guard");
    await admin.query("UPDATE recovery_requests SET updated_at = updated_at - interval '6 minutes' WHERE recovery_id = $1", [out.recovery_id]);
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
    const token = tokenIn(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token });
    const stores = [
      JSON.stringify((await admin.query("SELECT * FROM audit_events WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_requests WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_notifications WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify((await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1", [w.org.tenant])).rows),
      JSON.stringify(w.sink.signals)
    ].join("\n");
    for (const secret of [PLATFORM_CHAT, SUBJECT_CHAT, OWNER_CHAT, BOT_CREDENTIAL, "198.51.100.23", token, `sess-${w.org.session}`]) expect(stores, secret).not.toContain(secret);
    expect(stores).not.toMatch(/rct_[0-9a-f]{8}/);
  });

  it("pekeren i recovery_contacts er den ENESTE kontaktinformasjonen databasen har (sti og nøkkelnavn), og tjenestens objekter gjengir aldri en adresse", async () => {
    const w = await world();
    const contacts = (await admin.query("SELECT * FROM recovery_contacts WHERE tenant_id = $1", [w.org.tenant])).rows as Array<Record<string, unknown>>;
    expect(contacts.map((c) => [c["secret_path"], c["secret_key"]]).sort()).toEqual([[PATH, "OWNER_CHAT"], [PATH, "SUBJECT_CHAT"]]);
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
