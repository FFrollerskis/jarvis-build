import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLATFORM_ENV_KEYS, PLATFORM_TABLES, ensurePlatformRole, ensureRuntimeRole, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
// @ts-expect-error - .mjs uten typer (delt med ops/security)
import { CORE_ENV, NEVER_IN_RUNTIME, PLATFORM_ENV, SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import {
  PlatformIsolationError, assertTenantRuntimeIsolatedFromPlatform, bootstrapPlatformRole, guardTenantRuntimeFromPlatform, platformEnvPresent, platformVaultEnabled
} from "../src/platform-vault-wiring.ts";
import { openPlatformRuntime } from "../src/platform-secrets-runtime.ts";

/**
 * WP-MC5a (K6/K8): bryteren `JARVIS_PLATFORM_VAULT` (AV som standard, kun eksakt `on`), oppstartsvakten som BEVISER at api/worker ikke har noen vei til plattformen, migrate-bootstrapen av plattformrollen, og
 * plattform-kjøringen (`openPlatformRuntime`). Flagg AV = differensialtest: ingen pool-bruk, ingen miljølesing utover bryteren, ingen logg. Isolasjonen bevises mot EKTE Postgres (ikke bare en stub).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const FLAG = "JARVIS_PLATFORM_VAULT";
const PW_PLATFORM = "WiringPlatformPassw0rd-AAAAAAAA";
const PW_RUNTIME = "WiringRuntimePassw0rd-BBBBBBBBB";

type CountingPool = { queries: string[] } & Pick<pg.Pool, "query">;
const countingPool = (answer: (sql: string) => { rows: unknown[] } = () => ({ rows: [] })): CountingPool => {
  const queries: string[] = [];
  const query = (async (sql: string) => { queries.push(sql); return answer(sql); }) as unknown as pg.Pool["query"];
  return { queries, query };
};
const noTouchPool = (): never => new Proxy({}, { get() { throw new Error("pool rørt"); } }) as never;
const PLATFORM_ENV_VALUES: Record<string, string> = Object.fromEntries(PLATFORM_ENV_KEYS.map((k) => [k, `verdi-for-${k.toLowerCase()}-1234`]));

describe("A: bryteren (kun eksakt `on`)", () => {
  it("on er PÅ; usatt, tom, off, ON, ' on', true, 1 og skrivefeil er AV", () => {
    expect(platformVaultEnabled({ [FLAG]: "on" })).toBe(true);
    for (const raw of [undefined, "", "off", "ON", "On", " on", "on ", "true", "1", "yes", "enabled", "onn"]) expect(platformVaultEnabled(raw === undefined ? {} : { [FLAG]: raw }), String(raw)).toBe(false);
  });
});

describe("B: flagg AV er identisk med før (ingen pool, ingen miljølesing utover bryteren, ingen logg)", () => {
  // WP-SECFIX8: kun disse er AV; «nesten på»-verdiene er ugyldige og stopper oppstarten (egen test under).
  const OFF_VALUES = [undefined, "", "off"];
  const INVALID_VALUES = ["ON", "true", "1", " on", "onn"];

  it("ugyldige verdier: guard, bootstrap og CLI-kjøringen avviser uten å røre pool eller miljø", async () => {
    for (const raw of INVALID_VALUES) {
      const env = { ...PLATFORM_ENV_VALUES, [FLAG]: raw };
      await expect(guardTenantRuntimeFromPlatform(noTouchPool(), env), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_PLATFORM_VAULT/);
      await expect(bootstrapPlatformRole(noTouchPool(), env), raw).rejects.toThrow(/guard_switch_invalid.*JARVIS_PLATFORM_VAULT/);
      expect(await openPlatformRuntime(env), raw).toEqual({ ok: false, problems: ["JARVIS_PLATFORM_VAULT:invalid"] });
    }
  });
  it("guard: returnerer null uten ett eneste databasekall - selv om plattformnøklene står i miljøet (AV leser dem ikke engang)", async () => {
    for (const raw of OFF_VALUES) {
      const pool = countingPool();
      const env = { ...PLATFORM_ENV_VALUES, ...(raw === undefined ? {} : { [FLAG]: raw }) };
      expect(await guardTenantRuntimeFromPlatform(pool, env), String(raw)).toBeNull();
      expect(pool.queries, String(raw)).toEqual([]);
    }
  });

  it("guard AV rører aldri poolen i det hele tatt (en pool som kaster ved all tilgang)", async () => {
    await expect(guardTenantRuntimeFromPlatform(noTouchPool(), {})).resolves.toBeNull();
  });

  it("bootstrapPlatformRole AV: null, poolen urørt; openPlatformRuntime AV: avvist med koden JARVIS_PLATFORM_VAULT:off uten å åpne noe", async () => {
    for (const raw of OFF_VALUES) {
      const env = { ...PLATFORM_ENV_VALUES, ...(raw === undefined ? {} : { [FLAG]: raw }) };
      expect(await bootstrapPlatformRole(noTouchPool(), env), String(raw)).toBeNull();
      expect(await openPlatformRuntime(env), String(raw)).toEqual({ ok: false, problems: ["JARVIS_PLATFORM_VAULT:off"] });
    }
  });
});

describe("C: flagg PÅ - oppstartsvakten (stubbet pool)", () => {
  const clean = { [FLAG]: "on" };
  const answer = (over: { privileges?: Record<string, string>; column?: Record<string, boolean>; absent?: string[]; member?: boolean } = {}) => (sql: string): { rows: unknown[] } => {
    if (/pg_has_role/.test(sql)) return { rows: over.member === true ? [{ member: true }] : [] };
    return {
      rows: PLATFORM_TABLES.map((t) => ({
        table_name: t, present: !(over.absent ?? []).includes(t), table_privileges: over.privileges?.[t] ?? "", column_privileges: over.column?.[t] ?? false
      }))
    };
  };
  const failure = async (pool: CountingPool, env: Record<string, string> = clean): Promise<PlatformIsolationError> => {
    try {
      await guardTenantRuntimeFromPlatform(pool, env);
    } catch (e) {
      return e as PlatformIsolationError;
    }
    throw new Error("forventet PlatformIsolationError");
  };

  it("en plattformnøkkel i miljøet stopper FØR noe databasekall; kun NAVN i feilen, aldri verdien", async () => {
    for (const key of PLATFORM_ENV_KEYS) {
      const pool = countingPool(answer());
      const err = await failure(pool, { ...clean, [key]: "hemmelig-verdi-98765" });
      expect(err).toBeInstanceOf(PlatformIsolationError);
      expect(err.code).toBe("env_present");
      expect(err.names).toEqual([key]);
      expect(err.message).toBe(`platform_isolation_violation:env_present:${key}`);
      expect(err.message).not.toContain("hemmelig-verdi");
      expect(pool.queries).toEqual([]);
    }
    expect(platformEnvPresent({ ...PLATFORM_ENV_VALUES, INFISICAL_PLATFORM_URL: "  " }).sort()).toEqual(PLATFORM_ENV_KEYS.filter((k) => k !== "INFISICAL_PLATFORM_URL").sort());
  });

  it("ren: nøyaktig to katalogspørringer og et rapportobjekt", async () => {
    const pool = countingPool(answer());
    expect(await guardTenantRuntimeFromPlatform(pool, clean)).toEqual({ enabled: true, tables_checked: PLATFORM_TABLES.length });
    expect(pool.queries.length).toBe(2);
  });

  it("tabellprivilegium på en plattformtabell (SELECT, INSERT, ...) nektes med tabell:privilegium; kolonneprivilegium alene nektes som COLUMN", async () => {
    const err = await failure(countingPool(answer({ privileges: { platform_secret_registry: "INSERT,SELECT" }, column: { platform_secret_registry: true } })));
    expect(err.code).toBe("tables_reachable_from_runtime");
    expect(err.names).toEqual(["platform_secret_registry:INSERT", "platform_secret_registry:SELECT"]);
    const col = await failure(countingPool(answer({ column: { platform_secret_audit: true } })));
    expect(col.names).toEqual(["platform_secret_audit:COLUMN"]);
  });

  it("manglende tabell (migrasjon 172/173 ikke anvendt) = isolasjon kan ikke bevises: schema_missing (fail closed)", async () => {
    const err = await failure(countingPool(answer({ absent: ["platform_secret_audit"] })));
    expect(err).toMatchObject({ code: "schema_missing", names: ["platform_secret_audit"] });
  });

  it("medlemskap i jarvis_platform nektes", async () => {
    const err = await failure(countingPool(answer({ member: true })));
    expect(err).toMatchObject({ code: "runtime_role_is_platform_member", names: ["jarvis_platform"] });
  });
});

describe("D: kilde- og manifestvakter", () => {
  it("main.ts og worker-main.ts: importerer KUN guarden, kaller den ÉN gang rett etter assertRuntimeRoleSafe(pool), og kjenner hverken bryterens navn eller plattformnøkler", () => {
    for (const file of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"]) {
      const source = read(file);
      expect(source, file).toContain(`import { guardTenantRuntimeFromPlatform } from "./platform-vault-wiring.ts";`);
      expect(source.match(/guardTenantRuntimeFromPlatform\(/g) ?? [], file).toHaveLength(1);
      const lines = source.split("\n");
      const at = lines.findIndex((l) => l.includes("await assertRuntimeRoleSafe(pool);"));
      expect(at, file).toBeGreaterThan(-1);
      expect(lines.slice(at + 1, at + 4).join("\n"), file).toContain("await guardTenantRuntimeFromPlatform(pool, process.env);");
      expect(source, file).not.toContain(FLAG);
      for (const key of PLATFORM_ENV_KEYS) expect(source, `${file}:${key}`).not.toContain(key);
      expect(source, file).not.toContain("platform-secrets-runtime");
    }
  });

  it("migrate-main.ts kaller bootstrap ÉN gang (kun) og leser verken bryteren eller plattformnøklene selv", () => {
    const source = read("apps/api/src/migrate-main.ts");
    expect(source).toContain(`import { bootstrapPlatformRole } from "./platform-vault-wiring.ts";`);
    expect(source.match(/bootstrapPlatformRole\(/g) ?? []).toHaveLength(1);
    expect(source).not.toContain(FLAG);
    for (const key of PLATFORM_ENV_KEYS) expect(source, key).not.toContain(key);
  });

  it("bryteren leses ÉN gang i apps/api/src (wiring-filen); ingen annen produksjonsfil kjenner navnet", () => {
    const dir = join(ROOT, "apps/api/src");
    const hits = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).filter((f) => readFileSync(join(dir, f), "utf8").includes(`"${FLAG}"`));
    expect(hits).toEqual(["platform-vault-wiring.ts"]);
  });

  it("wiring-filen (api/worker/migrate) importerer KUN @jarvis/core og pg (ingen leverandør, ingen tool-gateway); runtime-filen med hvelvet importeres IKKE av api/worker/migrate/server", () => {
    const wiring = read("apps/api/src/platform-vault-wiring.ts");
    const specifiers = [...wiring.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(specifiers).toEqual(["@jarvis/core", "pg"]);
    for (const file of ["main.ts", "worker-main.ts", "migrate-main.ts", "server.ts"]) expect(read(`apps/api/src/${file}`), file).not.toContain("platform-secrets-runtime");
  });

  it("PLATFORM_ENV_KEYS i kjernen er NØYAKTIG PLATFORM_ENV i manifestet, og alle står i NEVER_IN_RUNTIME", () => {
    expect([...PLATFORM_ENV_KEYS].sort()).toEqual([...(PLATFORM_ENV as string[])].sort());
    for (const key of PLATFORM_ENV_KEYS) expect(NEVER_IN_RUNTIME, key).toContain(key);
  });

  it("PLATFORM_TABLES er NØYAKTIG tabellene migrasjonene annoterer som PLATFORM (ingen flere, ingen færre)", () => {
    const dir = join(ROOT, "modules/core/src/db/migrations");
    const platform = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql"))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/^-- jarvis-class:\s+(\w+)\s+PLATFORM\s*$/gm)) if (/^(platform_)/.test(m[1] as string)) platform.add(m[1] as string);
    }
    expect([...platform].sort()).toEqual([...PLATFORM_TABLES].sort());
  });

  it("manifest: bryteren i CORE_ENV (api OG worker) og migrate - ikke voice/browser; plattformnøklene KUN i migrate; ingen runtime-tjeneste har noen av dem", () => {
    expect(CORE_ENV).toContain(FLAG);
    for (const service of ["api", "worker", "migrate"] as const) expect((SERVICE_ENV[service] as string[]).filter((n) => n === FLAG), service).toHaveLength(1);
    for (const service of ["voice", "browser"] as const) expect(SERVICE_ENV[service], service).not.toContain(FLAG);
    expect(NEVER_IN_RUNTIME).not.toContain(FLAG);
    for (const key of PLATFORM_ENV_KEYS) {
      expect(SERVICE_ENV.migrate, key).toContain(key);
      for (const service of ["api", "worker", "voice", "browser"] as const) expect(SERVICE_ENV[service], `${service}:${key}`).not.toContain(key);
    }
  });

  it("compose: bryteren sendes til nøyaktig api, worker og migrate; hver plattformnøkkel står i nøyaktig ÉN tjeneste (migrate); tom standard (AV)", () => {
    const compose = read("infra/local/docker-compose.yml");
    const lines = compose.split("\n");
    expect(lines.filter((l) => l.trim().startsWith(`${FLAG}:`))).toHaveLength(3);
    for (const l of lines.filter((l2) => l2.trim().startsWith(`${FLAG}:`))) expect(l.trim()).toBe(`${FLAG}: "\${${FLAG}:-}"`);
    for (const key of PLATFORM_ENV_KEYS) {
      const hit = lines.filter((l) => l.trim().startsWith(`${key}:`));
      expect(hit, key).toHaveLength(1);
      expect(hit[0]?.trim(), key).toBe(`${key}: "\${${key}:-}"`);
    }
    // migrate-blokken er den som inneholder dem
    const start = lines.findIndex((l) => /^ {2}migrate:\s*$/.test(l));
    const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
    const block = lines.slice(start, end === -1 ? undefined : end).join("\n");
    for (const key of PLATFORM_ENV_KEYS) expect(block, key).toContain(`${key}:`);
  });

  it(".env.example dokumenterer bryteren som AV og ingen plattformnøkkel med verdi (aldri aktiv i eksempelfilen)", () => {
    const example = read(".env.example");
    expect(example).toContain(`# ${FLAG}=off`);
    const active = example.split("\n").filter((l) => new RegExp(`^(${FLAG}|${PLATFORM_ENV_KEYS.join("|")})=.+`).test(l));
    expect(active).toEqual([]);
    for (const key of PLATFORM_ENV_KEYS) expect(example, key).toMatch(new RegExp(`^# ${key}=`, "m"));
  });
});

describe("E: mot EKTE Postgres (migrert): oppstartsvakten er ikke vakuøs", () => {
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;
  let runtime: pg.Pool;
  let port = 0;
  const connect = (user: string, password: string): pg.Pool => {
    const p = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user, password, max: 2 });
    p.on("error", () => undefined);
    return p;
  };
  const platformEnv = (over: Record<string, string> = {}): Record<string, string> => ({
    [FLAG]: "on", JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: "jarvis_test", JARVIS_DB_USER: "jarvis_runtime_w", JARVIS_DB_PASSWORD: PW_RUNTIME,
    JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw", JARVIS_PLATFORM_DB_USER: "jarvis_platform_w", JARVIS_PLATFORM_DB_PASSWORD: PW_PLATFORM, ...over
  });

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-wire-"));
    const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
    stop = leased.stop;
    port = leased.port;
    await leased.postgres.createDatabase("jarvis_test");
    admin = connect("postgres", "pw");
    await runMigrations(admin);
    await ensureRuntimeRole(admin, { user: "jarvis_runtime_w", password: PW_RUNTIME });
    await ensurePlatformRole(admin, { user: "jarvis_platform_w", password: PW_PLATFORM });
    runtime = connect("jarvis_runtime_w", PW_RUNTIME);
  }, 240_000);

  afterAll(async () => {
    await runtime?.end();
    await admin?.end();
    await stop?.();
  }, 120_000);

  it("runtime-rollen (medlem av jarvis_app) består vakten: ingen vei til noen av de tre plattformtabellene", async () => {
    expect(await guardTenantRuntimeFromPlatform(runtime, { [FLAG]: "on" })).toEqual({ enabled: true, tables_checked: 3 });
  });

  it("vakten FANGER en lekkasje (ikke vakuøs): tabellgrant, kolonnegrant og PUBLIC-grant til runtime nektes, og er borte igjen etter revoke", async () => {
    const attempts: Array<[string, string, string]> = [
      ["GRANT SELECT ON platform_secret_registry TO jarvis_app", "REVOKE SELECT ON platform_secret_registry FROM jarvis_app", "platform_secret_registry:SELECT"],
      ["GRANT UPDATE (purpose) ON platform_secret_registry TO jarvis_app", "REVOKE UPDATE (purpose) ON platform_secret_registry FROM jarvis_app", "platform_secret_registry:COLUMN"],
      ["GRANT SELECT ON platform_secret_audit TO PUBLIC", "REVOKE SELECT ON platform_secret_audit FROM PUBLIC", "platform_secret_audit:SELECT"],
      ["GRANT INSERT ON platform_rotation_policy TO jarvis_app", "REVOKE INSERT ON platform_rotation_policy FROM jarvis_app", "platform_rotation_policy:INSERT"]
    ];
    for (const [grant, revoke, expected] of attempts) {
      await admin.query(grant);
      try {
        const err = await assertTenantRuntimeIsolatedFromPlatform(runtime, {}).catch((e: unknown) => e);
        expect(err, grant).toBeInstanceOf(PlatformIsolationError);
        expect((err as PlatformIsolationError).names, grant).toContain(expected);
      } finally {
        await admin.query(revoke);
      }
      await expect(assertTenantRuntimeIsolatedFromPlatform(runtime, {}), revoke).resolves.toMatchObject({ enabled: true });
    }
  });

  it("et medlem av jarvis_platform kan ikke være api/worker: både et arvende medlem (tabellprivilegier) og et NOINHERIT-medlem (kan SET ROLE) nektes", async () => {
    const asPlatform = connect("jarvis_platform_w", PW_PLATFORM);
    const inheriting = await assertTenantRuntimeIsolatedFromPlatform(asPlatform, {}).catch((e: unknown) => e);
    expect(inheriting).toBeInstanceOf(PlatformIsolationError);
    expect((inheriting as PlatformIsolationError).code).toBe("tables_reachable_from_runtime");
    await asPlatform.end();
    await admin.query("CREATE ROLE rt_noinherit LOGIN NOINHERIT PASSWORD 'NoInheritPassw0rd-CCCCCCCCC'");
    await admin.query("GRANT jarvis_platform TO rt_noinherit");
    const noInherit = connect("rt_noinherit", "NoInheritPassw0rd-CCCCCCCCC");
    const err = await assertTenantRuntimeIsolatedFromPlatform(noInherit, {}).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "runtime_role_is_platform_member" });
    await noInherit.query("SET ROLE jarvis_platform"); // medlemskap alene gir veien inn: derfor nektes oppstart
    await noInherit.end();
    await admin.query("DROP OWNED BY rt_noinherit");
    await admin.query("DROP ROLE rt_noinherit");
  });

  it("migrate-bootstrap: PÅ oppretter plattformrollen (idempotent), uten passord i loggen; ugyldig konfig gir kun FASTE KODER", async () => {
    const first = await bootstrapPlatformRole(admin, platformEnv({ JARVIS_PLATFORM_DB_USER: "jarvis_platform_b" }));
    expect(first).toEqual({ msg: "platform_role_ensured", role: "jarvis_platform_b", created: true, revoked_memberships: [] });
    const again = await bootstrapPlatformRole(admin, platformEnv({ JARVIS_PLATFORM_DB_USER: "jarvis_platform_b" }));
    expect(again).toMatchObject({ msg: "platform_role_ensured", created: false });
    expect(JSON.stringify([first, again])).not.toContain(PW_PLATFORM);
    // rollen virker som plattformrolle (egen pool som den) og er medlem av gruppen, ikke av jarvis_app
    const asB = connect("jarvis_platform_b", PW_PLATFORM);
    expect(((await asB.query("SELECT pg_has_role(current_user, 'jarvis_platform', 'MEMBER') AS p, pg_has_role(current_user, 'jarvis_app', 'MEMBER') AS a")).rows[0])).toEqual({ p: true, a: false });
    await asB.end();
    const skipped = await bootstrapPlatformRole(admin, platformEnv({ JARVIS_PLATFORM_DB_PASSWORD: "for-kort", JARVIS_PLATFORM_DB_USER: "jarvis_runtime_w" }));
    expect(skipped).toMatchObject({ msg: "platform_role_bootstrap_skipped", problems: expect.arrayContaining(["JARVIS_PLATFORM_DB_USER:equals_runtime_user", "JARVIS_PLATFORM_DB_PASSWORD:too_short"]) });
    expect(JSON.stringify(skipped)).not.toContain("for-kort");
    const reused = await bootstrapPlatformRole(admin, platformEnv({ JARVIS_PLATFORM_DB_PASSWORD: PW_RUNTIME }));
    expect(reused).toMatchObject({ msg: "platform_role_bootstrap_skipped", problems: ["JARVIS_PLATFORM_DB_PASSWORD:reused"] });
  });

  it("openPlatformRuntime: PÅ + rolle på plass -> egen pool som plattformrollen; registeret virker; hvelvet er null (med kodeforklaring) uten INFISICAL_PLATFORM_*", async () => {
    const r = await openPlatformRuntime(platformEnv());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    try {
      expect(await r.runtime.registry.list()).toEqual([]);
      expect(r.runtime.vault).toBeNull();
      expect(r.runtime.vaultProblems).toEqual(expect.arrayContaining(["INFISICAL_PLATFORM_URL:missing", "INFISICAL_PLATFORM_ENV:missing"]));
      const who = await r.runtime.pool.query("SELECT current_user AS u");
      expect((who.rows[0] as { u: string }).u).toBe("jarvis_platform_w");
    } finally {
      await r.runtime.close();
    }
  });

  it("openPlatformRuntime: med gyldig INFISICAL_PLATFORM_* bygges hvelvet (uten nettverkskall); en rolle som ikke er plattformmedlem avvises med kode", async () => {
    const ok = await openPlatformRuntime(platformEnv({
      INFISICAL_PLATFORM_URL: "http://127.0.0.1:9", INFISICAL_PLATFORM_CLIENT_ID: "id-1234", INFISICAL_PLATFORM_CLIENT_SECRET: "secret-1234567", INFISICAL_PLATFORM_PROJECT_ID: "proj-1", INFISICAL_PLATFORM_ENV: "dev"
    }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.runtime.vault?.environment).toBe("dev");
      await ok.runtime.close();
    }
    await admin.query("CREATE ROLE stray_login LOGIN PASSWORD 'StrayLoginPassw0rd-DDDDDDDDD'");
    const bad = await openPlatformRuntime(platformEnv({ JARVIS_PLATFORM_DB_USER: "stray_login", JARVIS_PLATFORM_DB_PASSWORD: "StrayLoginPassw0rd-DDDDDDDDD" }));
    expect(bad).toEqual({ ok: false, problems: ["platform_db_role_unsafe:not_platform_member"] });
    const incomplete = await openPlatformRuntime(platformEnv({ JARVIS_PLATFORM_DB_USER: "" }));
    expect(incomplete).toEqual({ ok: false, problems: ["JARVIS_PLATFORM_DB_USER:missing"] });
  });
});
