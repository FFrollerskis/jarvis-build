import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/index.ts";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { guardedSkipFindings } from "../../../ops/acceptance/test/skip-guard.mjs";
import { ROOT } from "./fixtures/wpjx0-matrix-lib.ts";

/**
 * WP-JX0 (I1): SQL-en i NAS-baselinen (`ops/acceptance/nas-jx-baseline.sh`) kjørt mot et EKTE migrert schema. Gate-testen (`nas-jx-baseline.test.mjs`) bruker en falsk docker med ferdige svar og beviser
 * statuslogikken, men ikke at setningene faktisk virker mot tabellene og kolonnene som finnes: en omdøpt kolonne ville gitt UNKNOWN på NAS-en uten at noen test ble rød. Denne testen leser setningene ut av
 * skriptet selv (ingen kopi som kan gå ut på dato), kjører dem i en skrivebeskyttet økt med NØYAKTIG de PGOPTIONS skriptet bruker, og sjekker tallene mot innlagte rader.
 * Den beviser ikke noe om den ekte NAS-en eller dens data (NOT VERIFIED): kun at setningene er gyldige mot schemaet i repoet og at de teller riktig.
 */
describe("meta-vakt", () => {
  it("ingen av de vaktede testfilene har en deaktivert eller betinget test (filene vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
});

interface Extracted {
  statements: string[];
  /** Linjer (ikke kommentarer) som nevner SELECT uten at noen setning kunne leses ut: skriptet bruker en form testen ikke forstår, og må utvides. */
  unreadLines: number[];
}
/** Alle setninger skriptet sender til psql: strenger i anførselstegn som begynner med SELECT (enkelt eller dobbelt), én per linje. */
function extractStatements(script: string): Extracted {
  const statements: string[] = [];
  const unreadLines: number[] = [];
  script.split("\n").forEach((line, i) => {
    if (/^\s*#/.test(line) || !/\bSELECT\b/.test(line)) return;
    const found = [...line.matchAll(/"(SELECT [^"\n]*)"|'(SELECT [^'\n]*)'/g)].map((m) => m[1] ?? m[2] ?? "");
    if (found.length === 0) unreadLines.push(i + 1);
    statements.push(...found);
  });
  return { statements, unreadLines };
}

describe("utvinning av SQL fra skriptet (selvtest)", () => {
  it("dobbelt- og enkeltsitert SELECT leses ut, kommentarlinjer hoppes over, og en SELECT som ikke kan leses ut (flere linjer) meldes", () => {
    const script = [
      `# en kommentar som nevner SELECT 1 og "SELECT 2"`,
      `ok=$(psqlq 'SELECT 1')`,
      `x="$(dbq_ok "SELECT 'ok ' || count(*)::int FROM t")" || x=""`,
      `y="$(dbq_ok "SELECT a, b FROM u WHERE v = 'x'")"; z="$(dbq_ok "SELECT 3")"`,
      `echo ingen setning her`,
      `w="$(dbq_ok "SELECT 'a'`,
      `  FROM flere_linjer")"`
    ].join("\n");
    const out = extractStatements(script);
    expect(out.statements).toEqual(["SELECT 1", "SELECT 'ok ' || count(*)::int FROM t", "SELECT a, b FROM u WHERE v = 'x'", "SELECT 3"]);
    expect(out.unreadLines).toEqual([6]);
  });
});

const SCRIPT = readFileSync(join(ROOT, "ops/acceptance/nas-jx-baseline.sh"), "utf8");
const EXTRACTED = extractStatements(SCRIPT);
const TABLES = (/for tbl in ((?:business_[a-z_]+ ?)+); do/.exec(SCRIPT)?.[1] ?? "").trim().split(" ").filter((t) => t !== "");
const OPTIONS = /PGOPTIONS="([^"]+)"/.exec(SCRIPT)?.[1] ?? "";

interface Expanded {
  id: string;
  sql: string;
}
/** Plassholderne skriptet fyller inn i shell: `$tbl` (tabell fra løkka), `$1` som antall døgn og `$1` som tabellnavn i to_regclass. */
function expand(sql: string): Expanded[] {
  if (sql.includes("$tbl")) return TABLES.map((t) => ({ id: t, sql: sql.split("$tbl").join(t) }));
  if (sql.includes("make_interval(days => $1)")) return ["7", "30"].map((d) => ({ id: `${d} døgn`, sql: sql.split("$1").join(d) }));
  if (sql.includes("public.$1")) return [...TABLES, "business_change_log", "business_finnes_ikke_xyz"].map((t) => ({ id: t, sql: sql.split("$1").join(t) }));
  return [{ id: "", sql }];
}
const ALL: Expanded[] = EXTRACTED.statements.flatMap((s) => expand(s).map((e) => ({ id: `${s.slice(0, 60)}${e.id === "" ? "" : ` [${e.id}]`}`, sql: e.sql })));

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let readOnly: pg.Client;
let conn: pg.ClientConfig;

/** Alle verdier som rå tekst fra tjeneren (ingen typekonvertering): `t`/`f`, tall som tekst og tekst som den er, som `psql -tA` skriver dem. */
const RAW_TYPES = { getTypeParser: (() => (v: string) => v) as unknown as typeof pg.types.getTypeParser };
/** Svaret som tekst slik `psql -tA` skriver det (boolske verdier som t/f, tall som tekst, NULL som tom streng). */
async function psqlText(client: pg.Client, sql: string): Promise<string> {
  const res = await client.query({ text: sql, rowMode: "array", types: RAW_TYPES });
  return String(res.rows[0]?.[0] ?? "");
}
const only = (fragment: string): string => {
  const hits = ALL.filter((e) => e.sql.includes(fragment));
  expect(hits.length, `setningen med «${fragment}» må finnes nøyaktig én gang i skriptet`).toBe(1);
  return (hits[0] as Expanded).sql;
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-jx0-sql-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  conn = { host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" };
  admin = new pg.Pool(conn);
  admin.on("error", () => undefined);
  await runMigrations(admin);
  // Samme økt som skriptet åpner: PGOPTIONS leses ut av skriptet selv.
  readOnly = new pg.Client({ ...conn, options: OPTIONS });
  readOnly.on("error", () => undefined);
  await readOnly.connect();
}, 300_000);

afterAll(async () => {
  await readOnly?.end().catch(() => undefined);
  await admin?.end().catch(() => undefined);
  await stop?.();
}, 120_000);

describe("nas-jx-baseline.sh: SQL-en mot et ekte migrert schema (I1)", () => {
  it("skriptet er lest riktig: alle SELECT-linjer ga setninger, tabelllisten og PGOPTIONS er funnet, ingen shell-escape er igjen i setningene", () => {
    expect(EXTRACTED.unreadLines, "SELECT-linjer som ikke kunne leses ut (utvid testens utvinning)").toEqual([]);
    expect(EXTRACTED.statements.length).toBeGreaterThanOrEqual(12);
    expect(TABLES).toHaveLength(9);
    expect(OPTIONS).toBe("-c default_transaction_read_only=on");
    for (const s of EXTRACTED.statements) {
      expect(s, s.slice(0, 50)).not.toMatch(/\\["$`\\]|\$\(|`/);
      expect(s, s.slice(0, 50)).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM)\b/i);
    }
    for (const e of ALL) expect(e.sql, e.id).not.toMatch(/\$[0-9A-Za-z_{(]/);
  });
  it("hver eneste setning kjører uten feil i den skrivebeskyttede økten, og gir svaret i formatet skriptet leser (ok …, 1, t eller f)", async () => {
    for (const e of ALL) {
      const text = await psqlText(readOnly, e.sql);
      if (e.sql === "SELECT 1") expect(text, e.id).toBe("1");
      else if (e.sql.startsWith("SELECT to_regclass(")) expect(text, e.id).toBe(e.sql.includes("business_finnes_ikke_xyz") ? "f" : "t");
      else expect(text, e.id).toMatch(/^ok(?: |$)/);
    }
    expect(ALL.some((e) => e.sql.startsWith("SELECT to_regclass(") && e.sql.includes("business_finnes_ikke_xyz"))).toBe(true);
  });
  it("tallene stemmer med innlagte rader: vinduene, kost per formål, oppfølginger, push-typer (en lookalike-type telles ikke) og antall per tabell", async () => {
    await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-jx0','JX0 test','business') ON CONFLICT DO NOTHING`);
    await admin.query(`INSERT INTO people (person_id, display_name) VALUES ('p-jx0','P') ON CONFLICT DO NOTHING`);
    await admin.query(`INSERT INTO cost_events (tenant_id, kind, amount_ore, purpose, success, latency_ms, at) VALUES
      ('t-jx0','model',100,'CHAT',true,200, now() - interval '1 hour'),
      ('t-jx0','model',50,'CHAT',false,400, now() - interval '2 hours'),
      ('t-jx0','model',70,'BACKGROUND',true,100, now() - interval '3 days'),
      ('t-jx0','model',30,NULL,true,NULL, now() - interval '20 days')`);
    await admin.query(`INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES
      ('t-jx0','k1','x','a','succeeded', now() - interval '1 hour'),
      ('t-jx0','k2','x','a','failed', now() - interval '2 days'),
      ('t-jx0','k3','x','a','succeeded', now() - interval '30 days')`);
    await admin.query(`INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, finished_at) VALUES
      ('tk1','t-jx0','p-jx0','g','completed','{}'::jsonb, now() - interval '1 hour'),
      ('tk2','t-jx0','p-jx0','g','failed','{}'::jsonb, now() - interval '3 days')`);
    await admin.query(`INSERT INTO business_followups (followup_id, tenant_id, title, due_at, status) VALUES
      ('f1','t-jx0','t', now() - interval '1 day','open'),
      ('f2','t-jx0','t', now() + interval '1 day','open'),
      ('f3','t-jx0','t', now(),'completed'),
      ('f4','t-jx0','t', now() - interval '2 days','open')`);
    await admin.query(`INSERT INTO business_change_log (change_id, tenant_id, entity_type, entity_id, action, after_state, created_at) VALUES
      ('c1','t-jx0','lead','l1','create','{}'::jsonb, now() - interval '1 day'),
      ('c2','t-jx0','lead','l1','update','{}'::jsonb, now() - interval '40 days')`);
    await admin.query(`INSERT INTO business_open_loops (open_loop_id, tenant_id, loop_type, detection_key, reason, status) VALUES
      ('ol1','t-jx0','overdue_followup','k1','r','open'),
      ('ol2','t-jx0','overdue_followup','k2','r','resolved'),
      ('ol3','t-jx0','overdue_followup','k3','r','open')`);
    await admin.query(`INSERT INTO audit_events (tenant_id, person_id, type) VALUES
      ('t-jx0','p-jx0','followup.push_sent'),
      ('t-jx0','p-jx0','followup.push_sent'),
      ('t-jx0','p-jx0','followup.push_failed'),
      ('t-jx0','p-jx0','followup.pushXdecoy')`);
    await admin.query(`INSERT INTO audit_events (tenant_id, person_id, type, at) VALUES ('t-jx0','p-jx0','followup.push_sent', now() - interval '40 days')`);
    const run = (fragment: string): Promise<string> => psqlText(readOnly, only(fragment));
    // modellvindu: 24 t = 2 kall (1 vellykket, p95 av 200 og 400 ms = 390), 7 d = 3 kall (2 vellykkede, p95 av 100, 200 og 400 ms = 380); kallene eldre enn 7 d telles ikke
    expect(await run("FROM cost_events WHERE at >= now() - interval '7 days'")).toBe("ok 2|1|390|3|2|380");
    // verktøyvindu: kun status succeeded og failed siste 7 d; p95 finnes ikke for verktøy (-1)
    expect(await run("FROM tool_executions")).toBe("ok 1|1|-1|2|1|-1");
    expect(await run("FROM tasks WHERE")).toBe("ok 1|1|-1|2|1|-1");
    // kost per formål, øre: 7 d uten det eldre kallet, 30 d med formål som mangler som UKJENT
    expect(await psqlText(readOnly, ALL.find((e) => e.id.endsWith("[7 døgn]"))?.sql ?? "")).toBe("ok BACKGROUND:70 CHAT:150");
    expect(await psqlText(readOnly, ALL.find((e) => e.id.endsWith("[30 døgn]"))?.sql ?? "")).toBe("ok BACKGROUND:70 CHAT:150 UKJENT:30");
    // oppfølginger: 3 åpne (2 forfalt), 1 fullført, 0 avbrutt
    expect(await run("count(*) FILTER (WHERE status = 'open' AND due_at < now())")).toBe("ok 3|2|1|0");
    expect(await run("count(*) FILTER (WHERE status = 'resolved')")).toBe("ok 2|1");
    expect(await run("FROM comms_meeting_commitments")).toBe("ok 0|0|0");
    // push per type siste 30 d: kun followup.push_<type> (understreken er bokstavelig, så «followup.pushXdecoy» telles ikke, og en sending for 40 døgn siden telles ikke)
    expect(await run("FROM audit_events")).toBe("ok failed:1 sent:2");
    // endringslogg siste 30 d: kun den fra i går (den fra 40 døgn siden telles ikke)
    expect(await run("FROM business_change_log")).toBe("ok 1");
    // antall per tabell i CRM-omfanget: skriptets egen setning, kjørt for hver tabell i løkka (kun oppfølgingene og de åpne løkkene har rader)
    const countStatements = ALL.filter((e) => /^SELECT 'ok ' \|\| count\(\*\)::int FROM business_[a-z_]+$/.test(e.sql));
    expect(countStatements).toHaveLength(TABLES.length);
    const rows: Record<string, string> = { business_followups: "ok 4", business_open_loops: "ok 3" };
    for (const e of countStatements) expect(await psqlText(readOnly, e.sql), e.id).toBe(rows[e.sql.slice(e.sql.indexOf("FROM ") + 5)] ?? "ok 0");
    expect(await run("pg_extension")).toMatch(/^ok (?:mangler|[0-9][0-9.]{0,11})$/);
  }, 120_000);
  it("PGOPTIONS fra skriptet gjør økten skrivebeskyttet: lesing virker, men INSERT, UPDATE, DELETE og CREATE feiler (dybdeforsvar mot en feilskrevet setning)", async () => {
    expect(await psqlText(readOnly, "SELECT 'lesing virker'")).toBe("lesing virker");
    expect(await psqlText(readOnly, "SHOW default_transaction_read_only")).toBe("on");
    for (const sql of [
      `INSERT INTO business_followups (followup_id, tenant_id, title, due_at, status) VALUES ('x','t-jx0','t', now(),'open')`,
      `UPDATE business_followups SET title = 'endret'`,
      `DELETE FROM business_followups`,
      `CREATE TABLE jx0_ikke_lov (a int)`
    ]) await expect(readOnly.query(sql), sql.slice(0, 30)).rejects.toThrow(/read-only transaction/);
    expect(await psqlText(readOnly, "SELECT 'ok ' || count(*)::int FROM business_followups")).toBe("ok 4");
    // kontroll: uten PGOPTIONS ville den samme økten kunne skrive (testen beviser at det er innstillingen som stopper skrivingen)
    const writable = new pg.Client(conn);
    writable.on("error", () => undefined);
    await writable.connect();
    try {
      await writable.query(`CREATE TEMP TABLE jx0_kontroll (a int)`);
      expect(await psqlText(writable, "SHOW default_transaction_read_only")).toBe("off");
    } finally {
      await writable.end();
    }
  }, 60_000);
  it("grense: baselinen må kjøres som containerens admin-bruker (omgår radnivå-sikkerhet): en vanlig app-rolle ser 0 rader i de samme tabellene, uten feil", async () => {
    await admin.query("CREATE ROLE jx0_rls_probe LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
    await admin.query("GRANT jarvis_app TO jx0_rls_probe");
    const app = new pg.Client({ ...conn, user: "jx0_rls_probe", password: "pw2", options: OPTIONS });
    app.on("error", () => undefined);
    await app.connect();
    try {
      expect(await psqlText(app, only("count(*) FILTER (WHERE status = 'open' AND due_at < now())"))).toBe("ok 0|0|0|0");
      expect(await psqlText(readOnly, only("count(*) FILTER (WHERE status = 'open' AND due_at < now())"))).toBe("ok 3|2|1|0");
    } finally {
      await app.end();
    }
  }, 60_000);
});
