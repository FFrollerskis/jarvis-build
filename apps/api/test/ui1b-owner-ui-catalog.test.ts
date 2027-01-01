import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { brakeRegister } from "../src/kill-switch-brake.ts";
import { OWNER_UI_ENDPOINTS, confirmLevel, type OwnerSurface, type OwnerSurfaceAction, type OwnerUiCatalog, type OwnerUiSurfaceId } from "../src/owner-ui/contract.ts";
import { actionIdOf, assertRouteKeys, isReadRoute, refusedUnderLockdown, typedConfirmOf } from "../src/owner-ui/surfaces/common.ts";
import { ROUTES as SITUATION_ROUTES } from "../src/situation-signal-routes.ts";
import { ROUTES as LEDGER_ROUTES } from "../src/tool-ledger-routes.ts";
import { ROUTES as VISION_ROUTES } from "../src/vision-routes.ts";
import { EXPERIENCE_LEDGER_READ_KEYS, ROUTES as EXPERIENCE_ROUTES, type ExperienceLedgerAction } from "../src/experience-ledger-routes.ts";
import { DELEGATE_SESSION_PREFIX, OWNER, OWNER_UI_ALL_ENV, OWNER_UI_EXPERIENCE_ENV, TENANT_A, startOwnerUiWorld, type ApiReply, type OwnerUiServer, type OwnerUiWorld } from "./support/owner-ui-harness.ts";

/**
 * WP-UI1 (UI1b) og WP-CI1b: flatene «Syn», «Uavklarte utførelser» og «Erfaringer» i `POST /owner/surfaces`, mot EKTE `createApiServer`, ekte visjons-, ledger- og erfaringstjenester og embedded Postgres (app-rolle, FORCE RLS).
 * Bevist: «katalog = ruter» for hver domenekombinasjon (uten status/retensjon, domene av), den lukkede endepunktlisten dekkes nøyaktig av flatene (hver sti hører til ÉN flate; erfaringsinnsynets tre handlinger deler én sti og
 * skilles av det faste kroppsfeltet `action`), eier-porten (ikke-eier, delegat, annen tenant: 403 uten flateinformasjon), flagg-AV-paritet med domenene montert, redaksjon, `no-store`, og at
 * klasse/step-up/nødbrems-atferd/bekreftelsesnivå er AVLEDET fra og samsvarer med kildene (rutetabellene, nødbremse-registeret, rutenes autoritetskart og runbook-klassene).
 */
let world: OwnerUiWorld;
let all: OwnerUiServer;
let minimal: OwnerUiServer;
let noDomains: OwnerUiServer;
let onlyNew: OwnerUiServer;
let off: OwnerUiServer;

const repoFile = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const isUnknownRoute = (r: ApiReply): boolean => r.status === 404 && r.body["error"] === "not_found" && r.body["reason"] === undefined;
const catalogOf = (r: ApiReply): OwnerUiCatalog => r.body["data"] as OwnerUiCatalog;
const surfaceById = (catalog: OwnerUiCatalog, id: OwnerUiSurfaceId): OwnerSurface => catalog.surfaces.find((s) => s.id === id) as OwnerSurface;
const endpointsOf = (surface: OwnerSurface): string[] => surface.actions.map((a) => a.endpoint).sort();
/** Eierens webrute i syn-domenet: alt unntatt enhetsrutene (opptaksenheten er ikke en eierflate). */
const WEB_VISION = Object.entries(VISION_ROUTES).filter(([, spec]) => spec.access !== "device").map(([path]) => path).sort();
const DEVICE_VISION = Object.entries(VISION_ROUTES).filter(([, spec]) => spec.access === "device").map(([path]) => path).sort();
/** En rute eieren kan bruke: finnes (ikke ukjent) og har tjenesten sin (ikke `503 *_unavailable`). */
async function usable(server: OwnerUiServer, path: string): Promise<boolean> {
  const res = await world.call(server.base, path, "owner-signed");
  if (isUnknownRoute(res)) return false;
  return !(res.status === 503 && /_unavailable$/.test(String(res.body["error"])));
}

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1bcat");
  world.grants.set("owner-signed", world.grant());
  world.grants.set("owner-active", world.grant({ auth_strength: "active", session_id: "s-active" }));
  world.grants.set("owner-voice", world.grant({ channel: "voice", session_id: "s-voice" }));
  world.grants.set("other-signed", world.grant({ person_id: "person-g4-other", session_id: "s-other", device_id: "web-other" }));
  world.grants.set("owner-tenant-b", world.grant({ tenant_id: "tenant-g4-b", session_id: "s-b" }));
  world.grants.set("delegate", world.grant({ session_id: `${DELEGATE_SESSION_PREFIX}-1` }));
  all = await world.listen({ env: OWNER_UI_EXPERIENCE_ENV, vision: "full", ledger: true, experience: true });
  minimal = await world.listen({ env: OWNER_UI_ALL_ENV, vision: "minimal", ledger: true });
  noDomains = await world.listen({ env: OWNER_UI_EXPERIENCE_ENV });
  onlyNew = await world.listen({ env: { JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "ledger,vision" }, situations: "off", vision: "full", ledger: true });
  off = await world.listen({ env: {}, vision: "full", ledger: true, experience: true });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  await world.db.reset();
  await world.resetAuditBaseline();
});

describe("katalog = ruter for hver domenekombinasjon", () => {
  it("alt montert: fire flater i kontraktens rekkefølge, hver rute i den lukkede listen hører til NØYAKTIG én flate, og listen er unionen (27 ruter, 29 handlinger)", async () => {
    const res = await world.call(all.base, "/owner/surfaces", "owner-signed");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const catalog = catalogOf(res);
    expect(catalog.surfaces.map((s) => s.id)).toEqual(["situations", "vision", "ledger", "experience"]);
    expect(catalog.inactive).toEqual([]);
    const endpoints = catalog.surfaces.flatMap((s) => s.actions.map((a) => a.endpoint));
    expect([...new Set(endpoints)].sort()).toEqual([...OWNER_UI_ENDPOINTS].sort());
    for (const path of OWNER_UI_ENDPOINTS) expect(catalog.surfaces.filter((s) => s.actions.some((a) => a.endpoint === path)).map((s) => s.id), path).toHaveLength(1);
    // Flere handlinger på én sti (kun erfaringsinnsynet) skilles av det faste kroppsfeltet `action`: hvert kall er ulikt.
    const calls = catalog.surfaces.flatMap((s) => s.actions.map((a) => `${a.endpoint}#${String(a.body["action"] ?? "")}`));
    expect(new Set(calls).size).toBe(calls.length);
    expect([new Set(endpoints).size, calls.length]).toEqual([27, 29]);
    expect(endpointsOf(surfaceById(catalog, "situations"))).toEqual(Object.keys(SITUATION_ROUTES).sort());
    expect(endpointsOf(surfaceById(catalog, "vision"))).toEqual(WEB_VISION);
    expect(endpointsOf(surfaceById(catalog, "ledger"))).toEqual(Object.keys(LEDGER_ROUTES).sort());
    const experience = surfaceById(catalog, "experience");
    expect([...new Set(endpointsOf(experience))].sort()).toEqual(Object.keys(EXPERIENCE_ROUTES).sort());
    expect(experience.actions.map((a) => [a.id, a.endpoint, a.body["action"] ?? null])).toEqual([
      ["experience.list", "/owner/experience-ledger", "list"], ["experience.get", "/owner/experience-ledger", "get"], ["experience.stats", "/owner/experience-ledger", "stats"],
      ["experience.correct", "/owner/experience-ledger/correct", null], ["experience.forget", "/owner/experience-ledger/forget", null]
    ]);
    for (const path of new Set(endpoints)) expect(await usable(all, path), path).toBe(true);
  });

  it("enhetsrutene (opptaksenhetens hentepunkt og opplasting) er ALDRI i katalogen, selv om de er montert", async () => {
    expect(DEVICE_VISION).toEqual(["/vision/capture/pending", "/vision/capture/upload"]);
    const res = await world.call(all.base, "/owner/surfaces", "owner-signed");
    for (const path of DEVICE_VISION) {
      expect(res.text.includes(path), path).toBe(false);
      expect((await world.call(all.base, path, "owner-signed")).status, `${path} finnes likevel`).not.toBe(404);
    }
  });

  it("uten status og retensjon i domenet: handlingene og seksjonene vises ikke (ruten ville svart 503), og resten er nøyaktig rutene som virker", async () => {
    const vision = surfaceById(catalogOf(await world.call(minimal.base, "/owner/surfaces", "owner-signed")), "vision");
    const reachable: string[] = [];
    for (const path of WEB_VISION) if (await usable(minimal, path)) reachable.push(path);
    expect(endpointsOf(vision)).toEqual(reachable);
    expect(endpointsOf(vision)).not.toEqual(expect.arrayContaining(["/vision/status"]));
    expect(endpointsOf(vision)).not.toEqual(expect.arrayContaining(["/vision/retention/get"]));
    expect(endpointsOf(vision)).not.toEqual(expect.arrayContaining(["/vision/retention/set"]));
    expect(reachable).toHaveLength(WEB_VISION.length - 3);
    expect(vision.sections.map((s) => s.id)).not.toContain("status");
    expect(vision.sections.map((s) => s.id)).not.toContain("retention");
    for (const section of vision.sections) expect(section.action_ids.length, section.id).toBeGreaterThan(0);
  });

  it("domenene ikke montert: flatene meldes `domain_disabled` uten handlinger, og rutene finnes ikke (404)", async () => {
    const catalog = catalogOf(await world.call(noDomains.base, "/owner/surfaces", "owner-signed"));
    expect(catalog.surfaces.map((s) => s.id)).toEqual(["situations"]);
    expect(catalog.inactive).toEqual([{ id: "vision", reason: "domain_disabled" }, { id: "ledger", reason: "domain_disabled" }, { id: "experience", reason: "domain_disabled" }]);
    for (const path of [...WEB_VISION, ...Object.keys(LEDGER_ROUTES), ...Object.keys(EXPERIENCE_ROUTES)]) expect(isUnknownRoute(await world.call(noDomains.base, path, "owner-signed")), path).toBe(true);
  });

  it("kun de nye flatene på listen (situasjonene av): vision og ledger vises i kontraktens rekkefølge, og ingen situasjonsrute er i katalogen", async () => {
    const res = await world.call(onlyNew.base, "/owner/surfaces", "owner-signed");
    const catalog = catalogOf(res);
    expect(catalog.surfaces.map((s) => s.id)).toEqual(["vision", "ledger"]);
    expect(catalog.inactive).toEqual([]);
    expect(res.text.includes("/situations/")).toBe(false);
  });

  it("katalogen er ren data: overlever en JSON-runde uendret, ingen HTML, begrenset størrelse", async () => {
    const res = await world.call(all.base, "/owner/surfaces", "owner-signed");
    const data = catalogOf(res);
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
    expect(JSON.stringify(data)).not.toMatch(/<[a-z]/i);
    expect(res.text.length).toBeLessThan(80_000);
  });
});

describe("eier-porten og flagg AV med de nye domenene montert", () => {
  it("ikke-eier, delegat og eierens grant i en ANNEN tenant: 403 owner_required uten flateinformasjon (katalogen og hver ny rute)", async () => {
    for (const token of ["other-signed", "delegate", "owner-tenant-b"]) {
      const res = await world.call(all.base, "/owner/surfaces", token);
      expect(res.status, token).toBe(403);
      expect(Object.keys(res.body).sort(), token).toEqual(["error", "reason", "request_id"]);
      expect(res.text, token).not.toMatch(/situations|surfaces|vision|ledger|experience|Erfaring|contract_version|lockdown|inactive/);
      for (const path of [...WEB_VISION, ...Object.keys(LEDGER_ROUTES), ...Object.keys(EXPERIENCE_ROUTES)]) {
        const denied = await world.call(all.base, path, token);
        expect(denied.status, `${token} ${path}`).toBe(403);
        expect(denied.body["error"], `${token} ${path}`).toBe("owner_required");
      }
    }
    expect((await world.db.adminPool.query(`SELECT 1 FROM vision_cameras`)).rows).toEqual([]);
  });

  it("flagg AV: `/owner` og `/owner/surfaces` er byte-like ukjente ruter selv når syn- og ledger-rutene er montert", async () => {
    const strip = (r: ApiReply): { status: number; headers: Record<string, string>; body: Record<string, unknown> } => {
      const headers: Record<string, string> = {};
      r.headers.forEach((value, key) => { headers[key] = key === "date" || key === "x-request-id" ? "-" : value; });
      const body = { ...r.body };
      delete body["request_id"];
      return { status: r.status, headers, body };
    };
    const catalog = await world.call(off.base, "/owner/surfaces", "owner-signed");
    expect(isUnknownRoute(catalog)).toBe(true);
    expect(strip(catalog)).toEqual(strip(await world.call(off.base, "/owner/ukjent", "owner-signed")));
    const page = await fetch(`${off.base}/owner`);
    const unknown = await fetch(`${off.base}/owner-ukjent`);
    expect(page.status).toBe(404);
    expect(await page.json() as Record<string, unknown>).toMatchObject({ error: (await unknown.json() as Record<string, unknown>)["error"] });
    // Domenerutene selv er uendret av flagget (de har egne forutsetninger).
    for (const path of ["/vision/cameras/list", "/tool-ledger/queue", "/owner/experience-ledger"]) expect(await usable(off, path), path).toBe(true);
  });

  it("ingen identitet, hemmelighet, grant eller intern sti i katalogen", async () => {
    const res = await world.call(all.base, "/owner/surfaces", "owner-signed");
    for (const needle of [OWNER, TENANT_A, "owner-signed", "grant_token", "password", "secret", "Bearer ", "/home/", "node_modules", "postgres://"]) expect(res.text.includes(needle), needle).toBe(false);
    expect(res.text).not.toMatch(/sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\./);
  });
});

describe("avledning: merkene i katalogen er det serveren håndhever (L6/L7)", () => {
  let catalog: OwnerUiCatalog;
  let actions: OwnerSurfaceAction[];
  beforeAll(async () => {
    catalog = catalogOf(await world.call(all.base, "/owner/surfaces", "owner-signed"));
    actions = catalog.surfaces.flatMap((s) => s.actions);
  });
  const byEndpoint = (path: string): OwnerSurfaceAction => actions.find((a) => a.endpoint === path) as OwnerSurfaceAction;

  it("step-up og modus følger rutetabellen i syn-domenet, og samsvarer med autoritetskartet i nødbremse-registeret for ALLE handlinger", () => {
    const routeAuth = (JSON.parse(repoFile("config/security/kill-switch-routes.json")) as { route_auth: Record<string, string> }).route_auth;
    for (const path of WEB_VISION) {
      const action = byEndpoint(path);
      expect(action.step_up, path).toBe(VISION_ROUTES[path]?.access === "owner_write");
      expect(action.mode, path).toBe(VISION_ROUTES[path]?.access === "owner_read" ? "read" : "write");
    }
    for (const action of actions) {
      const auth = routeAuth[`POST ${action.endpoint}`];
      expect(auth, action.id).toMatch(/^eier(\+step-up)?$/);
      expect(action.step_up, action.id).toBe(auth === "eier+step-up");
    }
  });

  it("nødbrems-atferd følger registeret: KUN effekt-ruter merkes `under_lockdown: refused` (i dag opptaksforespørselen), alt annet ikke", () => {
    const register = brakeRegister();
    for (const action of actions) {
      const cls = register.routes.get(`POST ${action.endpoint}`);
      expect(cls, action.id).toBeDefined();
      expect(action.under_lockdown, action.id).toBe(cls === "effect" ? "refused" : undefined);
    }
    expect(actions.filter((a) => a.under_lockdown === "refused").map((a) => a.id)).toEqual(["vision.capture.request"]);
  });

  it("syn-klassene er nøyaktig risikoklassene i runbookens tabell (WPG3 §4)", () => {
    const table = new Map<string, string>();
    for (const line of repoFile("docs/runbooks/WPG3_VISION.md").split("\n")) {
      const cells = line.split("|").map((c) => c.trim());
      if (cells.length < 4 || !cells[1]?.includes("/vision/")) continue;
      for (const match of cells[1].matchAll(/`(\/vision\/[a-z/_-]+)`/g)) table.set(match[1] as string, (cells[2] as string).slice(0, 1));
    }
    expect([...table.keys()].sort()).toEqual([...WEB_VISION, ...DEVICE_VISION].sort());
    for (const path of WEB_VISION) expect(byEndpoint(path).capability_class, path).toBe(table.get(path));
    // Ledgeren: køen er lesing (A); avgjørelsen får den strengeste klassen en rad kan ha (D), siden serveren er klassebevisst per rad.
    expect(byEndpoint("/tool-ledger/queue").capability_class).toBe("A");
    expect(byEndpoint("/tool-ledger/resolve").capability_class).toBe("D");
  });

  it("bekreftelsesnivå: lesing ingen; ALL skriving minst dialog; destruktivt og klasse D skrevet; angrebarhet og tillit som avtalt", () => {
    for (const action of actions) {
      expect(action.confirm, action.id).toBe(confirmLevel(action.mode, action.capability_class, action.destructive));
      if (action.mode === "read") expect(action.confirm, action.id).toBe("none");
      else expect(["dialog", "typed"], action.id).toContain(action.confirm);
      if (/(^|\.)(remove|reset|delete|clear)(_|$)/.test(action.id)) expect(action.destructive, action.id).toBe(true);
      if (action.destructive) expect(action.confirm, action.id).toBe("typed");
    }
    expect(byEndpoint("/vision/cameras/remove")).toMatchObject({ confirm: "typed", destructive: true, reversible: false, typed_confirm: { flag_key: "confirm", echo_key: "confirm_camera_id", echo_field: "camera_id" }, idempotency_key: false });
    expect(byEndpoint("/tool-ledger/resolve")).toMatchObject({ confirm: "typed", destructive: true, reversible: false, typed_confirm: { echo_row_columns: ["tool_id", "action"] }, idempotency_key: false, row_binding: { form: true, row_key: { body_key: "idempotency_key", column: "idempotency_key" }, expect: { state_tag: "state_tag" } } });
    expect(byEndpoint("/vision/capture/request")).toMatchObject({ confirm: "dialog", idempotency_key: true, reversible: false, row_binding: { when: { key: "source_type", equals: "iphone" } } });
    expect(byEndpoint("/vision/retention/set")).toMatchObject({ confirm: "dialog", reversible: false, typed_confirm: { flag_key: "confirm", echo_key: "confirm_memory_space" } });
    expect(byEndpoint("/vision/retention/set").typed_confirm).not.toHaveProperty("echo_field");
    // WP-LEDGERH1: skrivingen bærer vinduene eieren så (radens egne kolonner), og avslaget har flatens egen tekst.
    expect(byEndpoint("/vision/retention/set").row_binding?.expect).toEqual({ expected_retention_days: "retention_days", expected_snapshot_retention_days: "snapshot_retention_days" });
    expect(byEndpoint("/vision/retention/set").error_texts?.["retention_changed"]).toContain("Verdiene er endret");
    for (const path of ["/vision/cameras/register", "/vision/cameras/update"]) expect(byEndpoint(path), path).toMatchObject({ confirm: "dialog", destructive: false, step_up: true, idempotency_key: false });
    for (const path of ["/vision/last-seen", "/vision/inventory", "/tool-ledger/queue"]) expect(byEndpoint(path).output_trust, path).toBe("untrusted");
    // WP-CI1b: erfaringsflaten. Rettelsen bekreftes i en dialog (klasse B), glemmingen skrives (klasse D, destruktiv); begge er radbundne og uten angremulighet, og bare referanser vises (ingen fritekst).
    const experience = actions.filter((a) => a.endpoint.startsWith("/owner/experience-ledger"));
    expect(experience.map((a) => [a.id, a.mode, a.capability_class, a.confirm, a.step_up])).toEqual([
      ["experience.list", "read", "A", "none", false], ["experience.get", "read", "A", "none", false], ["experience.stats", "read", "A", "none", false],
      ["experience.correct", "write", "B", "dialog", true], ["experience.forget", "write", "D", "typed", true]
    ]);
    expect(byEndpoint("/owner/experience-ledger/correct")).toMatchObject({ destructive: false, reversible: false, idempotency_key: false, body: { confirm: true }, row_binding: { source_action: "experience.list", map: { experience_id: "experience_id" }, when: { key: "corrected", equals: false } } });
    expect(byEndpoint("/owner/experience-ledger/forget")).toMatchObject({ destructive: true, reversible: false, typed_confirm: { flag_key: "confirm", echo_field: "experience_id" }, row_binding: { source_action: "experience.list", map: { experience_id: "experience_id" } } });
    for (const action of experience) expect(action.output_trust, action.id).toBe("internal");
    for (const action of experience) for (const field of action.fields) expect(["experience_id", "task_family", "outcome", "limit", "before"], `${action.id}.${field.name}`).toContain(field.name);
    // De eneste tekstfeltene er erfarings-id-er (id-en handlingen gjelder, og sidebladningens «eldre enn»).
    for (const action of experience) for (const field of action.fields.filter((f) => f.kind === "text")) expect([field.name, field.max_length], action.id).toEqual([action.id === "experience.list" ? "before" : "experience_id", 36]);
    // Detaljene og oversikten har lister av objekter: begge viser dem som egne felt.
    for (const id of ["experience.get", "experience.stats"]) expect(experience.find((a) => a.id === id)?.result, id).toMatchObject({ view: "detail", nested: true });
  });

  it("felt, nøkler og rader: hvert felt er en nøkkel ruten kjenner, ingen identitetsfelt, og kun handlingen med egen rutenøkkel lager en idempotensnøkkel (ledgeren bruker radens)", () => {
    const forbidden = new Set<string>([...FORBIDDEN_IDENTITY_BODY_KEYS, "grant_token"]);
    for (const action of actions) {
      // Erfaringsinnsynet: tre handlinger deler stien og har hver sine nøkler (samme tabell som ruten håndhever).
      const experienceKeys = action.endpoint === "/owner/experience-ledger" ? ["action", ...EXPERIENCE_LEDGER_READ_KEYS[action.body["action"] as ExperienceLedgerAction]] : EXPERIENCE_ROUTES[action.endpoint]?.keys;
      const keys: readonly string[] = SITUATION_ROUTES[action.endpoint]?.keys ?? VISION_ROUTES[action.endpoint]?.keys ?? LEDGER_ROUTES[action.endpoint]?.keys ?? experienceKeys ?? [];
      const rowKey = action.row_binding?.row_key?.body_key;
      expect(action.idempotency_key, action.id).toBe(keys.includes("idempotency_key") && rowKey !== "idempotency_key");
      for (const field of action.fields) {
        expect(forbidden.has(field.name), `${action.id}.${field.name}`).toBe(false);
        expect(keys, `${action.id}.${field.name}`).toContain(field.name);
      }
      const typed = action.typed_confirm ?? {};
      for (const key of [typed.flag_key, typed.echo_key]) if (key !== undefined) expect(keys, `${action.id}.typed.${key}`).toContain(key);
      // Hver rutenøkkel har en vei inn: et felt, en bekreftelsesnøkkel, radens nøkkel eller idempotensnøkkelen siden selv lager.
      for (const key of keys) {
        // Faste kroppsfelt (erfaringsflatens `action` og `confirm`) er også en vei inn.
        const covered = action.fields.some((f) => f.name === key) || Object.keys(action.body).includes(key)
          || [typed.flag_key, typed.echo_key, rowKey].includes(key) || Object.keys(action.row_binding?.expect ?? {}).includes(key) || (action.idempotency_key && key === "idempotency_key");
        expect(covered, `${action.id}: rutenøkkelen ${key}`).toBe(true);
      }
    }
  });

  it("seksjonene og bindingene: unike id-er, auto-last kun lesing uten påkrevde felt, radbinding og forhåndsvisning peker på lesing", () => {
    for (const surface of catalog.surfaces) {
      const byId = new Map(surface.actions.map((a) => [a.id, a] as const));
      expect(byId.size).toBe(surface.actions.length);
      for (const section of surface.sections) {
        for (const id of section.action_ids) expect(byId.has(id), id).toBe(true);
        for (const id of section.auto_load) {
          const action = byId.get(id) as OwnerSurfaceAction;
          expect(action.mode, id).toBe("read");
          expect(action.fields.filter((f) => f.required && f.default === undefined), id).toEqual([]);
        }
      }
      for (const action of surface.actions) {
        if (action.preview_action !== undefined) expect(byId.get(action.preview_action)?.mode, action.id).toBe("read");
        if (action.row_binding !== undefined) expect(byId.get(action.row_binding.source_action)?.mode, action.id).toBe("read");
      }
    }
  });

  it("feltverdiene i syn-flaten er de tjenesten godtar: kameraskjemaets valg kommer fra domenet, og retensjonsgrensene er rutens egne", async () => {
    const vision = surfaceById(catalog, "vision");
    const register = vision.actions.find((a) => a.id === "vision.cameras.register") as OwnerSurfaceAction;
    const options = (name: string): string[] => (register.fields.find((f) => f.name === name)?.options ?? []).map((o) => o.value);
    expect(options("source_type")).toEqual(["home_assistant", "iphone"]);
    expect(options("zone_kind")).toEqual(["home", "workplace", "shared"]);
    expect(options("route_policy")).toEqual(["discard", "local_only", "store_snapshot"]);
    const retention = await world.call(all.base, "/vision/retention/get", "owner-signed");
    const limits = (retention.body["data"] as { retention: { limits: Record<string, { min: number; max: number }> } }).retention.limits;
    const set = vision.actions.find((a) => a.id === "vision.retention.set") as OwnerSurfaceAction;
    for (const name of ["retention_days", "snapshot_retention_days"]) {
      const field = set.fields.find((f) => f.name === name);
      expect([field?.min, field?.max], name).toEqual([limits[name]?.min, limits[name]?.max]);
    }
    expect(vision.spaces[0]?.id).toBe("home");
    expect(vision.spaces.map((s) => s.id)).not.toContain("health");
  });
});

describe("steg-opp: hver skriving i de nye flatene avvises FØR noe skrives uten signert økt", () => {
  it("syn: usignert økt og talekanal får 403 step_up_required på hver skriving, og ingen kamera- eller retensjonsrad skrives", async () => {
    const vision = surfaceById(catalogOf(await world.call(all.base, "/owner/surfaces", "owner-signed")), "vision");
    for (const action of vision.actions) {
      const active = await world.call(all.base, action.endpoint, "owner-active");
      const voice = await world.call(all.base, action.endpoint, "owner-voice");
      if (action.step_up) {
        expect(active.body, action.id).toMatchObject({ error: "step_up_required", reason: "step_up_required:signed_device_session" });
        expect(voice.body["reason"], action.id).toBe("step_up_required:channel_voice_not_allowed");
      } else {
        expect(active.body["error"], action.id).not.toBe("step_up_required");
        expect(voice.body["error"], action.id).not.toBe("step_up_required");
      }
    }
    expect((await world.db.adminPool.query(`SELECT 1 FROM vision_cameras`)).rows).toEqual([]);
    expect((await world.db.adminPool.query(`SELECT 1 FROM vision_retention_policies`)).rows).toEqual([]);
  });

  it("ledger: klasse C og D krever signert økt selv med eier-grant; klasse B avgjøres med eierporten (radens kolonne sier hva som gjelder)", async () => {
    await world.seedLedger("ui1b:c", "unverified", 100, { tool: "rt_c" });
    await world.seedLedger("ui1b:d", "unverified", 100, { tool: "rt_d" });
    await world.seedLedger("ui1b:b", "unverified", 100, { tool: "rt_b" });
    await world.seedLedger("ui1b:x", "unverified", 100, { tool: "ukjent_verktoy" });
    const queue = await world.call(all.base, "/tool-ledger/queue", "owner-active");
    const entries = (queue.body["data"] as { entries: Array<{ idempotency_key: string; step_up_required: boolean; state_tag: string }> }).entries;
    const tag = Object.fromEntries(entries.map((e) => [e.idempotency_key, e.state_tag]));
    expect(Object.fromEntries(entries.map((e) => [e.idempotency_key, e.step_up_required]))).toEqual({ "ui1b:c": true, "ui1b:d": true, "ui1b:b": false, "ui1b:x": true });
    for (const key of ["ui1b:c", "ui1b:d", "ui1b:x"]) {
      const res = await world.call(all.base, "/tool-ledger/resolve", "owner-active", { idempotency_key: key, resolution: "executed", provider_checked: true, state_tag: tag[key] });
      expect(res.body, key).toMatchObject({ error: "step_up_required" });
    }
    const b = await world.call(all.base, "/tool-ledger/resolve", "owner-active", { idempotency_key: "ui1b:b", resolution: "executed", provider_checked: true, state_tag: tag["ui1b:b"] });
    expect(b.status).toBe(200);
    expect((await world.db.adminPool.query(`SELECT idempotency_key FROM tool_executions WHERE tenant_id = $1 AND status = 'unverified' ORDER BY 1`, [TENANT_A])).rows.map((r) => (r as { idempotency_key: string }).idempotency_key)).toEqual(["ui1b:c", "ui1b:d", "ui1b:x"]);
  });
});

describe("steg-opp: erfaringsflatens to skrivinger (WP-CI1b)", () => {
  it("usignert økt og talekanal får 403 step_up_required på rett og glem, og ingenting skrives", async () => {
    const experience = surfaceById(catalogOf(await world.call(all.base, "/owner/surfaces", "owner-signed")), "experience");
    const before = Number((await world.db.adminPool.query(`SELECT count(*) AS n FROM events`)).rows[0].n);
    const body = { experience_id: `exp_${"0".repeat(32)}`, confirm: true };
    for (const action of experience.actions.filter((a) => a.step_up)) {
      expect((await world.call(all.base, action.endpoint, "owner-active", body)).body, action.id).toMatchObject({ error: "step_up_required", reason: "step_up_required:signed_device_session" });
      expect((await world.call(all.base, action.endpoint, "owner-voice", body)).body["reason"], action.id).toBe("step_up_required:channel_voice_not_allowed");
    }
    expect(experience.actions.filter((a) => a.step_up).map((a) => a.id)).toEqual(["experience.correct", "experience.forget"]);
    expect(Number((await world.db.adminPool.query(`SELECT count(*) AS n FROM events`)).rows[0].n)).toBe(before);
  });
});

describe("felles avledning (fail closed): ukjente ruter, manglende felt og bekreftelsesnøkler", () => {
  it("en uregistrert rute regnes som skriving OG avvist av nødbremsen; en registrert lese-rute er lesing", () => {
    for (const path of ["/vision/finnes-ikke", "/tool-ledger/finnes-ikke", "/vision/cameras/register/", ""]) {
      expect(isReadRoute(path), path).toBe(false);
      expect(refusedUnderLockdown(path), path).toBe(true);
    }
    expect([isReadRoute("/vision/cameras/list"), refusedUnderLockdown("/vision/cameras/list")]).toEqual([true, false]);
    expect([isReadRoute("/vision/capture/request"), refusedUnderLockdown("/vision/capture/request")]).toEqual([false, true]);
    expect([isReadRoute("/vision/cameras/remove"), refusedUnderLockdown("/vision/cameras/remove")]).toEqual([false, false]);
  });

  it("hver rutenøkkel må være dekket og intet felt utenfor ruten: ellers kastes (flaten vises ikke)", () => {
    const fields = [{ name: "camera_id", kind: "text" as const, label_no: "x", required: true }];
    expect(() => assertRouteKeys("t", ["camera_id", "confirm"], fields, ["confirm"])).not.toThrow();
    expect(() => assertRouteKeys("t", ["camera_id", "confirm"], fields, [])).toThrow("owner_ui_route_key_without_field:t:confirm");
    expect(() => assertRouteKeys("t", ["confirm"], fields, ["confirm"])).toThrow("owner_ui_field_not_a_route_key:t:camera_id");
  });

  it("bekreftelsesnøklene avledes av rutens egne (`confirm_<felt>`): flagg kun når ruten har `confirm`, felt kun når ruten har det", () => {
    expect(typedConfirmOf(["camera_id", "confirm", "confirm_camera_id"])).toEqual({ flag_key: "confirm", echo_key: "confirm_camera_id", echo_field: "camera_id" });
    expect(typedConfirmOf(["retention_days", "confirm", "confirm_memory_space"])).toEqual({ flag_key: "confirm", echo_key: "confirm_memory_space" });
    expect(typedConfirmOf(["camera_id", "confirm_camera_id"])).toEqual({ echo_key: "confirm_camera_id", echo_field: "camera_id" });
    expect(typedConfirmOf(["camera_id", "confirm"])).toBeUndefined();
    expect(actionIdOf("vision", "/vision/", "/vision/last-seen")).toBe("vision.last_seen");
    expect(() => actionIdOf("vision", "/vision/", "/situations/signals/status")).toThrow("owner_ui_route_outside_surface");
  });
});
