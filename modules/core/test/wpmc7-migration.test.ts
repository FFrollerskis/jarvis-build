/* eslint-disable @typescript-eslint/no-explicit-any -- testene gjør bevisst policyobjekter UGYLDIGE på dypt nestede steder (ukjente nøkler, feil typer) for å bevise at databasevakten og skjemaet avviser dem; typing av hver ugyldig form ville bare duplisere skjemaet. */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_ROLES, EXTERNAL_TENANT_POLICY_TEMPLATE, OWNER_DEFAULT_POLICY, authorityPolicyDigest, type AuthorityPolicy } from "@jarvis/contracts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC7 K2: migrasjon 165 (authority_policies) og 166 (approvals v2). Beviser (A) at filene er forover-only/expand-only med låst search_path, (B) skjemaet (RLS FORCE med WITH CHECK, minste privilegium, CHECK-ene),
 * (C) innsettingsvakten (monoton versjon, lukket rolleordforråd, runtime kan kun seede versjon 1), (D) append-only (også for admin), (E) tenant-isolasjon med to tenants og flere personer, (F) samtidige innsettinger, og
 * (G) approvals-utvidelsen (v1-SQL ordrett uendret, v2-radens CHECK-er, enkeltbruk på tvers av versjoner).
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
  it("165 og 166 er de to tildelte migrasjonene (164 er ubrukt, 167-169 er ubrukt)", () => {
    const names = readdirSync(MIGRATIONS).filter((n) => /^16[4-9]_/.test(n)).sort();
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

  it("runtime-rollen har KUN SELECT og INSERT (aldri UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER)", async () => {
    const privilege = async (p: string): Promise<boolean> => (await admin.query("SELECT has_table_privilege('jarvis_app', 'authority_policies', $1) AS ok", [p])).rows[0].ok as boolean;
    expect(await privilege("SELECT")).toBe(true);
    expect(await privilege("INSERT")).toBe(true);
    for (const p of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await privilege(p), p).toBe(false);
    const columns = (await admin.query("SELECT has_column_privilege('jarvis_app', 'authority_policies', 'policy', 'UPDATE') AS ok")).rows[0].ok as boolean;
    expect(columns).toBe(false);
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

describe("C. innsettingsvakten: monoton versjon, lukket rolleordforråd, runtime kan kun seede", () => {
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

  it("runtime-rollen (RLS-bundet) kan kun opprette versjon 1; versjon 2 krever admin (en kompromittert runtime kan aldri svekke en policy)", async () => {
    const tenant = await freshTenant("rt");
    await inTenant(app, tenant, (c) => insertPolicy(c, tenant, 1));
    await failsWith(app, tenant, (c) => insertPolicy(c, tenant, 2), /authority_policy_runtime_may_only_seed: 2/);
    await inTenant(admin, tenant, (c) => insertPolicy(c, tenant, 2, {}, EXTERNAL_TENANT_POLICY_TEMPLATE));
    // en ny runtime-seeding av versjon 1 er allerede avvist av monotonien
    await failsWith(app, tenant, (c) => insertPolicy(c, tenant, 1), /authority_policy_version_not_next/);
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
  it("en tenant ser kun egne rader; innsetting for en annen tenant avvises av WITH CHECK; uten kontekst ses ingenting", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    await inTenant(app, a, (c) => insertPolicy(c, a, 1));
    await inTenant(app, b, (c) => insertPolicy(c, b, 1, {}, EXTERNAL_TENANT_POLICY_TEMPLATE));
    const seenByA = await inTenant(app, a, (c) => c.query("SELECT tenant_id, version FROM authority_policies"));
    expect(seenByA.rows).toEqual([{ tenant_id: a, version: 1 }]);
    const seenByB = await inTenant(app, b, (c) => c.query("SELECT tenant_id, version FROM authority_policies"));
    expect(seenByB.rows).toEqual([{ tenant_id: b, version: 1 }]);
    await failsWith(app, a, (c) => insertPolicy(c, b, 2), /row-level security|violates|authority_policy/);
    expect((await app.query("SELECT count(*)::int AS n FROM authority_policies")).rows[0].n).toBe(0);
    // radene eksisterer (admin ser dem), så isolasjonen er ikke vakuøs
    expect((await admin.query("SELECT count(*)::int AS n FROM authority_policies WHERE tenant_id IN ($1, $2)", [a, b])).rows[0].n).toBe(2);
  });

  it("en tenant uten policy gir ingen rader (ingen vilkårlig fallback til en annen tenants policy)", async () => {
    const a = await freshTenant("none-a");
    const b = await freshTenant("none-b");
    await inTenant(app, b, (c) => insertPolicy(c, b, 1));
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
