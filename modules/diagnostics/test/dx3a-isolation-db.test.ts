import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { IncidentService } from "@jarvis/incidents";
import { runDiagnosticProjection } from "../src/projector.ts";

/**
 * WP-DX3a: isolasjon og uforanderlighet for de tre diagnosetabellene (migrasjon 251) med de EKTE begrensningene - negative A/B-bevis mot rå SQL som omgår tjenesten.
 * Den generiske fabrikken i `modules/core/test/fixtures/isolation-factories` dekker fingeravtrykket; treff og kanter har vakter og sammensatte fremmednøkler som bevises her.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let incidents: IncidentService;
const A = "tenant-dx3iso-a";
const B = "tenant-dx3iso-b";
const TABLES = ["fault_fingerprints", "incident_fingerprint_matches", "incident_edges"] as const;

interface Seeded { tenant: string; space: MemorySpace; first: string; second: string; fingerprint: string }
let a: Seeded;
let b: Seeded;
let aPersonal: Seeded;

/** To hendelser (samme avtrykk, den første løst) og prosjektoren: avtrykk, to treff og en recurred_as-kant. */
async function seed(tenant: string, space: MemorySpace, subject: string): Promise<Seeded> {
  const open = async (): Promise<string> => {
    const r = await incidents.openFromFact(tenant, space, {
      source_kind: "provider", subject, title: "t", severity: "normal", observed_at: new Date().toISOString(),
      evidence: { source_type: "health_check", source_ref: subject, summary: "s" }
    });
    if (r.action === "suppressed") throw new Error("suppressed");
    return r.incident.incident_id;
  };
  const project = () => runDiagnosticProjection({ pool: app, log: () => undefined }, { tenantId: tenant, spaceId: space, limit: 50 });
  const first = await open();
  await project();
  await incidents.resolveByCheck(tenant, space, first, {
    source_type: "health_check", summary: "ok", observed_at: new Date().toISOString(), verified_by: "source_recheck", basis: "b", reason: "borte"
  });
  await admin.query("UPDATE incidents SET updated_at = now() - interval '3 days' WHERE incident_id = $1", [first]);
  const second = await open();
  await project();
  const fp = (await admin.query("SELECT fingerprint_id FROM incident_fingerprint_matches WHERE incident_id = $1", [second])).rows[0] as { fingerprint_id: string };
  return { tenant, space, first, second, fingerprint: fp.fingerprint_id };
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx3iso-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx3iso LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_dx3iso");
  await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','business'), ('${B}','B','business')`);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_dx3iso", password: "pw2" });
  incidents = new IncidentService(app);
  a = await seed(A, "business", "conn-iso-a");
  b = await seed(B, "business", "conn-iso-b");
  aPersonal = await seed(A, "personal", "conn-iso-personal");
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

/** Kjører i en app-rolle-transaksjon med valgt kontekst og RULLER ALLTID tilbake. */
async function asApp<T>(tenant: string, spaces: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', $2, true)", [tenant, spaces]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/** Administrator-transaksjon (omgår RLS), rulles alltid tilbake. */
async function asAdmin<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const n = async (c: pg.PoolClient | pg.Pool, sql: string, params: unknown[] = []): Promise<number> => ((await c.query(sql, params)).rows[0] as { n: number }).n;
const rowsOf = (c: pg.PoolClient, table: string, tenant: string) => n(c, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenant]);

const fingerprintValues = (tenant: string, space: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  fingerprint_id: `flt-${randomUUID()}`, tenant_id: tenant, memory_space_id: space, signature_version: 1, signature_hash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
  source_kind: "watchdog", subject_ref: "database", failure_class: "health_check", component_id: "core.watchdog", ...over
});
const insert = (c: pg.PoolClient, table: string, values: Record<string, unknown>) => {
  const keys = Object.keys(values);
  return c.query(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, keys.map((k) => values[k]));
};
const matchValues = (tenant: string, space: string, incident: string, fp: string | null, version = 7): Record<string, unknown> => ({
  tenant_id: tenant, memory_space_id: space, incident_id: incident, signature_version: version, outcome: fp === null ? "insufficient_features" : "matched", fingerprint_id: fp
});
const edgeValues = (tenant: string, space: string, from: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  tenant_id: tenant, memory_space_id: space, from_incident_id: from, kind: "depends_on", to_kind: "component", to_ref: "x-component", basis: "same_dependency", truth: "PROVISIONAL", ...over
});

describe("A: oppsett - RLS, policyer og rettigheter", () => {
  it("hver tabell har ENABLE + FORCE RLS, en permissiv tenant-policy og en RESTRIKTIV rom-policy", async () => {
    for (const table of TABLES) {
      const c = (await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass", [table])).rows[0];
      expect(c, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = (await admin.query("SELECT policyname, permissive FROM pg_policies WHERE tablename = $1 ORDER BY policyname", [table])).rows;
      expect(p, table).toEqual([{ policyname: `${table}_space`, permissive: "RESTRICTIVE" }, { policyname: `${table}_tenant`, permissive: "PERMISSIVE" }]);
    }
  });

  it("app-rollen har SELECT/INSERT/DELETE, aldri TRUNCATE/REFERENCES/TRIGGER, og UPDATE kun på fingeravtrykkets teller, først-sett og sist-sett", async () => {
    const has = async (t: string, p: string) => ((await admin.query("SELECT has_table_privilege('jarvis_app', $1, $2) AS v", [t, p])).rows[0] as { v: boolean }).v;
    for (const table of TABLES) {
      for (const p of ["SELECT", "INSERT", "DELETE"]) expect(await has(table, p), `${table} ${p}`).toBe(true);
      for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER", "UPDATE"]) expect(await has(table, p), `${table} ${p}`).toBe(false);
    }
    const columns = (await admin.query(
      "SELECT table_name, column_name FROM information_schema.column_privileges WHERE grantee = 'jarvis_app' AND privilege_type = 'UPDATE' AND table_name = ANY($1) ORDER BY 1, 2",
      [[...TABLES]]
    )).rows;
    expect(columns).toEqual(["first_seen_at", "last_seen_at", "occurrence_count"].map((column_name) => ({ table_name: "fault_fingerprints", column_name })));
  });
});

describe("B: tenant- og minneområde-isolasjon (negativ A/B)", () => {
  it("hver tabell har rader for A og B; hver ser kun sine egne", async () => {
    for (const table of TABLES) {
      expect(await n(admin, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [A]), table).toBeGreaterThan(0);
      expect(await n(admin, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [B]), table).toBeGreaterThan(0);
      await asApp(A, "business", async (c) => {
        expect(await rowsOf(c, table, A), `${table}: egne`).toBeGreaterThan(0);
        expect(await rowsOf(c, table, B), `${table}: fremmede`).toBe(0);
      });
      await asApp(B, "business", async (c) => expect(await rowsOf(c, table, A), `${table}: B ser A`).toBe(0));
    }
  });

  it("rom-konteksten filtrerer: personal-rader er usynlige i en business-kjøring og omvendt", async () => {
    for (const table of TABLES) {
      const visible = (spaces: string) => asApp(A, spaces, (c) => n(c, `SELECT count(*)::int AS n FROM ${table} WHERE memory_space_id = 'personal'`));
      expect(await visible("business"), table).toBe(0);
      expect(await visible("personal"), table).toBeGreaterThan(0);
    }
  });

  it("uten kontekst er alt usynlig", async () => {
    for (const table of TABLES) {
      const client = await app.connect();
      try {
        expect(await n(client, `SELECT count(*)::int AS n FROM ${table}`), table).toBe(0);
      } finally {
        client.release();
      }
    }
  });

  it("WITH CHECK: A kan ikke skrive en rad merket B eller et annet rom", async () => {
    await asApp(A, "business", async (c) => {
      await expect(insert(c, "fault_fingerprints", fingerprintValues(B, "business"))).rejects.toThrow(/row-level security/);
    });
    await asApp(A, "business", async (c) => {
      await expect(insert(c, "fault_fingerprints", fingerprintValues(A, "personal"))).rejects.toThrow(/row-level security/);
    });
    for (const [tenant, space, incident] of [[B, "business", b.second], [A, "personal", aPersonal.second]] as const) {
      await asApp(A, "business", async (c) => {
        await expect(insert(c, "incident_fingerprint_matches", matchValues(tenant, space, incident, null))).rejects.toThrow(/row-level security|diagnostic_scope_mismatch/);
      });
      await asApp(A, "business", async (c) => {
        await expect(insert(c, "incident_edges", edgeValues(tenant, space, incident))).rejects.toThrow(/row-level security|diagnostic_scope_mismatch/);
      });
    }
  });

  it("WITH CHECK alene (brukertriggerne slått av, ingen RETURNING) avviser rader merket en annen tenant eller et annet rom", async () => {
    // Uten RETURNING: ellers ville lese-policyen (USING) maskert en svekket WITH CHECK.
    const plain = (c: pg.PoolClient, table: string, values: Record<string, unknown>) => {
      const keys = Object.keys(values);
      return c.query(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, keys.map((k) => values[k]));
    };
    await admin.query("ALTER TABLE incident_fingerprint_matches DISABLE TRIGGER USER; ALTER TABLE incident_edges DISABLE TRIGGER USER");
    try {
      for (const [tenant, space, incident] of [[B, "business", b.second], [A, "personal", aPersonal.second]] as const) {
        for (const [table, values] of [
          ["fault_fingerprints", fingerprintValues(tenant, space)],
          ["incident_fingerprint_matches", matchValues(tenant, space, incident, null)],
          ["incident_edges", edgeValues(tenant, space, incident)]
        ] as const) {
          await asApp(A, "business", async (c) => expect(plain(c, table, values), `${table} ${tenant}/${space}`).rejects.toThrow(/row-level security/));
        }
      }
    } finally {
      await admin.query("ALTER TABLE incident_fingerprint_matches ENABLE TRIGGER USER; ALTER TABLE incident_edges ENABLE TRIGGER USER");
    }
  });
});

describe("C: tenant/rom-bindingen holder selv for en skriver uten RLS (trigger og sammensatt fremmednøkkel)", () => {
  const mismatch = /diagnostic_scope_mismatch/;

  it("treff: hendelsen og avtrykket må ligge i samme (tenant, rom) som raden", async () => {
    await asAdmin(async (c) => expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", b.first, null))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", aPersonal.first, null))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", a.first, b.fingerprint))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", a.first, aPersonal.fingerprint))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect((await insert(c, "incident_fingerprint_matches", matchValues(A, "business", a.first, a.fingerprint))).rowCount).toBe(1));
  });

  it("kanter: både fra- og til-hendelsen må ligge i samme (tenant, rom)", async () => {
    await asAdmin(async (c) => expect(insert(c, "incident_edges", edgeValues(A, "business", b.first))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect(insert(c, "incident_edges", edgeValues(A, "business", aPersonal.first))).rejects.toThrow(mismatch));
    const to = (incident: string) => edgeValues(A, "business", a.first, { kind: "recurred_as", to_kind: "incident", to_ref: incident, to_incident_id: incident, basis: "same_fingerprint" });
    await asAdmin(async (c) => expect(insert(c, "incident_edges", to(b.second))).rejects.toThrow(mismatch));
    await asAdmin(async (c) => expect(insert(c, "incident_edges", to(aPersonal.second))).rejects.toThrow(mismatch));
  });

  it("uten brukertriggerne stopper den sammensatte fremmednøkkelen fortsatt en kryss-tenant-referanse", async () => {
    await asAdmin(async (c) => {
      await c.query("ALTER TABLE incident_fingerprint_matches DISABLE TRIGGER USER; ALTER TABLE incident_edges DISABLE TRIGGER USER");
      await c.query("SAVEPOINT s");
      await expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", b.first, null))).rejects.toThrow(/foreign key/);
      await c.query("ROLLBACK TO SAVEPOINT s");
      await expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", a.first, b.fingerprint))).rejects.toThrow(/foreign key/);
      await c.query("ROLLBACK TO SAVEPOINT s");
      await expect(insert(c, "incident_edges", edgeValues(A, "business", b.first))).rejects.toThrow(/foreign key/);
      await c.query("ROLLBACK TO SAVEPOINT s");
      await expect(insert(c, "incident_edges", edgeValues(A, "business", a.first, { kind: "recurred_as", to_kind: "incident", to_ref: b.second, to_incident_id: b.second, basis: "same_fingerprint" }))).rejects.toThrow(/foreign key/);
    });
  });
});

describe("D: runtime-rollen kan ikke endre eller slette et treff eller en kant; telleren går aldri ned", () => {
  const ctx = <T>(fn: (c: pg.PoolClient) => Promise<T>) => asApp(A, "business", fn);

  it("UPDATE av treff og kant er nektet av rettighetene", async () => {
    await ctx(async (c) => expect(c.query("UPDATE incident_fingerprint_matches SET outcome = 'insufficient_features', fingerprint_id = NULL")).rejects.toThrow(/permission denied/));
    await ctx(async (c) => expect(c.query("UPDATE incident_edges SET basis = 'fk_reference'")).rejects.toThrow(/permission denied/));
  });

  it("direkte DELETE mens hendelsen finnes avvises av vakten", async () => {
    await ctx(async (c) => expect(c.query("DELETE FROM incident_fingerprint_matches WHERE incident_id = $1", [a.first])).rejects.toThrow(/incident_fingerprint_matches_append_only/));
    await ctx(async (c) => expect(c.query("DELETE FROM incident_edges WHERE from_incident_id = $1", [a.first])).rejects.toThrow(/incident_edges_append_only/));
    // Kanten mellom to hendelser (begge finnes): samme vakt, også når den er den eneste raden i setningen.
    await ctx(async (c) => expect(c.query("DELETE FROM incident_edges WHERE from_incident_id = $1 AND kind = 'recurred_as'", [a.first])).rejects.toThrow(/incident_edges_append_only/));
    expect(await n(admin, "SELECT count(*)::int AS n FROM incident_edges WHERE from_incident_id = $1 AND kind = 'recurred_as'", [a.first])).toBe(1);
  });

  it("et avtrykk med treff på levende hendelser kan ikke slettes (kaskaden treffer vakten)", async () => {
    await ctx(async (c) => expect(c.query("DELETE FROM fault_fingerprints WHERE fingerprint_id = $1", [a.fingerprint])).rejects.toThrow(/append_only/));
  });

  it("kun teller og sett-tidene kan oppdateres; telleren kan ikke senkes, først-sett ikke flyttes senere og sist-sett ikke tidligere", async () => {
    const set = (assignment: string) => ctx((c) => c.query(`UPDATE fault_fingerprints SET ${assignment} WHERE fingerprint_id = $1`, [a.fingerprint]));
    await ctx(async (c) => expect(c.query("UPDATE fault_fingerprints SET signature_hash = $1", ["f".repeat(64)])).rejects.toThrow(/permission denied/));
    await ctx(async (c) => expect(c.query("UPDATE fault_fingerprints SET subject_ref = 'x'")).rejects.toThrow(/permission denied/));
    await expect(set("occurrence_count = occurrence_count - 1")).rejects.toThrow(/fault_fingerprints_count_decrease/);
    await expect(set("first_seen_at = first_seen_at + interval '1 second'")).rejects.toThrow(/fault_fingerprints_seen_window_narrowed/);
    await expect(set("last_seen_at = last_seen_at - interval '1 second'")).rejects.toThrow(/fault_fingerprints_seen_window_narrowed/);
    expect((await set("occurrence_count = occurrence_count + 1, first_seen_at = first_seen_at - interval '1 second', last_seen_at = last_seen_at + interval '1 second'")).rowCount).toBe(1);
  });

  it("treff- og kanttid stemples av databasen, uansett hva skriveren sender; avtrykkets tider er hendelsestid fra skriveren (nå når ingen er gitt)", async () => {
    await ctx(async (c) => {
      const given = (await insert(c, "fault_fingerprints", fingerprintValues(A, "business", { first_seen_at: "2000-01-01T00:00:00Z", last_seen_at: "2000-01-02T00:00:00Z" }))).rows[0] as { first_seen_at: Date; last_seen_at: Date };
      expect([given.first_seen_at.toISOString(), given.last_seen_at.toISOString()]).toEqual(["2000-01-01T00:00:00.000Z", "2000-01-02T00:00:00.000Z"]);
      const defaulted = (await insert(c, "fault_fingerprints", fingerprintValues(A, "business"))).rows[0] as { first_seen_at: Date; last_seen_at: Date };
      expect(defaulted.first_seen_at.getFullYear()).toBeGreaterThan(2020);
      expect(defaulted.last_seen_at.getFullYear()).toBeGreaterThan(2020);
      const m = (await insert(c, "incident_fingerprint_matches", { ...matchValues(A, "business", a.first, null), matched_at: "2000-01-01" })).rows[0] as { matched_at: Date };
      expect(m.matched_at.getFullYear()).toBeGreaterThan(2020);
      const e = (await insert(c, "incident_edges", { ...edgeValues(A, "business", a.first), created_at: "2000-01-01" })).rows[0] as { created_at: Date };
      expect(e.created_at.getFullYear()).toBeGreaterThan(2020);
    });
  });
});

describe("E: lukkede verdier og ingen fritekst", () => {
  const check = /check constraint|violates/;
  const bad = async (table: string, values: Record<string, unknown>) => asApp(A, "business", async (c) => expect(insert(c, table, values), JSON.stringify(values)).rejects.toThrow(check));

  it("avtrykk: referanser og koder følger formatet; kontekst har lukkede nøkler og flate strenger", async () => {
    const f = (over: Record<string, unknown>) => fingerprintValues(A, "business", over);
    await bad("fault_fingerprints", f({ subject_ref: "database connection refused" }));
    await bad("fault_fingerprints", f({ subject_ref: "a1".repeat(13) }));
    await bad("fault_fingerprints", f({ component_id: "Not A Component" }));
    await bad("fault_fingerprints", f({ failure_class: "something_else" }));
    await bad("fault_fingerprints", f({ source_kind: "other" }));
    await bad("fault_fingerprints", f({ error_code: "connection refused" }));
    await bad("fault_fingerprints", f({ dependency: "has space" }));
    await bad("fault_fingerprints", f({ signature_hash: "nothex" }));
    await bad("fault_fingerprints", f({ fingerprint_id: "flt-1" }));
    await bad("fault_fingerprints", f({ signature_version: 0 }));
    await bad("fault_fingerprints", f({ occurrence_count: 0 }));
    await bad("fault_fingerprints", f({ features: JSON.stringify({ note: "x" }) }));
    await bad("fault_fingerprints", f({ features: JSON.stringify({ action: { nested: "x" } }) }));
    await bad("fault_fingerprints", f({ features: JSON.stringify({ action: "has space" }) }));
    await bad("fault_fingerprints", f({ features: JSON.stringify({ action: "a".repeat(30) }) }));
    await bad("fault_fingerprints", f({ features: JSON.stringify({ action: 1 }) }));
    await bad("fault_fingerprints", f({ features: JSON.stringify(["x"]) }));
    await asApp(A, "business", async (c) => expect((await insert(c, "fault_fingerprints", f({ features: JSON.stringify({ action: "deploy_service" }) }))).rowCount).toBe(1));
  });

  it("treff: utfall og avtrykk må stemme overens; samme hendelse og versjon kan bare stå én gang", async () => {
    await bad("incident_fingerprint_matches", { ...matchValues(A, "business", a.first, null), outcome: "matched" });
    await bad("incident_fingerprint_matches", { ...matchValues(A, "business", a.first, a.fingerprint), outcome: "insufficient_features" });
    await bad("incident_fingerprint_matches", { ...matchValues(A, "business", a.first, null), outcome: "other" });
    await asApp(A, "business", async (c) => expect(insert(c, "incident_fingerprint_matches", matchValues(A, "business", a.first, null, 1))).rejects.toThrow(/duplicate key/));
  });

  it("kanter: aldri VERIFIED; lukkede slag; hendelsesmål krever samme referanse og aldri seg selv", async () => {
    const e = (over: Record<string, unknown>) => edgeValues(A, "business", a.first, over);
    await bad("incident_edges", e({ truth: "VERIFIED" }));
    await bad("incident_edges", e({ kind: "caused_by" }));
    await bad("incident_edges", e({ to_kind: "server" }));
    await bad("incident_edges", e({ basis: "model_opinion" }));
    await bad("incident_edges", e({ to_ref: "has space" }));
    await bad("incident_edges", e({ to_ref: "x".repeat(26) }));
    await bad("incident_edges", e({ to_kind: "incident", to_ref: a.second }));
    await bad("incident_edges", e({ to_kind: "component", to_incident_id: a.second, to_ref: a.second }));
    await bad("incident_edges", e({ to_kind: "incident", to_ref: a.first, to_incident_id: a.first }));
    await bad("incident_edges", e({ to_kind: "incident", to_ref: "other", to_incident_id: a.second }));
  });
});

describe("F: sletting av hendelsen tar treff og kanter med seg, og kun dem", () => {
  it("app-rollen sletter hendelsen: treff og kanter FRA og TIL den forsvinner; andre rader og avtrykket står igjen", async () => {
    await asApp(A, "business", async (c) => {
      // Samme rekkefølge som sletteplanen: bevisene først, så hendelsen.
      await c.query("DELETE FROM incident_evidence WHERE incident_id = $1", [a.second]);
      await c.query("DELETE FROM incidents WHERE incident_id = $1", [a.second]);
      expect(await n(c, "SELECT count(*)::int AS n FROM incident_fingerprint_matches WHERE incident_id = $1", [a.second])).toBe(0);
      expect(await n(c, "SELECT count(*)::int AS n FROM incident_edges WHERE from_incident_id = $1 OR to_incident_id = $1", [a.second])).toBe(0);
      expect(await n(c, "SELECT count(*)::int AS n FROM incident_fingerprint_matches WHERE incident_id = $1", [a.first])).toBe(1);
      expect(await n(c, "SELECT count(*)::int AS n FROM fault_fingerprints WHERE fingerprint_id = $1", [a.fingerprint])).toBe(1);
    });
  });
});
