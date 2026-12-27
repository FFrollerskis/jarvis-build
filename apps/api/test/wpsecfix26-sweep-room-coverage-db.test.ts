import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { createPool, listSweepSpaces, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocationService, runLocationRetentionSweepForAllTenants } from "@jarvis/location";
import {
  LocalHashEmbedding,
  MemoryWriter,
  RuleBasedExtractor,
  SummaryService,
  runMemoryProfileSweepForAllTenants,
  runMemoryReembedSweepForAllTenants,
  runMemoryResensitizeSweepForAllTenants,
  runMemoryRetentionSweepForAllTenants,
  type SourceRef
} from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  LocalFsStorageAdapter,
  VisionCameraService,
  VisionCaptureService,
  VisionEmbeddingService,
  VisionInventoryService,
  VisionService,
  VisionSnapshotService,
  runVisionMaintenanceSweepForAllTenants,
  runVisionRetentionSweepForAllTenants
} from "@jarvis/vision";

/**
 * Vedlikeholdssveipene skal nå de samme rommene som slettingen: ingen romskopet tabell har fremmednøkkel til `memory_spaces`, og en tenant får normalt rad bare for noen av rommene. Ekte embedded Postgres, runtime-rollen uten
 * superbruker og uten RLS-omgåelse, ekte sveip og ekte tjenester. Seedede rom har ingen `memory_spaces`-rad (bortsett fra `personal`). Hver tabell et sveip leter i får sitt eget rom, så fjernes en tabell fra listen blir radene i
 * rommet liggende. Antallet (tenant, rom) sveipet besøker sammenlignes med databasens eget tall (rom med rad pluss rom med rader), så rom uten noe å gjøre besøkes ikke.
 */
let admin: pg.Pool;
let app: pg.Pool;
let stop: (() => Promise<void>) | undefined;
let storage: LocalFsStorageAdapter;
let runtimeConfig: pg.PoolConfig;
const embeddings = new LocalHashEmbedding();
/** Hver `jarvis.memory_spaces`-kontekst runtime-poolen har satt. */
const contexts: string[] = [];

type Run = (...args: unknown[]) => unknown;

function spyContexts(pool: pg.Pool): pg.Pool {
  const note = (args: unknown[]): void => {
    const [sql, values] = args;
    if (typeof sql === "string" && sql.includes("'jarvis.memory_spaces'")) contexts.push(String((values as unknown[]).at(-1)));
  };
  const spied = <T extends object>(target: T, extra: Record<string, unknown> = {}): T =>
    new Proxy(target, {
      get(object, property) {
        if (typeof property === "string" && property in extra) return extra[property];
        const value = Reflect.get(object, property) as unknown;
        if (typeof value !== "function") return value;
        if (property === "query") return (...args: unknown[]) => { note(args); return (value as Run).apply(object, args); };
        return (value as Run).bind(object);
      }
    });
  return spied(pool, { connect: async () => spied(await pool.connect()) });
}

/** Tenant med en person og `memory_spaces`-rad bare for de oppgitte rommene. Gir personens id. */
async function seedTenant(tenant: string, listed: readonly MemorySpace[] = ["personal"]): Promise<string> {
  const person = `${tenant}-person`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, person]);
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, 'web', $4)", [`sess-${tenant}`, tenant, person, `dev-${tenant}`]);
  for (const space of listed) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  return person;
}

const scalar = async (sql: string, params: unknown[] = []): Promise<number> => ((await admin.query(sql, params)).rows[0] as { n: number }).n;
const ids = async (sql: string, params: unknown[] = []): Promise<string[]> => (await admin.query<{ id: string }>(sql, params)).rows.map((r) => r.id).sort();

/** (tenant, rom)-parene et sveip skal besøke: rom med `memory_spaces`-rad pluss rom som har rader i sveipets egne tabeller. */
async function pairsToVisit(tables: ReadonlyArray<readonly [table: string, column: "space" | "memory_space_id"]>): Promise<number> {
  const parts = ["SELECT tenant_id, space AS room FROM memory_spaces", ...tables.map(([table, column]) => `SELECT tenant_id, ${column} FROM ${table}`)];
  return scalar(`SELECT count(*)::int AS n FROM (${parts.join(" UNION ")}) x`);
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix26-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const connection = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...connection, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_s26 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_s26");
  runtimeConfig = { ...connection, user: "jarvis_s26", password: "pw2" };
  app = spyContexts(createPool({ ...connection, user: "jarvis_s26", password: "pw2" }));
  storage = new LocalFsStorageAdapter(await mkdtemp(join(tmpdir(), "jarvis-s26-objects-")));
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("lokasjonssveipet", () => {
  const A = "s26-loc-a";
  const B = "s26-loc-b";
  const C = "s26-loc-c";
  const observe = async (tenant: string, person: string, room: MemorySpace, age: "old" | "new"): Promise<string> => {
    const id = `obs-${tenant}-${room}-${age}`;
    await admin.query(
      `INSERT INTO location_observations (observation_id, tenant_id, memory_space_id, person_id, source_type, lat, lon, observed_at, retention_expires_at)
       VALUES ($1, $2, $3, $4, 'manual', 1, 1, now(), now() + ($5::int || ' days')::interval)`,
      [id, tenant, room, person, age === "old" ? -1 : 30]
    );
    return id;
  };
  let kept: string[] = [];

  it("romlisten er rommene med rad pluss rommene der tenanten har rader, aldri en annen tenants", async () => {
    const a = await seedTenant(A);
    const b = await seedTenant(B);
    const c = await seedTenant(C, []);
    for (const room of ["personal", "home", "health"] as const) await observe(A, a, room, "old");
    kept = [await observe(A, a, "home", "new"), await observe(A, a, "business", "new"), await observe(B, b, "guest", "new")];
    await observe(C, c, "shared", "old");
    const rooms = async (tenant: string): Promise<string[]> => (await listSweepSpaces(app, tenant, ["location_observations"])).sort();
    expect(await rooms(A)).toEqual(["business", "health", "home", "personal"]);
    expect(await rooms(B)).toEqual(["guest", "personal"]);
    expect(await rooms(C)).toEqual(["shared"]);
    expect(await rooms("s26-loc-unknown")).toEqual([]);
  });

  it("romkonteksten varer bare i oppslagets egen transaksjon: forbindelsen i poolen beholder ingen", async () => {
    const single = new pg.Pool({ ...runtimeConfig, max: 1 }); // én forbindelse, så spørringen etterpå går på den samme
    try {
      expect(await listSweepSpaces(single, A, ["location_observations"])).toContain("home");
      const { rows } = await single.query<{ rooms: string | null }>("SELECT current_setting('jarvis.memory_spaces', true) AS rooms");
      expect(rows[0]!.rooms ?? "").toBe("");
    } finally {
      await single.end();
    }
  });

  it("fjerner utløpte rader i alle rom med rader, også uten `memory_spaces`-rad, og lar resten stå", async () => {
    const expected = await pairsToVisit([["location_observations", "memory_space_id"]]);
    const summary = await runLocationRetentionSweepForAllTenants(app, new LocationService(app));
    expect(summary.failed).toEqual([]);
    expect(summary.succeeded).toBe(expected);
    expect(await ids("SELECT observation_id AS id FROM location_observations")).toEqual([...kept].sort());
  });
});

describe("synssveipet for oppbevaring", () => {
  const A = "s26-vr-a";
  const B = "s26-vr-b";
  const observe = async (tenant: string, person: string, room: MemorySpace, age: "old" | "new"): Promise<string> => {
    const id = `vobs-${tenant}-${room}-${age}`;
    await admin.query(
      `INSERT INTO vision_event_observations (observation_id, tenant_id, memory_space_id, person_id, event_type, source_type, source_instance_id, source_event_id, payload_fingerprint, observed_at, retention_expires_at)
       VALUES ($1, $2, $3, $4, 'motion_detected', 'home_assistant', 'cam', $1, 'f', now(), now() + ($5::int || ' days')::interval)`,
      [id, tenant, room, person, age === "old" ? -1 : 30]
    );
    return id;
  };

  it("fjerner utløpte hendelser i rom uten `memory_spaces`-rad og lar resten stå", async () => {
    const a = await seedTenant(A);
    const b = await seedTenant(B);
    await observe(A, a, "home", "old");
    await observe(A, a, "project", "old");
    const kept = [await observe(A, a, "home", "new"), await observe(B, b, "guest", "new")];
    const expected = await pairsToVisit([["vision_event_observations", "memory_space_id"]]);
    const summary = await runVisionRetentionSweepForAllTenants(app, new VisionService(app));
    expect(summary.failed).toEqual([]);
    expect(summary.succeeded).toBe(expected);
    expect(await ids("SELECT observation_id AS id FROM vision_event_observations")).toEqual([...kept].sort());
  });
});

describe("synssveipet for vedlikehold", () => {
  const FULL: ReadonlyArray<readonly [string, "memory_space_id"]> = [
    ["vision_snapshots", "memory_space_id"], ["vision_snapshot_tombstones", "memory_space_id"], ["vision_capture_requests", "memory_space_id"],
    ["vision_inventory_items", "memory_space_id"], ["vision_event_observations", "memory_space_id"]
  ];
  const services = () => {
    const vision = new VisionService(app);
    const cameras = new VisionCameraService(app);
    const snapshots = new VisionSnapshotService(app, storage, vision);
    return {
      vision, cameras, snapshots,
      deps: {
        snapshots,
        inventory: new VisionInventoryService(app),
        captures: new VisionCaptureService(app, cameras, {} as never, {} as never),
        embeddings: new VisionEmbeddingService(app, embeddings)
      }
    };
  };
  const bytes = Buffer.from("s26-object");

  /** Et lagret bilde (rad og objekt), eller en påbegynt rad som aldri ble ferdig. */
  async function snapshot(tenant: string, person: string, room: MemorySpace, state: "expired" | "stale-pending"): Promise<string> {
    const { cameras, snapshots } = services();
    const camera = await cameras.registerCamera(tenant, room, {
      person_id: person, label: `Kamera ${room}`, source_type: "home_assistant", source_ref: `camera.s26_${room}`, trigger_entities: [`binary_sensor.s26_${room}`], zone_kind: "home", route_policy: "store_snapshot"
    });
    const { row } = await snapshots.begin(tenant, room, person, {
      camera_id: camera.camera_id, source_type: "home_assistant", source_instance_id: camera.camera_id, source_event_id: `binary_sensor.s26_${room}@1`, media_type: "image/jpeg",
      byte_length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), task_id: "task-s26"
    });
    if (state === "expired") {
      await snapshots.writeBytes(row, bytes);
      await admin.query("UPDATE vision_snapshots SET state = 'stored', stored_at = now(), retention_expires_at = now() - interval '1 day' WHERE snapshot_id = $1", [row.snapshot_id]);
    } else {
      await admin.query("UPDATE vision_snapshots SET created_at = now() - interval '1 hour' WHERE snapshot_id = $1", [row.snapshot_id]);
    }
    return row.storage_key;
  }

  async function tombstone(tenant: string, room: MemorySpace): Promise<string> {
    const key = VisionSnapshotService.storageKeyFor(tenant, `vis-snap-s26-${room}`);
    await storage.put(key, bytes);
    await admin.query("INSERT INTO vision_snapshot_tombstones (tenant_id, memory_space_id, storage_backend, storage_key) VALUES ($1, $2, 'local_fs', $3)", [tenant, room, key]);
    return key;
  }

  async function capture(tenant: string, person: string, room: MemorySpace): Promise<void> {
    const camera = await services().cameras.registerCamera(tenant, room, {
      person_id: person, label: `Mobil ${room}`, source_type: "iphone", source_ref: `dev-${tenant}`, zone_kind: "workplace", route_policy: "local_only"
    });
    const insert = (id: string, requested: string, state: string): Promise<unknown> =>
      admin.query(
        `INSERT INTO vision_capture_requests (request_id, tenant_id, memory_space_id, person_id, camera_id, device_id, state, requested_at, expires_at, resolved_at, task_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - $8::interval, now() - $8::interval + interval '5 minutes', CASE WHEN $7 = 'pending' THEN NULL ELSE now() - $8::interval END, 'task-s26')`,
        [id, tenant, room, person, camera.camera_id, `dev-${tenant}`, state, requested]
      );
    await insert(`cap-${tenant}-${room}-pending`, "1 hour", "pending");
    await insert(`cap-${tenant}-${room}-old`, "30 days", "expired");
  }

  async function inventoryItem(tenant: string, person: string, room: MemorySpace): Promise<void> {
    const visionRoom = await services().vision.createRoom(tenant, room, { person_id: person, name: `Rom ${room}` });
    await admin.query(
      `INSERT INTO vision_inventory_items (item_id, tenant_id, memory_space_id, person_id, room_id, object_label, confidence, first_seen_at, last_seen_at, source_type, source_instance_id, expires_at, task_id)
       VALUES ($1, $2, $3, $4, $5, 'kopp', 0.5, now(), now(), 'home_assistant', 'cam', now() - interval '1 day', 'task-s26')`,
      [`inv-${tenant}-${room}`, tenant, room, person, visionRoom.room_id]
    );
  }

  const captureStates = (tenant: string): Promise<string[]> => ids("SELECT request_id || ':' || state AS id FROM vision_capture_requests WHERE tenant_id = $1", [tenant]);

  it("full kjøring rydder utløpte bilder, gravsteiner, opptaksforespørsler og inventar og fyller vektorer i rom uten `memory_spaces`-rad", async () => {
    const tenant = "s26-vm-full";
    const person = await seedTenant(tenant);
    const expiredKey = await snapshot(tenant, person, "home", "expired");
    const tombstoneKey = await tombstone(tenant, "business");
    await capture(tenant, person, "project");
    await inventoryItem(tenant, person, "guest");
    await admin.query(
      `INSERT INTO vision_event_observations (observation_id, tenant_id, memory_space_id, person_id, event_type, object_label, source_type, source_instance_id, source_event_id, payload_fingerprint, observed_at, retention_expires_at)
       VALUES ($1, $2, 'shared', $3, 'object_detected', 'kopp', 'home_assistant', 'cam', $1, 'f', now(), now() + interval '30 days')`,
      [`vobs-${tenant}-shared`, tenant, person]
    );
    const expected = await pairsToVisit(FULL);
    const summary = await runVisionMaintenanceSweepForAllTenants(app, services().deps);
    expect(summary.failed).toEqual([]);
    expect(summary.spaces).toBe(expected);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_snapshots WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_snapshot_tombstones WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(await storage.exists(expiredKey)).toBe(false);
    expect(await storage.exists(tombstoneKey)).toBe(false);
    expect(await captureStates(tenant)).toEqual([`cap-${tenant}-project-pending:expired`]);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_inventory_items WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(await ids("SELECT ref_id AS id FROM memory_vectors WHERE tenant_id = $1 AND ref_kind = 'vision_event'", [tenant])).toEqual([`vobs-${tenant}-shared`]);
  });

  it("lett kjøring rydder påbegynte bilder, gravsteiner og opptaksforespørsler, og besøker ikke rom som bare har inventar", async () => {
    const tenant = "s26-vm-light";
    const person = await seedTenant(tenant);
    await snapshot(tenant, person, "home", "stale-pending");
    const tombstoneKey = await tombstone(tenant, "business");
    await capture(tenant, person, "project");
    await inventoryItem(tenant, person, "guest");
    const expected = await pairsToVisit(FULL.filter(([table]) => table !== "vision_inventory_items" && table !== "vision_event_observations"));
    const summary = await runVisionMaintenanceSweepForAllTenants(app, services().deps, { light: true });
    expect(summary.failed).toEqual([]);
    expect(summary.spaces).toBe(expected);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_snapshots WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_snapshot_tombstones WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(await storage.exists(tombstoneKey)).toBe(false);
    expect(await captureStates(tenant)).toEqual([`cap-${tenant}-project-pending:expired`]);
    expect(await scalar("SELECT count(*)::int AS n FROM vision_inventory_items WHERE tenant_id = $1", [tenant])).toBe(1);
  });
});

describe("minnesveipene", () => {
  const CONVERSATION: SourceRef = { kind: "conversation", ref: "sess-s26", trust: "trusted" };
  const identity = (tenant: string, space: MemorySpace): IdentityContext => ({
    person_id: `${tenant}-person`, tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active"
  });
  const writer = (): MemoryWriter =>
    new MemoryWriter(app, embeddings, new RuleBasedExtractor(), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
  const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
  async function remember(tenant: string, space: MemorySpace, type: "episodic" | "preference", subject: string, content: string, days = 1): Promise<string> {
    const result = await writer().apply(identity(tenant, space), CONVERSATION, { space, type, subject, content, confidence: 0.9, observed_at: daysAgo(days) });
    expect(result.op, `${tenant}/${space}/${subject}`).toBe("ADD");
    return result.memory_item_id as string;
  }
  const status = async (itemId: string): Promise<string> => ((await admin.query("SELECT status FROM memory_items WHERE memory_item_id = $1", [itemId])).rows[0] as { status: string }).status;

  it("konsolideringen tar gamle episodiske minner i rom uten `memory_spaces`-rad; helserommet og ferske minner står", async () => {
    const tenant = "s26-mr";
    await seedTenant(tenant);
    const old = [await remember(tenant, "home", "episodic", "tur.a", "Jeg var på tur til fjells alfa.", 90), await remember(tenant, "business", "episodic", "tur.b", "Jeg var på messe bravo.", 90)];
    const health = await remember(tenant, "health", "episodic", "tur.c", "Jeg var på kontroll charlie.", 90);
    const fresh = await remember(tenant, "home", "episodic", "tur.d", "Jeg var på butikken delta.");
    const expected = await pairsToVisit([["memory_items", "space"]]);
    const summary = await runMemoryRetentionSweepForAllTenants(app, writer(), new SummaryService(app), 60);
    expect(summary.failed).toEqual([]);
    expect(summary.succeeded).toBe(expected);
    for (const id of old) expect(await status(id)).toBe("invalidated");
    expect(await status(health)).toBe("active");
    expect(await status(fresh)).toBe("active");
    expect(await ids("SELECT space AS id FROM summaries WHERE tenant_id = $1", [tenant])).toEqual(["business", "home"]);
  });

  it("omregningen av sensitivitet når rom uten `memory_spaces`-rad, men ikke helserommet", async () => {
    const tenant = "s26-rs";
    await seedTenant(tenant);
    const items = [await remember(tenant, "home", "preference", "noe.a", "Eieren liker ski echo."), await remember(tenant, "business", "preference", "noe.b", "Eieren liker jazz foxtrot.")];
    const health = await remember(tenant, "health", "preference", "noe.c", "Eieren liker ro golf.");
    await admin.query("UPDATE memory_items SET content = 'Eieren har ADHD og går til psykiater.', sensitivity = 'normal' WHERE tenant_id = $1", [tenant]);
    const summary = await runMemoryResensitizeSweepForAllTenants(app, { mode: "apply" });
    expect(summary.failed).toEqual([]);
    expect(await ids("SELECT sensitivity AS id FROM memory_items WHERE memory_item_id = ANY($1)", [items])).toEqual(["special", "special"]);
    expect(await ids("SELECT sensitivity AS id FROM memory_items WHERE memory_item_id = $1", [health])).toEqual(["normal"]);
  });

  it("vektorfyllingen når minner, episoder og sammendrag i rom uten `memory_spaces`-rad", async () => {
    const tenant = "s26-re";
    const person = await seedTenant(tenant);
    const item = await remember(tenant, "home", "preference", "noe.d", "Eieren liker kart hotel.");
    await admin.query(
      `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, trust_level)
       VALUES ($1, $2, 'business', $3, $4, 'web', 'user', 'Vi snakket om kartet india.', 'hash-s26', 'trusted')`,
      [`ep-${tenant}`, tenant, person, `sess-${tenant}`]
    );
    await admin.query("INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content) VALUES ($1, $2, 'project', 'daily', '2026-01-01', 'Dagssammendrag juliett.')", [`sum-${tenant}`, tenant]);
    await admin.query("DELETE FROM memory_vectors WHERE tenant_id = $1", [tenant]);
    const summary = await runMemoryReembedSweepForAllTenants(app, embeddings);
    expect(summary.failed).toEqual([]);
    expect(Object.keys(summary.embeddedByTenant).filter((k) => k.startsWith(`${tenant}:`)).sort()).toEqual([`${tenant}:business`, `${tenant}:home`, `${tenant}:project`]);
    expect(await ids("SELECT ref_id AS id FROM memory_vectors WHERE tenant_id = $1", [tenant])).toEqual([`ep-${tenant}`, item, `sum-${tenant}`].sort());
  });

  it("profilsveipet bygger manglende profiler og fjerner foreldede i rom uten `memory_spaces`-rad", async () => {
    const tenant = "s26-pr";
    await seedTenant(tenant);
    await remember(tenant, "home", "preference", "noe.e", "Eieren liker te kilo.");
    const stale = await remember(tenant, "business", "preference", "noe.f", "Eieren liker kaffe lima.");
    await admin.query("DELETE FROM memory_profiles WHERE tenant_id = $1 AND space = 'home'", [tenant]);
    await admin.query("UPDATE memory_items SET status = 'invalidated' WHERE memory_item_id = $1", [stale]);
    // `business` har både et ugyldiggjort minne og en foreldet profil (to tabeller, ett besøk); `project` har bare profilen.
    await admin.query("INSERT INTO memory_profiles (tenant_id, space, content, version, source_item_ids) VALUES ($1, 'business', 'gammel profil', 1, '{}'), ($1, 'project', 'gammel profil', 1, '{}')", [tenant]);
    const expected = await pairsToVisit([["memory_items", "space"], ["memory_profiles", "space"]]);
    const summary = await runMemoryProfileSweepForAllTenants(app);
    expect(summary.failed).toEqual([]);
    expect(summary.compiled).toBe(expected);
    expect(await ids("SELECT space AS id FROM memory_profiles WHERE tenant_id = $1", [tenant])).toEqual(["home"]);
  });
});

describe("romkonteksten", () => {
  it("hver kontekst sveipene har satt har nøyaktig ett rom (rom blandes aldri, og helse aldri med andre)", () => {
    expect(contexts.length).toBeGreaterThan(50);
    expect(contexts.filter((c) => c.includes(","))).toEqual([]);
  });
});
