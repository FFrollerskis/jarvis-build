import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import { OWNER_UI_ENDPOINTS } from "../src/owner-ui/contract.ts";
import { renderStaticPage } from "../src/server.ts";
import { runPage, type PageHarness } from "./support/fake-dom.ts";
import { OTHER, OWNER, TENANT_A, TENANT_B, pageRoute, startOwnerUiWorld, type OwnerUiServer, type OwnerUiWorld, type PageRouteOptions } from "./support/owner-ui-harness.ts";
import { LIST_ID, OWNER_SOURCE, answerDialog, businessCalls, buttonsFor, callsTo, clickRow, dialogOpen, dialogState, domId, loaded, messageOf, need, rowButton, setField, sleep, submitForm, waitDialog } from "./support/owner-ui-page.ts";

/**
 * WP-UI1 (UI1a), FLYTTEST mot den EKTE serveren: den serverte siden `apps/web/owner.html` kjøres i fake-DOM, og alt unntatt enhetsbevis/innrullering/`/session/authorize` (som besvares av testen; den ekte innrulleringen mot `main.ts`
 * bevises i den ekte nettleserflyten UI-04 i SYS1a-harnessen) sendes som EKTE HTTP til den ekte `createApiServer` med ekte situasjonstjenester mot en ekte embedded Postgres (app-rolle, FORCE RLS). Flyten er den samme som i nettleseren:
 * innrullering -> katalog -> abonner -> listen viser raden -> slå av -> fjern med skrevet bekreftelse (feil id avvises) -> database- og revisjonsrader finnes. Denne filen kjører ALLTID (krever ingen nettleserbinær).
 */
let world: OwnerUiWorld;
let server: OwnerUiServer;

const ID = {
  list: LIST_ID, subscribe: "situations.subscriptions.subscribe", toggle: "situations.subscriptions.set_enabled", remove: "situations.subscriptions.remove", quiet: "situations.quiet_bypass",
  tuning: "situations.rule_tuning", feedback: "situations.feedback", reset: "situations.rule_tuning.reset", simulate: "situations.simulate"
} as const;
const P = (suffix: string): string => `/situations/signals/${suffix}`;
const FILTER = JSON.stringify({ entities: [{ entity_id: "binary_sensor.inngang", role: "door" }] });
const FIXED_PATHS = ["/owner/surfaces", "/devices/challenge", "/devices/register", "/session/authorize"];
const TICKET = "BILLETT-SYNTETISK-FLYT";

beforeAll(async () => {
  world = await startOwnerUiWorld("ui1aflow");
  server = await world.listen();
}, 240_000);
afterAll(async () => { await world?.stop(); }, 120_000);
beforeEach(async () => {
  await world.db.reset();
  await world.resetAuditBaseline();
  server.setKillSwitch("off");
});

interface Opened { page: PageHarness; issued: string[] }
interface OpenOptions extends PageRouteOptions { search?: string; trackLocation?: boolean; identity?: { tenant_id: string; person_id: string } }
/** Åpner den serverte siden (med eierens identitet i meta-taggen, som `GET /owner` gjør) mot en ekte tjener. */
function open(target: OwnerUiServer = server, options: OpenOptions = {}): Opened {
  const { search, trackLocation, identity, ...routeOptions } = options;
  const { route, issued } = pageRoute(world, target, routeOptions);
  const html = renderStaticPage(OWNER_SOURCE, "TESTNONCE", identity ?? { tenant_id: TENANT_A, person_id: OWNER });
  const page = runPage(html, route, { pathname: "/owner", hash: "#situations", ...(search !== undefined ? { search } : {}), ...(trackLocation === true ? { trackLocation } : {}) });
  return { page, issued };
}
const resultText = (page: PageHarness, actionId: string): string => page.byId(`res-${domId(actionId)}`).textContent;
/** Flatene er lastet og abonnementslisten har fått svar fra den ekte serveren. */
async function openReady(target: OwnerUiServer = server, options: OpenOptions = {}): Promise<Opened> {
  const opened = open(target, options);
  await loaded(opened.page);
  await opened.page.waitFor(() => { const t = resultText(opened.page, ID.list); return t !== "" && !t.includes("Laster"); }, "abonnementslisten har fått svar");
  return opened;
}
/** Venter (asynkront) til en betingelse i databasen/revisjonen er sann. */
async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}
interface SubscriptionRow { subscription_id: string; enabled: boolean; source: string; event_type: string; memory_space_id: string }
const subscriptionRows = async (): Promise<SubscriptionRow[]> => (await world.db.adminPool.query(`SELECT subscription_id, enabled, source, event_type, memory_space_id FROM situation_subscriptions WHERE tenant_id = $1 ORDER BY created_at`, [TENANT_A])).rows as SubscriptionRow[];
function fillSubscribe(page: PageHarness): void {
  setField(page, ID.subscribe, "source", "home_assistant");
  setField(page, ID.subscribe, "event_type", "door_open_too_long");
  setField(page, ID.subscribe, "filter", FILTER);
}
/** Alle forretningskall i siden (alt utenom enhetsbevis/innlogging/innrullering) står på den lukkede listen eller er katalogruten, og ingen kropp bærer identitet. */
function expectOnlyAllowlistedTraffic(page: PageHarness): void {
  const allowed = new Set<string>([...OWNER_UI_ENDPOINTS, ...FIXED_PATHS]);
  for (const call of page.fetchCalls) expect(allowed.has(call.path), call.path).toBe(true);
  for (const call of businessCalls(page)) {
    for (const key of Object.keys(call.body)) expect(FORBIDDEN_IDENTITY_BODY_KEYS.includes(key), `${call.path}: ${key}`).toBe(false);
    if (call.path !== "/owner/surfaces") expect(Object.keys(call.body).at(-1), call.path).toBe("grant_token");
  }
}

describe("FLYT: innrullering -> katalog -> abonner -> listen viser raden -> slå av -> fjern med skrevet bekreftelse -> rader og revisjon", () => {
  it("hele flyten mot den ekte serveren og databasen", async () => {
    // 1. Innrullering: billetten ligger i adressen, fjernes derfra FØR den sendes, panelhashen beholdes.
    const { page, issued } = open(server, { search: `?enroll=${TICKET}`, trackLocation: true });
    await loaded(page);
    expect(page.replacedUrls[0]).toBe("/owner#situations");
    expect(page.location.search).toBe("");
    expect(page.location.hash).toBe("#situations");
    const register = need(callsTo(page, "/devices/register")[0], "innrullering");
    expect(register.body["enrollment"]).toEqual({ kind: "enrollment_ticket", ticket: TICKET });
    // 2. Katalogen kommer fra den ekte serveren (eier-port, flagg PÅ), og flaten Situasjoner står i navigasjonen.
    expect(callsTo(page, "/owner/surfaces").length).toBeGreaterThanOrEqual(1); // lastes igjen når innrulleringen er ferdig
    expect(page.byId("surface-nav").textContent).toContain("Situasjoner");
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(true); // bremsen er av
    expect(issued.length).toBeGreaterThan(0);
    await page.waitFor(() => { const t = resultText(page, ID.list); return t !== "" && !t.includes("Laster"); }, "listen har fått svar");
    expect(resultText(page, ID.list)).toContain("Ingen abonnementer i dette rommet.");
    expect(await subscriptionRows()).toEqual([]);

    // 3. Abonner: skjema -> dialog (klasse C, kan angres, step-up) -> bekreft -> ekte rad i databasen og i listen.
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    const subscribeDialog = dialogState(page);
    expect(subscribeDialog.cls).toBe("klasse C");
    expect(subscribeDialog.step).toContain("krever signert enhetsøkt");
    expect(subscribeDialog.reversible).toBe("kan angres");
    expect(subscribeDialog.typedShown).toBe(false);
    answerDialog(page, "ok");
    const rows1 = await until(subscriptionRows, (r) => r.length === 1, "abonnementet er lagret");
    const sub = need(rows1[0], "abonnementet");
    expect(sub).toMatchObject({ enabled: true, source: "home_assistant", event_type: "door_open_too_long", memory_space_id: "home" });
    await page.waitFor(() => rowButton(page, ID.toggle, sub.subscription_id) !== undefined, "listen viser raden med radhandlinger");
    expect(resultText(page, ID.list)).toContain("door_open_too_long");
    await page.waitFor(() => messageOf(page, ID.subscribe).includes("Utført"), "meldingen «Utført»");

    // 4. Slå av (dialog; bryteren sender den motsatte verdien av radens).
    clickRow(page, ID.toggle, sub.subscription_id);
    await waitDialog(page);
    expect(dialogState(page).typedShown).toBe(false);
    answerDialog(page, "ok");
    await until(subscriptionRows, (r) => r[0]?.enabled === false, "abonnementet er slått av");
    await page.waitFor(() => !dialogOpen(page) && rowButton(page, ID.remove, sub.subscription_id) !== undefined, "siden er ledig med oppdatert liste");

    // 5. Fjern: skrevet bekreftelse. Feil id avvises (ingenting sendes, raden står), riktig id fjerner raden.
    clickRow(page, ID.remove, sub.subscription_id);
    await waitDialog(page);
    const removeDialog = dialogState(page);
    expect(removeDialog.typedShown).toBe(true);
    expect(removeDialog.typedLabel).toBe(`Skriv «${sub.subscription_id}» for å bekrefte`);
    expect(removeDialog.okDisabled).toBe(true);
    expect(removeDialog.reversible).toBe("kan angres"); // avledet fra verktøydefinisjonen (reversible: true); typet bekreftelse kommer av at handlingen er destruktiv, ikke av angrebarheten
    answerDialog(page, "ok", "sub-feil-id");
    await page.waitFor(() => !dialogOpen(page) && !page.byId(`btn-${domId(ID.subscribe)}`).disabled, "siden er ledig etter avvist bekreftelse");
    expect(callsTo(page, P("subscriptions/remove")).length).toBe(0);
    expect((await subscriptionRows()).length).toBe(1);
    clickRow(page, ID.remove, sub.subscription_id);
    await waitDialog(page);
    answerDialog(page, "ok", sub.subscription_id);
    await until(subscriptionRows, (r) => r.length === 0, "abonnementet er fjernet");
    const removeCalls = callsTo(page, P("subscriptions/remove"));
    expect(removeCalls.length).toBe(1);
    expect(need(removeCalls[0], "fjern").body).toMatchObject({ subscription_id: sub.subscription_id, confirm: true, confirm_subscription_id: sub.subscription_id });
    await page.waitFor(() => rowButton(page, ID.toggle, sub.subscription_id) === undefined && resultText(page, ID.list).includes("Ingen abonnementer i dette rommet."), "listen er tom igjen");

    // 6. Revisjonsrader: én per endring, av eieren, med økt-id fra siden (aldri uten revisjon, aldri en revisjon uten endring).
    const audit = await world.audit("situation.subscription_");
    expect(audit.map((r) => r.type)).toEqual(["situation.subscription_set", "situation.subscription_disabled", "situation.subscription_removed"]);
    for (const row of audit) {
      expect(row.person_id).toBe(OWNER);
      expect(row.decision).toBe("ALLOW");
      expect(row.session_id ?? "").toMatch(/^s-page-\d+$/);
      expect(row.payload["subscription_id"]).toBe(sub.subscription_id);
    }
    // 7. Ingen forespørsel utenfor den lukkede listen, ingen identitet i noen kropp, grantet sist.
    expectOnlyAllowlistedTraffic(page);
    expect(businessCalls(page).some((c) => c.path === P("subscriptions/subscribe"))).toBe(true);
  }, 60_000);

  it("serveren avviser en feil bekreftelses-id også uten siden (409 confirmation_required, raden står urørt)", async () => {
    world.grants.set("flow-owner", world.grant());
    const created = await world.call(server.base, P("subscriptions/subscribe"), "flow-owner", { source: "home_assistant", event_type: "door_open_too_long", filter: JSON.parse(FILTER) });
    expect(created.status).toBe(200);
    const id = need((await subscriptionRows())[0], "raden").subscription_id;
    const wrong = await world.call(server.base, P("subscriptions/remove"), "flow-owner", { subscription_id: id, confirm: true, confirm_subscription_id: "sub-feil-id" });
    expect(wrong.status).toBe(409);
    expect(wrong.body["error"]).toBe("confirmation_required");
    expect(wrong.body["confirm_subscription_id_required"]).toBe(id);
    expect((await subscriptionRows()).length).toBe(1);
  });
});

describe("FLYT: feil identitet, svak økt og feil kanal avvises av serveren og vises i siden", () => {
  it.each([
    ["en annen person", { person_id: OTHER }, true],
    ["en annen tenant", { tenant_id: TENANT_B }, false] // avslaget revideres i den andre tenantens egen revisjon (ikke synlig for eierens tenant)
  ] as Array<[string, Record<string, string>, boolean]>)("%s: katalogen avvises (403 owner_required), siden viser avslaget og ingen flate, og ingenting leses eller endres", async (_name, over, audited) => {
    const { page } = open(server, { grantOver: () => over });
    await page.waitFor(() => page.byId("notices").textContent.includes("Bare eieren har tilgang til dette."), "avslaget vises");
    expect(page.byId("notices").textContent).toContain("Enheten er ikke eierens.");
    expect(page.byId("surface-nav").textContent).toBe("");
    expect(page.byId("surface-panel").textContent).toBe("");
    expect(businessCalls(page).map((c) => c.path)).toEqual(["/owner/surfaces"]);
    if (audited) {
      const denied = await world.audit("tool.denied");
      expect(denied.length).toBe(1);
      expect(need(denied[0], "avslagsraden")).toMatchObject({ decision: "DENY", person_id: OTHER });
    }
    expect((await subscriptionRows()).length).toBe(0);
    expectOnlyAllowlistedTraffic(page);
  });

  it("en økt som ikke er enhetssignert: lesingen virker, endringen avvises med step_up_required og et tydelig innrulleringshint; ingenting er endret", async () => {
    const { page } = await openReady(server, { grantOver: () => ({ auth_strength: "passive" }) });
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, ID.subscribe).includes("Krever step-up"), "step-up-meldingen vises");
    const message = messageOf(page, ID.subscribe);
    expect(message).toContain("handlingen krever en signert enhetsøkt");
    expect(message).toContain("enroll-ticket --kind web_browser");
    expect(message).not.toContain("Utført");
    expect(await subscriptionRows()).toEqual([]);
    expect((await world.audit("situation.subscription_")).length).toBe(0);
  });

  it("feil kanal (tale): endringen avvises og siden sier at kanalen ikke er tillatt", async () => {
    const { page } = await openReady(server, { grantOver: () => ({ channel: "voice" }) });
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, ID.subscribe).includes("Krever step-up"), "step-up-meldingen vises");
    expect(messageOf(page, ID.subscribe)).toContain("kanalen «voice»");
    expect(await subscriptionRows()).toEqual([]);
  });

  it("et grant serveren ikke kjenner (utløpt/trukket): endringen avvises uten at noe er utført, og neste handling henter et nytt grant og lykkes", async () => {
    const { page, issued } = await openReady();
    const homeToken = need(issued.find((t) => t.endsWith("-home")), "grantet for rommet «home» (listen ble lastet med det)");
    world.grants.delete(homeToken); // grantet er borte hos serveren, men siden tror det er gyldig
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, ID.subscribe).includes("Avvist: enheten eller grantet er ikke gyldig"), "avslaget vises");
    expect(messageOf(page, ID.subscribe)).not.toContain("Utført:");
    expect(await subscriptionRows()).toEqual([]);
    // Ny handling: siden har glemt grantet, henter et nytt (ny `/session/authorize`) og endringen går gjennom.
    await page.waitFor(() => !dialogOpen(page) && !page.byId(`btn-${domId(ID.subscribe)}`).disabled, "siden er ledig");
    const before = issued.length;
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    answerDialog(page, "ok");
    await until(subscriptionRows, (r) => r.length === 1, "abonnementet er lagret med det nye grantet");
    expect(issued.length).toBeGreaterThan(before);
  });
});

describe("RUNBOOKEN (§4 trinn 5): setningen som oppretter et rom virker mot det ekte skjemaet", () => {
  it("kjøres ordrett for to tenanter, to ganger: begge får rommet `home`, ingen feil og ingen duplikater", async () => {
    const statement = /INSERT INTO memory_spaces [^;`]*;/.exec(readFileSync(new URL("../../../docs/runbooks/WPUI1_OWNER_UI.md", import.meta.url), "utf8"))?.[0];
    const forTenant = (tenant: string): string => need(statement, "INSERT-en i runbooken").replaceAll("<eierens tenant_id>", tenant);
    try {
      for (const tenant of [TENANT_A, TENANT_B, TENANT_A, TENANT_B]) await world.db.adminPool.query(forTenant(tenant));
      const rows = await world.db.adminPool.query(`SELECT tenant_id, space, memory_space_id FROM memory_spaces WHERE tenant_id IN ($1, $2) ORDER BY tenant_id`, [TENANT_A, TENANT_B]);
      expect(rows.rows.map((r) => [r.tenant_id, r.space])).toEqual([[TENANT_A, "home"], [TENANT_B, "home"]]);
      expect(new Set(rows.rows.map((r) => r.memory_space_id)).size).toBe(2);
    } finally {
      await world.db.adminPool.query(`DELETE FROM memory_spaces WHERE tenant_id IN ($1, $2)`, [TENANT_A, TENANT_B]);
    }
  });
});

describe("FLYT: kill switch og flagg mot den ekte serveren", () => {
  it("kill switch PÅ: banneret kommer fra den ekte katalogen, HVER endring krever skrevet bekreftelse, og endringen går likevel gjennom (databasen-kun, ikke stoppet) med markøren i svaret", async () => {
    server.setKillSwitch("active");
    const { page } = await openReady();
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(false);
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    const d = dialogState(page);
    expect(d.typedShown).toBe(true);
    expect(d.lockdownShown).toBe(true);
    expect(d.okDisabled).toBe(true);
    answerDialog(page, "ok", ID.subscribe);
    await until(subscriptionRows, (r) => r.length === 1, "abonnementet er lagret under kill switch");
    await page.waitFor(() => messageOf(page, ID.subscribe).includes("Utført"), "meldingen «Utført»");
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(false); // et svar uten markør slår aldri banneret av
  });

  it("kill switch kan ikke leses: samme (fail closed)", async () => {
    server.setKillSwitch("unreadable");
    const { page } = await openReady();
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(false);
  });

  it.each(["active", "unreadable"] as const)("kill switch «%s» slås på ETTER at siden er lastet: neste skriving leser bremsen på nytt og krever skrevet tekst med advarsel", async (mode) => {
    const { page } = await openReady();
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(true);
    server.setKillSwitch(mode);
    fillSubscribe(page);
    submitForm(page, ID.subscribe);
    await waitDialog(page);
    expect(dialogState(page).typedShown).toBe(true);
    expect(dialogState(page).lockdownShown).toBe(true);
    expect(page.byId("lockdown").classList.contains("hidden")).toBe(false);
    answerDialog(page, "cancel");
    await page.waitFor(() => !dialogOpen(page) && !page.byId(`btn-${domId(ID.subscribe)}`).disabled, "siden er ledig");
    expect(await subscriptionRows()).toEqual([]);
  });

  it("serverens egne domenekoder ved 404 vises med eierens tekst: et abonnement fjernet et annet sted og en ukjent situasjon, aldri «ruten finnes ikke»", async () => {
    world.grants.set("flow-owner", world.grant());
    expect((await world.call(server.base, P("subscriptions/subscribe"), "flow-owner", { source: "home_assistant", event_type: "door_open_too_long", filter: JSON.parse(FILTER) })).status).toBe(200);
    const id = need((await subscriptionRows())[0], "raden").subscription_id;
    const { page } = await openReady();
    await page.waitFor(() => rowButton(page, ID.toggle, id) !== undefined, "raden vises");
    expect((await world.call(server.base, P("subscriptions/remove"), "flow-owner", { subscription_id: id, confirm: true, confirm_subscription_id: id })).status).toBe(200);
    clickRow(page, ID.toggle, id);
    await waitDialog(page);
    answerDialog(page, "ok");
    await page.waitFor(() => messageOf(page, ID.toggle).startsWith("Ikke utført"), "avslått");
    expect(messageOf(page, ID.toggle)).toContain("Abonnementet finnes ikke");
    expect(messageOf(page, ID.toggle)).not.toContain("Ruten finnes ikke");
    await page.waitFor(() => !dialogOpen(page) && !page.byId(`btn-${domId(ID.subscribe)}`).disabled, "siden er ledig");
    setField(page, ID.simulate, "situation_id", "sit-finnes-ikke");
    submitForm(page, ID.simulate);
    await page.waitFor(() => resultText(page, ID.simulate).includes("Situasjonen finnes ikke"), "ukjent situasjon");
    expect(resultText(page, ID.simulate)).not.toContain("Ruten finnes ikke");
  });

  it("flagg AV: katalogen gir 404 (siden sier «ikke aktivert»), ingen flate vises, og de eksisterende situasjonsrutene svarer identisk med og uten eierflaten", async () => {
    const off = await world.listen({ env: {} });
    const { page } = open(off);
    await page.waitFor(() => page.byId("notices").textContent.includes("Eierflaten er ikke aktivert på serveren (JARVIS_OWNER_UI)."), "«ikke aktivert»");
    expect(page.byId("surface-nav").textContent).toBe("");
    expect(businessCalls(page).map((c) => c.path)).toEqual(["/owner/surfaces"]);
    // `GET /owner` og katalogen er uten spor når flagget er av (404 som for en ukjent sti).
    const ownerPage = await fetch(`${off.base}/owner`);
    const unknown = await fetch(`${off.base}/owner-finnes-ikke`);
    expect(ownerPage.status).toBe(404);
    expect(unknown.status).toBe(404);
    const withoutRequestId = (text: string): Record<string, unknown> => { const copy = { ...(JSON.parse(text) as Record<string, unknown>) }; delete copy["request_id"]; return copy; };
    expect(withoutRequestId(await ownerPage.text())).toEqual(withoutRequestId(await unknown.text()));
    // Situasjonsrutene selv er uforandret av flagget: samme svar med og uten eierflaten.
    world.grants.set("flow-owner", world.grant());
    const withUi = await world.call(server.base, P("subscriptions/list"), "flow-owner");
    const withoutUi = await world.call(off.base, P("subscriptions/list"), "flow-owner");
    expect(withoutUi.status).toBe(withUi.status);
    expect(withoutUi.body).toEqual(withUi.body);
  });

  it("flaten er slått av mens siden er åpen (404 fra den ekte serveren på en senere oppdatering): siden går til «ikke aktivert» og beholder ingen gamle handlinger", async () => {
    const off = await world.listen({ env: {} });
    let switchedOff = false;
    // Katalogforespørselen rammer en tjener der flagget er av (samme side, samme grant) når `switchedOff` er satt.
    const { page } = await openReady(server, {
      intercept: async (call) => {
        if (!switchedOff || call.path !== "/owner/surfaces") return undefined;
        const reply = await world.post(off.base, call.path, call.body);
        return { status: reply.status, body: reply.body };
      }
    });
    expect(buttonsFor(page, ID.subscribe).length).toBeGreaterThan(0);
    switchedOff = true;
    page.byId("refresh").dispatch("click");
    await page.waitFor(() => page.byId("notices").textContent.includes("Eierflaten er ikke aktivert på serveren (JARVIS_OWNER_UI)."), "«ikke aktivert»");
    expect(buttonsFor(page, ID.subscribe).length).toBe(0);
    expect(page.byId("surface-nav").textContent).toBe("");
    expect(page.byId("surface-panel").textContent).toBe("");
  });
});
