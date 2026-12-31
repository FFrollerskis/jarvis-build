import { describe, expect, it } from "vitest";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "../src/http-guard.ts";
import type { FakeElement, PageHarness } from "./support/fake-dom.ts";
import { answerDialog, buttonsFor, clickRow, dialogOpen, dialogState, domId, messageOf, setField, sleep, submitForm, waitDialog, type MutCatalog } from "./support/owner-ui-page.ts";
import { actionInB, bootB, camera, item, ledgerEntry, mutatedB, phoneCamera, type UiBRun } from "./support/owner-ui-b-page.ts";

/**
 * WP-UI1b: ondsinnet innhold og ondsinnet katalog mot flatene «Syn» og «Uavklarte utførelser». Bevist: tekst fra kamerakilder, modell, leverandør og ledger er INERT (aldri element, lenke eller forespørsel), skjulte tegn fjernes og
 * token-former skjules; en katalog som peker utenfor den lukkede listen, bærer identitetsfelt eller en annen radnøkkel enn radens `idempotency_key` får handlingen forkastet (fail closed); og avslag fra serveren (usignert økt,
 * feil kanal, utløpt grant, nødbrems) vises uten automatisk nytt forsøk.
 */
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';
const LINK = "javascript:alert(3)";
const HIDDEN = "a‮b​c⁦d";
// Token-former bygges sammensatt ved kjøring (aldri en ekte eller hel streng i kilden).
const TOKEN = ["sk", "-", "Z".repeat(30)].join("");
const BEARER = ["Bea", "rer ", "Y".repeat(30)].join("");

const all = (page: PageHarness, id: string): FakeElement[] => [page.byId(id), ...page.byId(id).findAll(() => true)];
const panelText = (page: PageHarness): string => page.byId("surface-panel").textContent;
const dialogText = (page: PageHarness): string => page.byId("confirm-dialog").textContent + page.byId("confirm-typed-label").textContent + page.byId("confirm-summary").textContent;
/** Ingen aktiv eller lenkende markup noe sted i flaten eller dialogen. */
function expectInert(page: PageHarness): void {
  for (const root of ["surface-panel", "confirm-dialog"]) {
    for (const el of all(page, root)) {
      expect(["img", "script", "a", "iframe", "svg", "object", "embed", "link", "meta"], `${root}: <${el.tagName}>`).not.toContain(el.tagName);
      for (const attr of ["href", "src", "action", "formaction", "onclick", "onerror", "srcdoc", "style"]) expect(el.getAttribute(attr), `${root}: ${attr}`).toBeNull();
    }
  }
}
const ALLOWED_PATHS = new Set(["/devices/challenge", "/devices/register", "/session/authorize", "/owner/surfaces", "/vision/status", "/vision/cameras/list", "/vision/inventory", "/vision/retention/get", "/vision/last-seen",
  "/vision/cameras/register", "/vision/cameras/update", "/vision/cameras/remove", "/vision/capture/request", "/vision/retention/set", "/tool-ledger/queue", "/tool-ledger/resolve"]);
function expectOnlyAllowedRequests(page: PageHarness): void {
  for (const call of page.fetchCalls) expect(ALLOWED_PATHS.has(call.path), call.path).toBe(true);
}
function expectNoIdentity(page: PageHarness): void {
  for (const call of page.fetchCalls) {
    if (call.path === "/session/authorize" || call.path.startsWith("/devices/")) continue; // enhetsbeviset har sine egne, faste felt
    for (const key of Object.keys(call.body)) expect([...FORBIDDEN_IDENTITY_BODY_KEYS], `${call.path}.${key}`).not.toContain(key);
  }
}

const hostileCameras = [
  camera(1, { label: XSS, source_ref: LINK, trigger_entities: [XSS, LINK], room_id: HIDDEN, camera_id: `cam-${XSS}`, zone_kind: LINK, route_policy: HIDDEN }),
  phoneCamera(2, { label: `Telefon ${HIDDEN} ${TOKEN}`, source_ref: BEARER })
];
const hostileItems = [item(1, { object_label: XSS, room_name: LINK }), item(2, { object_label: `${HIDDEN} ${TOKEN}`, room_name: BEARER })];
const hostileEntries = [ledgerEntry("k-1", { tool_id: XSS, action: LINK, external_id: `${TOKEN} ${BEARER}`, recovery: HIDDEN, reason: XSS, status: LINK }), ledgerEntry(`k-${XSS}`, { tool_id: "rt_b", external_id: XSS })];

describe("ubetrodd innhold er data: aldri element, lenke eller forespørsel", () => {
  it("syn: ondsinnede kameraer, inventar, «sist sett» og status vises som tekst; skjulte tegn borte, tokens skjult; kun de kjente rutene kalles", async () => {
    const run = await bootB("#vision", {
      cameras: hostileCameras, items: hostileItems,
      override: (call) => (call.path === "/vision/last-seen" ? { body: { ok: true, data: { query: XSS, found: true, sightings: [{ room_name: LINK, note: `${HIDDEN} ${TOKEN}` }] } } }
        : call.path === "/vision/status" ? { body: { ok: true, data: { poller: { enabled: true, last_reason: XSS, [LINK]: HIDDEN } } } } : undefined)
    });
    setField(run.page, "vision.last_seen", "query", "nøkler");
    submitForm(run.page, "vision.last_seen");
    await run.page.waitFor(() => run.page.byId("res-vision-last_seen").textContent.includes("sightings"), "svaret");
    const text = panelText(run.page);
    expect(text).toContain("<img src=x onerror=alert(1)>");
    expect(text).toContain("javascript:alert(3)");
    for (const hidden of ["‮", "​", "⁦"]) expect(text.includes(hidden), hidden.codePointAt(0)?.toString(16)).toBe(false);
    expect(text).not.toContain("Z".repeat(30));
    expect(text).not.toContain("Y".repeat(30));
    expect(text).toContain("[skjult]");
    expectInert(run.page);
    expectOnlyAllowedRequests(run.page);
    expectNoIdentity(run.page);
  });

  it("syn: dialogen og radskjemaet er like inerte når raden er ondsinnet (skrevet id, sammendrag, fakta, forhåndsutfylling)", async () => {
    const run = await bootB("#vision", { cameras: hostileCameras });
    const rowId = buttonsFor(run.page, "vision.cameras.remove")[0]?.getAttribute("data-row-id") ?? "";
    clickRow(run.page, "vision.cameras.remove", rowId);
    await waitDialog(run.page);
    expect(dialogText(run.page)).toContain("<img src=x");
    expectInert(run.page);
    answerDialog(run.page, "cancel");
    await run.page.waitFor(() => messageOf(run.page, "vision.cameras.remove").includes("Avbrutt"), "skrivingen er ferdig");
    clickRow(run.page, "vision.cameras.update", buttonsFor(run.page, "vision.cameras.update")[0]?.getAttribute("data-row-id") ?? "");
    await run.page.waitFor(() => run.page.document.getElementById("form-vision-cameras-update") !== null, "skjema");
    expectInert(run.page);
    expect(run.page.byId("f-vision-cameras-update-label").value).toBe(XSS);
    expectNoIdentity(run.page);
  });

  it("ledger: ondsinnet rad (verktøy, handling, referanse, årsak, oppfølging, nøkkel) er inert i tabell, skjema og dialog; nøkkelen sendes ordrett til avgjørelsesruten og ingen andre steder", async () => {
    const run = await bootB("#ledger", { entries: hostileEntries });
    expect(panelText(run.page)).toContain("<img src=x");
    expect(panelText(run.page)).not.toContain("Z".repeat(30));
    expectInert(run.page);
    const second = buttonsFor(run.page, "ledger.resolve")[1];
    second?.dispatch("click");
    await run.page.waitFor(() => run.page.document.getElementById("form-ledger-resolve") !== null, "skjema");
    // Radens verdier i skjemaet er merket ubetrodd (sitert), slik tabellen er.
    const quoted = run.page.byId("form-ledger-resolve").findAll((el) => el.className === "quoted");
    expect(quoted).toHaveLength(1);
    expect(quoted[0]?.textContent).toContain("<img src=x");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    run.page.byId("f-ledger-resolve-provider_checked").checked = true;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    expectInert(run.page);
    answerDialog(run.page, "ok", "rt_b.mutate.t2script");
    await run.page.waitFor(() => run.server.writes.length === 1, "sendt");
    expect(run.server.writes[0]?.body["idempotency_key"]).toBe(`k-${XSS}`);
    expectOnlyAllowedRequests(run.page);
    expect(run.page.fetchCalls.filter((c) => JSON.stringify(c.body).includes("<img") && c.path !== "/tool-ledger/resolve")).toEqual([]);
  });
});

describe("ondsinnet katalog: fail closed", () => {
  const dropped = async (edit: (catalog: MutCatalog) => void, actionId: string, hash: "#vision" | "#ledger" = "#vision"): Promise<UiBRun> => {
    const run = await bootB(hash, { catalog: mutatedB(edit) });
    expect(run.page.byId("notices").textContent, actionId).toContain("oppfylte ikke kontrakten");
    expect(run.page.document.getElementById(`block-${domId(actionId)}`), actionId).toBeNull();
    expect(run.page.document.getElementById(`form-${domId(actionId)}`), actionId).toBeNull();
    expect(buttonsFor(run.page, actionId), actionId).toEqual([]);
    return run;
  };

  it("endepunkt utenfor den lukkede listen (annen rute, hel URL, katalogruten) forkaster handlingen, og ingen forespørsel går dit", async () => {
    for (const endpoint of ["/vision/capture/upload", "/vision/capture/pending", "https://evil.example/vision/cameras/register", "//evil.example/x", "/owner/surfaces", "/vision/cameras/register?x=1", "/vision/cameras/../cameras/register"]) {
      const run = await dropped((c) => { actionInB(c, "vision.cameras.register")["endpoint"] = endpoint; }, "vision.cameras.register");
      expect(run.page.fetchCalls.filter((c) => c.path === endpoint && endpoint !== "/owner/surfaces")).toEqual([]);
    }
  });

  it("identitetsfelt som felt, fast kroppsfelt eller bekreftelsesnøkkel forkaster handlingen", async () => {
    for (const name of ["tenant_id", "person_id", "memory_space", "grant_token", "idempotency_key", "device_id"]) {
      await dropped((c) => { actionInB(c, "vision.cameras.register").fields.push({ name, kind: "text", label_no: "x", required: false }); }, "vision.cameras.register");
    }
    await dropped((c) => { actionInB(c, "vision.cameras.register")["body"] = { person_id: "x" }; }, "vision.cameras.register");
    await dropped((c) => { actionInB(c, "vision.cameras.remove")["typed_confirm"] = { flag_key: "tenant_id", echo_key: "confirm_camera_id", echo_field: "camera_id" }; }, "vision.cameras.remove");
    await dropped((c) => { actionInB(c, "ledger.resolve")["typed_confirm"] = { echo_row_columns: ["tool_id", "tenant_id"] }; }, "ledger.resolve", "#ledger");
  });

  it("radnøkkelen kan KUN være radens `idempotency_key` og aldri sammen med en egen nøkkel; ellers forkastes avgjørelsen (ingen rad kan avgjøres med et annet felt)", async () => {
    for (const rowKey of [{ body_key: "tenant_id", column: "idempotency_key" }, { body_key: "confirm", column: "idempotency_key" }, { body_key: "idempotency_key" }, "idempotency_key", { column: "idempotency_key" }]) {
      await dropped((c) => { (actionInB(c, "ledger.resolve")["row_binding"] as Record<string, unknown>)["row_key"] = rowKey; }, "ledger.resolve", "#ledger");
    }
    await dropped((c) => { actionInB(c, "ledger.resolve")["idempotency_key"] = true; }, "ledger.resolve", "#ledger");
    await dropped((c) => { actionInB(c, "ledger.resolve")["row_binding"] = { row_key: { body_key: "idempotency_key", column: "idempotency_key" } }; }, "ledger.resolve", "#ledger");
  });

  it("WP-LEDGERH1: `row_binding.expect` må være 1–4 trygge kroppsfelt mot radens egne kolonner, uten kollisjon med felt, radnøkkel, identitet eller bekreftelsesnøkkel; ellers forkastes avgjørelsen (aldri en skriving uten forventningen)", async () => {
    for (const bad of [null, "state_tag", [], {}, { a: "c", b: "c", d: "c", e: "c", f: "c" }, { grant_token: "state_tag" }, { tenant_id: "state_tag" }, { resolution: "state_tag" }, { idempotency_key: "state_tag" }, { State: "state_tag" }, { state_tag: 5 }, { state_tag: "x".repeat(65) }]) {
      await dropped((c) => { (actionInB(c, "ledger.resolve")["row_binding"] as Record<string, unknown>)["expect"] = bad; }, "ledger.resolve", "#ledger");
    }
    // Uten en gyldig radbinding finnes ingen forventning å fylle: handlingen forkastes heller enn å vises uten.
    await dropped((c) => { actionInB(c, "vision.retention.set")["row_binding"] = { expect: { expected_retention_days: "retention_days" } }; }, "vision.retention.set");
  });

  it("WP-LEDGERH1: `expect` som kolliderer med et bekreftelsesfelt, et fast kroppsfelt, en `map`-nøkkel eller `parameters` (ved `wrap: \"parameters\"`) forkaster handlingen", async () => {
    type Action = Record<string, unknown>;
    const retention = (c: MutCatalog): Action => actionInB(c, "vision.retention.set") as unknown as Action;
    const bindingOf = (a: Action): Record<string, unknown> => a["row_binding"] as Record<string, unknown>;
    const cases: Array<[string, (a: Action) => void]> = [
      ["bekreftelsesflagg (confirm)", (a) => { bindingOf(a)["expect"] = { confirm: "retention_days" }; }],
      ["bekreftelsesekko (confirm_memory_space)", (a) => { bindingOf(a)["expect"] = { confirm_memory_space: "retention_days" }; }],
      ["fast kroppsfelt", (a) => { a["body"] = { mode: "x" }; bindingOf(a)["expect"] = { mode: "retention_days" }; }],
      ["map-nøkkel", (a) => { bindingOf(a)["map"] = { zz: "retention_days" }; bindingOf(a)["expect"] = { zz: "retention_days" }; }],
      ["parameters med wrap=parameters", (a) => { a["wrap"] = "parameters"; bindingOf(a)["expect"] = { parameters: "retention_days" }; }]
    ];
    for (const [name, edit] of cases) {
      await dropped((c) => { edit(retention(c)); }, "vision.retention.set").catch((error: unknown) => { throw new Error(`${name}: ${String(error)}`); });
    }
    // Kontroll: de samme delene UTEN kollisjon godtas (avslaget over skyldes kollisjonen, ikke `body`, `map` eller `wrap` i seg selv).
    const run = await bootB("#vision", { catalog: mutatedB((c) => { const a = retention(c); a["body"] = { mode: "x" }; a["wrap"] = "parameters"; bindingOf(a)["map"] = { zz: "retention_days" }; }) });
    expect(run.page.byId("notices").textContent).not.toContain("oppfylte ikke kontrakten");
    expect(buttonsFor(run.page, "vision.retention.set")).toHaveLength(1);
  });

  it("WP-LEDGERH1: en forventning mot en kolonne raden ikke har gir ingen radknapp (aldri en skriving uten tilstanden eieren så)", async () => {
    const run = await bootB("#ledger", { catalog: mutatedB((c) => { (actionInB(c, "ledger.resolve")["row_binding"] as Record<string, unknown>)["expect"] = { state_tag: "finnes_ikke" }; }) });
    expect(run.page.byId("notices").textContent).not.toContain("oppfylte ikke kontrakten");
    expect(buttonsFor(run.page, "ledger.resolve")).toEqual([]);
    expect(run.server.writes).toEqual([]);
  });

  it("uten kildehandlingen vises en radnøkkel-handling aldri som eget skjema (nøkkelen kan aldri skrives inn for hånd)", async () => {
    const run = await bootB("#ledger", { catalog: mutatedB((c) => { (actionInB(c, "ledger.resolve")["row_binding"] as Record<string, unknown>)["source_action"] = "ledger.finnes_ikke"; }) });
    expect(run.page.document.getElementById("form-ledger-resolve")).toBeNull();
    expect(run.page.document.getElementById("block-ledger-resolve")).toBeNull();
    expect(buttonsFor(run.page, "ledger.resolve")).toEqual([]);
  });

  it("en katalog som senker bekreftelsesnivået (`none`/`dialog` på destruktivt og klasse D) heves likevel til skrevet", async () => {
    const run = await bootB("#ledger", { catalog: mutatedB((c) => { const a = actionInB(c, "ledger.resolve"); a["confirm"] = "none"; a["destructive"] = false; }) });
    clickRow(run.page, "ledger.resolve", "k-1");
    await run.page.waitFor(() => run.page.document.getElementById("form-ledger-resolve") !== null, "skjema");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    run.page.byId("f-ledger-resolve-provider_checked").checked = true;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    expect(dialogState(run.page).typedShown).toBe(true);
    answerDialog(run.page, "cancel");
    expect(run.server.writes).toEqual([]);
  });

  it("en `ack` med standardverdi eller forhåndsutfylling fra raden ignoreres: avkrysningen må settes av eieren", async () => {
    const run = await bootB("#ledger", { catalog: mutatedB((c) => { const f = actionInB(c, "ledger.resolve").fields.find((x) => x["name"] === "provider_checked") as Record<string, unknown>; f["default"] = true; f["default_from_row"] = { key: "step_up_required" }; }) });
    clickRow(run.page, "ledger.resolve", "k-1");
    await run.page.waitFor(() => run.page.document.getElementById("form-ledger-resolve") !== null, "skjema");
    expect(run.page.byId("f-ledger-resolve-provider_checked").checked).toBe(false);
    setField(run.page, "ledger.resolve", "resolution", "executed");
    submitForm(run.page, "ledger.resolve");
    expect(messageOf(run.page, "ledger.resolve")).toContain("Kryss av");
    await sleep(20);
    expect(dialogOpen(run.page)).toBe(false);
  });
});

describe("avslag fra serveren vises og gjentas aldri av siden", () => {
  async function resolveOnce(run: UiBRun): Promise<void> {
    clickRow(run.page, "ledger.resolve", "k-1");
    await run.page.waitFor(() => run.page.document.getElementById("form-ledger-resolve") !== null, "skjema");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    run.page.byId("f-ledger-resolve-provider_checked").checked = true;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
  }
  const cases: Array<{ name: string; status: number; body: Record<string, unknown>; text: string }> = [
    { name: "usignert økt", status: 403, body: { error: "step_up_required", reason: "step_up_required:signed_device_session" }, text: "krever en signert enhetsøkt" },
    { name: "feil kanal", status: 403, body: { error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" }, text: "kanalen «voice»" },
    { name: "utløpt grant", status: 403, body: { error: "identity_denied", reason: "grant_expired" }, text: "grant_expired" },
    { name: "ikke eier", status: 403, body: { error: "owner_required" }, text: "Bare eieren" },
    { name: "ukjent nøkkel", status: 404, body: { error: "ledger_entry_not_found" }, text: "finnes ikke lenger" },
    { name: "ugyldig", status: 400, body: { error: "malformed_request", reason: "provider_check_not_confirmed" }, text: "provider_check_not_confirmed" }
  ];
  for (const c of cases) {
    it(`${c.name}: ${c.status} gir forklaring, ett kall, og køen leses ikke som om noe var gjort`, async () => {
      const run = await bootB("#ledger", { override: (call) => (call.path === "/tool-ledger/resolve" ? { status: c.status, body: c.body } : undefined) });
      await resolveOnce(run);
      await run.page.waitFor(() => messageOf(run.page, "ledger.resolve").includes(c.text), `melding (${messageOf(run.page, "ledger.resolve")})`);
      await sleep(30);
      expect(run.page.fetchCalls.filter((x) => x.path === "/tool-ledger/resolve")).toHaveLength(1);
      expect(run.server.entries).toHaveLength(1);
    });
  }

  it("nødbremsen slås på ETTER at siden er lastet: neste bekreftelse leser den på nytt og krever skrevet bekreftelse; serverens 503 viser banneret", async () => {
    const run = await bootB("#vision");
    expect(run.page.byId("lockdown").classList.contains("hidden")).toBe(true);
    run.server.braked = true;
    clickRow(run.page, "vision.capture.request", "cam-2");
    await run.page.waitFor(() => run.page.document.getElementById("form-vision-capture-request") !== null, "skjema");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    answerDialog(run.page, "ok", "vision.capture.request");
    await run.page.waitFor(() => messageOf(run.page, "vision.capture.request").includes("kill switch"), "svaret");
    expect(run.page.byId("lockdown").classList.contains("hidden")).toBe(false);
    expect(run.page.fetchCalls.filter((x) => x.path === "/vision/capture/request")).toHaveLength(1);
  });

  it("kan bremsen ikke leses før bekreftelsen, kreves skrevet bekreftelse (fail closed)", async () => {
    let surfaces = 0;
    const run = await bootB("#vision", { override: (call) => (call.path === "/owner/surfaces" && ++surfaces > 1 ? { networkError: true } : undefined) });
    clickRow(run.page, "vision.cameras.remove", "cam-1");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    answerDialog(run.page, "cancel");
    expect(run.server.writes).toEqual([]);
  });
});
