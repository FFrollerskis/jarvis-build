import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { VAULT_ENVIRONMENTS, connectionsConfigProblems } from "@jarvis/contracts";
import { ConnectionAccessGate } from "@jarvis/core";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { ACTOR, ConnectionsKit } from "../../../modules/core/test/support/connections-db.ts";
import { testCatalog } from "../../../modules/core/test/support/connections-fakes.ts";
import { CONNECTIONS_OFF, ConnectionsConfigError, assertConnectionsConfig, connectionsOrExit, loggingConnectionSignalSink, standardProcessCaches, startConnections } from "../src/connections-wiring.ts";

/**
 * WP-MC6a (K9): oppstarten av tilkoblingsregisteret i api og worker.
 *  A. kildevakter: ÉN oppstart i api og worker (etter vault v2, FØR `new ToolGateway(`), delene spres inn, cachene kobles til rett etter gatewayen, og flagget leses ALDRI rått utenfor wiring-filen (og kontrakten og CLI-en).
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), frosne tomme objekter, ingen poller, ingen EV-17-kilde.
 *  C. ukjent modus og manglende/ukjent miljø: api OG worker nekter å starte (kode 1), kun koden i meldingen (aldri verdien); en manglende migrasjon eller en databasefeil likeså (kun redigert tekst).
 *  D. observe/enforce mot ekte Postgres: porten i riktig modus og miljø, EV-17-kilden, cache-sinker, pollerne.
 *  E. ende til ende: en `ToolGateway` med runtime-valget nekter et tilbakekalt kall i enforce (ikke i observe), og en tilbakekalling invaliderer cachene via hendelseskøen.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAG = "JARVIS_MC_CONNECTIONS";
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;

let kit: ConnectionsKit;
const T = "tenant-wire";

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6a-wiring", [T]);
}, 240_000);
afterAll(async () => {
  await kit?.stop();
}, 120_000);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart (api), etter vault v2 og FØR ToolGateway; valget spres inn; cachene kobles til og køen startes rett etter gatewayen; EV-17-kilden sendes inn", () => {
    expect(count(MAIN, /const connections = await connectionsOrExit\(pool, "api", process\.env\);/g)).toBe(1);
    expect(MAIN.indexOf("const vaultV2 = await vaultV2OrExit(")).toBeLessThan(MAIN.indexOf("const connections = await connectionsOrExit("));
    expect(MAIN.indexOf("const connections = await connectionsOrExit(")).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /\.\.\.connections\.gateway,/g)).toBe(1);
    expect(count(MAIN, /connections\.attachCaches\(standardProcessCaches\(\{ health: toolGateway\.health, github: githubAuth\.app \}\)\);\s*connections\.start\(\);/g)).toBe(1);
    expect(MAIN.indexOf("connections.attachCaches(")).toBeGreaterThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /connectionStatus: connections\.connectionStatus/g)).toBe(1);
    expect(MAIN.indexOf("const connections = await connectionsOrExit(")).toBeLessThan(MAIN.indexOf("connectionStatus: connections.connectionStatus"));
    expect(count(MAIN, /JARVIS_MC_CONNECTIONS/g)).toBe(0);
  });

  it("worker-main.ts: samme oppstart (API/worker-parity), prosesstype worker, etter vault v2 og FØR ToolGateway; cachene kobles til rett etter gatewayen", () => {
    expect(count(WORKER, /const connections = await connectionsOrExit\(pool, "worker", process\.env\);/g)).toBe(1);
    expect(WORKER.indexOf("const vaultV2 = await vaultV2OrExit(")).toBeLessThan(WORKER.indexOf("const connections = await connectionsOrExit("));
    expect(WORKER.indexOf("const connections = await connectionsOrExit(")).toBeLessThan(WORKER.indexOf("new ToolGateway("));
    expect(count(WORKER, /\.\.\.connections\.gateway,/g)).toBe(1);
    expect(count(WORKER, /connections\.attachCaches\(standardProcessCaches\(\{ health: toolGateway\.health, github: githubAuth\.app \}\)\);\s*connections\.start\(\);/g)).toBe(1);
    expect(WORKER.indexOf("connections.attachCaches(")).toBeGreaterThan(WORKER.indexOf("new ToolGateway("));
    expect(count(WORKER, /JARVIS_MC_CONNECTIONS/g)).toBe(0);
  });

  it("flagget JARVIS_MC_CONNECTIONS leses aldri rått utenfor wiring-filen, kontrakten og CLI-en (ingen modul gjør sitt eget oppslag), og wiring-filen leser den kun via kontraktens funksjoner", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "test" || name === ".git" || name === "dist") continue;
        const path = resolve(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|mjs)$/.test(name) && codeOf(readFileSync(path, "utf8")).includes(FLAG)) hits.push(path.replace(`${REPO}/`, ""));
      }
    };
    for (const root of ["apps", "modules", "packages"]) walk(resolve(REPO, root));
    const allowed = ["apps/api/src/connections-cli.ts", "apps/api/src/connections-wiring.ts", "packages/contracts/src/connections.ts"];
    expect(hits.filter((h) => !allowed.includes(h))).toEqual([]);
    expect(hits).toContain("packages/contracts/src/connections.ts");
    const wiring = readFileSync(resolve(REPO, "apps/api/src/connections-wiring.ts"), "utf8");
    expect(wiring).not.toMatch(/env\[\s*["']JARVIS_MC_CONNECTIONS["']\s*\]|process\.env\.JARVIS_MC_CONNECTIONS/);
  });
});

describe("B: flagg AV", () => {
  it("usatt, tom og off: ingenting leses (poolen er en bombe), tomme frosne objekter, ingen miljøsjekk, ingen poller og ingen EV-17-kilde", async () => {
    for (const raw of [undefined, "", "off"]) {
      const env = raw === undefined ? { JARVIS_ENV: "ukjent" } : { [FLAG]: raw, JARVIS_ENV: "ukjent" };
      const rt = await startConnections({ pool: explode, processKind: "api", env });
      expect(rt).toBe(CONNECTIONS_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.mode).toBe("off");
      expect(rt.gateway).toEqual({});
      expect(rt.connectionStatus).toBeUndefined();
      expect(rt.environment).toBeUndefined();
      expect(Object.isFrozen(rt)).toBe(true);
      expect(Object.isFrozen(rt.gateway)).toBe(true);
    }
  });

  it("attachCaches, start, dispose og pollOnce er no-ops med flagget AV (ingenting registreres, ingen tidtaker, ingen spørring)", async () => {
    expect(CONNECTIONS_OFF.attachCaches(standardProcessCaches({ health: new Map(), github: { invalidate: () => undefined } }))).toEqual([]);
    expect(() => { CONNECTIONS_OFF.start(); CONNECTIONS_OFF.dispose(); }).not.toThrow();
    expect(await CONNECTIONS_OFF.pollOnce()).toEqual({ events_seen: 0, invalidated: 0, partial: 0, failed: false });
  });

  it("ToolGateway med valget AV er uendret: ingen `connections`-nøkkel i opsjonene", () => {
    const options: Record<string, unknown> = { classDPipeline: { enforce: true }, ...CONNECTIONS_OFF.gateway };
    expect("connections" in options).toBe(false);
    expect(Object.keys(options)).toEqual(["classDPipeline"]);
  });
});

describe("C: ugyldig konfigurasjon stopper oppstarten (kun koden)", () => {
  const hostile = ["Enforce", "pw", "0123456789abcdef"].join("-");
  it.each([
    [{ [FLAG]: hostile, JARVIS_ENV: "prod" }, ["connections_mode_invalid"]],
    [{ [FLAG]: "true", JARVIS_ENV: "prod" }, ["connections_mode_invalid"]],
    [{ [FLAG]: "Observe", JARVIS_ENV: "prod" }, ["connections_mode_invalid"]],
    [{ [FLAG]: " enforce", JARVIS_ENV: "prod" }, ["connections_mode_invalid"]],
    [{ [FLAG]: "observe" }, ["connections_environment_missing"]],
    [{ [FLAG]: "observe", JARVIS_ENV: "" }, ["connections_environment_missing"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "production" }, ["connections_environment_invalid"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "Prod" }, ["connections_environment_invalid"]]
  ])("%j -> %j", async (env, problems) => {
    expect(connectionsConfigProblems(env)).toEqual(problems);
    expect(() => assertConnectionsConfig(env)).toThrow(ConnectionsConfigError);
    await expect(startConnections({ pool: explode, processKind: "api", env })).rejects.toBeInstanceOf(ConnectionsConfigError);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const kind of ["api", "worker"] as const) await expect(connectionsOrExit(explode, kind, env)).rejects.toThrow("exit:1");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ msg: "mc_connections_config_invalid_refusing_to_start", problems });
      expect(line).not.toContain(hostile);
    }
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("en manglende migrasjon eller en databasefeil stopper oppstarten (kode 1) med REDIGERT tekst (aldri en tilkoblingsstreng), api og worker", async () => {
    // en tilkoblingsstreng bygges ved kjøring av deler (ingen fast streng i kilden som ligner en hemmelig verdi); `canary` er «passordet» som aldri skal ut
    const canary = ["pw", "0123456789", "abcdefghij"].join("-");
    const leaky = ["connect ECONNREFUSED postgres:/", "/svc_user:", canary, "@db.example.invalid:5432/app"].join("");
    const broken = { query: async () => { throw Object.assign(new Error(leaky), { code: "42P01" }); } } as never;
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const kind of ["api", "worker"] as const) await expect(connectionsOrExit(broken, kind, { [FLAG]: "enforce", JARVIS_ENV: "prod" })).rejects.toThrow("exit:1");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ msg: "mc_connections_startup_failed_refusing_to_start" });
      expect(line).not.toContain(canary);
      expect(line).toContain("175");
    }
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("hver av de fire tabellene sjekkes ved oppstart: mangler én, stopper oppstarten (aldri «alt i orden»)", async () => {
    for (const missing of ["service_connections", "service_connection_events", "provider_verifications", "provider_verification_events"]) {
      const pool = { query: async (sql: string) => { if (new RegExp(`FROM ${missing} LIMIT 0`).test(sql)) throw new Error(`relation "${missing}" does not exist`); return { rows: [] }; } } as never;
      await expect(startConnections({ pool, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: () => undefined }), missing).rejects.toThrow(missing);
    }
  });
});

describe("D: observe og enforce mot ekte Postgres", () => {
  it.each(VAULT_ENVIRONMENTS)("miljø %s: porten får prosessens miljø og modus; EV-17-kilden og cache-sinkene finnes; api og worker likt", async (environment) => {
    for (const mode of ["observe", "enforce"] as const) {
      for (const kind of ["api", "worker"] as const) {
        const lines: Array<Record<string, unknown>> = [];
        const rt = await startConnections({ pool: kit.db.app, processKind: kind, env: { [FLAG]: mode, JARVIS_ENV: environment }, log: (l) => lines.push(l) });
        rt.dispose();
        expect(rt).toMatchObject({ mode, enabled: true, environment });
        expect(rt.gateway.connections).toBeInstanceOf(ConnectionAccessGate);
        expect(rt.gateway.connections!.mode).toBe(mode);
        expect(JSON.parse(JSON.stringify(rt.gateway.connections))).toEqual({ name: "connection-access-gate", mode, environment });
        expect(rt.connectionStatus).toBeDefined();
        const enabled = lines.find((l) => l["msg"] === "mc_connections_enabled");
        expect(enabled).toMatchObject({ mode, environment, process: kind });
        expect(Number(enabled!["connectors"])).toBeGreaterThan(50);
      }
    }
  });

  it("cachene kobles til med lukkede sinknavn og logges; start/stopp er idempotente og gir ingen ubehandlet avvisning", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startConnections({ pool: kit.db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "dev" }, log: (l) => lines.push(l), pollIntervalMs: 20 });
    const names = rt.attachCaches(standardProcessCaches({ health: new Map(), github: { invalidate: () => undefined } }));
    expect(names).toEqual(["oauth_token_cache", "connector_health_cache", "github_token_cache"]);
    expect(lines.find((l) => l["msg"] === "mc_connections_caches_attached")).toEqual({ msg: "mc_connections_caches_attached", sinks: names });
    rt.start();
    rt.start();
    await new Promise((r) => setTimeout(r, 120));
    rt.dispose();
    rt.dispose();
    expect(() => rt.attachCaches(standardProcessCaches({ health: new Map() }))).toThrow("invalidation_sink_duplicate");
  });

  it("en rad som ikke lar seg tolke logges høyst én gang per rad og time (ikke per kall), kun med id, art og kolonnenavn", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const tenant = "tenant-wire-inv";
    await kit.addTenant(tenant);
    const row = await kit.active({ tenant_id: tenant });
    await kit.poison(row.connection_id, "created_at = 'infinity'");
    const rt = await startConnections({ pool: kit.db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: (l) => lines.push(l), catalog: testCatalog() });
    rt.dispose();
    const request = { tenant_id: tenant, person_id: "person-1", tool_id: "slack", action: "send", action_class: "B", credential_ref: "JARVIS_SLACK_BOT_TOKEN", correlation: {} };
    for (let i = 0; i < 3; i += 1) await rt.gateway.connections!.evaluate(request as never);
    const reported = lines.filter((l) => l["msg"] === "mc_connections_row_invalid" && l["connection_id"] === row.connection_id);
    expect(reported).toEqual([{ msg: "mc_connections_row_invalid", connection_id: row.connection_id, kind: "row_invalid", columns: [] }]);
  });

  it("standardloggeren (uten oppgitt log) skriver nøyaktig én strukturert linje uten miljøvariabler", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const probeName = "MC6A_WIRING_PROBE";
    const prior = process.env[probeName];
    process.env[probeName] = ["probe", "value", "4f3a9c"].join("-");
    try {
      const catalog = testCatalog();
      const rt = await startConnections({ pool: kit.db.app, processKind: "worker", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, catalog });
      rt.dispose();
      expect(spy).toHaveBeenCalledTimes(1);
      const text = String(spy.mock.calls[0]![0]);
      expect(JSON.parse(text)).toEqual({ msg: "mc_connections_enabled", mode: "observe", environment: "dev", process: "worker", connectors: catalog.entries.size });
      expect(text).not.toContain("probe-value");
    } finally {
      if (prior === undefined) delete process.env[probeName];
      else process.env[probeName] = prior;
    }
  });

  it("signalmottakeren logger kun faste koder og id-er (en strukturert linje per signal), og en feil i den endrer aldri noe", () => {
    const lines: Array<Record<string, unknown>> = [];
    const sink = loggingConnectionSignalSink((l) => lines.push(l));
    sink.emit({ kind: "denied", tenant_id: "t", at_ms: 5, code: "connection_revoked", connection_id: "conn_" + "a".repeat(26), environment: "prod" });
    expect(lines).toEqual([{ msg: "connection_signal", kind: "denied", tenant_id: "t", at_ms: 5, code: "connection_revoked", connection_id: "conn_" + "a".repeat(26), environment: "prod" }]);
  });
});

describe("E: ende til ende", () => {
  class Transport implements ToolTransport {
    calls = 0;
    async invoke(): Promise<{ data: JsonValue }> {
      this.calls += 1;
      return { data: { ok: true } };
    }
  }
  const identity = (tenant: string, person: string): IdentityContext => ({ person_id: person, tenant_id: tenant, memory_space_id: "business", session_id: "sess-wire", device_id: "dev-pc", channel: "api", auth_strength: "active" });
  const slackTool = (transport: ToolTransport): ToolDefinition => ({
    tool_id: "slack", action: "read", description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"], capability_class: "A", scopes: [], reversible: true,
    rollback_procedure: "manuell rutine", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "JARVIS_SLACK_BOT_TOKEN", output_trust: "internal", transport
  }) as ToolDefinition;

  it("enforce nekter en tilbakekalt tilkobling og invaliderer cachene via hendelseskøen; observe slipper kallet gjennom; en annen tenant er uberørt", async () => {
    const person = `person-wire-${Date.now().toString(36)}`;
    const t = `${T}-e2e`;
    await kit.addTenant(t);
    await kit.db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [person]);
    await kit.db.admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, t]);
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: person, owner_tenants: [t] } });
    const row = await kit.active({ tenant_id: t });
    const health = new Map<string, { state: string; at: string }>([["slack", { state: "healthy", at: "x" }], ["email", { state: "healthy", at: "x" }]]);
    let oauthDrops = 0;
    const lines: Array<Record<string, unknown>> = [];
    const build = async (mode: "observe" | "enforce") => {
      const rt = await startConnections({ pool: kit.db.app, processKind: "api", env: { [FLAG]: mode, JARVIS_ENV: "prod" }, log: (l) => lines.push(l) });
      const transport = new Transport();
      const gw = new ToolGateway(kit.db.app, policy, { name: "s", get: async () => "secret-value-for-test" }, undefined, undefined, { ...rt.gateway });
      gw.register(slackTool(transport));
      return { rt, gw, transport };
    };
    const enforce = await build("enforce");
    const observe = await build("observe");
    enforce.rt.attachCaches({ health, oauth: () => { oauthDrops += 1; } });
    const call = (gw: ToolGateway) => gw.execute({ identity: identity(t, person), tool_id: "slack", action: "read", parameters: {} });
    expect((await call(enforce.gw)).ok).toBe(true);
    await kit.registry.revoke(t, row.connection_id, "leak", ACTOR);
    expect(await call(enforce.gw)).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(enforce.transport.calls).toBe(1);
    expect((await call(observe.gw)).ok).toBe(true);
    // hendelseskøen: pollerne i prosessen invaliderer cachene (helse-oppføringen til verktøyet er borte; den andre er urørt)
    const round = await enforce.rt.pollOnce();
    expect(round).toMatchObject({ events_seen: 1, invalidated: 1, partial: 0, failed: false });
    expect([...health.keys()]).toEqual(["email"]);
    expect(oauthDrops).toBe(1);
    expect(await enforce.rt.pollOnce()).toMatchObject({ events_seen: 0 });
    expect(await kit.auditRows(t, "connection.invalidation_done")).toHaveLength(1);
    expect(lines.filter((l) => l["msg"] === "connection_signal" && l["kind"] === "denied")).toHaveLength(1);
    expect(lines.filter((l) => l["msg"] === "connection_signal" && l["kind"] === "would_deny")).toHaveLength(1);
    enforce.rt.dispose();
    observe.rt.dispose();
  });
});

// Etter E: hendelsene her ligger i vinduet til en poller som startes senere (E teller hendelser nøyaktig), så denne gruppen står sist.
describe("F: start() starter køen periodisk, og dispose() stopper den", () => {
  it("en tilbakekalling nås av cache-sinkene uten at noen kaller pollOnce, og etter dispose() nås ingenting mer", async () => {
    const calls: Array<[string, string | undefined]> = [];
    const tenant = `${T}-poll`;
    await kit.addTenant(tenant);
    const rt = await startConnections({ pool: kit.db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: () => undefined, pollIntervalMs: 20 });
    rt.attachCaches({ identity: { invalidateTenant: (id, environment) => { calls.push([id, environment]); return 0; } } });
    rt.start();
    try {
      const row = await kit.active({ tenant_id: tenant });
      await kit.registry.revoke(tenant, row.connection_id, "leak", ACTOR);
      // køen kan også ta hendelser fra andre tenanter i vinduet (E over) FØR denne tenantens: vent på NETT DENNE tenantens kall, ikke på det første kallet (ellers en kappløpsfeil under last)
      const deadline = Date.now() + 8_000;
      while (!calls.some(([id, environment]) => id === tenant && environment === "prod") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(calls).toContainEqual([tenant, "prod"]);
    } finally {
      rt.dispose();
    }
    const seen = calls.length;
    const later = await kit.active({ tenant_id: tenant });
    await kit.registry.revoke(tenant, later.connection_id, "leak", ACTOR);
    await new Promise((r) => setTimeout(r, 200));
    expect(calls.length).toBe(seen);
  });
});
