import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildDeviceProofMessage } from "@jarvis/contracts";
import { renderStaticPage } from "../src/server.ts";
import { runPage, type FetchCall, type FetchRoute } from "./support/fake-dom.ts";

/**
 * WP-SECFIX2 (fiksrunde 1, F8): hvilket FORMÅL hver side ber om, bevist ved ATFERD uten nettleserbinær. Sidens ekte, servede script (med de delte nøkkelskriptene satt inn av `renderStaticPage`) kjøres mot en falsk nettleser
 * (`support/fake-dom.ts`: falsk DOM, falsk IndexedDB, ekte WebCrypto Ed25519), og vi leser hva siden faktisk sender til `/devices/challenge` og hva den signerer. Den ekte nettleseren (Chromium) bevises i
 * `secfix2-device-key-browser.test.ts` (verden 4); denne filen kjører også der Chromium mangler (CI-bildet har ingen), og den fanger det en ren tekstvakt ikke ser: en side som glemmer formålet, ber om feil formål, eller mister de
 * delte skriptene.
 *   chat (`index.html`), oversikt (`dashboard.html`) og kontrollsenter (`control.html`) ber om `session`; kommandoskallet (`command.html`) har ingen identitetslogikk og ingen nøkkelskript.
 *   Signaturen er over den domeneskilte meldingen for formålet siden ba om (aldri den rå challengen), og kan ikke brukes for et annet formål.
 */
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const OWNER = { tenant_id: "tenant-purposes", person_id: "person-purposes" };
const served = (file: string): string => renderStaticPage(readFileSync(`${WEB_DIR}${file}`, "utf8"), "TESTNONCE", OWNER);

const CHALLENGE = "utfordring-for-test-0001";
const PLACEHOLDER = "<!--JARVIS_DEVICE_KEY_SCRIPT-->";

/** Svarer på utfordring (med den oppgitte teksten), avviser innlogging som «ukjent enhet» (siden stopper da pent), og lar alt annet være 404. */
function route(): FetchRoute {
  return (call: FetchCall) => {
    if (call.path === "/devices/challenge") return { body: { challenge: CHALLENGE } };
    if (call.path === "/session/authorize") return { status: 403, body: { ok: false, reason: "unknown_device" } };
    return undefined;
  };
}

const challengeCalls = (page: ReturnType<typeof runPage>): FetchCall[] => page.fetchCalls.filter((c) => c.path === "/devices/challenge");
const authorizeCalls = (page: ReturnType<typeof runPage>): FetchCall[] => page.fetchCalls.filter((c) => c.path === "/session/authorize");

const PAGES = [
  { file: "index.html", name: "chat (index.html)" },
  { file: "dashboard.html", name: "oversikt (dashboard.html)" },
  { file: "control.html", name: "kontrollsenter (control.html)" },
  { file: "owner.html", name: "eierflaten (owner.html, WP-UI1)" }
] as const;

describe("sidene som logger inn ber om formålet `session` og signerer akkurat den meldingen", () => {
  for (const { file, name } of PAGES) {
    it(`${name}: utfordringen ber om \`session\` for sidens egen enhets-id, og beviset sendes til /session/authorize`, async () => {
      const page = runPage(served(file), route());
      await page.waitFor(() => authorizeCalls(page).length > 0, `${file}: innlogging forsøkt`);
      const challenges = challengeCalls(page);
      expect(challenges.length, file).toBeGreaterThan(0);
      // Oversikten henter flere ting på en gang og ber om en utfordring per kall: ALLE ber om samme formål for sidens egen enhets-id.
      for (const call of challenges) expect(call.body, file).toEqual({ device_id: page.storage.get("jarvis.deviceid"), purpose: "session" });
      expect(page.storage.get("jarvis.deviceid"), file).toBeTruthy();
      const proof = (authorizeCalls(page)[0]?.body["device_proof"]) as { challenge: string; signature: string };
      expect(proof.challenge).toBe(CHALLENGE);
      expect(proof.signature.length).toBeGreaterThan(40);
      expect(authorizeCalls(page)[0]?.body["device_id"]).toBe(page.storage.get("jarvis.deviceid"));
    });

    it(`${name}: signaturen er over den domeneskilte meldingen for \`session\` (verifisert mot sidens egen offentlige nøkkel), og er ugyldig for de andre formålene og for den rå challengen`, async () => {
      const page = runPage(served(file), route());
      await page.waitFor(() => authorizeCalls(page).length > 0, `${file}: innlogging forsøkt`);
      const proof = (authorizeCalls(page)[0]?.body["device_proof"]) as { challenge: string; signature: string };
      const record = page.idb.record() as { publicKey: webcrypto.CryptoKey; privateKey: { extractable: boolean } };
      expect(record.privateKey.extractable, "nøkkelen i siden er ikke-eksporterbar").toBe(false);
      const verifies = async (message: string): Promise<boolean> =>
        webcrypto.subtle.verify({ name: "Ed25519" }, record.publicKey, Buffer.from(proof.signature, "base64"), new TextEncoder().encode(message));
      expect(await verifies(buildDeviceProofMessage({ purpose: "session", challenge: CHALLENGE }))).toBe(true);
      expect(await verifies(buildDeviceProofMessage({ purpose: "voice_session", challenge: CHALLENGE }))).toBe(false);
      expect(await verifies(CHALLENGE)).toBe(false);
    });
  }
});

/** En falsk WebSocket for talesiden: husker adressen og alt som sendes, og lar testen åpne forbindelsen. */
function fakeSocketGlobals(): { sockets: Array<{ url: string; sent: string[]; open(): void }>; globals: Record<string, unknown> } {
  const sockets: Array<{ url: string; sent: string[]; open(): void }> = [];
  class FakeSocket {
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
    constructor(readonly url: string) { sockets.push({ url, sent: this.sent, open: () => { for (const fn of this.listeners.get("open") ?? []) fn({}); } }); }
    addEventListener(type: string, fn: (event: unknown) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    send(data: string): void { this.sent.push(data); }
    close(): void { for (const fn of this.listeners.get("close") ?? []) fn({}); }
  }
  const globals = {
    WebSocket: FakeSocket,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } }
  };
  return { sockets, globals };
}

describe("taleflaten (voice.html) ber om formålet `voice_session`, aldri `session`", () => {
  it("«Start samtale»: utfordringen ber om `voice_session` for sidens enhets-id, og beviset følger start-meldingen til gatewayen", async () => {
    const { sockets, globals } = fakeSocketGlobals();
    const page = runPage(served("voice.html"), route(), { globals });
    // Siden ber ikke om noe ved lasting: beviset hentes først når samtalen startes.
    expect(challengeCalls(page)).toHaveLength(0);
    page.byId("big-btn").dispatch("click");
    await page.waitFor(() => sockets.length > 0, "talesiden åpnet en forbindelse til gatewayen");
    const challenges = challengeCalls(page);
    expect(challenges).toHaveLength(1);
    expect(challenges[0]?.body).toEqual({ device_id: page.storage.get("jarvis.deviceid"), purpose: "voice_session" });
    sockets[0]?.open();
    const start = (sockets[0]?.sent ?? []).map((s) => JSON.parse(s) as Record<string, unknown>).find((m) => m["type"] === "start");
    expect(start, "start-meldingen ble sendt").toBeDefined();
    expect(start?.["identity"]).toMatchObject({ person_id: OWNER.person_id, tenant_id: OWNER.tenant_id, device_id: page.storage.get("jarvis.deviceid") });
    const proof = start?.["device_proof"] as { challenge: string; signature: string };
    expect(proof.challenge).toBe(CHALLENGE);
    const record = page.idb.record() as { publicKey: webcrypto.CryptoKey };
    const verifies = async (message: string): Promise<boolean> =>
      webcrypto.subtle.verify({ name: "Ed25519" }, record.publicKey, Buffer.from(proof.signature, "base64"), new TextEncoder().encode(message));
    expect(await verifies(buildDeviceProofMessage({ purpose: "voice_session", challenge: CHALLENGE }))).toBe(true);
    expect(await verifies(buildDeviceProofMessage({ purpose: "session", challenge: CHALLENGE }))).toBe(false);
    expect(await verifies(CHALLENGE)).toBe(false);
  });
});

describe("de servede sidene: hvem som har de delte nøkkelskriptene", () => {
  const HAS = (html: string): boolean => /const JarvisDeviceKey\s*=/.test(html) && /const JarvisDeviceProof\s*=/.test(html);
  it("chat, oversikt, kontrollsenter, tale og eierflaten har begge skriptene nøyaktig én gang, og plassholderen er borte", () => {
    for (const file of ["index.html", "dashboard.html", "control.html", "voice.html", "owner.html"]) {
      const html = served(file);
      expect(HAS(html), file).toBe(true);
      expect((html.match(/const JarvisDeviceKey\s*=/g) ?? []).length, file).toBe(1);
      expect((html.match(/const JarvisDeviceProof\s*=/g) ?? []).length, file).toBe(1);
      expect(html, file).not.toContain(PLACEHOLDER);
    }
  });
  it("kommandoskallet har verken nøkkelskript, plassholder eller kall mot nøkkelen (det leser aldri nøkkelen)", () => {
    const html = served("command.html");
    expect(html).not.toContain("JarvisDeviceKey");
    expect(html).not.toContain("JarvisDeviceProof");
    expect(html).not.toContain(PLACEHOLDER);
    expect(readFileSync(`${WEB_DIR}command.html`, "utf8")).not.toContain(PLACEHOLDER);
  });
  it("kildefilene: plassholderen står i de fem sidene som bærer nøkkelen (WP-UI1: også owner.html), nøyaktig én gang hver", () => {
    for (const file of ["index.html", "dashboard.html", "control.html", "voice.html", "owner.html"]) {
      expect((readFileSync(`${WEB_DIR}${file}`, "utf8").split(PLACEHOLDER).length - 1), file).toBe(1);
    }
  });
});
