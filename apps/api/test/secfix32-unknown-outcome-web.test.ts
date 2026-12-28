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

describe.each(["tool_failed:tool_timeout", "tool_failed:outcome_unknown:transport_reset"])("merket ukjent utfall (%s)", (reason) => {
  it("chat-kortet sier ukjent, aldri stoppet", async () => {
    const card = await chat(answer(reason, true));
    expect(card).toEqual({ text: `Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen (${reason}).`, title: "Utfall ukjent", classes: [] });
  });

  it("dashbordet sier ukjent, aldri «Feil»", async () => {
    expect(await board(answer(reason, true))).toBe(`Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen: ${reason}`);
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
