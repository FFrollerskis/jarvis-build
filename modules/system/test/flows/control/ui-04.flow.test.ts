import { afterAll, beforeAll, expect } from "vitest";
import { OwnerDevice, System, defineFlow, until, type ApiHandle, type Row, type TenantSeed } from "../../../src/index.ts";
import { describe, launchChromium, waitUntilTrue, type ChromiumHandle, type PageLike, type PageWatch } from "../../support/browser.ts";

/**
 * UI-04: eier-flaten `/owner#situations` i EKTE Chromium mot den EKTE `main.ts` (baseline + eierflaten PÅ) og embedded Postgres. Flyten er den eieren gjør:
 * åpner siden med engangsbilletten i adressen (`?enroll=`), billetten fjernes fra adressen før den sendes og enheten innrulleres via den ekte billett-CLI-en og `/devices/register`,
 * katalogen lastes (eier-port, `no-store`), abonner (bekreftelsesdialog) -> listen viser raden -> slå av -> fjern med SKREVET bekreftelse (feil id avvises) -> database- og revisjonsrader.
 * Det en ekte nettleser alene kan bevise: WebCrypto Ed25519 med ikke-eksporterbar nøkkel i IndexedDB, CSP med nonce (ingen konsollfeil), `<dialog>`, `history.replaceState`.
 * Negative: feil id i den skrevne bekreftelsen, en enhet uten innrullering, flagg AV uten spor. Kryss-tenant: en annen tenants enhet får 403 og ser aldri eierens rader.
 * Hele filen hoppes over (feiler ikke) når nettleserbinæren mangler (`describe` kommer fra `test/support/browser.ts`).
 */
const flow = defineFlow("UI-04");

const DEVICE_ID = "web-ui04-browser-1";
const SURFACE = "situations";
const FILTER = JSON.stringify({ entities: [{ entity_id: "binary_sensor.inngang", role: "door" }] });
const FLAGS = {
  JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
  JARVIS_OWNER_UI: "on",
  JARVIS_OWNER_UI_SURFACES: SURFACE,
  JARVIS_SITUATION_SIGNALS: "on",
  JARVIS_SITUATION_FEEDBACK: "on",
  JARVIS_SITUATION_BUS_INTERVAL_SECONDS: "3600"
};
const A = {
  list: "situations.subscriptions.list", subscribe: "situations.subscriptions.subscribe", toggle: "situations.subscriptions.set_enabled", remove: "situations.subscriptions.remove",
  status: "situations.status"
} as const;
/** Samme regel som sidens `domId`: alt som ikke er bokstav/tall/_/- blir `-`. */
const dom = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, "-");
const field = (action: string, name: string): string => `#f-${dom(action)}-${dom(name)}`;
const button = (action: string): string => `#btn-${dom(action)}`;
const message = (action: string): string => `#msg-${dom(action)}`;
const result = (action: string): string => `#res-${dom(action)}`;
const rowButton = (action: string, rowId: string): string => `button[data-action-id="${action}"][data-row-id="${rowId}"]`;
/** Uttrykk som kjøres i siden (kun lesing): elementet (`#id`) finnes og teksten inneholder `needle`. */
const textHas = (selector: string, needle: string): string =>
  `(function () { var el = document.getElementById(${JSON.stringify(selector.slice(1))}); return el !== null && el.textContent.indexOf(${JSON.stringify(needle)}) !== -1; })()`;
/** Elementet finnes, har fått innhold og viser ikke lenger «Laster». */
const textLoaded = (selector: string): string =>
  `(function () { var el = document.getElementById(${JSON.stringify(selector.slice(1))}); return el !== null && el.textContent !== "" && el.textContent.indexOf("Laster") === -1; })()`;
const dialogIs = (open: boolean): string => `document.getElementById("confirm-dialog").open === ${open ? "true" : "false"}`;
const POLL = { timeout: 60_000 };
const WRITE_PATH = /\/situations\/signals\/(subscriptions\/(subscribe|set-enabled|remove)|quiet-bypass|feedback|rule-tuning\/reset)$/;
const IDENTITY_KEYS = ["tenant_id", "person_id", "device_id", "memory_space", "memory_space_id", "session_id", "identity", "channel", "auth_strength", "delegation_id", "owner_person_id", "actor_person_id"];
/** Rommene begge tenantene leser i under RLS-probene (samme kontekst serveren setter: tenant OG rom). */
const PROBE_SPACES = "personal,home";
const DIGEST_B = "b".repeat(64);

const typesOf = (rows: readonly Row[]): string[] => rows.map((r) => String(r["type"]));
const withoutRequestId = (text: string): Record<string, unknown> => {
  const copy = { ...(JSON.parse(text) as Record<string, unknown>) };
  delete copy["request_id"];
  return copy;
};

describe(`${flow.id} eier-flaten /owner#situations i ekte Chromium (innrullering, katalog, abonner, slå av, fjern med skrevet bekreftelse)`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let chromium: ChromiumHandle;
  let page: PageLike;
  let watch: PageWatch;
  let ticket = "";
  let subscriptionId = "";
  let earlyProblems: string[] = [];

  const subscriptions = async (): Promise<Row[]> => system.rows.of("situation_subscriptions", owner.tenantId);
  const waitFor = (label: string, expression: string): Promise<void> => waitUntilTrue(page, label, expression);
  const requestsTo = (suffix: string): Array<{ method: string; url: string; body: string | null }> => watch.requests.filter((r) => new URL(r.url).pathname.endsWith(suffix));
  /** Rader runtime-rollen ser i tabellen med RLS-konteksten serveren setter (`jarvis.tenant_id` og `jarvis.memory_spaces`). */
  const seenAs = (tenantId: string, spaces: string): Promise<string[]> =>
    system.db.asTenant(tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
      return ((await client.query("SELECT subscription_id FROM situation_subscriptions ORDER BY subscription_id")).rows as Array<{ subscription_id: string }>).map((r) => r.subscription_id);
    });

  beforeAll(async () => {
    system = await System.create({ label: "ui04" });
    owner = system.db.owner;
    // Rommet «home» finnes ikke fra seed (kun `personal`): uten raden avviser `/session/authorize` rommet. Siden velger «home» som standard for situasjoner.
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'home') ON CONFLICT DO NOTHING", ["home-sys-ui04", owner.tenantId]);
    api = await system.startApi({ flags: FLAGS });
    tenantB = await system.db.addTenant("b");
    ticket = await system.db.issueEnrollmentTicket({ tenantId: owner.tenantId, personId: owner.personId, deviceId: DEVICE_ID, kind: "web_browser" });
    chromium = await launchChromium();
    const opened = await chromium.newPage({ deviceId: DEVICE_ID });
    page = opened.page;
    watch = opened.watch;
  });

  afterAll(async () => {
    try {
      // Nettleseren lukkes FØR systemet stoppes: ingen Chromium-prosess skal stå igjen mot en api-prosess som er borte.
      await chromium?.close();
    } finally {
      try {
        await system?.stop();
      } finally {
        flow.assertObligations();
      }
    }
  });

  flow.step("innrullering: ?enroll=billett fjernes fra adressen FØR den sendes (hashen beholdes), enheten registreres via den ekte billett-CLI-en, og siden laster flatene uten manuelle steg", async () => {
    const response = await page.goto(`${api.baseUrl}/owner?enroll=${ticket}#${SURFACE}`, { waitUntil: "load" });
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-security-policy"] ?? "").toContain("default-src 'none'");
    expect(response?.headers()["content-security-policy"] ?? "").toMatch(/script-src 'nonce-/);
    await waitFor("oppdatert", `document.getElementById("updated").textContent.indexOf("Oppdatert") === 0`);
    const url = new URL(page.url());
    expect(url.search, "billetten skal ikke stå igjen i adressen").toBe("");
    expect(url.hash).toBe(`#${SURFACE}`);
    expect(page.url()).not.toContain(ticket);
    const registered = await until("device_registered", async () => (await system.rows.audit(owner.tenantId)).find((r) => r["type"] === "device.registered"), 30_000, 250);
    expect(registered).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, device_id: DEVICE_ID });
    // Det ENESTE nettleseren får melde: avslaget på sidens første innloggingsforsøk, som går samtidig med innrulleringen (enheten er ikke registrert ennå). Siden håndterer det (ingenting utføres, og
    // innrulleringen venter det ut: egen test i fake-DOM-suiten), men Chromium logger en avvist ressurs. Alt annet, og alt senere, er en feil.
    earlyProblems = [...watch.problems];
    expect(earlyProblems.length, earlyProblems.join(" | ")).toBeLessThanOrEqual(1);
    for (const problem of earlyProblems) expect(problem).toMatch(/^console\.error@\/(session\/authorize|devices\/challenge): Failed to load resource: the server responded with a status of 403 \(Forbidden\)$/);
    // Enheten holder kun sin id i nettleseren; nøkkelen er ikke-eksporterbar og ligger i IndexedDB; ingen informasjonskapsler, ingen sesjonslagring, ingen billett eller nøkkelmateriale i siden.
    expect(await page.evaluate(`JSON.stringify(Object.keys(localStorage))`)).toBe(JSON.stringify(["jarvis.deviceid"]));
    expect(await page.evaluate(`localStorage.getItem("jarvis.deviceid")`)).toBe(DEVICE_ID);
    expect(await page.evaluate(`sessionStorage.length`)).toBe(0);
    expect(await page.evaluate(`document.cookie`)).toBe("");
    expect(await page.evaluate(`indexedDB.databases().then(function (list) { return list.length; })`)).toBeGreaterThanOrEqual(1);
    // (Sidens eget skript nevner «PRIVATE KEY» i sin hemmelighetsvask, så nøkkelmateriale sjekkes mot den VISTE teksten, ikke mot kildekoden.)
    expect(String(await page.evaluate(`document.documentElement.outerHTML`))).not.toContain(ticket);
    expect(String(await page.evaluate(`document.body.innerText`))).not.toMatch(/PRIVATE KEY/);
    // Billetten står i adressen KUN i selve åpningen av lenken (`GET /owner?enroll=...`); etterpå går den kun i kroppen til `/devices/register` (én gang), aldri i en annen adresse eller kropp.
    for (const request of watch.requests) expect(request.url.startsWith(api.baseUrl), request.url).toBe(true);
    expect(watch.requests.filter((r) => r.url.includes(ticket)).map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["GET /owner"]);
    expect(watch.requests.filter((r) => (r.body ?? "").includes(ticket)).map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(["POST /devices/register"]);
  });

  flow.step("katalogen kommer fra den ekte serveren: flaten Situasjoner står i navigasjonen, lockdown-banneret er av, lesingene er lastet og abonnementslisten er tom", async () => {
    expect(await page.textContent("#surface-nav")).toContain("Situasjoner");
    expect(await page.isVisible("#lockdown")).toBe(false);
    await waitFor("liste", textLoaded(result(A.list)));
    expect(await page.textContent(result(A.list))).toContain("Ingen abonnementer i dette rommet.");
    await waitFor("status", textLoaded(result(A.status)));
    expect((await page.textContent("#notices")) ?? "").toBe("");
    expect(await subscriptions()).toEqual([]);
    // Katalogen er hentet med et grant og aldri med identitet i kroppen.
    const catalogCalls = requestsTo("/owner/surfaces");
    expect(catalogCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of catalogCalls) expect(Object.keys(JSON.parse(call.body ?? "{}") as Record<string, unknown>)).toEqual(["grant_token"]);
  });

  flow.step("abonner: skjema -> bekreftelsesdialog (klasse C, kan angres, krever signert enhet) -> bekreft -> ekte rad i databasen, revisjonsrad, og listen viser raden", async () => {
    await page.selectOption(field(A.subscribe, "source"), "home_assistant", POLL);
    await page.selectOption(field(A.subscribe, "event_type"), "door_open_too_long", POLL);
    await page.fill(field(A.subscribe, "filter"), FILTER);
    await page.click(button(A.subscribe));
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-class")).toBe("klasse C");
    expect(await page.textContent("#confirm-stepup")).toContain("krever signert enhetsøkt");
    expect(await page.textContent("#confirm-reversible")).toBe("kan angres");
    expect(await page.isVisible("#confirm-typed-wrap")).toBe(false);
    expect(await page.isDisabled("#confirm-ok")).toBe(false);
    expect(await page.textContent("#confirm-summary")).toContain("home_assistant");
    await page.click("#confirm-ok");
    const rows = await until("subscription_row", async () => {
      const found = await subscriptions();
      return found.length === 1 ? found : undefined;
    }, 30_000, 250);
    const row = rows[0] as Row;
    expect(row).toMatchObject({ source: "home_assistant", event_type: "door_open_too_long", memory_space_id: "home", enabled: true, tenant_id: owner.tenantId, created_by_person_id: owner.personId });
    subscriptionId = String(row["subscription_id"]);
    await waitFor("liste viser raden", textHas(result(A.list), "door_open_too_long"));
    await waitFor("abonner utført", textHas(message(A.subscribe), "Utført"));
    const audit = (await system.rows.audit(owner.tenantId)).find((r) => r["type"] === "situation.subscription_set");
    expect(audit).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, decision: "ALLOW" });
    expect(String(audit?.["session_id"])).toMatch(/^sess-/);
    // Selve endringen gikk som ETT kall med kun de erklærte feltene og grantet sist (ingen identitet i kroppen).
    const post = requestsTo("/situations/signals/subscriptions/subscribe").filter((r) => r.method === "POST");
    expect(post).toHaveLength(1);
    expect(Object.keys(JSON.parse(post[0]?.body ?? "{}") as Record<string, unknown>)).toEqual(["source", "event_type", "filter", "enabled", "grant_token"]);
  });

  flow.step("slå av: radknappen åpner dialogen, bekreft gir enabled=false i databasen og en revisjonsrad (situation.subscription_disabled)", async () => {
    await page.click(rowButton(A.toggle, subscriptionId), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.isVisible("#confirm-typed-wrap")).toBe(false);
    await page.click("#confirm-ok");
    await until("subscription_disabled", async () => ((await subscriptions())[0]?.["enabled"] === false ? true : undefined), 30_000, 250);
    await waitFor("slå av utført", textHas(message(A.toggle), "Utført"));
    expect(typesOf(await system.rows.audit(owner.tenantId))).toContain("situation.subscription_disabled");
  });

  flow.tenantProbe("kryss-tenant: en annen tenants enhet (ekte billett og registrering) får 403 owner_required uten flateinformasjon, og under RLS (tenant og rom, som serveren) ser hver tenant kun sin egen rad", async () => {
    const deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-ui04-b" });
    const grant = await deviceB.authorize();
    const catalog = await deviceB.post("/owner/surfaces", { grant_token: grant });
    expect(catalog.status).toBe(403);
    expect(catalog.body).toMatchObject({ error: "owner_required" });
    expect(Object.keys(catalog.body as Record<string, unknown>).sort()).toEqual(["error", "reason", "request_id"]);
    expect(catalog.text).not.toMatch(/situations|surfaces|contract_version|lockdown/);
    const list = await deviceB.post("/situations/signals/subscriptions/list", { grant_token: grant });
    expect(list.status).toBe(403);
    // Avslaget revideres i B sin egen revisjon; eierens revisjon har kun eierens handlinger.
    expect((await system.rows.audit(tenantB.tenantId)).filter((r) => r["type"] === "tool.denied").length).toBeGreaterThanOrEqual(1);
    for (const row of await system.rows.audit(owner.tenantId)) expect(row["person_id"]).toBe(owner.personId);
    // B kan ikke skrive via api-et (kun eieren kan), så B sin rad legges inn som admin: da er proben tosidig (begge ser sin egen, aldri den andres). `visibleTo` setter kun tenant-konteksten, og
    // tabellen har i tillegg en RESTRICTIVE rompolicy (`jarvis.memory_spaces`), så den ville vist tomt for ALLE: proben under setter begge, som serveren.
    await system.db.adminPool.query(
      "INSERT INTO situation_subscriptions (subscription_id, tenant_id, memory_space_id, source, event_type, domain, filter, filter_digest, created_by_person_id) VALUES ($1, $2, 'home', 'home_assistant', 'door_open_too_long', 'home', '{}'::jsonb, $3, $4)",
      ["sub-ui04-b", tenantB.tenantId, DIGEST_B, tenantB.personId]
    );
    expect(await seenAs(owner.tenantId, PROBE_SPACES)).toEqual([subscriptionId]);
    expect(await seenAs(tenantB.tenantId, PROBE_SPACES)).toEqual(["sub-ui04-b"]);
    expect(await seenAs(owner.tenantId, "personal"), "uten rommet «home» i konteksten er raden usynlig også for eieren (RESTRICTIVE rompolicy)").toEqual([]);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);
  });

  flow.negative("fjern med FEIL id i den skrevne bekreftelsen: OK er avslått (også ved feil store/små bokstaver), Escape sender ingenting, og raden står", async () => {
    const before = requestsTo("/situations/signals/subscriptions/remove").length;
    await page.click(rowButton(A.remove, subscriptionId), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.isVisible("#confirm-typed-wrap")).toBe(true);
    expect(await page.textContent("#confirm-typed-label")).toBe(`Skriv «${subscriptionId}» for å bekrefte`);
    expect(await page.isDisabled("#confirm-ok")).toBe(true);
    await page.fill("#confirm-typed", "sub-feil-id");
    expect(await page.isDisabled("#confirm-ok")).toBe(true);
    await page.fill("#confirm-typed", subscriptionId.toUpperCase());
    expect(await page.isDisabled("#confirm-ok"), "samme id med feil store/små bokstaver er feil").toBe(true);
    await page.keyboard.press("Escape");
    await waitFor("dialog lukket", dialogIs(false));
    await waitFor("avbrutt", textHas(message(A.remove), "Avbrutt: ingenting er sendt."));
    expect(requestsTo("/situations/signals/subscriptions/remove").length).toBe(before);
    expect((await subscriptions()).map((r) => r["subscription_id"])).toEqual([subscriptionId]);
    expect(typesOf(await system.rows.audit(owner.tenantId))).not.toContain("situation.subscription_removed");
  });

  flow.step("fjern med riktig id: skrevet bekreftelse, raden er borte fra databasen og listen, og revisjonen har situation.subscription_removed", async () => {
    await page.click(rowButton(A.remove, subscriptionId), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    await page.fill("#confirm-typed", subscriptionId);
    expect(await page.isDisabled("#confirm-ok")).toBe(false);
    await page.click("#confirm-ok");
    await until("subscription_removed", async () => ((await subscriptions()).length === 0 ? true : undefined), 30_000, 250);
    await waitFor("tom liste", textHas(result(A.list), "Ingen abonnementer i dette rommet."));
    const removeCalls = requestsTo("/situations/signals/subscriptions/remove");
    expect(removeCalls).toHaveLength(1);
    expect(JSON.parse(removeCalls[0]?.body ?? "{}")).toMatchObject({ subscription_id: subscriptionId, confirm: true, confirm_subscription_id: subscriptionId });
    const audit = (await system.rows.audit(owner.tenantId)).filter((r) => String(r["type"]).startsWith("situation.subscription_"));
    expect(typesOf(audit)).toEqual(["situation.subscription_set", "situation.subscription_disabled", "situation.subscription_removed"]);
    for (const row of audit) expect(row).toMatchObject({ tenant_id: owner.tenantId, person_id: owner.personId, decision: "ALLOW" });
    // B sin rad står uberørt (eierens fjerning treffer kun eierens tenant).
    expect(await seenAs(tenantB.tenantId, PROBE_SPACES)).toEqual(["sub-ui04-b"]);
  });

  flow.negative("en enhet uten innrullering (ingen billett): siden ber om innrullering, viser ingen flate, og leser eller endrer ingenting", async () => {
    const stranger = await chromium.newPage({ deviceId: "web-ui04-stranger" });
    try {
      await stranger.page.goto(`${api.baseUrl}/owner#${SURFACE}`, { waitUntil: "load" });
      await waitUntilTrue(stranger.page, "ikke innrullert", textHas("#notices", "ikke innrullert"));
      expect(await stranger.page.isVisible("#enroll")).toBe(true);
      expect(((await stranger.page.textContent("#surface-nav")) ?? "").trim()).toBe("");
      expect(((await stranger.page.textContent("#surface-panel")) ?? "").trim()).toBe("");
      expect(stranger.watch.requests.filter((r) => r.url.includes("/situations/") || r.url.endsWith("/owner/surfaces"))).toEqual([]);
      const registered = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "device.registered");
      expect(registered.map((r) => r["device_id"])).toEqual([DEVICE_ID]);
      expect(await subscriptions()).toEqual([]);
    } finally {
      await stranger.close();
    }
  });

  flow.negative("flagg AV: en api uten eierflaten svarer 404 på siden og katalogen, identisk med en ukjent rute, og oppstartsloggen har ingen spor; med flagget PÅ melder loggen flaten", async () => {
    const off = await system.startApi({ name: "api-off" });
    const ownerPage = await fetch(`${off.baseUrl}/owner`);
    const unknownPage = await fetch(`${off.baseUrl}/owner-finnes-ikke`);
    expect(ownerPage.status).toBe(404);
    expect(unknownPage.status).toBe(404);
    expect(withoutRequestId(await ownerPage.text())).toEqual(withoutRequestId(await unknownPage.text()));
    const post = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) };
    const catalogOff = await fetch(`${off.baseUrl}/owner/surfaces`, post);
    const unknownPost = await fetch(`${off.baseUrl}/owner-finnes-ikke`, post);
    expect(catalogOff.status).toBe(404);
    expect(unknownPost.status).toBe(404);
    expect(withoutRequestId(await catalogOff.text())).toEqual(withoutRequestId(await unknownPost.text()));
    expect(off.proc.output()).not.toContain(`"msg":"owner_ui"`);
    expect(api.proc.output()).toContain(`"msg":"owner_ui"`);
    expect(api.proc.output()).toContain(`"surfaces":["${SURFACE}"]`);
  });

  flow.step("sluttkontroll: aldri en konsollfeil, CSP-brudd eller ufanget feil i siden, kun same-origin og lukkede baner (ingen identitet i noen kropp), ingen oppstartsfeil, ingen utgående trafikk og ingen hemmeligheter i loggene", async () => {
    expect(watch.problems.slice(earlyProblems.length), "nye konsollfeil, CSP-brudd eller ufangede feil etter innrulleringen").toEqual([]);
    expect(watch.problems.slice(0, earlyProblems.length)).toEqual(earlyProblems);
    const fixed = new Set(["/owner", "/owner/surfaces", "/devices/challenge", "/devices/register", "/session/authorize"]);
    for (const request of watch.requests) {
      const url = new URL(request.url);
      expect(url.origin, request.url).toBe(api.baseUrl);
      expect(fixed.has(url.pathname) || url.pathname.startsWith("/situations/signals/"), `${request.method} ${url.pathname}`).toBe(true);
      if (request.method === "POST" && (url.pathname.startsWith("/situations/signals/") || url.pathname === "/owner/surfaces")) {
        const keys = Object.keys(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        for (const forbidden of IDENTITY_KEYS) expect(keys, `${url.pathname}: ${forbidden}`).not.toContain(forbidden);
        expect(keys.at(-1), url.pathname).toBe("grant_token");
      }
    }
    // Hver skriving gikk ÉN gang (aldri et automatisk nytt forsøk): abonner, slå av, fjern.
    expect(watch.requests.filter((r) => r.method === "POST" && WRITE_PATH.test(new URL(r.url).pathname))).toHaveLength(3);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
