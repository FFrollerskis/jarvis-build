import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderStaticPage } from "../src/server.ts";
import { runPage, type FetchCall, type FetchRoute } from "./support/fake-dom.ts";

/**
 * WP-SECFIX2 fiksrunde 1 (F1): en enhet kan ikke bytte nøkkel uten eierens billett. Når `/devices/register` svarer 403 `enrollment_ticket_required`, viser kontrollsenteret en handlingsrettet, generell tekst (hent en innrullerings-billett
 * fra eieren og åpne siden med `?enroll=`), og ingenting nullstilles: nøkkelen i IndexedDB, enhets-id og siden selv er urørt, og et nytt forsøk med en billett virker. Atferden kjøres i den ekte siden (vm med falsk nettleser).
 */
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const SOURCE = readFileSync(`${WEB_DIR}control.html`, "utf8");
const SERVED = renderStaticPage(SOURCE, "TESTNONCE", { tenant_id: "tenant-enrmsg", person_id: "person-enrmsg" });

const TICKET_REQUIRED = { status: 403, body: { ok: false, reason: "enrollment_ticket_required" } };

function routeWith(registerAnswer: () => { status?: number; body: unknown }): FetchRoute {
  return (call: FetchCall) => {
    if (call.path === "/devices/register") return registerAnswer();
    if (call.path === "/devices/challenge") return { body: { challenge: "utfordring-1" } };
    if (call.path === "/session/authorize") return { status: 403, body: { ok: false, reason: "unknown_device" } };
    return undefined;
  };
}

const registerCalls = (page: ReturnType<typeof runPage>): FetchCall[] => page.fetchCalls.filter((c) => c.path === "/devices/register");

describe("control.html: 403 enrollment_ticket_required gir en handlingsrettet melding og nullstiller ingenting", () => {
  it("auto-innrulling (?enroll=) som avvises: meldingen sier at eieren må gi en billett og at siden åpnes med ?enroll=, uten den tekniske årsakskoden", async () => {
    const page = runPage(SERVED, routeWith(() => TICKET_REQUIRED), { search: "?enroll=enr_syntetisk" });
    await page.waitFor(() => page.byId("status").history.some((t) => t.startsWith("Innrullering feilet:")), "innrullingen ble avvist og meldingen vist");
    const shown = page.byId("status").history.filter((t) => t.startsWith("Innrullering feilet:"));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("billett fra eieren");
    expect(shown[0]).toContain("innrullerings-billett");
    expect(shown[0]).toContain("?enroll=");
    // Ingen rå årsakskode som eneste forklaring.
    expect(page.byId("status").history.join("\n")).not.toContain("devices/register: enrollment_ticket_required");
    expect(registerCalls(page)).toHaveLength(1);
  });

  it("ingenting nullstilles: nøkkelen i IndexedDB (samme offentlige nøkkel som ble sendt), enhets-id og localStorage er urørt, og siden bruker aldri en annen rute", async () => {
    const page = runPage(SERVED, routeWith(() => TICKET_REQUIRED), { search: "?enroll=enr_syntetisk" });
    await page.waitFor(() => page.byId("status").history.some((t) => t.startsWith("Innrullering feilet:")), "meldingen vist");
    const sent = (registerCalls(page)[0]?.body["device"] as { device_id: string; public_key_pem: string });
    const record = page.idb.record();
    expect(record?.["publicKeyPem"]).toBe(sent.public_key_pem);
    expect((record?.["privateKey"] as { extractable?: boolean }).extractable).toBe(false);
    expect([...page.storage.keys()]).toEqual(["jarvis.deviceid"]);
    expect(page.storage.get("jarvis.deviceid")).toBe(sent.device_id);
    // Ingen innlogging ble forsøkt som om innrullingen hadde lykkes, og ingen kontrollrute ble kalt.
    expect(page.fetchCalls.filter((c) => c.path.startsWith("/control")).length).toBe(0);
  });

  it("siden stopper ikke: et nytt forsøk fra skjemaet med en ny billett sendes (andre kall mot /devices/register), og en annen årsak vises med den tekniske koden som før", async () => {
    let calls = 0;
    const page = runPage(SERVED, routeWith(() => { calls += 1; return calls === 1 ? TICKET_REQUIRED : { status: 403, body: { ok: false, reason: "enrollment_ticket_invalid" } }; }), { search: "?enroll=enr_syntetisk" });
    await page.waitFor(() => page.byId("status").history.some((t) => t.startsWith("Innrullering feilet:")), "første avslag vist");
    page.byId("enroll-ticket").value = "enr_syntetisk_to";
    page.byId("enroll-form").dispatch("submit");
    await page.waitFor(() => registerCalls(page).length === 2, "nytt forsøk sendt");
    expect(registerCalls(page)[1]?.body["enrollment"]).toEqual({ kind: "enrollment_ticket", ticket: "enr_syntetisk_to" });
    await page.waitFor(() => page.byId("status").history.some((t) => t === "Innrullering feilet: devices/register: enrollment_ticket_invalid"), "annen årsak vises uendret");
    // Nøkkelen er fortsatt den samme etter begge avslagene.
    const keys = registerCalls(page).map((c) => (c.body["device"] as { public_key_pem: string }).public_key_pem);
    expect(new Set(keys).size).toBe(1);
  });
});

describe("de andre sidene som innrullerer med billett viser samme melding (kildekontroll, sekundær: atferden er bevist for kontrollsenteret og i ekte Chromium)", () => {
  const MESSAGE = 'body.reason === "enrollment_ticket_required" ? "denne enheten trenger en billett fra eieren. Hent en innrullerings-billett fra eieren og åpne siden med ?enroll=billetten."';
  for (const file of ["control.html", "index.html", "dashboard.html", "voice.html", "owner.html"]) {
    it(`${file}: avviser med den handlingsrettede teksten for enrollment_ticket_required`, () => {
      expect(readFileSync(`${WEB_DIR}${file}`, "utf8")).toContain(MESSAGE);
    });
  }
});
