import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VAULT_ENVIRONMENTS, vaultV2ConfigProblems } from "@jarvis/contracts";
import { SecretRefRegistry } from "@jarvis/core";
import { FakeOrgVaultReader, InMemoryMachineIdentityProvider } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import { InfisicalOrgVaultReader, InfisicalSecretProvider } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { VAULT_V2_OFF, VaultV2ConfigError, assertVaultV2Config, loggingVaultSignalSink, startVaultV2, vaultV2OrExit } from "../src/vault-v2-wiring.ts";

/**
 * WP-MC5b K4/K9: oppstarten av vault v2 i api og worker.
 *  A. kildevakter: ÉN oppstart i api og worker (etter authority v2, FØR `new ToolGateway(`), delene spres inn, flagget leses ALDRI rått utenfor wiring-filen (og kontrakten), og `InfisicalSecretProvider`-linjen er uendret (eldre vakter pinner den).
 *  B. flagg AV: ingenting leses (en pool som kaster ved bruk beviser det), frosne tomme objekter, `bindLegacyProvider` er en no-op.
 *  C. ukjent modus, manglende/ukjent miljo og (enforce) avvikende INFISICAL_ENV: api OG worker nekter a starte, kun koden i meldingen (aldri verdien).
 *  D. observe/enforce: resolveren i riktig modus og miljo; enforce binder den eldre leseren til det validerte miljoet (AV/observe: uendret); manglende migrasjon nekter.
 *  E. compose/miljo: flagget nar kun api, worker og migrate (aldri voice/browser).
 */
const REPO = resolve(import.meta.dirname, "../../..");
const codeOf = (source: string): string => source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*") && !line.trim().startsWith("/**")).join("\n");
const MAIN = codeOf(readFileSync(resolve(REPO, "apps/api/src/main.ts"), "utf8"));
const WORKER = codeOf(readFileSync(resolve(REPO, "apps/api/src/worker-main.ts"), "utf8"));
const count = (source: string, re: RegExp): number => (source.match(re) ?? []).length;
const FLAG = "JARVIS_MC_VAULT_V2";
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;

let db: Mc3Db;

beforeAll(async () => {
  db = await startMc3Db("mc5b-wiring");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("A: kildevakter", () => {
  it("main.ts: ÉN oppstart (api), etter authority v2 og FØR ToolGateway; valget spres inn; leseren bindes rett etter konstruksjonen; INFISICAL-linjen er uendret", () => {
    expect(count(MAIN, /const vaultV2 = await vaultV2OrExit\(pool, "api", process\.env\);/g)).toBe(1);
    expect(MAIN.indexOf("const authorityV2 = await authorityV2ForProcess(")).toBeLessThan(MAIN.indexOf("const vaultV2 = await vaultV2OrExit("));
    expect(MAIN.indexOf("const vaultV2 = await vaultV2OrExit(")).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /\.\.\.vaultV2\.gateway,/g)).toBe(1);
    expect(count(MAIN, /const infisicalSecretProvider = new InfisicalSecretProvider\(\);\s*vaultV2\.bindLegacyProvider\(infisicalSecretProvider\);/g)).toBe(1);
    expect(MAIN.indexOf("vaultV2.bindLegacyProvider(infisicalSecretProvider);")).toBeLessThan(MAIN.indexOf("new ToolGateway("));
    expect(count(MAIN, /JARVIS_MC_VAULT_V2/g)).toBe(0);
  });

  it("worker-main.ts: samme oppstart (API/worker-parity), jobbklasse worker, etter authority v2 og FØR ToolGateway", () => {
    expect(count(WORKER, /const vaultV2 = await vaultV2OrExit\(pool, "worker", process\.env\);/g)).toBe(1);
    expect(WORKER.indexOf("const authorityV2 = await authorityV2ForProcess(")).toBeLessThan(WORKER.indexOf("const vaultV2 = await vaultV2OrExit("));
    expect(WORKER.indexOf("const vaultV2 = await vaultV2OrExit(")).toBeLessThan(WORKER.indexOf("new ToolGateway("));
    expect(count(WORKER, /\.\.\.vaultV2\.gateway,/g)).toBe(1);
    // i workeren pinner en eldre kildevakt (ua3-business-events-host-run-wiring) at leseren og fallback-kjeden star ETTER HVERANDRE, så bindingen står rett etter ToolGateway og FØR første oppslag (Google-klienten, Drive-sjekken, sveipene)
    expect(count(WORKER, /vaultV2\.bindLegacyProvider\(infisicalSecretProvider\);/g)).toBe(1);
    expect(WORKER.indexOf("vaultV2.bindLegacyProvider(infisicalSecretProvider);")).toBeGreaterThan(WORKER.indexOf("new ToolGateway("));
    expect(WORKER.indexOf("vaultV2.bindLegacyProvider(infisicalSecretProvider);")).toBeLessThan(WORKER.indexOf("configureGoogleOAuthClientSource("));
    expect(WORKER.indexOf("vaultV2.bindLegacyProvider(infisicalSecretProvider);")).toBeLessThan(WORKER.indexOf("primeGoogleDriveCredentialCheck("));
    expect(WORKER.indexOf("vaultV2.bindLegacyProvider(infisicalSecretProvider);")).toBeLessThan(WORKER.indexOf("toolSecretProvider.get("));
    expect(count(WORKER, /JARVIS_MC_VAULT_V2/g)).toBe(0);
  });

  it("flagget JARVIS_MC_VAULT_V2 leses aldri rått utenfor wiring-filen, kontrakten, compose/miljo-kilden og CLI-en (ingen modul gjor sitt eget oppslag)", () => {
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
    // kun kontrakten (konstanten), wiring-filen (navnet står i en FEILMELDING; selve lesingen går via kontraktens funksjoner) og register-CLI-en (viser modusen i `status`) nevner navnet i KODE
    const allowed = ["apps/api/src/vault-refs-cli.ts", "apps/api/src/vault-v2-wiring.ts", "packages/contracts/src/vault-v2.ts"];
    expect(hits.filter((h) => !allowed.includes(h))).toEqual([]);
    expect(hits).toContain("packages/contracts/src/vault-v2.ts");
    const wiring = readFileSync(resolve(REPO, "apps/api/src/vault-v2-wiring.ts"), "utf8");
    expect(wiring).not.toMatch(/env\[\s*["']JARVIS_MC_VAULT_V2["']\s*\]|process\.env\.JARVIS_MC_VAULT_V2/);
  });
});

describe("B: flagg AV", () => {
  it("usatt, tom og off: ingenting leses (poolen er en bombe), tomme frosne objekter, ingen miljosjekk", async () => {
    for (const raw of [undefined, "", "off"]) {
      const env = raw === undefined ? { JARVIS_ENV: "ukjent", INFISICAL_ENV: "x" } : { [FLAG]: raw, JARVIS_ENV: "ukjent", INFISICAL_ENV: "x" };
      const rt = await startVaultV2({ pool: explode, processKind: "api", env });
      expect(rt).toBe(VAULT_V2_OFF);
      expect(rt.enabled).toBe(false);
      expect(rt.gateway).toEqual({});
      expect(Object.isFrozen(rt)).toBe(true);
      expect(Object.isFrozen(rt.gateway)).toBe(true);
    }
  });

  it("rotasjonsmalingen er en no-op med flagget AV: ran=false og ingenting er lest eller rapportert (poolen er en bombe)", async () => {
    const rt = await startVaultV2({ pool: explode, processKind: "api", env: {} });
    expect(rt).toBe(VAULT_V2_OFF);
    expect(await rt.rotationSweep("tenant-a")).toEqual({ ran: false, assessed: 0, reported: 0, already_reported: 0, failed: null });
    expect(rt.credentialAges).toBeUndefined();
    expect(rt.resolver).toBeUndefined();
    expect(rt.environment).toBeUndefined();
    expect(rt.mode).toBe("off");
  });

  it("bindLegacyProvider er en no-op med flagget AV: leserens miljo er uendret (differensial mot en ubundet leser)", () => {
    const before = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
    VAULT_V2_OFF.bindLegacyProvider(before);
    expect(before.environment).toBe("dev");
    const untouched = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj");
    expect(untouched.environment).toBe(process.env["INFISICAL_ENV"] || "dev");
  });
});

describe("C: ugyldig konfigurasjon stopper oppstarten (kun koden)", () => {
  const hostile = "Enforce-pw-0123456789abcdef";
  it.each([
    [{ [FLAG]: hostile, JARVIS_ENV: "prod" }, ["vault_mode_invalid"]],
    [{ [FLAG]: "true", JARVIS_ENV: "prod" }, ["vault_mode_invalid"]],
    [{ [FLAG]: "observe" }, ["vault_environment_missing"]],
    [{ [FLAG]: "observe", JARVIS_ENV: "" }, ["vault_environment_missing"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "production" }, ["vault_environment_invalid"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "Prod" }, ["vault_environment_invalid"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" }, ["vault_infisical_env_mismatch"]],
    // B-M2: enforce krever en EKSPLISITT INFISICAL_ENV (usatt eller tom = oppstartsproblem; den eldre leseren er ellers `dev`)
    [{ [FLAG]: "enforce", JARVIS_ENV: "prod" }, ["vault_infisical_env_missing"]],
    [{ [FLAG]: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "" }, ["vault_infisical_env_missing"]]
  ])("%j -> %j", async (env, problems) => {
    expect(vaultV2ConfigProblems(env)).toEqual(problems);
    expect(() => assertVaultV2Config(env)).toThrow(VaultV2ConfigError);
    await expect(startVaultV2({ pool: explode, processKind: "api", env })).rejects.toBeInstanceOf(VaultV2ConfigError);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const kind of ["api", "worker"] as const) {
      await expect(vaultV2OrExit(explode, kind, env)).rejects.toThrow("exit:1");
    }
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ msg: "mc_vault_v2_config_invalid_refusing_to_start", problems });
      expect(line).not.toContain(hostile);
    }
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("observe med et avvikende INFISICAL_ENV starter (en advarsel, ingen stopp); AV er alltid ok", async () => {
    expect(vaultV2ConfigProblems({ [FLAG]: "observe", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" })).toEqual([]);
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" }, log: (l) => lines.push(l) });
    expect(rt.enabled).toBe(true);
    rt.dispose();
    expect(lines.some((l) => l["msg"] === "mc_vault_v2_warning" && l["code"] === "infisical_env_differs_from_jarvis_env")).toBe(true);
  });

  it("B-M2: observe forhåndsviser omkoblingen enforce ville gjort (fra/til, kun miljønavn), uten atferdsendring", async () => {
    const warnings = async (env: Record<string, string | undefined>): Promise<Array<Record<string, unknown>>> => {
      const lines: Array<Record<string, unknown>> = [];
      const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", ...env }, log: (l) => lines.push(l) });
      rt.dispose();
      return lines.filter((l) => l["msg"] === "mc_vault_v2_warning" && String(l["code"]).startsWith("infisical_env"));
    };
    // usatt: den eldre leseren er `dev`; enforce ville nektet å starte (eksplisitt INFISICAL_ENV kreves)
    expect(await warnings({ JARVIS_ENV: "prod" })).toEqual([{ msg: "mc_vault_v2_warning", code: "infisical_env_missing_for_enforce", legacy_env_from: "dev", legacy_env_to: "prod", effect: "ingen_endring_i_observe" }]);
    expect(await warnings({ JARVIS_ENV: "prod", INFISICAL_ENV: "" })).toEqual([{ msg: "mc_vault_v2_warning", code: "infisical_env_missing_for_enforce", legacy_env_from: "dev", legacy_env_to: "prod", effect: "ingen_endring_i_observe" }]);
    // avvikende: leseren er i et annet miljø enn prosessen
    expect(await warnings({ JARVIS_ENV: "prod", INFISICAL_ENV: "staging" })).toEqual([{ msg: "mc_vault_v2_warning", code: "infisical_env_differs_from_jarvis_env", legacy_env_from: "staging", legacy_env_to: "prod", effect: "ingen_endring_i_observe" }]);
    // en vilkårlig verdi logges aldri: kun lukkede miljønavn, ellers «annet»
    const secretish = ["tok", "en-", "abc123"].join("");
    const odd = await warnings({ JARVIS_ENV: "prod", INFISICAL_ENV: secretish });
    expect(odd).toEqual([{ msg: "mc_vault_v2_warning", code: "infisical_env_differs_from_jarvis_env", legacy_env_from: "annet", legacy_env_to: "prod", effect: "ingen_endring_i_observe" }]);
    expect(JSON.stringify(odd)).not.toContain(secretish);
    // lik: ingen advarsel
    expect(await warnings({ JARVIS_ENV: "prod", INFISICAL_ENV: "prod" })).toEqual([]);
    // observe endrer aldri leserens miljø
    const reader = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: () => undefined });
    rt.bindLegacyProvider(reader);
    rt.dispose();
    expect(reader.environment).toBe("dev");
  });

  it("B-M2: enforce logger legacy_env_rebound {from,to} (kun miljønavn) når bindingen endrer leserens miljø, og ingenting når den allerede er lik", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" }, log: (l) => lines.push(l) });
    const moved = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
    rt.bindLegacyProvider(moved);
    expect(moved.environment).toBe("prod");
    expect(lines.filter((l) => l["msg"] === "legacy_env_rebound")).toEqual([{ msg: "legacy_env_rebound", from: "dev", to: "prod" }]);
    lines.length = 0;
    const same = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "prod");
    rt.bindLegacyProvider(same);
    expect(same.environment).toBe("prod");
    expect(lines.filter((l) => l["msg"] === "legacy_env_rebound")).toEqual([]);
    // en vilkårlig (ugyldig) leserverdi logges aldri
    const secretish = ["tok", "en-", "abc123"].join("");
    lines.length = 0;
    rt.bindLegacyProvider({ environment: secretish, setEnvironment: () => undefined });
    expect(lines).toEqual([{ msg: "legacy_env_rebound", from: "annet", to: "prod" }]);
    expect(JSON.stringify(lines)).not.toContain(secretish);
    rt.dispose();
  });
});

describe("D: observe og enforce", () => {
  const base = { INFISICAL_URL: "http://infisical:8080", INFISICAL_PROJECT_ID: "proj-1" };

  it.each(VAULT_ENVIRONMENTS)("miljo %s: resolveren far prosessens miljo og modus; api = interactive, worker = scheduled", async (environment) => {
    for (const mode of ["observe", "enforce"] as const) {
      for (const kind of ["api", "worker"] as const) {
        const lines: Array<Record<string, unknown>> = [];
        const rt = await startVaultV2({ pool: db.app, processKind: kind, env: { [FLAG]: mode, JARVIS_ENV: environment, INFISICAL_ENV: environment, ...base }, log: (l) => lines.push(l) });
        rt.dispose();
        expect(rt).toMatchObject({ mode, enabled: true, environment });
        expect(rt.resolver?.mode).toBe(mode);
        expect(rt.gateway.orgSecrets).toBe(rt.resolver);
        const enabled = lines.find((l) => l["msg"] === "mc_vault_v2_enabled");
        expect(enabled).toMatchObject({ mode, environment, process: kind, vault_configured: true, identity_configured: false });
      }
    }
  });

  it("enforce binder den eldre leseren til det VALIDERTE miljoet (i stedet for INFISICAL_ENV eller dev); observe og AV lar den urort", async () => {
    const bound = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
    const enforce = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "prod", ...base }, log: () => undefined });
    enforce.dispose();
    enforce.bindLegacyProvider(bound);
    expect(bound.environment).toBe("prod");
    const observed = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
    const observe = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod", ...base }, log: () => undefined });
    observe.bindLegacyProvider(observed);
    expect(observed.environment).toBe("dev");
    expect(() => bound.setEnvironment("production")).toThrow("infisical_environment_invalid");
    expect(() => bound.setEnvironment("")).toThrow("infisical_environment_invalid");
    expect(bound.environment).toBe("prod");
    for (const env of VAULT_ENVIRONMENTS) {
      const p = new InfisicalSecretProvider("http://infisical:8080", "id", "secret", "proj", "dev");
      p.setEnvironment(env);
      expect(p.environment).toBe(env);
    }
  });

  it("uten INFISICAL_URL/-PROJECT_ID starter den fortsatt (en advarsel; styrte refs nektes i enforce), og en injisert leser/identitet brukes", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, log: (l) => lines.push(l) });
    rt.dispose();
    expect(lines.filter((l) => l["msg"] === "mc_vault_v2_warning").map((l) => l["code"]).sort()).toEqual(["identity_source_not_configured", "vault_unconfigured"]);
    expect(rt.enabled).toBe(true);
    const lines2: Array<Record<string, unknown>> = [];
    const worker = await startVaultV2({ pool: db.app, processKind: "worker", env: { [FLAG]: "enforce", JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, vault: new FakeOrgVaultReader("dev"), identity: new InMemoryMachineIdentityProvider(), log: (l) => lines2.push(l) });
    worker.dispose();
    expect(lines2.some((l) => l["msg"] === "mc_vault_v2_warning")).toBe(false);
    expect(lines2.find((l) => l["msg"] === "mc_vault_v2_enabled")).toMatchObject({ vault_configured: true, identity_configured: true });
    // leser bundet til et ANNET miljo enn prosessen kan aldri kobles pa
    await expect(startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" }, vault: new FakeOrgVaultReader("dev"), log: () => undefined })).rejects.toThrow("vault_environment_mismatch");
  });

  it("den ekte leseren bygges med prosessens miljo (aldri INFISICAL_ENV)", async () => {
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "staging", INFISICAL_ENV: "dev", ...base }, log: () => undefined });
    expect(rt.environment).toBe("staging");
    expect(new InfisicalOrgVaultReader({ baseUrl: "http://infisical:8080", projectId: "p", environment: "staging" }).environment).toBe("staging");
  });

  it("manglende migrasjon (tabellene finnes ikke) stopper oppstarten med en tydelig melding; ingenting skrives", async () => {
    const missing = { query: async () => { throw Object.assign(new Error('relation "secret_refs" does not exist'), { code: "42P01" }); } } as never;
    await expect(startVaultV2({ pool: missing, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: () => undefined })).rejects.toThrow("does not exist");
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(vaultV2OrExit(missing, "api", { [FLAG]: "observe", JARVIS_ENV: "dev" })).rejects.toThrow("exit:1");
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ msg: "mc_vault_v2_startup_failed_refusing_to_start", hint: expect.stringContaining("migrasjon 174") });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("A-L6: en databasefeil med en tilkoblingsstreng eller et token i teksten gjennom loggredaksjonen (skann foerst, kutt sist; en linje; hoyst 200 tegn)", async () => {
    const password = ["pw", "0123456789abcdef"].join("-");
    const token = ["ghp", "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8"].join("_");
    const hostile = { query: async () => { throw new Error(`connect ECONNREFUSED postgres://jarvis:${password}@db.internal:5432/jarvis\nBearer ${token}\n${"x".repeat(500)}`); } } as never;
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(vaultV2OrExit(hostile, "api", { [FLAG]: "observe", JARVIS_ENV: "dev" })).rejects.toThrow("exit:1");
    const line = String(log.mock.calls[0]?.[0]);
    const parsed = JSON.parse(line) as { msg: string; detail: string };
    expect(parsed.msg).toBe("mc_vault_v2_startup_failed_refusing_to_start");
    expect(line).not.toContain(password);
    expect(line).not.toContain(token);
    expect(parsed.detail.length).toBeLessThanOrEqual(200);
    expect(parsed.detail).not.toMatch(/[\n\r]/);
    expect(parsed.detail).toContain("ECONNREFUSED");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("migrasjonskontrollen sjekker BEGGE tabellene hver for seg: mangler secret_refs eller secret_ref_events, nektes oppstarten", async () => {
    for (const table of ["secret_refs", "secret_ref_events"]) {
      const partial = {
        query: async (text: string) => {
          if (text.includes(`FROM ${table} LIMIT 0`)) throw Object.assign(new Error(`relation "${table}" does not exist`), { code: "42P01" });
          return { rows: [] };
        }
      } as never;
      await expect(startVaultV2({ pool: partial, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: () => undefined }), table).rejects.toThrow(`"${table}" does not exist`);
    }
  });

  it("prosessens standard jobbklasse: api = interactive og worker = scheduled (et ref som kun tillater scheduled loeses av workeren, aldri av api, og omvendt)", async () => {
    const t = "tenant-jobclass";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'JobClass', 'business')", [t]);
    const registry = new SecretRefRegistry(db.admin);
    const register = (name: string, classes: string[]) =>
      registry.register({ tenant_id: t, environment: "dev", purpose: "payments", vault_locator: `orgs/${t}/dev/${name}`, risk_class: "D", allowed_job_classes: classes, last_rotated_at: new Date().toISOString() }, "person:owner-1");
    const schedulerOnly = await register("SCHED_ONLY", ["scheduled"]);
    const apiOnly = await register("INTER_ONLY", ["interactive"]);
    const fixture = ["fx", String(Date.now())].join("-");
    const vault = new FakeOrgVaultReader("dev");
    vault.set(`orgs/${t}/dev/SCHED_ONLY`, fixture);
    vault.set(`orgs/${t}/dev/INTER_ONLY`, fixture);
    const resolveAs = async (kind: "api" | "worker", refId: string): Promise<string> => {
      const rt = await startVaultV2({ pool: db.app, processKind: kind, env: { [FLAG]: "enforce", JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, vault, identity: new InMemoryMachineIdentityProvider(), log: () => undefined });
      rt.dispose();
      return (await rt.resolver!.resolve({ credentialRef: refId, identity: { tenant_id: t, person_id: "person-1" } })).kind;
    };
    expect(await resolveAs("worker", schedulerOnly.secret_ref_id)).toBe("value");
    expect(await resolveAs("api", schedulerOnly.secret_ref_id)).toBe("denied");
    expect(await resolveAs("api", apiOnly.secret_ref_id)).toBe("value");
    expect(await resolveAs("worker", apiOnly.secret_ref_id)).toBe("denied");
  });

  it("signalmottakeren i produksjon logger kun faste koder og id-er", () => {
    const lines: Array<Record<string, unknown>> = [];
    loggingVaultSignalSink((l) => lines.push(l)).emit({ kind: "would_deny", tenant_id: "tenant-a", at_ms: 1, code: "environment_mismatch" });
    expect(lines).toEqual([{ msg: "vault_signal", kind: "would_deny", tenant_id: "tenant-a", at_ms: 1, code: "environment_mismatch" }]);
  });

});

describe("E: compose og miljo", () => {
  it("flagget når api, worker og migrate (CLI-en) og ingen av de andre tjenestene", async () => {
    // @ts-expect-error - .mjs uten typer (delt med ops/security)
    const { SERVICE_ENV } = (await import("../../../infra/local/service-env.mjs")) as { SERVICE_ENV: Record<string, string[]> };
    const withFlag = Object.entries(SERVICE_ENV).filter(([, names]) => names.includes(FLAG)).map(([service]) => service).sort();
    expect(withFlag).toEqual(["api", "migrate", "worker"]);
    const compose = readFileSync(resolve(REPO, "infra/local/docker-compose.yml"), "utf8");
    expect(count(compose, /JARVIS_MC_VAULT_V2: "\$\{JARVIS_MC_VAULT_V2:-\}"/g)).toBe(3);
    const example = readFileSync(resolve(REPO, ".env.example"), "utf8");
    expect(example).toMatch(/^# JARVIS_MC_VAULT_V2=observe$/m);
    expect(example).not.toMatch(/^JARVIS_MC_VAULT_V2=/m);
  });
});
