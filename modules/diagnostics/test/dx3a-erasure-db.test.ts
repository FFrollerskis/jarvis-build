import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ERASURE_DERIVED_TABLES, ErasureService, buildErasurePlanView, erasureRetainedFor } from "@jarvis/erasure";
import { IncidentService } from "@jarvis/incidents";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { runDiagnosticProjection } from "../src/projector.ts";

/**
 * WP-DX3a: diagnosetabellene er AVLEDET av hendelsene og skal aldri overleve sletting. Ekte `ErasureService` mot ekte Postgres: et slettet minneområde (og en slettet tenant) etterlater
 * ingen rad i noen av de tre tabellene; andre rom og tenanter røres ikke.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let service: ErasureService;
let incidents: IncidentService;
const A = "tenant-dx3er-a";
const B = "tenant-dx3er-b";
const OWNER = "person-dx3er-owner";
const TABLES = ["fault_fingerprints", "incident_fingerprint_matches", "incident_edges"] as const;

const identity = (tenant: string): IdentityContext => ({
  person_id: OWNER, tenant_id: tenant, memory_space_id: "business", session_id: `sess-${tenant}`, device_id: "dev-dx3er", channel: "api", auth_strength: "active"
});

async function seed(tenant: string, space: MemorySpace, subject: string): Promise<void> {
  const open = async () => {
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
  await open();
  await project();
}

const rows = async (tenant: string, space: string): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = ((await admin.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1 AND memory_space_id = $2`, [tenant, space])).rows[0] as { n: number }).n;
  return out;
};
const NONE = { fault_fingerprints: 0, incident_fingerprint_matches: 0, incident_edges: 0 };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx3er-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx3er LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_dx3er");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','business'), ('${B}','B','business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${A}'), ('${OWNER}','${B}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES
      ('ms-dx3er-a-business','${A}','business'), ('ms-dx3er-a-personal','${A}','personal'), ('ms-dx3er-b-business','${B}','business');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_dx3er", password: "pw2" });
  incidents = new IncidentService(app);
  service = new ErasureService(app, new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(),
    authority: { owner_person_id: OWNER, owner_tenants: [A, B] }
  }), new LocalHashEmbedding());
  await seed(A, "business", "conn-er-a-business");
  await seed(A, "personal", "conn-er-a-personal");
  await seed(B, "business", "conn-er-b-business");
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("sletteplanens klassifisering", () => {
  it("alle tre tabellene er avledet data, og ved personsletting beholdes avtrykket sammen med hendelsene (ingen personbundne data)", () => {
    for (const table of TABLES) expect(ERASURE_DERIVED_TABLES.has(table), table).toBe(true);
    const kept = erasureRetainedFor("person").find((r) => r.id === "person_scope_shared_data")!;
    expect(kept.tables).toEqual(expect.arrayContaining(["incidents", "fault_fingerprints"]));
    for (const scope of ["memory_space", "tenant"] as const) expect(erasureRetainedFor(scope).flatMap((r) => r.tables), scope).not.toContain("fault_fingerprints");
  });
});

describe("sletting av et minneområde", () => {
  it("forhåndsvisningen teller avtrykket, og utførelsen etterlater ingen diagnoserad i rommet; andre rom og tenanter urørt", async () => {
    const before = await rows(A, "business");
    expect(Object.values(before).every((x) => x > 0), JSON.stringify(before)).toBe(true);
    const otherSpace = await rows(A, "personal");
    const otherTenant = await rows(B, "business");
    const scope = { type: "memory_space" as const, tenant_id: A, memory_space_id: "business" as const };
    const preview = await service.previewErasure(scope);
    expect(preview.affected["fault_fingerprints"]).toBe(before["fault_fingerprints"]);
    // Planvisningen merker avtrykkene som AVLEDET (treff og kanter kaskaderer og telles ikke for seg).
    expect(buildErasurePlanView(scope, preview).deleted.find((t) => t.table === "fault_fingerprints")).toEqual({ table: "fault_fingerprints", count: before["fault_fingerprints"], class: "derived" });
    const result = await service.executeErasure({ scope, requestId: "req-dx3er-space-1", identity: identity(A) });
    expect(result.status, result.error).toBe("completed");
    expect(await rows(A, "business")).toEqual(NONE);
    expect(await rows(A, "personal")).toEqual(otherSpace);
    expect(await rows(B, "business")).toEqual(otherTenant);
  });
});

describe("sletting av en tenant", () => {
  it("fjerner diagnoseradene i alle rom, uten å røre andre tenanter", async () => {
    const otherTenant = await rows(B, "business");
    const result = await service.executeErasure({ scope: { type: "tenant", tenant_id: A }, requestId: "req-dx3er-tenant-1", identity: identity(A) });
    expect(result.status, result.error).toBe("completed");
    for (const space of ["business", "personal"]) expect(await rows(A, space), space).toEqual(NONE);
    expect(await rows(B, "business")).toEqual(otherTenant);
  });
});
