import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import { buildErasurePlanView } from "../src/memory-data-plan.ts";

/**
 * WP-UA2a (migrasjon 310): synk-tilstanden (`knowledge_sync_state`) er avledet av kildene og MÅ følge dem ved sletting. Ekte embedded Postgres, ekte RLS (app-rolle), ekte `ErasureService`.
 * Tilstanden slettes (a) sammen med kildeinstansen i ALLE rom (også health, som har egen RLS-gruppe), (b) sammen med minneområdet og (c) sammen med tenanten; et annet rom, en annen kilde og en
 * annen tenant røres ikke. Et enkeltdokument-omfang rører ikke kildens tilstand. Forhåndsvisningen teller NØYAKTIG det som slettes (ellers avvises en bekreftet sletting som `plan_changed`).
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let service: ErasureService;

const T1 = "tenant-ua2a-erase-1";
const T2 = "tenant-ua2a-erase-2";

const identity = (tenant: string, space: MemorySpace = "personal"): IdentityContext => ({
  person_id: "person-ua2a-owner", tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: "dev-ua2a-erase", channel: "api", auth_strength: "active"
});

/** Én tilstandsrad (listingmarkør) per (tenant, rom, instans) - skrevet av administratoren, så testen ikke avhenger av portens implementasjon. */
async function plantState(tenant: string, space: MemorySpace, instance: string, kind: "listing_cursor" | "listing_watermark" | "ingest_checkpoint" = "listing_cursor", key = ""): Promise<void> {
  await adminPool.query(
    `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, state_key, cursor_value, watermark_at, generation)
     VALUES ($1, $2, 'google_drive', $3, $4, $5, $6, now(), 1)`,
    [tenant, space, instance, kind, key, kind === "listing_watermark" ? null : `c-${randomUUID()}`]
  );
}
async function states(where = "true", values: unknown[] = []): Promise<string[]> {
  const { rows } = await adminPool.query(
    `SELECT tenant_id || '/' || memory_space_id || '/' || source_instance_id || '/' || state_kind || '/' || state_key AS id FROM knowledge_sync_state WHERE ${where} ORDER BY 1`,
    values
  );
  return rows.map((r: { id: string }) => r.id);
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ua2a-erase-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_ua2a_erase LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_ua2a_erase");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T1}','E1','person'), ('${T2}','E2','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-ua2a-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-ua2a-owner','${T1}'), ('person-ua2a-owner','${T2}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES
      ('ms-e1-personal','${T1}','personal'), ('ms-e1-business','${T1}','business'), ('ms-e1-health','${T1}','health'),
      ('ms-e2-personal','${T2}','personal');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_ua2a_erase", password: "pw2" });
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-ua2a-owner", owner_tenants: [T1, T2] }
  });
  service = new ErasureService(appPool, policy, new LocalHashEmbedding());
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("A: kildeinstans-omfanget sletter kildens tilstand i alle rom (også health) - og kun den kilden i den tenanten", () => {
  it("alle tre tilstandstypene for instansen forsvinner i personal, business og health; annen instans og annen tenant står igjen; forhåndsvisning = utført", async () => {
    for (const space of ["personal", "business", "health"] as const) {
      await plantState(T1, space, "drive:src-a");
      await plantState(T1, space, "drive:src-a", "listing_watermark");
    }
    await plantState(T1, "personal", "drive:src-a", "ingest_checkpoint", "run-1");
    await plantState(T1, "personal", "drive:src-b");
    await plantState(T2, "personal", "drive:src-a"); // samme instans-id i en ANNEN tenant
    expect(await states("source_instance_id = 'drive:src-a'")).toHaveLength(8);

    const scope = { type: "knowledge_source" as const, tenant_id: T1, source_type: "google_drive", source_instance_id: "drive:src-a" };
    const preview = await service.previewErasure(scope);
    expect(preview.affected["knowledge_sync_state"]).toBe(7);
    // `ERASURE_DERIVED_TABLES` styrer KUN merkelappen «avledet» i eierens planvisning; selve slettingen kommer fra `plan.ts` og er uavhengig av settet (en mutant som tar tabellen ut av settet er atferdslik for slettingen, og kun denne linjen ser den).
    expect(buildErasurePlanView(scope, preview).deleted).toContainEqual({ table: "knowledge_sync_state", count: 7, class: "derived" });
    const result = await service.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(T1) });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_sync_state"]).toBe(7);
    expect(await states(`tenant_id = $1 AND source_instance_id = 'drive:src-a'`, [T1])).toEqual([]);
    expect(await states("source_instance_id = 'drive:src-b'")).toEqual([`${T1}/personal/drive:src-b/listing_cursor/`]);
    expect(await states("source_instance_id = 'drive:src-a'")).toEqual([`${T2}/personal/drive:src-a/listing_cursor/`]);
  });

  it("en annen kildetype med samme instans-id røres ikke", async () => {
    await adminPool.query(
      `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, generation) VALUES ($1, 'personal', 'github', 'drive:src-b', 'listing_cursor', 1)`,
      [T1]
    );
    const result = await service.executeErasure({
      scope: { type: "knowledge_source", tenant_id: T1, source_type: "google_drive", source_instance_id: "drive:src-b" }, requestId: `req-${randomUUID()}`, identity: identity(T1)
    });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_sync_state"]).toBe(1);
    expect(await states("source_type = 'github'")).toEqual([`${T1}/personal/drive:src-b/listing_cursor/`]);
    await adminPool.query("DELETE FROM knowledge_sync_state WHERE source_type = 'github'");
  });
});

describe("B: minneområde-omfanget sletter kun det rommets tilstand", () => {
  it("business tømmes; personal og health i samme tenant og alle rom i annen tenant står igjen", async () => {
    await adminPool.query("DELETE FROM knowledge_sync_state");
    for (const space of ["personal", "business", "health"] as const) await plantState(T1, space, "drive:space");
    await plantState(T2, "personal", "drive:space");
    const scope = { type: "memory_space" as const, tenant_id: T1, memory_space_id: "business" as const };
    const preview = await service.previewErasure(scope);
    expect(preview.affected["knowledge_sync_state"]).toBe(1);
    const result = await service.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(T1, "business") });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_sync_state"]).toBe(1);
    expect(await states()).toEqual([`${T1}/health/drive:space/listing_cursor/`, `${T1}/personal/drive:space/listing_cursor/`, `${T2}/personal/drive:space/listing_cursor/`]);
  });
});

describe("C: enkeltdokument-omfanget rører ikke kildens tilstand (tilstanden er per kilde, ikke per dokument)", () => {
  it("slettingen av ett dokument lar markør og målepunkt stå", async () => {
    await adminPool.query(
      `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash)
       VALUES ('kd-ua2a-doc', $1, 'personal', 'google_drive', 'drive:space', 'f1', 'test://f1', 'f1', 'innhold', 'text/plain', 'h1')`,
      [T1]
    );
    const before = await states();
    const result = await service.executeErasure({
      scope: { type: "knowledge_document", tenant_id: T1, knowledge_document_id: "kd-ua2a-doc" }, requestId: `req-${randomUUID()}`, identity: identity(T1)
    });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_documents"]).toBe(1);
    expect(await states()).toEqual(before);
  });
});

describe("D: tenant-omfanget sletter all tilstand i tenanten (alle rom), og kun den", () => {
  it("T1 tømmes i personal og health; T2 står igjen", async () => {
    await plantState(T1, "personal", "drive:tenant-wide", "ingest_checkpoint", "run-9");
    const scope = { type: "tenant" as const, tenant_id: T1 };
    const preview = await service.previewErasure(scope);
    expect(preview.affected["knowledge_sync_state"]).toBe(3);
    const result = await service.executeErasure({ scope, requestId: `req-${randomUUID()}`, identity: identity(T1) });
    expect(result.status).toBe("completed");
    expect(result.record_counts["knowledge_sync_state"]).toBe(3);
    expect(await states()).toEqual([`${T2}/personal/drive:space/listing_cursor/`]);
  });
});
