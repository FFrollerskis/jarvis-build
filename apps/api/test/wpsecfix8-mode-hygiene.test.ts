import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { parseCommsConfig } from "@jarvis/comms";
import { applyStepUpBindingGate } from "@jarvis/contracts";
import { budgetConfigFromEnv } from "@jarvis/model-gateway";
import { createClassCWiring } from "../src/class-c-wiring.ts";
import { GUARD_MODE_ROWS, assertRuntimeGuardSwitches, effectiveGuardModes } from "../src/guard-modes.ts";
import { assertNoInvalidGuardModes, migrateGuardModes } from "../src/guard-switches.ts";
import { securityEventsGuardMode } from "../src/mc-security-events.ts";
import { parseLocalModelEndpointGuard } from "../src/local-model-endpoints.ts";
import { startMcMembershipV2 } from "../src/mc-membership.ts";
import { startOrgSessions } from "../src/org-sessions-wiring.ts";
import { bootstrapPlatformRole, guardTenantRuntimeFromPlatform } from "../src/platform-vault-wiring.ts";
import { parseRestrictedContextGuard } from "../src/restricted-context-guard.ts";

/**
 * WP-SECFIX8 (H1 + H2): en skrivefeil i en vernebryter stopper oppstarten - den slår aldri kontrollen stille av.
 *  A  H1 (LOW-1 / F5 L-1): en ukjent JARVIS_CLASS_C_PIPELINE kaster i koblingen (api og worker bruker den samme).
 *  B  H2 (LOW-2): oppstartsfunksjonen til hver boolske vernebryter kaster ved en verdi utenfor de gyldige stavemåtene (uten å røre databasen).
 *  C  ekte prosesser (main, worker-main, migrate-main og eier-CLI-ene) stopper på ugyldig verdi FØR noen database, med en melding uten verdien; gyldige verdier stopper ingenting.
 *  D  H3: hver prosess skriver ÉN oppstartslinje med navn og effektiv modus (aldri verdier), og radene følger tjenestemanifestet. (`/infra/status` bevises i `wpsecfix8-flow.test.ts`.)
 * Ingen database, ingen nettverk ut over en loopback-port; alle verdier er syntetiske.
 */
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** En pool som kaster ved all tilgang: en bryter med ugyldig verdi skal aldri rekke databasen. */
const noTouchPool = (): pg.Pool => new Proxy({}, { get() { throw new Error("databasen skal ikke røres"); } }) as unknown as pg.Pool;

describe("A: H1 klasse C-modusen", () => {
  it("en ukjent verdi kaster med en kode og de gyldige verdiene - aldri en stille off", () => {
    for (const raw of ["enforced", "on", "true", "1", "observer", "enforce,observe"]) {
      expect(() => createClassCWiring({ JARVIS_CLASS_C_PIPELINE: raw }), raw).toThrow(/jarvis_class_c_pipeline_invalid:.*off, observe eller enforce/);
    }
  });

  it("gyldige verdier er uendret (tom/usatt = off; store/små bokstaver og omsluttende blanke er tillatt)", () => {
    for (const raw of [undefined, "", "   ", "off", " OFF "]) expect(createClassCWiring(raw === undefined ? {} : { JARVIS_CLASS_C_PIPELINE: raw }).options, JSON.stringify(raw)).toEqual({});
    for (const raw of ["observe", "enforce", " Enforce "]) expect(createClassCWiring({ JARVIS_CLASS_C_PIPELINE: raw }).options.classCPipeline, raw).toBeDefined();
  });
});

describe("B: H2 oppstartsfunksjonene til de boolske vernebryterne", () => {
  // Nesten-treff på begge sider (også på AV-verdiene): ingen av dem er gyldige stavemåter for noen bryter.
  const INVALID = ["True", "TRUE", "ON", "On", "1", "yes", " ", " on", "true ", "enabled", "False", "FALSE", "Off", "OFF", " off", "off ", "false ", "0", "no", "disabled"];

  it("medlemskap v2: en ugyldig verdi avviser (ingen databasebruk); gyldige er uendret", async () => {
    for (const raw of [...INVALID, "on", "off"]) {
      await expect(startMcMembershipV2({ pool: noTouchPool(), ownerTenants: [], env: { JARVIS_MC_MEMBERSHIP_V2: raw } }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_MC_MEMBERSHIP_V2/);
    }
    for (const env of [{}, { JARVIS_MC_MEMBERSHIP_V2: "" }, { JARVIS_MC_MEMBERSHIP_V2: "false" }]) {
      expect((await startMcMembershipV2({ pool: noTouchPool(), ownerTenants: [], env })).enabled, JSON.stringify(env)).toBe(false);
    }
  });

  it("org-sesjoner: en ugyldig verdi avviser (ingen databasebruk)", async () => {
    for (const raw of [...INVALID, "on", "off"]) {
      await expect(startOrgSessions({ pool: noTouchPool(), env: { JARVIS_MC_ORG_SESSIONS: raw } }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_MC_ORG_SESSIONS/);
    }
    expect((await startOrgSessions({ pool: noTouchPool(), env: { JARVIS_MC_ORG_SESSIONS: "false" } })).enabled).toBe(false);
  });

  it("begrenset kontekst: en ugyldig verdi kaster; on/off/tom er uendret", () => {
    for (const raw of [...INVALID, "true", "false"]) expect(() => parseRestrictedContextGuard({ JARVIS_RESTRICTED_CONTEXT_GUARD: raw }), raw).toThrow(/guard_switch_invalid.*JARVIS_RESTRICTED_CONTEXT_GUARD/);
    expect(parseRestrictedContextGuard({ JARVIS_RESTRICTED_CONTEXT_GUARD: "on" })).toEqual({ enabled: true });
    for (const env of [{}, { JARVIS_RESTRICTED_CONTEXT_GUARD: "" }, { JARVIS_RESTRICTED_CONTEXT_GUARD: "off" }]) expect(parseRestrictedContextGuard(env)).toEqual({ enabled: false });
  });

  it("URL-vakt for lokale modeller: en ugyldig verdi kaster; on/off/tom er uendret", () => {
    for (const raw of [...INVALID, "true", "false"]) expect(() => parseLocalModelEndpointGuard({ JARVIS_LOCAL_MODEL_URL_GUARD: raw }), raw).toThrow(/guard_switch_invalid.*JARVIS_LOCAL_MODEL_URL_GUARD/);
    expect(parseLocalModelEndpointGuard({ JARVIS_LOCAL_MODEL_URL_GUARD: "on" }).enabled).toBe(true);
    for (const env of [{}, { JARVIS_LOCAL_MODEL_URL_GUARD: "" }, { JARVIS_LOCAL_MODEL_URL_GUARD: "off" }]) expect(parseLocalModelEndpointGuard(env).enabled).toBe(false);
  });

  it("personlig hjemme-herding: en ugyldig verdi kaster (aldri en stille av); on/off/tom godtas", () => {
    for (const raw of [...INVALID, "true", "false"]) expect(() => assertRuntimeGuardSwitches({ JARVIS_PERSONAL_HOME_CRITICAL: raw }), raw).toThrow(/guard_switch_invalid.*JARVIS_PERSONAL_HOME_CRITICAL/);
    for (const env of [{}, { JARVIS_PERSONAL_HOME_CRITICAL: "" }, { JARVIS_PERSONAL_HOME_CRITICAL: "on" }, { JARVIS_PERSONAL_HOME_CRITICAL: "off" }]) expect(() => assertRuntimeGuardSwitches(env), JSON.stringify(env)).not.toThrow();
  });

  it("plattformvakten: en ugyldig verdi avviser før databasen (api/worker-vakten og migrate-rollen)", async () => {
    for (const raw of [...INVALID, "true", "false"]) {
      await expect(guardTenantRuntimeFromPlatform(noTouchPool(), { JARVIS_PLATFORM_VAULT: raw }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_PLATFORM_VAULT/);
      await expect(bootstrapPlatformRole(noTouchPool(), { JARVIS_PLATFORM_VAULT: raw }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_PLATFORM_VAULT/);
    }
    for (const env of [{}, { JARVIS_PLATFORM_VAULT: "" }, { JARVIS_PLATFORM_VAULT: "off" }]) {
      expect(await guardTenantRuntimeFromPlatform(noTouchPool(), env)).toBeNull();
      expect(await bootstrapPlatformRole(noTouchPool(), env)).toBeNull();
    }
  });
});

describe("D: H3 effektive moduser", () => {
  it("radene følger manifestet: en rad finnes for en prosess NØYAKTIG når prosessen får variabelen (api/worker)", () => {
    for (const row of GUARD_MODE_ROWS) {
      const services = (["api", "worker"] as const).filter((service) => (SERVICE_ENV[service] as string[]).includes(row.name));
      expect([...row.processes].sort(), row.name).toEqual(services);
    }
    expect((SERVICE_ENV.api as string[]).includes(securityEventsGuardMode({}).name)).toBe(true);
    expect((SERVICE_ENV.worker as string[]).includes(securityEventsGuardMode({}).name)).toBe(false);
    expect(new Set(GUARD_MODE_ROWS.map((row) => row.name)).size).toBe(GUARD_MODE_ROWS.length);
  });

  it("standard: av der det er av, på der det er på (bryteren vises, ikke verdien)", () => {
    const modes = effectiveGuardModes({}, "api", [securityEventsGuardMode({})]);
    expect(modes).toMatchObject({
      JARVIS_CLASS_C_PIPELINE: "off", JARVIS_TOOL_REQUEST_DIGEST: "off", JARVIS_TOOL_LEDGER_RECONCILE: "off", JARVIS_TOOL_CALL_ABORT: "on", JARVIS_MC_MEMBERSHIP_V2: "off", JARVIS_MC_ORG_SESSIONS: "off",
      JARVIS_MC_COMPANY_LOCK: "off", JARVIS_MC_DEVICE_TRUST: "off", JARVIS_MC_AUTHORITY_V2: "off", JARVIS_MC_VAULT_V2: "off", JARVIS_MC_CONNECTIONS: "off", JARVIS_MC_RECOVERY: "off", JARVIS_MC_FINANCE_ORG: "off", JARVIS_MC_PER_ORG_FANOUT: "off", JARVIS_MC_SECEVENTS: "off",
      JARVIS_PLATFORM_VAULT: "off", JARVIS_LOCAL_MODEL_URL_GUARD: "off", JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE: "off", JARVIS_RESTRICTED_CONTEXT_GUARD: "off", JARVIS_MEMORY_AUTO_APPROVE: "on",
      JARVIS_GITHUB_ALLOW_OTHER_REPOS: "off", JARVIS_GITHUB_APP_ALLOW_PAT_FALLBACK: "off", JARVIS_POLICY_AUDIT_SINK: "off", JARVIS_CLAUDE_BUDGET_HARD_STOP: "inactive", JARVIS_ENV: "not_production",
      JARVIS_STEPUP_CHANNEL_BINDING: "observe", JARVIS_VISION_ALLOW_TAILSCALE: "off", JARVIS_COMMS_QUIET_HOURS: "on", JARVIS_PERSONAL_HOME_CRITICAL: "off", JARVIS_BUDGET_APPROVED: "off",
      JARVIS_EV_PREAPPROVED_FAILOVER: "off"
    });
  });

  it("hjemme-herdingen vises slik step-up-porten faktisk slipper den: `on` uten bindingen på enforce vises `off`", () => {
    for (const binding of [undefined, "", "observe", "enforce", "Enforce", "nei"]) {
      for (const value of [undefined, "", "off", "on"]) {
        const env = { ...(binding === undefined ? {} : { JARVIS_STEPUP_CHANNEL_BINDING: binding }), ...(value === undefined ? {} : { JARVIS_PERSONAL_HOME_CRITICAL: value }) };
        const passed = applyStepUpBindingGate(env).env["JARVIS_PERSONAL_HOME_CRITICAL"] === "on";
        expect(effectiveGuardModes(env, "api")["JARVIS_PERSONAL_HOME_CRITICAL"], JSON.stringify(env)).toBe(passed ? "on" : "off");
      }
    }
    expect(effectiveGuardModes({ JARVIS_PERSONAL_HOME_CRITICAL: "on" }, "api")["JARVIS_PERSONAL_HOME_CRITICAL"]).toBe("off");
    expect(effectiveGuardModes({ JARVIS_PERSONAL_HOME_CRITICAL: "on", JARVIS_STEPUP_CHANNEL_BINDING: "enforce" }, "api")["JARVIS_PERSONAL_HOME_CRITICAL"]).toBe("on");
  });

  // Samme regel for begge (kun `true`, store/små og blanke tillatt); at failover-raden leses som rapporten gjør, bevises i `evolution-source.test.ts`.
  it("budsjett-godkjenningen og failover-forhåndsgodkjenningen vises slik leserne tolker dem (lempelser, aldri `invalid`)", () => {
    for (const value of [undefined, "", "true", " TRUE ", "True", "false", "1", "yes", "on"]) {
      const env = value === undefined ? {} : { JARVIS_BUDGET_APPROVED: value, JARVIS_EV_PREAPPROVED_FAILOVER: value };
      const approved = budgetConfigFromEnv(env).spend_approved ? "on" : "off";
      expect(effectiveGuardModes(env, "api")["JARVIS_BUDGET_APPROVED"], String(value)).toBe(approved);
      expect(effectiveGuardModes(env, "api")["JARVIS_EV_PREAPPROVED_FAILOVER"], String(value)).toBe(approved);
    }
    // Ugyldige kostnadsgrenser er ikke godkjenningens feil: raden viser fortsatt godkjenningen (grensene stopper oppstarten i sin egen leser).
    expect(effectiveGuardModes({ JARVIS_BUDGET_APPROVED: "true", JARVIS_COST_WARN_ORE: "ikke-et-tall" }, "api")["JARVIS_BUDGET_APPROVED"]).toBe("on");
    expect(effectiveGuardModes({ JARVIS_BUDGET_APPROVED: "true" }, "worker")["JARVIS_BUDGET_APPROVED"]).toBe("on");
    expect(effectiveGuardModes({}, "worker")).not.toHaveProperty("JARVIS_EV_PREAPPROVED_FAILOVER");
  });

  it("en `invalid` rad stopper (kun navnene i meldingen); uten `invalid` skjer ingenting", () => {
    expect(() => assertNoInvalidGuardModes({ A: "off", B: "invalid", C: "on", D: "invalid" })).toThrow(/^guard_mode_invalid: B, D /);
    expect(() => assertNoInvalidGuardModes(effectiveGuardModes({}, "api", [securityEventsGuardMode({})]))).not.toThrow();
    expect(() => assertNoInvalidGuardModes(effectiveGuardModes({}, "worker"))).not.toThrow();
  });

  it("en bryter som er satt av, vises av; en som er satt på, vises på", () => {
    const off = effectiveGuardModes({ JARVIS_TOOL_CALL_ABORT: "off", JARVIS_MEMORY_AUTO_APPROVE: "false", JARVIS_COMMS_QUIET_HOURS: "off", JARVIS_RESTRICTED_CONTEXT_GUARD: "off" }, "api");
    expect(off).toMatchObject({ JARVIS_TOOL_CALL_ABORT: "off", JARVIS_MEMORY_AUTO_APPROVE: "off", JARVIS_COMMS_QUIET_HOURS: "off", JARVIS_RESTRICTED_CONTEXT_GUARD: "off" });
    const on = effectiveGuardModes({
      JARVIS_CLASS_C_PIPELINE: " Enforce ", JARVIS_TOOL_REQUEST_DIGEST: "observe", JARVIS_TOOL_LEDGER_RECONCILE: "On", JARVIS_MC_DEVICE_TRUST: "enforce", JARVIS_MC_RECOVERY: "on", JARVIS_MC_FINANCE_ORG: "observe", JARVIS_ENV: "production",
      JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_CLAUDE_BUDGET_USD: "100", JARVIS_POLICY_AUDIT_SINK: "db", JARVIS_PLATFORM_VAULT: "on", JARVIS_LOCAL_MODEL_URL_GUARD: "on", JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE: "on",
      JARVIS_PERSONAL_HOME_CRITICAL: "on", JARVIS_BUDGET_APPROVED: "TRUE", JARVIS_EV_PREAPPROVED_FAILOVER: " true "
    }, "api", [securityEventsGuardMode({ JARVIS_MC_SECEVENTS: "true" })]);
    expect(on).toMatchObject({
      JARVIS_CLASS_C_PIPELINE: "enforce", JARVIS_TOOL_REQUEST_DIGEST: "observe", JARVIS_TOOL_LEDGER_RECONCILE: "on", JARVIS_MC_DEVICE_TRUST: "enforce", JARVIS_MC_RECOVERY: "on", JARVIS_MC_FINANCE_ORG: "observe", JARVIS_ENV: "production",
      JARVIS_STEPUP_CHANNEL_BINDING: "enforce", JARVIS_CLAUDE_BUDGET_HARD_STOP: "on", JARVIS_POLICY_AUDIT_SINK: "db", JARVIS_PLATFORM_VAULT: "on", JARVIS_LOCAL_MODEL_URL_GUARD: "on",
      JARVIS_LOCAL_MODEL_ALLOW_TAILSCALE: "on", JARVIS_MC_SECEVENTS: "on", JARVIS_PERSONAL_HOME_CRITICAL: "on", JARVIS_BUDGET_APPROVED: "on", JARVIS_EV_PREAPPROVED_FAILOVER: "on"
    });
  });

  it("en ugyldig verdi vises `invalid` (aldri et falskt `off`), og verdien finnes ikke i oversikten", () => {
    const leak = ["sf8", "hemmelig", "verdi"].join("-");
    const bad = effectiveGuardModes({
      JARVIS_CLASS_C_PIPELINE: leak, JARVIS_TOOL_REQUEST_DIGEST: leak, JARVIS_TOOL_LEDGER_RECONCILE: leak, JARVIS_MC_COMPANY_LOCK: leak, JARVIS_MC_DEVICE_TRUST: "Enforce", JARVIS_MC_RECOVERY: "On", JARVIS_MC_FINANCE_ORG: "Enforce",
      JARVIS_PLATFORM_VAULT: leak, JARVIS_CLAUDE_BUDGET_USD: "100", JARVIS_CLAUDE_BUDGET_HARD_STOP: leak, JARVIS_PERSONAL_HOME_CRITICAL: leak
    }, "api");
    for (const name of ["JARVIS_CLASS_C_PIPELINE", "JARVIS_TOOL_REQUEST_DIGEST", "JARVIS_TOOL_LEDGER_RECONCILE", "JARVIS_MC_COMPANY_LOCK", "JARVIS_MC_DEVICE_TRUST", "JARVIS_MC_RECOVERY", "JARVIS_MC_FINANCE_ORG", "JARVIS_PLATFORM_VAULT", "JARVIS_CLAUDE_BUDGET_HARD_STOP", "JARVIS_PERSONAL_HOME_CRITICAL"]) {
      expect(bad[name], name).toBe("invalid");
    }
    expect(JSON.stringify(bad)).not.toContain(leak);
  });

  it("stille-timene vises som parseren tolker dem", () => {
    for (const value of [undefined, "", "off", " off ", "OFF", "on", "false", "0", "av"]) {
      const env = value === undefined ? {} : { JARVIS_COMMS_QUIET_HOURS: value };
      expect(effectiveGuardModes(env, "api")["JARVIS_COMMS_QUIET_HOURS"], String(value)).toBe(parseCommsConfig(env).quiet_hours_enabled ? "on" : "off");
    }
  });

  it("worker får sitt eget utvalg (ingen api-only rader), og migrate sine", () => {
    const worker = effectiveGuardModes({}, "worker");
    for (const name of ["JARVIS_STEPUP_CHANNEL_BINDING", "JARVIS_VISION_ALLOW_TAILSCALE", "JARVIS_COMMS_QUIET_HOURS", "JARVIS_MC_SECEVENTS"]) expect(worker, name).not.toHaveProperty(name);
    expect(worker).toHaveProperty("JARVIS_MC_MEMBERSHIP_V2", "off");
    expect(migrateGuardModes({ JARVIS_PLATFORM_VAULT: "on", JARVIS_MC_VAULT_V2: "Observe", JARVIS_MIGRATE_PLAN_ONLY: "true" })).toEqual({
      JARVIS_PLATFORM_VAULT: "on", JARVIS_MC_MEMBERSHIP_V2: "off", JARVIS_MC_VAULT_V2: "invalid", JARVIS_MC_CONNECTIONS: "off", JARVIS_ENV: "not_production", JARVIS_MIGRATE_PLAN_ONLY: "on"
    });
  });
});

const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

async function freePort(): Promise<string> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const chosen = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(String(chosen)));
    });
  });
}

interface Run {
  /** `null` = prosessen lyttet fortsatt (vi stoppet den selv). */
  code: number | null;
  log: string;
}

/** Kjører en inngang som en ekte prosess til den avslutter eller (api) lytter; en levende prosess drepes. */
async function runEntry(entry: string, env: Record<string, string>, args: readonly string[] = []): Promise<Run> {
  const cwd = await mkdtemp(join(tmpdir(), "jarvis-sf8-"));
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(API_DIR, "src", entry), ...args], {
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? tmpdir(), ...env }, cwd, stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let log = "";
  const onData = (buf: Buffer): void => {
    log += buf.toString();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const listening = new Promise<null>((done) => {
    const timer = setInterval(() => {
      if (log.includes("jarvis-api listening")) {
        clearInterval(timer);
        done(null);
      }
    }, 100);
    void exit.then(() => clearInterval(timer));
  });
  const code = await Promise.race([exit, listening]);
  if (code === null && child.exitCode === null) {
    child.kill("SIGKILL");
    await exit;
  }
  await rm(cwd, { recursive: true, force: true });
  return { code, log };
}

/** Oppstartslinjen for én prosess, som objekt (eller undefined). */
function modeLine(log: string, role: string): Record<string, string> | undefined {
  for (const line of log.split("\n")) {
    if (!line.includes('"guard_switch_modes"')) continue;
    const parsed = JSON.parse(line) as { msg: string; process: string; modes: Record<string, string> };
    if (parsed.process === role) return parsed.modes;
  }
  return undefined;
}

/** Eier-konfig og en lukket databaseport (ingen ekte database nås): kun de prosessene som leser den først trenger det. */
const OWNER_AND_DEAD_DB = {
  JARVIS_TENANT_ID: "tenant-sf8", JARVIS_OWNER_PERSON_ID: "person-sf8", JARVIS_OWNER_NAME: "Sf8",
  JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: "1", JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: ["ikke", "i", "bruk"].join("-")
};

describe("C: ekte prosesser stopper på ugyldig verdi", () => {
  it("api (helse-modus): ugyldig JARVIS_PLATFORM_VAULT avslutter med kode 1 før serveren lytter, uten verdien i loggen", async () => {
    const run = await runEntry("main.ts", { JARVIS_PLATFORM_VAULT: "Sf8-Verdi-Ugyldig", JARVIS_API_PORT: await freePort() });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_PLATFORM_VAULT");
    expect(run.log).not.toContain("Sf8-Verdi-Ugyldig");
    expect(run.log).not.toContain("jarvis-api listening");
  }, 150_000);

  it("api (helse-modus): en skrivefeil i JARVIS_PERSONAL_HOME_CRITICAL stopper (herdingen slås aldri stille av)", async () => {
    const run = await runEntry("main.ts", { JARVIS_PERSONAL_HOME_CRITICAL: "On", JARVIS_API_PORT: await freePort() });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_PERSONAL_HOME_CRITICAL");
    expect(run.log).not.toContain("jarvis-api listening");
  }, 150_000);

  it("worker: samme skrivefeil stopper før noe annet (kode 1)", async () => {
    const run = await runEntry("worker-main.ts", { JARVIS_PERSONAL_HOME_CRITICAL: "true" });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_PERSONAL_HOME_CRITICAL");
  }, 150_000);

  it("api (helse-modus): en ukjent flerverdig modus stopper (ingen egen leser kjører uten database); kun navnene i meldingen", async () => {
    const run = await runEntry("main.ts", { JARVIS_CLASS_C_PIPELINE: "Sf8-Modus-Ugyldig", JARVIS_MC_VAULT_V2: "Observe", JARVIS_API_PORT: await freePort() });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_mode_invalid: JARVIS_CLASS_C_PIPELINE, JARVIS_MC_VAULT_V2");
    expect(run.log).not.toContain("Sf8-Modus-Ugyldig");
    expect(run.log).not.toContain("jarvis-api listening");
  }, 150_000);

  it("api (helse-modus): gyldige stavemåter for alle bryterne stopper ingenting (lytter)", async () => {
    const run = await runEntry("main.ts", {
      JARVIS_API_PORT: await freePort(), JARVIS_MC_MEMBERSHIP_V2: "false", JARVIS_MC_ORG_SESSIONS: "false", JARVIS_PLATFORM_VAULT: "off",
      JARVIS_LOCAL_MODEL_URL_GUARD: "on", JARVIS_RESTRICTED_CONTEXT_GUARD: "on", JARVIS_MEMORY_AUTO_APPROVE: "false", JARVIS_PERSONAL_HOME_CRITICAL: "off",
      JARVIS_CLASS_C_PIPELINE: " Observe ", JARVIS_MC_VAULT_V2: "off"
    });
    expect(run.code, run.log).toBeNull();
    expect(run.log).toContain("jarvis-api listening");
    expect(modeLine(run.log, "api"), run.log).toMatchObject({ JARVIS_MEMORY_AUTO_APPROVE: "off", JARVIS_PLATFORM_VAULT: "off", JARVIS_LOCAL_MODEL_URL_GUARD: "on", JARVIS_RESTRICTED_CONTEXT_GUARD: "on", JARVIS_MC_SECEVENTS: "off" });
    expect(run.log.split("\n").filter((l) => l.includes('"guard_switch_modes"'))).toHaveLength(1);
  }, 150_000);

  it("worker skriver sin oppstartslinje før credential-sjekken (ingen database)", async () => {
    const run = await runEntry("worker-main.ts", { JARVIS_MEMORY_AUTO_APPROVE: "false" });
    expect(run.code, run.log).toBe(1);
    expect(modeLine(run.log, "worker"), run.log).toMatchObject({ JARVIS_MEMORY_AUTO_APPROVE: "off" });
  }, 150_000);

  it("migrate skriver sin oppstartslinje (gyldige verdier), før den når databasen", async () => {
    const run = await runEntry("migrate-main.ts", { ...OWNER_AND_DEAD_DB, JARVIS_MIGRATE_PLAN_ONLY: "true" });
    expect(run.code, run.log).toBe(1); // databasen på port 1 finnes ikke
    expect(modeLine(run.log, "migrate"), run.log).toMatchObject({ JARVIS_MIGRATE_PLAN_ONLY: "on", JARVIS_PLATFORM_VAULT: "off" });
  }, 150_000);

  it("worker: ugyldig JARVIS_MEMORY_AUTO_APPROVE stopper før noe annet (kode 1)", async () => {
    const run = await runEntry("worker-main.ts", { JARVIS_MEMORY_AUTO_APPROVE: "False" });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_MEMORY_AUTO_APPROVE");
  }, 150_000);

  it("migrate: en `invalid` rad stopper FØR database og migreringer (api og worker nekter den samme verdien)", async () => {
    const run = await runEntry("migrate-main.ts", { ...OWNER_AND_DEAD_DB, JARVIS_MC_VAULT_V2: "Observe" });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_mode_invalid_refusing_to_start");
    expect(run.log).toContain("guard_mode_invalid: JARVIS_MC_VAULT_V2");
    expect(run.log).not.toContain("ECONNREFUSED");
  }, 150_000);

  it("migrate: ugyldig JARVIS_MIGRATE_PLAN_ONLY kjører ALDRI migrasjonene (stopper før databasen)", async () => {
    const run = await runEntry("migrate-main.ts", { ...OWNER_AND_DEAD_DB, JARVIS_MIGRATE_PLAN_ONLY: "True" });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_MIGRATE_PLAN_ONLY");
    expect(run.log).not.toContain("ECONNREFUSED");
  }, 150_000);

  it("eier-CLI-ene (org-admin, provisjonering) avslutter med kode 2 på ugyldig medlemskapsflagg, før databasen", async () => {
    for (const [entry, args] of [["org-admin-main.ts", ["status", "--tenant", "tenant-sf8"]], ["provision-business-tenant-main.ts", ["--name", "Sf8 AS"]]] as const) {
      const run = await runEntry(entry, { ...OWNER_AND_DEAD_DB, JARVIS_MC_MEMBERSHIP_V2: "True" }, args);
      expect(run.code, `${entry}\n${run.log}`).toBe(2);
      expect(run.log, entry).toContain("guard_switch_invalid");
      expect(run.log, entry).not.toContain("ECONNREFUSED");
    }
  }, 200_000);
});
