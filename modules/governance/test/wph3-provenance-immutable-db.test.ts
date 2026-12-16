import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { GovernanceService } from "../src/service.ts";
import type { GovernanceProvenance } from "../src/types.ts";

/**
 * WP-H3 (WPH2 INFO b) - migrasjon 301: `prov_*` på styringsjournalen (migrasjon 102) er UFORANDERLIGE etter opprettelse, bevist mot EKTE Postgres som app-rolle (NOSUPERUSER/NOBYPASSRLS).
 * Samme mønster som `finance_money_columns_immutable` (migrasjon 101): en BEFORE UPDATE-trigger gir `check_violation` (23514) for en endring av en proveniens-kolonne; andre kolonner (status ...) kan fortsatt oppdateres,
 * og en UPDATE som setter samme verdi igjen er tillatt. Gjelder alle fem tabellene, og også for en rad uten proveniens (NULL -> verdi er en endring).
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let service: GovernanceService;
const TENANT = "tenant-provimm";
const CLOCK = new Date("2026-12-16T10:00:00.000Z");
const PROV: GovernanceProvenance = { channel: "web", session_id: "sess-provimm", task_id: null, origin: "owner_direct" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-governance-provimm-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_gov_provimm LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_gov_provimm");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'T', 'business')`);
  await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ('person-creator', 'Creator')");
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_gov_provimm", password: "pw2" });
  service = new GovernanceService(appPool, { now: () => CLOCK });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

/** Kjører SQL som app-rolle i en tenant-transaksjon (RLS gjelder), og returnerer SQLSTATE + melding ved feil. */
async function asApp(sql: string, params: unknown[]): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'business', true)", [TENANT]);
    const res = await client.query(sql, params);
    await client.query("COMMIT");
    return { ok: true, rowCount: res.rowCount ?? 0 };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    const e = err as { code?: string; message?: string };
    return { ok: false, code: String(e.code), message: String(e.message) };
  } finally {
    client.release();
  }
}

const TABLES: ReadonlyArray<{ table: string; key: string; create: () => Promise<string>; status: string }> = [
  { table: "decision_log", key: "decision_id", status: "status = 'reversed'", create: async () => (await service.createDecision(TENANT, "business", { title: "T", rationale: "R", decision_maker: "owner" }, "person-creator", PROV)).decision_id },
  { table: "scenarios", key: "scenario_id", status: "status = 'archived'", create: async () => (await service.createScenario(TENANT, "business", { title: "T", assumptions: "A", projected_outcome: "P" }, "person-creator", PROV)).scenario_id },
  { table: "risks", key: "risk_id", status: "status = 'mitigating'", create: async () => (await service.createRisk(TENANT, "business", { title: "T", description: "D", severity: "low", probability: "low" }, "person-creator", PROV)).risk_id },
  { table: "goals", key: "goal_id", status: "status = 'achieved'", create: async () => (await service.createGoal(TENANT, "business", { title: "Mål" }, "person-creator", PROV)).goal_id },
  { table: "goal_key_results", key: "key_result_id", status: "progress_percent = 50", create: async () => {
    const g = await service.createGoal(TENANT, "business", { title: "Mål med KR" }, "person-creator", PROV);
    return (await service.addKeyResult(TENANT, "business", { goal_id: g.goal_id, title: "KR" }, PROV)).key_result_id;
  } }
];
const PROV_COLUMNS: ReadonlyArray<[string, unknown]> = [
  ["prov_channel", "telegram"], ["prov_session_id", "annen-sesjon"], ["prov_task_id", "task-9"], ["prov_origin", "model"], ["prov_recorded_at", "2020-01-01T00:00:00.000Z"]
];

describe("proveniens-kolonnene kan ikke endres etter opprettelse (alle fem tabeller, alle fem kolonner)", () => {
  for (const t of TABLES) {
    it(`${t.table}: hver prov_*-kolonne avvises med 23514 når appen prøver å endre den; raden er uendret`, async () => {
      const id = await t.create();
      for (const [col, value] of PROV_COLUMNS) {
        const res = await asApp(`UPDATE ${t.table} SET ${col} = $2 WHERE tenant_id = $1 AND ${t.key} = $3`, [TENANT, value, id]);
        expect(res.ok, `${t.table}.${col}`).toBe(false);
        if (!res.ok) {
          expect(res.code, `${t.table}.${col}`).toBe("23514");
          expect(res.message).toContain(`governance_provenance_column_immutable:${t.table}.${col}`);
        }
      }
      const { rows } = await adminPool.query(`SELECT prov_channel, prov_session_id, prov_task_id, prov_origin FROM ${t.table} WHERE ${t.key} = $1`, [id]);
      expect(rows[0]).toMatchObject({ prov_channel: "web", prov_session_id: "sess-provimm", prov_task_id: null, prov_origin: "owner_direct" });
    });

    it(`${t.table}: en vanlig tilstandsendring (ikke-proveniens) virker fortsatt, og en UPDATE som setter SAMME proveniens-verdi er tillatt`, async () => {
      const id = await t.create();
      const ok = await asApp(`UPDATE ${t.table} SET ${t.status} WHERE tenant_id = $1 AND ${t.key} = $2`, [TENANT, id]);
      expect(ok).toMatchObject({ ok: true, rowCount: 1 });
      const same = await asApp(`UPDATE ${t.table} SET prov_channel = 'web', prov_origin = 'owner_direct' WHERE tenant_id = $1 AND ${t.key} = $2`, [TENANT, id]);
      expect(same).toMatchObject({ ok: true, rowCount: 1 });
    });
  }

  it("en eldre rad uten proveniens (alle NULL) kan heller ikke få proveniens SENERE (NULL -> verdi er en endring)", async () => {
    await adminPool.query("INSERT INTO decision_log (decision_id, tenant_id, title, rationale, decision_maker) VALUES ('dec-legacy-imm', $1, 'eldre', 'R', 'owner')", [TENANT]);
    const res = await asApp("UPDATE decision_log SET prov_channel = 'web', prov_session_id = 's', prov_origin = 'unspecified', prov_recorded_at = now() WHERE tenant_id = $1 AND decision_id = 'dec-legacy-imm'", [TENANT]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("23514");
  });

  it("triggerfunksjonen har fast search_path (WP-SHADOW1) og er ikke SECURITY DEFINER", async () => {
    const { rows } = await adminPool.query("SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'governance_provenance_columns_immutable'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ prosecdef: false });
    expect((rows[0] as { proconfig: string[] }).proconfig).toContain("search_path=pg_catalog, public, pg_temp");
  });

  it("migrasjon 301 er idempotent (A-I4): en ny kjøring feiler ikke, etterlater nøyaktig ÉN trigger per tabell og samme vakt (funksjonen er fortsatt uten SECURITY DEFINER og med fast search_path)", async () => {
    const sql = await readFile(fileURLToPath(new URL("../../core/src/db/migrations/301_governance_provenance_immutable.sql", import.meta.url)), "utf8");
    const triggers = async (): Promise<Array<{ rel: string; n: number }>> => (await adminPool.query(
      `SELECT c.relname AS rel, count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname LIKE '%\\_prov\\_immutable' AND NOT t.tgisinternal GROUP BY c.relname ORDER BY c.relname`
    )).rows as Array<{ rel: string; n: number }>;
    const expected = ["decision_log", "goal_key_results", "goals", "risks", "scenarios"].map((rel) => ({ rel, n: 1 }));
    expect(await triggers()).toEqual(expected);
    await adminPool.query(sql); // andre gang
    await adminPool.query(sql); // og tredje
    expect(await triggers()).toEqual(expected);
    const fn = await adminPool.query("SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'governance_provenance_columns_immutable'");
    expect(fn.rows).toHaveLength(1);
    expect(fn.rows[0]).toMatchObject({ prosecdef: false });
    expect((fn.rows[0] as { proconfig: string[] }).proconfig).toContain("search_path=pg_catalog, public, pg_temp");
    // vakten virker fortsatt etter ny kjøring
    const id = (await service.createRisk(TENANT, "business", { title: "T", description: "D", severity: "low", probability: "low" }, "person-creator", PROV)).risk_id;
    const res = await asApp("UPDATE risks SET prov_origin = 'model' WHERE tenant_id = $1 AND risk_id = $2", [TENANT, id]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("23514");
  });
});
