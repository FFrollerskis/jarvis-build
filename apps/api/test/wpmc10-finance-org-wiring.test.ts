import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FinanceOrgSignal } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { FINANCE_ORG_OFF, FinanceOrgConfigError, LoggingFinanceOrgSignalSink, assertFinanceOrgConfig, financeOrgOrExit, startFinanceOrg } from "../src/finance-org-wiring.ts";
import { effectiveGuardModes } from "../src/guard-modes.ts";
import { assertNoInvalidGuardModes } from "../src/guard-switches.ts";

/**
 * WP-MC10 del a: koblingen av org-budsjettet i api og worker.
 *  A. kildevakter: ÉN oppstart i hver prosess, `serviceOptions` inn i DEN ENE `FinanceService`, flagget leses kun i wiring-filen. B. AV: ingen databaselesing, frosne tomme objekter. C. ukjent verdi: kun koden, aldri verdien; aldri en stille AV.
 *  D. observe/enforce mot EKTE Postgres: porten med revisjons- og signalmottaker; manglende migrasjon eller leserettighet nekter. E. compose/miljø. F. signalmottakeren har en lukket feltliste.
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const read = (path: string): string => readFileSync(resolve(REPO, path), "utf8");
const MAIN = codeOf(read("apps/api/src/main.ts"));
const WORKER = codeOf(read("apps/api/src/worker-main.ts"));
const FLAG = "JARVIS_MC_FINANCE_ORG";
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const throwingPool = (): pg.Pool => ({ query: () => { throw new Error("pool_used"); }, connect: () => { throw new Error("pool_used"); } }) as unknown as pg.Pool;

describe("A: kildevakter", () => {
  it("main.ts og worker-main.ts: én oppstart hver, og serviceOptions går inn i den ene FinanceService-konstruksjonen", () => {
    expect(count(MAIN, /const financeOrg = await financeOrgOrExit\(pool, process\.env\);/g)).toBe(1);
    expect(count(WORKER, /const financeOrg = await financeOrgOrExit\(pool, process\.env, "worker"\);/g)).toBe(1);
    for (const source of [MAIN, WORKER]) {
      expect(count(source, /new FinanceService\(/g)).toBe(1);
      const start = source.indexOf("new FinanceService(");
      const call = source.slice(start, source.indexOf(");", start));
      expect(call).toContain("financeOrg.serviceOptions");
      // 15. argument (indeks 14) i konstruktøren: en flyttet parameter ville gjort porten til en annen leverandør
      expect(call.slice(call.indexOf("(") + 1).split(",").map((part) => part.trim()).indexOf("financeOrg.serviceOptions")).toBe(14);
      expect(source.indexOf("financeOrgOrExit(pool")).toBeLessThan(start);
      expect(source).not.toContain(FLAG);
    }
  });

  it("flagget leses kun via kontraktens hjelpere i wiring-filen; ingen annen kildefil i apps/api/src leser det rått", () => {
    const wiring = codeOf(read("apps/api/src/finance-org-wiring.ts"));
    expect(wiring).toContain("financeOrgMode(env)");
    expect(wiring).toContain("financeOrgConfigProblems(env)");
    const offenders = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => new RegExp(`env\\[["']${FLAG}["']\\]|env\\.${FLAG}`).test(codeOf(read(`apps/api/src/${f}`))));
    expect(offenders).toEqual([]);
    const constructions = readdirSync(resolve(REPO, "apps/api/src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && codeOf(read(`apps/api/src/${f}`)).includes("new FinanceService("))
      .sort();
    expect(constructions).toEqual(["main.ts", "worker-main.ts"]);
  });
});

describe("B: AV = main", () => {
  it("usatt, tom og `off`: ingen databaselesing (en pool som kaster beviser det), frosne tomme objekter", async () => {
    for (const value of [undefined, "", "off"]) {
      const env = value === undefined ? {} : { [FLAG]: value };
      const runtime = await startFinanceOrg({ pool: throwingPool(), env, log: () => { throw new Error("logged"); } });
      expect(runtime).toBe(FINANCE_ORG_OFF);
      expect(Object.isFrozen(runtime)).toBe(true);
      expect(Object.isFrozen(runtime.serviceOptions)).toBe(true);
      expect(runtime.serviceOptions).toEqual({});
      expect(runtime.enabled).toBe(false);
    }
  });
});

const BAD = ["Enforce", "ON", "true", "1", " observe", "observe ", "enforce\n", "yes", "off "];

describe("C: ukjent verdi", () => {
  it("nekter med kun koden (aldri verdien), også i startFinanceOrg og uten å røre databasen", async () => {
    for (const bad of BAD) {
      let thrown: unknown;
      try {
        assertFinanceOrgConfig({ [FLAG]: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, bad).toBeInstanceOf(FinanceOrgConfigError);
      expect((thrown as FinanceOrgConfigError).problems).toEqual(["finance_org_mode_invalid"]);
      expect((thrown as Error).message).toBe("finance_org_config_invalid: finance_org_mode_invalid");
      await expect(startFinanceOrg({ pool: throwingPool(), env: { [FLAG]: bad } })).rejects.toBeInstanceOf(FinanceOrgConfigError);
    }
  });

  it("vernebryter-oversikten viser `invalid` (aldri et falskt `off`) for api og worker, og stopper oppstarten", () => {
    for (const role of ["api", "worker"] as const) {
      expect(effectiveGuardModes({}, role)[FLAG]).toBe("off");
      expect(effectiveGuardModes({ [FLAG]: "" }, role)[FLAG]).toBe("off");
      expect(effectiveGuardModes({ [FLAG]: "observe" }, role)[FLAG]).toBe("observe");
      expect(effectiveGuardModes({ [FLAG]: "enforce" }, role)[FLAG]).toBe("enforce");
      for (const bad of BAD) expect(effectiveGuardModes({ [FLAG]: bad }, role)[FLAG], bad).toBe("invalid");
    }
    expect(() => assertNoInvalidGuardModes(effectiveGuardModes({ [FLAG]: "Enforce" }, "api"))).toThrow(FLAG);
  });

  it("prosess-inngangen avslutter med kode 1 og skriver kun koden", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const lines: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    try {
      await expect(financeOrgOrExit(throwingPool(), { [FLAG]: "Hemmelig-verdi-123" }, "worker")).rejects.toThrow("exit:1");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({ msg: "mc_finance_org_config_invalid_refusing_to_start", problems: ["finance_org_mode_invalid"] });
      expect(lines[0]).not.toContain("Hemmelig-verdi-123");
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let noRead: pg.Pool;
let bare: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc10-st-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc10_st LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc10_st");
  await admin.query("CREATE ROLE jarvis_mc10_noread LOGIN PASSWORD 'pw3' NOSUPERUSER NOBYPASSRLS");
  app = createPool({ ...base, user: "jarvis_mc10_st", password: "pw2" });
  noRead = createPool({ ...base, user: "jarvis_mc10_noread", password: "pw3" });
  // en database UTEN migrasjonene (skjemaet mangler: nektes)
  await leased.postgres.createDatabase("jarvis_empty");
  bare = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_empty", user: "postgres", password: "pw" });
  bare.on("error", () => undefined);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await noRead?.end();
  await bare?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("D: PÅ mot ekte Postgres", () => {
  it.each(["observe", "enforce"] as const)("%s: porten har modus, revisjons- og signalmottaker, og logger kun modus og rolle", async (mode) => {
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await startFinanceOrg({ pool: app, env: { [FLAG]: mode }, role: "worker", log: (line) => void lines.push(line) });
    expect(runtime.enabled).toBe(true);
    expect(runtime.mode).toBe(mode);
    const port = runtime.serviceOptions.orgFinance!;
    expect(port.mode).toBe(mode);
    expect(typeof port.audit.record).toBe("function");
    expect(port.signals).toBeInstanceOf(LoggingFinanceOrgSignalSink);
    expect(lines).toEqual([{ msg: "mc_finance_org_enabled", mode, role: "worker" }]);
  });

  it("uten migrasjon 178 eller uten leserettighet nekter oppstarten (kun PÅ)", async () => {
    await expect(startFinanceOrg({ pool: bare, env: { [FLAG]: "enforce" } })).rejects.toThrow(/finance_budgets/);
    await expect(startFinanceOrg({ pool: noRead, env: { [FLAG]: "observe" } })).rejects.toThrow(/permission denied/);
    expect(await startFinanceOrg({ pool: bare, env: {} })).toBe(FINANCE_ORG_OFF);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const lines: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    try {
      await expect(financeOrgOrExit(bare, { [FLAG]: "enforce" })).rejects.toThrow("exit:1");
      expect(JSON.parse(lines[0] as string)).toEqual({ msg: "mc_finance_org_startup_failed_refusing_to_start", code: "42P01", hint: expect.stringContaining("178") });
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });
});

describe("E: compose og miljø", () => {
  const services = (name: string): string => {
    const compose = read("infra/local/docker-compose.yml");
    const start = compose.indexOf(`\n  ${name}:\n`);
    const rest = compose.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  it("flagget når kun api og worker (ikke migrate, der CLI-en kjører), og .env.example har en utkommentert linje", () => {
    expect(services("api")).toContain(`${FLAG}: "\${${FLAG}:-}"`);
    expect(services("worker")).toContain(`${FLAG}: "\${${FLAG}:-}"`);
    expect(services("migrate")).not.toContain(FLAG);
    expect(count(read("infra/local/docker-compose.yml"), new RegExp(`${FLAG}: "`, "g"))).toBe(2);
    expect(read(".env.example")).toContain(`# ${FLAG}=observe`);
    expect(read(".env.example")).not.toMatch(new RegExp(`^${FLAG}=`, "m"));
  });
});

describe("F: signalmottakeren", () => {
  it("skriver kun de faste feltene, uansett hva objektet bærer", () => {
    const lines: Array<Record<string, unknown>> = [];
    const sink = new LoggingFinanceOrgSignalSink((line) => void lines.push(line));
    const signal = { type: "budget_denied", stage: "reservation", mode: "enforce", tenant_id: "t", payment_intent_id: "fin-pi-1", code: "budget_exceeded", budget_id: "drift", at_ms: 1, amount_ore: 5, vendor_name: "x", provider_ref: "y" };
    sink.emit(signal as unknown as FinanceOrgSignal);
    expect(lines).toEqual([{ msg: "mc_finance_org_signal", type: "budget_denied", stage: "reservation", mode: "enforce", tenant_id: "t", payment_intent_id: "fin-pi-1", code: "budget_exceeded", at_ms: 1, budget_id: "drift" }]);
  });
});
