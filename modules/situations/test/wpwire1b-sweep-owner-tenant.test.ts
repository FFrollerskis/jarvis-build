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
import type { Incident } from "@jarvis/incidents";
import { InMemoryDeviceRegistry, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { TelegramTransport, ToolGateway, firstWaveTools, type SecretProvider } from "@jarvis/tool-gateway";
import { DomainPauseRegistry } from "../src/domain-pause.ts";
import { SituationEngine } from "../src/service.ts";
import { assertSituationSweepHealthy, runSituationSweepForAllTenants, type SituationSweepAllDeps } from "../src/sweep.ts";

/**
 * WP-WIRE1b: eierens egen person-tenant tas med i det daglige situasjonssveipet KUN når `ownerTenant` er gitt (main.ts: kun med `JARVIS_SITUATION_OWNER_TENANT=on`). Samme vurderings- og varselvei og samme pauser;
 * aldri auto-ACT fra sveipet for den tillagte tenanten. Ekte `SituationEngine`, `ToolGateway`, `PolicyGateway`, `TelegramTransport` og Postgres; kun leverandørens HTTP (`fetch`) er mocket. Syntetiske data.
 */
const OWNER = "person-w1b-owner";
const OTHER = "person-w1b-other";
const OWN = "tenant-w1b-own";
const OTHER_PERSON = "tenant-w1b-other-person";
const ORG = "tenant-w1b-org";
const CHAT = "424243";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let engine: SituationEngine;
let openLoops: OpenLoopService;
let delivered: string[] = [];
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-w1b-sweep-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_w1b_sweep LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_w1b_sweep");
  for (const person of [OWNER, OTHER]) await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Person')", [person]);
  for (const [tenant, kind, person] of [[OWN, "person", OWNER], [OTHER_PERSON, "person", OTHER], [ORG, "business", OWNER]] as const) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenant, kind]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [person, tenant]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
  }
  app = createPool({ ...base, user: "jarvis_w1b_sweep", password: "pw2" });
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
  for (const table of ["situations", "situation_domain_pauses", "situation_autonomy_policies", "situation_notification_policies", "business_open_loops", "business_followups", "tool_executions"]) await admin.query(`DELETE FROM ${table}`);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function gatewayFor(ownerTenants: readonly string[]): ToolGateway {
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [...ownerTenants] } });
  const secrets: SecretProvider = { name: "test", async get(ref) { return ref === "JARVIS_TELEGRAM_TOKEN" ? ["123456", "synthetic"].join(":") : null; } };
  const gateway = new ToolGateway(app, policy, secrets, controls, undefined, { credentialBinding: { owner_person_id: OWNER, owner_tenants: ownerTenants, internalRefs: new Set() } });
  for (const tool of firstWaveTools({ telegram: new TelegramTransport(async () => CHAT) })) {
    if (tool.tool_id === "telegram" && tool.action === "notify") gateway.register(tool);
  }
  return gateway;
}

const identityFor = (tenant: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-w1b-${tenant}`, device_id: "jarvis-core", channel: "api", auth_strength: "active" });

async function seedLoop(tenantId: string, marker: string, priority = "normal", confidence: number | null = null): Promise<void> {
  seq += 1;
  await admin.query(
    `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, loop_type, detection_key, reason, priority, status, confidence)
     VALUES ($1, $2, 'business', 'overdue_followup', $3, $4, $5, 'open', $6)`,
    [`ol-w1b-${seq}`, tenantId, `followup:${seq}`, `Oppfølging ${marker} er forfalt`, priority, confidence]
  );
}

const situationRows = async (tenant: string): Promise<Array<{ stage: string; confidence: string | null }>> =>
  (await admin.query("SELECT stage, confidence FROM situations WHERE tenant_id = $1 ORDER BY detection_key", [tenant])).rows as Array<{ stage: string; confidence: string | null }>;

const detectOwnerLoops = (tenant: string, space: "business" | "personal" | "project" | "health" | "home" | "guest" | "shared") => openLoops.runSweep(tenant, space);

async function seedFollowup(id: string, title: string): Promise<void> {
  await admin.query("INSERT INTO business_followups (followup_id, tenant_id, title, due_at) VALUES ($1, $2, $3, now() - interval '3 days')", [id, OWN, title]);
}

const incident = (tenant: string): Incident => ({
  incident_id: `inc-w1b-${tenant}`, tenant_id: tenant, memory_space_id: "business", title: `Tjeneste nede ${tenant}`, severity: "medium", status: "open",
  detection_source: "test", opened_at: new Date().toISOString(), updated_at: new Date().toISOString()
} as unknown as Incident);
const incidents = { listIncidents: async (tenant: string) => [incident(tenant)] };

const OWNERS = [OWN, ORG];
const sweep = (extra: Partial<SituationSweepAllDeps> = {}) =>
  runSituationSweepForAllTenants(app, { openLoops, engine, gateway: gatewayFor(OWNERS), identityFor: identityFor, ownerTenants: OWNERS, ...extra });

const situationTenants = async (): Promise<string[]> => (await admin.query("SELECT DISTINCT tenant_id FROM situations ORDER BY tenant_id")).rows.map((r) => r.tenant_id as string);

describe("situasjonssveipet og eierens egen tenant", () => {
  it("UTELATT `ownerTenant` (flagget AV): kun business-tenants; eierens løkke og hendelse blir aldri situasjoner og aldri varsler", async () => {
    await seedLoop(OWN, "min-egen");
    await seedLoop(ORG, "org-sak");
    const auto = vi.spyOn(engine, "autoActPending");
    const results = await sweep({ incidents });
    expect(Object.keys(results)).toEqual([ORG]);
    expect(await situationTenants()).toEqual([ORG]);
    expect(delivered.some((m) => m.includes("min-egen") || m.includes(OWN))).toBe(false);
    expect(delivered.filter((m) => m.includes("org-sak"))).toHaveLength(1);
    expect(auto.mock.calls.map((c) => c[0])).toEqual([ORG]);
    assertSituationSweepHealthy(results);
  });

  it("med `ownerTenant`: samme vurderingsvei og varsel for eierens løkke og hendelse, ALDRI auto-ACT for den; business-tenanten er uendret; en annen person sin tenant røres aldri", async () => {
    await seedLoop(OWN, "min-egen");
    await seedLoop(ORG, "org-sak");
    await seedLoop(OTHER_PERSON, "andres-sak");
    const auto = vi.spyOn(engine, "autoActPending");
    const results = await sweep({ incidents, ownerTenant: OWN });
    expect(Object.keys(results).sort()).toEqual([ORG, OWN].sort());
    expect(await situationTenants()).toEqual([ORG, OWN].sort());
    expect(results[OWN]?.ingested).toBe(2);
    expect(results[OWN]?.delivery.delivered).toBe(2);
    expect(delivered.filter((m) => m.includes("min-egen"))).toHaveLength(1);
    expect(delivered.filter((m) => m.includes(`Tjeneste nede ${OWN}`))).toHaveLength(1);
    expect(delivered.some((m) => m.includes("andres-sak") || m.includes(OTHER_PERSON))).toBe(false);
    expect(auto.mock.calls.map((c) => c[0]), "auto-ACT kun for business-tenanten").toEqual([ORG]);
    assertSituationSweepHealthy(results);

    // Et nytt sveip sender ingenting på nytt.
    const before = delivered.length;
    await sweep({ incidents, ownerTenant: OWN });
    expect(delivered).toHaveLength(before);
  });

  it("domenepause gjelder også eierens tenant: situasjonen finnes, men varsles ikke", async () => {
    await admin.query("INSERT INTO situation_domain_pauses (domain, reason, paused_by) VALUES ('pipeline', 'test', $1)", [OWNER]);
    await seedLoop(OWN, "pauset-sak");
    const results = await sweep({ ownerTenant: OWN });
    expect(results[OWN]?.ingested).toBe(1);
    expect(results[OWN]?.delivery).toMatchObject({ delivered: 0, paused: 1 });
    expect(delivered).toHaveLength(0);
    expect(await situationTenants()).toEqual([OWN]);
    assertSituationSweepHealthy(results);
  });

  it("er `ownerTenant` allerede en business-tenant: én gang i listen og uendret (auto-ACT kjører som før)", async () => {
    await seedLoop(ORG, "org-sak");
    const auto = vi.spyOn(engine, "autoActPending");
    const results = await sweep({ ownerTenant: ORG });
    expect(Object.keys(results)).toEqual([ORG]);
    expect(results[ORG]?.delivery.delivered).toBe(1);
    expect(auto.mock.calls.map((c) => c[0])).toEqual([ORG]);
  });

  it("en eiertenant uten leveringsrett (ikke suveren) er en FEIL som for andre suverene tenants, aldri stille", async () => {
    await seedLoop(OWN, "min-egen");
    const results = await runSituationSweepForAllTenants(app, { openLoops, engine, gateway: gatewayFor([ORG]), identityFor: identityFor, ownerTenants: OWNERS, ownerTenant: OWN });
    expect(results[OWN]?.delivery.blocked).toBe(1);
    expect(() => assertSituationSweepHealthy(results)).toThrow(/situation_sweep_failed/);
  });

  it("eiersteget gir aldri et forslag: heller ikke en handlingsrunde utenfor sveipet kan handle på eierens tenant, mens en business-tenant handler som før", async () => {
    const gateway = gatewayFor(OWNERS);
    const acting = new SituationEngine(app, new DomainPauseRegistry(), { owner_person_id: OWNER }, { definitionLookup: (tool, action) => gateway.get(tool, action) });
    for (const tenant of [OWN, ORG]) {
      await acting.setAutonomyPolicy(tenant, "business", { domain: "pipeline", tool_id: "telegram", action: "notify", parameters: { message: "handling utført" } }, OWNER);
    }
    await seedLoop(OWN, "min-egen", "high", 0.95);
    await seedLoop(ORG, "org-sak", "high", 0.95);
    const results = await sweep({ engine: acting, gateway, ownerTenant: OWN });
    expect(await situationRows(OWN)).toEqual([{ stage: "inform", confidence: null }]);
    expect(results[ORG]?.auto_act.attempted, "samme policy virker for business-tenanten").toBe(1);
    expect((await acting.autoActPending(OWN, "business", gateway, identityFor(OWN))).attempted).toBe(0);
    expect(delivered.filter((m) => m === "handling utført")).toHaveLength(1);
  });

  it("gjorte saker lukkes av deteksjonen før varsling: en fullført oppfølging gir ingen melding, en åpen gjør det", async () => {
    await seedFollowup("fu-w1b-done", "gjort-sak");
    await seedFollowup("fu-w1b-open", "åpen-sak");
    await openLoops.runSweep(OWN, "business"); // løkkene finnes fra en tidligere runde
    await admin.query("UPDATE business_followups SET status = 'completed', completed_at = now() WHERE followup_id = 'fu-w1b-done'");
    const results = await sweep({ ownerTenant: OWN, detectOwnerLoops });
    expect(delivered.filter((m) => m.includes("åpen-sak"))).toHaveLength(1);
    expect(delivered.some((m) => m.includes("gjort-sak"))).toBe(false);
    expect(results[OWN]?.ingested).toBe(1);
    expect((await admin.query("SELECT status FROM business_open_loops WHERE followup_id = 'fu-w1b-done'")).rows).toEqual([{ status: "resolved" }]);
    assertSituationSweepHealthy(results);
  });

  it("feiler deteksjonen, tas ingen åpne løkker inn for eieren (hendelser og business-tenanten går som før), og kjøringen meldes som feilet", async () => {
    await seedLoop(OWN, "ubekreftet-sak");
    await seedLoop(ORG, "org-sak");
    const results = await sweep({ ownerTenant: OWN, incidents, detectOwnerLoops: async () => { throw new Error("synthetic"); } });
    expect(delivered.some((m) => m.includes("ubekreftet-sak"))).toBe(false);
    expect(delivered.filter((m) => m.includes(`Tjeneste nede ${OWN}`))).toHaveLength(1);
    expect(delivered.filter((m) => m.includes("org-sak"))).toHaveLength(1);
    expect(results[OWN]?.errors).toEqual(["detect:Error:synthetic"]);
    expect(() => assertSituationSweepHealthy(results)).toThrow(/situation_sweep_failed/);
  });

  it("tak: høyst 15 løkker får sitt første varsel per kjøring for eieren, resten i neste; business-tenanter vurderes som før", async () => {
    for (let i = 0; i < 17; i += 1) {
      await seedLoop(OWN, `egen-${i}`);
      await seedLoop(ORG, `org-${i}`);
    }
    const first = await sweep({ ownerTenant: OWN });
    expect(first[OWN]).toMatchObject({ ingested: 15, delivery: { delivered: 15, deferred: 0 } });
    expect(first[ORG]).toMatchObject({ ingested: 17, delivery: { delivered: 15, deferred: 2 } });
    const second = await sweep({ ownerTenant: OWN });
    expect(second[OWN]).toMatchObject({ ingested: 17, delivery: { delivered: 2, deferred: 0 } });
    expect(delivered.filter((m) => m.includes("egen-"))).toHaveLength(17);
    assertSituationSweepHealthy(second);
  });

  it("stille timer: et forhold som ennå ikke er varslet, teller mot taket også når det alt er registrert", async () => {
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await engine.setNotificationPolicy(OWN, "business", { quiet_hours_start_utc: 1, quiet_hours_end_utc: 3 });
    for (let i = 0; i < 17; i += 1) await seedLoop(OWN, `egen-${i}`);
    const quiet = await sweep({ ownerTenant: OWN, now: () => Date.parse(`${day}T02:00:00Z`) });
    expect(quiet[OWN]).toMatchObject({ ingested: 15, delivery: { delivered: 0 } });
    expect(delivered).toHaveLength(0);
    const awake = await sweep({ ownerTenant: OWN, now: () => Date.parse(`${day}T12:00:00Z`) });
    expect(awake[OWN]).toMatchObject({ ingested: 15, delivery: { delivered: 15, deferred: 0 } });
  });

  it("et varsel en annen kaller sender akkurat nå er ingen feil i sveipet; et gammelt uavklart kall teller fortsatt som ulevert", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reachedTransport!: () => void;
    const inTransport = new Promise<void>((resolve) => (reachedTransport = resolve));
    vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
      delivered.push(String((JSON.parse(String(init?.body ?? "{}")) as { text?: string }).text));
      reachedTransport();
      await held;
      return new Response(JSON.stringify({ ok: true, result: { message_id: delivered.length } }), { status: 200 });
    });
    const gateway = gatewayFor(OWNERS);
    await engine.evaluateCandidate(OWN, "business", { domain: "pipeline", detection_key: "test:overlapp", priority: "normal", reason: "samtidig-sak" });
    const other = engine.deliverPendingInformNotifications(OWN, "business", gateway, identityFor(OWN)); // signalsløperens runde
    await inTransport;

    const during = await sweep({ ownerTenant: OWN, gateway });
    expect(during[OWN]?.delivery).toMatchObject({ delivered: 0, pending: 0, in_flight: 1 });
    assertSituationSweepHealthy(during);

    await admin.query("UPDATE tool_executions SET executed_at = executed_at - interval '10 minutes' WHERE tenant_id = $1", [OWN]);
    const later = await sweep({ ownerTenant: OWN, gateway });
    expect(later[OWN]?.delivery).toMatchObject({ delivered: 0, pending: 1 });
    expect(() => assertSituationSweepHealthy(later)).toThrow(/situation_sweep_failed/);

    release();
    expect((await other).delivered).toBe(1);
    expect(delivered.filter((m) => m.includes("samtidig-sak"))).toHaveLength(1);
  });

  it("fullfører den andre kalleren mellom lesingen og utsendelsen, er det heller ingen feil", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reachedTransport!: () => void;
    const inTransport = new Promise<void>((resolve) => (reachedTransport = resolve));
    vi.stubGlobal("fetch", async () => {
      reachedTransport();
      await held;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    });
    const gateway = gatewayFor(OWNERS);
    await engine.evaluateCandidate(OWN, "business", { domain: "pipeline", detection_key: "test:overlapp", priority: "normal", reason: "samtidig-sak" });
    const other = engine.deliverPendingInformNotifications(OWN, "business", gateway, identityFor(OWN));
    await inTransport;
    const finishesFirst = {
      execute: async () => {
        release();
        await other;
        return { ok: false, reason: "execution_in_flight_or_outcome_unknown" };
      }
    } as unknown as ToolGateway;
    const results = await sweep({ ownerTenant: OWN, gateway: finishesFirst });
    expect(results[OWN]?.delivery).toMatchObject({ delivered: 0, pending: 0, in_flight: 1 });
    assertSituationSweepHealthy(results);
  });
});
