import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { OWNER_UI_ENDPOINTS } from "../src/owner-ui/contract.ts";
import { renderStaticPage } from "../src/server.ts";
import { runPage, type PageHarness } from "./support/fake-dom.ts";
import { OTHER, OWNER, OWNER_UI_ALL_ENV, TENANT_A, TENANT_B, pageRoute, startOwnerUiWorld, type OwnerUiServer, type OwnerUiWorld, type PageRouteOptions } from "./support/owner-ui-harness.ts";
import { OWNER_SOURCE, answerDialog, businessCalls, buttonsFor, callsTo, clickRow, dialogOpen, dialogState, domId, loaded, messageOf, need, rowButton, setField, sleep, submitForm, waitDialog } from "./support/owner-ui-page.ts";

/**
 * WP-UI1 (UI1b), FLYTTEST mot den EKTE serveren (kjører alltid, krever ingen nettleser): den serverte siden `apps/web/owner.html` i fake-DOM, alt unntatt enhetsbevis og `/session/authorize` som EKTE HTTP til `createApiServer` med ekte
 * syn- og ledger-tjenester mot embedded Postgres (app-rolle, FORCE RLS). Samme reise som den ekte nettleserflyten UI-05: registrer kamera -> endre -> be om bilde -> korte ned oppbevaring (skrevet rom) -> fjern med skrevet id; ledger-køen ->
 * avgjør en rad (avkrysning + skrevet «verktøy.handling.nøkkelslutt»); nødbremsen PÅ (banner, opptak avvist, fjerning krever skrevet bekreftelse og virker); database- og revisjonsrader; feil identitet og flagg AV.
 */
let world: OwnerUiWorld;
let server: OwnerUiServer;

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1bflow");
  server = await world.listen({ env: OWNER_UI_ALL_ENV, vision: "full", ledger: true });
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  server.setKillSwitch("off");
  await world.db.reset();
  await world.db.adminPool.query(`DELETE FROM vision_capture_requests; DELETE FROM vision_cameras; DELETE FROM vision_retention_policies; DELETE FROM tool_executions`);
  await world.resetAuditBaseline();
});

const HTML = renderStaticPage(OWNER_SOURCE, "TESTNONCE", { tenant_id: TENANT_A, person_id: OWNER });
function open(hash: "#vision" | "#ledger", options: PageRouteOptions = {}): PageHarness {
  const { route } = pageRoute(world, server, options);
  return runPage(HTML, route, { pathname: "/owner", hash });
}
const resultText = (page: PageHarness, id: string): string => page.byId(`res-${id}`).textContent;
const settled = async (page: PageHarness, id: string): Promise<void> => { await page.waitFor(() => { const el = page.document.getElementById(`res-${id}`); return el !== null && el.textContent !== "" && !el.textContent.includes("Laster"); }, `${id} har svart`); };
async function openVision(options: PageRouteOptions = {}): Promise<PageHarness> {
  const page = open("#vision", options);
  await loaded(page);
  await settled(page, "vision-cameras-list");
  await settled(page, "vision-retention-get");
  return page;
}
async function openLedger(): Promise<PageHarness> {
  const page = open("#ledger");
  await loaded(page);
  await settled(page, "ledger-queue");
  return page;
}
const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await world.db.adminPool.query(sql, params)).rows as T[];
interface Camera { camera_id: string; label: string; enabled: boolean; source_type: string; memory_space_id: string }
const cameras = (): Promise<Camera[]> => q<Camera>("SELECT camera_id, label, enabled, source_type, memory_space_id FROM vision_cameras WHERE tenant_id = $1 ORDER BY created_at, camera_id", [TENANT_A]);
const captureStates = async (): Promise<string[]> => (await q<{ state: string }>("SELECT state FROM vision_capture_requests WHERE tenant_id = $1", [TENANT_A])).map((r) => r.state);
/** Venter (asynkront) til en betingelse mot databasen er sann. */
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - start > 8000) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}
/** Trykker en blokks «Utfør»/«Hent»-knapp, venter på dialogen og svarer. */
async function writeForm(page: PageHarness, action: string, values: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(values)) setField(page, action, name, value);
  submitForm(page, action);
  await waitDialog(page);
}
/** Trykker radknappen når den er tegnet: etter en skriving leses tabellen på nytt, og under last kan knappen mangle et øyeblikk. */
async function press(page: PageHarness, action: string, rowId: string): Promise<void> {
  await page.waitFor(() => rowButton(page, action, rowId) !== undefined, `radknapp ${action}`);
  clickRow(page, action, rowId);
}
/** Åpner en radhandlings skjema (handlinger med `form`), fyller, sender og venter på dialogen. */
async function rowForm(page: PageHarness, action: string, rowId: string, values: Record<string, string> = {}): Promise<void> {
  await press(page, action, rowId);
  await page.waitFor(() => page.document.getElementById(`form-${domId(action)}`) !== null, `skjema for ${action}`);
  await writeForm(page, action, values);
}
const done = async (page: PageHarness, action: string): Promise<void> => { await page.waitFor(() => messageOf(page, action).includes("Utført") && !dialogOpen(page), `${action} utført (${messageOf(page, action)})`); };
/** Alle forretningskall står på den lukkede listen eller er katalogen; ingen kropp bærer identitet; grantet sist. */
function expectOnlyAllowlistedTraffic(page: PageHarness): void {
  const allowed = new Set<string>([...OWNER_UI_ENDPOINTS, "/owner/surfaces", "/devices/challenge", "/devices/register", "/session/authorize"]);
  for (const call of page.fetchCalls) expect(allowed.has(call.path), call.path).toBe(true);
  for (const call of businessCalls(page)) {
    for (const key of Object.keys(call.body)) expect(FORBIDDEN_IDENTITY_BODY_KEYS.includes(key), `${call.path}: ${key}`).toBe(false);
    if (call.path !== "/owner/surfaces") expect(Object.keys(call.body).at(-1), call.path).toBe("grant_token");
  }
}
const CAMERA = { source_type: "iphone", source_ref: "iphone-ui1b", zone_kind: "home", route_policy: "local_only" };

describe("FLYT syn: registrer -> endre -> be om bilde -> kort ned oppbevaring -> fjern med skrevet id", () => {
  it("hele reisen mot den ekte serveren og databasen, med dialognivåene og revisjonsradene", async () => {
    const page = await openVision();
    expect(page.byId("surface-nav").textContent).toContain("Syn");
    expect(page.byId("surface-nav").textContent).toContain("Uavklarte utførelser");
    expect(resultText(page, "vision-cameras-list")).toContain("Ingen kameraer i dette rommet.");

    // 1. Registrer (klasse B, step-up, dialog uten skrevet bekreftelse).
    await writeForm(page, "vision.cameras.register", { label: "Telefon i gangen", ...CAMERA });
    expect(dialogState(page)).toMatchObject({ cls: "klasse B", typedShown: false, reversible: "kan angres" });
    expect(dialogState(page).step).toContain("krever signert enhetsøkt");
    answerDialog(page, "ok");
    const [camera] = await until(cameras, (r) => r.length === 1, "kameraet er lagret");
    const id = need(camera, "kameraet").camera_id;
    expect(camera).toMatchObject({ label: "Telefon i gangen", source_type: "iphone", enabled: true, memory_space_id: "home" });
    await page.waitFor(() => rowButton(page, "vision.cameras.update", id) !== undefined, "listen viser raden");

    // 2. Endre: bare det endrede feltet går til serveren.
    await done(page, "vision.cameras.register");
    await rowForm(page, "vision.cameras.update", id, { label: "Telefon på kjøkkenet" });
    answerDialog(page, "ok");
    await until(cameras, (r) => r[0]?.label === "Telefon på kjøkkenet", "navnet er endret");
    expect(callsTo(page, "/vision/cameras/update")[0]?.body).toEqual({ camera_id: id, label: "Telefon på kjøkkenet", grant_token: expect.any(String) });

    // 3. Be om bilde (klasse C, kan ikke angres): en ventende rad, egen nøkkel.
    await done(page, "vision.cameras.update");
    await rowForm(page, "vision.capture.request", id);
    expect(dialogState(page)).toMatchObject({ cls: "klasse C", typedShown: false, reversible: "kan IKKE angres" });
    answerDialog(page, "ok");
    await until(captureStates, (s) => s.length === 1, "forespørselen er lagret");
    expect(await captureStates()).toEqual(["pending"]);
    expect(String(callsTo(page, "/vision/capture/request")[0]?.body["idempotency_key"])).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);

    // 4. Kort ned oppbevaringen: serveren krever skrevet rom (409), dialogen viser hva som berøres, og en NY eierhandling sender bekreftelsen.
    await done(page, "vision.capture.request");
    await page.waitFor(() => buttonsFor(page, "vision.retention.set").length > 0, "radknappen for oppbevaring");
    clickRow(page, "vision.retention.set", buttonsFor(page, "vision.retention.set")[0]?.getAttribute("data-row-id") ?? "");
    await page.waitFor(() => page.document.getElementById("form-vision-retention-set") !== null, "skjema");
    await writeForm(page, "vision.retention.set", { retention_days: "7" });
    answerDialog(page, "ok");
    await page.waitFor(() => dialogOpen(page) && dialogState(page).typedShown, "serveren krever skrevet bekreftelse");
    expect(dialogState(page).typedLabel).toBe("Skriv «home» for å bekrefte");
    expect(await q("SELECT 1 FROM vision_retention_policies")).toEqual([]);
    answerDialog(page, "ok", "home");
    await until(() => q<{ retention_days: number }>("SELECT retention_days FROM vision_retention_policies WHERE tenant_id = $1", [TENANT_A]), (r) => r[0]?.retention_days === 7, "vinduet er kortet ned");
    // WP-LEDGERH1: begge kallene (med og uten bekreftelse) bærer vinduene eieren så.
    expect(callsTo(page, "/vision/retention/set").map((c) => [c.body["expected_retention_days"], c.body["expected_snapshot_retention_days"]])).toEqual([[30, null], [30, null]]);

    // 5. Fjern: skrevet kamera-id; feil id gir ingenting, riktig id fjerner raden.
    await done(page, "vision.retention.set");
    await press(page, "vision.cameras.remove", id);
    await waitDialog(page);
    expect(dialogState(page)).toMatchObject({ cls: "klasse D", typedShown: true, typedLabel: `Skriv «${id}» for å bekrefte`, okDisabled: true, reversible: "kan IKKE angres" });
    answerDialog(page, "ok", "cam-feil");
    await page.waitFor(() => !dialogOpen(page) && messageOf(page, "vision.cameras.remove").includes("Avbrutt"), "avvist bekreftelse");
    expect(callsTo(page, "/vision/cameras/remove")).toHaveLength(0);
    await press(page, "vision.cameras.remove", id);
    await waitDialog(page);
    answerDialog(page, "ok", id);
    await until(cameras, (r) => r.length === 0, "kameraet er fjernet");
    await page.waitFor(() => resultText(page, "vision-cameras-list").includes("Ingen kameraer i dette rommet."), "listen er tom igjen");

    // 6. Revisjonsrader i rekkefølge, av eieren, med økt-id fra siden.
    const audit = (await world.audit("vision.")).filter((r) => r.type !== "vision.capture");
    expect(audit.map((r) => r.type)).toEqual(["vision.camera_registered", "vision.camera_updated", "vision.capture_requested", "vision.retention_set", "vision.camera_removed"]);
    for (const row of audit) { expect(row.person_id).toBe(OWNER); expect(row.session_id ?? "").toMatch(/^s-page-\d+$/); }
    expectOnlyAllowlistedTraffic(page);
  }, 90_000);
});

describe("FLYT syn: avslått opptak", () => {
  it("serverens egen avslagskode for et avslått kamera vises med flatens forklaring, og ingen rad lagres", async () => {
    world.grants.set("flow-off-camera", world.grant());
    const created = await world.call(server.base, "/vision/cameras/register", "flow-off-camera", { label: "Avslått", ...CAMERA, enabled: false });
    const id = (created.body["data"] as { camera_id: string }).camera_id;
    const page = await openVision();
    await rowForm(page, "vision.capture.request", id);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, "vision.capture.request").includes("Kameraet er slått av"), "avslaget forklares");
    expect(await captureStates()).toEqual([]);
  }, 60_000);
});

describe("FLYT ledger: køen -> avgjør en rad", () => {
  it("avkrysningen settes av eieren, den skrevne «verktøy.handling.nøkkelslutt» kreves, radens nøkkel sendes, og raden får utfallet med revisjonsrad", async () => {
    await world.seedLedger("ui1b:flow:1", "unverified", 100, { tool: "rt_c", external: "ref-syntetisk", reason: "no_readback" });
    const page = await openLedger();
    expect(resultText(page, "ledger-queue")).toContain("rt_c");
    await press(page, "ledger.resolve", "ui1b:flow:1");
    await page.waitFor(() => page.document.getElementById("form-ledger-resolve") !== null, "skjema");
    expect(page.byId("f-ledger-resolve-provider_checked").checked).toBe(false);
    setField(page, "ledger.resolve", "resolution", "executed");
    submitForm(page, "ledger.resolve");
    await sleep(20);
    expect(dialogOpen(page)).toBe(false);
    expect(messageOf(page, "ledger.resolve")).toContain("Kryss av");
    page.byId("f-ledger-resolve-provider_checked").checked = true;
    submitForm(page, "ledger.resolve");
    await waitDialog(page);
    expect(dialogState(page)).toMatchObject({ cls: "klasse D", typedShown: true, typedLabel: "Skriv «rt_c.mutate.i1bflow1» for å bekrefte" });
    answerDialog(page, "ok", "rt_c.mutate.i1bflow1");
    const rows = await until(() => q<{ status: string; resolution: string; resolved_by: string }>("SELECT status, resolution, resolved_by FROM tool_executions WHERE tenant_id = $1", [TENANT_A]), (r) => r[0]?.status === "succeeded", "raden er avgjort");
    expect(rows[0]).toMatchObject({ resolution: "executed", resolved_by: OWNER });
    expect(callsTo(page, "/tool-ledger/resolve")[0]?.body).toMatchObject({ idempotency_key: "ui1b:flow:1", resolution: "executed", provider_checked: true, state_tag: expect.stringMatching(/^[0-9a-f]{32}$/) });
    await page.waitFor(() => resultText(page, "ledger-queue").includes("Ingen uavklarte") || buttonsFor(page, "ledger.resolve").length === 0, "køen er tom");
    expect((await world.audit("tool.ledger_resolved")).map((r) => [r.person_id, r.decision])).toEqual([[OWNER, "ALLOW"]]);
    expectOnlyAllowlistedTraffic(page);
  }, 60_000);
});

describe("FLYT nødbrems PÅ: banner, opptak avvist, fjerning krever skrevet bekreftelse og virker", () => {
  it("opptaksforespørselen avvises uten rad; fjerningen (bevisst unntak) går gjennom etter skrevet id med lockdown-tekst", async () => {
    world.grants.set("flow-kill", world.grant());
    const created = await world.call(server.base, "/vision/cameras/register", "flow-kill", { label: "Nødbrems", ...CAMERA });
    const id = (created.body["data"] as { camera_id: string }).camera_id;
    server.setKillSwitch("active");
    const page = await openVision();
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(false);

    await rowForm(page, "vision.capture.request", id);
    expect(dialogState(page)).toMatchObject({ typedShown: true, lockdownShown: true });
    expect(dialogState(page).lockdownText).toContain("serveren avviser denne handlingen så lenge bremsen er på");
    answerDialog(page, "ok", "vision.capture.request");
    await page.waitFor(() => messageOf(page, "vision.capture.request").includes("kill switch"), "avslaget vises");
    expect(await captureStates()).toEqual([]);

    await press(page, "vision.cameras.remove", id);
    await waitDialog(page);
    expect(dialogState(page)).toMatchObject({ typedShown: true, lockdownShown: true, okDisabled: true });
    expect(dialogState(page).lockdownText).toContain("kill switch er aktiv eller kan ikke leses; denne handlingen stoppes ikke av den");
    answerDialog(page, "ok", id);
    await until(cameras, (r) => r.length === 0, "fjernet under bremsen");
  }, 60_000);
});

describe("FLYT: feil identitet og flagg AV", () => {
  it.each([["en annen person", { person_id: OTHER }], ["en annen tenant", { tenant_id: TENANT_B }]] as Array<[string, Record<string, string>]>)("%s: katalogen avvises (403), ingen flate vises og ingenting leses eller endres", async (_name, over) => {
    const page = open("#vision", { grantOver: () => over });
    await page.waitFor(() => page.byId("notices").textContent.includes("Bare eieren har tilgang til dette."), "avslaget vises");
    expect(page.byId("surface-nav").textContent).toBe("");
    expect(page.byId("surface-panel").textContent).toBe("");
    expect(businessCalls(page).map((c) => c.path)).toEqual(["/owner/surfaces"]);
    expect(await cameras()).toEqual([]);
  });

  it("flagg AV (uten JARVIS_OWNER_UI): katalogen finnes ikke (samme 404 som ukjent rute); domenerutene virker som før", async () => {
    const off = await world.listen({ env: {}, vision: "full", ledger: true });
    world.grants.set("flow-off", world.grant());
    const catalog = await world.post(off.base, "/owner/surfaces", { grant_token: "flow-off" });
    const unknown = await world.post(off.base, "/owner-finnes-ikke", { grant_token: "flow-off" });
    expect([catalog.status, unknown.status]).toEqual([404, 404]);
    const strip = (body: Record<string, unknown>): Record<string, unknown> => { const copy = { ...body }; delete copy["request_id"]; return copy; };
    expect(strip(catalog.body)).toEqual(strip(unknown.body));
    expect((await world.post(off.base, "/vision/cameras/list", { grant_token: "flow-off" })).status).toBe(200);
    await off.close();
  });
});
