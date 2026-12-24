import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SituationSignalsTransport, situationSignalsToolDefinitions } from "@jarvis/situations";
import { buildOwnerUiApi, catalogOf } from "../../src/owner-ui/catalog.ts";
import type { OwnerUiCatalog } from "../../src/owner-ui/contract.ts";
import { parseOwnerUiFlags } from "../../src/owner-ui/flags.ts";
import { renderStaticPage } from "../../src/server.ts";
import { runPage, type FakeElement, type FakeIndexedDb, type FetchAnswer, type FetchCall, type PageHarness, type ScriptedFetchRoute } from "./fake-dom.ts";

/**
 * WP-UI1: DELT hjelper for fake-DOM-testene av eier-siden (`apps/web/owner.html`): kilden og den serverte siden, den ekte katalogen bygd uten database, en skriptet «server» med tilstand (abonnementer, grant per rom, innrullering)
 * og små hjelpere for å finne og betjene elementer. Ingen database og ingen tjener her: tester som trenger den ekte tjeneren bruker `owner-ui-harness.ts` (`pageRoute`).
 */
export const OWNER_HTML_PATH = fileURLToPath(new URL("../../../web/owner.html", import.meta.url));
export const OWNER_SOURCE = readFileSync(OWNER_HTML_PATH, "utf8");
export const OWNER_IDENTITY = { tenant_id: "tenant-ui1", person_id: "person-ui1" };
export const SERVED_OWNER = renderStaticPage(OWNER_SOURCE, "TESTNONCE", OWNER_IDENTITY);
export const NOW_ISO = "2026-12-01T10:00:00.000Z";

/** Den EKTE katalogen (bygd av produksjonskoden fra rutetabellen og verktøydefinisjonene), uten database. */
export function realCatalog(over: Partial<OwnerUiCatalog> = {}, feedback = true): OwnerUiCatalog {
  const tools = situationSignalsToolDefinitions(new SituationSignalsTransport({} as never), { feedback });
  const api = buildOwnerUiApi(parseOwnerUiFlags({ JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "situations" }), { situations: { tools, feedback } }).api;
  return { ...catalogOf(api, false), ...over };
}

export type Row = Record<string, unknown>;
export const subRow = (n: number, over: Row = {}): Row => ({
  subscription_id: `sub-${n}`, source: "home_assistant", event_type: "door_open_too_long", filter: { entities: [{ entity_id: "binary_sensor.inngang", role: "door" }] }, enabled: true, updated_at: NOW_ISO, ...over
});

export interface ScriptedOwnerOptions {
  /** Katalogen `POST /owner/surfaces` svarer med (`data`). Standard: den ekte, uten lockdown. Et svar-objekt (med status) gir hele svaret. */
  catalog?: unknown | { status: number; body: unknown };
  /** Enheten er allerede innrullert (standard ja). Uten: `/session/authorize` svarer `unknown_device` til `/devices/register` er kalt. */
  registered?: boolean;
  grantTtlMs?: number;
  /** Svarer FØR den skriptede serveren (feilinjeksjon: nettverksfeil, 5xx, 409 m.m.). `undefined` = la serveren svare. */
  override?: (call: FetchCall, server: ScriptedOwnerServer) => FetchAnswer | undefined | Promise<FetchAnswer | undefined>;
  subs?: Row[];
}
export interface ScriptedOwnerServer {
  route: ScriptedFetchRoute;
  subs: Row[];
  /** Hvert utstedte grant: rommet det gjelder og selve tokenet (i rekkefølge). */
  grants: Array<{ space: string; token: string }>;
  registeredAt: { replacedUrlsAtRegister: number | null };
  state: { registered: boolean; nextSub: number };
  /** Sidens kall til skrivestiene (alt som ikke er lesing/katalog/enhetsbevis), i rekkefølge. */
  writes: FetchCall[];
}

const WRITE_PATHS = new Set(["/situations/signals/subscriptions/subscribe", "/situations/signals/subscriptions/set-enabled", "/situations/signals/subscriptions/remove", "/situations/signals/quiet-bypass", "/situations/signals/feedback", "/situations/signals/rule-tuning/reset"]);

/** En liten, tilstandsholdig modell av serveren (kun for atferdstester av SIDEN; den ekte serveren bevises i katalog-/flyttestene). */
export function scriptedOwnerServer(options: ScriptedOwnerOptions = {}, page?: () => PageHarness | undefined): ScriptedOwnerServer {
  const server: ScriptedOwnerServer = {
    route: async () => undefined, subs: options.subs ?? [], grants: [], registeredAt: { replacedUrlsAtRegister: null }, state: { registered: options.registered ?? true, nextSub: (options.subs?.length ?? 0) + 1 }, writes: []
  };
  const ok = (data: unknown): FetchAnswer => ({ body: { ok: true, data } });
  server.route = async (call) => {
    const injected = await options.override?.(call, server);
    if (injected !== undefined) return injected;
    const { path, body } = call;
    if (path === "/devices/challenge") return { body: { challenge: `utfordring-${server.grants.length + 1}` } };
    if (path === "/devices/register") {
      server.registeredAt.replacedUrlsAtRegister = page?.()?.replacedUrls.length ?? null;
      server.state.registered = true;
      return { body: { ok: true } };
    }
    if (path === "/session/authorize") {
      if (!server.state.registered) return { status: 403, body: { ok: false, reason: "unknown_device" } };
      const space = String(body["memory_space"]);
      const token = `GRANT-${space}-${server.grants.length + 1}`;
      server.grants.push({ space, token });
      return { body: { ok: true, grant: { grant_token: token, expires_at_ms: Date.now() + (options.grantTtlMs ?? 3_600_000) } } };
    }
    if (path === "/owner/surfaces") {
      const catalog = options.catalog;
      if (catalog !== undefined && typeof catalog === "object" && catalog !== null && "status" in catalog && "body" in catalog) return catalog as FetchAnswer;
      return { body: { ok: true, data: catalog ?? realCatalog() } };
    }
    if (WRITE_PATHS.has(path)) server.writes.push(call);
    switch (path) {
      case "/situations/signals/status": return ok({ enabled: true, running: false, tick: 7, last: null });
      case "/situations/signals/subscriptions/list": return ok({ subscriptions: server.subs });
      case "/situations/signals/subscriptions/subscribe": {
        const row = subRow(server.state.nextSub++, { source: body["source"], event_type: body["event_type"], filter: body["filter"] ?? {}, enabled: body["enabled"] ?? true });
        server.subs.push(row);
        return ok(row);
      }
      case "/situations/signals/subscriptions/set-enabled": {
        const row = server.subs.find((r) => r["subscription_id"] === body["subscription_id"]);
        if (row === undefined) return { status: 404, body: { error: "subscription_not_found" } };
        row["enabled"] = body["enabled"];
        return ok(row);
      }
      case "/situations/signals/subscriptions/remove": {
        const id = String(body["subscription_id"]);
        if (body["confirm"] !== true || body["confirm_subscription_id"] !== id) {
          return { status: 409, body: { error: "confirmation_required", reason: "confirm_true_and_confirm_subscription_id_required", confirm_subscription_id_required: id, request_id: "req-1" } };
        }
        const at = server.subs.findIndex((r) => r["subscription_id"] === id);
        if (at < 0) return { status: 404, body: { error: "subscription_not_found" } };
        server.subs.splice(at, 1);
        return ok({ removed: true, subscription_id: id });
      }
      case "/situations/signals/quiet-bypass": return ok({ critical_bypass_quiet: body["enabled"] });
      case "/situations/signals/log": return ok({ signals: [] });
      case "/situations/signals/assessments": return { body: { ok: true, untrusted: true, data: { assessments: [] } } };
      case "/situations/signals/simulate": return ok({ situation_id: body["situation_id"], verdicts: [] });
      case "/situations/signals/rule-tuning": return ok({ rules: [
        { rule_key: "home_assistant:door_open_too_long", name: "door_open_minutes", effective: 15, default_value: 10, min: 5, max: 60, tuned: true, last_changed_at: NOW_ISO, reason: "feedback" },
        { rule_key: "home_assistant:water_leak", name: "leak_confirm", effective: 1, default_value: 1, min: 1, max: 3, tuned: false, last_changed_at: null, reason: null }
      ] });
      case "/situations/signals/feedback": return ok({ recorded: true });
      case "/situations/signals/rule-tuning/reset": return ok({ reset: true });
      default: return undefined;
    }
  };
  return server;
}

export interface BootRun {
  search?: string; hash?: string; trackLocation?: boolean; globals?: Record<string, unknown>; storage?: Map<string, string>; idb?: FakeIndexedDb; html?: string;
}
export interface Boot { page: PageHarness; server: ScriptedOwnerServer }
/** Starter den serverte siden (`/owner#situations`) mot den skriptede serveren. `html` lar en test bruke en annen eier-identitet. */
export function boot(options: ScriptedOwnerOptions = {}, run: BootRun = {}): Boot {
  const holder: { page?: PageHarness } = {}; // siden kan kalle serveren allerede mens den starter, før `runPage` har returnert
  const server = scriptedOwnerServer(options, () => holder.page);
  const { html, ...pageOptions } = run;
  const page = runPage(html ?? SERVED_OWNER, server.route, { pathname: "/owner", hash: "#situations", ...pageOptions });
  holder.page = page;
  return { page, server };
}

/** `domId` i siden: alt som ikke er bokstav/tall/_/- blir `-`. */
export const domId = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, "-");
export const loaded = (page: PageHarness): Promise<void> => page.waitFor(() => page.byId("updated").textContent.startsWith("Oppdatert"), "siden har lastet flatene");
export const LIST_ID = "situations.subscriptions.list";
/** Flatene er lastet OG abonnementslisten (den automatisk hentede lesingen) har fått svar. */
export async function ready(options: ScriptedOwnerOptions = {}, run: BootRun = {}): Promise<Boot> {
  const b = boot(options, run);
  await loaded(b.page);
  await b.page.waitFor(() => { const t = b.page.byId(`res-${domId(LIST_ID)}`).textContent; return t !== "" && !t.includes("Laster"); }, "abonnementslisten har fått svar");
  return b;
}
/** Radknappen (`data-action-id` + `data-row-id`) for en rad i en tabell, eller `undefined`. */
export const rowButton = (page: PageHarness, actionId: string, rowId: string): FakeElement | undefined => buttonsFor(page, actionId).find((b) => b.getAttribute("data-row-id") === rowId);
/** Alt eieren ser i bekreftelsesdialogen (lest fra DOM). */
export function dialogState(page: PageHarness): { open: boolean; title: string; cls: string; step: string; reversible: string; desc: string; rollback: string; lockdownText: string; lockdownShown: boolean; typedShown: boolean; typedLabel: string; okDisabled: boolean; summary: string[] } {
  return {
    open: page.byId("confirm-dialog").open, title: page.byId("confirm-title").textContent, cls: page.byId("confirm-class").textContent, step: page.byId("confirm-stepup").textContent,
    reversible: page.byId("confirm-reversible").textContent, desc: page.byId("confirm-desc").textContent, rollback: page.byId("confirm-rollback").textContent,
    lockdownText: page.byId("confirm-lockdown").textContent, lockdownShown: !page.byId("confirm-lockdown").classList.contains("hidden"),
    typedShown: !page.byId("confirm-typed-wrap").classList.contains("hidden"), typedLabel: page.byId("confirm-typed-label").textContent, okDisabled: page.byId("confirm-ok").disabled,
    summary: page.byId("confirm-summary").children.map((c) => c.textContent)
  };
}
/** Venter til en handlings resultatflate har vist `needle` (autolasting av lesinger er asynkron). */
export const resultHas = (page: PageHarness, actionId: string, needle: string): Promise<void> => page.waitFor(() => page.byId(`res-${domId(actionId)}`).textContent.includes(needle), `resultatet for ${actionId} viser «${needle}»`);
export const textOf = (el: FakeElement): string => el.textContent;
export const buttonsFor = (page: PageHarness, actionId: string): FakeElement[] => page.byId("surface-panel").findAll((el) => el.tagName === "button" && el.getAttribute("data-action-id") === actionId);
export const fieldOf = (page: PageHarness, actionId: string, field: string): FakeElement => page.byId(`f-${domId(actionId)}-${domId(field)}`);
export const setField = (page: PageHarness, actionId: string, field: string, value: string): void => { const el = fieldOf(page, actionId, field); el.value = value; el.dispatch("change"); el.dispatch("input"); };
export const submitForm = (page: PageHarness, actionId: string): void => page.byId(`form-${domId(actionId)}`).dispatch("submit");
export const messageOf = (page: PageHarness, actionId: string): string => page.byId(`msg-${domId(actionId)}`).textContent;
export const dialogOpen = (page: PageHarness): boolean => page.byId("confirm-dialog").open;
export const waitDialog = (page: PageHarness): Promise<void> => page.waitFor(() => dialogOpen(page), "bekreftelsesdialogen åpnes");
export const typedWrapHidden = (page: PageHarness): boolean => page.byId("confirm-typed-wrap").classList.contains("hidden");
/** Besvarer dialogen: skriv `typed` (hvis gitt) og lukk med `ok` eller `cancel` (som knappene i `<form method=dialog>`). */
export function answerDialog(page: PageHarness, result: "ok" | "cancel", typed?: string): void {
  if (typed !== undefined) {
    page.byId("confirm-typed").value = typed;
    page.byId("confirm-typed").dispatch("input");
  }
  page.byId("confirm-dialog").close(result);
}
/** Dialogen lukkes UTEN et valg (som Escape i en nettleser som ikke rører returverdien): kun `close`-hendelsen, ingen ny returverdi. */
export function dismissDialog(page: PageHarness): void {
  const dialog = page.byId("confirm-dialog");
  dialog.open = false;
  dialog.dispatch("close");
}
/** Utfører en skriving fra skjema til svar: send inn, vent på dialogen, bekreft (med skrevet tekst om nødvendig). */
export async function confirmWrite(page: PageHarness, result: "ok" | "cancel", typed?: string): Promise<void> {
  await waitDialog(page);
  answerDialog(page, result, typed);
}
export function need<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`mangler: ${what}`);
  return value;
}
export const clickRow = (page: PageHarness, actionId: string, rowId: string): void => need(rowButton(page, actionId, rowId), `radknapp ${actionId} / ${rowId}`).dispatch("click");
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Sidens kall til én sti, i rekkefølge. */
export const callsTo = (page: PageHarness, path: string): FetchCall[] => page.fetchCalls.filter((c) => c.path === path);
/** Rutene siden snakker med uten å være en forretningsrute: enhetsbevis, innrullering og innlogging. */
export const DEVICE_PATHS: readonly string[] = ["/devices/challenge", "/devices/register", "/session/authorize"];
export const businessCalls = (page: PageHarness): FetchCall[] => page.fetchCalls.filter((c) => !DEVICE_PATHS.includes(c.path));

/** En mutérbar kopi av den ekte katalogen (rene data), slik at en test kan bryte kontrakten på nøyaktig ett punkt. */
export interface MutAction { [key: string]: unknown; id: string; fields: Array<Record<string, unknown>> }
export interface MutCatalog {
  [key: string]: unknown;
  surfaces: Array<{ [key: string]: unknown; actions: MutAction[]; sections: Array<{ [key: string]: unknown; action_ids: string[]; auto_load: string[] }> }>;
  inactive: unknown[];
}
export function mutated(edit?: (catalog: MutCatalog) => void, feedback = true): OwnerUiCatalog {
  const copy = JSON.parse(JSON.stringify(realCatalog({}, feedback))) as MutCatalog;
  edit?.(copy);
  return copy as unknown as OwnerUiCatalog;
}
export function actionIn(catalog: MutCatalog, id: string): MutAction {
  return need(catalog.surfaces[0]?.actions.find((a) => a.id === id), `handling ${id}`);
}
