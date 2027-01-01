import { afterAll, beforeAll, expect } from "vitest";
import { OwnerDevice, System, defineFlow, until, type ApiHandle, type Row, type TenantSeed } from "../../../src/index.ts";
import { describe, launchChromium, waitUntilTrue, type ChromiumHandle, type PageLike, type PageWatch } from "../../support/browser.ts";

/**
 * UI-05: eier-flatene «Syn» (`/owner#vision`) og «Uavklarte utførelser» (`/owner#ledger`) i EKTE Chromium mot den EKTE `main.ts` (baseline + eierflaten og syn PÅ) og embedded Postgres. Flyten er den eieren gjør:
 * innrullering via `?enroll=`, registrer et iPhone-kamera, endre det, be om et bilde (ventende rad), kort ned oppbevaringen (skrevet rom), fjern kameraet med skrevet id (feil id avvises), avgjør en uavklart rad i ledgeren (avkrysning og
 * skrevet «verktøy.handling.nøkkelslutt»), og så nødbremsen PÅ: banner, opptaksforespørselen avvist uten rad, fjerning krever skrevet bekreftelse med nødbrems-tekst og virker. Negative: feil id, avkrysning ikke satt, flagg AV uten spor.
 * Kryss-tenant: en annen tenants enhet får 403 og RLS skjuler kameraraden. Hele filen hoppes over (feiler ikke) når nettleserbinæren mangler.
 */
const flow = defineFlow("UI-05");

const DEVICE_ID = "web-ui05-browser-1";
const FLAGS = {
  JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
  JARVIS_OWNER_UI: "on",
  JARVIS_OWNER_UI_SURFACES: "vision,ledger",
  JARVIS_VISION_ENABLED: "on"
};
const A = {
  list: "vision.cameras.list", register: "vision.cameras.register", update: "vision.cameras.update", remove: "vision.cameras.remove", capture: "vision.capture.request",
  retention: "vision.retention.set", retentionGet: "vision.retention.get", status: "vision.status", queue: "ledger.queue", resolve: "ledger.resolve"
} as const;
const LEDGER_KEY = "ui05:uavklart:1";
/** `verktøy.handling` og slutten av radens nøkkel (kun bokstaver og tall). */
const LEDGER_TYPED = "gmail.send_message.avklart1";
/** Samme regel som sidens `domId`: alt som ikke er bokstav/tall/_/- blir `-`. */
const dom = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, "-");
const field = (action: string, name: string): string => `#f-${dom(action)}-${dom(name)}`;
const button = (action: string): string => `#btn-${dom(action)}`;
const message = (action: string): string => `#msg-${dom(action)}`;
const result = (action: string): string => `#res-${dom(action)}`;
const rowButton = (action: string, rowId: string): string => `button[data-action-id="${action}"][data-row-id="${rowId}"]`;
const textHas = (selector: string, needle: string): string =>
  `(function () { var el = document.getElementById(${JSON.stringify(selector.slice(1))}); return el !== null && el.textContent.indexOf(${JSON.stringify(needle)}) !== -1; })()`;
const textLoaded = (selector: string): string =>
  `(function () { var el = document.getElementById(${JSON.stringify(selector.slice(1))}); return el !== null && el.textContent !== "" && el.textContent.indexOf("Laster") === -1; })()`;
const exists = (selector: string): string => `document.getElementById(${JSON.stringify(selector.slice(1))}) !== null`;
const dialogIs = (open: boolean): string => `document.getElementById("confirm-dialog").open === ${open ? "true" : "false"}`;
const POLL = { timeout: 60_000 };
const WRITE_PATH = /^\/(vision\/(cameras\/(register|update|remove)|capture\/request|retention\/set)|tool-ledger\/resolve)$/;
const IDENTITY_KEYS = ["tenant_id", "person_id", "device_id", "memory_space", "memory_space_id", "session_id", "identity", "channel", "auth_strength", "delegation_id", "owner_person_id", "actor_person_id"];
/** Konsollfeil Chromium logger for de to bevisste avslagene (skrevet bekreftelse kreves, nødbremsen nekter): kun disse, én hver. */
const EXPECTED_REFUSALS = [
  "console.error@/vision/retention/set: Failed to load resource: the server responded with a status of 409 (Conflict)",
  "console.error@/vision/capture/request: Failed to load resource: the server responded with a status of 503 (Service Unavailable)"
];

const withoutRequestId = (text: string): Record<string, unknown> => {
  const copy = { ...(JSON.parse(text) as Record<string, unknown>) };
  delete copy["request_id"];
  return copy;
};

describe(`${flow.id} eier-flatene Syn og Uavklarte utførelser i ekte Chromium (kamera, opptak, oppbevaring, fjerning, ledger-avgjørelse, nødbrems)`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let ownerScript: OwnerDevice;
  let chromium: ChromiumHandle;
  let page: PageLike;
  let watch: PageWatch;
  let ticket = "";
  let cameraA = "";
  let cameraB = "";
  let earlyProblems: string[] = [];

  const cameras = async (): Promise<Row[]> => system.rows.of("vision_cameras", owner.tenantId);
  const waitFor = (label: string, expression: string): Promise<void> => waitUntilTrue(page, label, expression);
  const requestsTo = (suffix: string): Array<{ method: string; url: string; body: string | null }> => watch.requests.filter((r) => new URL(r.url).pathname.endsWith(suffix));
  const lastBody = (suffix: string): Record<string, unknown> => JSON.parse(requestsTo(suffix).filter((r) => r.method === "POST").at(-1)?.body ?? "{}") as Record<string, unknown>;
  const seenAs = (tenantId: string): Promise<string[]> =>
    system.db.asTenant(tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'personal,home', true)");
      return ((await client.query("SELECT camera_id FROM vision_cameras ORDER BY camera_id")).rows as Array<{ camera_id: string }>).map((r) => r.camera_id);
    });
  const auditTypes = async (): Promise<string[]> => (await system.rows.audit(owner.tenantId)).map((r) => String(r["type"])).filter((t) => t.startsWith("vision.") && t !== "vision.capture");
  /** Registrerer et kamera gjennom skjemaet og dialogen; returnerer id-en fra den ekte raden. */
  const registerCamera = async (label: string, sourceRef: string): Promise<string> => {
    const before = (await cameras()).length;
    await page.fill(field(A.register, "label"), label);
    await page.selectOption(field(A.register, "source_type"), "iphone", POLL);
    await page.fill(field(A.register, "source_ref"), sourceRef);
    await page.selectOption(field(A.register, "zone_kind"), "home", POLL);
    await page.selectOption(field(A.register, "route_policy"), "local_only", POLL);
    await page.click(button(A.register), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-class")).toBe("klasse B");
    expect(await page.textContent("#confirm-stepup")).toContain("krever signert enhetsøkt");
    await page.click("#confirm-ok");
    const rows = await until("camera_row", async () => {
      const found = await cameras();
      return found.length === before + 1 ? found : undefined;
    }, 30_000, 250);
    const row = rows.find((r) => r["source_ref"] === sourceRef) as Row;
    expect(row).toMatchObject({ label, source_type: "iphone", zone_kind: "home", route_policy: "local_only", memory_space_id: "home", tenant_id: owner.tenantId });
    const id = String(row["camera_id"]);
    await waitFor("listen viser raden", textHas(result(A.list), label));
    await waitFor("registrert", textHas(message(A.register), "Utført"));
    return id;
  };

  beforeAll(async () => {
    system = await System.create({ label: "ui05" });
    owner = system.db.owner;
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'home') ON CONFLICT DO NOTHING", ["home-sys-ui05", owner.tenantId]);
    api = await system.startApi({ flags: FLAGS });
    // Flyten har ingen forretningstenant; den periodiske forretningssveipen sier det på stderr når kjøringen varer lenge nok (tidsavhengig advarsel, ingen feil; samme regel som CO-02).
    system.allowStderr({ msg: "business_sweeps_no_business_tenants", reason: "periodisk forretningssveip uten forretningstenant i flyten (advarsel, ingen feil)" });
    tenantB = await system.db.addTenant("b");
    ownerScript = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-ui05-script" });
    ticket = await system.db.issueEnrollmentTicket({ tenantId: owner.tenantId, personId: owner.personId, deviceId: DEVICE_ID, kind: "web_browser" });
    chromium = await launchChromium();
    const opened = await chromium.newPage({ deviceId: DEVICE_ID });
    page = opened.page;
    watch = opened.watch;
  });

  afterAll(async () => {
    try {
      await chromium?.close();
    } finally {
      try {
        await system?.stop();
      } finally {
        flow.assertObligations();
      }
    }
  });

  flow.step("innrullering og katalog: begge flatene står i navigasjonen, banneret er av, listen er tom og lesingene har svart", async () => {
    const response = await page.goto(`${api.baseUrl}/owner?enroll=${ticket}#vision`, { waitUntil: "load" });
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-security-policy"] ?? "").toMatch(/script-src 'nonce-/);
    await waitFor("oppdatert", `document.getElementById("updated").textContent.indexOf("Oppdatert") === 0`);
    expect(new URL(page.url()).search).toBe("");
    expect(await page.textContent("#surface-nav")).toContain("Syn");
    expect(await page.textContent("#surface-nav")).toContain("Uavklarte utførelser");
    expect(await page.isVisible("#lockdown")).toBe(false);
    for (const action of [A.list, A.status, A.retentionGet]) await waitFor(action, textLoaded(result(action)));
    expect(await page.textContent(result(A.list))).toContain("Ingen kameraer i dette rommet.");
    expect((await page.textContent("#notices")) ?? "").toBe("");
    earlyProblems = [...watch.problems];
    expect(earlyProblems.length, earlyProblems.join(" | ")).toBeLessThanOrEqual(1);
    for (const problem of earlyProblems) expect(problem).toMatch(/^console\.error@\/(session\/authorize|devices\/challenge): Failed to load resource: the server responded with a status of 403 \(Forbidden\)$/);
  });

  flow.step("tverrpakke: de eksisterende sidene og /control/centers svarer som før i samme oppsett (flaggene PÅ)", async () => {
    for (const path of ["/", "/chat", "/dashboard", "/control", "/voice"]) {
      const res = await fetch(`${api.baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-security-policy") ?? "", path).toMatch(/script-src 'nonce-/);
    }
    const centers = await ownerScript.post("/control/centers", { grant_token: await ownerScript.authorize() });
    expect(centers.status, centers.text).toBe(200);
  });

  flow.step("registrer -> endre (kun det endrede feltet) -> be om bilde (klasse C, kan ikke angres, ny nøkkel, ventende rad)", async () => {
    cameraA = await registerCamera("Telefon i gangen", "iphone-ui05-a");

    await page.click(rowButton(A.update, cameraA), POLL);
    await waitFor("skjema", exists("#form-vision-cameras-update"));
    expect(await page.inputValue(field(A.update, "label"))).toBe("Telefon i gangen");
    await page.fill(field(A.update, "label"), "Telefon på kjøkkenet");
    await page.click(button(A.update), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    await page.click("#confirm-ok");
    await until("renamed", async () => ((await cameras())[0]?.["label"] === "Telefon på kjøkkenet" ? true : undefined), 30_000, 250);
    expect(Object.keys(lastBody("/vision/cameras/update"))).toEqual(["camera_id", "label", "grant_token"]);
    await waitFor("endret", textHas(message(A.update), "Utført"));

    await page.click(rowButton(A.capture, cameraA), POLL);
    await waitFor("skjema", exists("#form-vision-capture-request"));
    await page.click(button(A.capture), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-class")).toBe("klasse C");
    expect(await page.textContent("#confirm-reversible")).toBe("kan IKKE angres");
    await page.click("#confirm-ok");
    const pending = await until("capture_row", async () => {
      const found = await system.rows.of("vision_capture_requests", owner.tenantId);
      return found.length === 1 ? found : undefined;
    }, 30_000, 250);
    expect(pending[0]).toMatchObject({ camera_id: cameraA, state: "pending", tenant_id: owner.tenantId });
    expect(String(lastBody("/vision/capture/request")["idempotency_key"])).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    await waitFor("forespurt", textHas(message(A.capture), "Utført"));
  });

  flow.step("kort ned oppbevaringen: serveren krever skrevet rom, dialogen viser hva som berøres, en ny eierhandling sender bekreftelsen", async () => {
    await page.click(`button[data-action-id="${A.retention}"]`, POLL);
    await waitFor("skjema", exists("#form-vision-retention-set"));
    await page.fill(field(A.retention, "retention_days"), "7");
    await page.click(button(A.retention), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    await page.click("#confirm-ok");
    await waitFor("skrevet kreves", `${dialogIs(true)} && !document.getElementById("confirm-typed-wrap").classList.contains("hidden")`);
    expect(await page.textContent("#confirm-typed-label")).toBe("Skriv «home» for å bekrefte");
    expect(await system.rows.of("vision_retention_policies", owner.tenantId)).toEqual([]);
    await page.fill("#confirm-typed", "home");
    await page.click("#confirm-ok");
    const policy = await until("retention_row", async () => {
      const found = await system.rows.of("vision_retention_policies", owner.tenantId);
      return found.length === 1 ? found : undefined;
    }, 30_000, 250);
    expect(policy[0]).toMatchObject({ retention_days: 7, memory_space_id: "home" });
    expect(lastBody("/vision/retention/set")).toMatchObject({ retention_days: 7, confirm: true, confirm_memory_space: "home", expected_retention_days: 30, expected_snapshot_retention_days: null });
    await waitFor("lagret", textHas(message(A.retention), "Utført"));
  });

  flow.tenantProbe("kryss-tenant: en annen tenants enhet får 403 uten flateinformasjon, og RLS skjuler eierens kamera for den", async () => {
    const deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-ui05-b" });
    const grant = await deviceB.authorize();
    for (const path of ["/owner/surfaces", "/vision/cameras/list", "/tool-ledger/queue"]) {
      const res = await deviceB.post(path, { grant_token: grant });
      expect(res.status, path).toBe(403);
      expect(res.text, path).not.toMatch(/surfaces|contract_version|lockdown|camera_id|Telefon/);
    }
    expect(await seenAs(owner.tenantId)).toEqual([cameraA]);
    expect(await seenAs(tenantB.tenantId)).toEqual([]);
    expect((await system.rows.isolationReport([owner.tenantId, tenantB.tenantId])).violations).toEqual([]);
    for (const row of await system.rows.audit(owner.tenantId)) expect(row["person_id"]).toBe(owner.personId);
  });

  flow.negative("fjern med FEIL id i den skrevne bekreftelsen sender ingenting; med riktig id fjernes kameraet", async () => {
    await page.click(rowButton(A.remove, cameraA), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-class")).toBe("klasse D");
    expect(await page.textContent("#confirm-typed-label")).toBe(`Skriv «${cameraA}» for å bekrefte`);
    await page.fill("#confirm-typed", "cam-feil");
    expect(await page.isDisabled("#confirm-ok")).toBe(true);
    await page.keyboard.press("Escape");
    await waitFor("dialog lukket", dialogIs(false));
    await waitFor("avbrutt", textHas(message(A.remove), "Avbrutt: ingenting er sendt."));
    expect(requestsTo("/vision/cameras/remove")).toHaveLength(0);
    expect(await cameras()).toHaveLength(1);
    await page.click(rowButton(A.remove, cameraA), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    await page.fill("#confirm-typed", cameraA);
    await page.click("#confirm-ok");
    await until("camera_removed", async () => ((await cameras()).length === 0 ? true : undefined), 30_000, 250);
    expect(lastBody("/vision/cameras/remove")).toMatchObject({ camera_id: cameraA, confirm: true, confirm_camera_id: cameraA });
    await waitFor("tom liste", textHas(result(A.list), "Ingen kameraer i dette rommet."));
    expect(await auditTypes()).toEqual(["vision.camera_registered", "vision.camera_updated", "vision.capture_requested", "vision.retention_set", "vision.camera_removed"]);
  });

  flow.step("ledger: en uavklart rad står i køen; uten avkrysning åpnes ingen dialog; med avkrysning og skrevet «verktøy.handling.nøkkelslutt» får raden utfallet", async () => {
    await system.db.adminPool.query(
      `INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at, postcondition_reason, external_id)
       VALUES ($1, $2, 'gmail', 'send_message', 'unverified', now() - interval '100 minutes', 'no_readback', 'ref-syntetisk')`,
      [owner.tenantId, LEDGER_KEY]
    );
    await page.click(`#surface-nav a[data-surface="ledger"]`, POLL);
    await waitFor("køen viser raden", textHas(result(A.queue), "send_message"));
    await page.click(rowButton(A.resolve, LEDGER_KEY), POLL);
    await waitFor("skjema", exists("#form-ledger-resolve"));
    expect(await page.evaluate(`document.getElementById("f-ledger-resolve-provider_checked").checked`)).toBe(false);
    await page.selectOption(field(A.resolve, "resolution"), "executed", POLL);
    await page.click(button(A.resolve), POLL);
    await waitFor("krever avkrysning", textHas(message(A.resolve), "Kryss av"));
    expect(await page.evaluate(`document.getElementById("confirm-dialog").open`)).toBe(false);
    expect(requestsTo("/tool-ledger/resolve")).toHaveLength(0);
    await page.click(field(A.resolve, "provider_checked"), POLL);
    await page.click(button(A.resolve), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-typed-label")).toBe(`Skriv «${LEDGER_TYPED}» for å bekrefte`);
    const summary = await page.textContent("#confirm-summary");
    for (const part of ["ref-syntetisk", LEDGER_KEY]) expect(summary, part).toContain(part);
    await page.fill("#confirm-typed", LEDGER_TYPED);
    await page.click("#confirm-ok");
    const resolved = await until("ledger_row", async () => {
      const found = await system.rows.of("tool_executions", owner.tenantId);
      return found[0]?.["status"] === "succeeded" ? found : undefined;
    }, 30_000, 250);
    expect(resolved[0]).toMatchObject({ idempotency_key: LEDGER_KEY, resolution: "executed", resolved_by: owner.personId });
    expect(lastBody("/tool-ledger/resolve")).toMatchObject({ idempotency_key: LEDGER_KEY, resolution: "executed", provider_checked: true, state_tag: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect((await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "tool.ledger_resolved")).toHaveLength(1);
  });

  flow.negative("nødbremsen PÅ (etter at siden er lastet): neste bekreftelse leser den på nytt, banneret vises, opptaket avvises uten rad, fjerningen krever skrevet bekreftelse med nødbrems-tekst og virker", async () => {
    await page.click(`#surface-nav a[data-surface="vision"]`, POLL);
    await waitFor("flaten", exists(result(A.list)));
    cameraB = await registerCamera("Telefon i stua", "iphone-ui05-b");
    const script = await ownerScript.authorize();
    const activated = await ownerScript.post("/executive/mutate", { grant_token: script, action: "activate_kill_switch", parameters: { reason: "sys-ui05" } });
    expect(activated.status, activated.text).toBe(200);
    const capturesBefore = (await system.rows.of("vision_capture_requests", owner.tenantId)).length;

    await page.click(rowButton(A.capture, cameraB), POLL);
    await waitFor("skjema", exists("#form-vision-capture-request"));
    await page.click(button(A.capture), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.isVisible("#lockdown"), "banneret står etter den ferske avlesningen").toBe(true);
    expect(await page.textContent("#confirm-lockdown")).toContain("serveren avviser denne handlingen så lenge bremsen er på");
    await page.fill("#confirm-typed", A.capture);
    await page.click("#confirm-ok");
    await waitFor("avvist", textHas(message(A.capture), "kill switch"));
    expect(await system.rows.of("vision_capture_requests", owner.tenantId)).toHaveLength(capturesBefore);

    await page.click(rowButton(A.remove, cameraB), POLL);
    await waitFor("dialog åpen", dialogIs(true));
    expect(await page.textContent("#confirm-lockdown")).toContain("denne handlingen stoppes ikke av den");
    expect(await page.isDisabled("#confirm-ok")).toBe(true);
    await page.fill("#confirm-typed", cameraB);
    await page.click("#confirm-ok");
    await until("removed_under_brake", async () => ((await cameras()).length === 0 ? true : undefined), 30_000, 250);
    await waitFor("fjernet", textHas(result(A.list), "Ingen kameraer i dette rommet."));
    expect(await auditTypes()).toEqual(["vision.camera_registered", "vision.camera_updated", "vision.capture_requested", "vision.retention_set", "vision.camera_removed", "vision.camera_registered", "vision.camera_removed"]);
    // En HEL ny innlasting mens bremsen er på viser også banneret (katalogen sier `lockdown`). Spørrestrengen gjør det til en ny innlasting: samme sti med bare et annet anker er samme dokument.
    await page.goto(`${api.baseUrl}/owner?pa-nytt=1#vision`, { waitUntil: "load" });
    await waitFor("oppdatert", `document.getElementById("updated").textContent.indexOf("Oppdatert") === 0`);
    await waitFor("banner", `!document.getElementById("lockdown").classList.contains("hidden")`);
    const script2 = await ownerScript.authorize();
    const deactivated = await ownerScript.post("/executive/mutate", { grant_token: script2, action: "deactivate_kill_switch", parameters: {} });
    expect(deactivated.status, deactivated.text).toBe(200);
  });

  flow.negative("flagg AV: en api uten eierflaten svarer 404 på siden, katalogen og syn-rutene, identisk med en ukjent rute, og oppstartsloggen har ingen spor", async () => {
    const off = await system.startApi({ name: "api-off" });
    const ownerPage = await fetch(`${off.baseUrl}/owner`);
    const unknownPage = await fetch(`${off.baseUrl}/owner-finnes-ikke`);
    expect([ownerPage.status, unknownPage.status]).toEqual([404, 404]);
    expect(withoutRequestId(await ownerPage.text())).toEqual(withoutRequestId(await unknownPage.text()));
    const post = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) };
    for (const path of ["/owner/surfaces", "/vision/cameras/list"]) {
      const res = await fetch(`${off.baseUrl}${path}`, post);
      const unknown = await fetch(`${off.baseUrl}/owner-finnes-ikke`, post);
      expect([res.status, unknown.status], path).toEqual([404, 404]);
      expect(withoutRequestId(await res.text()), path).toEqual(withoutRequestId(await unknown.text()));
    }
    expect(off.proc.output()).not.toContain(`"msg":"owner_ui"`);
    expect(api.proc.output()).toContain(`"surfaces":["vision","ledger"]`);
  });

  flow.step("sluttkontroll: kun de to bevisste avslagene i konsollen, kun same-origin og lukkede baner (ingen identitet i noen kropp), ett kall per skriving, ingen oppstartsfeil og ingen hemmeligheter", async () => {
    expect(watch.problems.slice(earlyProblems.length).sort()).toEqual([...EXPECTED_REFUSALS].sort());
    const fixed = new Set(["/owner", "/owner/surfaces", "/devices/challenge", "/devices/register", "/session/authorize"]);
    for (const request of watch.requests) {
      const url = new URL(request.url);
      expect(url.origin, request.url).toBe(api.baseUrl);
      expect(fixed.has(url.pathname) || url.pathname.startsWith("/vision/") || url.pathname.startsWith("/tool-ledger/"), `${request.method} ${url.pathname}`).toBe(true);
      if (request.method === "POST" && !["/devices/challenge", "/devices/register", "/session/authorize"].includes(url.pathname)) {
        const keys = Object.keys(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        for (const forbidden of IDENTITY_KEYS) expect(keys, `${url.pathname}: ${forbidden}`).not.toContain(forbidden);
        expect(keys.at(-1), url.pathname).toBe("grant_token");
      }
    }
    // Skrivingene: 2 registreringer, 1 endring, 2 opptak (ett avvist), 2 oppbevaring (409 + bekreftet), 2 fjerninger, 1 avgjørelse. Aldri et automatisk nytt forsøk.
    expect(watch.requests.filter((r) => r.method === "POST" && WRITE_PATH.test(new URL(r.url).pathname))).toHaveLength(10);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
