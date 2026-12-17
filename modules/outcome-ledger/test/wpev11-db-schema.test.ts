import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedTenants, startLedgerDb, tryQuery, type DbFailure, type LedgerDb } from "./support/db.ts";
import { PERSON_A, PERSON_B, TENANT_A, TENANT_B } from "./support/fixtures.ts";
import { actionRow, base, decisionRow, experimentRow, mustInsert, observationRow, tryInsert, type Row } from "./support/raw.ts";

/**
 * WP-EV11 punkt 2: migrasjon 285 mot ekte Postgres 16 som appens rolle (NOSUPERUSER/NOBYPASSRLS) og som superbruker. Negative tester per barriere: tenant (org A/B inkl. WITH CHECK), rom, immutabilitet, statusen fremover, hver CHECK, hver FK,
 * trigger-kodene OL001-OL003, idempotensnøkkelen per rom og rettighetene (aldri TRUNCATE/REFERENCES/TRIGGER, kolonne-GRANT for status).
 */

let db: LedgerDb;
let app: pg.Client;
let admin: pg.Client;

/** Kjører `fn` i en transaksjon som ALLTID rulles tilbake (ingen tilstand lekker mellom tester). `spaces`/`tenant` settes bare for app-rollen. */
async function sandbox<T>(client: pg.ClientBase, fn: () => Promise<T>, scope: { tenant: string | null; spaces: string | null } = { tenant: null, spaces: null }): Promise<T> {
  await client.query("BEGIN");
  try {
    if (scope.tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [scope.tenant]);
    if (scope.spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [scope.spaces]);
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
}

const expectFailure = (failure: DbFailure | null, code: string, constraint?: string | readonly string[]): void => {
  expect(failure, "forventet en databasefeil").not.toBeNull();
  expect(failure?.code).toBe(code);
  if (constraint !== undefined) {
    const names = typeof constraint === "string" ? [constraint] : constraint;
    expect(names.some((n) => failure?.message.includes(n)), `${failure?.message} skulle nevne ${names.join(" eller ")}`).toBe(true);
  }
};

beforeAll(async () => {
  db = await startLedgerDb("ev11-schema");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  app = await db.connect("app");
  admin = await db.connect("admin");
}, 180_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await db?.stop();
});

describe("positiv kontroll", () => {
  it("en gyldig kjede (eksperiment, beslutning, handling, observasjon) kan settes inn som appens rolle, og recorded_at er DB-klokka", async () => {
    await sandbox(app, async () => {
      const e = await mustInsert(app, "outcome_ledger_experiments", experimentRow({ recorded_at: "2000-01-01T00:00:00Z", registered_at: "2026-03-01T00:00:00Z" }));
      const d = await mustInsert(app, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      await mustInsert(app, "outcome_ledger_actions", actionRow(d));
      await mustInsert(app, "outcome_ledger_observations", observationRow(d, e, "variant_b"));
      const stamped = await app.query<{ age: string; registered_ok: boolean }>("SELECT extract(epoch FROM (clock_timestamp() - recorded_at))::text AS age, registered_at = '2026-03-01T00:00:00Z' AS registered_ok FROM outcome_ledger_experiments WHERE id = $1", [e]);
      expect(Number(stamped.rows[0]?.age)).toBeLessThan(60);
      expect(Number(stamped.rows[0]?.age)).toBeGreaterThanOrEqual(0);
      expect(stamped.rows[0]?.registered_ok).toBe(true);
    }, { tenant: TENANT_A, spaces: "business" });
  });
});

describe("RLS: tenant og rom", () => {
  it("tenant B kan ikke skrive en rad for tenant A (WITH CHECK) og ikke lese A sine rader", async () => {
    // seed persistent (superbruker, omgår RLS) for lesetestene under
    const idA = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: "rls-a" }));
    const idB = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ ...base(TENANT_B), idempotency_key: "rls-b" }));
    await sandbox(app, async () => {
      expectFailure(await tryInsert(app, "outcome_ledger_experiments", experimentRow({ ...base(TENANT_A) })), "42501", "row-level security");
    }, { tenant: TENANT_B, spaces: "business" });
    await sandbox(app, async () => {
      const seen = await app.query<{ id: string }>("SELECT id FROM outcome_ledger_experiments");
      expect(seen.rows.map((r) => r.id)).toContain(idA);
      expect(seen.rows.map((r) => r.id)).not.toContain(idB);
    }, { tenant: TENANT_A, spaces: "business" });
    await sandbox(app, async () => {
      const seen = await app.query<{ id: string }>("SELECT id FROM outcome_ledger_experiments");
      expect(seen.rows.map((r) => r.id)).toContain(idB);
      expect(seen.rows.map((r) => r.id)).not.toContain(idA);
    }, { tenant: TENANT_B, spaces: "business" });
  });

  it("uten tenant-kontekst ser og skriver appens rolle ingenting; uten romkontekst heller ikke", async () => {
    await sandbox(app, async () => {
      expect((await app.query("SELECT id FROM outcome_ledger_experiments")).rowCount).toBe(0);
      expectFailure(await tryInsert(app, "outcome_ledger_experiments", experimentRow()), "42501");
    });
    await sandbox(app, async () => {
      expect((await app.query("SELECT id FROM outcome_ledger_experiments")).rowCount).toBe(0);
      expectFailure(await tryInsert(app, "outcome_ledger_experiments", experimentRow()), "42501");
    }, { tenant: TENANT_A, spaces: null });
    await sandbox(app, async () => {
      expect((await app.query("SELECT id FROM outcome_ledger_experiments")).rowCount).toBe(0);
    }, { tenant: TENANT_A, spaces: "" });
  });

  it("romregelen (RESTRICTIVE) skjuler og avviser andre rom enn det som er satt, for alle fire tabeller", async () => {
    const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: "space-e", ...base(TENANT_A, "business") }));
    const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ idempotency_key: "space-d", ...base(TENANT_A, "business") }));
    await mustInsert(admin, "outcome_ledger_actions", actionRow(d, { idempotency_key: "space-a" }));
    await mustInsert(admin, "outcome_ledger_observations", observationRow(d, null, null, { idempotency_key: "space-o" }));
    expect(e).toMatch(/^oex_/);
    await sandbox(app, async () => {
      for (const table of ["outcome_ledger_experiments", "outcome_ledger_decisions", "outcome_ledger_actions", "outcome_ledger_observations"]) {
        expect((await app.query(`SELECT id FROM ${table}`)).rowCount, table).toBe(0);
      }
      expectFailure(await tryInsert(app, "outcome_ledger_experiments", experimentRow({ ...base(TENANT_A, "business") })), "42501");
      // et annet rom enn det som er satt kan ikke skrives, selv om tenant stemmer
      expectFailure(await tryInsert(app, "outcome_ledger_decisions", decisionRow({ ...base(TENANT_A, "business") })), "42501");
    }, { tenant: TENANT_A, spaces: "project" });
    await sandbox(app, async () => {
      for (const table of ["outcome_ledger_experiments", "outcome_ledger_decisions", "outcome_ledger_actions", "outcome_ledger_observations"]) {
        expect(((await app.query(`SELECT id FROM ${table}`)).rowCount ?? 0) > 0, table).toBe(true);
      }
    }, { tenant: TENANT_A, spaces: "business" });
  });

  it("DELETE av en annen tenants rader treffer ingenting", async () => {
    const id = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ idempotency_key: "del-other", ...base(TENANT_A, "business") }));
    await sandbox(app, async () => {
      const r = await app.query("DELETE FROM outcome_ledger_decisions WHERE id = $1", [id]);
      expect(r.rowCount).toBe(0);
    }, { tenant: TENANT_B, spaces: "business" });
    expect((await admin.query("SELECT id FROM outcome_ledger_decisions WHERE id = $1", [id])).rowCount).toBe(1);
  });

  it("katalogen: RLS ER PÅ og FORCE for alle fire, med en tenant-policy (PERMISSIVE) og en rom-policy (RESTRICTIVE)", async () => {
    const t = await admin.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname LIKE 'outcome_ledger_%' AND relkind = 'r' ORDER BY relname");
    expect(t.rows.map((r) => r.relname)).toEqual(["outcome_ledger_actions", "outcome_ledger_decisions", "outcome_ledger_experiments", "outcome_ledger_observations"]);
    for (const r of t.rows) expect(r).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    const p = await admin.query<{ tablename: string; policyname: string; permissive: string; qual: string; with_check: string }>("SELECT tablename, policyname, permissive, qual, with_check FROM pg_policies WHERE tablename LIKE 'outcome_ledger_%' ORDER BY tablename, policyname");
    expect(p.rows).toHaveLength(8);
    for (const table of ["actions", "decisions", "experiments", "observations"]) {
      const rows = p.rows.filter((r) => r.tablename === `outcome_ledger_${table}`);
      expect(rows.map((r) => `${r.policyname}:${r.permissive}`)).toEqual([`outcome_ledger_${table}_space:RESTRICTIVE`, `outcome_ledger_${table}_tenant:PERMISSIVE`]);
      for (const r of rows) {
        expect(r.qual).toContain("jarvis.");
        expect(r.with_check).toContain("jarvis.");
      }
    }
  });
});

describe("immutabilitet og statusen fremover", () => {
  it("beslutninger, handlinger og observasjoner kan ikke endres: appens rolle har ikke UPDATE, og triggeren (OL001) stopper selv en superbruker", async () => {
    const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: "imm-e" }));
    const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ idempotency_key: "imm-d", experiment_id: e, arm: "variant_b" }));
    const a = await mustInsert(admin, "outcome_ledger_actions", actionRow(d, { idempotency_key: "imm-a" }));
    const o = await mustInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { idempotency_key: "imm-o" }));
    for (const [table, id, column, value] of [
      ["outcome_ledger_decisions", d, "strategy_key", "other"],
      ["outcome_ledger_actions", a, "status", "failed"],
      ["outcome_ledger_observations", o, "treatment_value", 999]
    ] as const) {
      await sandbox(app, async () => {
        expectFailure(await tryQuery(app, `UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [id, value]), "42501");
      }, { tenant: TENANT_A, spaces: "business" });
      await sandbox(admin, async () => {
        expectFailure(await tryQuery(admin, `UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [id, value]), "OL001", "outcome_ledger_immutable");
      });
    }
  });

  it("et eksperiment tåler bare statusendring: appens rolle kan ikke endre andre kolonner (kolonne-GRANT) og superbrukeren stoppes av triggeren (OL001)", async () => {
    const id = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: "imm-exp-cols" }));
    await sandbox(app, async () => {
      for (const column of ["min_sample_per_arm", "domain", "registered_at", "window_start", "idempotency_key", "tenant_id"]) {
        const value = column === "min_sample_per_arm" ? 50 : column === "registered_at" || column === "window_start" ? "2026-01-01T00:00:00Z" : column === "tenant_id" ? TENANT_B : "x";
        expectFailure(await tryQuery(app, `UPDATE outcome_ledger_experiments SET ${column} = $2 WHERE id = $1`, [id, value]), "42501");
      }
    }, { tenant: TENANT_A, spaces: "business" });
    await sandbox(admin, async () => {
      expectFailure(await tryQuery(admin, "UPDATE outcome_ledger_experiments SET min_sample_per_arm = 50 WHERE id = $1", [id]), "OL001", "bare statusendring");
      expectFailure(await tryQuery(admin, "UPDATE outcome_ledger_experiments SET recorded_at = '2000-01-01' WHERE id = $1", [id]), "OL001");
    });
  });

  it("status går bare fremover (OL002): registered -> running -> closed; tilbake, til samme og closed -> aborted avvises; status_changed_at er DB-klokka", async () => {
    const id = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: "status-fwd" }));
    await sandbox(app, async () => {
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'registered' WHERE id = $1", [id]), "OL002");
      const advanced = await app.query<{ age: string }>("UPDATE outcome_ledger_experiments SET status = 'running', status_changed_at = '2000-01-01T00:00:00Z' WHERE id = $1 RETURNING extract(epoch FROM (clock_timestamp() - status_changed_at))::text AS age", [id]);
      expect(Number(advanced.rows[0]?.age)).toBeLessThan(60);
      expect(Number(advanced.rows[0]?.age)).toBeGreaterThanOrEqual(0);
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'running' WHERE id = $1", [id]), "OL002");
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'registered' WHERE id = $1", [id]), "OL002");
      await app.query("UPDATE outcome_ledger_experiments SET status = 'closed' WHERE id = $1", [id]);
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'aborted' WHERE id = $1", [id]), "OL002");
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'running' WHERE id = $1", [id]), "OL002");
      // en ukjent status på et eksperiment som ikke er ferdig passerer statusvakten og stoppes av CHECK
      const fresh = await mustInsert(app, "outcome_ledger_experiments", experimentRow({ idempotency_key: "status-unknown" }));
      expectFailure(await tryQuery(app, "UPDATE outcome_ledger_experiments SET status = 'finished' WHERE id = $1", [fresh]), "23514", "outcome_ledger_experiments_status_ck");
    }, { tenant: TENANT_A, spaces: "business" });
  });

  it("TRUNCATE: appens rolle har ikke rettigheten, og triggeren stopper selv superbrukeren (OL001), for alle fire tabeller", async () => {
    for (const table of ["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions", "outcome_ledger_experiments"]) {
      await sandbox(app, async () => {
        expectFailure(await tryQuery(app, `TRUNCATE ${table} CASCADE`), "42501");
      }, { tenant: TENANT_A, spaces: "business" });
      await sandbox(admin, async () => {
        expectFailure(await tryQuery(admin, `TRUNCATE ${table} CASCADE`), "OL001", "outcome_ledger_immutable");
      });
    }
  });

  it("rettighetene: SELECT/INSERT/DELETE, kolonne-UPDATE bare på status, aldri TRUNCATE/REFERENCES/TRIGGER; fremmede roller har ingenting", async () => {
    await admin.query("DROP ROLE IF EXISTS ev11_stranger");
    await admin.query("CREATE ROLE ev11_stranger NOLOGIN");
    const priv = async (role: string, table: string, p: string): Promise<boolean> => (await admin.query<{ ok: boolean }>("SELECT has_table_privilege($1, $2, $3) AS ok", [role, table, p])).rows[0]?.ok === true;
    for (const table of ["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions", "outcome_ledger_experiments"]) {
      for (const p of ["SELECT", "INSERT", "DELETE"]) expect(await priv("jarvis_ev11", table, p), `${table} ${p}`).toBe(true);
      for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await priv("jarvis_ev11", table, p), `${table} ${p}`).toBe(false);
      for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await priv("ev11_stranger", table, p), `${table} ${p} (fremmed)`).toBe(false);
    }
    for (const table of ["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions"]) expect(await priv("jarvis_ev11", table, "UPDATE"), `${table} UPDATE`).toBe(false);
    const col = async (column: string): Promise<boolean> => (await admin.query<{ ok: boolean }>("SELECT has_column_privilege('jarvis_ev11', 'outcome_ledger_experiments', $1, 'UPDATE') AS ok", [column])).rows[0]?.ok === true;
    expect(await col("status")).toBe(true);
    expect(await col("status_changed_at")).toBe(true);
    for (const column of ["min_sample_per_arm", "domain", "registered_at", "recorded_at", "tenant_id", "id", "treatment_arm_keys"]) expect(await col(column), column).toBe(false);
    await admin.query("DROP ROLE ev11_stranger");
  });
});

describe("hver CHECK avvises med sin egen begrensning (SQLSTATE 23514)", () => {
  type Case = readonly [label: string, over: Row, constraint: string | readonly string[]];

  it("eksperimenter", async () => {
    const DAY = 86_400_000;
    const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
    const cases: Case[] = [
      ["id", { id: "x_1" }, "outcome_ledger_experiments_id_ck"],
      ["rom", { memory_space_id: "health" }, "outcome_ledger_experiments_space_ck"],
      ["rom guest", { memory_space_id: "guest" }, "outcome_ledger_experiments_space_ck"],
      ["aktør", { actor_person_id: "a b" }, "outcome_ledger_experiments_actor_ck"],
      ["kilde", { source: "Bad Source" }, "outcome_ledger_experiments_source_ck"],
      ["task", { task_id: "t t" }, "outcome_ledger_experiments_task_ck"],
      ["økt", { session_id: "" }, "outcome_ledger_experiments_session_ck"],
      ["idempotensnøkkel", { idempotency_key: "" }, "outcome_ledger_experiments_idem_ck"],
      ["digest", { content_digest: "zz" }, "outcome_ledger_experiments_digest_ck"],
      ["domene", { domain: "finance" }, "outcome_ledger_experiments_domain_ck"],
      ["metode none", { method: "none" }, "outcome_ledger_experiments_method_ck"],
      ["kontrollarm", { control_arm_key: "Bad Arm" }, "outcome_ledger_experiments_control_arm_ck"],
      ["ingen behandlingsarm", { treatment_arm_keys: [] }, "outcome_ledger_experiments_arms_ck"],
      ["doble behandlingsarmer", { treatment_arm_keys: ["variant_b", "variant_b"] }, "outcome_ledger_experiments_arms_ck"],
      ["kontroll er behandling", { treatment_arm_keys: ["control"] }, "outcome_ledger_experiments_arms_ck"],
      ["ni armer", { treatment_arm_keys: Array.from({ length: 9 }, (_, i) => `arm_${i}`) }, "outcome_ledger_experiments_arms_ck"],
      ["ugyldig armslug", { treatment_arm_keys: ["Variant B"] }, "outcome_ledger_experiments_arms_ck"],
      ["null i armlisten", { treatment_arm_keys: ["variant_b", null] }, "outcome_ledger_experiments_arms_ck"],
      ["andel 0", { control_share_bp: 0 }, "outcome_ledger_experiments_share_ck"],
      ["andel 10000", { control_share_bp: 10000 }, "outcome_ledger_experiments_share_ck"],
      ["minste utvalg 0", { min_sample_per_arm: 0 }, "outcome_ledger_experiments_min_sample_ck"],
      ["minste utvalg 1", { min_sample_per_arm: 1 }, "outcome_ledger_experiments_min_sample_ck"],
      ["minste utvalg 29 (rett under gulvet)", { min_sample_per_arm: 29 }, "outcome_ledger_experiments_min_sample_ck"],
      ["minste utvalg over tak", { min_sample_per_arm: 1_000_000_001 }, "outcome_ledger_experiments_min_sample_ck"],
      ["metrikknøkkel", { primary_metric_key: "CTR" }, "outcome_ledger_experiments_metric_ck"],
      ["metrikkslag", { primary_metric_kind: "median" }, "outcome_ledger_experiments_metric_kind_ck"],
      ["retning", { expected_direction: "sideways" }, "outcome_ledger_experiments_direction_ck"],
      ["vindu bakover", { window_end: "2026-03-01T00:00:00Z" }, "outcome_ledger_experiments_window_ck"],
      ["vindu null langt", { window_end: "2026-03-02T00:00:00Z" }, "outcome_ledger_experiments_window_ck"],
      ["vindu over 366 døgn (F-A4)", { window_end: "2027-03-04T00:00:00Z" }, "outcome_ledger_experiments_window_span_ck"],
      ["vindu 366 døgn og ett sekund (F-A4)", { window_end: "2027-03-03T00:00:01Z" }, "outcome_ledger_experiments_window_span_ck"],
      ["registrert i fremtiden", { registered_at: "2999-01-01T00:00:00Z" }, "outcome_ledger_experiments_registered_ck"],
      // F-A5: bakdateringsgulvet (4016 døgn før lagringen) og holdout som holder tilbake et mindretall
      ["registrert i år 1999", { registered_at: "1999-01-01T00:00:00Z" }, "outcome_ledger_experiments_registered_floor_ck"],
      ["registrert 4016 døgn og ett minutt før lagringen", { registered_at: ago(4016 * DAY + 60_000) }, "outcome_ledger_experiments_registered_floor_ck"],
      ["holdout med kontrollandel 5001", { method: "holdout", control_share_bp: 5001 }, "outcome_ledger_experiments_holdout_share_ck"],
      ["holdout med kontrollandel 9999", { method: "holdout", control_share_bp: 9999 }, "outcome_ledger_experiments_holdout_share_ck"],
      ["status", { status: "finished" }, "outcome_ledger_experiments_status_ck"]
    ];
    await sandbox(admin, async () => {
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow())).toBeNull();
      // grensene som SKAL slippe inn: gulvet (30) og taket
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ min_sample_per_arm: 30 })), "gulvet er inklusivt").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ min_sample_per_arm: 1_000_000_000 })), "taket er inklusivt").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ window_end: "2027-03-03T00:00:00Z" })), "366 døgn er innenfor (inklusivt)").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ registered_at: ago(4016 * DAY - 60_000) })), "4016 døgn minus ett minutt bakover er innenfor gulvet").toBeNull();
      for (const share of [1, 2500, 5000]) expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ method: "holdout", control_share_bp: share })), `holdout ${share}`).toBeNull();
      for (const [method, share] of [["ab_test", 1], ["ab_test", 9999], ["control_period", 9999]] as const) expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ method, control_share_bp: share })), `${method} ${share}`).toBeNull();
      for (const [label, over, constraint] of cases) {
        const failure = await tryInsert(admin, "outcome_ledger_experiments", experimentRow(over));
        expect({ label, code: failure?.code }).toEqual({ label, code: "23514" });
        expectFailure(failure, "23514", constraint);
      }
    });
  });

  it("beslutninger", async () => {
    const ahead = (ms: number): string => new Date(Date.now() + ms).toISOString();
    const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
    const DAY = 86_400_000;
    const cases: Case[] = [
      ["id", { id: "oex_1" }, "outcome_ledger_decisions_id_ck"],
      ["rom", { memory_space_id: "health" }, "outcome_ledger_decisions_space_ck"],
      ["aktør", { actor_person_id: "" }, "outcome_ledger_decisions_actor_ck"],
      ["kilde", { source: "X" }, "outcome_ledger_decisions_source_ck"],
      ["task", { task_id: "a b" }, "outcome_ledger_decisions_task_ck"],
      ["økt", { session_id: "a b" }, "outcome_ledger_decisions_session_ck"],
      ["idempotensnøkkel", { idempotency_key: "a b" }, "outcome_ledger_decisions_idem_ck"],
      ["digest", { content_digest: "A".repeat(64) }, "outcome_ledger_decisions_digest_ck"],
      ["domene", { domain: "finance" }, "outcome_ledger_decisions_domain_ck"],
      ["beslutningsslag", { decision_kind: "Fri Tekst" }, "outcome_ledger_decisions_kind_ck"],
      ["strategi", { strategy_key: "1abc" }, "outcome_ledger_decisions_strategy_ck"],
      ["emnetype", { subject_kind: "Campaign Name" }, "outcome_ledger_decisions_subject_kind_ck"],
      ["emne-id", { subject_id: "kampanje navn" }, "outcome_ledger_decisions_subject_id_ck"],
      ["risikoklasse", { risk_class: "E" }, "outcome_ledger_decisions_risk_ck"],
      ["forventet metrikk", { expected_metric_key: "CTR" }, "outcome_ledger_decisions_metric_ck"],
      ["forventet retning", { expected_direction: "flat" }, "outcome_ledger_decisions_direction_ck"],
      ["vindu 0 dager", { expected_window_days: 0 }, "outcome_ledger_decisions_window_ck"],
      ["vindu 367 dager", { expected_window_days: 367 }, "outcome_ledger_decisions_window_ck"],
      ["arm uten eksperiment", { arm: "variant_b" }, "outcome_ledger_decisions_arm_ck"],
      ["datert i fremtiden", { decided_at: "2999-01-01T00:00:00Z" }, "outcome_ledger_decisions_decided_ck"],
      // Toleransen mot klokkeavvik er fem minutter, ikke timer eller år: hvert trinn over den avvises.
      ["datert 10 minutter frem", { decided_at: ahead(600_000) }, "outcome_ledger_decisions_decided_ck"],
      ["datert 1 time frem", { decided_at: ahead(3_600_000) }, "outcome_ledger_decisions_decided_ck"],
      ["datert 1 døgn frem", { decided_at: ahead(86_400_000) }, "outcome_ledger_decisions_decided_ck"],
      ["datert 1 år frem", { decided_at: ahead(366 * 86_400_000) }, "outcome_ledger_decisions_decided_ck"],
      // F-A5: etterregistrering er tillatt, men ikke lenger tilbake enn 4016 døgn før lagringen (høyeste oppbevaring + høyeste vindu)
      ["datert i år 1999", { decided_at: "1999-01-01T00:00:00Z" }, "outcome_ledger_decisions_decided_floor_ck"],
      ["datert 4016 døgn og ett minutt bakover", { decided_at: ago(4016 * DAY + 60_000) }, "outcome_ledger_decisions_decided_floor_ck"]
    ];
    await sandbox(admin, async () => {
      expect(await tryInsert(admin, "outcome_ledger_decisions", decisionRow())).toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ decided_at: ahead(120_000) })), "to minutter frem er innenfor klokketoleransen").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ decided_at: ago(4016 * DAY - 60_000) })), "bakover i tid er tillatt (etterregistrering) helt til gulvet, 4016 døgn minus ett minutt").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ decided_at: ago(365 * DAY) })), "ett år bakover").toBeNull();
      for (const [label, over, constraint] of cases) {
        const failure = await tryInsert(admin, "outcome_ledger_decisions", decisionRow(over));
        expect({ label, code: failure?.code }).toEqual({ label, code: "23514" });
        expectFailure(failure, "23514", constraint);
      }
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e })), "23514", "outcome_ledger_decisions_arm_ck");
    });
  });

  it("handlinger", async () => {
    await sandbox(admin, async () => {
      const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow());
      expect(await tryInsert(admin, "outcome_ledger_actions", actionRow(d))).toBeNull();
      const cases: Case[] = [
        ["id", { id: "oac_1" }, "outcome_ledger_actions_id_ck"],
        ["rom", { memory_space_id: "guest" }, "outcome_ledger_actions_space_ck"],
        ["aktør", { actor_person_id: "a b" }, "outcome_ledger_actions_actor_ck"],
        ["kilde", { source: "X" }, "outcome_ledger_actions_source_ck"],
        ["task", { task_id: "a b" }, "outcome_ledger_actions_task_ck"],
        ["økt", { session_id: "a b" }, "outcome_ledger_actions_session_ck"],
        ["idempotensnøkkel", { idempotency_key: "a b" }, "outcome_ledger_actions_idem_ck"],
        ["digest", { content_digest: "1" }, "outcome_ledger_actions_digest_ck"],
        ["beslutnings-id", { decision_id: "odc_1" }, "outcome_ledger_actions_decision_ck"],
        ["peker-slag (fritekst)", { action_ref_kind: "free_text" }, "outcome_ledger_actions_ref_kind_ck"],
        ["peker-id", { action_ref_id: "med mellomrom" }, "outcome_ledger_actions_ref_id_ck"],
        ["status", { status: "done" }, "outcome_ledger_actions_status_ck"]
      ];
      for (const [label, over, constraint] of cases) {
        const failure = await tryInsert(admin, "outcome_ledger_actions", actionRow(d, over));
        expect({ label, code: failure?.code }).toEqual({ label, code: "23514" });
        expectFailure(failure, "23514", constraint);
      }
    });
  });

  it("observasjoner", async () => {
    const ahead = (ms: number): string => new Date(Date.now() + ms).toISOString();
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      const plain = await mustInsert(admin, "outcome_ledger_decisions", decisionRow());
      expect(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b"))).toBeNull();
      const controlled = (over: Row): Row => observationRow(d, e, "variant_b", over);
      // vinduene som SKAL slippe inn: et vindu som akkurat er over (ett sekund siden) og 366 døgn (inklusivt)
      expect(await tryInsert(admin, "outcome_ledger_observations", controlled({ window_start: ahead(-1000 - 7 * 86_400_000), window_end: ahead(-1000) })), "et vindu som nettopp er over").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_observations", controlled({ window_start: "2025-03-08T00:00:00Z", window_end: "2026-03-09T00:00:00Z" })), "366 døgn er innenfor (inklusivt)").toBeNull();
      const uncontrolled = (over: Row): Row => observationRow(plain, null, null, over);
      const cases: ReadonlyArray<readonly [string, Row, string | readonly string[]]> = [
        ["id", controlled({ id: "oob_1" }), "outcome_ledger_observations_id_ck"],
        ["rom", controlled({ memory_space_id: "health" }), "outcome_ledger_observations_space_ck"],
        ["aktør", controlled({ actor_person_id: "a b" }), "outcome_ledger_observations_actor_ck"],
        ["kilde", controlled({ source: "X" }), "outcome_ledger_observations_source_ck"],
        ["task", controlled({ task_id: "a b" }), "outcome_ledger_observations_task_ck"],
        ["økt", controlled({ session_id: "a b" }), "outcome_ledger_observations_session_ck"],
        ["idempotensnøkkel", controlled({ idempotency_key: "a b" }), "outcome_ledger_observations_idem_ck"],
        ["digest", controlled({ content_digest: "1" }), "outcome_ledger_observations_digest_ck"],
        ["beslutnings-id", controlled({ decision_id: "odc_1" }), "outcome_ledger_observations_decision_ck"],
        ["metrikknøkkel", controlled({ metric_key: "CTR" }), "outcome_ledger_observations_metric_ck"],
        ["metrikkslag", controlled({ metric_kind: "median" }), "outcome_ledger_observations_metric_kind_ck"],
        ["negativt n", controlled({ treatment_n: -1 }), ["outcome_ledger_observations_n_ck", "outcome_ledger_observations_proportion_ck"]],
        ["negativt kontroll-n", controlled({ control_n: -1 }), ["outcome_ledger_observations_n_ck", "outcome_ledger_observations_proportion_ck"]],
        ["NaN i snitt", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, treatment_value: Number.NaN }), "outcome_ledger_observations_finite_ck"],
        ["uendelig i snitt", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, control_value: Number.POSITIVE_INFINITY }), "outcome_ledger_observations_finite_ck"],
        ["negativt standardavvik", controlled({ metric_kind: "mean", treatment_spread: -1, control_spread: 1 }), "outcome_ledger_observations_finite_ck"],
        ["uendelig standardavvik", controlled({ metric_kind: "mean", treatment_spread: Number.POSITIVE_INFINITY, control_spread: 1 }), "outcome_ledger_observations_finite_ck"],
        // Hver av de åtte tallkolonnene og begge grensene: en `<=` i stedet for `<` mot uendelig (eller `>=` mot minus uendelig) ville sluppet disse inn.
        ["uendelig behandlingsverdi", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, treatment_value: Number.POSITIVE_INFINITY }), "outcome_ledger_observations_finite_ck"],
        ["minus uendelig behandlingsverdi", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, treatment_value: Number.NEGATIVE_INFINITY }), "outcome_ledger_observations_finite_ck"],
        ["minus uendelig kontrollverdi", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, control_value: Number.NEGATIVE_INFINITY }), "outcome_ledger_observations_finite_ck"],
        ["NaN i kontrollverdi", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: 1, control_value: Number.NaN }), "outcome_ledger_observations_finite_ck"],
        ["NaN i standardavvik", controlled({ metric_kind: "mean", treatment_spread: Number.NaN, control_spread: 1 }), "outcome_ledger_observations_finite_ck"],
        ["NaN i kontrollens standardavvik", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: Number.NaN }), "outcome_ledger_observations_finite_ck"],
        ["uendelig kontrollstandardavvik", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: Number.POSITIVE_INFINITY }), "outcome_ledger_observations_finite_ck"],
        ["negativt kontrollstandardavvik", controlled({ metric_kind: "mean", treatment_spread: 1, control_spread: -1 }), "outcome_ledger_observations_finite_ck"],
        ["kontroll-n uten verdi", controlled({ control_value: null }), "outcome_ledger_observations_control_shape_ck"],
        ["kontrollverdi uten n", controlled({ control_n: null }), ["outcome_ledger_observations_control_shape_ck", "outcome_ledger_observations_confidence_floor_ck"]],
        ["kontrollverdi uten n (lav tillit)", controlled({ control_n: null, causal_confidence: "low" }), "outcome_ledger_observations_control_shape_ck"],
        ["andel: treff over n", controlled({ treatment_value: 1001 }), "outcome_ledger_observations_proportion_ck"],
        ["andel: ikke heltall", controlled({ treatment_value: 12.5 }), "outcome_ledger_observations_proportion_ck"],
        ["andel: negativ", controlled({ treatment_value: -1 }), "outcome_ledger_observations_proportion_ck"],
        ["andel: med standardavvik", controlled({ treatment_spread: 1 }), "outcome_ledger_observations_proportion_ck"],
        ["andel: kontroll over n", controlled({ control_value: 1001 }), "outcome_ledger_observations_proportion_ck"],
        ["snitt uten standardavvik", controlled({ metric_kind: "mean", treatment_value: 2.5, control_value: 2 }), "outcome_ledger_observations_mean_ck"],
        ["snitt: kontroll uten standardavvik", controlled({ metric_kind: "mean", treatment_spread: 1, treatment_value: 2.5, control_value: 2 }), "outcome_ledger_observations_mean_ck"],
        ["forholdstall negativt", controlled({ metric_kind: "ratio_of_sums", treatment_value: -0.5, control_value: 0.4 }), "outcome_ledger_observations_ratio_ck"],
        ["forholdstall med standardavvik", controlled({ metric_kind: "ratio_of_sums", treatment_value: 0.5, control_value: 0.4, treatment_spread: 1 }), "outcome_ledger_observations_ratio_ck"],
        ["vindu bakover", controlled({ window_end: "2026-03-01T00:00:00Z" }), "outcome_ledger_observations_window_ck"],
        // F-A4: et målevindu som ikke er over når raden lagres er ikke en måling (og et vindu over 366 døgn er ikke ett vindu)
        ["vindu som slutter om en time", controlled({ window_end: ahead(3_600_000) }), "outcome_ledger_observations_window_recorded_ck"],
        ["vindu som slutter om ett minutt", controlled({ window_end: ahead(60_000) }), "outcome_ledger_observations_window_recorded_ck"],
        ["vindu 400 døgn frem i tid", controlled({ window_start: ahead(400 * 86_400_000), window_end: ahead(401 * 86_400_000) }), "outcome_ledger_observations_window_recorded_ck"],
        ["vindu over 366 døgn", controlled({ window_start: "2025-01-01T00:00:00Z", window_end: "2026-03-09T00:00:00Z" }), "outcome_ledger_observations_window_span_ck"],
        ["vindu 366 døgn og ett sekund", controlled({ window_start: "2025-03-07T23:59:59Z", window_end: "2026-03-09T00:00:00Z" }), "outcome_ledger_observations_window_span_ck"],
        ["målekilde-slag", controlled({ measurement_source_kind: "Fri Tekst" }), "outcome_ledger_observations_source_kind_ck"],
        ["målekilde-id", controlled({ measurement_source_id: "a b" }), "outcome_ledger_observations_source_id_ck"],
        ["målekilde model_verified", controlled({ source_trust: "model_verified", causal_confidence: "low" }), "outcome_ledger_observations_trust_ck"],
        ["målekilde llm", controlled({ source_trust: "llm_judged", causal_confidence: "low" }), "outcome_ledger_observations_trust_ck"],
        // F-A5: eierens inngang er aldri maskinavgjort (beltet til skriveportens binding): tillit og verifikator er eierens
        ["eierens inngang med maskinavgjort tillit", controlled({ source: "owner_confirmed_entry", causal_confidence: "low" }), "outcome_ledger_observations_owner_source_ck"],
        ["eierens inngang med eierbekreftet tillit og regel som verifikator", controlled({ source: "owner_confirmed_entry", source_trust: "owner_confirmed", verifier_kind: "rule", causal_confidence: "low" }), "outcome_ledger_observations_owner_source_ck"],
        ["eierens inngang med maskinavgjort tillit og eier som verifikator", controlled({ source: "owner_confirmed_entry", source_trust: "deterministic", verifier_kind: "owner", causal_confidence: "low" }), "outcome_ledger_observations_owner_source_ck"],
        ["verifikator", controlled({ verifier_kind: "llm" }), "outcome_ledger_observations_verifier_ck"],
        ["verifikator-ref", controlled({ verifier_ref: "a b" }), "outcome_ledger_observations_verifier_ck"],
        ["utfallstilstand", controlled({ outcome_state: "DONE" }), "outcome_ledger_observations_state_ck"],
        ["datakvalitet", controlled({ data_quality: "great", causal_confidence: "low" }), "outcome_ledger_observations_quality_ck"],
        ["ukjent konfunder", controlled({ confounders: ["weather"] }), "outcome_ledger_observations_confounders_ck"],
        ["doble konfundere", controlled({ confounders: ["seasonality", "seasonality"] }), "outcome_ledger_observations_confounders_ck"],
        ["ni konfundere", controlled({ confounders: ["seasonality", "concurrent_change", "traffic_mix_shift", "budget_change", "tracking_change", "external_event", "novelty_effect", "selection_bias", "data_gap"] }), "outcome_ledger_observations_confounders_ck"],
        ["metode", uncontrolled({ method: "magic", causal_confidence: "low" }), "outcome_ledger_observations_method_ck"],
        ["tillit", controlled({ causal_confidence: "certain" }), "outcome_ledger_observations_confidence_ck"],
        ["ukontrollert metode med høy tillit", uncontrolled({ causal_confidence: "high" }), ["outcome_ledger_observations_uncontrolled_ck", "outcome_ledger_observations_confidence_floor_ck"]],
        ["control_period med medium tillit", uncontrolled({ method: "control_period", causal_confidence: "medium" }), ["outcome_ledger_observations_uncontrolled_ck", "outcome_ledger_observations_confidence_floor_ck"]],
        ["kontrollert metode uten eksperiment", uncontrolled({ method: "ab_test", causal_confidence: "low" }), "outcome_ledger_observations_controlled_design_ck"],
        ["holdout uten eksperiment", uncontrolled({ method: "holdout", causal_confidence: "low" }), "outcome_ledger_observations_controlled_design_ck"],
        ["høy tillit med eierbekreftet kilde", controlled({ source_trust: "owner_confirmed", verifier_kind: "owner" }), "outcome_ledger_observations_confidence_floor_ck"],
        ["medium tillit med degradert kvalitet", controlled({ causal_confidence: "medium", data_quality: "degraded" }), "outcome_ledger_observations_confidence_floor_ck"],
        ["høy tillit uten kontrollarm", controlled({ control_n: null, control_value: null }), "outcome_ledger_observations_confidence_floor_ck"],
        ["erstatter seg selv", controlled({ id: "oob_00000000000000000000000000009999", supersedes: "oob_00000000000000000000000000009999" }), "outcome_ledger_observations_supersedes_ck"],
        ["erstatter med feil format", controlled({ supersedes: "obs-1" }), "outcome_ledger_observations_supersedes_ck"]
      ];
      for (const [label, row, constraint] of cases) {
        const failure = await tryInsert(admin, "outcome_ledger_observations", row);
        expect({ label, code: failure?.code }).toEqual({ label, code: "23514" });
        expectFailure(failure, "23514", constraint);
      }
      // Kildens tillit: KUN de to tillatte verdiene slipper inn. Alt annet (også navn fra andre vokabularer og skrivefeil) avvises av trust_ck selv, ikke av en annen barriere (lav tillit holder floor_ck utenfor).
      for (const trust of ["model_inferred", "model_verified", "llm_judged", "trusted", "internal", "untrusted", "unverified", "self_reported", "Deterministic", "deterministic ", ""]) {
        const failure = await tryInsert(admin, "outcome_ledger_observations", controlled({ source_trust: trust, causal_confidence: "low" }));
        expect({ trust, code: failure?.code }).toEqual({ trust, code: "23514" });
        expectFailure(failure, "23514", "outcome_ledger_observations_trust_ck");
      }
      for (const trust of ["deterministic", "owner_confirmed"]) {
        expect(await tryInsert(admin, "outcome_ledger_observations", controlled({ source_trust: trust, verifier_kind: trust === "owner_confirmed" ? "owner" : "rule", causal_confidence: "low" })), trust).toBeNull();
      }
      // F-A5: vekst-projektoren beholder alle kombinasjonene (uendret kapabilitet), og eierens inngang slipper inn med eierens tillit og verifikator
      for (const [trust, verifier] of [["deterministic", "rule"], ["owner_confirmed", "owner"], ["owner_confirmed", "rule"], ["deterministic", "owner"]] as const) {
        expect(await tryInsert(admin, "outcome_ledger_observations", controlled({ source_trust: trust, verifier_kind: verifier, causal_confidence: "low" })), `projektor ${trust}/${verifier}`).toBeNull();
      }
      expect(await tryInsert(admin, "outcome_ledger_observations", controlled({ source: "owner_confirmed_entry", source_trust: "owner_confirmed", verifier_kind: "owner", causal_confidence: "low" })), "eierens inngang med eierens tillit").toBeNull();
      // Gyldige tall på grensene slipper inn (de negative testene over er ikke bare avvist fordi alt avvises): null og store endelige verdier, og et snitt uten kontrollarm.
      for (const [label, row] of [
        ["snitt med null-verdier", controlled({ metric_kind: "mean", treatment_spread: 0, control_spread: 0, treatment_value: 0, control_value: 0 })],
        ["snitt med negative og store endelige verdier", controlled({ metric_kind: "mean", treatment_spread: 1e300, control_spread: 1e-300, treatment_value: -1e300, control_value: 1e300 })]
      ] as const) {
        expect(await tryInsert(admin, "outcome_ledger_observations", { ...row, causal_confidence: "low" }), label).toBeNull();
      }
    });
  });

  it("vindus-CHECK-ene (F-A4) er pinnet: grensen `window_end <= recorded_at` kan ikke observeres via rader (recorded_at er DB-klokka), og spennet er 366 døgn inklusivt for begge tabellene", async () => {
    const defs = await admin.query<{ conname: string; def: string }>(
      "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('outcome_ledger_observations_window_recorded_ck', 'outcome_ledger_observations_window_span_ck', 'outcome_ledger_experiments_window_span_ck')"
    );
    const byName = new Map(defs.rows.map((r) => [r.conname, r.def.replace(/[()\s]+/g, " ").trim()]));
    expect(byName.get("outcome_ledger_observations_window_recorded_ck")).toBe("CHECK window_end <= recorded_at");
    expect(byName.get("outcome_ledger_observations_window_span_ck")).toBe("CHECK window_end - window_start <= '366 days'::interval");
    expect(byName.get("outcome_ledger_experiments_window_span_ck")).toBe("CHECK window_end - window_start <= '366 days'::interval");
  });

  it("et eksperiment fra en annen kilde enn vekst-projektoren er registrert når det lagres (F-A5): en oppgitt registered_at overstyres av stempelet, projektoren beholder kildens eget tidspunkt, og uten triggerne avviser CHECK-en en forskjell", async () => {
    await sandbox(admin, async () => {
      const owner = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ source: "owner_confirmed_entry", registered_at: "2026-03-01T00:00:00Z" }));
      const stamped = await admin.query<{ same: boolean; recent: boolean }>("SELECT registered_at = recorded_at AS same, registered_at > now() - interval '1 minute' AS recent FROM outcome_ledger_experiments WHERE id = $1", [owner]);
      expect(stamped.rows[0]).toEqual({ same: true, recent: true });
      const projector = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ registered_at: "2026-03-01T00:00:00Z" }));
      const kept = await admin.query<{ kept: boolean }>("SELECT registered_at = '2026-03-01T00:00:00Z' AS kept FROM outcome_ledger_experiments WHERE id = $1", [projector]);
      expect(kept.rows[0]?.kept).toBe(true);
      // uten triggerne (replica-modus: siste skanse) er det CHECK-en som holder
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      expectFailure(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ source: "owner_confirmed_entry", registered_at: "2026-03-01T00:00:00Z" })), "23514", "outcome_ledger_experiments_registered_source_ck");
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ source: "owner_confirmed_entry" })), "uten oppgitt registered_at er begge DB-klokka").toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ registered_at: "2026-03-01T00:00:00Z" })), "projektoren kan oppgi kildens eget tidspunkt også her").toBeNull();
    });
  });

  it("F-A5-CHECK-ene er pinnet (definisjonene kan ikke observeres fullt via rader): holdout-andel, bakdateringsgulv (4016 døgn), kildebindingen og eierens tillit", async () => {
    const names = ["outcome_ledger_experiments_holdout_share_ck", "outcome_ledger_experiments_registered_floor_ck", "outcome_ledger_experiments_registered_source_ck", "outcome_ledger_decisions_decided_floor_ck", "outcome_ledger_observations_owner_source_ck"];
    const defs = await admin.query<{ conname: string; def: string }>("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ANY ($1::text[])", [names]);
    const byName = new Map(defs.rows.map((r) => [r.conname, r.def.replace(/[()\s]+/g, " ").trim()]));
    expect([...byName.keys()].sort()).toEqual([...names].sort());
    expect(byName.get("outcome_ledger_experiments_holdout_share_ck")).toBe("CHECK method <> 'holdout'::text OR control_share_bp <= 5000");
    expect(byName.get("outcome_ledger_experiments_registered_floor_ck")).toBe("CHECK recorded_at - registered_at <= '4016 days'::interval");
    expect(byName.get("outcome_ledger_experiments_registered_source_ck")).toBe("CHECK source = 'growth_experiment_projector'::text OR registered_at = recorded_at");
    expect(byName.get("outcome_ledger_decisions_decided_floor_ck")).toBe("CHECK recorded_at - decided_at <= '4016 days'::interval");
    expect(byName.get("outcome_ledger_observations_owner_source_ck")).toBe("CHECK source <> 'owner_confirmed_entry'::text OR source_trust = 'owner_confirmed'::text AND verifier_kind = 'owner'::text");
  });

  it("uncontrolled_ck er en BEVISST dobbeltsikring av confidence_floor_ck (samme radmengde): en svekkelse kan ikke observeres via rader, så definisjonene er pinnet", async () => {
    const defs = await admin.query<{ conname: string; def: string }>(
      "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'outcome_ledger_observations'::regclass AND conname IN ('outcome_ledger_observations_uncontrolled_ck', 'outcome_ledger_observations_confidence_floor_ck')"
    );
    const byName = new Map(defs.rows.map((r) => [r.conname, r.def]));
    const tokens = (name: string): string[] => [...(byName.get(name) ?? "").matchAll(/'([^']+)'::text/g)].map((m) => m[1] as string).sort();
    expect(tokens("outcome_ledger_observations_uncontrolled_ck")).toEqual(["ab_test", "holdout", "low", "none"]);
    expect(tokens("outcome_ledger_observations_confidence_floor_ck")).toEqual(["ab_test", "deterministic", "high", "holdout", "medium", "ok"]);
    // Entailment: ingen rad som bryter uncontrolled_ck slipper gjennom floor_ck. Hver ukontrollert metode × hver tillit over `low` avvises, og navnet som rapporteres er det alfabetisk første (floor_ck).
    await sandbox(admin, async () => {
      const plain = await mustInsert(admin, "outcome_ledger_decisions", decisionRow());
      for (const method of ["control_period", "none"]) {
        for (const confidence of ["medium", "high"]) {
          const failure = await tryInsert(admin, "outcome_ledger_observations", observationRow(plain, null, null, { method, causal_confidence: confidence }));
          expect({ method, confidence, code: failure?.code }).toEqual({ method, confidence, code: "23514" });
          expectFailure(failure, "23514", "outcome_ledger_observations_confidence_floor_ck");
        }
      }
    });
  });

  it("arm og eksperiment kommer sammen (design_ck/arm_ck) også når triggerne er av (replica-modus: siste skanse)", async () => {
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      const plain = await mustInsert(admin, "outcome_ledger_decisions", decisionRow());
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(plain, null, null, { arm_key: "variant_b" })), "23514", "outcome_ledger_observations_design_ck");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { arm_key: null, method: "none", causal_confidence: "none" })), "23514", "outcome_ledger_observations_design_ck");
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ arm: "variant_b" })), "23514", "outcome_ledger_decisions_arm_ck");
    });
  });
});

describe("fremmednøkler og triggerne OL003", () => {
  it("et barn kan ikke ligge i en annen tenant eller et annet rom enn forelderen (sammensatt FK, 23503)", async () => {
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      expectFailure(await tryInsert(admin, "outcome_ledger_actions", actionRow(d, base(TENANT_A, "project"))), "23503", "outcome_ledger_actions_decision_fk");
      expectFailure(await tryInsert(admin, "outcome_ledger_actions", actionRow(d, base(TENANT_B, "business"))), "23503", "outcome_ledger_actions_decision_fk");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", base(TENANT_B, "business"))), "23503");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", base(TENANT_A, "project"))), "23503");
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ ...base(TENANT_A, "project"), experiment_id: e, arm: "variant_b" })), "23503", "outcome_ledger_decisions_experiment_fk");
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ ...base(TENANT_B, "business"), experiment_id: e, arm: "variant_b" })), "23503", "outcome_ledger_decisions_experiment_fk");
    });
  });

  it("en observasjon kan ikke bære et annet eksperiment enn beslutningens, og supersedes må ligge i samme beslutning", async () => {
    await sandbox(admin, async () => {
      const e1 = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const e2 = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const d1 = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e1, arm: "variant_b" }));
      const d2 = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e1, arm: "variant_b" }));
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d1, e2, "variant_b")), "23503", "outcome_ledger_observations_decision_experiment_fk");
      const o1 = await mustInsert(admin, "outcome_ledger_observations", observationRow(d1, e1, "variant_b"));
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d2, e1, "variant_b", { supersedes: o1 })), "23503", "outcome_ledger_observations_supersedes_fk");
      expect(await tryInsert(admin, "outcome_ledger_observations", observationRow(d1, e1, "variant_b", { supersedes: o1 }))).toBeNull();
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow("odc_00000000000000000000000000000001", null, null)), "23503", "outcome_ledger_observations_decision_fk");
    });
  });

  it("OL003 (F-A7/L2): en erstatning må være en NY MÅLING av det samme: samme metrikk (nøkkel og slag), målevindu (start), målekilde-type og skriver; tall, vindusslutt, kilde-id og utfallstilstand kan endres", async () => {
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow());
      const d = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      const first = await mustInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b"));
      const replace = (over: Row): Promise<DbFailure | null> => tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: first, ...over }));
      // hver dimensjon alene
      expectFailure(await replace({ metric_key: "cvr" }), "OL003");
      expectFailure(await replace({ metric_kind: "mean", treatment_spread: 10, control_spread: 10 }), "OL003");
      expectFailure(await replace({ window_start: "2026-03-03T00:00:00Z" }), "OL003");
      expectFailure(await replace({ measurement_source_kind: "other_system" }), "OL003");
      expectFailure(await replace({ actor_person_id: PERSON_B }), "OL003");
      // og alle samtidig
      expectFailure(await replace({ metric_key: "cvr", window_start: "2026-03-03T00:00:00Z", measurement_source_kind: "other_system", actor_person_id: PERSON_B }), "OL003");
      // en NY måling av det samme (andre tall, annen vindusslutt, ny kilde-id, annen utfallstilstand) er en gyldig erstatning, og kjeden kan fortsette
      expect(await replace({ treatment_value: 60, window_end: "2026-03-08T00:00:00Z", measurement_source_id: "outcome-2", outcome_state: "UNKNOWN" })).toBeNull();
      const second = await mustInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: first, window_end: "2026-03-07T00:00:00Z" }));
      expect(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: second, treatment_value: 130 }))).toBeNull();
      // vakten sammenligner med den ERSTATTEDE raden (ikke med den første i kjeden)
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: second, actor_person_id: PERSON_B })), "OL003");
    });
  });

  it("OL003 (F-A7/L2) skygger ikke for fremmednøkkelen: en erstatning i en ANNEN beslutning gir 23503 (ikke OL003), også når metrikk og skriver avviker; en ikke-eksisterende erstattet rad gir 23503", async () => {
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ treatment_arm_keys: ["variant_b", "variant_c"] }));
      const d1 = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      const d2 = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_c" }));
      const o1 = await mustInsert(admin, "outcome_ledger_observations", observationRow(d1, e, "variant_b"));
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d2, e, "variant_c", { supersedes: o1, metric_key: "cvr", actor_person_id: PERSON_B })), "23503", "outcome_ledger_observations_supersedes_fk");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(d1, e, "variant_b", { supersedes: "oob_00000000000000000000000000000000", metric_key: "cvr" })), "23503", "outcome_ledger_observations_supersedes_fk");
    });
  });

  it("OL003 (F-A7/L2) gjelder også appens rolle under RLS (vakten leser den erstattede raden som appen)", async () => {
    await sandbox(app, async () => {
      const e = await mustInsert(app, "outcome_ledger_experiments", experimentRow());
      const d = await mustInsert(app, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      const first = await mustInsert(app, "outcome_ledger_observations", observationRow(d, e, "variant_b"));
      expectFailure(await tryInsert(app, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: first, actor_person_id: PERSON_B })), "OL003");
      expectFailure(await tryInsert(app, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: first, window_start: "2026-03-03T00:00:00Z" })), "OL003");
      expect(await tryInsert(app, "outcome_ledger_observations", observationRow(d, e, "variant_b", { supersedes: first, treatment_value: 100 }))).toBeNull();
    }, { tenant: TENANT_A, spaces: "business" });
  });

  it("OL003: beslutningens arm må finnes i eksperimentet; observasjonens arm må være beslutningens og en behandlingsarm; metoden må være eksperimentets", async () => {
    await sandbox(admin, async () => {
      const e = await mustInsert(admin, "outcome_ledger_experiments", experimentRow({ treatment_arm_keys: ["variant_b", "variant_c"] }));
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_x" })), "OL003");
      const control = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "control" }));
      const b = await mustInsert(admin, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_b" }));
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(b, e, "variant_c")), "OL003");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(control, e, "control")), "OL003");
      expectFailure(await tryInsert(admin, "outcome_ledger_observations", observationRow(b, e, "variant_b", { method: "holdout" })), "OL003");
      expect(await tryInsert(admin, "outcome_ledger_observations", observationRow(b, e, "variant_b"))).toBeNull();
    });
  });

  it("OL003 gjelder også appens rolle (ikke bare superbrukeren)", async () => {
    await sandbox(app, async () => {
      const e = await mustInsert(app, "outcome_ledger_experiments", experimentRow());
      expectFailure(await tryInsert(app, "outcome_ledger_decisions", decisionRow({ experiment_id: e, arm: "variant_x" })), "OL003");
    }, { tenant: TENANT_A, spaces: "business" });
  });
});

describe("idempotensnøkkelen er per (tenant, rom)", () => {
  it("samme nøkkel i samme rom avvises (23505); samme nøkkel i et annet rom eller en annen tenant er tillatt (ingen eksistensorakel)", async () => {
    await sandbox(admin, async () => {
      const key = "idem-shared";
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: key }))).toBeNull();
      expectFailure(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: key })), "23505", "outcome_ledger_experiments_idem_uq");
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: key, ...base(TENANT_A, "project") }))).toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_experiments", experimentRow({ idempotency_key: key, ...base(TENANT_B, "business") }))).toBeNull();
      expect(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ idempotency_key: key }))).toBeNull();
      expectFailure(await tryInsert(admin, "outcome_ledger_decisions", decisionRow({ idempotency_key: key })), "23505", "outcome_ledger_decisions_idem_uq");
    });
  });

  it("for alle fire tabeller er (tenant, rom, nøkkel) unik", async () => {
    const r = await admin.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE contype = 'u' AND conname LIKE 'outcome_ledger_%_idem_uq' ORDER BY conname");
    expect(r.rows.map((x) => x.conname)).toEqual(["outcome_ledger_actions_idem_uq", "outcome_ledger_decisions_idem_uq", "outcome_ledger_experiments_idem_uq", "outcome_ledger_observations_idem_uq"]);
    const defs = await admin.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'u' AND conname LIKE 'outcome_ledger_%_idem_uq'");
    for (const d of defs.rows) expect(d.def).toBe("UNIQUE (tenant_id, memory_space_id, idempotency_key)");
  });
});

describe("funksjoner og triggere (SHADOW1)", () => {
  it("hver funksjon har fast search_path og er ikke kjørbar for PUBLIC", async () => {
    const r = await admin.query<{ proname: string; proconfig: string[] | null; public_exec: boolean; app_exec: boolean }>(
      "SELECT proname, proconfig, has_function_privilege('public', oid, 'EXECUTE') AS public_exec, has_function_privilege('jarvis_ev11', oid, 'EXECUTE') AS app_exec FROM pg_proc WHERE proname LIKE 'outcome_ledger_%' ORDER BY proname"
    );
    expect(r.rows.map((x) => x.proname)).toEqual([
      "outcome_ledger_all_distinct",
      "outcome_ledger_decisions_guard_insert",
      "outcome_ledger_experiments_guard_update",
      "outcome_ledger_forbid_change",
      "outcome_ledger_observations_guard_insert",
      "outcome_ledger_stamp"
    ]);
    for (const f of r.rows) {
      expect(f.proconfig, f.proname).toContain("search_path=pg_catalog, public, pg_temp");
      expect(f.public_exec, `${f.proname} PUBLIC`).toBe(false);
      expect(f.app_exec, `${f.proname} app`).toBe(true);
    }
  });

  it("outcome_ledger_all_distinct: tom liste, NULL-element og duplikater avvises, ulike elementer er ok", async () => {
    const q = async (sql: string): Promise<boolean | null> => (await admin.query<{ ok: boolean | null }>(`SELECT ${sql} AS ok`)).rows[0]?.ok ?? null;
    expect(await q("outcome_ledger_all_distinct(ARRAY['a','b']::text[])")).toBe(true);
    expect(await q("outcome_ledger_all_distinct(ARRAY['a','a']::text[])")).toBe(false);
    expect(await q("outcome_ledger_all_distinct(ARRAY['a',NULL]::text[])")).toBe(false);
    expect(await q("outcome_ledger_all_distinct(NULL::text[])")).toBe(false);
    expect(await q("outcome_ledger_all_distinct('{}'::text[])")).toBe(true);
  });

  it("alle fire tabeller har stempel-triggeren, og de tre uforanderlige har endringsvakt; eksperimentet har statusvakten", async () => {
    const r = await admin.query<{ tgname: string }>("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'outcome_ledger_%' ORDER BY tgname");
    expect(r.rows.map((x) => x.tgname)).toEqual([
      "outcome_ledger_actions_no_truncate",
      "outcome_ledger_actions_no_update",
      "outcome_ledger_actions_stamp",
      "outcome_ledger_decisions_guard",
      "outcome_ledger_decisions_no_truncate",
      "outcome_ledger_decisions_no_update",
      "outcome_ledger_decisions_stamp",
      "outcome_ledger_experiments_guard_update",
      "outcome_ledger_experiments_no_truncate",
      "outcome_ledger_experiments_stamp",
      "outcome_ledger_observations_guard",
      "outcome_ledger_observations_no_truncate",
      "outcome_ledger_observations_no_update",
      "outcome_ledger_observations_stamp"
    ]);
  });
});
