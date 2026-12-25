import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_PROMPT_VIEW_KEYS, COMPANY_LOCK_AUDIT_TYPES, approvalPromptViewProblems, promptParametersHash } from "@jarvis/contracts";
import { CompanyLockService, ConfirmationStore, PgApprovalPromptLedger, withTenantTransaction, type CompanyLockServiceOptions, type PromptCall } from "@jarvis/core";
import { RecordingCompanyLockSignalSink } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db, type Org } from "./support/wpmc3-fix1-db.ts";
import { newSigningCast, type SigningCast } from "./support/wpmc4a-db.ts";
import { auditOf, policyWith, publishLockPolicy, spyPool } from "./support/wpmc4b-db.ts";

/**
 * WP-MC4b K4 (DV5): vern mot at en godkjenner overøses med forespørsler, mot EKTE Postgres som runtime-rolle (RLS). Vakten sitter foran opprettelsen av en ny bekreftelse og innfører ingen ny regel for hva som kan godkjennes.
 *  A. flagget AV (ingen vakt) = main · B. ratetaket per godkjenner (agent-stien nektes, menneske-stien aldri) · C. nedkjølingen etter avvist/ubesvart prompt · D. observe skriver bevis uten å nekte · E. utfallene i ledgeren
 *  F. innholdet (organisasjon, handling, mål, beløp+valuta; aldri råparametre) · G. feil: enforce feiler lukket, observe aldri endrer noe · H. samtidighet.
 * Tiden er injisert (`clock`) for vinduene; radene stemples alltid av databasen, så grensene regnes fra de lagrede tidspunktene (±1 ms).
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;

beforeAll(async () => {
  db = await startMc3Db("mc4bp");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bp");
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

type Mode = "observe" | "enforce";
const sec = (n: number): number => n * 1000;

interface Scene {
  cast: SigningCast;
  org: Org;
  clock: { ms: number };
  sink: RecordingCompanyLockSignalSink;
  lock: CompanyLockService;
  ledger: PgApprovalPromptLedger;
  store: ConfirmationStore;
  who: { tenant_id: string; person_id: string; device_id: string; session_id: string };
}

async function scene(tier: string | null = "elevated", mode: Mode = "enforce", opts: { lock?: Partial<CompanyLockServiceOptions>; lockClass?: new (o: CompanyLockServiceOptions) => CompanyLockService; pool?: pg.Pool } = {}): Promise<Scene> {
  const cast = await newSigningCast(db, "mc4bp");
  const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier } });
  const clock = { ms: Date.now() };
  const sink = new RecordingCompanyLockSignalSink();
  const Lock = opts.lockClass ?? CompanyLockService;
  const lock = new Lock({ mode, signals: sink, ...(opts.lock ?? {}) });
  const ledger = new PgApprovalPromptLedger({ lock, clock: () => clock.ms });
  const store = new ConfirmationStore(opts.pool ?? app, () => new Date(clock.ms), ledger);
  return { cast, org, clock, sink, lock, ledger, store, who: { tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session } };
}

const callOf = (n: number, over: Partial<PromptCall> = {}): PromptCall => ({ tool_id: "tool_x", action: "act_a", parameters: { n }, ...over });
const eventsOf = async (tenant: string) => (await admin.query("SELECT kind, path, reason_code, confirmation_id, tool_id, action, parameters_hash, approver_person_id, prompt_id, (EXTRACT(EPOCH FROM at) * 1000)::float8 AS at_ms FROM approval_prompt_events WHERE tenant_id = $1 ORDER BY at, event_id", [tenant])).rows as Array<{
  kind: string; path: string; reason_code: string | null; confirmation_id: string | null; tool_id: string; action: string; parameters_hash: string; approver_person_id: string; prompt_id: string; at_ms: number;
}>;
const kindsOf = async (tenant: string): Promise<string[]> => (await eventsOf(tenant)).map((e) => e.kind);
/**
 * Setter `at` for de utstedte radene i en tenant (i tidsrekkefølge) til NØYAKTIGE tidspunkter (epoch-ms, hele sekunder), så vindusgrensene kan treffes ved LIKHET (`>` mot `>=`), som databasens egen mikrosekund-klokke aldri gir. Append-only-vakten er midlertidig AV; kun test, og den settes alltid på igjen.
 */
async function pinIssuedAt(tenant: string, atMs: readonly number[]): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE approval_prompt_events DISABLE TRIGGER approval_prompt_events_append_only");
    const rows = (await client.query("SELECT event_id FROM approval_prompt_events WHERE tenant_id = $1 AND kind = 'issued' ORDER BY at, event_id", [tenant])).rows as Array<{ event_id: string }>;
    expect(rows).toHaveLength(atMs.length);
    for (const [index, row] of rows.entries()) {
      await client.query("UPDATE approval_prompt_events SET at = to_timestamp($3::double precision / 1000.0) WHERE tenant_id = $1 AND event_id = $2", [tenant, row.event_id, atMs[index]]);
    }
    await client.query("ALTER TABLE approval_prompt_events ENABLE TRIGGER approval_prompt_events_append_only");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
const cards = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM action_confirmations WHERE tenant_id = $1", [tenant])).rows[0].n as number;
const propose = (s: Scene, call: PromptCall) => s.store.propose(call, s.who, ["council_proposal"]);
const decideAs = (s: Scene, id: string, decision: "approve" | "reject") => s.store.decide({ tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device }, id, decision);

describe("A: uten vakt (flagget AV) er butikken som main", () => {
  it("ingen ekstra setning mot ledgeren, ingen `approval`-nøkkel i kortet, og ingen ledger-rader", async () => {
    const cast = await newSigningCast(db, "mc4bp");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "high" } });
    const log: string[] = [];
    const store = new ConfirmationStore(spyPool(app, log));
    const who = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session };
    for (let i = 0; i < 8; i += 1) expect((await store.propose(callOf(i), who, ["council_proposal"])).ok).toBe(true);
    expect((await store.checkAndConsume(callOf(100), who, [])).ok).toBe(false);
    const pending = await store.requestPending(callOf(200), who, ["owner_action_tier"]);
    expect(pending.created).toBe(true);
    expect(log.join("\n")).not.toMatch(/approval_prompt_events|org_lock_policies|pg_advisory/);
    const summaries = (await admin.query("SELECT summary FROM action_confirmations WHERE tenant_id = $1", [org.tenant])).rows as Array<{ summary: Record<string, unknown> }>;
    expect(summaries).toHaveLength(10);
    for (const row of summaries) expect(Object.keys(row.summary)).not.toContain("approval");
    expect(await eventsOf(org.tenant)).toEqual([]);
  });
});

describe("B: ratetaket per godkjenner (agent-stien nektes, menneske-stien aldri)", () => {
  it("elevated: 5 prompts i vinduet er ok, det 6. nektes med fast kode UTEN å opprette en bekreftelse; en rate_limited-rad, revisjon og signal er skrevet", async () => {
    const s = await scene("elevated");
    for (let i = 0; i < 5; i += 1) expect((await propose(s, callOf(i))).ok, `prompt ${i}`).toBe(true);
    expect(await propose(s, callOf(5))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(await cards(s.org.tenant)).toBe(5);
    expect(await kindsOf(s.org.tenant)).toEqual(["issued", "issued", "issued", "issued", "issued", "rate_limited"]);
    const blocked = (await eventsOf(s.org.tenant)).at(-1);
    expect(blocked).toMatchObject({ kind: "rate_limited", path: "agent", reason_code: "approval_prompt_rate_limited", confirmation_id: null, approver_person_id: s.cast.person });
    const audit = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_rate_limited);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "DENY", reason: "approval_prompt_rate_limited", payload: { mode: "enforce", path: "agent" } });
    expect(s.sink.signals.filter((x) => x.kind === "prompt_rate_limited")).toHaveLength(1);
    expect(s.sink.signals[0]).toMatchObject({ code: "approval_prompt_rate_limited", tenant_id: s.org.tenant, person_id: s.cast.person });
    expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_issued))).toHaveLength(5);
  });

  // Vindustestene bruker en EGEN handling per prompt: de ubesvarte promptene utløper (5 min) før vinduet (600 s), og en utløpt ubesvart prompt starter nedkjølingen for SAMME (godkjenner, verktøy, handling) (fiks-runde 1, B-M3). Med distinkte handlinger er det kun taket som binder.
  const distinct = (i: number): PromptCall => callOf(1, { action: `act_${i}` });

  it("vinduet er 600 s fra det eldste utstedte prompten (±1 ms): 1 ms før er fortsatt nektet, 1 ms etter slipper det gjennom", async () => {
    const s = await scene("elevated");
    for (let i = 0; i < 5; i += 1) await propose(s, distinct(i));
    const oldest = (await eventsOf(s.org.tenant))[0];
    expect(oldest?.kind).toBe("issued");
    s.clock.ms = (oldest?.at_ms ?? 0) + sec(600) - 1;
    expect(await propose(s, distinct(50))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    s.clock.ms = (oldest?.at_ms ?? 0) + sec(600) + 1;
    expect((await propose(s, distinct(51))).ok).toBe(true);
  });

  it("vinduet er EKSKLUDERENDE ved likhet: et prompt som er nøyaktig 600 s gammelt teller ikke lenger (tidspunktene er festet til hele sekunder; ±1 ms skiller ikke `>` fra `>=`)", async () => {
    const s = await scene("elevated");
    for (let i = 0; i < 5; i += 1) expect((await propose(s, distinct(i))).ok, `prompt ${i}`).toBe(true);
    const base = Math.floor(Date.now() / 1000) * 1000;
    await pinIssuedAt(s.org.tenant, [0, 1, 2, 3, 4].map((i) => base + sec(i)));
    // 1 ms før det eldste faller ut: alle fem i vinduet (taket er nådd)
    s.clock.ms = base + sec(600) - 1;
    expect(await propose(s, distinct(50))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    // nøyaktig ved utløpet: det eldste er ute (fire i vinduet), så det er plass
    s.clock.ms = base + sec(600);
    expect((await propose(s, distinct(51))).ok).toBe(true);
  });

  it("high har et strengere tak (3) og lengre nedkjøling; standard bruker standardtaket (5)", async () => {
    const hi = await scene("high");
    for (let i = 0; i < 3; i += 1) expect((await propose(hi, callOf(i))).ok).toBe(true);
    expect(await propose(hi, callOf(3))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    const std = await scene("standard");
    for (let i = 0; i < 5; i += 1) expect((await propose(std, callOf(i))).ok).toBe(true);
    expect(await propose(std, callOf(5))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    const none = await scene(null);
    for (let i = 0; i < 5; i += 1) expect((await propose(none, callOf(i))).ok).toBe(true);
    expect(await propose(none, callOf(5))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
  });

  it("menneske-stien (`requestPending`) nektes ALDRI, selv langt over taket, og dens prompts teller i vinduet for agent-stien", async () => {
    const s = await scene("high");
    for (let i = 0; i < 10; i += 1) expect((await s.store.requestPending(callOf(i), s.who, ["owner_action_tier"])).created, `human ${i}`).toBe(true);
    expect(await kindsOf(s.org.tenant)).toEqual(Array(10).fill("issued"));
    expect((await eventsOf(s.org.tenant)).every((e) => e.path === "human")).toBe(true);
    expect(await propose(s, callOf(100))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(await s.store.checkAndConsume(callOf(101), s.who, [])).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(await cards(s.org.tenant)).toBe(10);
  });

  it("checkAndConsume (agent-stien i executoren) nektes på samme måte, og en eksisterende ventende bekreftelse nektes aldri (den er ikke et nytt prompt)", async () => {
    const s = await scene("elevated");
    for (let i = 0; i < 5; i += 1) expect(await s.store.checkAndConsume(callOf(i), s.who, [])).toMatchObject({ ok: false, reason: "confirmation_required" });
    expect(await s.store.checkAndConsume(callOf(5), s.who, [])).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(await s.store.checkAndConsume(callOf(0), s.who, [])).toMatchObject({ ok: false, reason: "confirmation_pending" });
    expect(await kindsOf(s.org.tenant)).toEqual(["issued", "issued", "issued", "issued", "issued", "rate_limited"]);
  });

  it("godkjennere og tenanter er uavhengige: taket for én person eller én tenant påvirker ikke en annen", async () => {
    const a = await scene("elevated");
    const b = await scene("elevated");
    for (let i = 0; i < 5; i += 1) await propose(a, callOf(i));
    expect(await propose(a, callOf(5))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect((await propose(b, callOf(5))).ok).toBe(true);
    // Samme tenant, en ANNEN godkjenner (person) har sitt eget vindu.
    const other = await newSigningCast(db, "mc4bp");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [other.person, a.org.tenant]);
    expect((await a.store.propose(callOf(5), { tenant_id: a.org.tenant, person_id: other.person }, ["council_proposal"])).ok).toBe(true);
  });

  it("en strammere tenant-policy gjelder (tak 2), og en policy kan ikke løsne taket", async () => {
    const s = await scene("elevated");
    await publishLockPolicy(db, s.org.tenant, policyWith("elevated", { prompt_rate_max: 2 }));
    expect((await propose(s, callOf(0))).ok).toBe(true);
    expect((await propose(s, callOf(1))).ok).toBe(true);
    expect(await propose(s, callOf(2))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    const loose = await scene("elevated");
    await publishLockPolicy(db, loose.org.tenant, policyWith("elevated", { prompt_rate_max: 50 }));
    for (let i = 0; i < 5; i += 1) await propose(loose, callOf(i));
    expect(await propose(loose, callOf(5))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(loose.sink.kinds()).toContain("policy_unreadable");
  });
});

describe("C: nedkjøling etter et avvist eller ubesvart prompt (kun mennesket kan reprompte)", () => {
  it("et AVVIST prompt kan ikke sendes på nytt av agent-stien før 900 s etter avvisningen (±1 ms rundt grensen), UAVHENGIG av parametrene (B-M3: samme godkjenner, verktøy og handling); andre handlinger og andre verktøy er ikke berørt", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(await decideAs(s, first.confirmation_id, "reject")).toBe(true);
    const rejected = (await eventsOf(s.org.tenant)).find((e) => e.kind === "rejected");
    expect(rejected).toMatchObject({ reason_code: "rejected_by_owner", confirmation_id: first.confirmation_id });
    // Kortet selv lever i 5 min og gir `confirmation_rejected`; deretter overtar nedkjølingen.
    expect(await propose(s, callOf(1))).toMatchObject({ ok: false, reason: "confirmation_rejected" });
    s.clock.ms = (rejected?.at_ms ?? 0) + sec(900) - 1;
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    // PG-1 (reviewer B): de samme (godkjenner, verktøy, handling) med ANDRE parametre (en annen verdi, en ekstra irrelevant nøkkel i fire varianter) omgår IKKE nedkjølingen
    expect(await propose(s, callOf(2))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    for (const [index, parameters] of [{ n: 1, pad: "x" }, { n: 1, pad: "xx" }, { n: 1, ekstra: true }, { pad: "x", n: 1, nested: { a: 1 } }].entries()) {
      expect(await propose(s, callOf(1, { parameters })), `variant ${index}`).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    }
    expect((await propose(s, callOf(1, { action: "act_b" }))).ok).toBe(true);
    expect((await propose(s, callOf(1, { tool_id: "tool_y" }))).ok).toBe(true);
    s.clock.ms = (rejected?.at_ms ?? 0) + sec(900) + 1;
    expect((await propose(s, callOf(1))).ok).toBe(true);
    const audit = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_suppressed);
    expect(audit).toHaveLength(6);
    expect(audit[0]).toMatchObject({ decision: "DENY", reason: "approval_prompt_suppressed", payload: { mode: "enforce", path: "agent" } });
    expect(s.sink.signals.filter((x) => x.kind === "prompt_suppressed")).toHaveLength(6);
  });

  it("nedkjølingen er per GODKJENNER: en annen godkjenner i samme tenant (samme verktøy og handling) er ikke berørt av at den første avviste", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    await decideAs(s, first.confirmation_id, "reject");
    expect(await propose(s, callOf(1))).toMatchObject({ ok: false });
    s.clock.ms += sec(400);
    // en annen godkjenner i SAMME tenant (ledgeren leser per godkjenner): vakten spørres direkte med en annen person-id
    const other = { ...s.who, person_id: `${s.who.person_id}-annen` };
    expect(await withTenantTransaction(app, s.org.tenant, (client) => s.ledger.admitOn(client, callOf(1), other, "agent"))).toEqual({ ok: true });
    // den første godkjenneren er fortsatt i nedkjøling for den samme handlingen
    expect(await withTenantTransaction(app, s.org.tenant, (client) => s.ledger.admitOn(client, callOf(1), s.who, "agent"))).toEqual({ ok: false, code: "approval_prompt_suppressed" });
  });

  it("et UBESVART utløpt prompt har samme nedkjøling, regnet fra utløpet (±1 ms)", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const expiresMs = Date.parse(first.expires_at);
    s.clock.ms = expiresMs + sec(900) - 1;
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    s.clock.ms = expiresMs + sec(900);
    expect((await propose(s, callOf(1))).ok).toBe(true);
    expect(await kindsOf(s.org.tenant)).toEqual(expect.arrayContaining(["issued", "expired", "suppressed"]));
  });

  it("et ubesvart prompt regnes som utløpt FRA øyeblikket det utløper: nøyaktig ved utløpet er nedkjølingen i gang (null sekunder siden slutten er under nedkjølingen)", async () => {
    const s = await scene("elevated");
    s.clock.ms = Math.floor(s.clock.ms / 1000) * 1000;
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    const expiresMs = Date.parse(first.expires_at);
    expect(expiresMs % 1000).toBe(0);
    s.clock.ms = expiresMs;
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
  });

  it("high har 1800 s nedkjøling (±1 ms)", async () => {
    const s = await scene("high");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    await decideAs(s, first.confirmation_id, "reject");
    const rejected = (await eventsOf(s.org.tenant)).find((e) => e.kind === "rejected");
    s.clock.ms = (rejected?.at_ms ?? 0) + sec(1800) - 1;
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    s.clock.ms = (rejected?.at_ms ?? 0) + sec(1800) + 1;
    expect((await propose(s, callOf(1))).ok).toBe(true);
  });

  it("et GODKJENT prompt gir ingen nedkjøling", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    expect(await decideAs(s, first.confirmation_id, "approve")).toBe(true);
    s.clock.ms += sec(400);
    expect((await propose(s, callOf(1))).ok).toBe(true);
  });

  it("kun et menneske kan reprompte: `requestPending` sender samme avviste handling på nytt umiddelbart, avløser det gamle prompten (superseded) og nekter aldri", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    await decideAs(s, first.confirmation_id, "reject");
    s.clock.ms += sec(400);
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    const human = await s.store.requestPending(callOf(1), s.who, ["owner_action_tier"]);
    expect(human.created).toBe(true);
    const events = await eventsOf(s.org.tenant);
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(["issued", "rejected", "suppressed", "superseded"]));
    expect(events.find((e) => e.kind === "superseded")).toMatchObject({ reason_code: "human_reprompt" });
    expect(events.filter((e) => e.kind === "issued" && e.path === "human")).toHaveLength(1);
    // Agent-stien ser nå det ventende menneske-kortet (gjenbruk), ikke en nedkjøling.
    expect(await propose(s, callOf(1))).toMatchObject({ ok: true, reused: true, confirmation_id: human.confirmation_id });
  });

  it("nedkjølingen går foran taket når begge gjelder (`suppressed`, ikke `rate_limited`)", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    await decideAs(s, first.confirmation_id, "reject");
    // fire prompts til (andre handlinger: parametrene og handlingen avgjør ikke lenger kun nedkjølingen, den gjelder (godkjenner, verktøy, handling)) fyller taket på 5
    for (const action of ["act_c", "act_d", "act_e", "act_f"]) expect((await propose(s, callOf(1, { action }))).ok, action).toBe(true);
    s.clock.ms += sec(400);
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    expect(await propose(s, callOf(99))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    // en handling uten nedkjøling møter kun taket
    expect(await propose(s, callOf(1, { action: "act_g" }))).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
  });

  it("(PL02, fiks-runde 2) nedkjølingen leser det SISTE utstedte prompten for (godkjenner, verktøy, handling): et eldre GODKJENT prompt skjuler ikke et nyere AVVIST", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    expect(await decideAs(s, first.confirmation_id, "approve")).toBe(true);
    // det eldre er godkjent: ingen nedkjøling, så et nytt prompt (andre parametre) slippes gjennom
    const second = await propose(s, callOf(2));
    if (!second.ok) throw new Error("forventet ok");
    expect(await decideAs(s, second.confirmation_id, "reject")).toBe(true);
    s.clock.ms += sec(5);
    // det SISTE (avvist) styrer: nedkjøling for agent-stien, uavhengig av parametrene
    expect(await propose(s, callOf(3))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
  });

  it("(PL07, fiks-runde 2) et avvist prompt som er AVLØST (`superseded`) av en menneskeinitiert reprompt har ingen nedkjøling for agent-stien, selv om det ennå ikke finnes et nytt utstedt prompt (kontroll: uten avløsningen er nedkjølingen i gang)", async () => {
    const s = await scene("elevated");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    expect(await decideAs(s, first.confirmation_id, "reject")).toBe(true);
    s.clock.ms += sec(400);
    expect(await propose(s, callOf(1))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
    // et menneske ber om det på nytt: vakten avløser det gamle prompten (en `superseded`-rad), men kortet er ikke opprettet
    await withTenantTransaction(app, s.org.tenant, (client) => s.ledger.admitOn(client, callOf(1), s.who, "human"));
    expect(await kindsOf(s.org.tenant)).toContain("superseded");
    // det avløste prompten styrer ikke lenger: agent-stien er ikke nedkjølt
    expect((await propose(s, callOf(1))).ok).toBe(true);
  });
});

describe("D: observe skriver bevis og nekter aldri", () => {
  it("det 6. promptet slippes gjennom (kortet finnes), men rate_limited-raden og revisjonen (decision ALLOW, mode observe) og signalet er skrevet", async () => {
    const s = await scene("elevated", "observe");
    for (let i = 0; i < 6; i += 1) expect((await propose(s, callOf(i))).ok, `prompt ${i}`).toBe(true);
    expect(await cards(s.org.tenant)).toBe(6);
    expect(await kindsOf(s.org.tenant)).toEqual(["issued", "issued", "issued", "issued", "issued", "rate_limited", "issued"]);
    const audit = await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_rate_limited);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "ALLOW", reason: "approval_prompt_rate_limited", payload: { mode: "observe", path: "agent" } });
    expect(s.sink.kinds()).toContain("prompt_rate_limited");
  });

  it("observe: et avvist prompt sendes på nytt (kortet finnes) med en suppressed-rad som bevis", async () => {
    const s = await scene("elevated", "observe");
    const first = await propose(s, callOf(1));
    if (!first.ok) throw new Error("forventet ok");
    await decideAs(s, first.confirmation_id, "reject");
    s.clock.ms += sec(400);
    expect((await propose(s, callOf(1))).ok).toBe(true);
    expect(await kindsOf(s.org.tenant)).toEqual(expect.arrayContaining(["suppressed"]));
    expect((await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_suppressed))[0]).toMatchObject({ decision: "ALLOW" });
  });
});

describe("E: utfallene i ledgeren", () => {
  it("godkjent (decide), avvist (decide) og utført (approveAndTake + recordResult) får ÉN utfallsrad hver; et nytt forsøk på samme kort gir ingen ny rad", async () => {
    const s = await scene("elevated");
    const a = await propose(s, callOf(1));
    const b = await propose(s, callOf(2));
    const c = await propose(s, callOf(3));
    if (!a.ok || !b.ok || !c.ok) throw new Error("forventet ok");
    expect(await decideAs(s, a.confirmation_id, "approve")).toBe(true);
    expect(await decideAs(s, a.confirmation_id, "approve")).toBe(false);
    expect(await decideAs(s, b.confirmation_id, "reject")).toBe(true);
    const taken = await s.store.approveAndTake({ tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device }, c.confirmation_id);
    expect(taken?.confirmation_id).toBe(c.confirmation_id);
    await s.store.recordResult({ tenant_id: s.org.tenant }, c.confirmation_id, { ok: true });
    const byCard = (await eventsOf(s.org.tenant)).filter((e) => e.kind !== "issued").map((e) => [e.confirmation_id, e.kind]);
    expect(byCard).toEqual(expect.arrayContaining([[a.confirmation_id, "approved"], [b.confirmation_id, "rejected"], [c.confirmation_id, "approved"]]));
    expect(byCard).toHaveLength(3);
  });

  it("et kort som ble utstedt FØR ledgeren ble slått på har ingen rad: et utfall er en stille no-op (ingen feil, ingen rad)", async () => {
    const s = await scene("elevated");
    const before = new ConfirmationStore(app, () => new Date(s.clock.ms));
    const old = await before.propose(callOf(7), s.who, ["council_proposal"]);
    if (!old.ok) throw new Error("forventet ok");
    expect(await decideAs(s, old.confirmation_id, "approve")).toBe(true);
    expect(await eventsOf(s.org.tenant)).toEqual([]);
  });

  it("promptets identitet: tenant, godkjenner, verktøy, handling og SHA-256 av parametrene (samme hash godkjenningene binder); aldri parametrene", async () => {
    const s = await scene("elevated");
    const call = callOf(1, { parameters: { n: 1, notat: "dette-er-et-privat-notat-med-detaljer" } });
    const out = await propose(s, call);
    if (!out.ok) throw new Error("forventet ok");
    const issued = (await eventsOf(s.org.tenant))[0];
    expect(issued).toMatchObject({ kind: "issued", path: "agent", tool_id: "tool_x", action: "act_a", approver_person_id: s.cast.person, confirmation_id: out.confirmation_id, parameters_hash: promptParametersHash(call.parameters) });
    const everything = JSON.stringify((await admin.query("SELECT * FROM approval_prompt_events WHERE tenant_id = $1", [s.org.tenant])).rows)
      + JSON.stringify(await auditOf(db, s.org.tenant, COMPANY_LOCK_AUDIT_TYPES.prompt_issued)) + JSON.stringify(s.sink.signals);
    expect(everything).not.toContain("dette-er-et-privat-notat");
    expect(everything).not.toContain("privat");
  });
});

describe("E2: WP-MC7b - «godkjent» settes først når kallet faktisk kjøres, aldri ved uttaket", () => {
  const take = async (s: Scene, n: number) => {
    const out = await propose(s, callOf(n));
    if (!out.ok) throw new Error("forventet ok");
    const who = { tenant_id: s.org.tenant, person_id: s.cast.person, device_id: s.org.device };
    expect(await s.store.approveAndTake(who, out.confirmation_id)).not.toBeNull();
    return { id: out.confirmation_id, who, expiresMs: Date.parse(out.expires_at) };
  };
  const outcomesOf = async (tenant: string): Promise<Array<[string | null, string]>> => (await eventsOf(tenant)).filter((e) => e.kind !== "issued").map((e) => [e.confirmation_id, e.kind]);

  it("uttak uten utførelse (manglende signatur, gjenopprettet): ingen utfallsrad, så et senere nei registreres og kjøler ned agentstien", async () => {
    const s = await scene("elevated");
    const { id, who } = await take(s, 1);
    expect(await outcomesOf(s.org.tenant)).toEqual([]);
    expect(await s.store.restoreUnexecuted(who, id)).toBe(true);
    expect(await decideAs(s, id, "reject")).toBe(true);
    expect(await outcomesOf(s.org.tenant)).toEqual([[id, "rejected"]]);
    s.clock.ms += sec(400);
    expect(await propose(s, callOf(2))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
  });

  it("gjenopprettet og ubesvart: nedkjølingen regnes fra utløpet (det ligger ingen «godkjent» igjen)", async () => {
    const s = await scene("elevated");
    const { id, who, expiresMs } = await take(s, 1);
    expect(await s.store.restoreUnexecuted(who, id)).toBe(true);
    s.clock.ms = expiresMs + sec(10);
    expect(await propose(s, callOf(2))).toEqual({ ok: false, reason: "approval_prompt_suppressed" });
  });

  it("`recordResult` setter «godkjent» når kallet er kjørt (også når det feilet), men ikke med `ran: false`", async () => {
    const s = await scene("elevated");
    const failed = await take(s, 1);
    await s.store.recordResult(failed.who, failed.id, { ok: false, reason: "provider_error" });
    const refused = await take(s, 2);
    await s.store.recordResult(refused.who, refused.id, { ok: false, reason: "approval_required" }, { ran: false });
    expect(await outcomesOf(s.org.tenant)).toEqual([[failed.id, "approved"]]);
    const stored = (await admin.query("SELECT result, executed_at IS NOT NULL AS recorded FROM action_confirmations WHERE confirmation_id = $1", [refused.id])).rows[0];
    expect(stored).toEqual({ result: { ok: false, reason: "approval_required" }, recorded: true });
  });
});

describe("F: innholdet i prompten (organisasjon, handling, mål, beløp+valuta; aldri råparametre)", () => {
  const PAYMENT = (hex: string): PromptCall => ({ tool_id: "finance", action: "submit_payment_intent", parameters: { expected_amount_ore: 12_345, expected_currency: "NOK", expected_recipient: hex, notat: "ikke-vis-dette" } });

  it("en pengehandling får organisasjon, handling, mål (digest), beløp i minste enhet og valuta i kortet (additivt `summary.approval`); visningsformen har nøyaktig de fem nøklene", async () => {
    const s = await scene("elevated");
    const hex = "a".repeat(64);
    const out = await s.store.requestPending(PAYMENT(hex), s.who, ["owner_action_tier"]);
    const row = (await admin.query("SELECT summary FROM action_confirmations WHERE confirmation_id = $1", [out.confirmation_id])).rows[0] as { summary: Record<string, unknown> };
    expect(row.summary["approval"]).toEqual({ organization: s.org.tenant, action: "finance.submit_payment_intent", target: hex, amount_minor: 12_345, currency: "NOK" });
    expect(Object.keys(row.summary["approval"] as object).sort()).toEqual([...APPROVAL_PROMPT_VIEW_KEYS].sort());
    expect(approvalPromptViewProblems(row.summary["approval"])).toEqual([]);
    // De øvrige feltene i kortet er uendret (additivt): verktøy, mottaker/mål/beløp-uttrekket og parameternøklene.
    expect(row.summary["tool"]).toBe("finance.submit_payment_intent");
    expect(row.summary["parameter_keys"]).toEqual(["expected_amount_ore", "expected_currency", "expected_recipient", "notat"]);
  });

  it("en handling uten bindingsregel (ikke en pengehandling) har null for mål, beløp og valuta, men alltid organisasjon og handling; ingen råparametre i visningsformen", async () => {
    const s = await scene("elevated");
    const out = await s.store.requestPending(callOf(1, { parameters: { to: "mottaker-som-ikke-skal-lekke", amount: 500 } }), s.who, []);
    const row = (await admin.query("SELECT summary FROM action_confirmations WHERE confirmation_id = $1", [out.confirmation_id])).rows[0] as { summary: Record<string, unknown> };
    expect(row.summary["approval"]).toEqual({ organization: s.org.tenant, action: "tool_x.act_a", target: null, amount_minor: null, currency: null });
    expect(JSON.stringify(row.summary["approval"])).not.toContain("mottaker-som-ikke-skal-lekke");
    expect(approvalPromptViewProblems(row.summary["approval"])).toEqual([]);
  });

  it("ledgeren, revisjonen og signalene har aldri råparametre, beløp eller mottaker, heller ikke for en pengehandling", async () => {
    const s = await scene("elevated");
    const hex = "b".repeat(64);
    await s.store.requestPending(PAYMENT(hex), s.who, ["owner_action_tier"]);
    for (let i = 0; i < 6; i += 1) await propose(s, PAYMENT(`${String(i).repeat(64)}`.slice(0, 64)));
    const everything = JSON.stringify((await admin.query("SELECT * FROM approval_prompt_events WHERE tenant_id = $1", [s.org.tenant])).rows)
      + JSON.stringify((await admin.query("SELECT payload, reason FROM audit_events WHERE tenant_id = $1 AND type LIKE 'approval_prompt.%'", [s.org.tenant])).rows) + JSON.stringify(s.sink.signals);
    expect(everything).not.toMatch(/ikke-vis-dette|\b12345\b|"NOK"|expected_/);
    expect(everything).not.toContain(hex);
  });
});

describe("G: feil", () => {
  class BrokenLock extends CompanyLockService {
    override async readContextOn(): Promise<never> {
      throw new Error("kontekst utilgjengelig");
    }
  }

  it("enforce feiler LUKKET: en feil i vakten kaster og ruller kortet tilbake (ingen bekreftelse uten vakt)", async () => {
    const s = await scene("elevated", "enforce", { lockClass: BrokenLock });
    await expect(propose(s, callOf(1))).rejects.toThrow(/kontekst utilgjengelig/);
    expect(await cards(s.org.tenant)).toBe(0);
    expect(await eventsOf(s.org.tenant)).toEqual([]);
  });

  it("observe endrer aldri atferd: en feil i vakten svelges (savepoint), kortet opprettes, og ingen ledger-rad blir stående halvveis", async () => {
    const s = await scene("elevated", "observe", { lockClass: BrokenLock });
    expect((await propose(s, callOf(1))).ok).toBe(true);
    expect(await cards(s.org.tenant)).toBe(1);
  });

  it("en signalmottaker som kaster endrer ikke avslaget", async () => {
    const sink = new RecordingCompanyLockSignalSink(new Error("mottakeren er nede"));
    const cast = await newSigningCast(db, "mc4bp");
    const org = await fx.addOrg(cast, { deviceKind: "web_browser", profile: { relation: "external", tier: "high" } });
    const clock = { ms: Date.now() };
    const lock = new CompanyLockService({ mode: "enforce", signals: sink });
    const store = new ConfirmationStore(app, () => new Date(clock.ms), new PgApprovalPromptLedger({ lock, clock: () => clock.ms }));
    const who = { tenant_id: org.tenant, person_id: cast.person, device_id: org.device, session_id: org.session };
    for (let i = 0; i < 3; i += 1) await store.propose(callOf(i), who, ["council_proposal"]);
    expect(await store.propose(callOf(3), who, ["council_proposal"])).toEqual({ ok: false, reason: "approval_prompt_rate_limited" });
    expect(lock.stats().signal_failures).toBeGreaterThanOrEqual(1);
  });
});

describe("H: samtidighet", () => {
  it("12 parallelle agent-prompts mot et tak på 5: nøyaktig 5 utstedes og 7 nektes (godkjenneren serialiseres)", async () => {
    const s = await scene("elevated");
    const outcomes = await Promise.all(Array.from({ length: 12 }, (_unused, i) => propose(s, callOf(i))));
    expect(outcomes.filter((o) => o.ok)).toHaveLength(5);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(7);
    expect(await cards(s.org.tenant)).toBe(5);
    expect((await kindsOf(s.org.tenant)).filter((k) => k === "issued")).toHaveLength(5);
    expect((await kindsOf(s.org.tenant)).filter((k) => k === "rate_limited")).toHaveLength(7);
  });

  it("parallelle agent- og menneske-prompts: menneskene slipper alltid gjennom og agentene nektes kun over taket", async () => {
    const s = await scene("high");
    const results = await Promise.all([
      ...Array.from({ length: 6 }, (_unused, i) => propose(s, callOf(i))),
      ...Array.from({ length: 4 }, (_unused, i) => s.store.requestPending(callOf(100 + i), s.who, ["owner_action_tier"]))
    ]);
    expect(results.slice(6).every((r) => "created" in r && r.created)).toBe(true);
    const events = await eventsOf(s.org.tenant);
    const agentIssued = events.filter((e) => e.kind === "issued" && e.path === "agent").length;
    const humanIssued = events.filter((e) => e.kind === "issued" && e.path === "human").length;
    const agentBlocked = events.filter((e) => e.kind === "rate_limited" && e.path === "agent").length;
    expect(humanIssued).toBe(4);
    // Taket (3) gjelder alle utstedte prompts i vinduet, så agentene får høyst 3 minus de menneske-promptene som kom foran dem; hver agent er enten utstedt eller nektet (ingen mistet).
    expect(agentIssued).toBeLessThanOrEqual(3);
    expect(agentIssued + agentBlocked).toBe(6);
    expect(events.filter((e) => e.kind === "rate_limited" && e.path === "human")).toEqual([]);
  });
});
