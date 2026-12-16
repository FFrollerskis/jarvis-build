import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX4 (R-HIGH) EGENSKAPSTEST over HELE registeret (`config/security/kill-switch-routes.json`): for HVER rute i klassen `effect` er det en probe, og for hver probe gjelder
 *   - bremsen PÅ: 503 `effect_blocked`/`kill_switch_active`, ingen bivirkning (tellerne i fake-tjenestene er uendret), og kun de tre feltene `error`, `reason`, `request_id` i svaret;
 *   - bremsen kan ikke leses (leseren kaster) ELLER mangler (feilkobling): 503 `kill_switch_unreadable`, ingen bivirkning (FAIL CLOSED);
 *   - bremsen AV: uendret svar (gullstandard status + kropp, ingen `kill_switch`-nøkkel) og bivirkningen skjer (beviser at proben faktisk når effekten, så «ingen bivirkning» ikke er tomt).
 * Rød-først: mot koden FØR fiksen gir hver probe 200 + bivirkning mens bremsen er PÅ. Testen bruker ingen database (fake-tjenester som teller kall); ekte Postgres er i secfix4-vision-capture-db.test.ts og flyttesten.
 */
interface RegisterRoute { route: string; class: string; file: string }
const REGISTER = JSON.parse(readFileSync(fileURLToPath(new URL("../../../config/security/kill-switch-routes.json", import.meta.url)), "utf8")) as { routes: RegisterRoute[] };
const EFFECT_ROUTES = REGISTER.routes.filter((r) => r.class === "effect").map((r) => r.route);

type Mode = "on" | "off" | "throws";
const state: { mode: Mode; reads: number } = { mode: "off", reads: 0 };
const counters = {
  requestCapture: 0, listPending: 0, submitUpload: 0, drain: 0, registerCamera: 0, updateCamera: 0, removeCamera: 0, listCameras: 0,
  famBootstrap: 0, famInvite: 0, famAccept: 0, famDataTenant: 0, famShare: 0, famDelegation: 0
};
const resetCounters = (): void => { for (const k of Object.keys(counters) as Array<keyof typeof counters>) counters[k] = 0; };

const CAPTURE_REQUEST = { request_id: "req-fixed", camera_id: "cam-1", device_id: "dev-1", state: "pending", requested_at: "2026-12-16T10:00:00.000Z", expires_at: "2026-12-16T10:02:00.000Z", resolved_at: null };
/** Syntetiske svar fra den falske familietjenesten (kun form; ingen ekte personer). */
const FAMILY_MEMBER = { person_id: "p-owner", role: "owner", tenant_id: "t-1" };
const FAMILY_INVITATION = { invitation_id: "inv-fixed", invitee_person_id: "p-guest", role: "adult", state: "pending" };
const FAMILY_SHARE = { share_id: "shr-fixed", viewer_person_id: "p-guest", category: "location", state: "active" };
const FAMILY_DELEGATION = { family_delegation_id: "fdl-fixed", agent_person_id: "p-guest", scope: "shared_lists", state: "active" };

interface Probe { token: string | null; body: Record<string, unknown>; offStatus: number; offBody: unknown; effect: () => number }
const PROBES: Readonly<Record<string, Probe>> = {
  "POST /vision/capture/request": { token: "owner", body: { camera_id: "cam-1", idempotency_key: "k-secfix4-0001", ttl_seconds: 120 }, offStatus: 200, offBody: { ok: true, data: CAPTURE_REQUEST }, effect: () => counters.requestCapture },
  "POST /vision/capture/pending": { token: "phone", body: {}, offStatus: 200, offBody: { ok: true, data: { requests: [] } }, effect: () => counters.listPending },
  "POST /vision/capture/upload": {
    token: "phone", body: { request_id: "req-fixed", media_type: "image/jpeg", byte_length: 4, sha256: "0".repeat(64), issued_at: "2026-12-16T10:00:00.000Z", signature: "sig", data_base64: "AAAAAA==" }, offStatus: 200,
    offBody: { ok: true, data: { request: { request_id: "req-fixed", state: "fulfilled" }, outcome: { status: "recorded", reason: "ok", classification_status: "classified", detection_count: 1, snapshot_stored: true, inventory_skipped: 0 } } }, effect: () => counters.submitUpload
  },
  "POST /worker/tick": { token: null, body: {}, offStatus: 200, offBody: { ran: 3 }, effect: () => counters.drain },
  // Rutene som UTVIDER tilgang, eksponering eller fullmakt (F1): samme krav som de andre effekt-rutene.
  "POST /personal/family/bootstrap": { token: "owner", body: {}, offStatus: 200, offBody: { member: FAMILY_MEMBER }, effect: () => counters.famBootstrap },
  "POST /personal/family/invite": { token: "owner", body: { invitee_person_id: "p-guest", role: "adult" }, offStatus: 200, offBody: { invitation: FAMILY_INVITATION }, effect: () => counters.famInvite },
  "POST /personal/family/invitation/accept": { token: "owner", body: { invitation_id: "inv-fixed" }, offStatus: 200, offBody: { member: FAMILY_MEMBER }, effect: () => counters.famAccept },
  "POST /personal/family/data-tenant": { token: "owner", body: { data_tenant_id: "t-data" }, offStatus: 200, offBody: { member: FAMILY_MEMBER }, effect: () => counters.famDataTenant },
  "POST /personal/family/share/grant": { token: "owner", body: { viewer_person_id: "p-guest", category: "location" }, offStatus: 200, offBody: { share: FAMILY_SHARE }, effect: () => counters.famShare },
  "POST /personal/family/delegation/grant": { token: "owner", body: { agent_person_id: "p-guest", scope: "shared_lists" }, offStatus: 200, offBody: { delegation: FAMILY_DELEGATION }, effect: () => counters.famDelegation }
};

const GRANTS: Record<string, Record<string, string>> = {
  owner: { person_id: "p-owner", tenant_id: "t-1", channel: "web", auth_strength: "signed", session_id: "s-1", memory_space: "home", device_id: "web-owner" },
  phone: { person_id: "p-owner", tenant_id: "t-1", channel: "mobile", auth_strength: "signed", session_id: "s-2", memory_space: "home", device_id: "dev-1" },
  // F7: en ikke-eier i SAMME tenant (nettleser og telefon): gyldig grant, men ikke eier-personen.
  member: { person_id: "p-member", tenant_id: "t-1", channel: "web", auth_strength: "signed", session_id: "s-3", memory_space: "home", device_id: "web-member" },
  "member-phone": { person_id: "p-member", tenant_id: "t-1", channel: "mobile", auth_strength: "signed", session_id: "s-4", memory_space: "home", device_id: "dev-member" }
};

interface DepsOptions {
  /** Revisjonslagringen er nede (pool.connect kaster). */
  auditPoolThrows?: boolean;
  /** Uten eier-port i ApiDeps (feilkobling). */
  withoutOwnerGate?: boolean;
  /** En registrerende falsk pool for revisjonsskrivingen (F8): uten den har bremsen ingen pool. */
  auditPool?: unknown;
  /** Overstyrer de lokale rategrensene (F8: tom enhetsgrense). */
  rateLimits?: Record<string, number>;
}

function depsWith(brake: "wired" | "absent", opts: DepsOptions = {}): ApiDeps {
  const reader = { isActiveDurable: async (): Promise<boolean> => { state.reads += 1; if (state.mode === "throws") throw new Error("durable_store_down"); return state.mode === "on"; } };
  const pool = opts.auditPoolThrows === true ? { connect: async () => { throw new Error("audit_store_down"); } } : opts.auditPool;
  return {
    grants: { verify: async (token: string) => (GRANTS[token] !== undefined ? { ok: true, grant: GRANTS[token] } : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: "t-1", person_id: "p-owner" },
    ...(opts.withoutOwnerGate !== true ? { ownerGate: (identity: { person_id: string; tenant_id: string }) => identity.person_id === "p-owner" && identity.tenant_id === "t-1" } : {}),
    ...(opts.rateLimits !== undefined ? { rateLimits: opts.rateLimits } : {}),
    enableDevRoutes: true,
    worker: { drain: async () => { counters.drain += 1; return 3; } },
    ...(brake === "wired" ? { emergencyBrake: { killSwitch: reader, ...(pool !== undefined ? { pool } : {}) } } : {}),
    vision: {
      cameras: {
        listCameras: async () => { counters.listCameras += 1; return []; },
        registerCamera: async () => { counters.registerCamera += 1; return { camera_id: "cam-new" }; },
        updateCamera: async () => { counters.updateCamera += 1; return { camera_id: "cam-1", cooldown_seconds: 60 }; },
        removeCamera: async () => { counters.removeCamera += 1; return true; }
      },
      capture: {
        requestCapture: async () => { counters.requestCapture += 1; return CAPTURE_REQUEST; },
        listPending: async () => { counters.listPending += 1; return []; },
        submitUpload: async () => { counters.submitUpload += 1; return { request: { request_id: "req-fixed", state: "fulfilled" }, outcome: { status: "recorded", reason: "ok", classification_status: "classified", detection_count: 1, snapshot_id: "snap-1" } }; }
      },
      lastSeen: {},
      inventory: {},
      maxUploadBytes: 64 * 1024
    },
    personal: {
      family: {
        ownerPersonId: "p-owner",
        service: {
          bootstrapOwner: async () => { counters.famBootstrap += 1; return FAMILY_MEMBER; },
          invite: async () => { counters.famInvite += 1; return FAMILY_INVITATION; },
          acceptInvitation: async () => { counters.famAccept += 1; return FAMILY_MEMBER; },
          setDataTenant: async () => { counters.famDataTenant += 1; return FAMILY_MEMBER; },
          grantShare: async () => { counters.famShare += 1; return FAMILY_SHARE; },
          grantDelegation: async () => { counters.famDelegation += 1; return FAMILY_DELEGATION; }
        }
      }
    }
  } as unknown as ApiDeps;
}

const closers: Array<() => Promise<void>> = [];
async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** F8: en registrerende falsk pool: hver spørring revisjonsskrivingen gjør havner her (ingen database; samme form som i brake-unit-testen). */
const auditQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];
const recordingAuditPool = {
  connect: async () => ({ query: async (sql: string, params?: unknown[]) => { auditQueries.push({ sql, params }); return { rows: [], rowCount: 0 }; }, release: () => undefined })
};

let wired = "";
let wiredBrokenAudit = "";
let absent = "";
let noGate = "";
let emptyDeviceLimit = "";
let withAuditPool = "";

beforeAll(async () => {
  wired = await listen(depsWith("wired"));
  wiredBrokenAudit = await listen(depsWith("wired", { auditPoolThrows: true }));
  absent = await listen(depsWith("absent"));
  noGate = await listen(depsWith("wired", { withoutOwnerGate: true }));
  emptyDeviceLimit = await listen(depsWith("wired", { rateLimits: { perDevicePerMinute: 0 } }));
  withAuditPool = await listen(depsWith("wired", { auditPool: recordingAuditPool }));
});
afterAll(async () => { for (const c of closers) await c(); });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = any;
/** `query` (f.eks. `?x=1`) legges rett etter stien: rutingen og bremsen skal bruke den normaliserte stien. */
async function hit(base: string, routeKey: string, probe: Probe, mode: Mode, bodyOver: Record<string, unknown> = {}, query = ""): Promise<{ status: number; body: Json }> {
  state.mode = mode;
  resetCounters();
  const path = routeKey.replace(/^POST /, "");
  const res = await fetch(`${base}${path}${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(probe.token !== null ? { grant_token: probe.token } : {}), ...probe.body, ...bodyOver }) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}
const settle = (ms = 60): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe("SECFIX4: registeret og probene er i takt", () => {
  it("hver rute i klassen effect har en probe (og omvendt) - en ny effekt-rute uten probe feller testen", () => {
    expect([...EFFECT_ROUTES].sort()).toEqual(Object.keys(PROBES).sort());
    expect(EFFECT_ROUTES.length).toBeGreaterThanOrEqual(4);
  });
});

describe.each(Object.keys(PROBES))("SECFIX4 effekt-rute %s", (routeKey) => {
  const probe = PROBES[routeKey] as Probe;

  it("bremsen AV: uendret svar (gullstandard) uten kill_switch-felt, og effekten skjer (proben når effekten)", async () => {
    const res = await hit(wired, routeKey, probe, "off");
    expect(res.status, JSON.stringify(res.body)).toBe(probe.offStatus);
    expect(res.body).toEqual(probe.offBody);
    expect(probe.effect()).toBe(1);
  });

  it("bremsen PÅ: 503 effect_blocked/kill_switch_active, nøyaktig feltene error/reason/request_id, INGEN bivirkning", async () => {
    const res = await hit(wired, routeKey, probe, "on");
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(Object.keys(res.body).sort()).toEqual(["error", "reason", "request_id"]);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
    expect(typeof res.body.request_id).toBe("string");
    expect(probe.effect()).toBe(0);
  });

  it("bremsen kan ikke leses (leseren kaster): 503 kill_switch_unreadable og INGEN bivirkning (fail closed)", async () => {
    const res = await hit(wired, routeKey, probe, "throws");
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(probe.effect()).toBe(0);
  });

  it("bremsekoblingen mangler helt (feilkobling): 503 kill_switch_unreadable og INGEN bivirkning, selv om en eventuell bryter ville vært AV", async () => {
    const res = await hit(absent, routeKey, probe, "off");
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    expect(probe.effect()).toBe(0);
  });

  it("revisjonsskriving er beste innsats: en revisjonslagring som er nede endrer ikke avslaget (fortsatt 503 og ingen bivirkning)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await hit(wiredBrokenAudit, routeKey, probe, "on");
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
      expect(probe.effect()).toBe(0);
    } finally { log.mockRestore(); }
  });
});

describe("SECFIX4: bremsen leses per forespørsel (ingen prosesscache) og bare for ruter som trenger den", () => {
  it("tre påfølgende kall mot samme server med bryteren AV -> PÅ -> AV gir 200 -> 503 -> 200 og tre lesinger av bryteren", async () => {
    const probe = PROBES["POST /vision/capture/request"] as Probe;
    state.reads = 0;
    expect((await hit(wired, "POST /vision/capture/request", probe, "off")).status).toBe(200);
    expect((await hit(wired, "POST /vision/capture/request", probe, "on")).status).toBe(503);
    expect((await hit(wired, "POST /vision/capture/request", probe, "off")).status).toBe(200);
    expect(state.reads).toBe(3);
  });

  it("stopp- og les-ruter leser IKKE bryteren (ingen databaserundtur) og er uberørt selv når bryteren ikke kan leses", async () => {
    state.mode = "throws";
    state.reads = 0;
    const list = await fetch(`${wired}/vision/cameras/list`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "owner" }) });
    expect(list.status).toBe(200);
    const removed = await fetch(`${wired}/vision/cameras/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "owner", camera_id: "cam-1", confirm: true, confirm_camera_id: "cam-1" }) });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true, data: { removed: true, camera_id: "cam-1" } });
    expect(state.reads).toBe(0);
  });

  it("konfig-rute: virker med bremsen PÅ og bærer kill_switch: active (unreadable ved lesefeil); AV gir svaret uten feltet", async () => {
    const upd = async (mode: Mode): Promise<{ status: number; body: Json }> => {
      state.mode = mode;
      const res = await fetch(`${wired}/vision/cameras/update`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "owner", camera_id: "cam-1", cooldown_seconds: 60 }) });
      return { status: res.status, body: (await res.json()) as Json };
    };
    expect(await upd("off")).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 } } });
    expect(await upd("on")).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 }, kill_switch: "active" } });
    expect(await upd("throws")).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 }, kill_switch: "unreadable" } });
  });

  it("uten grant (401) og med ugyldig grant (403) er svaret uendret med bremsen PÅ: ingen bremsetilstand til uautentiserte", async () => {
    state.mode = "on";
    const noGrant = await fetch(`${wired}/vision/capture/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ camera_id: "cam-1" }) });
    expect(noGrant.status).toBe(401);
    const badGrant = await fetch(`${wired}/vision/capture/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "bogus", camera_id: "cam-1" }) });
    expect(badGrant.status).toBe(403);
  });
});

describe("SECFIX4 F7: kill_switch-markøren er kun for eieren (samme eier-port som owner_required)", () => {
  const updateAs = async (token: string, mode: Mode, base: string = wired): Promise<{ status: number; body: Json }> => {
    state.mode = mode;
    resetCounters();
    const res = await fetch(`${base}/vision/cameras/update`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, camera_id: "cam-1", cooldown_seconds: 60 }) });
    return { status: res.status, body: (await res.json()) as Json };
  };

  it("eieren (nettleser og telefon) får markøren: active med bremsen PÅ, unreadable når den ikke kan leses, ingenting med bremsen AV", async () => {
    for (const token of ["owner", "phone"]) {
      expect(await updateAs(token, "on"), `${token} på`).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 }, kill_switch: "active" } });
      expect(await updateAs(token, "throws"), `${token} ulesbar`).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 }, kill_switch: "unreadable" } });
      expect(Object.keys((await updateAs(token, "off")).body), `${token} av`).toEqual(["ok", "data"]);
    }
  });

  it("en ikke-eier (nettleser og telefon) får sitt vanlige 403 owner_required UTEN markør, med bremsen PÅ og når den ikke kan leses, og tjenesten nås aldri", async () => {
    for (const token of ["member", "member-phone"]) {
      for (const mode of ["on", "throws", "off"] as const) {
        const res = await updateAs(token, mode);
        expect(res.status, `${token} ${mode}`).toBe(403);
        expect(res.body, `${token} ${mode}`).toMatchObject({ error: "owner_required" });
        expect(Object.keys(res.body).sort(), `${token} ${mode}: ingen markør`).toEqual(["error", "reason", "request_id"]);
        expect(counters.updateCamera, `${token} ${mode}`).toBe(0);
      }
    }
  });

  it("uten eier-port koblet inn får INGEN identitet markøren (heller ikke eieren): ingen port, ingen markør", async () => {
    for (const mode of ["on", "throws"] as const) {
      const res = await updateAs("owner", mode, noGate);
      expect(res.status, mode).toBe(403);
      expect(Object.keys(res.body).sort(), mode).toEqual(["error", "reason", "request_id"]);
    }
  });

  it("effekt-avvisningen er uendret for en ikke-eier: 503 med nøyaktig error/reason/request_id også med ikke-eier-grant (ikke-eier får 503 før 403); med bremsen AV er det 403 owner_required", async () => {
    for (const token of ["member", "member-phone"]) {
      state.mode = "on";
      resetCounters();
      const refused = await fetch(`${wired}/vision/capture/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, camera_id: "cam-1", idempotency_key: "k-secfix4-f7-01", ttl_seconds: 120 }) });
      const body = (await refused.json()) as Json;
      expect(refused.status, token).toBe(503);
      expect(body, token).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
      expect(Object.keys(body).sort(), token).toEqual(["error", "reason", "request_id"]);
      expect(counters.requestCapture, token).toBe(0);
      state.mode = "off";
      const normal = await fetch(`${wired}/vision/capture/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, camera_id: "cam-1", idempotency_key: "k-secfix4-f7-01", ttl_seconds: 120 }) });
      expect(normal.status, token).toBe(403);
      expect(((await normal.json()) as Json).error, token).toBe("owner_required");
      expect(counters.requestCapture, token).toBe(0);
    }
  });
});

describe("SECFIX4 F8: forespørselsstien, rekkefølgen og revisjonen (testhullene overlevende mutanter pekte på)", () => {
  const post = async (base: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: Json }> => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "owner", ...body }) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
  };

  it("hver effekt-rute, også med spørrestreng, avvises med ÉTT svar (503 effect_blocked uten bivirkning) og uten route_unhandled_error (ingen dobbel skriving etter avslaget)", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const routeKey of Object.keys(PROBES)) {
        const probe = PROBES[routeKey] as Probe;
        for (const query of ["", "?x=1", "?x=1&y=2"]) {
          const res = await hit(wired, routeKey, probe, "on", {}, query);
          expect(res.status, `${routeKey}${query}`).toBe(503);
          expect(res.body, `${routeKey}${query}`).toMatchObject({ error: "effect_blocked", reason: "kill_switch_active" });
          expect(Object.keys(res.body).sort(), `${routeKey}${query}`).toEqual(["error", "reason", "request_id"]);
          expect(probe.effect(), `${routeKey}${query}: ingen bivirkning`).toBe(0);
        }
      }
      await settle();
      const doubleWrites = errSpy.mock.calls.filter((c: unknown[]) => String(c[0]).includes("route_unhandled_error"));
      expect(doubleWrites, "et avslag skal ikke etterfølges av en ny skriving til samme svar").toEqual([]);
    } finally { errSpy.mockRestore(); }
  });

  it("en spørrestreng gjør aldri en stopp-, konfig- eller lese-rute til en avvist rute (utestengingsrisiko): bremsen PÅ eller ulesbar gir 200, kun konfig-ruten leser bremsen og bærer markøren", async () => {
    for (const mode of ["on", "throws"] as const) {
      state.mode = mode;
      state.reads = 0;
      const config = await post(wired, "/vision/cameras/update?x=1", { camera_id: "cam-1", cooldown_seconds: 60 });
      expect(config, `${mode} config`).toEqual({ status: 200, body: { ok: true, data: { camera_id: "cam-1", cooldown_seconds: 60 }, kill_switch: mode === "on" ? "active" : "unreadable" } });
      const removed = await post(wired, "/vision/cameras/remove?x=1&y=2", { camera_id: "cam-1", confirm: true, confirm_camera_id: "cam-1" });
      expect(removed, `${mode} stop`).toEqual({ status: 200, body: { ok: true, data: { removed: true, camera_id: "cam-1" } } });
      const listed = await post(wired, "/vision/cameras/list?x=1", {});
      expect(listed.status, `${mode} read`).toBe(200);
      expect(Object.keys(listed.body), `${mode} read`).not.toContain("kill_switch");
      expect(state.reads, `${mode}: kun konfig-ruten leste bremsen`).toBe(1);
    }
  });

  it("rekkefølgen er pinnet: den lokale enhetsgrensen kommer FØR bremsen - en tom enhetsgrense gir 429 rate_limited (ikke 503), og bremsen blir ikke engang lest", async () => {
    state.mode = "on";
    state.reads = 0;
    resetCounters();
    const effect = await post(emptyDeviceLimit, "/vision/capture/request", { camera_id: "cam-1", idempotency_key: "k-secfix4-f8-01", ttl_seconds: 120 });
    const config = await post(emptyDeviceLimit, "/vision/cameras/update", { camera_id: "cam-1", cooldown_seconds: 60 });
    expect(effect.status, JSON.stringify(effect.body)).toBe(429);
    expect(effect.body).toMatchObject({ error: "rate_limited" });
    expect(config.status, JSON.stringify(config.body)).toBe(429);
    expect(Object.keys(config.body), "heller ikke et 429-svar bærer bremsemarkøren").not.toContain("kill_switch");
    expect(state.reads, "bremsen leses først ETTER at enhetsgrensen har sluppet forespørselen gjennom").toBe(0);
    expect(counters.requestCapture + counters.updateCamera).toBe(0);
  });

  it("emergencyBrake MED pool skriver en DENY-revisjonsrad (tool.denied, api_route, handling = metode + sti, i aktørens tenant); UTEN pool ingen revisjon og ingen feil - avslaget er det samme", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      auditQueries.length = 0;
      const probe = PROBES["POST /vision/capture/request"] as Probe;
      const withPool = await hit(withAuditPool, "POST /vision/capture/request", probe, "on");
      expect(withPool.status).toBe(503);
      const audit = auditQueries.find((q) => /INSERT INTO audit_events/.test(q.sql));
      expect(audit, "revisjonsraden skrives når bremsen har en pool").toBeDefined();
      expect(audit?.params).toEqual(expect.arrayContaining(["t-1", "p-owner", "tool.denied", "DENY", "kill_switch_active", "api_route", "POST /vision/capture/request"]));
      expect(auditQueries.some((q) => /set_config\('jarvis\.tenant_id'/.test(q.sql) && (q.params ?? [])[0] === "t-1"), "i aktørens egen tenant").toBe(true);
      const withoutPool = await hit(wired, "POST /vision/capture/request", probe, "on");
      expect(withoutPool.status).toBe(503);
      expect(withoutPool.body).toEqual({ error: "effect_blocked", reason: "kill_switch_active", request_id: expect.any(String) });
      expect(errSpy, "uten pool er det ingen revisjon å feile").not.toHaveBeenCalled();
    } finally { errSpy.mockRestore(); }
  });
});
