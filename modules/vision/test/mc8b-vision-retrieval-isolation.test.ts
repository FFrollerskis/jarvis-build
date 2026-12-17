import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard } from "@jarvis/core";
import { LocalHashEmbedding } from "@jarvis/memory";
import { VisionCameraService, type VisionCamera } from "../src/cameras.ts";
import { VisionClassifier } from "../src/classifier.ts";
import { VisionEmbeddingService } from "../src/embeddings.ts";
import { VisionInventoryService } from "../src/inventory.ts";
import { VisionLastSeenService } from "../src/last-seen.ts";
import { VisionIngestPipeline, type CapturedEventSpec, type IngestContext } from "../src/pipeline.ts";
import { VisionService } from "../src/service.ts";
import { VisionSnapshotService, snapshotKeyBelongsToTenant } from "../src/snapshots.ts";
import { LocalFsStorageAdapter } from "../src/storage.ts";
import type { VisionEventType } from "../src/types.ts";
import { detectionsJson, makeJpeg, ScriptedGateway, seedTenant, startVisionDb, type VisionDb } from "./support/harness.ts";
import { superuserPool, violationRowCount, waitForViolationRows } from "../../core/test/support/mc8b-default-wiring.ts";

/**
 * WP-MC8b DA2 + DA3 (vision): negativ org A/B-test for kamera-/rom-/hendelses-/inventar-/«sist sett»-/vektor-/bilde-retrieval, bevis for validering FØR retur, og gjennomgang av
 * øyeblikksbilde-lagringen (nøkkeleierskap).
 *
 *  1. ÆRLIG RLS (runtime-rollen, NOSUPERUSER/NOBYPASSRLS): org A spør, begge retninger; person-, rom- og tenant-grenser; ukjent/tom tenant.
 *  2. ØDELAGT RLS (simulert): SAMME tjenester på en SUPERUSER-pool. Vision-SQL filtrerer tenant og person eksplisitt, men rommet håndheves kun av RLS: på superuser-poolen ser rå SQL derfor
 *     radene til et ANNET rom i samme tenant. Vakten skal fjerne dem FØR retur og rapportere uten innhold.
 *  3. BILDELAGRING (DA3): en rad hvis `storage_key` peker inn i en annen tenants prefiks leser aldri den andres bytes.
 */
const A = "mc8b-vis-a";
const B = "mc8b-vis-b";
const SHARED = "nøkler";
const UNIQUE: Record<string, string> = { [A]: "alfakopp", [B]: "betakopp" };
const PERSONAL_UNIQUE: Record<string, string> = { [A]: "alfabok", [B]: "betabok" };

interface World {
  tenant: string;
  owner: string;
  other: string;
  roomHome: string;
  roomPersonal: string;
  camHome: VisionCamera;
  camPersonal: VisionCamera;
  snapshotId: string;
  observationIds: string[];
  sourceEventKey: { source_type: string; source_instance_id: string; source_event_id: string };
}

let db: VisionDb;
let root = "";
let storage: LocalFsStorageAdapter;
let vision: VisionService;
let cameras: VisionCameraService;
let snapshots: VisionSnapshotService;
let inventory: VisionInventoryService;
let embeddings: VisionEmbeddingService;
let lastSeen: VisionLastSeenService;
let gateway: ScriptedGateway;
let pipeline: VisionIngestPipeline;
let clock = new Date("2026-11-18T12:00:00.000Z");
let seq = 0;
const W: Record<string, World> = {};
const owned: Record<string, { rooms: Set<string>; cameras: Set<string>; observations: Set<string>; inventory: Set<string>; snapshots: Set<string> }> = {};

const spec = (type: VisionEventType = "motion_detected"): CapturedEventSpec => ({
  source_type: "home_assistant",
  source_event_id: `binary_sensor.motion@mc8b-${++seq}`,
  base_event_type: type,
  observed_at: clock.toISOString(),
  age_ms: 1_000,
  getImage: async () => ({ bytes: makeJpeg(), declared_type: "image/jpeg" })
});

async function drive(world: World, space: MemorySpace, camera: VisionCamera, labels: string[]): Promise<{ observation_ids: string[]; snapshot_id: string | undefined; source_event_id: string }> {
  gateway.text = detectionsJson(labels.map((object_label) => ({ event_type: "object_detected", object_label, confidence: 0.9 })));
  clock = new Date(clock.getTime() + 3_600_000);
  const ctx: IngestContext = { tenant_id: world.tenant, memory_space: space, person_id: world.owner, task_id: `task-${world.tenant}`, session_id: `sess-${world.tenant}` };
  const s = spec();
  const out = await pipeline.processCaptured(ctx, camera, s);
  expect(out.status).toBe("recorded");
  return { observation_ids: out.observation_ids, snapshot_id: out.snapshot_id, source_event_id: s.source_event_id };
}

async function seedWorld(tenant: string, extraEvents: number): Promise<void> {
  const ids = await seedTenant(db, tenant);
  const roomHome = (await vision.createRoom(tenant, "home", { person_id: ids.owner, name: "Stua" })).room_id;
  const roomPersonal = (await vision.createRoom(tenant, "personal", { person_id: ids.owner, name: "Kontoret" })).room_id;
  const reg = (space: MemorySpace, label: string, ref: string, room: string): Promise<VisionCamera> =>
    cameras.registerCamera(tenant, space, { person_id: ids.owner, label, source_type: "home_assistant", source_ref: ref, trigger_entities: ["binary_sensor.motion"], zone_kind: "home", route_policy: space === "home" ? "store_snapshot" : "local_only", cooldown_seconds: 30, room_id: room });
  const camHome = await reg("home", "Inngang", `camera.${tenant.replace(/-/g, "_")}_inngang`, roomHome);
  const camPersonal = await reg("personal", "Kontor", `camera.${tenant.replace(/-/g, "_")}_kontor`, roomPersonal);
  const world: World = { ...ids, roomHome, roomPersonal, camHome, camPersonal, snapshotId: "", observationIds: [], sourceEventKey: { source_type: "home_assistant", source_instance_id: camHome.camera_id, source_event_id: "" } };
  const first = await drive(world, "home", camHome, [SHARED, UNIQUE[tenant] as string]);
  world.snapshotId = first.snapshot_id as string;
  world.observationIds.push(...first.observation_ids);
  world.sourceEventKey = { source_type: "home_assistant", source_instance_id: camHome.camera_id, source_event_id: `${first.source_event_id}#obj:${SHARED}` };
  for (let i = 0; i < extraEvents; i += 1) world.observationIds.push(...(await drive(world, "home", camHome, [SHARED, `${UNIQUE[tenant]}${i}`])).observation_ids);
  world.observationIds.push(...(await drive(world, "personal", camPersonal, [SHARED, PERSONAL_UNIQUE[tenant] as string])).observation_ids);
  W[tenant] = world;
}

beforeAll(async () => {
  db = await startVisionDb("mc8bvis");
  root = await mkdtemp(join(tmpdir(), "jarvis-mc8b-vision-"));
  storage = new LocalFsStorageAdapter(root);
  vision = new VisionService(db.app);
  cameras = new VisionCameraService(db.app);
  snapshots = new VisionSnapshotService(db.app, storage, vision);
  inventory = new VisionInventoryService(db.app, { now: () => clock });
  embeddings = new VisionEmbeddingService(db.app, new LocalHashEmbedding());
  lastSeen = new VisionLastSeenService(db.app, { embeddings, inventory, now: () => clock });
  gateway = new ScriptedGateway();
  pipeline = new VisionIngestPipeline({ pool: db.app, vision, classifier: new VisionClassifier({ gateway }), snapshots, embeddings, inventory, enabled: true, storeSnapshots: true, now: () => clock });
  await seedWorld(A, 1);
  await seedWorld(B, 4);
  for (const t of [A, B]) {
    const col = async (sql: string): Promise<Set<string>> => new Set(((await db.admin.query(sql, [t])).rows as Array<{ id: string }>).map((r) => r.id));
    owned[t] = {
      rooms: await col("SELECT room_id AS id FROM vision_rooms WHERE tenant_id = $1"),
      cameras: await col("SELECT camera_id AS id FROM vision_cameras WHERE tenant_id = $1"),
      observations: await col("SELECT observation_id AS id FROM vision_event_observations WHERE tenant_id = $1"),
      inventory: await col("SELECT item_id AS id FROM vision_inventory_items WHERE tenant_id = $1"),
      snapshots: await col("SELECT snapshot_id AS id FROM vision_snapshots WHERE tenant_id = $1")
    };
  }
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];
const w = (tenant: string): World => W[tenant] as World;
const o = (tenant: string): NonNullable<(typeof owned)[string]> => owned[tenant] as NonNullable<(typeof owned)[string]>;

describe("seed: begge tenanter har rom, kameraer, hendelser, inventar, vektorer og bilde i to rom (kontroll mot et vakuøst bevis)", () => {
  it("A og B har data i alle tabeller; B har flere hendelser", async () => {
    for (const t of [A, B]) {
      expect(o(t).rooms.size, t).toBe(2);
      expect(o(t).cameras.size, t).toBe(2);
      expect(o(t).observations.size, t).toBeGreaterThanOrEqual(5);
      expect(o(t).inventory.size, t).toBeGreaterThanOrEqual(2);
      expect(o(t).snapshots.size, t).toBeGreaterThanOrEqual(2);
      const vectors = await db.admin.query("SELECT count(*)::int AS n FROM memory_vectors WHERE tenant_id = $1 AND ref_kind = 'vision_event'", [t]);
      expect((vectors.rows[0] as { n: number }).n, t).toBeGreaterThanOrEqual(3);
    }
    expect(o(B).observations.size).toBeGreaterThan(o(A).observations.size);
  });
});

describe("ÆRLIG RLS: org A ser aldri org B (begge retninger)", () => {
  it.each(DIRECTIONS)("%s -> data i %s: rom, kameraer, hendelser, inventar, «sist sett» og vektorsøk gir kun egne rader", async (from, to) => {
    const me = w(from);
    const rooms = await vision.listRooms(from, "home", me.owner);
    expect(rooms.map((r) => r.room_id)).toEqual([me.roomHome]);
    const cams = await cameras.listCameras(from, "home", me.owner);
    expect(cams.map((c) => c.camera_id)).toEqual([me.camHome.camera_id]);
    expect((await cameras.listEnabledForPolling(from, "home", "home_assistant")).map((c) => c.camera_id)).toEqual([me.camHome.camera_id]);
    const events = await vision.getRecentEvents(from, "home", me.owner);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(o(from).observations.has(e.observation_id), e.observation_id).toBe(true);
    expect(JSON.stringify(events)).not.toContain(UNIQUE[to] as string);
    const last = await vision.getLastSeen(from, "home", me.owner, SHARED);
    expect(last && o(from).observations.has(last.observation_id)).toBe(true);
    const items = await inventory.list(from, "home", me.owner);
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(o(from).inventory.has(i.item_id), i.item_id).toBe(true);
    expect(JSON.stringify(items)).not.toContain(UNIQUE[to] as string);
    const found = await lastSeen.whereLastSeen(from, "home", me.owner, SHARED);
    expect(found.found).toBe(true);
    expect(o(from).observations.has((found.last as { observation_id: string }).observation_id)).toBe(true);
    const matches = await embeddings.searchObjects(from, "home", me.owner, embeddings.descriptorFor({ event_type: "object_detected", object_label: SHARED, room_name: "Stua" }), { limit: 50 });
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) expect(o(from).observations.has(m.observation_id), m.observation_id).toBe(true);
    expect(JSON.stringify([events, items, found, matches])).not.toContain(UNIQUE[to] as string);
  });

  it.each(DIRECTIONS)("%s -> %s: spørsmål om den ANDRES objekt, kamera, bilde eller hendelse gir ingenting", async (from, to) => {
    const me = w(from);
    const them = w(to);
    expect(await vision.getLastSeen(from, "home", me.owner, UNIQUE[to] as string)).toBeNull();
    const answer = await lastSeen.whereLastSeen(from, "home", me.owner, UNIQUE[to] as string);
    expect(JSON.stringify(answer)).not.toContain(them.camHome.camera_id);
    for (const m of await embeddings.searchObjects(from, "home", me.owner, embeddings.descriptorFor({ event_type: "object_detected", object_label: UNIQUE[to] as string }), { limit: 50 })) expect(o(from).observations.has(m.observation_id)).toBe(true);
    expect(await cameras.getCamera(from, "home", me.owner, them.camHome.camera_id)).toBeNull();
    expect(await snapshots.getMetadata(from, "home", me.owner, them.snapshotId)).toBeNull();
    expect(await snapshots.read(from, "home", me.owner, them.snapshotId)).toBeNull();
    expect(await vision.findBySourceEvent(from, "home", me.owner, them.sourceEventKey)).toBeNull();
    // den andres person-id i MIN tenant gir heller ingenting
    expect(await vision.listRooms(from, "home", them.owner)).toEqual([]);
    expect(await vision.getRecentEvents(from, "home", them.owner)).toEqual([]);
    expect(await inventory.list(from, "home", them.owner)).toEqual([]);
    expect(await cameras.listCameras(from, "home", them.owner)).toEqual([]);
  });

  it.each(DIRECTIONS)("%s: egne rader finnes via samme kall (kontroll: eget bilde leses, egen kilde-hendelse finnes)", async (from) => {
    const me = w(from);
    const meta = await snapshots.getMetadata(from, "home", me.owner, me.snapshotId);
    expect(meta?.snapshot_id).toBe(me.snapshotId);
    const read = await snapshots.read(from, "home", me.owner, me.snapshotId);
    expect(read?.bytes.length).toBe(meta?.byte_length);
    expect((await vision.findBySourceEvent(from, "home", me.owner, me.sourceEventKey))?.object_label).toBe(SHARED);
    expect((await cameras.getCamera(from, "home", me.owner, me.camHome.camera_id))?.camera_id).toBe(me.camHome.camera_id);
  });

  it.each(DIRECTIONS)("%s: en annen person i samme tenant ser ingenting av eierens rader (person-grense)", async (from) => {
    const me = w(from);
    expect(await vision.listRooms(from, "home", me.other)).toEqual([]);
    expect(await vision.getRecentEvents(from, "home", me.other)).toEqual([]);
    expect(await vision.getLastSeen(from, "home", me.other, SHARED)).toBeNull();
    expect(await cameras.listCameras(from, "home", me.other)).toEqual([]);
    expect(await inventory.list(from, "home", me.other)).toEqual([]);
    expect(await snapshots.read(from, "home", me.other, me.snapshotId)).toBeNull();
    expect((await lastSeen.whereLastSeen(from, "home", me.other, SHARED)).found).toBe(false);
  });

  it.each(DIRECTIONS)("%s: et annet rom i samme tenant er usynlig (home ser ikke personal og omvendt)", async (from, to) => {
    const me = w(from);
    expect((await vision.listRooms(from, "personal", me.owner)).map((r) => r.room_id)).toEqual([me.roomPersonal]);
    expect((await cameras.listCameras(from, "personal", me.owner)).map((c) => c.camera_id)).toEqual([me.camPersonal.camera_id]);
    const personalEvents = await vision.getRecentEvents(from, "personal", me.owner);
    expect(personalEvents.length).toBeGreaterThan(0);
    expect(JSON.stringify(personalEvents)).not.toContain(UNIQUE[from] as string);
    expect(JSON.stringify(personalEvents)).not.toContain(UNIQUE[to] as string);
    expect(await snapshots.getMetadata(from, "personal", me.owner, me.snapshotId)).toBeNull(); // bildet ligger i home
    expect(await cameras.getCamera(from, "personal", me.owner, me.camHome.camera_id)).toBeNull();
  });

  it.each(DIRECTIONS)("%s: grense lekker ikke (B har flere hendelser, men A får kun egne og ikke flere enn begrenset)", async (from) => {
    const me = w(from);
    const all = await vision.getRecentEvents(from, "home", me.owner);
    const limited = await vision.getRecentEvents(from, "home", me.owner, { limit: 2 });
    expect(limited.length).toBe(2);
    for (const e of [...all, ...limited]) expect(o(from).observations.has(e.observation_id)).toBe(true);
    const count = ((await db.admin.query("SELECT count(*)::int AS n FROM vision_event_observations WHERE tenant_id = $1 AND memory_space_id = 'home' AND person_id = $2", [from, me.owner])).rows[0] as { n: number }).n;
    expect(all.length).toBe(count);
  });

  it("feil eller manglende tenant-kontekst gir tomt svar (ukjent tenant, tom tenant, tenant med mellomrom/store bokstaver)", async () => {
    for (const tenant of ["mc8b-vis-zzz", "", ` ${A}`, A.toUpperCase(), `${A} `]) {
      const owner = w(A).owner;
      expect(await vision.listRooms(tenant, "home", owner), JSON.stringify(tenant)).toEqual([]);
      expect(await vision.getRecentEvents(tenant, "home", owner), JSON.stringify(tenant)).toEqual([]);
      expect(await vision.getLastSeen(tenant, "home", owner, SHARED), JSON.stringify(tenant)).toBeNull();
      expect(await cameras.listCameras(tenant, "home", owner), JSON.stringify(tenant)).toEqual([]);
      expect(await inventory.list(tenant, "home", owner), JSON.stringify(tenant)).toEqual([]);
      expect(await snapshots.read(tenant, "home", owner, w(A).snapshotId), JSON.stringify(tenant)).toBeNull();
    }
  });
});

describe("STANDARDKOBLING (F1): vision-tjenestene bygget UTEN guard-valg på en superuser-pool skriver selv revisjonsraden", () => {
  const plain = (): pg.Pool => superuserPool(db.port, "jarvis_test", "postgres", "pw");

  it.each(DIRECTIONS)("%s -> %s: VisionService(pool) uten options fjerner home-rommene fra et personal-spørsmål og skriver nøyaktig én revisjonsrad i FORESPURT tenants strøm", async (from, to) => {
    const pool = plain();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const svc = new VisionService(pool); // ingen `guard`
      const me = w(from);
      const before = await violationRowCount(db.admin, from);
      const beforeForeign = await violationRowCount(db.admin, to);
      expect((await svc.listRooms(from, "personal", me.owner)).map((r) => r.room_id)).toEqual([me.roomPersonal]);
      const rows = await waitForViolationRows(db.admin, from, before);
      expect(rows.length).toBe(1);
      expect(rows[0]?.decision).toBe("DENY");
      expect(String(rows[0]?.payload["entry"])).toBe("vision:VisionService.listRooms");
      expect(await violationRowCount(db.admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(me.roomHome);
      expect(everything).not.toContain(UNIQUE[to] as string);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: VisionSnapshotService(pool, storage, vision) uten options gir null for et bilde i et annet rom og skriver nøyaktig én revisjonsrad per kall", async (from, to) => {
    const pool = plain();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const svc = new VisionSnapshotService(pool, storage, new VisionService(pool)); // ingen `guard`
      const me = w(from);
      const before = await violationRowCount(db.admin, from);
      const beforeForeign = await violationRowCount(db.admin, to);
      expect(await svc.getMetadata(from, "personal", me.owner, me.snapshotId)).toBeNull();
      const rows = await waitForViolationRows(db.admin, from, before);
      expect(rows.length).toBe(1);
      expect(rows[0]?.decision).toBe("DENY");
      expect(String(rows[0]?.payload["entry"])).toMatch(/^vision:VisionSnapshotService\./);
      expect(await violationRowCount(db.admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(me.snapshotId);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: kamera-, inventar-, vektor- og «sist sett»-tjenestene uten options skriver hver sin revisjonsrad i FORESPURT tenants strøm", async (from, to) => {
    const pool = plain();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const cameras = new VisionCameraService(pool);
      const inventory = new VisionInventoryService(pool, { now: () => clock });
      const embeddings = new VisionEmbeddingService(pool, new LocalHashEmbedding());
      const lastSeen = new VisionLastSeenService(pool, { inventory, embeddings, now: () => clock });
      const me = w(from);
      const before = await violationRowCount(db.admin, from);
      const beforeForeign = await violationRowCount(db.admin, to);
      expect((await cameras.listCameras(from, "personal", me.owner)).map((c) => c.camera_id)).toEqual([me.camPersonal.camera_id]);
      expect(JSON.stringify(await inventory.list(from, "personal", me.owner))).not.toContain(UNIQUE[from] as string);
      const matches = await embeddings.searchObjects(from, "personal", me.owner, embeddings.descriptorFor({ event_type: "object_detected", object_label: SHARED, room_name: "Kontoret" }), { limit: 50 });
      expect(JSON.stringify(matches)).not.toContain(UNIQUE[from] as string);
      expect((await lastSeen.whereLastSeen(from, "personal", me.owner, UNIQUE[from] as string)).found).toBe(false);
      const rows = await waitForViolationRows(db.admin, from, before, 4);
      const entries = new Set(rows.map((r) => String(r.payload["entry"])));
      for (const prefix of ["vision:VisionCameraService.", "vision:VisionInventoryService.", "vision:VisionEmbeddingService.", "vision:VisionLastSeenService."]) {
        expect([...entries].some((e) => e.startsWith(prefix)), `${prefix} i ${[...entries].join(",")}`).toBe(true);
      }
      for (const row of rows) expect(row.decision).toBe("DENY");
      expect(await violationRowCount(db.admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(UNIQUE[to] as string);
      expect(everything).not.toContain(me.roomHome);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});

describe("ØDELAGT RLS (simulert): superuser-pool omgår RLS, men validering FØR retur holder rader fra andre rom (og tenanter) ute", () => {
  async function bypass(): Promise<{ pool: pg.Pool; guard: RetrievalGuard; svc: { vision: VisionService; cameras: VisionCameraService; inventory: VisionInventoryService; embeddings: VisionEmbeddingService; lastSeen: VisionLastSeenService; snapshots: VisionSnapshotService } }> {
    const pool = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "postgres", password: "pw" });
    pool.on("error", () => undefined);
    const guard = RetrievalGuard.forPool(pool);
    const v = new VisionService(pool, { guard });
    const inv = new VisionInventoryService(pool, { guard, now: () => clock });
    const emb = new VisionEmbeddingService(pool, new LocalHashEmbedding(), { guard });
    return { pool, guard, svc: { vision: v, cameras: new VisionCameraService(pool, { guard }), inventory: inv, embeddings: emb, lastSeen: new VisionLastSeenService(pool, { guard, inventory: inv, embeddings: emb, now: () => clock }), snapshots: new VisionSnapshotService(pool, storage, v, { guard }) } };
  }

  it("KONTROLL (ikke vakuøst): på superuser-poolen ser rå SQL (tenant + person eksplisitt) rader fra BEGGE rom, og uten tenantfilter begge tenanter", async () => {
    const { pool } = await bypass();
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
        const spaces = (await client.query("SELECT count(DISTINCT memory_space_id)::int AS n FROM vision_rooms WHERE tenant_id = $1 AND person_id = $2", [A, w(A).owner])).rows[0] as { n: number };
        const tenants = (await client.query("SELECT count(DISTINCT tenant_id)::int AS n FROM vision_event_observations")).rows[0] as { n: number };
        expect(spaces.n).toBe(2); // RLS er omgått: personal-konteksten ser også home-rommene
        expect(tenants.n).toBe(2);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: personal-spørsmål på superuser-poolen får aldri home-rader (rom, kameraer, hendelser, inventar, vektorsøk, «sist sett», bilder)", async (from, to) => {
    const { pool, guard, svc } = await bypass();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const me = w(from);
      const rooms = await svc.vision.listRooms(from, "personal", me.owner);
      expect(rooms.map((r) => r.room_id)).toEqual([me.roomPersonal]);
      expect((await svc.cameras.listCameras(from, "personal", me.owner)).map((c) => c.camera_id)).toEqual([me.camPersonal.camera_id]);
      expect((await svc.cameras.listEnabledForPolling(from, "personal", "home_assistant")).map((c) => c.camera_id)).toEqual([me.camPersonal.camera_id]);
      expect(await svc.cameras.getCamera(from, "personal", me.owner, me.camHome.camera_id)).toBeNull();
      const events = await svc.vision.getRecentEvents(from, "personal", me.owner);
      expect(events.length).toBeGreaterThan(0);
      expect(new Set(events.map((e) => e.memory_space_id))).toEqual(new Set(["personal"]));
      for (const e of events) expect(o(from).observations.has(e.observation_id)).toBe(true);
      const items = await svc.inventory.list(from, "personal", me.owner);
      expect(items.length).toBeGreaterThan(0);
      expect(JSON.stringify(items)).not.toContain(UNIQUE[from] as string); // home-gjenstandene lekker ikke inn i personal
      const matches = await svc.embeddings.searchObjects(from, "personal", me.owner, svc.embeddings.descriptorFor({ event_type: "object_detected", object_label: SHARED, room_name: "Kontoret" }), { limit: 50 });
      expect(matches.length).toBeGreaterThan(0);
      const personalIds = new Set(events.map((e) => e.observation_id));
      for (const m of matches) expect(personalIds.has(m.observation_id), m.observation_id).toBe(true);
      expect(JSON.stringify(matches)).not.toContain(UNIQUE[from] as string);
      const answer = await svc.lastSeen.whereLastSeen(from, "personal", me.owner, UNIQUE[from] as string); // etiketten finnes kun i home
      expect(answer.found).toBe(false);
      expect(await svc.snapshots.getMetadata(from, "personal", me.owner, me.snapshotId)).toBeNull();
      expect(await svc.snapshots.read(from, "personal", me.owner, me.snapshotId)).toBeNull();
      await guard.drain();
      expect(guard.violations).toBeGreaterThan(0);
      const audit = await db.admin.query("SELECT tenant_id, decision, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1 ORDER BY audit_id DESC", [from]);
      expect(audit.rows.length).toBeGreaterThan(0);
      const entries = new Set(audit.rows.map((r) => String((r as { payload: Record<string, unknown> }).payload["entry"])));
      for (const entry of ["vision:VisionService.listRooms", "vision:VisionService.getRecentEvents", "vision:VisionCameraService.listCameras", "vision:VisionInventoryService.list"]) expect(entries.has(entry), entry).toBe(true);
      const everything = JSON.stringify(audit.rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(UNIQUE[to] as string);
      expect(everything).not.toContain(me.roomHome);
      expect(everything).toContain("retrieval_isolation_violation");
      void to;
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it("tom eller feil tenant på superuser-poolen: ingenting returneres (SQL-filteret `tenant_id = $1` gir ingen rader, og vakten ville avvist alt uansett)", async () => {
    const { pool, svc } = await bypass();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const tenant of ["", `${A} `, B]) {
        expect(await svc.vision.listRooms(tenant, "home", w(A).owner), JSON.stringify(tenant)).toEqual([]);
        expect(await svc.inventory.list(tenant, "home", w(A).owner), JSON.stringify(tenant)).toEqual([]);
        expect(await svc.snapshots.read(tenant, "home", w(A).owner, w(A).snapshotId), JSON.stringify(tenant)).toBeNull();
      }
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });
});

describe("DA3: øyeblikksbilde-lagring - nøkkeleierskap", () => {
  const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

  async function plantForeignKeyRow(victim: string, attacker: string, snapshotId: string, key: string, source: { bytes: Uint8Array; sha: string; media: string }): Promise<void> {
    const a = w(attacker);
    // Raden settes inn som admin (simulerer en manipulert rad / en feil gjenoppretting / en injeksjon som slipper forbi), med korrekt sha256 og lengde for den ANDRES objekt: integritetssjekken alene stopper den ikke.
    await db.admin.query(
      `INSERT INTO vision_snapshots (snapshot_id, tenant_id, memory_space_id, person_id, camera_id, source_type, source_instance_id, source_event_id, storage_backend, storage_key, media_type, byte_length, sha256, state, stored_at, retention_expires_at, task_id)
       VALUES ($1, $2, 'home', $3, $4, 'home_assistant', $4, $5, 'local_fs', $6, $7, $8, $9, 'stored', now(), now() + interval '7 days', 'task-planted')`,
      [snapshotId, attacker, a.owner, a.camHome.camera_id, `evt-${snapshotId}`, key, source.media, source.bytes.length, source.sha]
    );
    void victim;
  }

  it("nøkkelhjelperen: kun `snapshots/<hash(tenant)>/<ett segment>` tilhører tenanten (andre tenanter, prefiksforvirring, understier og tomme verdier avvises)", () => {
    const own = VisionSnapshotService.storageKeyFor(A, "vis-snap-1");
    expect(snapshotKeyBelongsToTenant(own, A)).toBe(true);
    expect(snapshotKeyBelongsToTenant(own, B)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, `${A} `)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, A.toUpperCase())).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, "")).toBe(false);
    // selv en nøkkel bygget for den TOMME tenanten (hash av "") tilhører aldri «ingen tenant»: tomt tenant-id er alltid avvist, ikke bare «ikke samme prefiks»
    const emptyTenantKey = `snapshots/${createHash("sha256").update("").digest("hex").slice(0, 16)}/vis-snap-1`;
    expect(snapshotKeyBelongsToTenant(emptyTenantKey, "")).toBe(false);
    expect(snapshotKeyBelongsToTenant(own.replace("snapshots/", "snapshots//"), A)).toBe(false);
    expect(snapshotKeyBelongsToTenant(`${own}/sub`, A)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own.slice(0, own.lastIndexOf("/") + 1), A)).toBe(false); // ingen id
    expect(snapshotKeyBelongsToTenant(`x/${own}`, A)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own.replace("snapshots", "Snapshots"), A)).toBe(false);
    expect(snapshotKeyBelongsToTenant(undefined, A)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, undefined)).toBe(false);
    expect(snapshotKeyBelongsToTenant(own, null)).toBe(false);
  });

  it.each(DIRECTIONS)("%s: en rad som peker på %s sitt objekt (riktig sha256/lengde, men fremmed nøkkel) leses ALDRI - ingen fremmede bytes serveres, kun en kode i loggen", async (attacker, victim) => {
    const victimMeta = (await db.admin.query("SELECT storage_key, byte_length, sha256, media_type FROM vision_snapshots WHERE snapshot_id = $1", [w(victim).snapshotId])).rows[0] as { storage_key: string; byte_length: number; sha256: string; media_type: string };
    const victimBytes = await storage.get(victimMeta.storage_key);
    expect(victimBytes && sha(victimBytes)).toBe(victimMeta.sha256); // kontroll: den andres objekt finnes og stemmer med metadataene
    const planted = `vis-snap-planted-${attacker}`;
    await plantForeignKeyRow(victim, attacker, planted, victimMeta.storage_key, { bytes: victimBytes as Uint8Array, sha: victimMeta.sha256, media: victimMeta.media_type });
    expect(snapshotKeyBelongsToTenant(victimMeta.storage_key, victim)).toBe(true);
    expect(snapshotKeyBelongsToTenant(victimMeta.storage_key, attacker)).toBe(false);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const meta = await snapshots.getMetadata(attacker, "home", w(attacker).owner, planted);
      expect(meta?.storage_key).toBe(victimMeta.storage_key); // raden finnes og peker på den andres nøkkel ...
      expect(await snapshots.read(attacker, "home", w(attacker).owner, planted)).toBeNull(); // ... men bytes serveres aldri
      const logged = errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("vision_snapshot_foreign_storage_key");
      expect(logged).not.toContain(victimMeta.storage_key);
      expect(logged).not.toContain(victim);
    } finally {
      errors.mockRestore();
    }
    // kontroll mot et vakuøst bevis: tenantens EGET bilde leses fortsatt
    expect((await snapshots.read(attacker, "home", w(attacker).owner, w(attacker).snapshotId))?.bytes.length).toBeGreaterThan(0);
  });
});
