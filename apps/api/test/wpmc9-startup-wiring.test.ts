import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { SWEEP_REGISTRY, currentOrgRuntime, inOrgRuntime, sweepTargets } from "@jarvis/core";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import {
  ORG_RUNTIME_OFF, OrgRuntimeStartupError, ROTATION_TARGET_LIMIT, orgRuntimeConfig, orgRuntimeOrExit, startOrgRuntime, sweepRotationTargets, type OrgRuntimeRuntime, type OrgRuntimeStartupArgs
} from "../src/org-runtime-wiring.ts";

/**
 * WP-MC9 del b: oppstarten av org-runtimen i api og worker.
 *  A. kildevakter: ÉN oppstart i api og worker (etter tilkoblingene, FØR `new ToolGateway(`), ÉN spredning inn i ToolGateway, rotasjonssveipet går over `rotationTargets`; flagget leses ALDRI rått utenfor wiring-filen og kontrakten.
 *  B. den ENE konfigurasjonskontrollen (`orgRuntimeConfig`): modus eller lukkede koder, aldri begge.
 *  C. flagg AV: ingen databaselesing (en pool som kaster ved bruk), ingenting installert, tomt gateway-objekt, `rotationTargets` = [fallback].
 *  D. ugyldig konfigurasjon og manglende forutsetning stopper api OG worker (kun koden og et antall; aldri verdier).
 *  E. PÅ mot ekte Postgres: installert runtime sveipene faktisk ser, ÉN installasjon, `stop` frigjør; alarmene (fakta, revisjon, porten) og signalene; rotasjonsmålene.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAG = "JARVIS_MC_PER_ORG_FANOUT";
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;

const PERSON = "person-mc9w";
const P = "t-mc9w-personal";
const B1 = "t-mc9w-b1";
const B2 = "t-mc9w-b2";
const EXT = "t-mc9w-e";
const NOPROFILE = "t-mc9w-n";
const OWNER = { owner_person_id: PERSON, tenant_id: P };

let db: Mc3Db;
const started: OrgRuntimeRuntime[] = [];

beforeAll(async () => {
  db = await startMc3Db("mc9wire");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person'), ($2, $2, 'business'), ($3, $3, 'business'), ($4, $4, 'business'), ($5, $5, 'business')", [P, B1, B2, EXT, NOPROFILE]);
  await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-b1', $1, 'b1', 'owner_controlled'), ('o-b2', $2, 'b2', 'owner_controlled'), ('o-e', $3, 'e', 'external')", [B1, B2, EXT]);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

afterEach(() => {
  for (const runtime of started.splice(0)) runtime.stop();
  vi.restoreAllMocks();
});

const args = (over: Partial<OrgRuntimeStartupArgs> = {}): OrgRuntimeStartupArgs => ({
  pool: db.app, processKind: "api", owner: OWNER, tenants: [P], connections: { mode: "off" }, membershipEnabled: true, env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: () => undefined, alarm: () => undefined, ...over
});
const start = async (over: Partial<OrgRuntimeStartupArgs> = {}): Promise<OrgRuntimeRuntime> => {
  const runtime = await startOrgRuntime(args(over));
  started.push(runtime);
  return runtime;
};

/** En pool som feiler (eller henger) for SQL/parametre predikatet velger, også inne i en transaksjon: resten går til den ekte poolen. */
function faultPool(fault: (sql: string, params: unknown) => "fail" | "hang" | undefined): pg.Pool {
  const act = (sql: unknown, params: unknown): Promise<never> | undefined => {
    const verdict = fault(typeof sql === "string" ? sql : String((sql as { text?: string }).text), params);
    if (verdict === "fail") return Promise.reject(new Error("injisert databasefeil"));
    if (verdict === "hang") return new Promise<never>(() => undefined);
    return undefined;
  };
  return new Proxy(db.app, {
    get(target, prop) {
      if (prop === "query") return (sql: unknown, params?: unknown) => act(sql, params) ?? (target.query as (a: unknown, b?: unknown) => Promise<unknown>).call(target, sql, params);
      if (prop === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(inner, key) {
            if (key === "query") return (sql: unknown, params?: unknown) => act(sql, params) ?? (inner.query as (a: unknown, b?: unknown) => Promise<unknown>).call(inner, sql, params);
            const value = Reflect.get(inner, key) as unknown;
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(inner) : value;
          }
        });
      };
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as pg.Pool;
}

const identity = (tenantId: string): IdentityContext => ({ person_id: PERSON, tenant_id: tenantId, memory_space_id: "business", session_id: "s-mc9w", device_id: "dev-mc9w", channel: "api", auth_strength: "active" });

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart (api) etter tilkoblingene og FØR ToolGateway; ÉN spredning etter `...connections.gateway` og før `...classCWiring.options`; rotasjonssveipet går over rotationTargets; flagget leses aldri rått", () => {
    const call = 'const orgRuntime = await orgRuntimeOrExit(pool, "api", process.env, { owner, tenants: ownerTenants, connections, membershipEnabled: mcMembership.enabled });';
    expect(MAIN.split(call).length - 1).toBe(1);
    expect(count(MAIN, /import \{ orgRuntimeOrExit, sweepRotationTargets \} from "\.\/org-runtime-wiring\.ts";/g)).toBe(1);
    expect(count(MAIN, /orgRuntimeOrExit\(/g)).toBe(1);
    expect(MAIN.indexOf("const connections = await connectionsOrExit(")).toBeLessThan(MAIN.indexOf(call));
    expect(MAIN.indexOf(call)).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /\.\.\.orgRuntime\.gateway,/g)).toBe(1);
    expect(MAIN.indexOf("...connections.gateway,")).toBeLessThan(MAIN.indexOf("...orgRuntime.gateway,"));
    expect(MAIN.indexOf("...orgRuntime.gateway,")).toBeLessThan(MAIN.indexOf("...classCWiring.options"));
    expect(count(MAIN, /await sweepRotationTargets\(orgRuntime, \(tenantId\) => vaultV2\.rotationSweep\(tenantId\), owner\.tenant_id\);/g)).toBe(1);
    expect(count(MAIN, /vaultV2\.rotationSweep\(/g)).toBe(1);
    expect(count(MAIN, /orgRuntime\./g)).toBe(1);
    expect(MAIN).not.toContain(FLAG);
  });

  it("worker-main.ts: SAMME oppstart (worker), etter tilkoblingene, ÉN spredning og ingen annen bruk (ingen ny jobb)", () => {
    const call = 'const orgRuntime = await orgRuntimeOrExit(pool, "worker", process.env, { owner, tenants: ownerTenants, connections, membershipEnabled: mcMembership.enabled });';
    expect(WORKER.split(call).length - 1).toBe(1);
    expect(count(WORKER, /orgRuntimeOrExit\(/g)).toBe(1);
    expect(WORKER.indexOf("const connections = await connectionsOrExit(")).toBeLessThan(WORKER.indexOf(call));
    expect(WORKER.indexOf(call)).toBeLessThan(WORKER.indexOf("new ToolGateway("));
    expect(count(WORKER, /\.\.\.orgRuntime\.gateway,/g)).toBe(1);
    expect(WORKER.indexOf("...connections.gateway,")).toBeLessThan(WORKER.indexOf("...orgRuntime.gateway,"));
    expect(WORKER.indexOf("...orgRuntime.gateway,")).toBeLessThan(WORKER.indexOf("...classCWiring.options"));
    expect(count(WORKER, /orgRuntime\./g)).toBe(1);
    expect(WORKER).not.toContain(FLAG);
  });

  it("flagget leses aldri rått: kun kontrakten (konstanten) og wiring-filen (feilteksten) nevner navnet i kode, og wiring-filen slår aldri opp env-nøkkelen selv", () => {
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
    expect(hits.sort()).toEqual(["apps/api/src/org-runtime-wiring.ts", "packages/contracts/src/org-runtime.ts"]);
    expect(readFileSync(resolve(REPO, "apps/api/src/org-runtime-wiring.ts"), "utf8")).not.toMatch(/env\[\s*["']JARVIS_MC_PER_ORG_FANOUT["']\s*\]|process\.env\.JARVIS_MC_PER_ORG_FANOUT/);
  });
});

describe("B: den ENE konfigurasjonskontrollen", () => {
  const input = (env: Record<string, string | undefined>, over: Record<string, unknown> = {}) => orgRuntimeConfig({ env, ownerTenantId: P, tenants: [P], membershipEnabled: true, signalSinkConnected: true, ...over });

  it("usatt, tom og off: AV, uten andre krav (også med et meningsløst JARVIS_ENV og tom tenantliste)", () => {
    for (const raw of [undefined, "", "off"]) {
      expect(input({ ...(raw === undefined ? {} : { [FLAG]: raw }), JARVIS_ENV: "banana" }, { tenants: [], membershipEnabled: false, signalSinkConnected: false })).toEqual({ ok: true, mode: "off" });
    }
  });

  it("observe og enforce med gyldig miljø: modusen og miljøet; observe krever verken medlemskap v2 eller signalmottaker", () => {
    expect(input({ [FLAG]: "observe", JARVIS_ENV: "staging" }, { membershipEnabled: false, signalSinkConnected: false })).toEqual({ ok: true, mode: "observe", environment: "staging" });
    expect(input({ [FLAG]: "enforce", JARVIS_ENV: "recovery" })).toEqual({ ok: true, mode: "enforce", environment: "recovery" });
  });

  it("problemene er lukkede koder og samles (alle på én gang)", () => {
    expect(input({ [FLAG]: "Enforce", JARVIS_ENV: "prod" })).toEqual({ ok: false, problems: ["per_org_fanout_mode_invalid"] });
    expect(input({ [FLAG]: "observe" })).toEqual({ ok: false, problems: ["per_org_fanout_environment_missing"] });
    expect(input({ [FLAG]: "enforce", JARVIS_ENV: "production" })).toEqual({ ok: false, problems: ["per_org_fanout_environment_invalid"] });
    expect(input({ [FLAG]: "enforce", JARVIS_ENV: "prod" }, { membershipEnabled: false })).toEqual({ ok: false, problems: ["per_org_fanout_membership_v2_required"] });
    expect(input({ [FLAG]: "enforce", JARVIS_ENV: "prod" }, { signalSinkConnected: false })).toEqual({ ok: false, problems: ["per_org_fanout_signal_sink_missing"] });
    expect(input({ [FLAG]: "enforce" }, { membershipEnabled: false, signalSinkConnected: false, tenants: [] })).toEqual({
      ok: false, problems: ["per_org_fanout_environment_missing", "per_org_fanout_owner_tenants_invalid", "per_org_fanout_membership_v2_required", "per_org_fanout_signal_sink_missing"]
    });
  });

  it.each([
    ["tom liste", []], ["uten primærtenanten", [B1]], ["ugyldig tenant-id", [P, "x".repeat(400)]], ["tom streng", [P, ""]]
  ])("owner_tenants: %s nektes i observe og enforce (ellers ville A6 vært stille slått av)", (_label, tenants) => {
    for (const mode of ["observe", "enforce"]) {
      expect(input({ [FLAG]: mode, JARVIS_ENV: "dev" }, { tenants })).toEqual({ ok: false, problems: ["per_org_fanout_owner_tenants_invalid"] });
    }
    expect(input({}, { tenants })).toEqual({ ok: true, mode: "off" });
  });
});

describe("C: flagg AV", () => {
  it("usatt, tom og off: ingen databaselesing, ingenting installert, frosne tomme objekter og rotationTargets = [fallback]", async () => {
    for (const raw of [undefined, "", "off"]) {
      const logs: unknown[] = [];
      const runtime = await startOrgRuntime({ ...args({ env: raw === undefined ? { JARVIS_ENV: "ukjent" } : { [FLAG]: raw } }), pool: explode, log: (l) => logs.push(l) });
      expect(runtime).toBe(ORG_RUNTIME_OFF);
      expect(runtime).toMatchObject({ enabled: false, mode: "off", environment: undefined });
      expect(runtime.gateway).toEqual({});
      expect(Object.keys(runtime.gateway)).toEqual([]);
      expect(Object.isFrozen(runtime)).toBe(true);
      expect(Object.isFrozen(runtime.gateway)).toBe(true);
      expect(await runtime.rotationTargets("t-x")).toEqual(["t-x"]);
      runtime.stop();
      expect(logs).toEqual([]);
    }
    // Ingen runtime er installert: krokene er rene gjennomganger.
    expect(await sweepTargets("memory-retention-sweep", async () => ["t-x"])).toEqual(["t-x"]);
    expect(await inOrgRuntime("memory-profile-sweep", "t-x", async () => currentOrgRuntime())).toEqual({ ran: true, value: undefined });
  });
});

describe("D: ugyldig konfigurasjon og manglende forutsetning stopper prosessen (kun koden)", () => {
  const hostile = "Enforce-pw-0123456789abcdef";

  it.each([
    [{ [FLAG]: hostile, JARVIS_ENV: "prod" }, ["per_org_fanout_mode_invalid"]],
    [{ [FLAG]: "observe" }, ["per_org_fanout_environment_missing"]],
    [{ [FLAG]: "observe", JARVIS_ENV: hostile }, ["per_org_fanout_environment_invalid"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "prod" }, ["per_org_fanout_membership_v2_required"]]
  ])("%j -> %j: api og worker avslutter (kode 1) uten å lese databasen", async (env, problems) => {
    const wiring = { owner: OWNER, tenants: [P], connections: { mode: "off" as const }, membershipEnabled: false };
    await expect(startOrgRuntime({ pool: explode, processKind: "api", env, ...wiring })).rejects.toBeInstanceOf(OrgRuntimeStartupError);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const kind of ["api", "worker"] as const) await expect(orgRuntimeOrExit(explode, kind, env, wiring)).rejects.toThrow("exit:1");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ msg: "mc_org_runtime_config_invalid_refusing_to_start", problems });
      expect(line).not.toContain(hostile);
    }
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("en manglende tabell/rettighet (migrasjon 160/175) stopper med redigert tekst: ingen tilkoblingsstreng i loggen", async () => {
    const secret = ["pw", "0123456789", "abcdef"].join("-");
    const dsn = `postgres://jarvis:${secret}@db.intern:5432/jarvis`;
    const broken = faultPool((sql) => (sql.includes("FROM service_connections LIMIT 0") ? "fail" : undefined));
    const boom = { query: async () => { throw new Error(`connect failed ${dsn}`); } } as unknown as pg.Pool;
    await expect(startOrgRuntime(args({ pool: broken }))).rejects.toThrow("injisert databasefeil");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(orgRuntimeOrExit(boom, "worker", { [FLAG]: "observe", JARVIS_ENV: "dev" }, { owner: OWNER, tenants: [P], connections: { mode: "off" }, membershipEnabled: false })).rejects.toThrow("exit:1");
    const line = String(log.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toMatchObject({ msg: "mc_org_runtime_startup_failed_refusing_to_start" });
    expect(line).not.toContain(secret);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("enforce nekter med org_profile_missing og antallet, og starter når profilen finnes; observe starter uansett", async () => {
    const enforce = { [FLAG]: "enforce", JARVIS_ENV: "dev" };
    await expect(start({ env: enforce })).rejects.toMatchObject({ problems: ["per_org_fanout_org_profile_missing"], count: 1 });
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(orgRuntimeOrExit(db.app, "api", enforce, { owner: OWNER, tenants: [P], connections: { mode: "off" }, membershipEnabled: true })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "mc_org_runtime_config_invalid_refusing_to_start", problems: ["per_org_fanout_org_profile_missing"], count: 1 });
    expect(exit).toHaveBeenCalledWith(1);
    expect((await start()).mode).toBe("observe");
    started.pop()?.stop();
    await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-n', $1, 'n', 'owner_controlled')", [NOPROFILE]);
    try {
      expect((await start({ env: enforce })).mode).toBe("enforce");
    } finally {
      await db.admin.query("DELETE FROM organizations WHERE org_id = 'o-n'");
    }
  });
});

describe("E: PÅ", () => {
  it("observe installerer en runtime sveipene faktisk ser (kontekst med prosessens miljø), logger én linje, nekter en ANDRE installasjon og frigjøres av stop", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await start({ env: { [FLAG]: "observe", JARVIS_ENV: "staging" }, log: (l) => lines.push(l), tenants: [P, B1], processKind: "worker" });
    expect(runtime).toMatchObject({ enabled: true, mode: "observe", environment: "staging" });
    expect(Object.keys(runtime.gateway)).toEqual(["orgRuntime"]);
    expect(runtime.gateway.orgRuntime?.mode).toBe("observe");
    expect(Object.isFrozen(runtime.gateway)).toBe(true);
    expect(lines.filter((l) => l["msg"] === "mc_org_runtime_enabled")).toEqual([{ msg: "mc_org_runtime_enabled", mode: "observe", environment: "staging", process: "worker", sweeps: SWEEP_REGISTRY.size, owner_tenants: 2 }]);
    const out = await inOrgRuntime("memory-profile-sweep", B1, async () => currentOrgRuntime());
    expect(out).toMatchObject({ ran: true, value: { tenant_id: B1, environment: "staging" } });
    await expect(startOrgRuntime(args())).rejects.toThrow("org_runtime_install_conflict");
    runtime.stop();
    expect(await inOrgRuntime("memory-profile-sweep", B1, async () => currentOrgRuntime())).toEqual({ ran: true, value: undefined });
  });

  it("enforce: et sveip hoppes over for en ekstern org gjennom den installerte runtimen", async () => {
    await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-n', $1, 'n', 'owner_controlled')", [NOPROFILE]);
    try {
      await start({ env: { [FLAG]: "enforce", JARVIS_ENV: "dev" } });
      expect(await sweepTargets("business-weekly-brief", async () => [B1, EXT])).toEqual([B1]);
    } finally {
      await db.admin.query("DELETE FROM organizations WHERE org_id = 'o-n'");
    }
  });

  it("alarm (kun kode, sveip og antall) når fakta er utilgjengelige, både i plan og admit; porten melder org_runtime_unavailable", async () => {
    await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-n', $1, 'n', 'owner_controlled')", [NOPROFILE]);
    try {
      let broken = false;
      const alarms: Array<Record<string, unknown>> = [];
      const runtime = await start({ pool: faultPool(() => (broken ? "fail" : undefined)), alarm: (l) => alarms.push(l), env: { [FLAG]: "enforce", JARVIS_ENV: "dev" }, tenants: [P, B1] });
      broken = true;
      // Ingenting er bufret ennå, så hver avgjørelse må lese fakta (og får feilen). `unavailable` blir i listen (planleggeren): kroppen stoppes i `inOrgRuntime`, og sveipet bokfører feilen.
      expect(await sweepTargets("business-weekly-brief", async () => [B1, B2])).toEqual([B1, B2]);
      await expect(inOrgRuntime("memory-profile-sweep", B2, async () => "kjørt")).rejects.toThrow("org_facts_unavailable");
      expect(await runtime.gateway.orgRuntime?.check({ identity: identity(P), tool_id: "slack", action: "get_bot_info", capability_class: "A" })).toEqual({ kind: "deny", code: "org_runtime_unavailable" });
      expect(alarms).toEqual(expect.arrayContaining([
        { msg: "mc_org_runtime_alarm", code: "org_facts_unavailable", sweep: "business-weekly-brief", count: 2 },
        { msg: "mc_org_runtime_alarm", code: "org_facts_unavailable", sweep: "memory-profile-sweep", count: 1 },
        { msg: "mc_org_runtime_alarm", code: "org_runtime_unavailable", count: 1 }
      ]));
      expect(JSON.stringify(alarms)).not.toContain("injisert");
    } finally {
      await db.admin.query("DELETE FROM organizations WHERE org_id = 'o-n'");
    }
  });

  it("alarm org_runtime_audit_failed når en ekskluderingsrad ikke kan skrives; en alarm som kaster endrer ingenting (også i enforce, der en kastet plan ville veltet sveipet)", async () => {
    await db.admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ('o-n', $1, 'n', 'owner_controlled')", [NOPROFILE]);
    await db.admin.query("REVOKE INSERT ON audit_events FROM jarvis_app");
    try {
      for (const mode of ["observe", "enforce"]) {
        const alarms: Array<Record<string, unknown>> = [];
        const runtime = await start({ env: { [FLAG]: mode, JARVIS_ENV: "dev" }, alarm: (l) => { alarms.push(l); throw new Error("alarm nede"); } });
        expect(await sweepTargets("business-weekly-brief", async () => [B1, EXT])).toEqual(mode === "enforce" ? [B1] : [B1, EXT]);
        expect(alarms).toContainEqual({ msg: "mc_org_runtime_alarm", code: "org_runtime_audit_failed", sweep: "business-weekly-brief", count: 1 });
        runtime.stop();
        started.splice(started.indexOf(runtime), 1);
      }
    } finally {
      await db.admin.query("GRANT INSERT ON audit_events TO jarvis_app");
      await db.admin.query("DELETE FROM organizations WHERE org_id = 'o-n'");
    }
  });

  it("signalet (ekstern tenant i owner_tenants) går til loggmottakeren; en egen mottaker brukes når den gis", async () => {
    const lines: Array<Record<string, unknown>> = [];
    await start({ log: (l) => lines.push(l), tenants: [P, EXT] });
    // eierskapet i owner_tenants leses (A6) først når en tenant I LISTEN vurderes
    await sweepTargets("memory-retention-sweep", async () => [P]);
    expect(lines).toContainEqual({ msg: "mc_org_runtime_signal", kind: "external_tenant_in_owner_tenants", count: 1 });
    started.splice(0).forEach((r) => r.stop());
    const seen: unknown[] = [];
    await start({ signals: { emit: (s) => seen.push(s) }, tenants: [P, EXT] });
    await sweepTargets("memory-retention-sweep", async () => [P]);
    expect(seen).toEqual([expect.objectContaining({ kind: "external_tenant_in_owner_tenants", count: 1 })]);
  });
});

describe("E3: installasjonen bekreftes", () => {
  it("ser sveipkroken ikke runtimen (installasjonen falt bort), nekter oppstarten og ingenting står igjen installert", async () => {
    vi.resetModules();
    vi.doMock("@jarvis/core", async (original) => ({ ...(await original<typeof import("@jarvis/core")>()), installOrgRuntime: () => () => undefined }));
    try {
      const fresh = await import("../src/org-runtime-wiring.ts");
      await expect(fresh.startOrgRuntime(args())).rejects.toMatchObject({ problems: ["per_org_fanout_install_unverified"] });
    } finally {
      vi.doUnmock("@jarvis/core");
      vi.resetModules();
    }
    expect(await inOrgRuntime("memory-profile-sweep", B1, async () => currentOrgRuntime())).toEqual({ ran: true, value: undefined });
  });
});

describe("E2: rotasjonsmålene", () => {
  it("observe: fallback først, deretter eierkontrollerte business-org-er i katalogrekkefølge; ekstern er DEFERRED og ukjent eierskap utelates (begge talt)", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await start({ log: (l) => lines.push(l) });
    expect(await runtime.rotationTargets(P)).toEqual([P, B1, B2]);
    expect(lines.filter((l) => l["msg"] === "mc_org_runtime_rotation_targets")).toEqual([{ msg: "mc_org_runtime_rotation_targets", targets: 3, external_deferred: 1, unknown_ownership: 1, unreadable: 0, over_limit: 0 }]);
    // en fallback som selv er en business-tenant tas med én gang
    expect(await runtime.rotationTargets(B2)).toEqual([B2, B1]);
    expect(ROTATION_TARGET_LIMIT).toBe(25);
  });

  it("sveipet (main.ts) måler HVERT mål i rekkefølge, ikke bare eierens tenant; uten runtime (AV) kun eierens", async () => {
    const swept: string[] = [];
    const record = async (tenantId: string): Promise<void> => { swept.push(tenantId); };
    await sweepRotationTargets(await start(), record, P);
    expect(swept).toEqual([P, B1, B2]);
    swept.length = 0;
    await sweepRotationTargets(ORG_RUNTIME_OFF, record, P);
    expect(swept).toEqual([P]);
  });

  it("taket teller med fallback; en uleselig tenant utelates og telles", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const capped = await start({ rotationTargetLimit: 2, log: (l) => lines.push(l) });
    expect(await capped.rotationTargets(P)).toEqual([P, B1]);
    expect(lines.at(-1)).toMatchObject({ targets: 2, over_limit: 1 });
    started.splice(0).forEach((r) => r.stop());
    const flaky = await start({ pool: faultPool((_sql, params) => (Array.isArray(params) && params.includes(B1) ? "fail" : undefined)), log: (l) => lines.push(l) });
    expect(await flaky.rotationTargets(P)).toEqual([P, B2]);
    expect(lines.at(-1)).toMatchObject({ msg: "mc_org_runtime_rotation_targets", targets: 2, unreadable: 1 });
  });

  it("kaster aldri og henger aldri: katalogfeil eller en hengende lesing gir [fallback] og en feillinje", async () => {
    const lines: Array<Record<string, unknown>> = [];
    let mode: "fail" | "hang" | undefined;
    const runtime = await start({ pool: faultPool((sql) => (sql.includes("jarvis_list_business_tenant_ids") ? mode : undefined)), rotationTargetsTimeoutMs: 100, log: (l) => lines.push(l) });
    for (const kind of ["fail", "hang"] as const) {
      mode = kind;
      expect(await runtime.rotationTargets(P)).toEqual([P]);
      expect(lines.at(-1)).toMatchObject({ msg: "mc_org_runtime_rotation_targets_failed" });
    }
    mode = undefined;
    expect(await runtime.rotationTargets(P)).toEqual([P, B1, B2]);
  });
});
