import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createClassCWiring } from "../src/class-c-wiring.ts";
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
  const INVALID = ["True", "TRUE", "ON", "On", "1", "yes", " ", " on", "true ", "enabled"];

  it("medlemskap v2: en ugyldig verdi avviser (ingen databasebruk); gyldige er uendret", async () => {
    for (const raw of [...INVALID, "on"]) {
      await expect(startMcMembershipV2({ pool: noTouchPool(), ownerTenants: [], env: { JARVIS_MC_MEMBERSHIP_V2: raw } }), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_MC_MEMBERSHIP_V2/);
    }
    for (const env of [{}, { JARVIS_MC_MEMBERSHIP_V2: "" }, { JARVIS_MC_MEMBERSHIP_V2: "false" }]) {
      expect((await startMcMembershipV2({ pool: noTouchPool(), ownerTenants: [], env })).enabled, JSON.stringify(env)).toBe(false);
    }
  });

  it("org-sesjoner: en ugyldig verdi avviser (ingen databasebruk)", async () => {
    for (const raw of [...INVALID, "on"]) {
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

  it("api (helse-modus): gyldige stavemåter for alle bryterne stopper ingenting (lytter)", async () => {
    const run = await runEntry("main.ts", {
      JARVIS_API_PORT: await freePort(), JARVIS_MC_MEMBERSHIP_V2: "false", JARVIS_MC_ORG_SESSIONS: "false", JARVIS_PLATFORM_VAULT: "off",
      JARVIS_LOCAL_MODEL_URL_GUARD: "on", JARVIS_RESTRICTED_CONTEXT_GUARD: "on", JARVIS_MEMORY_AUTO_APPROVE: "false"
    });
    expect(run.code, run.log).toBeNull();
    expect(run.log).toContain("jarvis-api listening");
  }, 150_000);

  it("worker: ugyldig JARVIS_MEMORY_AUTO_APPROVE stopper før noe annet (kode 1)", async () => {
    const run = await runEntry("worker-main.ts", { JARVIS_MEMORY_AUTO_APPROVE: "False" });
    expect(run.code, run.log).toBe(1);
    expect(run.log).toContain("guard_switch_invalid");
    expect(run.log).toContain("JARVIS_MEMORY_AUTO_APPROVE");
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
