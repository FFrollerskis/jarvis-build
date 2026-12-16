import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PgWorkerRegistry, WORKER_BEAT_BUCKET_MS, WORKER_COUNTER_BUCKET_MS, WORKER_MEASUREMENT_RETENTION_MS, WORKER_ROW_RETENTION_MS, createPool, deriveWorkerOverview, runMigrations,
  type DiskReading, type WorkerBeat
} from "../src/index.ts";
import { startLeasedEmbeddedPostgres } from "../src/testing/index.ts";

/**
 * WP-H3 (migrasjon 300): worker-registeret mot ekte Postgres som den NOSUPERUSER/NOBYPASSRLS runtime-rollen. Bevist: skjema og RLS (FORCE), tenant-isolasjon i lesing/skriving, idempotent oppdatering av slag,
 * additive tellere, opprydding med injisert klokke (ingen sanntid), og at avledet helse/tilgjengelighet beregnes av rådata fra databasen.
 */
const T0 = Date.UTC(2026, 11, 16, 12, 3, 20); // midt i en 5-minutters bøtte
const BUCKET0 = Math.floor(T0 / WORKER_BEAT_BUCKET_MS) * WORKER_BEAT_BUCKET_MS;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let clock = T0;
const registry = (): PgWorkerRegistry => new PgWorkerRegistry(app, { now: () => new Date(clock) });
const beat = (over: Partial<WorkerBeat> = {}): WorkerBeat => ({ worker_id: "worker-aaaa0001", role: "worker", build: "unknown", status: "running", interval_ms: 30_000, started_at: new Date(T0 - 3_600_000), ...over });

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-h3-registry-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_h3_registry LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_h3_registry");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_h3_registry", password: "pw2" });
  await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-h3-a', 'A', 'person'), ('t-h3-b', 'B', 'person')`);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function asTenant<T>(tenantId: string | null, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    if (tenantId !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    const out = await run(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

describe("A: skjema og rettigheter (som runtime-rollen)", () => {
  it("begge tabellene har FORCE RLS og én streng tenant-policy; runtime kan ikke TRUNCATE/REFERENCES/TRIGGER", async () => {
    const { rows } = await admin.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.relname IN ('worker_registry', 'worker_measurements') ORDER BY 1`);
    expect(rows).toEqual([
      { relname: "worker_measurements", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "worker_registry", relrowsecurity: true, relforcerowsecurity: true }
    ]);
    const pol = await admin.query(`SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE tablename IN ('worker_registry', 'worker_measurements') ORDER BY tablename`);
    expect(pol.rows).toHaveLength(2);
    for (const p of pol.rows as Array<{ qual: string; with_check: string }>) {
      expect(p.qual).toContain("current_setting('jarvis.tenant_id'");
      expect(p.with_check).toContain("current_setting('jarvis.tenant_id'");
    }
    await expect(app.query("TRUNCATE worker_registry")).rejects.toThrow(/permission denied/);
    await expect(app.query("TRUNCATE worker_measurements")).rejects.toThrow(/permission denied/);
    const privs = await admin.query(
      `SELECT has_table_privilege('jarvis_app', 'worker_registry', 'REFERENCES') AS r1, has_table_privilege('jarvis_app', 'worker_registry', 'TRIGGER') AS t1,
              has_table_privilege('jarvis_app', 'worker_measurements', 'REFERENCES') AS r2, has_table_privilege('jarvis_app', 'worker_measurements', 'TRIGGER') AS t2`
    );
    expect(privs.rows[0]).toEqual({ r1: false, t1: false, r2: false, t2: false });
  });

  it("uten tenant-kontekst er tabellene tomme og skriving nektes (FORCE RLS, ingen standard-tenant)", async () => {
    expect((await asTenant(null, (c) => c.query("SELECT count(*)::int AS n FROM worker_registry"))).rows[0]).toEqual({ n: 0 });
    await expect(asTenant(null, (c) => c.query(`INSERT INTO worker_registry (tenant_id, worker_id, role, status, interval_ms, started_at, last_seen_at) VALUES ('t-h3-a', 'w-x', 'worker', 'running', 30000, now(), now())`))).rejects.toThrow(/row-level security/);
  });

  it("CHECK-vaktene: ugyldig rolle, ikke-streng kapabilitet, for stor detalj, ugyldig status og intervall nektes selv ved direkte SQL", async () => {
    const insert = (over: Record<string, string>): Promise<unknown> => {
      const cols = { worker_id: "'w-chk'", role: "'worker'", status: "'running'", interval_ms: "30000", capabilities: "'[]'::jsonb", detail: "'{}'::jsonb", ...over };
      return asTenant("t-h3-a", (c) => c.query(
        `INSERT INTO worker_registry (tenant_id, worker_id, role, status, interval_ms, capabilities, detail, started_at, last_seen_at)
         VALUES ('t-h3-a', ${cols.worker_id}, ${cols.role}, ${cols.status}, ${cols.interval_ms}, ${cols.capabilities}, ${cols.detail}, now(), now())`
      ));
    };
    await expect(insert({ role: "'Worker'" })).rejects.toThrow(/worker_registry_role_ck/);
    await expect(insert({ role: "'a b'" })).rejects.toThrow(/worker_registry_role_ck/);
    await expect(insert({ worker_id: "'bad id'" })).rejects.toThrow(/worker_registry_worker_id_ck/);
    await expect(insert({ status: "'dead'" })).rejects.toThrow(/worker_registry_status_ck/);
    await expect(insert({ interval_ms: "999" })).rejects.toThrow(/worker_registry_interval_ck/);
    await expect(insert({ interval_ms: "120001" })).rejects.toThrow(/worker_registry_interval_ck/);
    await expect(insert({ capabilities: `'{"a":1}'::jsonb` })).rejects.toThrow(/worker_registry_capabilities_ck/);
    await expect(insert({ capabilities: `'[1]'::jsonb` })).rejects.toThrow(/worker_registry_capabilities_ck/);
    await expect(insert({ capabilities: `'["ok", null]'::jsonb` })).rejects.toThrow(/worker_registry_capabilities_ck/);
    await expect(insert({ detail: `'[]'::jsonb` })).rejects.toThrow(/worker_registry_detail_ck/);
    await expect(insert({ detail: `jsonb_build_object('x', repeat('y', 5000))` })).rejects.toThrow(/worker_registry_detail_ck/);
    await expect(asTenant("t-h3-a", (c) => c.query(`INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ('t-h3-a', 'Beat', 'api', now(), 1)`))).rejects.toThrow(/worker_measurements_kind_ck/);
    await expect(asTenant("t-h3-a", (c) => c.query(`INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ('t-h3-a', 'beat', 'api', now(), -1)`))).rejects.toThrow(/worker_measurements_value_ck/);
  });
});

describe("B: slag (beat) er idempotente oppdateringer av én rad per prosess", () => {
  it("første slag setter raden; neste slag øker teller og flytter last_seen/status/intervall, men rolle, bygg og start står fast", async () => {
    clock = T0;
    const first = await registry().beat("t-h3-a", beat({ build: "abc1234", capabilities: ["tasks.claim"] }));
    expect(first).toEqual({ beats: 1 });
    clock = T0 + 30_000;
    const second = await registry().beat("t-h3-a", beat({ role: "api", build: "zzz9999", status: "stopping", interval_ms: 45_000, started_at: new Date(T0), capabilities: ["tasks.claim", "vision:snapshots"] }));
    expect(second).toEqual({ beats: 2 });
    const { rows } = await asTenant("t-h3-a", (c) => c.query(`SELECT * FROM worker_registry WHERE worker_id = 'worker-aaaa0001'`));
    expect(rows).toHaveLength(1);
    const r = rows[0] as Record<string, unknown>;
    expect(r["role"]).toBe("worker"); // uendret
    expect(r["build"]).toBe("abc1234"); // uendret
    expect(new Date(r["started_at"] as Date).getTime()).toBe(T0 - 3_600_000); // uendret
    expect(r["status"]).toBe("stopping");
    expect(r["interval_ms"]).toBe(45_000);
    expect(Number(r["beats"])).toBe(2);
    expect(new Date(r["last_seen_at"] as Date).getTime()).toBe(T0 + 30_000);
    expect(r["capabilities"]).toEqual(["tasks.claim", "vision:snapshots"]);
  });

  it("hvert slag teller i 5-minutters bøtten for den REGISTRERTE rollen (første slag), også når et senere slag oppgir en annen", async () => {
    const { rows } = await asTenant("t-h3-a", (c) => c.query(`SELECT role, bucket_start, value::int AS value FROM worker_measurements WHERE kind = 'beat' ORDER BY role, bucket_start`));
    expect(rows.map((r) => ({ role: (r as { role: string }).role, bucket: new Date((r as { bucket_start: Date }).bucket_start).getTime(), value: (r as { value: number }).value }))).toEqual([
      { role: "worker", bucket: BUCKET0, value: 2 }
    ]);
  });

  it("et ugyldig slag avvises FØR noe skrives (ingen halvskrevet rad)", async () => {
    const before = (await asTenant("t-h3-a", (c) => c.query("SELECT count(*)::int AS n FROM worker_registry"))).rows[0] as { n: number };
    await expect(registry().beat("t-h3-a", beat({ worker_id: "bad id" }))).rejects.toThrow(/worker_registry_input_invalid:worker_id/);
    await expect(registry().beat("t-h3-a", beat({ interval_ms: 5 }))).rejects.toThrow(/worker_registry_input_invalid:interval_ms/);
    const after = (await asTenant("t-h3-a", (c) => c.query("SELECT count(*)::int AS n FROM worker_registry"))).rows[0] as { n: number };
    expect(after).toEqual(before);
  });

  it("en ukjent tenant gir FK-feil (slaget skrives ikke), og raden for en annen tenant påvirkes ikke", async () => {
    await expect(registry().beat("t-h3-ukjent", beat({ worker_id: "worker-orphan" }))).rejects.toThrow(/foreign key|violates/);
    expect((await asTenant("t-h3-a", (c) => c.query(`SELECT count(*)::int AS n FROM worker_registry WHERE worker_id = 'worker-orphan'`))).rows[0]).toEqual({ n: 0 });
  });
});

describe("C: tenant-isolasjon (negativ fixture)", () => {
  it("tenant B ser og kan ikke endre eller slette tenant A sine rader, og kan ikke skrive en rad for A", async () => {
    clock = T0;
    await registry().beat("t-h3-b", beat({ worker_id: "worker-bbbb0001", role: "api" }));
    const readB = await registry().read("t-h3-b", clock);
    expect(readB.rows.map((r) => r.worker_id)).toEqual(["worker-bbbb0001"]);
    expect(readB.first_beat_ms).toEqual({ api: BUCKET0 });
    const readA = await registry().read("t-h3-a", clock);
    expect(readA.rows.map((r) => r.worker_id)).toEqual(["worker-aaaa0001"]);
    // direkte SQL som B: A sine rader finnes ikke, kan ikke oppdateres/slettes, og en rad for A nektes av WITH CHECK
    expect((await asTenant("t-h3-b", (c) => c.query(`SELECT count(*)::int AS n FROM worker_registry WHERE tenant_id = 't-h3-a'`))).rows[0]).toEqual({ n: 0 });
    expect((await asTenant("t-h3-b", (c) => c.query(`UPDATE worker_registry SET status = 'stopping' WHERE tenant_id = 't-h3-a'`))).rowCount).toBe(0);
    expect((await asTenant("t-h3-b", (c) => c.query(`DELETE FROM worker_registry WHERE tenant_id = 't-h3-a'`))).rowCount).toBe(0);
    expect((await asTenant("t-h3-b", (c) => c.query(`DELETE FROM worker_measurements WHERE tenant_id = 't-h3-a'`))).rowCount).toBe(0);
    await expect(asTenant("t-h3-b", (c) => c.query(`INSERT INTO worker_registry (tenant_id, worker_id, role, status, interval_ms, started_at, last_seen_at) VALUES ('t-h3-a', 'w-inj', 'worker', 'running', 30000, now(), now())`))).rejects.toThrow(/row-level security/);
    await expect(asTenant("t-h3-b", (c) => c.query(`INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ('t-h3-a', 'beat', 'api', now(), 1)`))).rejects.toThrow(/row-level security/);
    expect((await asTenant("t-h3-a", (c) => c.query(`SELECT count(*)::int AS n FROM worker_registry`))).rows[0]).toEqual({ n: 1 });
  });
});

describe("D: tellere er additive og validerte", () => {
  it("summeres per time og art; ukjent art og ikke-positive tall ignoreres; ugyldig rolle avvises", async () => {
    clock = T0;
    await registry().addCounters("t-h3-a", "api", [{ kind: "secret_scan_redactions", count: 3 }, { kind: "cloud_screen_withheld", count: 2 }]);
    clock = T0 + 10 * 60_000; // samme time
    await registry().addCounters("t-h3-a", "api", [{ kind: "secret_scan_redactions", count: 4 }, { kind: "bogus" as never, count: 9 }, { kind: "cloud_screen_withheld", count: 0 }, { kind: "cloud_screen_withheld", count: -1 }, { kind: "cloud_screen_withheld", count: 1.5 }]);
    clock = T0 + 2 * WORKER_COUNTER_BUCKET_MS; // to timer senere = ny bøtte
    await registry().addCounters("t-h3-a", "worker", [{ kind: "secret_scan_redactions", count: 5 }]);
    await expect(registry().addCounters("t-h3-a", "Bad Role", [{ kind: "secret_scan_redactions", count: 1 }])).rejects.toThrow(/role/);
    await registry().addCounters("t-h3-a", "api", []);
    const { rows } = await asTenant("t-h3-a", (c) => c.query(`SELECT kind, role, bucket_start, value::int AS value FROM worker_measurements WHERE kind <> 'beat' ORDER BY kind, role, bucket_start`));
    const flat = rows.map((r) => ({ kind: (r as { kind: string }).kind, role: (r as { role: string }).role, bucket: new Date((r as { bucket_start: Date }).bucket_start).getTime(), value: (r as { value: number }).value }));
    const hour0 = Math.floor(T0 / WORKER_COUNTER_BUCKET_MS) * WORKER_COUNTER_BUCKET_MS;
    expect(flat).toEqual([
      { kind: "cloud_screen_withheld", role: "api", bucket: hour0, value: 2 },
      { kind: "secret_scan_redactions", role: "api", bucket: hour0, value: 7 },
      { kind: "secret_scan_redactions", role: "worker", bucket: hour0 + 2 * WORKER_COUNTER_BUCKET_MS, value: 5 }
    ]);
  });
});

describe("E: lesing + avledning med injisert klokke (ingen sanntid)", () => {
  it("rader, bøtter og tellere fra databasen gir riktig helse, tilgjengelighet og «målt siden»", async () => {
    // t-h3-c: api slår hvert minutt i 6 bøtter bortsett fra bøtte 3 (et hull); worker slår kun siste bøtte
    await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-h3-c', 'C', 'person')`);
    const start = BUCKET0 - 6 * WORKER_BEAT_BUCKET_MS;
    for (let i = 0; i < 6; i += 1) {
      if (i === 3) continue;
      clock = start + i * WORKER_BEAT_BUCKET_MS + 10_000;
      await registry().beat("t-h3-c", beat({ worker_id: "api-0000c001", role: "api", started_at: new Date(start), disk: [{ label: "root", free_bytes: 50, total_bytes: 100, measured_at: new Date(clock).toISOString() }] }));
    }
    clock = BUCKET0 - 20_000;
    await registry().beat("t-h3-c", beat({ worker_id: "worker-0000c001", role: "worker", started_at: new Date(start) }));
    await registry().addCounters("t-h3-c", "api", [{ kind: "secret_scan_redactions", count: 2 }]);
    clock = T0;
    const raw = await registry().read("t-h3-c", T0);
    const overview = deriveWorkerOverview(raw, T0, ["api", "worker"]);
    const api = overview.availability.find((a) => a.role === "api");
    // 6 fullførte bøtter (start .. BUCKET0), 5 med slag (hull i nr. 3)
    expect(api).toMatchObject({ ok_buckets: 5, total_buckets: 6, percent: 83.3, reason: "measured" });
    expect(new Date(overview.measured_since ?? "").getTime()).toBe(start);
    const workerAvail = overview.availability.find((a) => a.role === "worker");
    expect(workerAvail).toMatchObject({ ok_buckets: 1, total_buckets: 1, percent: 100 });
    // helse følger alder fra den injiserte klokken (T0 = 3 min 20 s inn i bøtten): api sist sett 490 s før (> 300 s) = stale; worker sist sett 220 s før (> 90 s, <= 300 s) = degraded
    const roles = Object.fromEntries(overview.roles.map((r) => [r.role, r.health]));
    expect(roles["api"]).toBe("stale");
    expect(roles["worker"]).toBe("degraded");
    const apiRow = overview.rows.find((r) => r.role === "api");
    expect(apiRow?.disk).toEqual([{ label: "root", free_bytes: 50, total_bytes: 100, measured_at: new Date(start + 5 * WORKER_BEAT_BUCKET_MS + 10_000).toISOString() }]);
    expect(overview.counters.find((c) => c.kind === "secret_scan_redactions")).toMatchObject({ total: 2, reason: "measured" });
    // 20 min senere uten nye slag: begge stale
    const later = deriveWorkerOverview(raw, T0 + 20 * 60_000, ["api", "worker"]);
    expect(later.roles.map((r) => r.health)).toEqual(["stale", "stale"]);
  });

  it("read er tenant-skopet: en tenant uten rader får tomme, ikke andres, data", async () => {
    await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-h3-empty', 'E', 'person') ON CONFLICT DO NOTHING`);
    expect(await registry().read("t-h3-empty", T0)).toEqual({ rows: [], beat_buckets: [], first_beat_ms: {}, counter_rows: [] });
  });
});

describe("F: opprydding med injisert klokke", () => {
  it("rader eldre enn 7 døgn og målinger eldre enn 8 døgn slettes - akkurat på fristen beholdes - og kun for egen tenant", async () => {
    await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-h3-prune', 'P', 'person'), ('t-h3-prune2', 'P2', 'person') ON CONFLICT DO NOTHING`);
    const seed = async (tenant: string, id: string, seenAt: number): Promise<void> => {
      await admin.query(
        `INSERT INTO worker_registry (tenant_id, worker_id, role, status, interval_ms, started_at, last_seen_at) VALUES ($1, $2, 'worker', 'running', 30000, $3, $3)`, [tenant, id, new Date(seenAt)]
      );
    };
    const seedM = async (tenant: string, bucket: number): Promise<void> => {
      await admin.query(`INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ($1, 'beat', 'api', $2, 1)`, [tenant, new Date(bucket)]);
    };
    const now = T0 + 30 * 86_400_000;
    await seed("t-h3-prune", "w-exact", now - WORKER_ROW_RETENTION_MS); // akkurat på fristen: beholdes
    await seed("t-h3-prune", "w-old", now - WORKER_ROW_RETENTION_MS - 1);
    await seed("t-h3-prune", "w-new", now - 1_000);
    await seed("t-h3-prune2", "w-old2", now - WORKER_ROW_RETENTION_MS - 1);
    await seedM("t-h3-prune", now - WORKER_MEASUREMENT_RETENTION_MS); // akkurat: beholdes
    await seedM("t-h3-prune", now - WORKER_MEASUREMENT_RETENTION_MS - 1);
    await seedM("t-h3-prune", now - 1_000);
    clock = now;
    const res = await registry().prune("t-h3-prune");
    expect(res).toEqual({ workers_removed: 1, measurements_removed: 1 });
    const left = await admin.query(`SELECT worker_id FROM worker_registry WHERE tenant_id IN ('t-h3-prune', 't-h3-prune2') ORDER BY worker_id`);
    expect(left.rows.map((r) => (r as { worker_id: string }).worker_id)).toEqual(["w-exact", "w-new", "w-old2"]);
    const leftM = await admin.query(`SELECT count(*)::int AS n FROM worker_measurements WHERE tenant_id = 't-h3-prune'`);
    expect(leftM.rows[0]).toEqual({ n: 2 });
  });
});

describe("G: diskmålingene lagres kun som lukket form", () => {
  it("en diskmåling med feilkode lagres uten tall; detail har kun `disk`", async () => {
    clock = T0;
    const reading: DiskReading = { label: "backup", free_bytes: null, total_bytes: null, measured_at: new Date(T0).toISOString(), error: "probe_failed" };
    await registry().beat("t-h3-a", beat({ worker_id: "worker-disk0001", disk: [reading] }));
    const { rows } = await asTenant("t-h3-a", (c) => c.query(`SELECT detail FROM worker_registry WHERE worker_id = 'worker-disk0001'`));
    expect((rows[0] as { detail: unknown }).detail).toEqual({ disk: [reading] });
    await expect(registry().beat("t-h3-a", beat({ worker_id: "worker-disk0002", disk: [{ label: "/etc/passwd", free_bytes: 1, total_bytes: 2, measured_at: new Date(T0).toISOString() }] }))).rejects.toThrow(/disk.label/);
  });
});
