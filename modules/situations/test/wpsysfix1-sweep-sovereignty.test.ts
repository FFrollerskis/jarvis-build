import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { OpenLoopService } from "@jarvis/business";
import { PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { TelegramTransport, ToolGateway, firstWaveTools, type SecretProvider } from "@jarvis/tool-gateway";
import { DomainPauseRegistry } from "../src/domain-pause.ts";
import { MAX_SENDER_NOTICES_PER_DAY } from "../src/external-trigger-caps.ts";
import { SituationEngine } from "../src/service.ts";
import { assertSituationSweepHealthy, runSituationSweep, runSituationSweepForAllTenants, unhealthySituationSweep } from "../src/sweep.ts";

/**
 * WP-SYSFIX1: situasjonssveipet og eierens legitimasjon (samme mønster som ukesbriefen). Gatewayen binder eierens Telegram til eierens SUVERENE tenants (D-377); en bedriftstenant utenfor dem får derfor aldri varslene. Det er
 * en bevisst sperre, ikke en leveringsfeil: sveipet skal ikke bokføres som mislykket (og prøves på nytt fire ganger om dagen). For en suveren tenant er den samme nektelsen fortsatt en feil.
 * Ekte `ToolGateway`, `PolicyGateway`, `TelegramTransport` og Postgres; kun leverandørens HTTP (`fetch`) er mocket.
 */
const OWNER = "person-sys-owner";
const OTHER = "person-sys-other";
const SOVEREIGN = "tenant-sweep-own";
const ORG = "tenant-sweep-org";
const CHAT = "424242";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let engine: SituationEngine;
let openLoops: OpenLoopService;
let delivered: string[] = [];
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sweep-sov-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sweep_sov LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sweep_sov");
  for (const person of [OWNER, OTHER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person')", [person]);
  for (const tenant of [SOVEREIGN, ORG]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    for (const person of [OWNER, OTHER]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  }
  app = createPool({ ...base, user: "jarvis_sweep_sov", password: "pw2" });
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
  for (const table of ["situations", "situation_autonomy_policies", "business_open_loops", "tool_executions"]) await admin.query(`DELETE FROM ${table}`);
});
afterEach(() => vi.unstubAllGlobals());

/** Samme kjede som `main.ts`: PolicyGateway med eier-autoritet, ToolGateway med credential-binding og den ekte `telegram.notify`-definisjonen. */
function gatewayFor(ownerTenants: readonly string[]): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [...ownerTenants] }
  });
  const secrets: SecretProvider = { name: "test", async get(ref) { return ref === "JARVIS_TELEGRAM_TOKEN" ? ["123456", "synthetic"].join(":") : null; } };
  const gateway = new ToolGateway(app, policy, secrets, controls, undefined, { credentialBinding: { owner_person_id: OWNER, owner_tenants: ownerTenants, internalRefs: new Set() } });
  for (const tool of firstWaveTools({ telegram: new TelegramTransport(async () => CHAT) })) {
    if (tool.tool_id === "telegram" && tool.action === "notify") gateway.register(tool);
  }
  return gateway;
}

const identityFor = (person: string) => (tenant: string): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: `sess-sweep-${tenant}`, device_id: "jarvis-core", channel: "api", auth_strength: "active"
});

async function seedLoop(tenantId: string): Promise<void> {
  seq += 1;
  await admin.query(
    `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, priority, status)
     VALUES ($1, $2, 'business', 'overdue_followup', $3, $4, 'normal', 'open')`,
    [`ol-${seq}`, tenantId, `followup:${seq}`, `Oppfølging ${seq} er forfalt`]
  );
}

const sweepAll = (options: { ownerTenants?: readonly string[]; person?: string; gatewayTenants?: readonly string[] } = {}) =>
  runSituationSweepForAllTenants(app, {
    openLoops, engine,
    gateway: gatewayFor(options.gatewayTenants ?? [SOVEREIGN]),
    identityFor: identityFor(options.person ?? OWNER),
    ...(options.ownerTenants !== undefined ? { ownerTenants: options.ownerTenants } : {})
  });

describe("situasjonssveipet: eierens legitimasjon gjelder kun suverene tenants", () => {
  it("ikke-suveren tenant: ingenting sendt, sveipet er sunt (withheld, ikke pending), og den suverene får sitt varsel", async () => {
    await seedLoop(SOVEREIGN);
    await seedLoop(ORG);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const results = await sweepAll({ ownerTenants: [SOVEREIGN] });
    expect(results[ORG]!.delivery).toMatchObject({ delivered: 0, pending: 0, withheld: 1 });
    expect(results[ORG]!.delivery.blocked).toBeUndefined();
    expect(results[SOVEREIGN]!.delivery).toMatchObject({ delivered: 1, pending: 0 });
    expect(delivered).toHaveLength(1);
    expect(() => assertSituationSweepHealthy(results)).not.toThrow();
    const skipped = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("situation_sweep_skipped"));
    expect(skipped.map((l) => JSON.parse(l))).toEqual([{ msg: "situation_sweep_skipped", tenants: [{ tenant_id: ORG, notices: 1 }], hint: "JARVIS_OWNER_EXTRA_TENANTS" }]);
    log.mockRestore();
    // Varselet står fortsatt i køen (leveres den dagen eieren gjør tenanten suveren).
    expect(await engine.listPendingInformNotifications(ORG, "business")).toHaveLength(1);
  });

  it("uten listen over suverene tenants er nektelsen en feil (fail-closed)", async () => {
    await seedLoop(ORG);
    const results = await sweepAll();
    expect(results[ORG]!.delivery).toMatchObject({ pending: 0, blocked: 1 });
    expect(results[ORG]!.delivery.withheld).toBeUndefined();
    expect(unhealthySituationSweep(ORG, results[ORG]!)).toMatchObject({ pending_deliveries: 1 });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => assertSituationSweepHealthy(results)).toThrow(`situation_sweep_failed:${ORG}`);
    error.mockRestore();
  });

  it("en suveren tenant med nektet binding (feil person) er fortsatt en feil", async () => {
    await seedLoop(SOVEREIGN);
    const results = await sweepAll({ person: OTHER, ownerTenants: [SOVEREIGN] });
    expect(results[SOVEREIGN]!.delivery).toMatchObject({ delivered: 0, blocked: 1 });
    expect(results[SOVEREIGN]!.delivery.withheld).toBeUndefined();
    expect(unhealthySituationSweep(SOVEREIGN, results[SOVEREIGN]!)).not.toBeNull();
    expect(delivered).toHaveLength(0);
  });

  it("direkte `runSituationSweep` (uten listen) teller nektelsen som ulevert", async () => {
    await seedLoop(ORG);
    const result = await runSituationSweep(ORG, "business", { openLoops, engine, gateway: gatewayFor([SOVEREIGN]), identity: identityFor(OWNER)(ORG) });
    expect(result.delivery.blocked).toBe(1);
    expect(unhealthySituationSweep(ORG, result)).not.toBeNull();
  });

  it("alle eiervarsel-veiene følger regelen: samlevarsel, tak nådd og hengende claim", async () => {
    // Over avsendertaket: enkeltvarsler nektes, og samlevarselet for de holdte nektes.
    for (let i = 0; i <= MAX_SENDER_NOTICES_PER_DAY; i += 1) {
      await engine.evaluateCandidate(ORG, "business", { domain: "support", detection_key: `ticket:${i}`, priority: "normal", reason: `Sak ${i}`, origin_key: "sender-bucket" });
    }
    // Døgntak nådd for en autonom binding.
    await admin.query(
      `INSERT INTO situation_autonomy_policies (tenant_id, memory_space_id, domain, scope_key, tool_id, action, parameters, enabled, actor_person_id, max_acts_per_day, acts_window_start, acts_in_window, cap_reached_at)
       VALUES ($1, 'business', 'health', '*', 'telegram', 'notify', '{}'::jsonb, true, $2, 1, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1, now())`,
      [ORG, OWNER]
    );
    // Hengende ACT-claim.
    await admin.query(
      `UPDATE situations SET act_idempotency_key = 'stuck-claim', act_claimed_at = now() - interval '2 hours', act_operation_fingerprint = 'fp', act_notify_message = 'melding'
       WHERE tenant_id = $1 AND detection_key = 'ticket:0'`,
      [ORG]
    );
    const delivery = await engine.deliverPendingInformNotifications(ORG, "business", gatewayFor([SOVEREIGN]), identityFor(OWNER)(ORG));
    // 3 enkeltvarsler + 1 samlevarsel + 1 tak-varsel + 1 hengende claim.
    expect(delivery.blocked).toBe(MAX_SENDER_NOTICES_PER_DAY + 3);
    expect(delivery.pending).toBe(0);
    expect(delivery.cap_notices).toBeUndefined();
    expect(delivery.stuck_notices).toBeUndefined();
    expect(delivery.summarised).toBeUndefined();
    expect(delivered).toHaveLength(0);
    // Ingenting er bokført som sendt: taket er fortsatt uvarslet og samtlige varsler står i køen.
    expect((await admin.query("SELECT cap_notified_window FROM situation_autonomy_policies WHERE tenant_id = $1", [ORG])).rows).toEqual([{ cap_notified_window: null }]);
    expect(await engine.listPendingInformNotifications(ORG, "business")).toHaveLength(MAX_SENDER_NOTICES_PER_DAY + 1);
  });
});

describe("main.ts gir sveipet samme liste som gatewayens binding", () => {
  it("`ownerTenants` står i kallet til runSituationSweepForAllTenants", async () => {
    const main = await readFile(fileURLToPath(new URL("../../../apps/api/src/main.ts", import.meta.url)), "utf8");
    const at = main.indexOf("runSituationSweepForAllTenants(pool, {");
    expect(at).toBeGreaterThan(-1);
    expect(main.slice(at, main.indexOf(".then(assertSituationSweepHealthy)", at))).toContain("ownerTenants\n");
  });
});
