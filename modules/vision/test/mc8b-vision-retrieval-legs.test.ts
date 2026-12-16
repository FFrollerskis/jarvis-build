import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { LocalHashEmbedding } from "@jarvis/memory";
import { VisionCameraService } from "../src/cameras.ts";
import { VisionEmbeddingService } from "../src/embeddings.ts";
import { VisionInventoryService } from "../src/inventory.ts";
import { VisionLastSeenService } from "../src/last-seen.ts";
import { VisionService } from "../src/service.ts";
import { VisionSnapshotService } from "../src/snapshots.ts";
import type { StorageAdapter } from "../src/storage.ts";

/**
 * WP-MC8b DA2 (vision): SKRIPTET POOL - hver vision-inngang får en FREMMED tenant-rad, en annen persons rad og en rad fra et uautorisert rom på kjent posisjon, uten database. Beviset for at
 * HVER spørring er koblet til valideringen (ikke bare de DB-testen tilfeldigvis eksponerer): rom, kameraer (3), hendelser (4), retensjon, inventar, vektorsøk, «sist sett», bildemetadata og -lesing.
 */
const A = "mc8b-vis-a";
const B = "mc8b-vis-b";
const OWNER = "person-owner";
const OTHER = "person-other";

interface Call {
  sql: string;
  params: unknown[];
}
type Handler = (sql: string, params: unknown[]) => unknown[] | undefined;

function scriptedPool(handler: Handler): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [], rowCount: 0 };
      if (/set_config/.test(sql)) return { rows: [], rowCount: 0 };
      if (/information_schema\.columns/.test(sql)) return { rows: [{ has: false }], rowCount: 1 };
      const rows = handler(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, calls };
}

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
  const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

afterEach(() => vi.restoreAllMocks());

/** Fire rader: fremmed tenant, annen person, uautorisert rom og egen rad - i den rekkefølgen. */
function fourRows(make: (id: string, tenant: string, space: string, person: string) => Record<string, unknown>, prefix: string): Array<Record<string, unknown>> {
  return [make(`${prefix}-foreign-tenant`, B, "home", OWNER), make(`${prefix}-other-person`, A, "home", OTHER), make(`${prefix}-wrong-space`, A, "personal", OWNER), make(`${prefix}-own`, A, "home", OWNER)];
}
const REASONS = (reports: Array<{ violations: readonly RetrievalViolation[] }>): string[] => reports.flatMap((r) => r.violations.map((v) => v.reason)).sort();

describe("VisionService: rom, hendelser, kilde-hendelse, retensjon", () => {
  const room = (id: string, tenant: string, space: string, person: string) => ({ room_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, name: id });
  const event = (id: string, tenant: string, space: string, person: string) => ({ observation_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, event_type: "object_detected", object_label: "x" });

  it("listRooms: kun egen rad (tenant, rom og person valideres)", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_rooms/.test(sql) ? fourRows(room, "r") : undefined));
    const rooms = await new VisionService(pool, { guard }).listRooms(A, "home", OWNER);
    expect(rooms.map((r) => r.room_id)).toEqual(["r-own"]);
    expect(REASONS(reports)).toEqual(["person_mismatch", "space_not_authorized", "tenant_mismatch"]);
    expect(reports.every((r) => r.entry === "vision:VisionService.listRooms")).toBe(true);
  });

  it("getRecentEvents: kun egne rader, og rekkefølgen bevares", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_event_observations/.test(sql) ? [...fourRows(event, "e"), event("e-own-2", A, "home", OWNER)] : undefined));
    const events = await new VisionService(pool, { guard }).getRecentEvents(A, "home", OWNER);
    expect(events.map((e) => e.observation_id)).toEqual(["e-own", "e-own-2"]);
    expect(guard.violations).toBe(3);
  });

  it("getLastSeen: en fremmed rad først gir null (fail-closed), og med en egen rad etter gis den egne", async () => {
    const { guard } = collectingGuard();
    const first = scriptedPool((sql) => (/FROM vision_event_observations/.test(sql) ? [event("e-foreign", B, "home", OWNER)] : undefined));
    expect(await new VisionService(first.pool, { guard }).getLastSeen(A, "home", OWNER, "x")).toBeNull();
    const second = scriptedPool((sql) => (/FROM vision_event_observations/.test(sql) ? fourRows(event, "e") : undefined));
    expect((await new VisionService(second.pool, { guard }).getLastSeen(A, "home", OWNER, "x"))?.observation_id).toBe("e-own");
  });

  it("findBySourceEvent: en fremmed rad gir null", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_event_observations/.test(sql) ? [event("e-foreign", B, "home", OWNER)] : undefined));
    expect(await new VisionService(pool, { guard }).findBySourceEvent(A, "home", OWNER, { source_type: "t", source_instance_id: "i", source_event_id: "e" })).toBeNull();
    expect(guard.violations).toBe(1);
  });

  it("getRetentionPolicy / getRetentionView: en fremmed rad gir null / standardvinduene (aldri den andres dager)", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_retention_policies/.test(sql) ? [{ tenant_id: B, memory_space_id: "home", retention_days: 365, snapshot_retention_days: 90, updated_at: "2026-01-01T00:00:00Z" }] : undefined));
    const svc = new VisionService(pool, { guard });
    expect(await svc.getRetentionPolicy(A, "home")).toBeNull();
    expect((await svc.getRetentionView(A, "home")).configured).toBe(false);
  });
});

describe("VisionCameraService: getCamera, listCameras, listEnabledForPolling", () => {
  const camera = (id: string, tenant: string, space: string, person: string) => ({ camera_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, label: id, source_type: "home_assistant" });

  it("getCamera og listCameras: kun egen rad (tenant, rom og person)", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_cameras/.test(sql) ? fourRows(camera, "c") : undefined));
    const svc = new VisionCameraService(pool, { guard });
    expect((await svc.getCamera(A, "home", OWNER, "c-own"))?.camera_id).toBe("c-own");
    expect((await svc.listCameras(A, "home", OWNER)).map((c) => c.camera_id)).toEqual(["c-own"]);
  });

  it("getCamera: en fremmed rad gir null", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_cameras/.test(sql) ? [camera("c-foreign", B, "home", OWNER)] : undefined));
    expect(await new VisionCameraService(pool, { guard }).getCamera(A, "home", OWNER, "c-foreign")).toBeNull();
  });

  it("listEnabledForPolling: på tvers av personer, men tenant og rom valideres (annen person er lov, fremmed tenant og annet rom er det ikke)", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_cameras/.test(sql) ? fourRows(camera, "c") : undefined));
    const list = await new VisionCameraService(pool, { guard }).listEnabledForPolling(A, "home", "home_assistant");
    expect(list.map((c) => c.camera_id)).toEqual(["c-other-person", "c-own"]);
    expect(REASONS(reports)).toEqual(["space_not_authorized", "tenant_mismatch"]);
  });
});

describe("VisionInventoryService.list (og find)", () => {
  const item = (id: string, tenant: string, space: string, person: string) => ({
    item_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, room_id: "r", room_name: "Stua", object_label: "nøkler", confidence: 0.9, seen_count: 1,
    first_seen_at: "2026-11-18T12:00:00Z", last_seen_at: "2026-11-18T12:00:00Z", expires_at: "2027-11-18T12:00:00Z"
  });

  it("kun egen rad blir et inventarelement", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_inventory_items/.test(sql) ? fourRows(item, "i") : undefined));
    const svc = new VisionInventoryService(pool, { guard, now: () => new Date("2026-11-18T12:30:00Z") });
    expect((await svc.list(A, "home", OWNER)).map((i) => i.item_id)).toEqual(["i-own"]);
    expect((await svc.find(A, "home", OWNER, "nøkler")).map((i) => i.item_id)).toEqual(["i-own"]);
    expect(guard.violations).toBe(6);
  });
});

describe("VisionEmbeddingService.searchObjects og VisionLastSeenService.whereLastSeen", () => {
  const hit = (id: string, tenant: string, space: string, person: string) => ({
    observation_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, object_label: "nøkler", room_id: null, room_name: null, observed_at: "2026-11-18T12:00:00Z",
    confidence: 0.9, has_snapshot: false, source_type: "home_assistant", source_instance_id: "cam", similarity: 0.95
  });

  it("searchObjects: en fremmed nærmeste nabo fjernes, og de interne kolonnene lekker ikke ut", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM memory_vectors v/.test(sql) ? fourRows(hit, "m") : undefined));
    const svc = new VisionEmbeddingService(pool, new LocalHashEmbedding(), { guard });
    const matches = await svc.searchObjects(A, "home", OWNER, "nøkler");
    expect(matches.map((m) => m.observation_id)).toEqual(["m-own"]);
    expect(Object.keys(matches[0] as object)).not.toContain("tenant_id");
    expect(guard.violations).toBe(3);
  });

  it("whereLastSeen: eksakt treff fra en fremmed tenant/person/rom gir «ikke funnet»", async () => {
    const { guard } = collectingGuard();
    const foreignOnly = scriptedPool((sql) => (/FROM vision_event_observations o/.test(sql) ? fourRows(hit, "w").slice(0, 3) : undefined));
    const svc = new VisionLastSeenService(foreignOnly.pool, { guard });
    expect((await svc.whereLastSeen(A, "home", OWNER, "nøkler")).found).toBe(false);
    const withOwn = scriptedPool((sql) => (/FROM vision_event_observations o/.test(sql) ? fourRows(hit, "w") : undefined));
    const answer = await new VisionLastSeenService(withOwn.pool, { guard }).whereLastSeen(A, "home", OWNER, "nøkler");
    expect(answer.found).toBe(true);
    expect(answer.last?.observation_id).toBe("w-own");
    expect(answer.earlier).toEqual([]);
  });
});

describe("VisionSnapshotService.getMetadata og read", () => {
  const sha = "a".repeat(64);
  const snapshot = (id: string, tenant: string, space: string, person: string) => ({
    snapshot_id: id, tenant_id: tenant, memory_space_id: space, person_id: person, camera_id: "cam", storage_backend: "scripted", storage_key: VisionSnapshotService.storageKeyFor(tenant, id),
    media_type: "image/jpeg", byte_length: 3, sha256: sha, state: "stored"
  });
  function storage(): { adapter: StorageAdapter; gets: string[] } {
    const gets: string[] = [];
    const adapter: StorageAdapter = {
      backend: "scripted",
      put: async () => undefined,
      get: async (key) => {
        gets.push(key);
        return new Uint8Array([1, 2, 3]);
      },
      delete: async () => ({ existed: true }),
      exists: async () => true
    };
    return { adapter, gets };
  }

  it("getMetadata: en fremmed rad gir null, og read slår aldri opp et fremmed objekt", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/FROM vision_snapshots/.test(sql) ? [snapshot("s-foreign", B, "home", OWNER)] : undefined));
    const { adapter, gets } = storage();
    const svc = new VisionSnapshotService(pool, adapter, new VisionService(pool, { guard }), { guard });
    expect(await svc.getMetadata(A, "home", OWNER, "s-foreign")).toBeNull();
    expect(await svc.read(A, "home", OWNER, "s-foreign")).toBeNull();
    expect(gets).toEqual([]);
  });

  it("read: en egen rad hvis lagringsnøkkel peker inn i en annen tenants prefiks leses ikke (lagringsadapteren kalles aldri)", async () => {
    const { guard } = collectingGuard();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const own = snapshot("s-own", A, "home", OWNER);
    const { pool } = scriptedPool((sql) => (/FROM vision_snapshots/.test(sql) ? [{ ...own, storage_key: VisionSnapshotService.storageKeyFor(B, "s-victim") }] : undefined));
    const { adapter, gets } = storage();
    const svc = new VisionSnapshotService(pool, adapter, new VisionService(pool, { guard }), { guard });
    expect(await svc.read(A, "home", OWNER, "s-own")).toBeNull();
    expect(gets).toEqual([]);
  });

  it("read: en egen rad med egen nøkkel leses som før (ingen atferdsendring for legitime kall)", async () => {
    const { guard } = collectingGuard();
    const own = snapshot("s-own", A, "home", OWNER);
    const bytes = new Uint8Array([1, 2, 3]);
    const { createHash } = await import("node:crypto");
    const row = { ...own, sha256: createHash("sha256").update(bytes).digest("hex") };
    const { pool } = scriptedPool((sql) => (/FROM vision_snapshots/.test(sql) ? [row] : undefined));
    const { adapter, gets } = storage();
    const svc = new VisionSnapshotService(pool, adapter, new VisionService(pool, { guard }), { guard });
    const read = await svc.read(A, "home", OWNER, "s-own");
    expect(Array.from(read?.bytes ?? [])).toEqual([1, 2, 3]);
    expect(gets).toEqual([VisionSnapshotService.storageKeyFor(A, "s-own")]);
    expect(guard.violations).toBe(0);
  });
});
