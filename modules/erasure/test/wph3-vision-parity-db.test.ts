import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding, MemoryJsonExporter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
// Relative importer (samme presedens som vision-g3-erasure.test.ts og modules/core/test/wpmc7-approver-trust.test.ts): ingen ny pakkeavhengighet kun for en testfil.
import { MemoryDataService, memoryDataLedgerId, type MemoryDataScopeInput } from "../../../apps/api/src/memory-data.ts";
import { ERASURE_PLAN_CHANGED, ErasureService, firstCountMismatch } from "../src/erasure-service.ts";
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";
import { VisionCameraService, type VisionCamera } from "../../vision/src/cameras.ts";
import { VisionClassifier } from "../../vision/src/classifier.ts";
import { VisionEmbeddingService } from "../../vision/src/embeddings.ts";
import { VisionInventoryService } from "../../vision/src/inventory.ts";
import { VisionIngestPipeline } from "../../vision/src/pipeline.ts";
import { VisionService } from "../../vision/src/service.ts";
import { VisionSnapshotService } from "../../vision/src/snapshots.ts";
import { LocalFsStorageAdapter } from "../../vision/src/storage.ts";
import { jpegBytes } from "../../vision/test/support/images.ts";

/**
 * WP-H3 fiksrunde 2 (delta-review B-M1 = A-F3): forhåndsvisning == kvittering == faktisk tap for HELE vision-avtrykket, også når bilder er koblet til hendelser.
 *
 * Bakgrunn: en AFTER DELETE-trigger på `vision_event_observations` (134: `vision_observation_release_snapshot`) sletter et bilde når SISTE hendelse som peker på det forsvinner. Planen slettet hendelsene FØR bildene,
 * så den eksplisitte `DELETE FROM vision_snapshots` fant bare bilder UTEN hendelse og ga færre rader enn tellemodus (`count(*)`): `firstCountMismatch` i `executeErasure` ga en falsk `plan_changed` (og dermed 409 fra
 * `MemoryDataService` hver gang) for ETHVERT omfang med et hendelseskoblet bilde - en fersk plan hadde de samme tallene, så et nytt forsøk kunne aldri lykkes. Fiksen (reviewer A sin): bildene slettes FØR hendelsene.
 * FK-en `snapshot_ref` ... ON DELETE SET NULL (snapshot_ref) er da en ren oppdatering av hendelsesradene, bilde-triggeren en no-op, og delete-tellingen er den samme som tellemodus uten noen spesialtelling.
 *
 * Verden i hver test: personen (eierens identitet) har to hendelseskoblede bilder + ett bilde UTEN hendelse i `home`, og ett koblet + ett uten hendelse i `personal`; en annen person har ett koblet + ett uten hendelse i `home`.
 * Hvert tilfelle sjekkes mot TRE uavhengige mål: forhåndsvisningen (tellemodus), kvitteringen (slettemodus) og det faktiske tapet (radtall før/etter og gravsteinene BEFORE DELETE-triggeren skriver for hvert slettet bilde, uansett
 * hvilken vei raden forsvant).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
let vision: VisionService;
let cameras: VisionCameraService;
let pipeline: VisionIngestPipeline;
let erasure: ErasureService;
let storageRoot = "";

/** Eierens person: både identiteten som sletter og personen hvis data slettes i person-omfanget (klasse D håndheves av ErasureService/PolicyGateway: kun suveren eier slipper gjennom uten godkjenning). */
const SUBJECT = "person-vpar-subject";
const TAGS = ["base", "room", "person", "pvec", "tenant", "neg", "svc-room", "svc-person", "svc-tenant"] as const;
type Tag = (typeof TAGS)[number];
const tenantOf = (tag: Tag): string => `tenant-vpar-${tag}`;
const otherOf = (tag: Tag): string => `person-vpar-${tag}-other`;

const identityOf = (tag: Tag): IdentityContext => ({ person_id: SUBJECT, tenant_id: tenantOf(tag), memory_space_id: "personal", session_id: `sess-vpar-${tag}`, device_id: "dev-vpar", channel: "api", auth_strength: "active" });

interface Twin {
  camera: VisionCamera;
  observation_ids: string[];
  snapshot_id: string;
}

interface World {
  tag: Tag;
  tenant: string;
  other: string;
  /** observation_id-ene (vektorenes `ref_id`) per gruppe: vektorene telles på disse. */
  obs: { subjectHome: string[]; subjectPersonal: string[]; otherHome: string[] };
  /** Kameraet hver gruppe sitt «bilde uten hendelse» henger på. */
  cams: { subjectHome: VisionCamera; subjectPersonal: VisionCamera; otherHome: VisionCamera };
}

let serial = 0;

async function twin(tag: Tag, person: string, space: "home" | "personal", label: string): Promise<Twin> {
  const tenant = tenantOf(tag);
  const name = `${label}_${++serial}`; // HA-entitetsnavn: kun små bokstaver, tall og understrek
  const room = (await vision.createRoom(tenant, space, { person_id: person, name: `${name}-rom` })).room_id;
  const camera = await cameras.registerCamera(tenant, space, { person_id: person, label: name, source_type: "home_assistant", source_ref: `camera.${name}`, trigger_entities: ["binary_sensor.x"], room_id: room, zone_kind: "home", route_policy: "store_snapshot" });
  const outcome = await pipeline.processCaptured(
    { tenant_id: tenant, memory_space: space, person_id: person, task_id: `task-${name}` },
    camera,
    { source_type: "home_assistant", source_event_id: `binary_sensor.x@${randomUUID()}`, base_event_type: "motion_detected", observed_at: new Date().toISOString(), age_ms: 100, getImage: async () => ({ bytes: jpegBytes({ size: 64 }), declared_type: "image/jpeg" }) }
  );
  expect(outcome.status).toBe("recorded");
  expect(outcome.snapshot_id).toBeDefined();
  // opptaksforespørsel (metadata) for samme person og rom, som i vision-g3-erasure
  const phone = await cameras.registerCamera(tenant, space, { person_id: person, label: `${name}-iphone`, source_type: "iphone", source_ref: `device-${name}`, zone_kind: "home", route_policy: "local_only" });
  await admin.query(
    `INSERT INTO vision_capture_requests (request_id, tenant_id, memory_space_id, person_id, camera_id, device_id, expires_at, task_id) VALUES ($1, $2, $3, $4, $5, $6, now() + interval '5 minutes', 't')`,
    [`cap-${name}`, tenant, space, person, phone.camera_id, `device-${name}`]
  );
  return { camera, observation_ids: outcome.observation_ids, snapshot_id: outcome.snapshot_id as string };
}

/** Et bilde UTEN hendelse (`pending`, foreldreløst): finnes ved siden av de hendelseskoblede bildene, så en regresjon som bare teller/sletter én av typene ikke kan skjule seg. */
async function orphan(tag: Tag, person: string, space: "home" | "personal", camera: VisionCamera): Promise<string> {
  const id = `snap-orphan-${randomUUID()}`;
  await admin.query(
    `INSERT INTO vision_snapshots (snapshot_id, tenant_id, memory_space_id, person_id, camera_id, source_type, source_instance_id, source_event_id, storage_backend, storage_key, media_type, byte_length, sha256, state, retention_expires_at, task_id)
     VALUES ($1, $2, $3, $4, $5, 'home_assistant', 'instance-orphan', $6, 'local_fs', $7, 'image/jpeg', 10, $8, 'pending', now() + interval '1 day', 'task-orphan')`,
    [id, tenantOf(tag), space, person, camera.camera_id, `evt-${randomUUID()}`, `orphans/${tenantOf(tag)}/${id}.jpg`, "0".repeat(64)]
  );
  return id;
}

async function seedWorld(tag: Tag): Promise<World> {
  const other = otherOf(tag);
  const subjectHome1 = await twin(tag, SUBJECT, "home", "sh1");
  const subjectHome2 = await twin(tag, SUBJECT, "home", "sh2");
  const subjectPersonal = await twin(tag, SUBJECT, "personal", "sp1");
  const otherHome = await twin(tag, other, "home", "oh1");
  await orphan(tag, SUBJECT, "home", subjectHome1.camera);
  await orphan(tag, SUBJECT, "personal", subjectPersonal.camera);
  await orphan(tag, other, "home", otherHome.camera);
  return {
    tag,
    tenant: tenantOf(tag),
    other,
    obs: { subjectHome: [...subjectHome1.observation_ids, ...subjectHome2.observation_ids], subjectPersonal: subjectPersonal.observation_ids, otherHome: otherHome.observation_ids },
    cams: { subjectHome: subjectHome1.camera, subjectPersonal: subjectPersonal.camera, otherHome: otherHome.camera }
  };
}

const VISION_TABLES = ["vision_capture_requests", "vision_event_observations", "vision_snapshots", "vision_inventory_items", "vision_cameras", "vision_rooms"] as const;
type VisionCounts = Record<(typeof VISION_TABLES)[number], number>;

interface Filter {
  space?: string;
  person?: string;
}

async function counts(tenant: string, filter: Filter = {}): Promise<VisionCounts> {
  const clauses = ["tenant_id = $1"];
  const values: unknown[] = [tenant];
  if (filter.space !== undefined) { values.push(filter.space); clauses.push(`memory_space_id = $${values.length}`); }
  if (filter.person !== undefined) { values.push(filter.person); clauses.push(`person_id = $${values.length}`); }
  const out = {} as VisionCounts;
  for (const table of VISION_TABLES) out[table] = Number((await admin.query(`SELECT count(*) AS n FROM ${table} WHERE ${clauses.join(" AND ")}`, values)).rows[0].n);
  return out;
}

async function vectors(ids: readonly string[]): Promise<number> {
  return Number((await admin.query(`SELECT count(*) AS n FROM memory_vectors WHERE ref_kind = 'vision_event' AND ref_id = ANY($1)`, [ids])).rows[0].n);
}

async function tombstones(tenant: string): Promise<number> {
  return Number((await admin.query(`SELECT count(*) AS n FROM vision_snapshot_tombstones WHERE tenant_id = $1`, [tenant])).rows[0].n);
}

async function receiptRow(requestId: string): Promise<{ status: string; error: string | null; record_counts: Record<string, number> } | undefined> {
  return (await admin.query(`SELECT status, error, record_counts FROM erasure_requests WHERE request_id = $1`, [requestId])).rows[0] as { status: string; error: string | null; record_counts: Record<string, number> } | undefined;
}

const ZERO: VisionCounts = { vision_capture_requests: 0, vision_event_observations: 0, vision_snapshots: 0, vision_inventory_items: 0, vision_cameras: 0, vision_rooms: 0 };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wph3-vision-parity-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wph3_vparity LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wph3_vparity");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Subject')", [SUBJECT]);
  for (const tag of TAGS) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'person')", [tenantOf(tag), `Vision parity ${tag}`]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Other')", [otherOf(tag)]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $3), ($2, $3)", [SUBJECT, otherOf(tag), tenantOf(tag)]);
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $3, 'personal'), ($2, $3, 'home')", [`ms-vpar-${tag}-personal`, `ms-vpar-${tag}-home`, tenantOf(tag)]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wph3_vparity", password: "pw2" });
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: SUBJECT, owner_tenants: TAGS.map(tenantOf) } });
  storageRoot = await mkdtemp(join(tmpdir(), "jarvis-wph3-vparity-store-"));
  vision = new VisionService(app);
  cameras = new VisionCameraService(app);
  const snapshots = new VisionSnapshotService(app, new LocalFsStorageAdapter(storageRoot), vision);
  const gateway = { async complete() { return { text: JSON.stringify({ detections: [{ event_type: "object_detected", object_label: "paraply", confidence: 0.9 }] }), provider: "local_vision", model: "vl" }; } };
  pipeline = new VisionIngestPipeline({
    pool: app, vision, classifier: new VisionClassifier({ gateway }), snapshots, embeddings: new VisionEmbeddingService(app, new LocalHashEmbedding()),
    inventory: new VisionInventoryService(app), enabled: true, storeSnapshots: true
  });
  erasure = new ErasureService(app, policy, new LocalHashEmbedding());
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("verdenen er slik testene forutsetter (ellers beviser ingen av dem noe)", () => {
  it("hendelseskoblede bilder og bilder uten hendelse finnes i hvert rom, og hver gruppe har sine vektorer", async () => {
    const w = await seedWorld("base");
    const home = await counts(w.tenant, { space: "home" });
    const personal = await counts(w.tenant, { space: "personal" });
    // home: personens to koblede bilder + ett uten hendelse + den andre personens ett koblet + ett uten hendelse; to hendelser per koblet bilde
    expect(home.vision_snapshots).toBe(5);
    expect(home.vision_event_observations).toBe(6);
    expect(personal.vision_snapshots).toBe(2);
    expect(personal.vision_event_observations).toBe(2);
    expect(await vectors(w.obs.subjectHome)).toBe(2);
    expect(await vectors(w.obs.subjectPersonal)).toBe(1);
    expect(await vectors(w.obs.otherHome)).toBe(1);
    // hver hendelse peker på et bilde, og hvert koblet bilde deles av to hendelser (sletter man bildet først, nullstiller FK-en `snapshot_ref` begge)
    const linked = Number((await admin.query(`SELECT count(DISTINCT snapshot_ref) AS n FROM vision_event_observations WHERE tenant_id = $1 AND snapshot_ref IS NOT NULL`, [w.tenant])).rows[0].n);
    expect(linked).toBe(4);
  }, 120_000);
});

describe("forhåndsvisning == kvittering == faktisk tap (ErasureService med bekreftede tellinger)", () => {
  it("memory_space 'home': første forsøk med de bekreftede tellingene fullføres (ikke plan_changed), og alle tre målene stemmer", async () => {
    const w = await seedWorld("room");
    const scope: ErasureScope = { type: "memory_space", tenant_id: w.tenant, memory_space_id: "home" };
    const homeBefore = await counts(w.tenant, { space: "home" });
    const personalBefore = await counts(w.tenant, { space: "personal" });
    const tombsBefore = await tombstones(w.tenant);
    const vecBefore = await vectors([...w.obs.subjectHome, ...w.obs.otherHome]);

    const preview = await erasure.previewErasure(scope);
    expect(preview.affected.vision_snapshots).toBe(5); // tellemodus: koblede OG ukoblede bilder
    expect(preview.affected.vision_event_observations).toBe(6);
    const requestId = `req-vpar-room-${randomUUID()}`;
    const result = await erasure.executeErasure({ scope, requestId, identity: identityOf("room"), expectedCounts: preview.affected });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");

    // 1) forhåndsvisning == kvittering, for ALLE tabeller i planen (ikke bare bildene)
    expect(firstCountMismatch(preview.affected, result.record_counts)).toBeUndefined();
    // 2) kvittering == faktisk tap (radtall og gravsteiner): ett bilde, én gravstein, uansett om det var koblet til en hendelse
    const homeAfter = await counts(w.tenant, { space: "home" });
    expect(homeAfter).toEqual(ZERO);
    for (const table of VISION_TABLES) expect(homeBefore[table] - homeAfter[table], table).toBe(result.record_counts[table] ?? 0);
    expect(result.record_counts.vision_snapshots).toBe(5);
    expect((await tombstones(w.tenant)) - tombsBefore).toBe(5);
    // vektorene (`memory_vectors` står FØR vision-blokkene i planen og telles der): kvittering == faktisk tap
    expect(vecBefore).toBe(3);
    expect(await vectors([...w.obs.subjectHome, ...w.obs.otherHome])).toBe(0);
    expect(result.record_counts.memory_vectors).toBe(3);
    // 3) det andre rommet er urørt
    expect(await counts(w.tenant, { space: "personal" })).toEqual(personalBefore);
    expect(await vectors(w.obs.subjectPersonal)).toBe(1);
    // kvitteringen i hovedboken
    const row = await receiptRow(requestId);
    expect(row?.status).toBe("completed");
    expect(row?.error).toBeNull();
  }, 180_000);

  it("person: første forsøk fullføres, kvittering == forhåndsvisning == faktisk tap, og den andre personen er urørt", async () => {
    const w = await seedWorld("person");
    const scope: ErasureScope = { type: "person", tenant_id: w.tenant, person_id: SUBJECT };
    const subjectBefore = await counts(w.tenant, { person: SUBJECT });
    const otherBefore = await counts(w.tenant, { person: w.other });
    const tombsBefore = await tombstones(w.tenant);

    const preview = await erasure.previewErasure(scope);
    expect(preview.affected.vision_snapshots).toBe(5); // home: 2 koblede + 1 uten hendelse; personal: 1 koblet + 1 uten hendelse
    expect(preview.affected.vision_event_observations).toBe(6);
    const requestId = `req-vpar-person-${randomUUID()}`;
    const result = await erasure.executeErasure({ scope, requestId, identity: identityOf("person"), expectedCounts: preview.affected });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");

    expect(firstCountMismatch(preview.affected, result.record_counts)).toBeUndefined();
    const subjectAfter = await counts(w.tenant, { person: SUBJECT });
    expect(subjectAfter).toEqual(ZERO);
    for (const table of VISION_TABLES) expect(subjectBefore[table] - subjectAfter[table], table).toBe(result.record_counts[table] ?? 0);
    expect(result.record_counts.vision_snapshots).toBe(5);
    expect((await tombstones(w.tenant)) - tombsBefore).toBe(5);
    expect(await counts(w.tenant, { person: w.other })).toEqual(otherBefore);
    expect(await vectors(w.obs.otherHome)).toBe(1);
    const row = await receiptRow(requestId);
    expect(row?.status).toBe("completed");
    expect(row?.error).toBeNull();
  }, 180_000);

  it("PARTIAL (dokumentert som person_scope_memory_gaps): personens vision_event-vektorer forsvinner med hendelsene (trigger), men står hverken i planen eller kvitteringen i person-omfang; den andres er urørt", async () => {
    const w = await seedWorld("pvec");
    const scope: ErasureScope = { type: "person", tenant_id: w.tenant, person_id: SUBJECT };
    const mine = [...w.obs.subjectHome, ...w.obs.subjectPersonal];
    expect(await vectors(mine)).toBe(3);
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected.memory_vectors).toBeUndefined(); // person-omfanget har ingen memory_vectors-oppføring (ni minnetabeller mangler, se katalogen `person_scope_memory_gaps`)
    const result = await erasure.executeErasure({ scope, requestId: `req-vpar-pvec-${randomUUID()}`, identity: identityOf("pvec"), expectedCounts: preview.affected });
    expect(result.status).toBe("completed"); // et udekket tap er ikke et avvik mellom plan og kvittering: ingen falsk plan_changed
    expect(result.record_counts.memory_vectors).toBeUndefined();
    expect(await vectors(mine)).toBe(0); // ... men triggeren `vision_observations_release_vector` tok dem med hendelsene
    expect(await vectors(w.obs.otherHome)).toBe(1);
  }, 180_000);

  it("tenant: første forsøk fullføres, og kvittering == forhåndsvisning == faktisk tap for alle bilder i alle rom", async () => {
    const w = await seedWorld("tenant");
    const scope: ErasureScope = { type: "tenant", tenant_id: w.tenant };
    const before = await counts(w.tenant);
    const tombsBefore = await tombstones(w.tenant);
    const allObs = [...w.obs.subjectHome, ...w.obs.subjectPersonal, ...w.obs.otherHome];
    expect(await vectors(allObs)).toBe(4);

    const preview = await erasure.previewErasure(scope);
    expect(preview.affected.vision_snapshots).toBe(7);
    expect(preview.affected.vision_event_observations).toBe(8);
    const requestId = `req-vpar-tenant-${randomUUID()}`;
    const result = await erasure.executeErasure({ scope, requestId, identity: identityOf("tenant"), expectedCounts: preview.affected });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");

    expect(firstCountMismatch(preview.affected, result.record_counts)).toBeUndefined();
    const after = await counts(w.tenant);
    expect(after).toEqual(ZERO);
    for (const table of VISION_TABLES) expect(before[table] - after[table], table).toBe(result.record_counts[table] ?? 0);
    expect(result.record_counts.vision_snapshots).toBe(7);
    expect((await tombstones(w.tenant)) - tombsBefore).toBe(7);
    expect(await vectors(allObs)).toBe(0);
    expect(result.record_counts.memory_vectors).toBe(4);
    const row = await receiptRow(requestId);
    expect(row?.status).toBe("completed");
    expect(row?.error).toBeNull();
  }, 180_000);

  it("et EKTE avvik (et nytt bilde etter forhåndsvisningen) gir fortsatt plan_changed, og ingenting slettes", async () => {
    const w = await seedWorld("neg");
    const scope: ErasureScope = { type: "memory_space", tenant_id: w.tenant, memory_space_id: "home" };
    const preview = await erasure.previewErasure(scope);
    expect(preview.affected.vision_snapshots).toBe(5);
    await orphan("neg", SUBJECT, "home", w.cams.subjectHome); // et sjette bilde dukker opp mellom forhåndsvisning og sletting
    const before = await counts(w.tenant);
    const tombsBefore = await tombstones(w.tenant);
    const requestId = `req-vpar-neg-${randomUUID()}`;
    const result = await erasure.executeErasure({ scope, requestId, identity: identityOf("neg"), expectedCounts: preview.affected });
    expect(result).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
    expect(await counts(w.tenant)).toEqual(before); // rullet tilbake
    expect(await tombstones(w.tenant)).toBe(tombsBefore); // også gravsteinene (samme transaksjon)
    expect(await vectors(w.obs.subjectHome)).toBe(2);
    const row = await receiptRow(requestId);
    expect(row).toMatchObject({ status: "failed", error: ERASURE_PLAN_CHANGED });
  }, 180_000);
});

describe("gjennom MemoryDataService (ekte flyt: plan -> bekreft med digest -> sletting): FØRSTE forsøk fullføres", () => {
  const cases: Array<{ tag: Tag; label: string; input: MemoryDataScopeInput; snapshots: number; events: number }> = [
    { tag: "svc-room", label: "memory_space home", input: { kind: "memory_space", space: "home" }, snapshots: 5, events: 6 },
    { tag: "svc-person", label: "person", input: { kind: "person" }, snapshots: 5, events: 6 },
    { tag: "svc-tenant", label: "tenant", input: { kind: "tenant" }, snapshots: 7, events: 8 }
  ];
  for (const c of cases) {
    it(`${c.label}: plan -> erase med planens digest gir ok (ikke 409 plan_changed) og kvittering == plan`, async () => {
      const w = await seedWorld(c.tag);
      const identity = identityOf(c.tag);
      const service = new MemoryDataService({ pool: app, exporter: new MemoryJsonExporter(app), erasure });
      const plan = await service.plan(identity, c.input);
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;
      const key = `wph3-vpar-${c.tag}-0123456789`;
      const res = await service.erase(identity, c.input, { idempotencyKey: key, confirm: true, confirmPlanDigest: plan.data.plan_digest });
      expect(res.ok, JSON.stringify(res.ok ? {} : { status: res.status, error: res.error })).toBe(true);
      if (!res.ok) return;
      expect(res.data).toMatchObject({ status: "completed", idempotent_replay: false });
      expect(res.data.record_counts.vision_snapshots).toBe(c.snapshots);
      expect(res.data.record_counts.vision_event_observations).toBe(c.events);
      // kvitteringen i hovedboken er fullført og uten feil
      const row = await receiptRow(memoryDataLedgerId(w.tenant, key));
      expect(row?.status).toBe("completed");
      expect(row?.error).toBeNull();
      expect(row?.record_counts.vision_snapshots).toBe(c.snapshots);
      // og slettingen er faktisk utført for hele omfanget
      const scopeFilter: Filter = c.input.kind === "memory_space" ? { space: "home" } : c.input.kind === "person" ? { person: SUBJECT } : {};
      expect(await counts(w.tenant, scopeFilter)).toEqual(ZERO);
    }, 180_000);
  }
});

describe("grafen (samme feilklasse som B-M1): ingen sletting som tellemodus ikke ser", () => {
  const GRAPH_TENANT = "tenant-vpar-graph";
  const GRAPH_PERSON = "person-vpar-graph";
  const scopes: Array<[string, ErasureScope]> = [
    ["tenant", { type: "tenant", tenant_id: GRAPH_TENANT }],
    ["person", { type: "person", tenant_id: GRAPH_TENANT, person_id: GRAPH_PERSON }],
    ["memory_space business", { type: "memory_space", tenant_id: GRAPH_TENANT, memory_space_id: "business" }],
    ["memory_space health", { type: "memory_space", tenant_id: GRAPH_TENANT, memory_space_id: "health" }]
  ];

  beforeAll(async () => {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [GRAPH_TENANT]);
    for (const space of ["personal", "business", "project", "home", "guest", "shared", "health"]) {
      await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-vpar-graph-${space}`, GRAPH_TENANT, space]);
    }
  }, 60_000);

  /** Rekkefølgen av `DELETE FROM <tabell>` planen sender i slettemodus (mot en tom tenant, rullet tilbake): hvilke tabeller som slettes, og hvilken som kommer først. */
  async function deleteOrder(scope: ErasureScope): Promise<string[]> {
    const client = await app.connect();
    const seen: string[] = [];
    const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = (...args: unknown[]): Promise<unknown> => {
      const text = typeof args[0] === "string" ? args[0] : "";
      const hit = /^\s*DELETE FROM\s+([a-z0-9_]+)/i.exec(text);
      if (hit !== null) seen.push(hit[1] as string);
      return original(...args);
    };
    try {
      await client.query("BEGIN");
      await planScope(client, "delete", scope);
      await client.query("ROLLBACK");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return seen;
  }

  it("kun to AFTER DELETE-triggere sletter rader i andre tabeller: de to vision-triggerne (en ny én må vurderes mot tellingene i plan.ts før den legges til her)", async () => {
    const rows = (await admin.query(
      `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND (t.tgtype & 8) = 8 AND p.prosrc ~* 'delete\\s+from'
        ORDER BY t.tgname`
    )).rows as Array<{ tgname: string }>;
    expect(rows.map((r) => r.tgname)).toEqual(["vision_observations_release_snapshot", "vision_observations_release_vector"]);
  });

  it("`vision_event_observations` har ingen UPDATE-trigger: FK-ens SET NULL-oppdatering av `snapshot_ref` (bildene slettes først) kan ikke stoppes av en BEFORE UPDATE-/RAISE-trigger", async () => {
    const rows = (await admin.query(
      `SELECT t.tgname FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid = 'public.vision_event_observations'::regclass AND (t.tgtype & 16) = 16 ORDER BY t.tgname`
    )).rows as Array<{ tgname: string }>;
    expect(rows.map((r) => r.tgname)).toEqual([]);
    // og FK-en er fortsatt «SET NULL (snapshot_ref)» (confdeltype 'n' med KUN snapshot_ref i kolonnelisten): ellers ville sletting av bilder først enten kaskadere eller feile
    const fk = (await admin.query(
      `SELECT c.confdeltype AS action, c.confdelsetcols AS setcols FROM pg_constraint c WHERE c.conname = 'vision_event_observations_snapshot_fkey' AND c.conrelid = 'public.vision_event_observations'::regclass`
    )).rows as Array<{ action: string; setcols: number[] | null }>;
    expect(fk).toHaveLength(1);
    expect(fk[0]?.action).toBe("n");
    expect(fk[0]?.setcols).toHaveLength(1);
  });

  it("bildene slettes FØR hendelsene i ALLE omfang (hver gang planen sletter begge): da er FK-en SET NULL en ren oppdatering og bilde-triggeren en no-op", async () => {
    for (const [name, scope] of scopes) {
      const order = (await deleteOrder(scope)).filter((table) => table === "vision_snapshots" || table === "vision_event_observations");
      expect(order.length, `${name}: planen sletter både bilder og hendelser`).toBeGreaterThanOrEqual(2);
      expect(order.length % 2, `${name}: like mange sletting av hver`).toBe(0);
      for (let i = 0; i < order.length; i += 2) expect(order.slice(i, i + 2), `${name}: par ${i / 2}`).toEqual(["vision_snapshots", "vision_event_observations"]);
    }
  }, 120_000);

  it("ingen kaskade-barn (FK ... ON DELETE CASCADE) slettes ETTER sin forelder i planen: ellers ville den eksplisitte slettingen telle færre rader enn tellemodus", async () => {
    const fk = (await admin.query(`SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent FROM pg_constraint c WHERE c.contype = 'f' AND c.confdeltype = 'c'`)).rows as Array<{ child: string; parent: string }>;
    const bare = (name: string): string => name.replace(/^public\./, "").replace(/"/g, "");
    expect(fk.length).toBeGreaterThan(10);
    const violations: string[] = [];
    for (const [name, scope] of scopes) {
      const order = await deleteOrder(scope);
      const tables = new Set(order);
      expect(tables.size, `${name}: planen sletter fra mange tabeller`).toBeGreaterThan(20);
      expect([tables.has("vision_event_observations"), tables.has("vision_snapshots")], `${name}: vision-tabellene er med i planen`).toEqual([true, true]);
      for (const edge of fk) {
        const child = bare(edge.child);
        const parent = bare(edge.parent);
        if (child === parent || !tables.has(child) || !tables.has(parent)) continue;
        if (order.indexOf(parent) < order.indexOf(child)) violations.push(`${name}: ${child} slettes etter forelderen ${parent}`);
      }
    }
    expect(violations).toEqual([]);
  }, 120_000);
});
