import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, RetrievalGuard, runMigrations, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { superuserPool, violationRowCount, waitForViolationRows } from "./support/mc8b-default-wiring.ts";

/**
 * WP-MC8b DA2 (context): `MessageStore.history` og `ContextBuilder.build` (sesjonshistorikk + åpne oppgaver) er de to spørringene i samtalekonteksten som KUN lener seg på RLS (sesjons-id uten
 * tenantbetingelse; oppgaver uten noe filter). Negativ org A/B-test: ærlig RLS (runtime-rollen), simulert ødelagt RLS (superuser-pool) og skriptet pool.
 *  - `ContextBuilder.build#open_tasks` er koblet til vakten: fremmede rader fjernes FØR retur og rapporteres uten innhold.
 *  - `MessageStore.history` er BEVISST IKKE koblet til (PARTIAL): SQL-teksten og spørringsrekkefølgen er pinnet som flagg-AV-paritet mot main (`wpn1-message-store-sql.test.ts`, et grunnlag som ikke skal
 *    oppdateres her), og raden bærer ingen tenant-kolonne. Den ærlige RLS-oppførselen er bevist under; hullet (kun RLS) er festet av en TRIPWIRE-test som må snus når vakten kobles til.
 */
const A = "tenant-ctx-a";
const B = "tenant-ctx-b";
const SECRET_WORD: Record<string, string> = { [A]: "ALFAHEMMELIG", [B]: "BETAHEMMELIG" };

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
let store: MessageStore;
let builder: ContextBuilder;

const identity = (tenant: string, session = `sess-${tenant}`): IdentityContext => ({ person_id: `person-${tenant}`, tenant_id: tenant, memory_space_id: "personal", session_id: session, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" });
const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8b-ctx-"));
  const leased = await startLeasedEmbeddedPostgres(
    (leasedPort) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "test-superuser-pw", port: leasedPort, persistent: false }),
    { identity: { user: "postgres", password: "test-superuser-pw", database: "postgres" } }
  );
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc8b_ctx LOGIN PASSWORD 'rt-pw' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc8b_ctx");
  for (const t of [A, B]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [t]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [`person-${t}`]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [`person-${t}`, t]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${t}`, t, `person-${t}`]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`sess-${t}`, t, `person-${t}`, `dev-${t}`]);
    for (let i = 0; i < 3; i += 1) {
      await admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $2, $3, $4, $5)", [`msg-${t}-${i}`, t, `sess-${t}`, i % 2 === 0 ? "user" : "assistant", `melding ${i} ${SECRET_WORD[t]}`]);
    }
    for (let i = 0; i < 2; i += 1) {
      await admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, $4, 'running', '{}'::jsonb)", [`task-${t}-${i}`, t, `person-${t}`, `mål ${i} ${SECRET_WORD[t]}`]);
    }
  }
  app = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc8b_ctx", password: "rt-pw" });
  app.on("error", () => undefined);
  store = new MessageStore(app);
  builder = new ContextBuilder(app);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("ÆRLIG RLS: org A ser aldri org B (begge retninger)", () => {
  it.each(DIRECTIONS)("%s -> %s: historikk og kontekst gir kun egne meldinger og oppgaver, med kjent radform (SECFIX5: pluss proveniens-merkene)", async (from, to) => {
    const history = await store.history(identity(from));
    expect(history.map((m) => m.message_id)).toEqual([0, 1, 2].map((i) => `msg-${from}-${i}`));
    // WP-SECFIX5: raden bærer proveniens-merkene (`spoken`, `taint_sources`, `tainted`); WP-SECFIX16: og nivå-/kanalmerkene (`channel`, `connector_data`, `turn_restricted`); WP-SECFIX21: `turn_pending` og `unsettled_context`. Fortsatt ingen tenant-kolonne (isolasjonen er RLS + sesjonsfilteret).
    expect(Object.keys(history[0] as object).sort()).toEqual(["channel", "connector_data", "content", "created_at", "message_id", "restricted", "role", "spoken", "taint_sources", "tainted", "turn_pending", "turn_restricted", "unsettled_context"]);
    const ctx = await builder.build(identity(from));
    expect(ctx.history.map((m) => m.message_id)).toEqual(history.map((m) => m.message_id));
    expect(ctx.open_tasks.map((t) => t.task_id).sort()).toEqual([`task-${from}-0`, `task-${from}-1`]);
    expect(Object.keys(ctx.open_tasks[0] as object).sort()).toEqual(["goal", "status", "task_id"]);
    expect(JSON.stringify([history, ctx])).not.toContain(SECRET_WORD[to] as string);
  });

  it.each(DIRECTIONS)("%s spør med %s sin sesjons-id: tomt svar (kun RLS holder tilbake sesjons-id-oppslaget)", async (from, to) => {
    expect(await store.history(identity(from, `sess-${to}`))).toEqual([]);
    const ctx = await builder.build(identity(from, `sess-${to}`));
    expect(ctx.history).toEqual([]);
    expect(JSON.stringify(ctx)).not.toContain(SECRET_WORD[to] as string);
  });

  it("feil eller manglende tenant gir tomt svar", async () => {
    for (const tenant of ["tenant-ctx-zzz", "", ` ${A}`, A.toUpperCase()]) {
      expect(await store.history(identity(tenant, `sess-${A}`)), JSON.stringify(tenant)).toEqual([]);
      const ctx = await builder.build(identity(tenant, `sess-${A}`));
      expect(ctx, JSON.stringify(tenant)).toEqual({ history: [], open_tasks: [] });
    }
  });

  it("grensen gjelder egne rader (limit 2 gir de to nyeste egne, i kronologisk rekkefølge)", async () => {
    const two = await store.history(identity(A), 2);
    expect(two.map((m) => m.message_id)).toEqual([`msg-${A}-1`, `msg-${A}-2`]);
  });
});

describe("ØDELAGT RLS (simulert): superuser-pool omgår RLS, men validering FØR retur holder A utenfor B", () => {
  async function bypass(): Promise<{ pool: pg.Pool; guard: RetrievalGuard; store: MessageStore; builder: ContextBuilder }> {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
    pool.on("error", () => undefined);
    const guard = RetrievalGuard.forPool(pool);
    return { pool, guard, store: new MessageStore(pool), builder: new ContextBuilder(pool, { guard }) };
  }

  it("KONTROLL (ikke vakuøst): på superuser-poolen ser rå SQL med jarvis.tenant_id = A også B sine meldinger og oppgaver", async () => {
    const { pool } = await bypass();
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
        expect(((await client.query("SELECT count(*)::int AS n FROM messages WHERE session_id = $1", [`sess-${B}`])).rows[0] as { n: number }).n).toBe(3);
        expect(((await client.query("SELECT count(DISTINCT tenant_id)::int AS n FROM tasks")).rows[0] as { n: number }).n).toBe(2);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: oppgavelisten (ContextBuilder.build) returnerer aldri den andres oppgaver; revisjonsrad + logg uten innhold", async (from, to) => {
    const { pool, guard, builder: b } = await bypass();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ctx = await b.build(identity(from));
      await guard.drain();
      expect(ctx.open_tasks.map((t) => t.task_id).sort()).toEqual([`task-${from}-0`, `task-${from}-1`]);
      expect(ctx.history.map((m) => m.message_id)).toEqual([0, 1, 2].map((i) => `msg-${from}-${i}`));
      expect(guard.violations).toBe(2); // de to oppgavene til den andre tenanten (sesjons-id-filteret holder historikken ren)
      const audit = await admin.query("SELECT decision, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [from]);
      const entries = new Set(audit.rows.map((r) => String((r as { payload: Record<string, unknown> }).payload["entry"])));
      expect(entries.has("core:ContextBuilder.build#open_tasks")).toBe(true);
      expect(audit.rows.every((r) => (r as { decision: string }).decision === "DENY")).toBe(true);
      const everything = JSON.stringify(audit.rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(SECRET_WORD[to] as string);
      expect(everything).not.toContain(`"${to}"`);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});

describe("STANDARDKOBLING (F1): ContextBuilder bygget UTEN guard-valg på en superuser-pool skriver selv revisjonsraden", () => {
  it.each(DIRECTIONS)("%s -> %s: ContextBuilder(pool) uten options fjerner den andres oppgaver og skriver nøyaktig én revisjonsrad i FORESPURT tenants strøm", async (from, to) => {
    const pool = superuserPool(port, "jarvis_test", "postgres", "test-superuser-pw");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const b = new ContextBuilder(pool); // ingen `guard`: slik main.ts bygger den
      const before = await violationRowCount(admin, from);
      const beforeForeign = await violationRowCount(admin, to);
      const ctx = await b.build(identity(from));
      expect(ctx.open_tasks.map((t) => t.task_id).sort()).toEqual([`task-${from}-0`, `task-${from}-1`]);
      const rows = await waitForViolationRows(admin, from, before);
      expect(rows.length).toBe(1);
      expect(rows[0]?.decision).toBe("DENY");
      expect(String(rows[0]?.payload["entry"])).toBe("core:ContextBuilder.build#open_tasks");
      expect(await violationRowCount(admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(SECRET_WORD[to] as string);
      expect(everything).not.toContain(`"${to}"`);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});

describe("KJENT HULL (PARTIAL, TRIPWIRE): MessageStore.history leser kun på sesjons-id og lener seg helt på RLS", () => {
  it("TRIPWIRE: på superuser-poolen (RLS omgått) gir den andres sesjons-id den andres meldinger - vakten er ikke koblet til (se retrieval-register: core:MessageStore.history = RLS_ONLY). Snu testen når vakten kobles til", async () => {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
    pool.on("error", () => undefined);
    try {
      const leaked = await new MessageStore(pool).history(identity(A, `sess-${B}`));
      expect(leaked.map((m) => m.message_id)).toEqual([0, 1, 2].map((i) => `msg-${B}-${i}`));
    } finally {
      await pool.end();
    }
  });
});

describe("skriptet pool: rader uten tenant og fra en annen tenant fjernes, de egne beholdes i rekkefølge", () => {
  function scripted(rowsFor: (sql: string) => unknown[] | undefined): pg.Pool {
    const client = {
      async query(sql: string) {
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config/.test(sql)) return { rows: [], rowCount: 0 };
        const rows = rowsFor(sql) ?? [];
        return { rows, rowCount: rows.length };
      },
      release() {}
    };
    return { connect: async () => client } as unknown as pg.Pool;
  }
  function collecting(): { guard: RetrievalGuard; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
    const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
    const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
    return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
  }
  const msg = (id: string, tenant: string | undefined) => ({ message_id: id, tenant_id: tenant, role: "user", content: id, created_at: new Date(0), restricted: false });

  it("build: fremmed oppgave og oppgave uten tenant fjernes (fail-closed), og tomt resultat gir tomme lister", async () => {
    const { guard, reports } = collecting();
    const task = (id: string, tenant: string | undefined) => ({ task_id: id, tenant_id: tenant, goal: id, status: "running" });
    const b = new ContextBuilder(scripted((sql) => (/FROM tasks/.test(sql) ? [task("t-foreign", B), task("t-none", undefined), task("t-own", A)] : undefined)), { guard });
    expect((await b.build(identity(A))).open_tasks).toEqual([{ task_id: "t-own", goal: "t-own", status: "running" }]);
    expect(reports.flatMap((r) => r.violations.map((v) => v.reason)).sort()).toEqual(["tenant_mismatch", "tenant_missing"]);
    const empty = new ContextBuilder(scripted(() => undefined), { guard });
    expect(await empty.build(identity(A))).toEqual({ history: [], open_tasks: [] });
  });

  it("history er uendret (ingen tenant-kolonne i raden): radene returneres som før, også fra en skriptet pool", async () => {
    const s = new MessageStore(scripted(() => [msg("m3", A), msg("m1", A)]));
    expect((await s.history(identity(A))).map((m) => m.message_id)).toEqual(["m1", "m3"]);
  });
});
