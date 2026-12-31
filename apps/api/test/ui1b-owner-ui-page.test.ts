import { describe, expect, it } from "vitest";
import type { FetchAnswer, FetchCall, PageHarness } from "./support/fake-dom.ts";
import {
  OWNER_SOURCE, answerDialog, buttonsFor, clickRow, dialogOpen, dialogState, domId, messageOf, need, rowButton, setField, sleep, submitForm, waitDialog
} from "./support/owner-ui-page.ts";
import { bootB, camera, item, ledgerEntry, ledgerTag, phoneCamera, type UiBRun } from "./support/owner-ui-b-page.ts";

/**
 * WP-UI1b: atferden til flatene «Syn» og «Uavklarte utførelser» i eier-siden (falsk DOM, ekte katalog, skriptet server i rutenes former). Bevist: radskjemaene (endre/opptak/oppbevaring/avgjør) sender kun det eieren har
 * endret eller fylt ut, sletting krever skrevet kamera-id, forkorting krever skrevet rom etter serverens 409, opptaksforespørselen får en NY nøkkel per trykk, avgjørelsen bruker RADENS nøkkel og en avkrysning eieren selv setter,
 * og nødbremsen hever hver skriving til skrevet bekreftelse med riktig tekst.
 */
const byId = (page: PageHarness, id: string) => page.byId(id);
const sent = (run: UiBRun, path: string): Array<Record<string, unknown>> => run.server.writes.filter((c: FetchCall) => c.path === path).map((c) => c.body);
const resultText = (page: PageHarness, actionId: string): string => byId(page, `res-${domId(actionId)}`).textContent;
const openForm = async (run: UiBRun, actionId: string, rowId: string): Promise<void> => {
  clickRow(run.page, actionId, rowId);
  await run.page.waitFor(() => run.page.document.getElementById(`form-${domId(actionId)}`) !== null, `skjemaet for ${actionId}`);
};
const fieldValue = (page: PageHarness, actionId: string, field: string): string => byId(page, `f-${domId(actionId)}-${domId(field)}`).value;
const settled = async (page: PageHarness, actionId: string, needle: string): Promise<void> => page.waitFor(() => messageOf(page, actionId).includes(needle), `meldingen for ${actionId} inneholder «${needle}» (nå: ${messageOf(page, actionId)})`);
const business = (body: Record<string, unknown>): string[] => Object.keys(body).filter((key) => key !== "grant_token").sort();

describe("syn: lasting og tegning", () => {
  it("flaten vises med alle seksjoner, ingen handling forkastet, kamerarader med «Endre» og «Fjern», «Be om bilde» kun for iPhone", async () => {
    const run = await bootB("#vision");
    const panel = byId(run.page, "surface-panel").textContent;
    for (const title of ["Status", "Kameraer", "Sist sett", "Inventar", "Oppbevaring"]) expect(panel, title).toContain(title);
    expect(byId(run.page, "notices").textContent).not.toContain("oppfylte ikke kontrakten");
    expect(resultText(run.page, "vision.cameras.list")).toContain("Kamera 1");
    expect(rowButton(run.page, "vision.cameras.update", "cam-1")).toBeDefined();
    expect(rowButton(run.page, "vision.cameras.remove", "cam-1")).toBeDefined();
    expect(rowButton(run.page, "vision.capture.request", "cam-1")).toBeUndefined();
    expect(rowButton(run.page, "vision.capture.request", "cam-2")).toBeDefined();
    expect(resultText(run.page, "vision.retention.get")).toContain("home");
    expect(rowButton(run.page, "vision.retention.set", "home")).toBeDefined();
  });

  it("rommet velges i flaten (hjem først) og hver lesing bruker grantet for det rommet", async () => {
    const run = await bootB("#vision");
    const select = byId(run.page, "space-select");
    expect(select.value).toBe("home");
    expect(run.server.grants.map((g) => g.space)).toContain("home");
    expect(select.children.map((o) => o.value)).not.toContain("health");
    const spaceOfLastList = (): string | undefined => {
      const token = run.page.fetchCalls.filter((c) => c.path === "/vision/cameras/list").at(-1)?.body["grant_token"];
      return run.server.grants.find((g) => g.token === token)?.space;
    };
    expect(spaceOfLastList()).toBe("home");
    const before = run.page.fetchCalls.length;
    select.value = "business";
    select.dispatch("change");
    await run.page.waitFor(() => run.page.fetchCalls.slice(before).some((c) => c.path === "/vision/cameras/list"), "kameraene leses på nytt for det nye rommet");
    expect(spaceOfLastList()).toBe("business");
  });
});

describe("syn: nytt kamera", () => {
  it("sender kun utfylte felt, utløsere som liste, uten idempotensnøkkel, identitet eller rom; dialog (ikke skrevet)", async () => {
    const run = await bootB("#vision");
    setField(run.page, "vision.cameras.register", "label", "Gang");
    setField(run.page, "vision.cameras.register", "source_type", "home_assistant");
    setField(run.page, "vision.cameras.register", "source_ref", "camera.gang");
    setField(run.page, "vision.cameras.register", "trigger_entities", " binary_sensor.a,  event.b binary_sensor.c ");
    setField(run.page, "vision.cameras.register", "zone_kind", "home");
    setField(run.page, "vision.cameras.register", "route_policy", "local_only");
    submitForm(run.page, "vision.cameras.register");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: false, lockdownShown: false });
    expect(dialogState(run.page).summary).toContain("Utløsere (Home Assistant): binary_sensor.a, event.b, binary_sensor.c");
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.cameras.register", "Utført");
    const [body] = sent(run, "/vision/cameras/register");
    expect(business(body ?? {})).toEqual(["label", "route_policy", "source_ref", "source_type", "trigger_entities", "zone_kind"]);
    expect(body?.["trigger_entities"]).toEqual(["binary_sensor.a", "event.b", "binary_sensor.c"]);
  });

  it("ugyldige verdier stoppes før noe sendes: for mange utløsere, for lang utløser, uleselig tall, manglende påkrevd felt", async () => {
    const run = await bootB("#vision");
    const before = run.server.writes.length;
    submitForm(run.page, "vision.cameras.register");
    expect(messageOf(run.page, "vision.cameras.register")).toContain("er påkrevd");
    setField(run.page, "vision.cameras.register", "label", "Gang");
    setField(run.page, "vision.cameras.register", "source_type", "home_assistant");
    setField(run.page, "vision.cameras.register", "source_ref", "camera.gang");
    setField(run.page, "vision.cameras.register", "zone_kind", "home");
    setField(run.page, "vision.cameras.register", "route_policy", "discard");
    setField(run.page, "vision.cameras.register", "trigger_entities", Array.from({ length: 9 }, (_, i) => `event.e${i}`).join(" "));
    submitForm(run.page, "vision.cameras.register");
    expect(messageOf(run.page, "vision.cameras.register")).toContain("høyst 8 verdier");
    setField(run.page, "vision.cameras.register", "trigger_entities", `event.${"x".repeat(200)}`);
    submitForm(run.page, "vision.cameras.register");
    expect(messageOf(run.page, "vision.cameras.register")).toContain("for lang");
    setField(run.page, "vision.cameras.register", "trigger_entities", "");
    (byId(run.page, "f-vision-cameras-register-cooldown_seconds") as unknown as { validity: unknown }).validity = { badInput: true };
    submitForm(run.page, "vision.cameras.register");
    expect(messageOf(run.page, "vision.cameras.register")).toContain("må være et heltall");
    await sleep(20);
    expect(dialogOpen(run.page)).toBe(false);
    expect(run.server.writes.length).toBe(before);
  });
});

describe("syn: endre, fjerne og be om bilde fra raden", () => {
  it("«Endre» viser raden og forhåndsutfylte verdier; uten endring sendes ingenting, med endring kun det som er endret", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.cameras.update", "cam-1");
    expect(fieldValue(run.page, "vision.cameras.update", "label")).toBe("Kamera 1");
    expect(fieldValue(run.page, "vision.cameras.update", "trigger_entities")).toBe("binary_sensor.inngang");
    expect(fieldValue(run.page, "vision.cameras.update", "cooldown_seconds")).toBe("30");
    submitForm(run.page, "vision.cameras.update");
    expect(messageOf(run.page, "vision.cameras.update")).toBe("Ingen endringer å sende.");
    expect(dialogOpen(run.page)).toBe(false);
    setField(run.page, "vision.cameras.update", "label", "Stua 2");
    submitForm(run.page, "vision.cameras.update");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: false });
    expect(dialogState(run.page).summary.some((line) => line.startsWith("Navn: Kamera 1"))).toBe(true);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.cameras.update", "Utført");
    const [body] = sent(run, "/vision/cameras/update");
    expect(business(body ?? {})).toEqual(["camera_id", "label"]);
    expect(body).toMatchObject({ camera_id: "cam-1", label: "Stua 2" });
    // Skjemaet lukkes etter en vellykket endring.
    expect(run.page.byId("rowform-vision-cameras-update").children).toHaveLength(0);
  });

  it("tømt utløserliste og avslått kamera sendes som `[]` og `false`", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.cameras.update", "cam-1");
    setField(run.page, "vision.cameras.update", "trigger_entities", "");
    setField(run.page, "vision.cameras.update", "enabled", "false");
    submitForm(run.page, "vision.cameras.update");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.cameras.update", "Utført");
    const [body] = sent(run, "/vision/cameras/update");
    expect(body?.["trigger_entities"]).toEqual([]);
    expect(body?.["enabled"]).toBe(false);
    expect(business(body ?? {})).toEqual(["camera_id", "enabled", "trigger_entities"]);
  });

  it("«Fjern» krever skrevet kamera-id, viser raden og sender bekreftelsen; feil tekst slipper ikke gjennom; avbryt sender ingenting", async () => {
    const run = await bootB("#vision");
    clickRow(run.page, "vision.cameras.remove", "cam-1");
    await waitDialog(run.page);
    const state = dialogState(run.page);
    expect(state).toMatchObject({ typedShown: true, okDisabled: true, cls: "klasse D", reversible: "kan IKKE angres" });
    expect(state.typedLabel).toContain("cam-1");
    expect(state.summary).toContain("Navn: Kamera 1");
    expect(state.summary).toContain("Kamera-id: cam-1");
    answerDialog(run.page, "cancel");
    await settled(run.page, "vision.cameras.remove", "Avbrutt");
    expect(sent(run, "/vision/cameras/remove")).toEqual([]);
    clickRow(run.page, "vision.cameras.remove", "cam-1");
    await waitDialog(run.page);
    byId(run.page, "confirm-typed").value = "cam-2";
    byId(run.page, "confirm-typed").dispatch("input");
    expect(byId(run.page, "confirm-ok").disabled).toBe(true);
    answerDialog(run.page, "ok", "cam-1");
    await settled(run.page, "vision.cameras.remove", "Utført");
    expect(sent(run, "/vision/cameras/remove")).toHaveLength(1);
    expect(sent(run, "/vision/cameras/remove")[0]).toMatchObject({ camera_id: "cam-1", confirm: true, confirm_camera_id: "cam-1" });
    await run.page.waitFor(() => !resultText(run.page, "vision.cameras.list").includes("Kamera 1"), "listen er oppdatert");
  });

  it("«Be om bilde»: skjema med valgfri levetid, dialog, og en NY idempotensnøkkel for hvert trykk (aldri gjenbrukt)", async () => {
    const run = await bootB("#vision");
    for (let attempt = 0; attempt < 2; attempt++) {
      await openForm(run, "vision.capture.request", "cam-2");
      submitForm(run.page, "vision.capture.request");
      await waitDialog(run.page);
      expect(dialogState(run.page)).toMatchObject({ typedShown: false, reversible: "kan IKKE angres" });
      answerDialog(run.page, "ok");
      await run.page.waitFor(() => sent(run, "/vision/capture/request").length === attempt + 1, "forespørsel sendt");
      await settled(run.page, "vision.capture.request", "Utført");
    }
    const [first, second] = sent(run, "/vision/capture/request");
    expect(business(first ?? {})).toEqual(["camera_id", "idempotency_key"]);
    expect(String(first?.["idempotency_key"])).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(second?.["idempotency_key"]).not.toBe(first?.["idempotency_key"]);
    await openForm(run, "vision.capture.request", "cam-2");
    setField(run.page, "vision.capture.request", "ttl_seconds", "120");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await run.page.waitFor(() => sent(run, "/vision/capture/request").length === 3, "tredje forespørsel");
    expect(sent(run, "/vision/capture/request")[2]?.["ttl_seconds"]).toBe(120);
  });

  it("dobbelttrykk gir én dialog og én forespørsel", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.capture.request", "cam-2");
    submitForm(run.page, "vision.capture.request");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    submitForm(run.page, "vision.capture.request");
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.capture.request", "Utført");
    await sleep(30);
    expect(dialogOpen(run.page)).toBe(false);
    expect(sent(run, "/vision/capture/request")).toHaveLength(1);
  });

  it("tapt svar på opptaksforespørselen: «utfall ukjent», låst, med forklaringen (aldri sendt på nytt av siden)", async () => {
    const run = await bootB("#vision", { override: (call) => (call.path === "/vision/capture/request" ? { networkError: true } : undefined) });
    await openForm(run, "vision.capture.request", "cam-2");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.capture.request", "Utfall ukjent");
    expect(messageOf(run.page, "vision.capture.request")).toContain("Forespørselen kan være opprettet");
    expect(messageOf(run.page, "vision.capture.request")).not.toContain("Uavklarte handlinger");
    expect(run.page.fetchCalls.filter((c) => c.path === "/vision/capture/request")).toHaveLength(1);
    expect(buttonsFor(run.page, "vision.capture.request").every((b) => b.disabled)).toBe(true);
  });
});

describe("syn: avslåtte opptak forklares", () => {
  it.each([
    ["camera_not_found", 404, "Kameraet finnes ikke"],
    ["camera_disabled", 409, "Kameraet er slått av. Slå det på med «Endre»"],
    ["camera_not_iphone", 409, "Bare iPhone-kameraer kan be om bilde."],
    ["camera_policy_discard", 409, "Kameraets policy forkaster bilder."],
    ["too_many_pending", 429, "Det venter allerede 3 forespørsler for dette kameraet."]
  ])("%s (%i): flatens egen forklaring, ett kall", async (code, status, text) => {
    const run = await bootB("#vision", { override: (call) => (call.path === "/vision/capture/request" ? { status, body: { error: "vision_capture", code, request_id: "req-1" } } : undefined) });
    await openForm(run, "vision.capture.request", "cam-2");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.capture.request", text);
    expect(messageOf(run.page, "vision.capture.request")).toContain("Ingenting er utført");
    expect(run.page.fetchCalls.filter((c) => c.path === "/vision/capture/request")).toHaveLength(1);
  });
});

describe("syn: oppbevaring", () => {
  it("forlenging: vanlig dialog, begge felt (tomt bildevindu = null), uten bekreftelsesfelt", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.retention.set", "home");
    expect(fieldValue(run.page, "vision.retention.set", "retention_days")).toBe("30");
    expect(fieldValue(run.page, "vision.retention.set", "snapshot_retention_days")).toBe("");
    setField(run.page, "vision.retention.set", "retention_days", "60");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: false });
    expect(dialogState(run.page).summary).toContain("Bilder (døgn): standard (tomt felt)");
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.retention.set", "Utført");
    expect(sent(run, "/vision/retention/set")).toHaveLength(1);
    const [body] = sent(run, "/vision/retention/set");
    expect(business(body ?? {})).toEqual(["expected_retention_days", "expected_snapshot_retention_days", "retention_days", "snapshot_retention_days"]);
    expect(body).toMatchObject({ retention_days: 60, snapshot_retention_days: null, expected_retention_days: 30, expected_snapshot_retention_days: null });
  });

  it("forkorting: serverens 409 gir en NY dialog der rommet må skrives, med hva som blir berørt; deretter sendes bekreftelsen", async () => {
    const run = await bootB("#vision", { derived: true });
    await openForm(run, "vision.retention.set", "home");
    setField(run.page, "vision.retention.set", "retention_days", "7");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await run.page.waitFor(() => dialogOpen(run.page) && dialogState(run.page).typedShown, "skrevet bekreftelse etter 409");
    const state = dialogState(run.page);
    expect(state.typedLabel).toContain("home");
    expect(state.desc).toContain("Serveren krever skrevet bekreftelse");
    expect(state.desc).toContain("Blir kortere: hendelser og inventar.");
    expect(state.desc).toContain("Kan også slette eksisterende: avledede kamera-situasjoner, også åpne og sikkerhetsvarsler.");
    expect(sent(run, "/vision/retention/set")).toHaveLength(1);
    expect(sent(run, "/vision/retention/set")[0]).not.toHaveProperty("confirm");
    answerDialog(run.page, "ok", "home");
    await settled(run.page, "vision.retention.set", "Utført");
    const bodies = sent(run, "/vision/retention/set");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ retention_days: 7, confirm: true, confirm_memory_space: "home" });
    expect(run.server.retention.retention_days).toBe(7);
  });

  it("forkorting avbrutt i den skrevne dialogen: ingenting mer sendes", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.retention.set", "home");
    setField(run.page, "vision.retention.set", "retention_days", "5");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await run.page.waitFor(() => dialogOpen(run.page) && dialogState(run.page).typedShown, "skrevet bekreftelse");
    answerDialog(run.page, "cancel");
    await settled(run.page, "vision.retention.set", "Avbrutt");
    // Ett kall ER sendt og avvist: meldingen sier ikke «ingenting er sendt», men at ingenting er endret.
    expect(messageOf(run.page, "vision.retention.set")).toContain("ingenting er endret");
    expect(messageOf(run.page, "vision.retention.set")).not.toContain("ingenting er sendt");
    expect(sent(run, "/vision/retention/set")).toHaveLength(1);
    expect(run.server.retention.retention_days).toBe(30);
  });

  it("avbrutt i den første dialogen: ingenting er sendt", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.retention.set", "home");
    setField(run.page, "vision.retention.set", "retention_days", "5");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "cancel");
    await settled(run.page, "vision.retention.set", "Avbrutt: ingenting er sendt.");
    expect(sent(run, "/vision/retention/set")).toHaveLength(0);
  });

  /** Lesingen er hentet på nytt etter avslaget: knappen er tegnet og åpen igjen. */
  const redrawn = (run: UiBRun, actionId: string, rowId: string): Promise<void> => run.page.waitFor(() => rowButton(run.page, actionId, rowId)?.disabled === false, "raden er tegnet på nytt");

  it("WP-LEDGERH1: en annen enhet endrer vinduene mens skjemaet står åpent: 409 gir «verdiene er endret», ingenting skrives, skjemaet lukkes, lesingen hentes på nytt og neste forsøk sender de NYE verdiene", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.retention.set", "home");
    run.server.retention = { retention_days: 90, snapshot_retention_days: 14, configured: true };
    setField(run.page, "vision.retention.set", "retention_days", "60");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.retention.set", "Verdiene er endret");
    expect(messageOf(run.page, "vision.retention.set")).toContain("Ingenting er utført");
    expect(sent(run, "/vision/retention/set")).toHaveLength(1);
    expect(sent(run, "/vision/retention/set")[0]).toMatchObject({ retention_days: 60, expected_retention_days: 30, expected_snapshot_retention_days: null });
    expect(run.server.retention).toEqual({ retention_days: 90, snapshot_retention_days: 14, configured: true });
    await redrawn(run, "vision.retention.set", "home");
    expect(run.page.document.getElementById("form-vision-retention-set")).toBeNull(); // skjemaet med de gamle verdiene er borte
    await openForm(run, "vision.retention.set", "home");
    expect(fieldValue(run.page, "vision.retention.set", "retention_days")).toBe("90");
    expect(fieldValue(run.page, "vision.retention.set", "snapshot_retention_days")).toBe("14");
    setField(run.page, "vision.retention.set", "retention_days", "120");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await settled(run.page, "vision.retention.set", "Utført");
    expect(sent(run, "/vision/retention/set")[1]).toMatchObject({ retention_days: 120, expected_retention_days: 90, expected_snapshot_retention_days: 14 });
    expect(run.server.retention.retention_days).toBe(120);
  });

  it("WP-LEDGERH1: endres vinduene mens den skrevne dialogen (forkorting) står, avvises også det andre kallet: de samme forventede verdiene sendes i begge", async () => {
    const run = await bootB("#vision");
    await openForm(run, "vision.retention.set", "home");
    setField(run.page, "vision.retention.set", "retention_days", "7");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    answerDialog(run.page, "ok");
    await run.page.waitFor(() => dialogOpen(run.page) && dialogState(run.page).typedShown, "skrevet bekreftelse");
    run.server.retention = { retention_days: 14, snapshot_retention_days: null, configured: true };
    answerDialog(run.page, "ok", "home");
    await settled(run.page, "vision.retention.set", "Verdiene er endret");
    const bodies = sent(run, "/vision/retention/set");
    expect(bodies).toHaveLength(2);
    expect(bodies.map((b) => [b["expected_retention_days"], b["expected_snapshot_retention_days"]])).toEqual([[30, null], [30, null]]);
    expect(run.server.retention.retention_days).toBe(14); // ingen forkorting ble utført
  });
});

describe("syn: lesinger", () => {
  it("«sist sett» sender søket og viser svaret som ubetrodd (sitert); inventar kan filtreres på rom", async () => {
    const run = await bootB("#vision");
    setField(run.page, "vision.last_seen", "query", "nøkler");
    submitForm(run.page, "vision.last_seen");
    await run.page.waitFor(() => resultText(run.page, "vision.last_seen").includes("kun kamerahendelser"), "svaret vises");
    expect(byId(run.page, "res-vision-last_seen").children.some((c) => c.className === "quoted")).toBe(true);
    expect(resultText(run.page, "vision.last_seen")).toContain("Ubetrodd data");
    expect(run.page.fetchCalls.filter((c) => c.path === "/vision/last-seen").at(-1)?.body["query"]).toBe("nøkler");
    setField(run.page, "vision.inventory", "room_id", "rom-7");
    submitForm(run.page, "vision.inventory");
    await run.page.waitFor(() => run.page.fetchCalls.filter((c) => c.path === "/vision/inventory").at(-1)?.body["room_id"] === "rom-7", "inventar for rommet");
  });
});

describe("ledger: kø og avgjørelse", () => {
  it("køen viser radene (ubetrodd), «Avgjør» kun for rader med nøkkel, og sier fra når listen er kuttet", async () => {
    const run = await bootB("#ledger", { entries: [ledgerEntry("k-1"), ledgerEntry("", { tool_id: "rt_d" })], override: (call) => (call.path === "/tool-ledger/queue" ? { body: { ok: true, data: { total: 9, entries: [ledgerEntry("k-1"), ledgerEntry("", { tool_id: "rt_d" }), ledgerEntry("k-3", { idempotency_key: undefined })] } } } : undefined) });
    expect(resultText(run.page, "ledger.queue")).toContain("rt_c");
    expect(resultText(run.page, "ledger.queue")).toContain("Viser 3 av 9 rader");
    expect(buttonsFor(run.page, "ledger.resolve")).toHaveLength(1);
    expect(rowButton(run.page, "ledger.resolve", "k-1")).toBeDefined();
    expect(byId(run.page, "res-ledger-queue").children.some((c) => c.className === "quoted")).toBe(true);
    expect(resultText(run.page, "ledger.queue")).toContain("Ubetrodd data");
  });

  it("avgjørelsen: ingen standardverdier, avkrysningen må settes selv, skrevet verktøy.handling.nøkkelslutt, og RADENS nøkkel sendes (ingen ny nøkkel, ingen bekreftelsesfelt)", async () => {
    const run = await bootB("#ledger");
    await openForm(run, "ledger.resolve", "k-1");
    expect(fieldValue(run.page, "ledger.resolve", "resolution")).toBe("");
    expect(byId(run.page, "f-ledger-resolve-provider_checked").checked).toBe(false);
    submitForm(run.page, "ledger.resolve");
    expect(messageOf(run.page, "ledger.resolve")).toContain("Utfall hos leverandøren");
    setField(run.page, "ledger.resolve", "resolution", "not_executed");
    submitForm(run.page, "ledger.resolve");
    expect(messageOf(run.page, "ledger.resolve")).toContain("Kryss av");
    await sleep(20);
    expect(dialogOpen(run.page)).toBe(false);
    byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
    setField(run.page, "ledger.resolve", "note", "sjekket i portalen");
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    const state = dialogState(run.page);
    expect(state).toMatchObject({ typedShown: true, okDisabled: true, cls: "klasse D", reversible: "kan IKKE angres" });
    expect(state.typedLabel).toBe("Skriv «rt_c.mutate.k1» for å bekrefte");
    expect(state.summary).toContain("Verktøy: rt_c");
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
    await settled(run.page, "ledger.resolve", "Utført");
    const [body] = sent(run, "/tool-ledger/resolve");
    expect(business(body ?? {})).toEqual(["idempotency_key", "note", "provider_checked", "resolution", "state_tag"]);
    expect(body).toMatchObject({ idempotency_key: "k-1", resolution: "not_executed", provider_checked: true, note: "sjekket i portalen", state_tag: ledgerTag("k-1") });
    await run.page.waitFor(() => resultText(run.page, "ledger.queue").includes("Ingen uavklarte"), "køen er oppdatert");
    expect(sent(run, "/tool-ledger/resolve")).toHaveLength(1);
  });

  it("to like uavklarte rader gir ulike bekreftelser: alle radens kolonner vises og den skrevne frasen peker på raden", async () => {
    const rows = [
      ledgerEntry("kall-0001-aaaa1111", { external_id: "ref-forste", executed_at: "2026-12-01T08:00:00.000Z", age_minutes: 1500 }),
      ledgerEntry("kall-0001-bbbb2222", { external_id: "ref-andre", executed_at: "2026-12-02T09:00:00.000Z", age_minutes: 60 })
    ];
    const run = await bootB("#ledger", { entries: rows });
    const dialogFor = async (key: string): Promise<ReturnType<typeof dialogState>> => {
      await openForm(run, "ledger.resolve", key);
      setField(run.page, "ledger.resolve", "resolution", "not_executed");
      byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
      submitForm(run.page, "ledger.resolve");
      await waitDialog(run.page);
      return dialogState(run.page);
    };
    const first = await dialogFor("kall-0001-aaaa1111");
    answerDialog(run.page, "cancel");
    await settled(run.page, "ledger.resolve", "Avbrutt");
    const second = await dialogFor("kall-0001-bbbb2222");
    expect(first.typedLabel).toBe("Skriv «rt_c.mutate.aaaa1111» for å bekrefte");
    expect(second.typedLabel).toBe("Skriv «rt_c.mutate.bbbb2222» for å bekrefte");
    const lines = (state: typeof first): string => state.summary.join("\n");
    for (const part of ["ref-forste", "2026-12-01T08:00:00.000Z", "1500", "kall-0001-aaaa1111"]) {
      expect(lines(first), part).toContain(part);
      expect(lines(second), part).not.toContain(part);
    }
    for (const part of ["ref-andre", "2026-12-02T09:00:00.000Z", "kall-0001-bbbb2222"]) expect(lines(second), part).toContain(part);
    for (const label of ["Leverandørreferanse", "Utført", "Alder (min)", "Nøkkel", "Årsak", "Hva skal sjekkes"]) expect(lines(second), label).toContain(`${label}`);
    // Den ANDRE radens frase åpner ikke for denne raden: ingenting sendes før radens egen er skrevet.
    byId(run.page, "confirm-typed").value = "rt_c.mutate.aaaa1111";
    byId(run.page, "confirm-typed").dispatch("input");
    expect(byId(run.page, "confirm-ok").disabled).toBe(true);
    answerDialog(run.page, "ok", "rt_c.mutate.bbbb2222");
    await settled(run.page, "ledger.resolve", "Utført");
    expect(sent(run, "/tool-ledger/resolve").map((b) => b["idempotency_key"])).toEqual(["kall-0001-bbbb2222"]);
  });

  it("domenefeil fra serveren gir flatens egne tekster; feilen er aldri et nytt forsøk", async () => {
    const answers: FetchAnswer[] = [
      { status: 409, body: { error: "ledger_not_resolvable", ledger_status: "succeeded" } },
      { status: 409, body: { error: "ledger_resolve_too_early" } },
      { status: 404, body: { error: "ledger_entry_not_found" } },
      { status: 409, body: { error: "ledger_concurrent_change" } },
      { status: 409, body: { error: "ledger_state_changed", ledger_status: "unverified" } }
    ];
    const expected = ["statusen har endret seg", "eldre enn ti minutter", "finnes ikke lenger", "endret samtidig", "Raden har endret seg siden du så den"];
    let n = 0;
    const run = await bootB("#ledger", { override: (call) => (call.path === "/tool-ledger/resolve" ? answers[n++] : undefined) });
    for (const text of expected) {
      // Etter et 409 hentes køen på nytt (WP-LEDGERH1): vent til radknappen er tegnet og åpen igjen.
      await run.page.waitFor(() => rowButton(run.page, "ledger.resolve", "k-1")?.disabled === false, "raden er tegnet");
      await openForm(run, "ledger.resolve", "k-1");
      setField(run.page, "ledger.resolve", "resolution", "executed");
      byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
      submitForm(run.page, "ledger.resolve");
      await waitDialog(run.page);
      answerDialog(run.page, "ok", "rt_c.mutate.k1");
      await settled(run.page, "ledger.resolve", text);
      expect(messageOf(run.page, "ledger.resolve")).toContain("Ingenting er utført");
    }
    expect(run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/resolve")).toHaveLength(5);
  });

  it("WP-LEDGERH1: raden er endret på serveren mens dialogen står (re-armert): 409 med flatens tekst, ingenting avgjøres, køen hentes på nytt og neste valg sender den NYE merkelappen", async () => {
    const run = await bootB("#ledger");
    const decide = async (): Promise<void> => {
      await openForm(run, "ledger.resolve", "k-1");
      setField(run.page, "ledger.resolve", "resolution", "executed");
      byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
      submitForm(run.page, "ledger.resolve");
      await waitDialog(run.page);
    };
    await decide();
    run.server.entries = [ledgerEntry("k-1", { state_tag: "f".repeat(32), external_id: "ext-ny" })];
    const reads = run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/queue").length;
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
    await settled(run.page, "ledger.resolve", "Raden har endret seg siden du så den");
    expect(messageOf(run.page, "ledger.resolve")).toContain("Ingenting er utført");
    expect(run.server.entries).toHaveLength(1); // ikke avgjort
    expect(sent(run, "/tool-ledger/resolve").map((b) => b["state_tag"])).toEqual([ledgerTag("k-1")]);
    await run.page.waitFor(() => resultText(run.page, "ledger.queue").includes("ext-ny") && rowButton(run.page, "ledger.resolve", "k-1")?.disabled === false, "køen er hentet på nytt");
    expect(run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/queue").length).toBe(reads + 1);
    expect(run.page.document.getElementById("form-ledger-resolve")).toBeNull();
    await decide();
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
    await settled(run.page, "ledger.resolve", "Utført");
    expect(sent(run, "/tool-ledger/resolve")[1]).toMatchObject({ state_tag: "f".repeat(32) });
  });

  it.each([
    { name: "403 step_up_required", status: 403, error: "step_up_required" },
    { name: "400 malformed_request", status: 400, error: "malformed_request" },
    { name: "404 ledger_entry_not_found", status: 404, error: "ledger_entry_not_found" }
  ])("WP-LEDGERH1: et annet avslag enn 409 ($name) beholder skjemaet og det eieren har skrevet; køen hentes ikke på nytt", async ({ status, error }) => {
    const run = await bootB("#ledger", { override: (call) => (call.path === "/tool-ledger/resolve" ? { status, body: { error, request_id: "req-1" } } : undefined) });
    await openForm(run, "ledger.resolve", "k-1");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
    setField(run.page, "ledger.resolve", "note", "skrevet av eieren");
    const reads = run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/queue").length;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
    await settled(run.page, "ledger.resolve", "Ikke utført");
    await sleep(30);
    expect(run.page.document.getElementById("form-ledger-resolve")).not.toBeNull();
    expect(byId(run.page, "f-ledger-resolve-note").value).toBe("skrevet av eieren");
    expect(run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/queue")).toHaveLength(reads);
  });

  it("WP-LEDGERH1: en rad uten brukbar merkelapp får ingen «Avgjør»-knapp (ingen avgjørelse uten tilstanden eieren så)", async () => {
    const entries = [ledgerEntry("k-ok"), ledgerEntry("k-uten", { state_tag: undefined }), ledgerEntry("k-objekt", { state_tag: { a: 1 } }), ledgerEntry("k-lang", { state_tag: "a".repeat(4001) })];
    const run = await bootB("#ledger", { override: (call) => (call.path === "/tool-ledger/queue" ? { body: { ok: true, data: { total: 4, entries } } } : undefined) });
    expect(buttonsFor(run.page, "ledger.resolve").map((b) => b.getAttribute("data-row-id"))).toEqual(["k-ok"]);
  });

  it("tapt svar: «utfall ukjent» viser til køen, ikke til en annen flate", async () => {
    const run = await bootB("#ledger", { override: (call) => (call.path === "/tool-ledger/resolve" ? { status: 502, body: {} } : undefined) });
    await openForm(run, "ledger.resolve", "k-1");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    answerDialog(run.page, "ok", "rt_c.mutate.k1");
    await settled(run.page, "ledger.resolve", "Utfall ukjent");
    expect(messageOf(run.page, "ledger.resolve")).toContain("Oppdater køen");
    expect(run.page.fetchCalls.filter((c) => c.path === "/tool-ledger/resolve")).toHaveLength(1);
  });
});

describe("nødbremsen: hver skriving krever skrevet bekreftelse med riktig tekst", () => {
  it("banner og tekst skiller handlinger som avvises (opptak) fra dem som ikke stoppes; ingen bekreftelsesfelt sendes uten at serveren eller ressursen krever det", async () => {
    const run = await bootB("#vision", { braked: true });
    await run.page.waitFor(() => !byId(run.page, "lockdown").classList.contains("hidden"), "banneret vises");
    // Bannerteksten er statisk markup (den falske DOM-en tar ikke vare på den); innholdet låses mot kilden.
    const banner = /<div id="lockdown"[\s\S]*?<\/div>/.exec(OWNER_SOURCE)?.[0] ?? "";
    expect(banner).toContain("Kill switch er aktiv eller kan ikke leses.");
    expect(banner).toContain("stoppes IKKE av den");
    expect(banner).toContain("avvises av serveren");
    expect(banner).toContain('href="/control"');

    await openForm(run, "vision.capture.request", "cam-2");
    submitForm(run.page, "vision.capture.request");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    expect(dialogState(run.page).lockdownText).toContain("serveren avviser denne handlingen");
    answerDialog(run.page, "ok", "vision.capture.request");
    await settled(run.page, "vision.capture.request", "Stoppet av kill switch");
    expect(sent(run, "/vision/capture/request")[0]).not.toHaveProperty("confirm");

    setField(run.page, "vision.cameras.register", "label", "Gang");
    setField(run.page, "vision.cameras.register", "source_type", "home_assistant");
    setField(run.page, "vision.cameras.register", "source_ref", "camera.gang");
    setField(run.page, "vision.cameras.register", "zone_kind", "home");
    setField(run.page, "vision.cameras.register", "route_policy", "discard");
    submitForm(run.page, "vision.cameras.register");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    expect(dialogState(run.page).lockdownText).toContain("denne handlingen stoppes ikke av den");
    expect(dialogState(run.page).lockdownText).toContain("kill switch er aktiv");
    answerDialog(run.page, "cancel");
    await settled(run.page, "vision.cameras.register", "Avbrutt");
    expect(sent(run, "/vision/cameras/register")).toEqual([]);

    clickRow(run.page, "vision.cameras.remove", "cam-1");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    expect(dialogState(run.page).typedLabel).toContain("cam-1");
    answerDialog(run.page, "ok", "cam-1");
    await settled(run.page, "vision.cameras.remove", "Utført");
    expect(sent(run, "/vision/cameras/remove")[0]).toMatchObject({ confirm: true, confirm_camera_id: "cam-1" });
  });

  it("oppbevaring under bremsen: handlingens id skrives (skrevet nivå), men sendes ALDRI som bekreftelsesfelt (`confirm`/`confirm_memory_space` betyr rommet, ikke handlingen)", async () => {
    const run = await bootB("#vision", { braked: true });
    await openForm(run, "vision.retention.set", "home");
    setField(run.page, "vision.retention.set", "retention_days", "60");
    submitForm(run.page, "vision.retention.set");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true, typedLabel: "Skriv «vision.retention.set» for å bekrefte" });
    answerDialog(run.page, "ok", "vision.retention.set");
    await settled(run.page, "vision.retention.set", "Utført");
    const [body] = sent(run, "/vision/retention/set");
    expect(business(body ?? {})).toEqual(["expected_retention_days", "expected_snapshot_retention_days", "retention_days", "snapshot_retention_days"]);
    expect(run.server.retention.retention_days).toBe(60);
  });

  it("ledger-avgjørelsen under bremsen: fortsatt skrevet, med teksten om at den ikke stoppes", async () => {
    const run = await bootB("#ledger", { braked: true });
    await openForm(run, "ledger.resolve", "k-1");
    setField(run.page, "ledger.resolve", "resolution", "executed");
    byId(run.page, "f-ledger-resolve-provider_checked").checked = true;
    submitForm(run.page, "ledger.resolve");
    await waitDialog(run.page);
    expect(dialogState(run.page)).toMatchObject({ typedShown: true, lockdownShown: true });
    expect(dialogState(run.page).lockdownText).toContain("stoppes ikke av den");
    answerDialog(run.page, "cancel");
    expect(sent(run, "/tool-ledger/resolve")).toEqual([]);
  });
});

describe("radskjemaet tåler at listen oppfriskes", () => {
  it("en ny lesing av kameralisten river ikke bort et åpent endringsskjema", async () => {
    const run = await bootB("#vision", { cameras: [camera(1), phoneCamera(2)], items: [item(1)] });
    await openForm(run, "vision.cameras.update", "cam-1");
    setField(run.page, "vision.cameras.update", "label", "halvferdig");
    const refresh = need(buttonsFor(run.page, "vision.cameras.list")[0], "oppdater-knappen");
    const before = run.page.fetchCalls.filter((c) => c.path === "/vision/cameras/list").length;
    refresh.dispatch("click");
    await run.page.waitFor(() => run.page.fetchCalls.filter((c) => c.path === "/vision/cameras/list").length > before, "ny lesing");
    await run.page.waitFor(() => resultText(run.page, "vision.cameras.list").includes("Kamera 1"), "listen er tegnet igjen");
    expect(fieldValue(run.page, "vision.cameras.update", "label")).toBe("halvferdig");
  });
});
