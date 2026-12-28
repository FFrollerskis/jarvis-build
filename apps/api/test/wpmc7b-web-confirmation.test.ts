import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-MC7b: bekreftelseskortene (chat-siden og dashbordet) sier forståelig hva som skjedde når serveren krever signatur (409 med `approval_request`, `approval_required`) og når nei-et kom mens en godkjenning var under behandling.
 * Siden har ingen DOM-motor i testmiljøet, så de ekte funksjonene hentes ut av HTML-kilden og kjøres i en vm mot en liten fake.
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

const APPROVAL_REQUIRED = {
  status: 409,
  body: { ok: false, data: { confirmation_id: "c-1", decision: "approve", executed: false, tool: "finance_stripe.submit_refund", result: { ok: false, reason: "approval_required" } }, approval_request: { contract_version: 2 } }
};
const UNKNOWN_REASONS = ["postcondition_unverified:ledger_finalize_failed", "tool_failed:outcome_unknown:nested_call", "execution_in_flight_or_outcome_unknown"];
const executed = (reason: string) => ({ status: 409, body: { ok: false, data: { confirmation_id: "c-1", decision: "approve", executed: true, tool: "t.a", result: { ok: false, reason } } } });
const rejection = (inProgress: boolean) =>({ status: 200, body: { ok: true, data: { confirmation_id: "c-1", decision: "reject", ...(inProgress ? { approval_in_progress: true } : {}) } } });
type Answer = { status: number; body: unknown };
const fetchOf = (answer: Answer) => async () => ({ ok: answer.status < 400, status: answer.status, json: async () => answer.body });
const globals = (answer: Answer) => ({ ensureGrant: async () => ({ grant_token: "g" }), fetch: fetchOf(answer), String, JSON, Object, Error });

async function chat(answer: Answer, decision: "approve" | "reject") {
  const buttons = [{ disabled: false }, { disabled: false }];
  const parts: Record<string, { textContent: string }> = { ".result": { textContent: "" }, ".title": { textContent: "Venter på din godkjenning" } };
  const classes: string[] = [];
  const card = { dataset: { confirmId: "c-1" }, querySelector: (selector: string) => parts[selector], querySelectorAll: () => buttons, classList: { add: (name: string) => { classes.push(name); } } };
  const context = vm.createContext({ ...globals(answer), card });
  await vm.runInContext(`${slice(index, "async function decideConfirmation(card, decision) {", 'log.addEventListener("click"')}\ndecideConfirmation(card, ${JSON.stringify(decision)});`, context);
  return { text: parts[".result"]!.textContent, title: parts[".title"]!.textContent, buttons, classes };
}

async function board(answer: Answer, decision: "approve" | "reject") {
  const result = { textContent: "" };
  let listener: ((event: unknown) => void) | undefined;
  const button = { disabled: false, dataset: { confirmId: "c-1" } };
  let reloaded = 0;
  const context = vm.createContext({
    ...globals(answer),
    confirmationsEl: { addEventListener: (_type: string, fn: (event: unknown) => void) => { listener = fn; } },
    confirmationsResultEl: result,
    loadConfirmations: () => { reloaded += 1; }
  });
  vm.runInContext(`${slice(dashboard, "async function confirmationsCall(action, parameters) {", "function renderConfirmations(data) {")}
${slice(dashboard, 'confirmationsEl.addEventListener("click", (e) => {', "/** D-421")}`, context);
  listener!({ target: { closest: (selector: string) => (selector.includes(decision) ? button : null) } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { text: result.textContent, button, reloaded };
}

describe("chat-kortet", () => {
  it("krever signatur: forståelig melding med `approval_required` (aldri «Feil: 409»), knappene virker igjen og kortet markeres verken utført eller avvist", async () => {
    const card = await chat(APPROVAL_REQUIRED, "approve");
    expect(card.text).toBe("Krever signert godkjenning (approval_required): ingenting er utført, og bekreftelsen venter fortsatt.");
    expect(card.buttons.map((b) => b.disabled)).toEqual([false, false]);
    expect(card.classes).toEqual([]);
    expect(card.title).toBe("Venter på din godkjenning");
  });

  it.each([...UNKNOWN_REASONS])("ubekreftet utfall (%s) sier at handlingen kan være utført - aldri «stoppet»; en vanlig feil er som før", async (reason) => {
    // WP-SECFIX32: den ukjente teksten sier også hvor et sperret gjentak avklares.
    const hint = "Et likt forsøk kan være sperret til det er avklart under «Uavklarte handlinger» i dashbordet.";
    const card = await chat(executed(reason), "approve");
    expect(card.text).toBe(`Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen (${reason}). ${hint}`);
    expect([card.title, card.classes]).toEqual(["Utfall ukjent", []]);
    const failed = await chat(executed("tool_failed:avvist"), "approve");
    expect([failed.text, failed.title]).toEqual(["Godkjent, men utførelsen ble stoppet: tool_failed:avvist.", "Stoppet"]);
    expect((await board(executed(reason), "approve")).text).toBe(`Godkjent, men utfallet er ukjent: handlingen kan være utført. Kontroller før du prøver igjen: ${reason}. ${hint}`);
    expect((await board(executed("tool_failed:avvist"), "approve")).text).toBe("Feil: decide: 409"); // uendret for en vanlig feil
  });

  it("nei under behandling sier at handlingen likevel kan ha blitt utført; et vanlig nei er som før", async () => {
    const busy = await chat(rejection(true), "reject");
    expect(busy.text).toBe("Avvist. En godkjenning var allerede under behandling, så handlingen kan likevel ha blitt utført.");
    expect(busy.classes).toEqual(["rejected"]);
    expect((await chat(rejection(false), "reject")).text).toBe("Avvist.");
  });
});

describe("dashbordet", () => {
  it("krever signatur: samme forståelige melding, knappen virker igjen", async () => {
    const view = await board(APPROVAL_REQUIRED, "approve");
    expect(view.text).toBe("Krever signert godkjenning (approval_required): ingenting er utført, og bekreftelsen venter fortsatt.");
    expect(view.button.disabled).toBe(false);
  });

  it("nei under behandling sier det; et vanlig nei er som før", async () => {
    expect((await board(rejection(true), "reject")).text).toBe("Avvist. En godkjenning var allerede under behandling, så handlingen kan likevel ha blitt utført.");
    const plain = await board(rejection(false), "reject");
    expect(plain.text).toBe("Avvist.");
    expect(plain.reloaded).toBe(1);
  });
});

/** WP-SECFIX20: 403 `step_up_required` vises forståelig på begge sider, knappene virker igjen og ingenting markeres utført eller avvist. */
const STEP_UP_REQUIRED = { status: 403, body: { error: "step_up_required", reason: "step_up_required:channel_voice_not_allowed" } };
const STEP_UP_TEXT = "Godkjenning krever en enhetssignert økt fra web, desktop, api eller mobil. Ingenting er utført, og bekreftelsen venter fortsatt.";

describe("godkjenning uten eierens step-up", () => {
  it("chat-kortet: forståelig melding (aldri «Feil: 403»)", async () => {
    const card = await chat(STEP_UP_REQUIRED, "approve");
    expect(card.text).toBe(STEP_UP_TEXT);
    expect(card.buttons.map((b) => b.disabled)).toEqual([false, false]);
    expect(card.classes).toEqual([]);
    expect(card.title).toBe("Venter på din godkjenning");
  });

  it("dashbordet: samme melding, knappen virker igjen og listen lastes ikke på nytt som om noe ble avgjort", async () => {
    const view = await board(STEP_UP_REQUIRED, "approve");
    expect(view.text).toBe(STEP_UP_TEXT);
    expect(view.button.disabled).toBe(false);
    expect(view.reloaded).toBe(0);
  });
});
