import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { LocalHashEmbedding } from "@jarvis/memory";
import { KillSwitch } from "@jarvis/policy";
import {
  LocalFsStorageAdapter, VisionCameraService, VisionCaptureService, VisionClassifier, VisionEmbeddingService, VisionIngestPipeline, VisionInventoryService, VisionLastSeenService, VisionService, VisionSnapshotService
} from "@jarvis/vision";
import { FakeDevice, TestDeviceRegistry } from "../../../modules/vision/test/support/fake-device.ts";
import { detectionsJson, makeJpeg, ScriptedGateway, seedTenant, startVisionDb, type VisionDb } from "../../../modules/vision/test/support/harness.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX4 (R-HIGH): nødbremsen på rutenivå for `/vision/capture/*` mot en EKTE Postgres (app-rolle, RLS) og en EKTE, durabel `KillSwitch` (leser `owner_control_state` ved hver forespørsel, akkurat som
 * PolicyGateway). Bremsen slås på/av ved å skrive/slette raden som admin (= en annen prosess/eierruten), aldri via en prosess-lokal speiling. Rød-først: mot koden FØR fiksen svarer
 * `/vision/capture/request` 200 og skriver en rad mens bremsen er PÅ; etter fiksen avvises ruten (503 `effect_blocked`) FØR noe skrives eller køes, og enhetens hentepunkt/opplasting er stengt.
 */
let db: VisionDb;
let T: Awaited<ReturnType<typeof seedTenant>>;
let url = "";
let urlUnreadable = "";
let urlNoBrakeDep = "";
let vision: VisionService;
let cameras: VisionCameraService;
let gateway: ScriptedGateway;
let registry: TestDeviceRegistry;
let phone: FakeDevice;
let roomId = "";
let mainCamera = "";
const closers: Array<() => Promise<void>> = [];
const MAX_UPLOAD = 64 * 1024;

type Grant = { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string; memory_space: string; device_id: string };
const grants = new Map<string, Grant>();
const OWNER_ID = (identity: IdentityContext): boolean => identity.person_id === T.owner && identity.tenant_id === T.tenant && identity.delegation_id === undefined;

let embeddings: VisionEmbeddingService;
let inventory: VisionInventoryService;
let snapshots: VisionSnapshotService;
function pipeline(): VisionIngestPipeline {
  return new VisionIngestPipeline({ pool: db.app, vision, classifier: new VisionClassifier({ gateway: { complete: (c) => gateway.complete(c) } }), snapshots, embeddings, inventory, enabled: true, storeSnapshots: true });
}

/** Den ekte durable bryteren (samme klasse og samme kilde som PolicyGateway/ToolGateway bruker): leser `owner_control_state` ved HVERT kall. */
const durable = (): KillSwitch => new KillSwitch(db.app, { owner_person_id: T.owner });

function makeDeps(brake: "durable" | "throws" | "absent"): ApiDeps {
  return {
    grants: { verify: async (token: string) => (grants.has(token) ? { ok: true, grant: grants.get(token) } : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: T.tenant, person_id: T.owner },
    ownerGate: OWNER_ID,
    ...(brake === "durable" ? { emergencyBrake: { killSwitch: durable(), pool: db.app } } : {}),
    ...(brake === "throws" ? { emergencyBrake: { killSwitch: { isActiveDurable: async () => { throw new Error("db_down"); } }, pool: db.app } } : {}),
    vision: {
      cameras,
      capture: new VisionCaptureService(db.app, cameras, pipeline(), registry),
      lastSeen: new VisionLastSeenService(db.app, { embeddings, inventory }),
      inventory,
      maxUploadBytes: MAX_UPLOAD
    }
  } as unknown as ApiDeps;
}

async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const grant = (over: Partial<Grant> = {}): Grant => ({ person_id: T.owner, tenant_id: T.tenant, channel: "web", auth_strength: "signed", session_id: "s-owner", memory_space: "home", device_id: "web-owner", ...over });

/** Slår bremsen PÅ/AV som en annen prosess ville gjort det (rad i `owner_control_state`). */
async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.admin.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [T.owner]);
  } else {
    await db.admin.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}

beforeAll(async () => {
  db = await startVisionDb("sfx4v");
  T = await seedTenant(db, "sfx4v-t");
  vision = new VisionService(db.app);
  cameras = new VisionCameraService(db.app);
  inventory = new VisionInventoryService(db.app);
  embeddings = new VisionEmbeddingService(db.app, new LocalHashEmbedding());
  snapshots = new VisionSnapshotService(db.app, new LocalFsStorageAdapter(await mkdtemp(join(tmpdir(), "jarvis-vision-sfx4v-"))), vision);
  roomId = (await vision.createRoom(T.tenant, "home", { person_id: T.owner, name: "Gangen" })).room_id;
  registry = new TestDeviceRegistry();
  phone = new FakeDevice("iphone-eier", T.tenant, T.owner);
  registry.register(phone);
  grants.set("owner-signed", grant());
  grants.set("other-signed", grant({ person_id: T.other, session_id: "s-other", device_id: "web-other" }));
  grants.set("phone", grant({ channel: "mobile", session_id: "s-phone", device_id: "iphone-eier" }));
  url = await listen(makeDeps("durable"));
  urlUnreadable = await listen(makeDeps("throws"));
  urlNoBrakeDep = await listen(makeDeps("absent"));
  await setBrake(false);
  mainCamera = await iphone("Hovedkamera", "iphone-eier");
}, 240_000);

afterAll(async () => {
  for (const c of closers) await c();
  await db?.stop();
}, 120_000);

beforeEach(async () => {
  await setBrake(false);
  gateway = new ScriptedGateway();
  gateway.text = detectionsJson([{ event_type: "object_detected", object_label: "ryggsekk", confidence: 0.9 }]);
  await db.admin.query(`UPDATE vision_capture_requests SET state = 'cancelled', resolved_at = now() WHERE state = 'pending'`);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = Record<string, any>;
const post = (base: string, path: string, body: unknown): Promise<Response> => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const callOn = async (base: string, path: string, token: string | null, body: Record<string, unknown> = {}): Promise<{ status: number; body: Json }> => {
  const res = await post(base, path, { ...(token !== null ? { grant_token: token } : {}), ...body });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
};
const call = (path: string, token: string | null, body: Record<string, unknown> = {}) => callOn(url, path, token, body);
const iphone = async (label: string, ref = "iphone-eier"): Promise<string> => {
  const res = await call("/vision/cameras/register", "owner-signed", { label, source_type: "iphone", source_ref: ref, zone_kind: "home", route_policy: "store_snapshot", room_id: roomId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body["data"]["camera_id"] as string;
};
const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number(((await db.admin.query(sql, params)).rows[0] as { n: string | number }).n);
const requestRows = (): Promise<number> => scalar(`SELECT count(*) AS n FROM vision_capture_requests WHERE tenant_id = $1`, [T.tenant]);
const uploadBody = (request: { request_id: string }, bytes: Uint8Array): Record<string, unknown> => {
  const signed = phone.upload(request, bytes);
  return { request_id: signed.request_id, media_type: signed.media_type, byte_length: signed.byte_length, sha256: signed.sha256, issued_at: signed.issued_at, signature: signed.signature, data_base64: Buffer.from(bytes).toString("base64") };
};

describe("SECFIX4 A: bremsen AV - ruten oppfører seg som før (grunnlinje, grønn også mot koden før fiksen)", () => {
  it("opptaksforespørsel -> enheten henter den; svarformen er uendret og uten kill_switch-felt", async () => {
    const before = await requestRows();
    const requested = await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-off-0001", ttl_seconds: 120 });
    expect(requested.status, JSON.stringify(requested.body)).toBe(200);
    expect(Object.keys(requested.body).sort()).toEqual(["data", "ok"]);
    expect(Object.keys(requested.body["data"]).sort()).toEqual(["camera_id", "device_id", "expires_at", "request_id", "requested_at", "resolved_at", "state"]);
    expect(await requestRows()).toBe(before + 1);
    const pending = await call("/vision/capture/pending", "phone");
    expect(pending.status).toBe(200);
    expect(pending.body["data"]["requests"].map((r: { request_id: string }) => r.request_id)).toEqual([requested.body["data"]["request_id"]]);
    expect(Object.keys(pending.body)).not.toContain("kill_switch");
  });

  it("konfig-rute uten bremse: svaret har INGEN kill_switch-nøkkel (byte-likt som før)", async () => {
    const res = await call("/vision/cameras/update", "owner-signed", { camera_id: mainCamera, cooldown_seconds: 45 });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["data", "ok"]);
  });
});

describe("SECFIX4 B: bremsen PÅ - effekt-rutene avvises FØR noe skrives eller køes", () => {
  it("/vision/capture/request: 503 effect_blocked/kill_switch_active, INGEN rad i køen, ingen forespørselsrevisjon, og en DENY-revisjonsrad", async () => {
    await setBrake(true);
    const rowsBefore = await requestRows();
    const auditBefore = await scalar(`SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'vision.capture_requested'`, [T.tenant]);
    const res = await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-on-0001", ttl_seconds: 120 });
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(typeof res.body["request_id"]).toBe("string");
    expect(res.body["data"]).toBeUndefined();
    expect(await requestRows()).toBe(rowsBefore);
    expect(await scalar(`SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND type = 'vision.capture_requested'`, [T.tenant])).toBe(auditBefore);
    const denied = await db.admin.query(`SELECT decision, reason, action FROM audit_events WHERE tenant_id = $1 AND type = 'tool.denied' AND action = 'POST /vision/capture/request' ORDER BY audit_id DESC LIMIT 1`, [T.tenant]);
    expect(denied.rows[0]).toMatchObject({ decision: "DENY", reason: "kill_switch_active", action: "POST /vision/capture/request" });
  });

  it("avslaget kommer FØR domenevalidering: ukjent kamera og ugyldige felt gir også 503 (ikke 404/400) - ingenting under ruten rørt", async () => {
    await setBrake(true);
    expect((await call("/vision/capture/request", "owner-signed", { camera_id: "vis-cam-finnes-ikke" })).status).toBe(503);
    expect((await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, ttl_seconds: -5 })).status).toBe(503);
  });

  it("enhetens hentepunkt og opplasting er FROSSET: et allerede køet oppdrag leveres ikke, og en gyldig signert opplasting avvises uten lagring eller modellkall", async () => {
    const requested = await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-frozen-0001", ttl_seconds: 300 });
    expect(requested.status).toBe(200);
    const request = requested.body["data"] as { request_id: string };
    await setBrake(true);
    const pending = await call("/vision/capture/pending", "phone");
    expect(pending.status).toBe(503);
    expect(pending.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(pending.body["data"]).toBeUndefined();
    const snapshotsBefore = await scalar(`SELECT count(*) AS n FROM vision_snapshots WHERE tenant_id = $1`, [T.tenant]);
    const upload = await call("/vision/capture/upload", "phone", uploadBody(request, makeJpeg()));
    expect(upload.status).toBe(503);
    expect(upload.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(gateway.calls).toHaveLength(0);
    expect(await scalar(`SELECT count(*) AS n FROM vision_snapshots WHERE tenant_id = $1`, [T.tenant])).toBe(snapshotsBefore);
    expect(((await db.admin.query(`SELECT state FROM vision_capture_requests WHERE request_id = $1`, [request.request_id])).rows[0] as { state: string }).state).toBe("pending");
  });

  it("oppdraget er holdt tilbake, ikke tapt: etter at bremsen slås AV leveres det samme oppdraget, og opplastingen går gjennom (ny forespørsel virker også)", async () => {
    const requested = await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-release-0001", ttl_seconds: 300 });
    const request = requested.body["data"] as { request_id: string };
    await setBrake(true);
    expect((await call("/vision/capture/pending", "phone")).status).toBe(503);
    await setBrake(false);
    const pending = await call("/vision/capture/pending", "phone");
    expect(pending.status).toBe(200);
    expect(pending.body["data"]["requests"].map((r: { request_id: string }) => r.request_id)).toEqual([request.request_id]);
    const done = await call("/vision/capture/upload", "phone", uploadBody(request, makeJpeg()));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body["data"]["request"]).toEqual({ request_id: request.request_id, state: "fulfilled" });
    expect(gateway.calls).toHaveLength(1);
    expect((await call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-release-0002", ttl_seconds: 60 })).status).toBe(200);
  });

  it("bremsen leses PER FORESPØRSEL fra den delte kilden (ingen prosesscache): av -> på -> av gir 200 -> 503 -> 200 på tre påfølgende kall uten å røre serveren", async () => {
    const attempt = (n: number) => call("/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: `sfx4-live-${n}-0001`, ttl_seconds: 60 });
    expect((await attempt(1)).status).toBe(200);
    await setBrake(true);
    expect((await attempt(2)).status).toBe(503);
    await setBrake(false);
    expect((await attempt(3)).status).toBe(200);
  });
});

describe("SECFIX4 C: klassene konfig / stopp / les med bremsen PÅ", () => {
  it("konfig-rute virker men svaret bærer kill_switch: active; stopp-ruten virker alltid (uten markør); leseruten er uberørt", async () => {
    await setBrake(true);
    const updated = await call("/vision/cameras/update", "owner-signed", { camera_id: mainCamera, cooldown_seconds: 90 });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body).toMatchObject({ ok: true, kill_switch: "active" });
    expect(updated.body["data"]).toMatchObject({ cooldown_seconds: 90 });
    const listed = await call("/vision/cameras/list", "owner-signed");
    expect(listed.status).toBe(200);
    expect(Object.keys(listed.body)).not.toContain("kill_switch");
    const spare = await iphoneWhileBraked("Reserve", "iphone-reserve");
    const removed = await call("/vision/cameras/remove", "owner-signed", { camera_id: spare, confirm: true, confirm_camera_id: spare });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body["data"]).toEqual({ removed: true, camera_id: spare });
    expect(Object.keys(removed.body)).not.toContain("kill_switch");
  });

  async function iphoneWhileBraked(label: string, ref: string): Promise<string> {
    const res = await call("/vision/cameras/register", "owner-signed", { label, source_type: "iphone", source_ref: ref, zone_kind: "home", route_policy: "local_only", room_id: roomId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body["kill_switch"]).toBe("active");
    return res.body["data"]["camera_id"] as string;
  }

  it("bremsen AV igjen: konfig-svaret mister markøren (ingen gammel tilstand henger igjen i neste forespørsel)", async () => {
    await setBrake(true);
    expect((await call("/vision/cameras/update", "owner-signed", { camera_id: mainCamera, cooldown_seconds: 91 })).body["kill_switch"]).toBe("active");
    await setBrake(false);
    expect(Object.keys((await call("/vision/cameras/update", "owner-signed", { camera_id: mainCamera, cooldown_seconds: 92 })).body)).not.toContain("kill_switch");
  });
});

describe("SECFIX4 D: fail closed (lesefeil og manglende kobling) og rekkefølge mot autentisering", () => {
  it("bremsen kan ikke leses (leseren kaster): effekt-ruter avvises med 503 kill_switch_unreadable; konfig virker med kill_switch: unreadable; stopp virker", async () => {
    const rowsBefore = await requestRows();
    const blocked = await callOn(urlUnreadable, "/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-unreadable-1", ttl_seconds: 60 });
    expect(blocked.status).toBe(503);
    expect(blocked.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(await requestRows()).toBe(rowsBefore);
    expect((await callOn(urlUnreadable, "/vision/capture/pending", "phone")).status).toBe(503);
    const config = await callOn(urlUnreadable, "/vision/cameras/update", "owner-signed", { camera_id: mainCamera, cooldown_seconds: 77 });
    expect(config.status).toBe(200);
    expect(config.body["kill_switch"]).toBe("unreadable");
    expect((await callOn(urlUnreadable, "/vision/cameras/list", "owner-signed")).status).toBe(200);
  });

  it("serveren er satt opp UTEN bremsekobling (feilkobling): effekt-ruter avvises (fail closed) i stedet for å kjøre ubremset", async () => {
    const rowsBefore = await requestRows();
    const res = await callOn(urlNoBrakeDep, "/vision/capture/request", "owner-signed", { camera_id: mainCamera, idempotency_key: "sfx4-nodep-0001", ttl_seconds: 60 });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(await requestRows()).toBe(rowsBefore);
  });

  it("autentisering kommer FØRST: uten grant 401 og ugyldig grant 403 også med bremsen PÅ (bremsetilstanden lekker aldri til uautentiserte)", async () => {
    await setBrake(true);
    expect((await call("/vision/capture/request", null, { camera_id: mainCamera })).status).toBe(401);
    expect((await call("/vision/capture/request", "bogus", { camera_id: mainCamera })).status).toBe(403);
    expect((await call("/vision/capture/pending", null)).status).toBe(401);
  });

  it("AVVEINING (dokumentert, rapportert til review B): en autentisert ikke-eier ser 503 effect_blocked i stedet for 403 owner_required mens bremsen er PÅ; bremsen AV gir fortsatt 403 owner_required", async () => {
    await setBrake(true);
    const braked = await call("/vision/capture/request", "other-signed", { camera_id: mainCamera });
    expect(braked.status).toBe(503);
    await setBrake(false);
    const normal = await call("/vision/capture/request", "other-signed", { camera_id: mainCamera });
    expect(normal.status).toBe(403);
    expect(normal.body["error"]).toBe("owner_required");
  });
});
