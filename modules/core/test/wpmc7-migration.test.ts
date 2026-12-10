/* eslint-disable @typescript-eslint/no-explicit-any -- testene gjør bevisst policyobjekter UGYLDIGE på dypt nestede steder (ukjente nøkler, feil typer) for å bevise at databasevakten og skjemaet avviser dem; typing av hver ugyldig form ville bare duplisere skjemaet. */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_ROLES, EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, type AuthorityPolicy } from "@jarvis/contracts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC7 K2: migrasjon 165 (authority_policies) og 166 (approvals v2). Beviser (A) at filene er forover-only/expand-only med låst search_path, (B) skjemaet (RLS FORCE med WITH CHECK, minste privilegium: runtime kun SELECT, CHECK-ene),
 * (C) innsettingsvakten (monoton versjon, lukket rolleordforråd) og at runtime ikke kan skrive (42501) mens admin-stien virker, (D) append-only (også for admin), (E) tenant-isolasjon med to tenants og flere personer, (F) samtidige innsettinger, og
 * (G) approvals-utvidelsen (v1-SQL ordrett uendret, v2-radens CHECK-er UTTØMMENDE og NULL-sikre: alle kombinasjoner, enkeltbruk på tvers av versjoner).
 * Fiks-runde 1 (A-F1, A-F2): CHECK-ene er NULL-sikre, runtime har ikke INSERT på authority_policies, og runtime-grenen i innsettingsvakten er fjernet.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const F165 = "165_authority_policies.sql";
const F166 = "166_approvals_v2.sql";
const sql165 = readFileSync(`${MIGRATIONS}/${F165}`, "utf8");
const sql166 = readFileSync(`${MIGRATIONS}/${F166}`, "utf8");
const code = (text: string): string => text.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");

let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;
const T_A = "t-mc7m-a";
const T_B = "t-mc7m-b";

const clone = (policy: AuthorityPolicy): Record<string, any> => JSON.parse(JSON.stringify(policy)) as Record<string, any>;

async function inTenant<T>(pool: pg.Pool, tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function failsWith(pool: pg.Pool, tenant: string, fn: (c: pg.PoolClient) => Promise<unknown>, pattern: RegExp): Promise<void> {
  let thrown: unknown;
  try { await inTenant(pool, tenant, fn); } catch (err) { thrown = err; }
  expect(thrown, `forventet feil ${String(pattern)}`).toBeDefined();
  expect(String((thrown as Error).message)).toMatch(pattern);
}

let seq = 0;
/** INSERT av en policyrad (som den gitte pool). `over` overstyrer kolonner. */
function insertPolicy(c: pg.PoolClient, tenant: string, version: number, over: Record<string, unknown> = {}, policy: AuthorityPolicy = OWNER_DEFAULT_POLICY): Promise<unknown> {
  const p = (over["policy"] as Record<string, unknown> | undefined) ?? policy;
  const row = {
    tenant_id: tenant, version, policy: JSON.stringify(p), policy_digest: over["policy_digest"] ?? authorityPolicyDigest(policy), created_by: over["created_by"] ?? "person:p-owner", reason: over["reason"] ?? "test",
    supersedes: "supersedes" in over ? over["supersedes"] : version === 1 ? null : version - 1
  };
  return c.query(
    "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)",
    [row.tenant_id, row.version, row.policy, row.policy_digest, row.created_by, row.reason, row.supersedes]
  );
}

const freshTenant = async (name: string): Promise<string> => {
  seq += 1;
  const tenant = `t-mc7m-${name}-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  return tenant;
};

beforeAll(async () => {
  db = await startMc3Db("mc7m");
  admin = db.admin;
  app = db.app;
  for (const t of [T_A, T_B]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A. migrasjonsfilene (forover-only, expand-only, låst search_path)", () => {
  it("165 og 166 er pakkens to migrasjoner: nøyaktig én fil på hvert av de to numrene (andre pakkers migrasjoner på andre numre, som 164 fra MC-13a, har ingen betydning her)", () => {
    const names = readdirSync(MIGRATIONS).filter((n) => /^16[56]_/.test(n)).sort();
    expect(names).toEqual([F165, F166]);
  });

  it("ingen DROP, RENAME, TRUNCATE-setning, DELETE FROM eller UPDATE i kjørbar SQL (kun CREATE/ALTER ADD/GRANT)", () => {
    for (const [name, text] of [[F165, sql165], [F166, sql166]] as const) {
      const body = code(text);
      expect(body, name).not.toMatch(/\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|POLICY|TRIGGER|FUNCTION)\b/i);
      expect(body, name).not.toMatch(/\bRENAME\b/i);
      expect(body, name).not.toMatch(/^\s*TRUNCATE\b/im);
      expect(body, name).not.toMatch(/\bDELETE\s+FROM\b/i);
      expect(body, name).not.toMatch(/^\s*UPDATE\s+\w+\s+SET\b/im);
      expect(body, name).not.toMatch(/SECURITY\s+DEFINER/i);
    }
  });

  it("HVER funksjonsdefinisjon i 165 har sin egen låste search_path (pg_catalog først, pg_temp sist)", () => {
    const definitions = [...code(sql165).matchAll(/CREATE FUNCTION\s+(\w+)\(\)[^$]*?(SET search_path = [^$]*?)\s+AS \$\$/g)];
    expect(definitions.map((m) => m[1])).toEqual(["jarvis_authority_policies_append_only", "jarvis_authority_policies_insert_guard"]);
    for (const m of definitions) expect(m[2], m[1]).toBe("SET search_path = pg_catalog, public, pg_temp");
    expect([...code(sql165).matchAll(/CREATE FUNCTION/g)].length).toBe(definitions.length);
  });

  it("tabellen er annotert ORG_OWNED (MC-8a) og 166 oppretter ingen tabell", () => {
    expect(sql165).toMatch(/^-- jarvis-class: authority_policies ORG_OWNED$/m);
    expect(code(sql166)).not.toMatch(/CREATE TABLE/i);
    expect(code(sql166)).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/i);
  });

  it("rolleordforrådet i innsettingsvakten er nøyaktig MC-2-vokabularet UTEN kun-lese-rollen", () => {
    const list = /ARRAY\[([^\]]*owner[^\]]*)\]::text\[\]/.exec(sql165)?.[1] ?? "";
    const roles = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(roles.sort()).toEqual([...AUTHORITY_ROLES].filter((role) => role !== "viewer_auditor").sort());
  });

  it("filene er idempotente mot et migrert skjema (andre kjøring av runMigrations gjør ingenting)", async () => {
    const { runMigrations } = await import("@jarvis/core");
    expect(await runMigrations(admin)).toEqual([]);
  });

  it("fiks-runde 1 (A-F2): 165 gir runtime KUN SELECT, har ingen runtime-gren i innsettingsvakten og ingen ekstra indeks; policy_ck har COALESCE rundt HVERT av de ti leddene", () => {
    const body = code(sql165);
    expect(body).toMatch(/^GRANT SELECT ON authority_policies TO jarvis_app;$/m);
    expect([...body.matchAll(/^GRANT\b[^;]*;/gm)].map((m) => m[0])).toEqual(["GRANT SELECT ON authority_policies TO jarvis_app;"]);
    expect(body).toMatch(/^REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON authority_policies FROM jarvis_app;$/m);
    expect(body).not.toMatch(/rolsuper|rolbypassrls|runtime_may_only_seed|current_user/i);
    expect(body).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX/i);
    const check = /CONSTRAINT authority_policies_policy_ck CHECK \(([\s\S]*?)\),\n\s+CONSTRAINT authority_policies_digest_ck/.exec(body)?.[1] ?? "";
    const legs = check.split(/\bAND\s+(?=COALESCE\()/).map((leg) => leg.trim());
    expect(legs).toHaveLength(10);
    for (const leg of legs) expect(leg, leg).toMatch(/^COALESCE\(.+, false\)$/);
    expect(legs.join(" ")).toContain("policy #> '{classes,B}'");
    expect(legs.join(" ")).toContain("policy #> '{classes,C}'");
    expect(legs.join(" ")).toContain("policy #> '{classes,D}'");
  });

  it("fiks-runde 1 (A-F1): approvals_v2_binding_ck har `contract_version IS NOT NULL AND contract_version = 2` i v2-grenen og alle sju kolonner IS NULL i v1-grenen", () => {
    const body = code(sql166);
    expect(body).toContain("OR (contract_version IS NOT NULL AND contract_version = 2 AND policy_version IS NOT NULL AND request_digest IS NOT NULL AND approver_epoch IS NOT NULL)");
    expect(body).toContain("(contract_version IS NULL AND policy_version IS NULL AND request_digest IS NULL AND amount_minor IS NULL AND currency IS NULL AND target IS NULL AND approver_epoch IS NULL)");
  });
});

describe("B. skjemaet: RLS FORCE med WITH CHECK, minste privilegium", () => {
  it("authority_policies har ENABLE + FORCE RLS og en tenant-policy med både USING og WITH CHECK", async () => {
    const rls = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'authority_policies'::regclass")).rows[0];
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = (await admin.query("SELECT polname, polcmd, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr FROM pg_policy WHERE polrelid = 'authority_policies'::regclass")).rows;
    expect(policies.length).toBe(1);
    expect(policies[0].polcmd).toBe("*");
    expect(policies[0].using_expr).toContain("current_setting('jarvis.tenant_id'");
    expect(policies[0].check_expr).toContain("current_setting('jarvis.tenant_id'");
  });

  it("runtime-rollen har KUN SELECT (aldri INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER), heller ikke på kolonnenivå; ingen PUBLIC-rettigheter", async () => {
    const runtimeRole = (await app.query("SELECT current_user AS u")).rows[0].u as string;
    expect(runtimeRole).not.toBe("jarvis_app");
    for (const role of ["jarvis_app", runtimeRole]) {
      const privilege = async (p: string): Promise<boolean> => (await admin.query("SELECT has_table_privilege($1, 'authority_policies', $2) AS ok", [role, p])).rows[0].ok as boolean;
      expect(await privilege("SELECT"), `${role} SELECT`).toBe(true);
      for (const p of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await privilege(p), `${role} ${p}`).toBe(false);
      for (const column of ["tenant_id", "version", "policy", "policy_digest", "created_by", "reason", "supersedes", "created_at"]) {
        const columnPrivilege = async (p: string): Promise<boolean> => (await admin.query("SELECT has_column_privilege($1, 'authority_policies', $2, $3) AS ok", [role, column, p])).rows[0].ok as boolean;
        expect(await columnPrivilege("SELECT"), `${role} ${column} SELECT`).toBe(true);
        for (const p of ["INSERT", "UPDATE", "REFERENCES"]) expect(await columnPrivilege(p), `${role} ${column} ${p}`).toBe(false);
      }
    }
    // ACL-en i katalogen: ingen PUBLIC-oppføring (grantee 0), og `jarvis_app` har nøyaktig SELECT
    const acl = (await admin.query("SELECT a.grantee, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'authority_policies'::regclass")).rows as Array<{ grantee: string; privilege_type: string }>;
    expect(acl.filter((entry) => String(entry.grantee) === "0"), "ingen PUBLIC-rettighet").toEqual([]);
    const appGrantee = (await admin.query("SELECT oid::text AS oid FROM pg_roles WHERE rolname = 'jarvis_app'")).rows[0].oid as string;
    expect(acl.filter((entry) => String(entry.grantee) === appGrantee).map((entry) => entry.privilege_type)).toEqual(["SELECT"]);
  });

  it("ingen ekstra indeks: kun primærnøkkelen (tenant_id, version) dekker «siste versjon»", async () => {
    const indexes = (await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'authority_policies' ORDER BY indexname")).rows.map((r) => r.indexname as string);
    expect(indexes).toEqual(["authority_policies_pkey"]);
  });

  it("kolonnene og CHECK-ene har de forventede navnene; tenant-FK finnes; primærnøkkelen er (tenant_id, version)", async () => {
    const cols = (await admin.query("SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'authority_policies' ORDER BY ordinal_position")).rows;
    expect(cols.map((c) => c.column_name)).toEqual(["tenant_id", "version", "policy", "policy_digest", "created_by", "reason", "supersedes", "created_at"]);
    expect(cols.filter((c) => c.is_nullable === "YES").map((c) => c.column_name)).toEqual(["supersedes"]);
    const pk = (await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'authority_policies'::regclass AND contype = 'p'")).rows[0].def as string;
    expect(pk).toBe("PRIMARY KEY (tenant_id, version)");
    const fk = (await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'authority_policies'::regclass AND contype = 'f'")).rows.map((r) => r.def as string);
    expect(fk).toEqual(["FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)"]);
  });

  it("de to triggerfunksjonene er vanlige INVOKER-funksjoner med låst search_path (katalogen)", async () => {
    const rows = (await admin.query("SELECT proname, prosecdef, proconfig FROM pg_proc WHERE proname LIKE 'jarvis_authority_policies_%' ORDER BY proname")).rows;
    expect(rows.map((r) => r.proname)).toEqual(["jarvis_authority_policies_append_only", "jarvis_authority_policies_insert_guard"]);
    for (const r of rows) {
      expect(r.prosecdef, r.proname).toBe(false);
      expect(r.proconfig, r.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });
});

describe("C. innsettingsvakten: monoton versjon, lukket rolleordforråd; runtime har kun SELECT (seeding og publisering er admin-/CLI-handlinger)", () => {
  it("versjon 1 kan settes inn; created_at settes av databasen (ikke av kalleren)", async () => {
    const tenant = await freshTenant("v1");
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    const row = (await admin.query("SELECT version, supersedes, created_at, policy_digest FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0];
    expect(row.version).toBe(1);
    expect(row.supersedes).toBeNull();
    expect(row.policy_digest).toBe(authorityPolicyDigest(OWNER_DEFAULT_POLICY));
    expect(Math.abs(Date.now() - new Date(row.created_at as string).getTime())).toBeLessThan(60_000);
    // forsøk på å sette created_at selv overstyres av vakten
    const tenant2 = await freshTenant("ts");
    await inTenant(admin, tenant2, (c) => c.query("INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes, created_at) VALUES ($1, 1, $2::jsonb, $3, 'system:test', 't', NULL, '2000-01-01')", [tenant2, JSON.stringify(OWNER_DEFAULT_POLICY), authorityPolicyDigest(OWNER_DEFAULT_POLICY)]));
    const stamped = (await admin.query("SELECT created_at FROM authority_policies WHERE tenant_id = $1", [tenant2])).rows[0].created_at as Date;
    expect(stamped.getFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it("versjonen MÅ være forrige + 1: hull, null, negativ, duplikat og hopp avvises", async () => {
    const tenant = await freshTenant("seq");
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 2, { supersedes: 1 }), /authority_policy_version_not_next: 2 \(siste er 0\)/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 0, { supersedes: null }), /authority_policy_version_not_next|authority_policies_version_ck/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, -1, { supersedes: null }), /authority_policy_version_not_next|authority_policies_version_ck/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 1), /authority_policy_version_not_next: 1 \(siste er 1\)/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 3, { supersedes: 2 }), /authority_policy_version_not_next: 3 \(siste er 1\)/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 2));
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 3, {}, EXTERNAL_TENANT_POLICY_TEMPLATE));
    const rows = (await admin.query("SELECT version, supersedes FROM authority_policies WHERE tenant_id = $1 ORDER BY version", [tenant])).rows;
    expect(rows).toEqual([{ version: 1, supersedes: null }, { version: 2, supersedes: 1 }, { version: 3, supersedes: 2 }]);
  });

  it("tellerne er uavhengige pr tenant (to tenants kan begge ha versjon 1 og 2)", async () => {
    const a = await freshTenant("ind-a");
    const b = await freshTenant("ind-b");
    await inTenant(admin, a, (c) => insertPolicy(c, a, 1));
    await inTenant(admin, b, (c) => insertPolicy(c, b, 1));
    await inTenant(admin, a, (c) => insertPolicy(c, a, 2));
    await failsWith(admin, b, (c) => insertPolicy(c, b, 3, { supersedes: 2 }), /authority_policy_version_not_next: 3 \(siste er 1\)/);
    await inTenant(admin, b, (c) => insertPolicy(c, b, 2));
  });

  it("supersedes må være forrige versjon (og NULL kun for versjon 1)", async () => {
    const tenant = await freshTenant("sup");
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 1, { supersedes: 1 }), /authority_policies_supersedes_ck/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 2, { supersedes: null }), /authority_policies_supersedes_ck/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 2, { supersedes: 5 }), /authority_policies_supersedes_ck/);
    // fiks-runde 1 (A-F8, A02): en `supersedes` som er MINDRE enn versjonen men ikke akkurat forrige versjon avvises også (versjon 2 -> 0 og -1; versjon 3 -> 1, i stedet for 2): innsettingsvakten sjekker ikke `supersedes`, kun CHECK-en
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 2, { supersedes: 0 }), /authority_policies_supersedes_ck/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 2, { supersedes: -1 }), /authority_policies_supersedes_ck/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 2));
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 3, { supersedes: 1 }), /authority_policies_supersedes_ck/);
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 3, { supersedes: 0 }), /authority_policies_supersedes_ck/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 3));
    expect((await admin.query("SELECT version, supersedes FROM authority_policies WHERE tenant_id = $1 ORDER BY version", [tenant])).rows).toEqual([
      { version: 1, supersedes: null }, { version: 2, supersedes: 1 }, { version: 3, supersedes: 2 }
    ]);
  });

  it("fiks-runde 1 (A-F8, A01): versjon < 1 avvises av CHECK-en ALENE (innsettingsvakten er slått av med session_replication_role = replica): 0 og -1, med en supersedes som tilfredsstiller supersedes-CHECK-en", async () => {
    const tenant = await freshTenant("ver-ck");
    for (const [version, supersedes] of [[0, -1], [-1, -2]] as const) {
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
        let thrown: unknown;
        try { await insertPolicy(client, tenant, version, { supersedes }); } catch (err) { thrown = err; }
        await client.query("ROLLBACK");
        expect(thrown, `versjon ${version} må avvises`).toBeDefined();
        expect(String((thrown as Error).message)).toMatch(/authority_policies_version_ck/);
      } finally {
        client.release();
      }
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(0);
  });

  it("rolleordforrådet er lukket: ukjent rolle, tom streng, tall, null og kun-lese-rollen avvises i hver autoritetsliste", async () => {
    const lists: Array<[string, (p: Record<string, any>, value: unknown) => void]> = [
      ["klasse B", (p, v) => { p["classes"]["B"] = { authority: "roles", roles: [v], min_auth_strength: "active" }; }],
      ["klasse C", (p, v) => { p["classes"]["C"] = { authority: "roles", roles: ["owner", v], min_auth_strength: "active" }; }],
      ["godkjennere", (p, v) => { p["approval"]["approver_roles"] = [v]; }],
      ["terskler", (p, v) => { p["thresholds"] = [{ currency: "NOK", at_least_minor: 5, approver_roles: [v], require_distinct_device: false }]; }]
    ];
    for (const [where, set] of lists) {
      for (const bad of ["viewer_auditor", "service", "superadmin", "", "OWNER", 5, null, true]) {
        const tenant = await freshTenant("role");
        const policy = clone(OWNER_DEFAULT_POLICY);
        set(policy, bad);
        await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 1, { policy }), /authority_policy_role_invalid/);
        expect((await admin.query("SELECT 1 FROM authority_policies WHERE tenant_id = $1", [tenant])).rowCount, `${where}/${String(bad)}`).toBe(0);
      }
      for (const good of ["owner", "system", "admin", "finance", "marketing", "developer", "support", "operator"]) {
        const tenant = await freshTenant("rolegood");
        const policy = clone(OWNER_DEFAULT_POLICY);
        set(policy, good);
        await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1, { policy }));
      }
    }
  });

  it("runtime-rollen (RLS-bundet) kan IKKE skrive: INSERT av hver versjon gir 42501 (også versjon 1: en kompromittert runtime kan aldri seede rotten for autoritet); admin-stien (seed v1, publish v2+) virker og vakten gjelder fortsatt", async () => {
    const tenant = await freshTenant("rt");
    for (const version of [1, 2, 3]) {
      let thrown: unknown;
      try { await inTenant(app, tenant, (c) => insertPolicy(c, tenant, version, { supersedes: version === 1 ? null : version - 1 })); } catch (err) { thrown = err; }
      expect((thrown as { code?: string } | undefined)?.code, `runtime INSERT v${version}`).toBe("42501");
      expect(String((thrown as Error).message)).toMatch(/permission denied for table authority_policies/);
    }
    // heller ikke med ON CONFLICT, INSERT ... SELECT eller COPY-lignende veier (INSERT-rettigheten mangler uansett form)
    await failsWith(app, tenant, (c) => c.query("INSERT INTO authority_policies SELECT * FROM authority_policies ON CONFLICT DO NOTHING"), /permission denied for table authority_policies/);
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(0);
    // admin-stien: seeding (v1) og publisering (v2+)
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 2, {}, EXTERNAL_TENANT_POLICY_TEMPLATE));
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 3));
    // vakten er urørt: hullfri teller og lukket rolleordforråd gjelder admin også
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 5, { supersedes: 4 }), /authority_policy_version_not_next: 5 \(siste er 3\)/);
    const withBadRole = clone(OWNER_DEFAULT_POLICY);
    withBadRole["approval"]["approver_roles"] = ["viewer_auditor"];
    await failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 4, { policy: withBadRole }), /authority_policy_role_invalid/);
    // runtime LESER raden (RLS), men ser ingen annen tenants rader
    const seen = await inTenant(app, tenant, (c) => c.query("SELECT version FROM authority_policies ORDER BY version"));
    expect(seen.rows.map((r) => r.version)).toEqual([1, 2, 3]);
  });

  it("raden må ha en gyldig ramme: policy_format 1, riktige toppnivåtyper, digestformat, created_by-format, begrunnelse 1..500, størrelse", async () => {
    const tenant = await freshTenant("shape");
    const base = clone(OWNER_DEFAULT_POLICY);
    const bad = async (over: Record<string, unknown>, pattern: RegExp): Promise<void> => failsWith(admin, tenant, (c) => insertPolicy(c, tenant, 1, over), pattern);
    await bad({ policy: { ...base, policy_format: 2 } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, classes: [] } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, approval: "x" } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, thresholds: {} } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, cross_entity: [] } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, padding: "x".repeat(33_000) } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, policy_format: "1" } }, /authority_policies_policy_ck/);
    await bad({ policy: { ...base, policy_format: null } }, /authority_policies_policy_ck/);
    await bad({ policy_digest: "A".repeat(64) }, /authority_policies_digest_ck/);
    await bad({ policy_digest: "a".repeat(63) }, /authority_policies_digest_ck/);
    await bad({ created_by: "owner" }, /authority_policies_created_by_ck/);
    await bad({ created_by: "person:" }, /authority_policies_created_by_ck/);
    await bad({ created_by: "system:Not Lower" }, /authority_policies_created_by_ck/);
    await bad({ reason: "" }, /authority_policies_reason_ck/);
    await bad({ reason: "x".repeat(501) }, /authority_policies_reason_ck/);
    for (const ok of ["person:p-1", "system:provisioning", "person:a.b:c-d_e"]) {
      const t = await freshTenant("by");
      await inTenant(admin, t, (c) => insertPolicy(c, t, 1, { created_by: ok }));
    }
  });

  it("fiks-runde 2 (L-5, C04/C07/C09): grensene i innsettingsvakten er EKSAKTE på begge sider: policyens størrelse (32768 byte av jsonb-teksten, for ASCII og flerbyte), `system:`-merkelappen (1..32), `person:`-id-en (1..128), begrunnelsen (1..500 tegn) og digesten (nøyaktig 64 tegn)", async () => {
    // størrelsen: lengden måles av databasen selv (jsonb-teksten, ikke JSON.stringify), og polstringen velges så ASCII lander NØYAKTIG på 32768
    for (const [name, ch, width] of [["ASCII", "a", 1], ["to byte", "æ", 2], ["tre byte", "€", 3]] as const) {
      const make = (n: number): AuthorityPolicy => { const p = clone(OWNER_DEFAULT_POLICY); p.approval.pad = ch.repeat(n); return p as AuthorityPolicy; };
      const lenOf = async (n: number): Promise<number> => Number((await admin.query("SELECT octet_length($1::jsonb::text) AS n", [JSON.stringify(make(n))])).rows[0].n);
      const base = await lenOf(0);
      const fit = Math.floor((32_768 - base) / width);
      const exact = base + fit * width;
      expect(await lenOf(fit), name).toBe(exact);
      expect(exact, `${name}: innenfor grensen`).toBeLessThanOrEqual(32_768);
      expect(exact + width, `${name}: ett tegn over grensen`).toBeGreaterThan(32_768);
      if (width === 1) expect(exact, "ASCII lander nøyaktig på grensen").toBe(32_768);
      const inside = await freshTenant("sizein");
      await inTenant(admin, inside, (c) => insertPolicy(c, inside, 1, { policy: make(fit) }));
      const over = await freshTenant("sizeover");
      await failsWith(admin, over, (c) => insertPolicy(c, over, 1, { policy: make(fit + 1) }), /authority_policies_policy_ck/);
    }
    // created_by: `system:[a-z_]{1,32}` og `person:<1..128 tegn>`
    const accepts = async (over: Record<string, unknown>, constraint: RegExp): Promise<boolean> => {
      const t = await freshTenant("edge");
      try {
        await inTenant(admin, t, (c) => insertPolicy(c, t, 1, over));
        return true;
      } catch (err) {
        expect(String((err as Error).message)).toMatch(constraint);
        return false;
      }
    };
    const by = (created_by: string): Promise<boolean> => accepts({ created_by }, /authority_policies_created_by_ck/);
    expect(await by(`system:${"a".repeat(32)}`)).toBe(true);
    expect(await by(`system:${"a".repeat(33)}`)).toBe(false);
    expect(await by("system:a")).toBe(true);
    expect(await by("system:")).toBe(false);
    expect(await by(`system:${"a_".repeat(16)}`)).toBe(true);
    expect(await by(`person:a${"b".repeat(127)}`)).toBe(true);
    expect(await by(`person:a${"b".repeat(128)}`)).toBe(false);
    expect(await by("person:a")).toBe(true);
    expect(await by("fritekst")).toBe(false);
    // begrunnelsen: 1..500 TEGN (`char_length`, ikke byte): 500 godtas (også firebyte-tegn), 501 og tom avvises
    const emoji = String.fromCodePoint(0x1f600);
    const reasonOk = (reason: string): Promise<boolean> => accepts({ reason }, /authority_policies_reason_ck/);
    expect(await reasonOk("x")).toBe(true);
    expect(await reasonOk("x".repeat(500))).toBe(true);
    expect(await reasonOk(emoji.repeat(500))).toBe(true);
    expect(await reasonOk("x".repeat(501))).toBe(false);
    expect(await reasonOk(emoji.repeat(501))).toBe(false);
    expect(await reasonOk("")).toBe(false);
    // digest: nøyaktig 64 små heksadesimale tegn
    const digest = (policy_digest: string): Promise<boolean> => accepts({ policy_digest }, /authority_policies_digest_ck/);
    expect(await digest("a".repeat(64))).toBe(true);
    for (const length of [0, 1, 63, 65, 66, 128]) expect(await digest("a".repeat(length)), `digest ${length}`).toBe(false);
    expect(await digest(`${"a".repeat(63)}\n`)).toBe(false);
  });

  it("NULL-hullet er lukket (fiks-runde 1, A-F2): {}, manglende nøkler og feil typer på HVERT ledd avvises (en CHECK består ellers når uttrykket er NULL), og en gyldig form passerer", async () => {
    const tenant = await freshTenant("nullhole");
    const rejected = async (policy: unknown, label: string): Promise<void> => {
      let thrown: unknown;
      try { await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1, { policy })); } catch (err) { thrown = err; }
      expect(thrown, label).toBeDefined();
      expect(String((thrown as Error).message), label).toMatch(/authority_policies_policy_ck/);
    };
    const edited = (path: readonly string[], edit: (parent: Record<string, any>, key: string) => void): Record<string, any> => {
      const draft = clone(OWNER_DEFAULT_POLICY);
      let node: Record<string, any> = draft;
      for (const key of path.slice(0, -1)) node = node[key] as Record<string, any>;
      edit(node, path[path.length - 1] as string);
      return draft;
    };
    // de tre formene reviewer A påviste, og alt som ikke er et objekt
    for (const [label, policy] of [["tomt objekt", {}], ["kun policy_format", { policy_format: 1 }], ["classes uten B/C/D", { policy_format: 1, classes: {} }], ["liste", []], ["streng", "x"], ["tall", 1], ["bool", true]] as const) await rejected(policy, label);
    // hver påkrevd nøkkel fjernet (nivå 1 og klasse B/C/D)
    const paths: ReadonlyArray<readonly string[]> = [["policy_format"], ["classes"], ["classes", "B"], ["classes", "C"], ["classes", "D"], ["approval"], ["thresholds"], ["cross_entity"]];
    for (const path of paths) await rejected(edited(path, (parent, key) => { delete parent[key]; }), `uten ${path.join(".")}`);
    // hvert ledd med feil type: null, tall, streng, bool, liste (objekt der en liste kreves)
    for (const path of [["classes"], ["classes", "B"], ["classes", "C"], ["classes", "D"], ["approval"], ["cross_entity"]] as const) {
      for (const value of [null, 1, "x", true, []]) await rejected(edited(path, (parent, key) => { parent[key] = value; }), `${path.join(".")} = ${JSON.stringify(value)}`);
    }
    for (const value of [null, 1, "x", true, {}]) await rejected(edited(["thresholds"], (parent, key) => { parent[key] = value; }), `thresholds = ${JSON.stringify(value)}`);
    // kontroll: ingenting av dette ble lagret, og den gyldige formen passerer
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(0);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(1);
  });
});

describe("D. append-only (også for admin)", () => {
  it("UPDATE, DELETE og TRUNCATE avvises av triggerne for admin; runtime har ingen rettighet", async () => {
    const tenant = await freshTenant("ao");
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    await failsWith(admin, tenant, (c) => c.query("UPDATE authority_policies SET reason = 'x' WHERE tenant_id = $1", [tenant]), /append_only_table: authority_policies tillater ikke UPDATE/);
    await failsWith(admin, tenant, (c) => c.query("DELETE FROM authority_policies WHERE tenant_id = $1", [tenant]), /append_only_table: authority_policies tillater ikke DELETE/);
    await expect(admin.query("TRUNCATE authority_policies")).rejects.toThrow(/append_only_table: authority_policies tillater ikke TRUNCATE/);
    await failsWith(app, tenant, (c) => c.query("UPDATE authority_policies SET reason = 'x' WHERE tenant_id = $1", [tenant]), /permission denied/);
    await failsWith(app, tenant, (c) => c.query("DELETE FROM authority_policies WHERE tenant_id = $1", [tenant]), /permission denied/);
    await expect(app.query("TRUNCATE authority_policies")).rejects.toThrow(/permission denied/);
    expect((await admin.query("SELECT reason FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].reason).toBe("test");
  });
});

describe("E. tenant-isolasjon (to tenants)", () => {
  it("en tenant ser kun egne rader (runtime leser, admin har seedet); uten kontekst ses ingenting", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    await inTenant(admin, a, (c) => insertPolicy(c, a, 1));
    await inTenant(admin, b, (c) => insertPolicy(c, b, 1, {}, EXTERNAL_TENANT_POLICY_TEMPLATE));
    const seenByA = await inTenant(app, a, (c) => c.query("SELECT tenant_id, version FROM authority_policies"));
    expect(seenByA.rows).toEqual([{ tenant_id: a, version: 1 }]);
    const seenByB = await inTenant(app, b, (c) => c.query("SELECT tenant_id, version FROM authority_policies"));
    expect(seenByB.rows).toEqual([{ tenant_id: b, version: 1 }]);
    expect((await app.query("SELECT count(*)::int AS n FROM authority_policies")).rows[0].n).toBe(0);
    // radene eksisterer (admin ser dem), så isolasjonen er ikke vakuøs
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id IN ($1, $2)", [a, b])).rows[0].n).toBe(2);
  });

  it("WITH CHECK er en ekte barriere også etter at runtime mistet INSERT: en rolle MED INSERT (men uten BYPASSRLS) kan ikke sette inn en rad for en annen tenant enn sesjonens", async () => {
    // runtime har ikke INSERT lenger, så barrieren bevises mot en midlertidig rolle som har fått rettigheten (forsvar i dybden hvis en senere pakke gir en rolle INSERT)
    const probeRole = `mc7m_with_check_${Date.now().toString(36)}`;
    await admin.query(`CREATE ROLE ${probeRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    try {
      await admin.query(`GRANT SELECT, INSERT ON authority_policies TO ${probeRole}`);
      await admin.query(`GRANT SELECT ON tenants TO ${probeRole}`);
      const a = await freshTenant("wc-a");
      const b = await freshTenant("wc-b");
      const asProbe = async <T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => inTenant(admin, tenant, async (c) => {
        await c.query(`SET LOCAL ROLE ${probeRole}`);
        return fn(c);
      });
      await asProbe(a, (c) => insertPolicy(c, a, 1));
      let thrown: unknown;
      try { await asProbe(a, (c) => insertPolicy(c, b, 1)); } catch (err) { thrown = err; }
      expect(String((thrown as Error | undefined)?.message), "kryss-tenant-innsetting").toMatch(/row-level security/);
      expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [b])).rows[0].n).toBe(0);
      expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [a])).rows[0].n).toBe(1);
    } finally {
      await admin.query("DROP OWNED BY " + probeRole).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${probeRole}`);
    }
  });

  it("en tenant uten policy gir ingen rader (ingen vilkårlig fallback til en annen tenants policy)", async () => {
    const a = await freshTenant("none-a");
    const b = await freshTenant("none-b");
    await inTenant(admin, b, (c) => insertPolicy(c, b, 1));
    const rows = await inTenant(app, a, (c) => c.query("SELECT * FROM authority_policies ORDER BY version DESC LIMIT 1"));
    expect(rows.rowCount).toBe(0);
  });
});

describe("F. samtidige innsettinger av samme versjon: nøyaktig én vinner", () => {
  it("åtte samtidige admin-innsettinger av versjon 2 gir én rad og sju avvisninger", async () => {
    const tenant = await freshTenant("conc");
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 1));
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 2))));
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    for (const r of results.filter((x): x is PromiseRejectedResult => x.status === "rejected")) expect(String((r.reason as Error).message)).toMatch(/authority_policy_version_not_next|duplicate key/);
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(2);
  });
});

describe("G. approvals-utvidelsen (166): v1 er ordrett uendret, v2-raden er komplett eller fraværende", () => {
  const V1_INSERT = `INSERT INTO approvals
           (nonce, tenant_id, action, parameters, approving_device_id, expires_at,
            tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (nonce) DO NOTHING`;
  const v1Params = (nonce: string, tenant: string): unknown[] => [nonce, tenant, "act", "{}", "dev-x", new Date(Date.now() + 60_000), "tool", "0".repeat(64), "p-req", "p-app", new Date()];
  const HEX = "ab".repeat(32);
  const v2Insert = (c: pg.PoolClient, tenant: string, nonce: string, over: Record<string, unknown> = {}): Promise<unknown> => {
    const r = { contract_version: 2, policy_version: 0, request_digest: HEX, amount_minor: null, currency: null, target: null, approver_epoch: 1, ...over };
    return c.query(
      `INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at,
                              contract_version, policy_version, request_digest, amount_minor, currency, target, approver_epoch)
       VALUES ($1, $2, 'act', '{}', 'dev-x', now() + interval '1 minute', 'tool', $3, 'p-req', 'p-app', now(), $4, $5, $6, $7, $8, $9, $10)`,
      [nonce, tenant, "0".repeat(64), r.contract_version, r.policy_version, r.request_digest, r.amount_minor, r.currency, r.target, r.approver_epoch]
    );
  };

  it("de syv nye kolonnene er nullable uten standardverdi (ordrett v1-INSERT gir en ren v1-rad med NULL i alle)", async () => {
    const cols = (await admin.query("SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'approvals' AND column_name IN ('contract_version','policy_version','request_digest','amount_minor','currency','target','approver_epoch') ORDER BY column_name")).rows;
    expect(cols.map((c) => c.column_name)).toEqual(["amount_minor", "approver_epoch", "contract_version", "currency", "policy_version", "request_digest", "target"]);
    for (const c of cols) {
      expect(c.is_nullable, c.column_name).toBe("YES");
      expect(c.column_default, c.column_name).toBeNull();
    }
    const nonce = `n-v1-${Date.now()}-aaaaaaaaaaaaaaaaaaaa`;
    const result = await inTenant(app, T_A, (c) => c.query(V1_INSERT, v1Params(nonce, T_A)));
    expect(result.rowCount).toBe(1);
    const row = (await admin.query("SELECT contract_version, policy_version, request_digest, amount_minor, currency, target, approver_epoch FROM approvals WHERE nonce = $1", [nonce])).rows[0];
    expect(row).toEqual({ contract_version: null, policy_version: null, request_digest: null, amount_minor: null, currency: null, target: null, approver_epoch: null });
  });

  it("en komplett v2-rad lagres (med og uten beløp/mål); runtime kan sette inn den (RLS-bundet)", async () => {
    const n1 = `n-v2-a-${Date.now()}-bbbbbbbbbbbbbbbbbbbb`;
    const n2 = `n-v2-b-${Date.now()}-cccccccccccccccccccc`;
    await inTenant(app, T_A, (c) => v2Insert(c, T_A, n1));
    await inTenant(app, T_A, (c) => v2Insert(c, T_A, n2, { amount_minor: 12_500, currency: "NOK", target: HEX, policy_version: 7, approver_epoch: 3 }));
    const rows = (await admin.query("SELECT nonce, contract_version, policy_version, amount_minor::text AS amount, currency, target, approver_epoch::text AS epoch FROM approvals WHERE nonce IN ($1, $2) ORDER BY nonce", [n1, n2])).rows;
    expect(rows).toEqual([
      { nonce: n1, contract_version: 2, policy_version: 0, amount: null, currency: null, target: null, epoch: "1" },
      { nonce: n2, contract_version: 2, policy_version: 7, amount: "12500", currency: "NOK", target: HEX, epoch: "3" }
    ]);
  });

  it("CHECK-ene: ufullstendig v2-rad, feil versjon, feil digest, beløp uten valuta, negativt beløp, ugyldig mål og epoke 0 avvises", async () => {
    const t = async (over: Record<string, unknown>, pattern: RegExp): Promise<void> => failsWith(app, T_A, (c) => v2Insert(c, T_A, `n-bad-${Math.random().toString(36).slice(2)}-dddddddddddddddd`, over), pattern);
    await t({ contract_version: 1 }, /approvals_contract_version_ck/);
    await t({ contract_version: 3 }, /approvals_contract_version_ck/);
    await t({ policy_version: null }, /approvals_v2_binding_ck/);
    await t({ request_digest: null }, /approvals_v2_binding_ck/);
    await t({ approver_epoch: null }, /approvals_v2_binding_ck/);
    await t({ policy_version: -1 }, /approvals_v2_policy_version_ck/);
    await t({ request_digest: "AB".repeat(32) }, /approvals_v2_request_digest_ck/);
    await t({ request_digest: "ab".repeat(31) }, /approvals_v2_request_digest_ck/);
    await t({ amount_minor: 5 }, /approvals_v2_amount_ck/);
    await t({ currency: "NOK" }, /approvals_v2_amount_ck/);
    await t({ amount_minor: -1, currency: "NOK" }, /approvals_v2_amount_ck/);
    await t({ amount_minor: 1, currency: "nok" }, /approvals_v2_amount_ck/);
    await t({ target: "has space" }, /approvals_v2_target_ck/);
    await t({ target: "-x" }, /approvals_v2_target_ck/);
    await t({ approver_epoch: 0 }, /approvals_v2_epoch_ck/);
    // en v1-rad med KUN noen v2-kolonner er heller ikke lov
    await failsWith(app, T_A, (c) => c.query("INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, policy_version) VALUES ('n-partial-eeeeeeeeeeeeeeee', $1, 'a', '{}', 'd', now() + interval '1 minute', 4)", [T_A]), /approvals_v2_binding_ck/);
  });

  it("fiks-runde 2 (L-5, D07/D10): grensene i approvals-CHECK-ene er EKSAKTE på begge sider: målet 1..255 tegn (første tegn alfanumerisk), valutaen NØYAKTIG tre store ASCII-bokstaver, digesten NØYAKTIG 64 små heksadesimale tegn", async () => {
    const outcome = async (over: Record<string, unknown>, constraint: RegExp): Promise<boolean> => {
      const nonce = `n-edge-${Math.random().toString(36).slice(2)}-${"e".repeat(16)}`;
      try {
        await inTenant(app, T_A, (c) => v2Insert(c, T_A, nonce, over));
        return true;
      } catch (err) {
        expect(String((err as Error).message), JSON.stringify(over).slice(0, 60)).toMatch(constraint);
        return false;
      }
    };
    // mål: `[A-Za-z0-9][A-Za-z0-9:_./+=@-]{0,254}` = 1..255 tegn
    const target = (value: string): Promise<boolean> => outcome({ target: value }, /approvals_v2_target_ck/);
    expect(await target("a")).toBe(true);
    expect(await target("a".repeat(255))).toBe(true);
    expect(await target("a".repeat(256))).toBe(false);
    expect(await target("")).toBe(false);
    expect(await target(`a${":_./+=@-".repeat(31)}`)).toBe(true);
    for (const bad of ["-abc", "a b", "abc\n", "æ", "a#b"]) expect(await target(bad), JSON.stringify(bad)).toBe(false);
    // valuta (med et beløp, ellers er paret ugyldig): nøyaktig tre store ASCII-bokstaver
    const currency = (value: string): Promise<boolean> => outcome({ amount_minor: 1, currency: value }, /approvals_v2_amount_ck/);
    expect(await currency("NOK")).toBe(true);
    expect(await currency("USD")).toBe(true);
    for (const bad of ["NO", "NOKK", "N", "", "nok", "N0K", "NOK\n", "ÆØÅ", "NØK"]) expect(await currency(bad), JSON.stringify(bad)).toBe(false);
    // digest: nøyaktig 64 små heksadesimale tegn
    const digest = (value: string): Promise<boolean> => outcome({ request_digest: value }, /approvals_v2_request_digest_ck/);
    expect(await digest("a".repeat(64))).toBe(true);
    for (const bad of ["a".repeat(63), "a".repeat(65), "a".repeat(66), "A".repeat(64), "g".repeat(64), `${"a".repeat(64)}\n`, ""]) expect(await digest(bad), JSON.stringify(bad).slice(0, 30)).toBe(false);
  });

  it("approvals_v2_binding_ck er UTTØMMENDE og NULL-sikker (fiks-runde 1, A-F1): ALLE 128 kombinasjoner av satt/NULL i de sju kolonnene; kun «alle NULL» og «komplett v2» består", async () => {
    const COLS = ["contract_version", "policy_version", "request_digest", "amount_minor", "currency", "target", "approver_epoch"] as const;
    const FULL: Record<(typeof COLS)[number], unknown> = { contract_version: 2, policy_version: 4, request_digest: HEX, amount_minor: 100, currency: "NOK", target: HEX, approver_epoch: 2 };
    const insertRow = (c: pg.PoolClient, nonce: string, row: Record<string, unknown>): Promise<unknown> =>
      c.query(
        `INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, parameters_hash, requester_person_id, approver_person_id, issued_at, ${COLS.join(", ")})
         VALUES ($1, $2, 'act', '{}', 'dev-x', now() + interval '1 minute', 'tool', $3, 'p-req', 'p-app', now(), ${COLS.map((_unused, i) => `$${i + 4}`).join(", ")})`,
        [nonce, T_A, "0".repeat(64), ...COLS.map((col) => row[col] ?? null)]
      );
    /** Reglene i klartekst: alle NULL (ren v1), eller komplett v2 (kontraktsversjon, policyversjon, digest og epoke satt; beløp og valuta kommer sammen; målet er valgfritt). */
    const expectedOk = (set: ReadonlySet<string>): boolean => {
      if (set.size === 0) return true;
      const mandatory = ["contract_version", "policy_version", "request_digest", "approver_epoch"].every((col) => set.has(col));
      return mandatory && set.has("amount_minor") === set.has("currency");
    };
    let accepted = 0;
    for (let mask = 0; mask < 1 << COLS.length; mask += 1) {
      const set = new Set(COLS.filter((_unused, bit) => (mask & (1 << bit)) !== 0));
      const row = Object.fromEntries(COLS.map((col) => [col, set.has(col) ? FULL[col] : null]));
      const label = set.size === 0 ? "alle NULL" : [...set].join("+");
      const nonce = `n-combo-${mask}-${Date.now()}-hhhhhhhhhhhhhhhh`;
      let thrown: unknown;
      try { await inTenant(app, T_A, (c) => insertRow(c, nonce, row)); } catch (err) { thrown = err; }
      if (expectedOk(set)) {
        expect(thrown, `${label} skal bestå`).toBeUndefined();
        accepted += 1;
      } else {
        expect(thrown, `${label} skal AVVISES`).toBeDefined();
        expect(String((thrown as Error).message), label).toMatch(/approvals_v2_binding_ck|approvals_v2_amount_ck/);
      }
    }
    // «alle NULL» + komplett v2 med/uten beløp (2) og med/uten mål (2) = 5
    expect(accepted).toBe(5);
    // reviewer A sin probe: `contract_version` NULL, men alle v2-kolonnene (også med beløp og mål) satt
    await failsWith(app, T_A, (c) => insertRow(c, `n-null-cv-${Date.now()}-iiiiiiiiiiiiiiii`, { ...FULL, contract_version: null }), /approvals_v2_binding_ck/);
    await failsWith(app, T_A, (c) => insertRow(c, `n-null-cv2-${Date.now()}-jjjjjjjjjjjjjjjj`, { contract_version: null, policy_version: 0, request_digest: HEX, approver_epoch: 1 }), /approvals_v2_binding_ck/);
    // `contract_version` 1, 3 og andre verdier: avvist uansett hva resten er (også «alle andre NULL»)
    for (const version of [0, 1, 3, 4, -1, 32_767]) {
      await failsWith(app, T_A, (c) => insertRow(c, `n-cv-${version}-${Date.now()}-kkkkkkkkkkkkkkkk`, { ...FULL, contract_version: version }), /approvals_contract_version_ck|approvals_v2_binding_ck/);
      await failsWith(app, T_A, (c) => insertRow(c, `n-cv-only-${version}-${Date.now()}-llllllllllllllll`, { contract_version: version }), /approvals_contract_version_ck|approvals_v2_binding_ck/);
    }
  });

  it("enkeltbruk bevares på tvers av versjoner OG tenants: samme nonce kan kun brukes én gang (primærnøkkelen)", async () => {
    const nonce = `n-single-${Date.now()}-ffffffffffffffffffff`;
    const first = await inTenant(app, T_A, (c) => c.query(V1_INSERT, v1Params(nonce, T_A)));
    expect(first.rowCount).toBe(1);
    const again = await inTenant(app, T_A, (c) => c.query(V1_INSERT, v1Params(nonce, T_A)));
    expect(again.rowCount).toBe(0);
    // en v2-innsetting med samme nonce i samme tenant kolliderer (PK), og i en ANNEN tenant også (global nøkkel)
    await failsWith(app, T_A, (c) => v2Insert(c, T_A, nonce), /duplicate key|approvals_pkey/);
    const crossTenant = await inTenant(app, T_B, (c) => c.query(V1_INSERT.replace("ON CONFLICT (nonce) DO NOTHING", "ON CONFLICT (nonce) DO NOTHING"), v1Params(nonce, T_B)));
    expect(crossTenant.rowCount).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM approvals WHERE nonce = $1", [nonce])).rows[0].n).toBe(1);
  });

  it("tabellens rettigheter og RLS er uendret: runtime kan ikke UPDATE/DELETE approvals", async () => {
    const nonce = `n-rights-${Date.now()}-gggggggggggggggggggg`;
    await inTenant(app, T_A, (c) => v2Insert(c, T_A, nonce));
    await failsWith(app, T_A, (c) => c.query("UPDATE approvals SET target = 'x' WHERE nonce = $1", [nonce]), /permission denied/);
    await failsWith(app, T_A, (c) => c.query("DELETE FROM approvals WHERE nonce = $1", [nonce]), /permission denied/);
    const rls = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'approvals'::regclass")).rows[0];
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    // en annen tenant ser ikke raden
    const seen = await inTenant(app, T_B, (c) => c.query("SELECT 1 FROM approvals WHERE nonce = $1", [nonce]));
    expect(seen.rowCount).toBe(0);
  });
});
