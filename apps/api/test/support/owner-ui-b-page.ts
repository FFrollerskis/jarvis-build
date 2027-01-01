import { createHash } from "node:crypto";
import { buildOwnerUiApi, catalogOf } from "../../src/owner-ui/catalog.ts";
import type { OwnerUiCatalog } from "../../src/owner-ui/contract.ts";
import { parseOwnerUiFlags } from "../../src/owner-ui/flags.ts";
import { runPage, type FetchAnswer, type FetchCall, type PageHarness, type ScriptedFetchRoute } from "./fake-dom.ts";
import { NOW_ISO, SERVED_OWNER, loaded, need, type MutAction, type MutCatalog } from "./owner-ui-page.ts";

/**
 * WP-UI1b: hjelper for fake-DOM-testene av flatene «Syn» og «Uavklarte utførelser» i eier-siden: den EKTE katalogen (bygd av produksjonskoden fra rutetabellene, uten database) og en skriptet «server» med tilstand som svarer i
 * rutenes former (de samme kodene og 409-svarene). Den ekte serveren bevises i katalog- og flyttestene; her kan hvilket som helst felt inneholde fiendtlig tekst.
 */
export function uiBCatalog(over: Partial<OwnerUiCatalog> = {}, vision: { status: boolean; retention: boolean } = { status: true, retention: true }): OwnerUiCatalog {
  const api = buildOwnerUiApi(parseOwnerUiFlags({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "vision,ledger" }), { situations: null, vision, ledger: true }).api;
  return { ...catalogOf(api, false), ...over };
}
export function mutatedB(edit: (catalog: MutCatalog) => void): OwnerUiCatalog {
  const copy = JSON.parse(JSON.stringify(uiBCatalog())) as MutCatalog;
  edit(copy);
  return copy as unknown as OwnerUiCatalog;
}
export function actionInB(catalog: MutCatalog, id: string): MutAction {
  return need(catalog.surfaces.flatMap((s) => s.actions).find((a) => a.id === id), `handling ${id}`);
}

export type Row = Record<string, unknown>;
export const camera = (n: number, over: Row = {}): Row => ({
  camera_id: `cam-${n}`, tenant_id: "tenant-ui1", memory_space_id: "home", person_id: "person-ui1", label: `Kamera ${n}`, source_type: "home_assistant", source_ref: `camera.stue_${n}`,
  trigger_entities: ["binary_sensor.inngang"], room_id: null, zone_kind: "home", route_policy: "local_only", cooldown_seconds: 30, enabled: true, created_at: NOW_ISO, updated_at: NOW_ISO, ...over
});
export const phoneCamera = (n: number, over: Row = {}): Row => camera(n, { source_type: "iphone", source_ref: `iphone-enhet-${n}`, trigger_entities: [], ...over });
export const item = (n: number, over: Row = {}): Row => ({
  item_id: `item-${n}`, room_id: "rom-1", room_name: "Stua", object_label: "nøkler", confidence: 0.9, effective_confidence: 0.8, present: true, seen_count: 3, first_seen_at: NOW_ISO, last_seen_at: NOW_ISO, expires_at: NOW_ISO, ...over
});
/** WP-LEDGERH1: køens tilstandsmerkelapp (her en fast, syntetisk verdi per nøkkel; den ekte beregnes av serveren). */
export const ledgerTag = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 32);
export const ledgerEntry = (key: string, over: Row = {}): Row => ({
  state_tag: ledgerTag(key), idempotency_key: key, tool_id: "rt_c", action: "mutate", capability_class: "C", step_up_required: true, status: "unverified", status_before_reconcile: null, reason: "postcondition_unverified", external_id: "ext-1",
  executed_at: NOW_ISO, reconciled_at: null, age_minutes: 90, recovery: "sjekk hos leverandøren", ...over
});
export interface Retention { retention_days: number; snapshot_retention_days: number | null; configured: boolean }

export interface UiBOptions {
  /** Katalogen `POST /owner/surfaces` svarer med (`data`). Standard: den ekte, uten lockdown. */
  catalog?: unknown;
  cameras?: Row[];
  items?: Row[];
  entries?: Row[];
  retention?: Partial<Retention>;
  /** `signal_situations` i `affects_existing` (som med JARVIS_SITUATION_SIGNALS=on). */
  derived?: boolean;
  /** Nødbremsen slik rutene ser den: `effect`-rutene avvises (503) og `config`-svar merkes. */
  braked?: boolean;
  grantTtlMs?: number;
  /** Svarer FØR den skriptede serveren (feilinjeksjon). `undefined` = la serveren svare. */
  override?: (call: FetchCall, server: UiBServer) => FetchAnswer | undefined | Promise<FetchAnswer | undefined>;
}
export interface UiBServer {
  route: ScriptedFetchRoute;
  cameras: Row[];
  entries: Row[];
  items: Row[];
  retention: Retention;
  braked: boolean;
  grants: Array<{ space: string; token: string }>;
  /** Sidens kall til skrivestiene, i rekkefølge. */
  writes: FetchCall[];
}

export const VISION_WRITE_PATHS = ["/vision/cameras/register", "/vision/cameras/update", "/vision/cameras/remove", "/vision/capture/request", "/vision/retention/set", "/tool-ledger/resolve"] as const;

export function uiBServer(options: UiBOptions = {}): UiBServer {
  const server: UiBServer = {
    route: async () => undefined, cameras: options.cameras ?? [camera(1), phoneCamera(2)], entries: options.entries ?? [ledgerEntry("k-1")], items: options.items ?? [item(1)],
    retention: { retention_days: 30, snapshot_retention_days: null, configured: false, ...options.retention }, braked: options.braked ?? false, grants: [], writes: []
  };
  const marked = (body: Record<string, unknown>): FetchAnswer => ({ body: { ...body, ...(server.braked ? { kill_switch: "active" } : {}) } });
  const ok = (data: unknown): FetchAnswer => marked({ ok: true, data });
  const retentionData = (space: string): Row => ({
    configured: server.retention.configured, retention_days: server.retention.retention_days, snapshot_retention_days: server.retention.snapshot_retention_days,
    effective_snapshot_retention_days: Math.min(server.retention.snapshot_retention_days ?? 7, server.retention.retention_days), updated_at: NOW_ISO, memory_space: space, applies_to: "new_records",
    ...(options.derived === true ? { affects_existing: ["signal_situations"] } : {})
  });
  server.route = async (call) => {
    const injected = await options.override?.(call, server);
    if (injected !== undefined) return injected;
    const { path, body } = call;
    if (path === "/devices/challenge") return { body: { challenge: `utfordring-${server.grants.length + 1}` } };
    if (path === "/devices/register") return { body: { ok: true } };
    if (path === "/session/authorize") {
      const space = String(body["memory_space"]);
      const token = `GRANT-${space}-${server.grants.length + 1}`;
      server.grants.push({ space, token });
      return { body: { ok: true, grant: { grant_token: token, expires_at_ms: Date.now() + (options.grantTtlMs ?? 3_600_000) } } };
    }
    if (path === "/owner/surfaces") return { body: { ok: true, data: options.catalog ?? uiBCatalog({ lockdown: server.braked }) } };
    if ((VISION_WRITE_PATHS as readonly string[]).includes(path)) server.writes.push(call);
    const space = server.grants.find((g) => g.token === body["grant_token"])?.space ?? "home";
    const found = (): Row | undefined => server.cameras.find((c) => c["camera_id"] === body["camera_id"]);
    switch (path) {
      case "/vision/status": return ok({ poller: { enabled: false }, classifier: false, embeddings: true });
      case "/vision/cameras/list": return ok({ cameras: server.cameras });
      case "/vision/cameras/register": {
        const row = camera(server.cameras.length + 1, { ...body, grant_token: undefined, camera_id: `cam-new-${server.cameras.length + 1}`, trigger_entities: body["trigger_entities"] ?? [], cooldown_seconds: body["cooldown_seconds"] ?? 30, enabled: body["enabled"] ?? true, room_id: body["room_id"] ?? null });
        server.cameras.push(row);
        return ok(row);
      }
      case "/vision/cameras/update": {
        const row = found();
        if (row === undefined) return { status: 404, body: { error: "camera_not_found" } };
        for (const [key, value] of Object.entries(body)) if (key !== "grant_token" && key !== "camera_id") row[key] = value;
        return ok(row);
      }
      case "/vision/cameras/remove": {
        const id = String(body["camera_id"]);
        if (body["confirm"] !== true || body["confirm_camera_id"] !== id) return { status: 409, body: { error: "confirmation_required", reason: "confirm_true_and_confirm_camera_id_required", confirm_camera_id_required: id, request_id: "req-1" } };
        const at = server.cameras.findIndex((c) => c["camera_id"] === id);
        if (at < 0) return { status: 404, body: { error: "camera_not_found" } };
        server.cameras.splice(at, 1);
        return ok({ removed: true, camera_id: id });
      }
      case "/vision/capture/request": {
        if (server.braked) return { status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-1" } };
        return ok({ request_id: "vis-cap-1", camera_id: body["camera_id"], device_id: "iphone-enhet-2", state: "pending", requested_at: NOW_ISO, expires_at: NOW_ISO, resolved_at: null });
      }
      case "/vision/last-seen": return ok({ query: body["query"], found: false, caveats: ["kun kamerahendelser"] });
      case "/vision/inventory": return ok({ items: server.items });
      case "/vision/retention/get": return ok({ retention: retentionData(space) });
      case "/vision/retention/set": {
        const days = Number(body["retention_days"]);
        const snapshot = body["snapshot_retention_days"] as number | null;
        const expectedDays = body["expected_retention_days"];
        const expectedSnapshot = body["expected_snapshot_retention_days"];
        if (typeof expectedDays !== "number" || !(expectedSnapshot === null || typeof expectedSnapshot === "number")) return { status: 400, body: { error: "malformed_request", reason: "expected_retention_days", request_id: "req-1" } };
        const current = server.retention;
        // Som tjenesten: en gjentatt, allerede gjeldende verdi er en no-op; ellers må de gjeldende vinduene være de eieren så.
        if (current.configured && current.retention_days === days && current.snapshot_retention_days === snapshot) return ok({ changed: false, shortened: [], retention: retentionData(space) });
        if (expectedDays !== current.retention_days || expectedSnapshot !== current.snapshot_retention_days) return { status: 409, body: { error: "retention_changed", request_id: "req-1" } };
        const shorter = [days < server.retention.retention_days ? "retention_days" : "", (snapshot ?? 7) < (server.retention.snapshot_retention_days ?? 7) ? "snapshot_retention_days" : ""].filter(Boolean);
        if (shorter.length > 0 && !(body["confirm"] === true && body["confirm_memory_space"] === space)) {
          return { status: 409, body: { error: "confirmation_required", reason: "confirm_true_and_confirm_memory_space_required", shortened: shorter, confirm_memory_space_required: space, ...(options.derived === true && shorter.includes("retention_days") ? { affects_existing: ["signal_situations"] } : {}), request_id: "req-1" } };
        }
        server.retention = { retention_days: days, snapshot_retention_days: snapshot, configured: true };
        return ok({ changed: true, shortened: shorter, retention: retentionData(space) });
      }
      case "/tool-ledger/queue": return ok({ total: server.entries.length, entries: server.entries });
      case "/tool-ledger/resolve": {
        if (typeof body["state_tag"] !== "string") return { status: 400, body: { error: "malformed_request", reason: "state_tag", request_id: "req-1" } };
        const at = server.entries.findIndex((e) => e["idempotency_key"] === body["idempotency_key"]);
        if (at < 0) return { status: 404, body: { error: "ledger_entry_not_found", request_id: "req-1" } };
        if (server.entries[at]?.["state_tag"] !== body["state_tag"]) return { status: 409, body: { error: "ledger_state_changed", ledger_status: server.entries[at]?.["status"], request_id: "req-1" } };
        const [row] = server.entries.splice(at, 1);
        return ok({ idempotency_key: body["idempotency_key"], tool_id: row?.["tool_id"], action: row?.["action"], from_status: "unverified", to_status: body["resolution"] === "executed" ? "succeeded" : "failed", resolution: body["resolution"], capability_class: "C" });
      }
      default: return undefined;
    }
  };
  return server;
}

export interface UiBRun { page: PageHarness; server: UiBServer }
/** Starter den serverte siden på `#vision` eller `#ledger` mot den skriptede serveren, og venter til flaten er lastet og de automatiske lesingene har svart. */
export async function bootB(hash: "#vision" | "#ledger", options: UiBOptions = {}): Promise<UiBRun> {
  const server = uiBServer(options);
  const page = runPage(SERVED_OWNER, server.route, { pathname: "/owner", hash });
  await loaded(page);
  const autoLoaded = hash === "#vision" ? ["vision-status", "vision-cameras-list", "vision-inventory", "vision-retention-get"] : ["ledger-queue"];
  for (const id of autoLoaded) {
    await page.waitFor(() => { const el = page.document.getElementById(`res-${id}`); return el === null || (el.textContent !== "" && !el.textContent.includes("Laster")); }, `${id} har svart`);
  }
  return { page, server };
}
