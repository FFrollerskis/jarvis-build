import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX32: et bekreftet kall med tidsavbrudd er utfall ukjent på kortet (serveren merker svaret med `outcome_unconfirmed`), aldri «stoppet» eller «Feil: 409». De ekte funksjonene hentes ut av HTML-kilden og kjøres i en
 * vm mot en liten fake (samme metode som `wpmc7b-web-confirmation.test.ts`).
 */
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const index = readFileSync(`${WEB_DIR}index.html`, "utf8");
const dashboard = readFileSync(`${WEB_DIR}dashboard.html`, "utf8");
const control = readFileSync(`${WEB_DIR}control.html`, "utf8");

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`fant ikke ${from} .. ${to}`);
  return source.slice(start, end);
}

const answer = (reason: string, marked: boolean) => ({
  status: 409,
  body: { ok: false, data: { confirmation_id: "c-1", decision: "approve", executed: true, tool: "t.a", result: { ok: false, reason }, ...(marked ? { outcome_unconfirmed: true } : {}) } }
});
type Answer = ReturnType<typeof answer>;
const fetchOf = (given: Answer) => async () => ({ ok: false, status: given.status, json: async () => given.body });
const globals = (given: Answer) => ({ ensureGrant: async () => ({ grant_token: "g" }), fetch: fetchOf(given), String, JSON, Object, Error });

async function chat(given: Answer): Promise<{ text: string; title: string; classes: string[] }> {
  const parts: Record<string, { textContent: string }> = { ".result": { textContent: "" }, ".title": { textContent: "Venter på din godkjenning" } };
  const classes: string[] = [];
  const card = { dataset: { confirmId: "c-1" }, querySelector: (selector: string) => parts[selector], querySelectorAll: () => [{ disabled: false }], classList: { add: (name: string) => { classes.push(name); } } };
  const context = vm.createContext({ ...globals(given), card });
  await vm.runInContext(`${slice(index, "async function decideConfirmation(card, decision) {", 'log.addEventListener("click"')}\ndecideConfirmation(card, "approve");`, context);
  return { text: parts[".result"]!.textContent, title: parts[".title"]!.textContent, classes };
}

async function board(given: Answer): Promise<string> {
  const result = { textContent: "" };
  let listener: ((event: unknown) => void) | undefined;
  const button = { disabled: false, dataset: { confirmId: "c-1" } };
  const context = vm.createContext({
    ...globals(given),
    confirmationsEl: { addEventListener: (_type: string, fn: (event: unknown) => void) => { listener = fn; } },
    confirmationsResultEl: result,
    loadConfirmations: () => undefined
  });
  vm.runInContext(`${slice(dashboard, "async function confirmationsCall(action, parameters) {", "function renderConfirmations(data) {")}
${slice(dashboard, 'confirmationsEl.addEventListener("click", (e) => {', "/** D-421")}`, context);
  listener!({ target: { closest: (selector: string) => (selector.includes("approve") ? button : null) } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return result.textContent;
}

const HINT = "Et likt forsøk kan være sperret til det er avklart under «Uavklarte handlinger» i dashbordet.";

describe.each(["tool_failed:tool_timeout", "tool_failed:outcome_unknown:transport_reset"])("merket ukjent utfall (%s)", (reason) => {
  it("chat-kortet sier ukjent, aldri stoppet", async () => {
    const card = await chat(answer(reason, true));
    expect(card).toEqual({ text: `Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen (${reason}). ${HINT}`, title: "Utfall ukjent", classes: [] });
  });

  it("dashbordet sier ukjent, aldri «Feil»", async () => {
    expect(await board(answer(reason, true))).toBe(`Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen: ${reason}. ${HINT}`);
  });
});

describe.each(["postcondition_mismatch", "tool_failed:outcome_unknown:growth_googleads_postcondition_mismatch"])("avvik etter kontrollen (%s)", (reason) => {
  it("chat-kortet sier at endringen ikke ble slik den skulle, aldri «utført»", async () => {
    const card = await chat(answer(reason, true));
    expect(card).toEqual({ text: `Godkjent, men kontrollen viser at endringen ikke ble slik den skulle. Sjekk i tjenesten før du prøver igjen (${reason}). ${HINT}`, title: "Ikke slik den skulle", classes: [] });
  });

  it("dashbordet sier det samme", async () => {
    expect(await board(answer(reason, true))).toBe(`Godkjent, men kontrollen viser at endringen ikke ble slik den skulle. Sjekk i tjenesten før du prøver igjen: ${reason}. ${HINT}`);
  });
});

describe("dashbordets skriveskjemaer", () => {
  const failureText = (reason: string) => {
    const context = vm.createContext({ Error, String });
    vm.runInContext(slice(dashboard, "function writeError(action, res, body) {", "/** D-199: kun de tre LESE"), context);
    return vm.runInContext(`failureText(writeError("set", { status: 409 }, { error: "outcome_unconfirmed", reason: ${JSON.stringify(reason)} }))`, context) as string;
  };

  it("ukjent utfall peker til «Uavklarte handlinger»", () => {
    expect(failureText("tool_failed:tool_timeout")).toBe(`Utfall ukjent: handlingen kan være utført. Kontroller tilstanden før du prøver igjen. (set: tool_failed:tool_timeout) ${HINT}`);
  });

  it("avvik etter kontrollen leses aldri som utført", () => {
    expect(failureText("postcondition_mismatch")).toBe(`Kontrollen viser at endringen ikke ble slik den skulle: sjekk tilstanden før du prøver igjen. (set: postcondition_mismatch) ${HINT}`);
  });
});

describe("kontrollsenteret (control.html)", () => {
  const UNKNOWN_TEXT = `Utfall ukjent: «Frys» kan være utført. Kontroller tilstanden før du prøver igjen. ${HINT}`;
  async function run(post: () => Promise<unknown>, grant: () => Promise<unknown> = async () => ({})): Promise<string[]> {
    const said: string[] = [];
    const context = vm.createContext({
      actionBusy: false, ACTION_ENDPOINTS: new Set(["/x"]), confirmAction: async () => ({ confirmed: true }), say: (text: string) => { said.push(text); },
      ensureGrant: grant, post, failureMessage: () => "avvist", loadAll: async () => undefined, JSON, Error, String, Object
    });
    await vm.runInContext(`${slice(control, "async function runAction(action, button) {", 'document.getElementById("refresh")')}\nrunAction({ endpoint: "/x", label: "Frys", body: {} }, { focus() {}, disabled: false });`, context);
    return said.slice(1);
  }
  const reply = (status: number, body: unknown) => async () => ({ res: { ok: status < 300, status }, body });

  it.each([
    { name: "409 outcome_unconfirmed", post: reply(409, { error: "outcome_unconfirmed", reason: "tool_failed:tool_timeout" }) },
    { name: "500", post: reply(500, {}) },
    { name: "502", post: reply(502, { error: "bad_gateway" }) },
    { name: "200 med uleselig svar", post: reply(200, {}) },
    { name: "nettbrudd etter sending", post: async () => { throw new TypeError("Failed to fetch"); } }
  ])("$name: utfallet er ukjent, aldri «Ikke utført»", async ({ post }) => {
    expect(await run(post)).toEqual([UNKNOWN_TEXT]);
  });

  it("avvik etter kontrollen sier det", async () => {
    expect(await run(reply(409, { error: "outcome_unconfirmed", reason: "postcondition_mismatch" }))).toEqual([`Kontrollen viser at «Frys» ikke ble slik den skulle: sjekk tilstanden før du prøver igjen. ${HINT}`]);
  });

  it("vellykket og avvist er uendret", async () => {
    expect(await run(reply(200, { ok: true }))).toEqual(["Utført: Frys. Oppdaterer …"]);
    expect(await run(reply(403, { error: "tool_denied" }))).toEqual(["Ikke utført: avvist"]);
  });

  it("feil før sending (ingen grant): ikke utført", async () => {
    let sent = 0;
    const text = await run(async () => { sent += 1; return reply(200, { ok: true })(); }, async () => { throw new Error("enhet ikke innrullert"); });
    expect([text, sent]).toEqual([["Ikke utført: enhet ikke innrullert"], 0]);
  });
});

describe("umerket feil uten ukjent-form er uendret", () => {
  it("chat-kortet: stoppet", async () => {
    const card = await chat(answer("tool_failed:vendor_error_422", false));
    expect([card.title, card.classes]).toEqual(["Stoppet", ["rejected"]]);
  });
  it("dashbordet: feilmelding", async () => {
    expect(await board(answer("tool_failed:vendor_error_422", false))).toBe("Feil: decide: 409");
  });
});
