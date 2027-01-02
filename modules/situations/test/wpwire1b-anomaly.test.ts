import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { OpenLoopService } from "@jarvis/business";
import { PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { TelegramTransport, ToolGateway, firstWaveTools, type SecretProvider } from "@jarvis/tool-gateway";
import { createAnomalySource } from "../src/anomaly-source.ts";
import { DomainPauseRegistry } from "../src/domain-pause.ts";
import { SituationEngine } from "../src/service.ts";
import { assertSituationSweepHealthy, runSituationSweepForAllTenants, type SituationSweepAllDeps } from "../src/sweep.ts";

/**
 * WP-WIRE1b (funn 4): avvikskilden (`cost_events` og `scheduler_state`) og sveipets avvikssteg mot ekte Postgres (NOSUPERUSER-rolle, RLS gjelder), med den ekte motoren, gatewayen og Telegram-transporten; kun
 * leverandørens HTTP (`fetch`) er mocket. Syntetiske data.
 */
const OWNER = "person-w1ba-owner";
const OWN = "tenant-w1ba-own";
const ORG = "tenant-w1ba-org";
const DAY_MS = 86_400_000;
const CHAT = "424244";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let engine: SituationEngine;
let openLoops: OpenLoopService;
let delivered: string[] = [];
const JOBS = ["jobb-a", "jobb-b", "jobb-c"];

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1b-anomaly-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_w1b_anomaly LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_w1b_anomaly");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const [tenant, kind] of [[OWN, "person"], [ORG, "business"]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, kind]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  }
  app = createPool({ ...base, user: "jarvis_w1b_anomaly", password: "pw2" });
  engine = new SituationEngine(app, new DomainPauseRegistry(), { owner_person_id: OWNER });
  openLoops = new OpenLoopService(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

beforeEach(async () => {
  delivered = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
    delivered.push(String((JSON.parse(String(init?.body ?? "{}")) as { text?: string }).text));
    return new Response(JSON.stringify({ ok: true, result: { message_id: delivered.length } }), { status: 200 });
  });
  for (const table of ["situations", "situation_domain_pauses", "situation_notification_policies", "business_open_loops", "tool_executions", "cost_events", "scheduler_state"]) await admin.query(`DELETE FROM ${table}`);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const utcDay = (daysAgo: number): string => new Date(NOW - daysAgo * DAY_MS).toISOString().slice(0, 10);
const osloDay = (daysAgo: number): string => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date(NOW - daysAgo * DAY_MS));
const cost = (tenant: string, daysAgo: number, ore: number, currency = "NOK") =>
  admin.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, currency, at) VALUES ($1, 'model:test', $2, $3, $4)", [tenant, ore, currency, `${utcDay(daysAgo)}T12:00:00Z`]);
/** En vanlig periode på 1000 øre per dag fra `from` til 2 døgn tilbake, og så det gitte beløpet i går. */
async function history(tenant: string, yesterday: number, from = 26, currency = "NOK"): Promise<void> {
  for (let day = 2; day <= from; day += 1) await cost(tenant, day, 1_000, currency);
  await cost(tenant, 1, yesterday, currency);
}
const completed = (name: string, daysAgo: number) =>
  admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) VALUES ($1, $2, 'seed', $3)", [name, osloDay(daysAgo), new Date(NOW - daysAgo * DAY_MS).toISOString()]);
/** En dag der jobben ble tatt (claim) uten å fullføre. */
const failed = (name: string, daysAgo: number) =>
  admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, attempts) VALUES ($1, $2, 'seed', 4)", [name, osloDay(daysAgo)]);
const source = (names: readonly string[] = JOBS, tenantId = OWN) => createAnomalySource({ pool: app, tenantId, jobNames: () => names });
const keys = async (names?: readonly string[], tenantId?: string): Promise<string[]> => (await source(names, tenantId).candidates("business", NOW)).map((c) => c.detection_key);

describe("kostnadshopp fra cost_events", () => {
  it("et hopp i går gir en spend-kandidat uten beløp, kun fra eierens egne NOK-rader", async () => {
    await history(OWN, 50_000);
    await history(ORG, 10_000_000); // en annen tenant: teller aldri
    for (let day = 1; day <= 26; day += 1) await cost(OWN, day, 9_000_000, "EUR"); // annen valuta: teller aldri
    const [candidate] = await source().candidates("business", NOW);
    expect(candidate).toMatchObject({ domain: "spend", priority: "high", detection_key: `spend_anomaly:ai_cost:${utcDay(1)}` });
    expect(candidate?.confidence).toBeUndefined();
    expect(candidate?.reason).toContain("ganger høyere");
    expect(candidate?.reason).not.toMatch(/50000|50 000|500[,.]00|øre|\bkr\b|NOK/);
  });

  it("andre tenanters hopp gir aldri noen kandidat, og tynn historikk, dagens kostnad eller flat serie gir ingenting", async () => {
    await history(ORG, 10_000_000);
    await history(OWN, 1_000);
    expect(await keys()).toEqual([]);
    await admin.query("DELETE FROM cost_events");
    await history(OWN, 50_000, 10); // under 14 døgn historikk
    expect(await keys()).toEqual([]);
    await admin.query("DELETE FROM cost_events");
    await history(OWN, 1_000);
    await cost(OWN, 0, 9_000_000); // i dag er ikke et fullført døgn
    expect(await keys()).toEqual([]);
  });

  it("sum per døgn: mange små rader samme dag teller sammen", async () => {
    await history(OWN, 1_000);
    for (let i = 0; i < 30; i += 1) await cost(OWN, 1, 2_000);
    expect(await keys()).toEqual([`spend_anomaly:ai_cost:${utcDay(1)}`]);
  });

  it("døgnene er UTC: en kostnad 23:30 UTC hører til det døgnet, og døgnet regnes først som fullført etter midnatt UTC", async () => {
    for (let day = 2; day <= 26; day += 1) await cost(OWN, day, 1_000);
    await admin.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, currency, at) VALUES ($1, 'model:test', 50000, 'NOK', $2)", [OWN, `${utcDay(1)}T23:30:00Z`]);
    expect(await source().candidates("business", Date.parse(`${utcDay(1)}T23:30:00Z`))).toEqual([]);
    const afterMidnight = await source().candidates("business", Date.parse(`${utcDay(0)}T00:30:00Z`));
    expect(afterMidnight.map((candidate) => candidate.detection_key)).toEqual([`spend_anomaly:ai_cost:${utcDay(1)}`]);
  });

  it("en serie som slutter for tre døgn siden er for gammel; slutter den for to døgn siden, vurderes den", async () => {
    for (let day = 4; day <= 28; day += 1) await cost(OWN, day, 1_000);
    await cost(OWN, 3, 50_000);
    expect(await keys()).toEqual([]);
    await admin.query("DELETE FROM cost_events");
    for (let day = 3; day <= 27; day += 1) await cost(OWN, day, 1_000);
    await cost(OWN, 2, 50_000);
    expect(await keys()).toEqual([`spend_anomaly:ai_cost:${utcDay(2)}`]);
  });
});

describe("stilnede jobber fra scheduler_state", () => {
  it("en registrert jobb uten fullføring på over to døgn, som er forsøkt uten å fullføre, gir én operations-kandidat", async () => {
    await completed("jobb-a", 3);
    await failed("jobb-a", 2);
    await failed("jobb-a", 1);
    await completed("jobb-b", 1);
    const candidates = await source().candidates("business", NOW);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ domain: "operations", detection_key: `job_stale:jobb-a@${new Date(NOW - 3 * DAY_MS).toISOString()}` });
    expect(candidates[0]?.reason).toContain("«jobb-a»");
    expect(candidates[0]?.reason).toContain("72 timer");
  });

  it("aldri fullført, ikke registrert, nylig fullført, prosessen nede eller jobben av og nylig på igjen gir ingenting", async () => {
    // Aldri fullført: kun claims uten completed_at.
    await failed("jobb-a", 5);
    await failed("jobb-a", 1);
    expect(await keys()).toEqual([]);
    await admin.query("DELETE FROM scheduler_state");
    // Ikke registrert av prosessen.
    await completed("annen-jobb", 5);
    await failed("annen-jobb", 1);
    expect(await keys(["jobb-b"])).toEqual([]);
    await admin.query("DELETE FROM scheduler_state");
    // Nedetid, eller jobben slått av: ingen forsøk etter siste fullføring, selv om andre jobber har kjørt hver dag siden.
    await completed("jobb-a", 5);
    for (const day of [4, 3, 2, 1]) await completed("jobb-b", day);
    expect(await keys()).toEqual([]);
    // Et gammelt mislykket forsøk (før den ble slått av) teller heller ikke ...
    await failed("jobb-a", 4);
    expect(await keys()).toEqual([]);
    // ... og dagens forsøk alene er ikke nok (dagen kan nettopp ha begynt) ...
    await failed("jobb-a", 0);
    expect(await keys()).toEqual([]);
    // ... men et forsøk i forgårs er det.
    await failed("jobb-a", 2);
    expect((await keys()).map((k) => k.split("@")[0])).toEqual(["job_stale:jobb-a"]);
    // Siste fullføring i forgårs, over 48 timer siden, og ingen forsøk etter: den fullførte dagen regnes ikke som et forsøk.
    await admin.query("DELETE FROM scheduler_state");
    await admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) VALUES ('jobb-a', $1, 'seed', $2)", [osloDay(2), new Date(NOW - 49 * 3_600_000).toISOString()]);
    expect(await keys()).toEqual([]);
    // Nylig fullført er ikke stilnet.
    await admin.query("DELETE FROM scheduler_state");
    await completed("jobb-a", 1);
    await completed("jobb-b", 1);
    expect(await keys()).toEqual([]);
    expect(await keys([])).toEqual([]);
  });

  it("forsøket telles på sveipets egen kalender (norsk tid), også når døgnet har skiftet i Norge, men ikke i UTC", async () => {
    await admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) VALUES ('jobb-a', $1, 'seed', $2)", [utcDay(6), `${utcDay(6)}T05:00:00Z`]);
    await admin.query("INSERT INTO scheduler_state (job_name, run_date, claimed_by, attempts) VALUES ('jobb-a', $1, 'seed', 4)", [utcDay(1)]);
    const candidates = await source().candidates("business", Date.parse(`${utcDay(1)}T23:30:00Z`));
    expect(candidates.map((candidate) => candidate.detection_key.split("@")[0])).toEqual(["job_stale:jobb-a"]);
  });
});

describe("en episode mates inn én gang", () => {
  it("varslet eller løst mates aldri inn igjen; holdt tilbake av stille timer mates inn på nytt", async () => {
    await completed("jobb-a", 3);
    await failed("jobb-a", 1);
    const src = source();
    const first = await src.candidates("business", NOW);
    expect(first).toHaveLength(1);
    const hour = new Date(NOW).getUTCHours();
    await admin.query("INSERT INTO situation_notification_policies (tenant_id, memory_space_id, quiet_hours_start_utc, quiet_hours_end_utc) VALUES ($1, 'business', $2, $3)", [OWN, hour, (hour + 1) % 24]);
    await engine.evaluateCandidate(OWN, "business", first[0]!, NOW);
    expect((await admin.query("SELECT stage, last_notified_at FROM situations")).rows).toEqual([{ stage: "remember", last_notified_at: null }]);
    expect(await src.candidates("business", NOW)).toHaveLength(1);
    await admin.query("DELETE FROM situation_notification_policies");
    await engine.evaluateCandidate(OWN, "business", first[0]!, NOW);
    expect(await src.candidates("business", NOW)).toEqual([]);
    await admin.query("DELETE FROM situations");
    await engine.evaluateCandidate(OWN, "business", first[0]!, NOW);
    await admin.query("UPDATE situations SET status = 'resolved', last_notified_at = NULL, inform_message = NULL");
    expect(await src.candidates("business", NOW)).toEqual([]);
    // En løst episode i en annen tenant eller et annet rom stopper ikke eierens.
    await admin.query("UPDATE situations SET tenant_id = $1", [ORG]);
    expect(await src.candidates("business", NOW)).toHaveLength(1);
  });
});

function gateway(): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [OWN, ORG] } });
  const secrets: SecretProvider = { name: "test", async get(ref) { return ref === "JARVIS_TELEGRAM_TOKEN" ? ["123456", "synthetic"].join(":") : null; } };
  const tools = new ToolGateway(app, policy, secrets, controls, undefined, { credentialBinding: { owner_person_id: OWNER, owner_tenants: [OWN, ORG], internalRefs: new Set() } });
  for (const tool of firstWaveTools({ telegram: new TelegramTransport(async () => CHAT) })) {
    if (tool.tool_id === "telegram" && tool.action === "notify") tools.register(tool);
  }
  return tools;
}
const identityFor = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-w1ba-${tenant}`, device_id: "jarvis-core", channel: "api", auth_strength: "active" });
const sweep = (extra: Partial<SituationSweepAllDeps> = {}) =>
  runSituationSweepForAllTenants(app, { openLoops, engine, gateway: gateway(), identityFor, ownerTenants: [OWN, ORG], ...extra });

async function seedLoop(tenantId: string, marker: string): Promise<void> {
  await admin.query(
    `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, priority, status)
     VALUES ($1, $2, 'business', 'overdue_followup', $3, $4, 'normal', 'open')`,
    [`ol-${marker}`, tenantId, `followup:${marker}`, `Oppfølging ${marker} er forfalt`]
  );
}
const withAnomalies = (): Partial<SituationSweepAllDeps> => ({ anomalies: source() });

describe("sveipets avvikssteg", () => {
  it("uten eiertenant-flagget: kun avvikene for eierens tenant varsles; åpne løkker, andre ventende situasjoner og auto-ACT røres ikke", async () => {
    await history(OWN, 50_000);
    await seedLoop(OWN, "min-lokke");
    await seedLoop(ORG, "org-lokke");
    // En annen, allerede ventende situasjon i eierens tenant (fra en annen kilde) hører ikke til avvikssteget.
    await engine.evaluateCandidate(OWN, "business", { domain: "pipeline", detection_key: "annen:1", priority: "normal", reason: "Annen ventende sak ikke-avvik" }, NOW);
    const auto = vi.spyOn(engine, "autoActPending");
    const results = await sweep(withAnomalies());
    expect(Object.keys(results).sort()).toEqual([ORG, OWN].sort());
    expect(results[OWN]).toMatchObject({ ingested: 1, errors: [] });
    expect(results[OWN]?.delivery.delivered).toBe(1);
    expect(delivered.filter((m) => m.includes("AI-bruken"))).toHaveLength(1);
    expect(delivered.filter((m) => m.includes("ikke-avvik") || m.includes("min-lokke"))).toEqual([]);
    expect(delivered.filter((m) => m.includes("org-lokke"))).toHaveLength(1);
    expect(auto.mock.calls.map((c) => c[0])).toEqual([ORG]);
    assertSituationSweepHealthy(results);
    const again = delivered.length;
    await sweep(withAnomalies());
    expect(delivered).toHaveLength(again);
  });

  it("med eiertenant-flagget OG avvik: én kjøring gir både løkken og avvikene, fortsatt uten auto-ACT", async () => {
    await history(OWN, 50_000);
    await seedLoop(OWN, "min-lokke");
    const auto = vi.spyOn(engine, "autoActPending");
    const results = await sweep({ ownerTenant: OWN, ...withAnomalies() });
    expect(results[OWN]?.ingested).toBe(2);
    expect(delivered.filter((m) => m.includes("AI-bruken"))).toHaveLength(1);
    expect(delivered.filter((m) => m.includes("min-lokke"))).toHaveLength(1);
    expect(auto.mock.calls.map((c) => c[0])).toEqual([ORG]);
  });

  it("kun-avvik-steget sender verken tak- eller hengende-handling-varsler for tenanten; det fulle eiersteget gjør det", async () => {
    await engine.evaluateCandidate(OWN, "business", { domain: "pipeline", detection_key: "hengende:1", priority: "normal", reason: "Hengende sak" }, NOW);
    await admin.query(
      "UPDATE situations SET stage = 'act', act_idempotency_key = 'w1ba-claim', act_operation_fingerprint = 'w1ba-fp', act_notify_message = 'x', act_claimed_at = now() - interval '1 day', last_notified_at = NULL, inform_message = NULL WHERE tenant_id = $1",
      [OWN]
    );
    const tools = gateway();
    const binding = new SituationEngine(app, new DomainPauseRegistry(), { owner_person_id: OWNER }, { definitionLookup: (tool, action) => tools.get(tool, action) });
    await binding.setAutonomyPolicy(OWN, "business", { domain: "pipeline", tool_id: "telegram", action: "notify", parameters: { message: "x" } }, OWNER);
    await admin.query("UPDATE situation_autonomy_policies SET cap_reached_at = now(), acts_window_start = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' WHERE tenant_id = $1", [OWN]);

    const anomalyOnly = await sweep(withAnomalies());
    expect(delivered).toEqual([]);
    expect(anomalyOnly[OWN]?.delivery).not.toHaveProperty("cap_notices");
    expect(anomalyOnly[OWN]?.delivery).not.toHaveProperty("stuck_notices");

    const full = await sweep({ ownerTenant: OWN, ...withAnomalies() });
    expect(full[OWN]?.delivery).toMatchObject({ cap_notices: 1, stuck_notices: 1 });
    await admin.query("DELETE FROM situation_autonomy_policies");
  });

  it("domenepause gjelder avvikene", async () => {
    await admin.query("INSERT INTO situation_domain_pauses (domain, reason, paused_by) VALUES ('spend', 'test', $1)", [OWNER]);
    await history(OWN, 50_000);
    const results = await sweep(withAnomalies());
    expect(results[OWN]?.delivery).toMatchObject({ delivered: 0, paused: 1 });
    expect(delivered).toHaveLength(0);
  });

  it("en avvikskilde for en business-tenant går gjennom det vanlige sveipet, én gang", async () => {
    await history(ORG, 50_000);
    await seedLoop(ORG, "org-lokke");
    const results = await sweep({ anomalies: source(JOBS, ORG) });
    expect(Object.keys(results)).toEqual([ORG]);
    expect(results[ORG]?.ingested).toBe(2);
    expect(delivered).toHaveLength(2);
  });

  it("en kilde som feiler gir en feillinje (usunt sveip), aldri stille, og velter ikke business-tenantens varsler", async () => {
    await seedLoop(ORG, "org-lokke");
    const results = await sweep({ anomalies: { tenantId: OWN, candidates: async () => { throw new Error("boom"); } } });
    expect(results[OWN]?.errors).toEqual(["anomaly:Error:boom"]);
    expect(delivered.filter((m) => m.includes("org-lokke"))).toHaveLength(1);
    expect(() => assertSituationSweepHealthy(results)).toThrow(/situation_sweep_failed/);
  });
});
