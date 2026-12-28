import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FINANCE_BUDGET_PROVIDERS } from "@jarvis/contracts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC10 del a: migrasjon 178 (finance_budgets). Beviser (A) at filen er forover-only/expand-only med låst search_path, (B) skjemaet (RLS FORCE med WITH CHECK, runtime KUN SELECT), (C) innsettingsvakten (hullfri versjon pr budsjett),
 * (D) CHECK-ene (også NULL), (E) append-only også for admin, (F) tenant-isolasjon i begge retninger og (G) sammensatt FK til business_units. Ingen personer, verter eller hemmeligheter; kun syntetiske id-er.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
const F178 = "178_finance_budgets.sql";
const sql178 = readFileSync(`${MIGRATIONS}/${F178}`, "utf8");
const code = (text: string): string => text.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");

let db: Mc3Db;
let admin: pg.Pool;
let app: pg.Pool;

beforeAll(async () => {
  db = await startMc3Db("mc10m");
  admin = db.admin;
  app = db.app;
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

let seq = 0;
const freshTenant = async (name: string): Promise<string> => {
  seq += 1;
  const tenant = `t-mc10m-${name}-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  return tenant;
};

const COLUMNS = ["tenant_id", "budget_id", "version", "business_unit_id", "provider", "category", "period", "currency", "hard_limit_minor", "soft_limit_minor", "status", "created_by"] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], unknown>>;

const base = (tenant: string, over: Row = {}): Row => ({
  tenant_id: tenant, budget_id: "drift", version: 1, business_unit_id: null, provider: null, category: null, period: "month", currency: "NOK", hard_limit_minor: "1000", soft_limit_minor: null,
  status: "active", created_by: "person:p-owner", ...over
});

const insert = (pool: pg.Pool | pg.PoolClient, row: Row): Promise<pg.QueryResult> =>
  pool.query(`INSERT INTO finance_budgets (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((_c, i) => `$${i + 1}`).join(", ")})`, COLUMNS.map((c) => row[c]));

async function rejects(promise: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  let thrown: unknown;
  try { await promise; } catch (err) { thrown = err; }
  expect(thrown, `${label}: forventet ${String(pattern)}`).toBeDefined();
  expect(`${String((thrown as Error).message)} ${String((thrown as { code?: string }).code ?? "")}`, label).toMatch(pattern);
}

async function asRuntime<T>(tenant: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe("A. migrasjonsfilen (forover-only, expand-only, låst search_path)", () => {
  it("nøyaktig én fil på nummer 178, annotert ORG_OWNED", () => {
    expect(readdirSync(MIGRATIONS).filter((n) => n.startsWith("178_"))).toEqual([F178]);
    expect(sql178).toMatch(/^-- jarvis-class: finance_budgets ORG_OWNED$/m);
  });

  it("ingen DROP, RENAME, TRUNCATE-setning, DELETE FROM, UPDATE ... SET eller SECURITY DEFINER i kjørbar SQL", () => {
    const body = code(sql178);
    expect(body).not.toMatch(/\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|POLICY|TRIGGER|FUNCTION)\b/i);
    expect(body).not.toMatch(/\bRENAME\b/i);
    expect(body).not.toMatch(/^\s*TRUNCATE\b/im);
    expect(body).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(body).not.toMatch(/^\s*UPDATE\s+\w+\s+SET\b/im);
    expect(body).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(body).not.toMatch(/\bINSERT\s+INTO\b/i);
  });

  it("HVER funksjon har sin egen låste search_path (pg_catalog først, pg_temp sist)", () => {
    const definitions = [...code(sql178).matchAll(/CREATE FUNCTION\s+(\w+)\(\)[^$]*?(SET search_path = [^$]*?)\s+AS \$\$/g)];
    expect(definitions.map((m) => m[1])).toEqual(["jarvis_finance_budgets_append_only", "jarvis_finance_budgets_insert_guard"]);
    for (const m of definitions) expect(m[2], m[1]).toBe("SET search_path = pg_catalog, public, pg_temp");
    expect([...code(sql178).matchAll(/CREATE FUNCTION/g)].length).toBe(definitions.length);
  });

  it("filen er idempotent mot et migrert skjema", async () => {
    const { runMigrations } = await import("@jarvis/core");
    expect(await runMigrations(admin)).toEqual([]);
  });
});

describe("B. skjemaet: RLS FORCE med WITH CHECK, minste privilegium", () => {
  it("ENABLE + FORCE RLS og nøyaktig én tenant-policy med USING og WITH CHECK", async () => {
    const rls = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'finance_budgets'::regclass")).rows[0];
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = (await admin.query("SELECT polcmd, pg_get_expr(polqual, polrelid) AS u, pg_get_expr(polwithcheck, polrelid) AS c FROM pg_policy WHERE polrelid = 'finance_budgets'::regclass")).rows;
    expect(policies).toHaveLength(1);
    expect(policies[0].polcmd).toBe("*");
    expect(policies[0].u).toContain("current_setting('jarvis.tenant_id'");
    expect(policies[0].c).toContain("current_setting('jarvis.tenant_id'");
  });

  it("runtime har KUN SELECT, på tabell- og kolonnenivå; ingen PUBLIC-oppføring", async () => {
    const runtimeRole = (await app.query("SELECT current_user AS u")).rows[0].u as string;
    for (const role of ["jarvis_app", runtimeRole]) {
      const table = async (p: string): Promise<boolean> => (await admin.query("SELECT has_table_privilege($1, 'finance_budgets', $2) AS ok", [role, p])).rows[0].ok as boolean;
      expect(await table("SELECT"), `${role} SELECT`).toBe(true);
      for (const p of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await table(p), `${role} ${p}`).toBe(false);
      for (const column of [...COLUMNS, "kind"]) {
        for (const p of ["INSERT", "UPDATE", "REFERENCES"]) {
          expect((await admin.query("SELECT has_column_privilege($1, 'finance_budgets', $2, $3) AS ok", [role, column, p])).rows[0].ok, `${role} ${column} ${p}`).toBe(false);
        }
      }
    }
    const acl = (await admin.query("SELECT a.grantee, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'finance_budgets'::regclass")).rows as Array<{ grantee: string; privilege_type: string }>;
    expect(acl.filter((e) => String(e.grantee) === "0")).toEqual([]);
    const appOid = (await admin.query("SELECT oid::text AS oid FROM pg_roles WHERE rolname = 'jarvis_app'")).rows[0].oid as string;
    expect(acl.filter((e) => String(e.grantee) === appOid).map((e) => e.privilege_type)).toEqual(["SELECT"]);
  });

  it("kolonner, nullbarhet, primærnøkkel, FK-er, indekser og INVOKER-funksjoner", async () => {
    const cols = (await admin.query("SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'finance_budgets' ORDER BY ordinal_position")).rows;
    expect(cols.map((c) => c.column_name)).toEqual([...COLUMNS, "created_at", "kind"]); // `kind`: WP-SECFIX28 (migrasjon 302)
    expect(cols.filter((c) => c.is_nullable === "YES").map((c) => c.column_name)).toEqual(["business_unit_id", "provider", "category", "soft_limit_minor"]);
    const defs = (await admin.query("SELECT contype, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'finance_budgets'::regclass AND contype IN ('p','f') ORDER BY contype, def")).rows;
    expect(defs.map((r) => r.def)).toEqual([
      "FOREIGN KEY (tenant_id) REFERENCES tenants(tenant_id)",
      "FOREIGN KEY (tenant_id, business_unit_id) REFERENCES business_units(tenant_id, business_unit_id)",
      "PRIMARY KEY (tenant_id, budget_id, version)"
    ]);
    expect((await admin.query("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'finance_budgets'")).rows.map((r) => r.indexname)).toEqual(["finance_budgets_pkey"]);
    const fns = (await admin.query("SELECT proname, prosecdef, proconfig FROM pg_proc WHERE proname LIKE 'jarvis_finance_budgets_%' ORDER BY proname")).rows;
    expect(fns.map((r) => r.proname)).toEqual(["jarvis_finance_budgets_append_only", "jarvis_finance_budgets_insert_guard"]);
    for (const r of fns) {
      expect(r.prosecdef, r.proname).toBe(false);
      expect(r.proconfig, r.proname).toEqual(["search_path=pg_catalog, public, pg_temp"]);
    }
  });

  it("leverandørsettet er NØYAKTIG det samme som betalingsintensjonenes og kontraktens", async () => {
    const list = async (constraint: string, table: string): Promise<string[]> => {
      const def = (await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass", [constraint, table])).rows[0].def as string;
      return [...def.matchAll(/'([a-z]+)'/g)].map((m) => m[1] as string).sort();
    };
    const expected = [...FINANCE_BUDGET_PROVIDERS].sort();
    expect(await list("payment_intents_provider_check", "payment_intents")).toEqual(expected);
    expect(await list("finance_budgets_provider_ck", "finance_budgets")).toEqual(expected);
  });
});

describe("C. innsettingsvakten: hullfri versjon pr (tenant, budsjett)", () => {
  it("versjon 1, så 2; hull, duplikat og 0 avvises; budsjetter og tenants teller uavhengig; created_at settes av databasen", async () => {
    const a = await freshTenant("v");
    const b = await freshTenant("v");
    await rejects(insert(admin, base(a, { version: 2 })), /finance_budget_version_not_next: 2 \(siste er 0\)/, "v2 først");
    await rejects(insert(admin, base(a, { version: 0 })), /finance_budget_version_not_next|finance_budgets_version_ck/, "v0");
    await insert(admin, base(a));
    await rejects(insert(admin, base(a)), /finance_budget_version_not_next: 1 \(siste er 1\)/, "duplikat v1");
    await rejects(insert(admin, base(a, { version: 3 })), /finance_budget_version_not_next: 3 \(siste er 1\)/, "hull");
    await insert(admin, base(a, { version: 2, status: "retired" }));
    await insert(admin, base(a, { budget_id: "annet" }));
    await insert(admin, base(b));
    const rows = (await admin.query("SELECT tenant_id, budget_id, version FROM finance_budgets WHERE tenant_id = ANY($1) ORDER BY tenant_id, budget_id, version", [[a, b]])).rows;
    expect(rows).toEqual([
      { tenant_id: a, budget_id: "annet", version: 1 }, { tenant_id: a, budget_id: "drift", version: 1 }, { tenant_id: a, budget_id: "drift", version: 2 }, { tenant_id: b, budget_id: "drift", version: 1 }
    ]);
    await admin.query("INSERT INTO finance_budgets (tenant_id, budget_id, version, period, currency, hard_limit_minor, status, created_by, created_at) VALUES ($1, 'tid', 1, 'year', 'NOK', 1, 'active', 'system:test', '2000-01-01')", [a]);
    const stamped = (await admin.query("SELECT created_at FROM finance_budgets WHERE tenant_id = $1 AND budget_id = 'tid'", [a])).rows[0].created_at as Date;
    expect(Math.abs(Date.now() - stamped.getTime())).toBeLessThan(60_000);
  });
});

describe("D. CHECK-ene", () => {
  it("avviser hver ugyldig verdi med riktig navn (NULL i en NOT NULL-kolonne nektes også)", async () => {
    const tenant = await freshTenant("ck");
    const bad: ReadonlyArray<readonly [string, Row, RegExp]> = [
      ["budget_id med store bokstaver", { budget_id: "Drift" }, /finance_budgets_budget_id_ck/],
      ["budget_id med mellomrom", { budget_id: "a b" }, /finance_budgets_budget_id_ck/],
      ["budget_id for lang", { budget_id: "a".repeat(65) }, /finance_budgets_budget_id_ck/],
      ["ukjent leverandør", { provider: "paypal" }, /finance_budgets_provider_ck/],
      ["kategori med underkonto", { category: "6000:1" }, /finance_budgets_category_ck/],
      ["kategori tre sifre", { category: "600" }, /finance_budgets_category_ck/],
      ["kategori med bokstaver", { category: "60a0" }, /finance_budgets_category_ck/],
      ["ukjent periode", { period: "week" }, /finance_budgets_period_ck/],
      ["valuta små", { currency: "nok" }, /finance_budgets_currency_ck/],
      ["valuta to tegn", { currency: "NO" }, /finance_budgets_currency_ck/],
      ["negativ hard", { hard_limit_minor: "-1" }, /finance_budgets_hard_limit_ck/],
      ["for stor hard", { hard_limit_minor: "1000000000000001" }, /finance_budgets_hard_limit_ck/],
      ["negativ mykt", { soft_limit_minor: "-1" }, /finance_budgets_soft_limit_ck/],
      ["mykt over hardt", { soft_limit_minor: "1001" }, /finance_budgets_soft_limit_ck/],
      ["ukjent status", { status: "paused" }, /finance_budgets_status_ck/],
      ["created_by fritekst", { created_by: "Ola Nordmann" }, /finance_budgets_created_by_ck/],
      ["periode NULL", { period: null }, /23502/],
      ["valuta NULL", { currency: null }, /23502/],
      ["hard NULL", { hard_limit_minor: null }, /23502/],
      ["status NULL", { status: null }, /23502/],
      ["created_by NULL", { created_by: null }, /23502/]
    ];
    for (const [label, over, pattern] of bad) await rejects(insert(admin, base(tenant, over)), pattern, label);
    expect((await admin.query("SELECT count(*)::int AS n FROM finance_budgets WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(0);
  });

  it("grensene godtas på kanten (0, taket, mykt = hardt) og filtrene kan være NULL eller satt", async () => {
    const tenant = await freshTenant("edge");
    await insert(admin, base(tenant, { budget_id: "null", hard_limit_minor: "0", soft_limit_minor: "0" }));
    await insert(admin, base(tenant, { budget_id: "tak", hard_limit_minor: "1000000000000000", soft_limit_minor: "1000000000000000", provider: "neonomics", category: "6800", period: "quarter" }));
    await insert(admin, base(tenant, { budget_id: "system", created_by: "system:seed", provider: "vipps", period: "year", currency: "EUR" }));
  });
});

describe("H. WP-SECFIX28 (migrasjon 302): utbetalingsgrensen i samme tabell", () => {
  const F302 = "302_finance_payout_cap.sql";
  const insertKind = (tenant: string, over: Record<string, unknown>): Promise<pg.QueryResult> => {
    const row: Record<string, unknown> = { ...base(tenant, { period: "day" }), kind: "payout_cap", ...over };
    const columns = [...COLUMNS, "kind"];
    return admin.query(`INSERT INTO finance_budgets (${columns.join(", ")}) VALUES (${columns.map((_c, i) => `$${i + 1}`).join(", ")})`, columns.map((c) => row[c]));
  };

  it("filen er expand-only: ingen DELETE/UPDATE/TRUNCATE og kun period-CHECK-en byttes (utvides)", () => {
    const body = code(readFileSync(`${MIGRATIONS}/${F302}`, "utf8"));
    expect(readdirSync(MIGRATIONS).filter((n) => n.startsWith("302_"))).toEqual([F302]);
    expect(body).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|POLICY|TRIGGER|FUNCTION)\b/i);
    expect([...body.matchAll(/DROP CONSTRAINT\s+(\w+)/g)].map((m) => m[1])).toEqual(["finance_budgets_period_ck"]);
    expect(body).not.toMatch(/\bRENAME\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|SECURITY\s+DEFINER/i);
    expect(body).not.toMatch(/^\s*UPDATE\s+\w+\s+SET\b/im);
  });

  it("gamle rader og innsettinger uten `kind` er org-budsjetter; `day` finnes kun for utbetalingsgrenser", async () => {
    const tenant = await freshTenant("kind");
    await insert(admin, base(tenant));
    expect((await admin.query("SELECT kind FROM finance_budgets WHERE tenant_id = $1", [tenant])).rows).toEqual([{ kind: "budget" }]);
    await rejects(insert(admin, base(tenant, { budget_id: "dag", period: "day" })), /finance_budgets_payout_cap_ck/, "org-budsjett pr døgn");
    await insertKind(tenant, { budget_id: "utbetaling-dag" });
    await insertKind(tenant, { budget_id: "utbetaling-maned", period: "month" });
  });

  it("en utbetalingsgrense er alltid org-bred, uten mykt tak og pr døgn eller måned; ukjent `kind` avvises", async () => {
    const tenant = await freshTenant("kind-ck");
    await admin.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-kind', $1, 'Enhet')", [tenant]);
    const bad: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["kvartal", { period: "quarter" }], ["år", { period: "year" }], ["leverandør", { provider: "fiken" }], ["kategori", { category: "6300" }], ["mykt tak", { soft_limit_minor: "1" }],
      ["enhet", { business_unit_id: "bu-kind" }]
    ];
    for (const [label, over] of bad) await rejects(insertKind(tenant, over), /finance_budgets_payout_cap_ck/, label);
    await rejects(insertKind(tenant, { kind: "annet" }), /finance_budgets_kind_ck|finance_budgets_payout_cap_ck/, "ukjent type");
    await rejects(insertKind(tenant, { kind: null }), /23502/, "type NULL");
    expect((await admin.query("SELECT count(*)::int AS n FROM finance_budgets WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(0);
  });
});

describe("E. append-only (også for admin) og ingen skrivevei for runtime", () => {
  it("UPDATE, DELETE og TRUNCATE avvises for admin; runtime får 42501 på INSERT/UPDATE/DELETE", async () => {
    const tenant = await freshTenant("ao");
    await insert(admin, base(tenant));
    await rejects(admin.query("UPDATE finance_budgets SET hard_limit_minor = 2 WHERE tenant_id = $1", [tenant]), /append_only_table: finance_budgets tillater ikke UPDATE/, "update");
    await rejects(admin.query("DELETE FROM finance_budgets WHERE tenant_id = $1", [tenant]), /append_only_table: finance_budgets tillater ikke DELETE/, "delete");
    await rejects(admin.query("TRUNCATE finance_budgets"), /append_only_table: finance_budgets tillater ikke TRUNCATE/, "truncate");
    for (const sql of ["UPDATE finance_budgets SET status = 'retired'", "DELETE FROM finance_budgets"]) await rejects(asRuntime(tenant, (c) => c.query(sql)), /42501/, sql);
    await rejects(asRuntime(tenant, (c) => insert(c, base(tenant, { version: 2 }))), /42501/, "runtime insert");
    expect((await admin.query("SELECT count(*)::int AS n FROM finance_budgets WHERE tenant_id = $1", [tenant])).rows[0].n).toBe(1);
  });
});

describe("F. tenant-isolasjon", () => {
  it("runtime ser KUN egen orgs budsjetter (begge retninger) og ingenting uten tenant-kontekst", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    await insert(admin, base(a));
    await insert(admin, base(b, { hard_limit_minor: "7" }));
    const read = (tenant: string | null): Promise<Array<{ tenant_id: string }>> => asRuntime(tenant, async (c) => (await c.query("SELECT tenant_id FROM finance_budgets")).rows as Array<{ tenant_id: string }>);
    expect((await read(a)).map((r) => r.tenant_id)).toEqual([a]);
    expect((await read(b)).map((r) => r.tenant_id)).toEqual([b]);
    expect(await read(null)).toEqual([]);
    expect(await read("t-finnes-ikke")).toEqual([]);
  });
});

describe("G. sammensatt FK til business_units", () => {
  it("et budsjett kan ikke peke på en annen org sin enhet; egen enhet godtas", async () => {
    const a = await freshTenant("bu-a");
    const b = await freshTenant("bu-b");
    await admin.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-1', $1, 'Enhet 1')", [b]);
    await rejects(insert(admin, base(a, { business_unit_id: "bu-1" })), /23503|foreign key/, "fremmed enhet");
    await insert(admin, base(b, { business_unit_id: "bu-1" }));
  });
});
