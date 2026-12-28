import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX31 (fiksrunde 1): flatene rundt skrivekortet. Lange linjer i rådsmerknaden brytes, et kort uten full tekst har ingen «Godkjenn»-knapp, og serverens 409 `card_not_shown` vises som vanlig norsk tekst.
 * De ekte funksjonene hentes ut av HTML-kilden og kjøres i en vm mot en liten DOM-fake.
 */
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const index = readFileSync(`${WEB_DIR}index.html`, "utf8");
const dashboard = readFileSync(`${WEB_DIR}dashboard.html`, "utf8");

const NOT_SHOWN = "Handlingen kan ikke vises i sin helhet på kortet, så den kan ikke godkjennes. Ingenting er utført; du kan bare avvise den.";
const REFUSED = { status: 409, body: { error: "card_not_shown", reason: "confirmation_cannot_be_shown_in_full" } };

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`fant ikke ${from} .. ${to}`);
  return source.slice(start, end);
}

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  type = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  text = "";
  html = "";
  subs: Record<string, FakeEl> = {};
  set innerHTML(v: string) { this.html = v; }
  get innerHTML(): string { return this.html; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v: string) { this.text = String(v); this.children = []; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  addEventListener(): void { /* ingen klikk i denne testen */ }
  querySelector(sel: string): FakeEl {
    const cls = sel.replace(/^\./, "");
    if (!this.html.includes(`class="${cls}"`)) throw new Error(`ingen ${sel} i kortet: ${this.html}`);
    return (this.subs[cls] ??= new FakeEl());
  }
}

describe("chat-siden: kort uten full tekst", () => {
  const code = [slice(index, "function escapeHtml(text) {", "\n\n"), slice(index, "function toolHuman(tool) {", "async function decideConfirmation(")].join("\n");
  const render = (card: Record<string, unknown>): FakeEl => {
    const log = new FakeEl();
    const context = vm.createContext({ document: { createElement: () => new FakeEl() }, log, scrollDown: () => undefined, String, Array, Object });
    vm.runInContext(`${code}\naddConfirmation(${JSON.stringify(card)});`, context);
    return log.children[0]!;
  };

  it("uten detail: ingen «Godkjenn»-knapp, bare «Avvis», og kortet sier hvorfor", () => {
    const html = render({ confirmation_id: "c-1", tool: "slack.notify", status: "confirmation_required" }).html;
    expect(html).not.toContain('class="approve"');
    expect(html).not.toContain("Godkjenn og utfør");
    expect(html).toContain('class="reject"');
    expect(html).toContain("kan ikke godkjennes");
  });

  it("med detail: begge knappene, som før", () => {
    const html = render({ confirmation_id: "c-2", tool: "slack.notify", status: "confirmation_required", detail: "a: 1" }).html;
    expect(html).toContain('class="approve"');
    expect(html).toContain('class="reject"');
    expect(html).not.toContain("kan ikke godkjennes");
  });
});

interface Button { disabled: boolean; approve: boolean; classList: { contains: (name: string) => boolean } }
const button = (approve: boolean): Button => ({ disabled: false, approve, classList: { contains: (name) => name === (approve ? "approve" : "reject") } });

const globals = () => ({
  ensureGrant: async () => ({ grant_token: "g" }),
  fetch: async () => ({ ok: false, status: REFUSED.status, json: async () => REFUSED.body }),
  String, JSON, Object, Error,
  document: { createElement: () => new FakeEl() }
});

describe("409 card_not_shown vises som vanlig norsk tekst", () => {
  it("chat-siden: forklaringen vises, «Godkjenn» forblir av, «Avvis» virker", async () => {
    const result = new FakeEl();
    const title = new FakeEl();
    const buttons = [button(true), button(false)];
    const added: string[] = [];
    const card = Object.assign(new FakeEl(), {
      dataset: { confirmId: "c-1" },
      querySelector: (s: string) => (s === ".result" ? result : title),
      querySelectorAll: () => buttons,
      classList: { add: (name: string) => added.push(name) }
    });
    const context = vm.createContext({ ...globals(), card });
    await vm.runInContext(`${slice(index, "const READ_RESULT_MAX = 4000;", 'log.addEventListener("click"')}\ndecideConfirmation(card, "approve");`, context);
    expect(result.textContent).toBe(NOT_SHOWN);
    expect(buttons.map((b) => b.disabled)).toEqual([true, false]);
    expect(added).toEqual([]);
  });

  it("dashbordet: forklaringen vises og listen hentes på nytt", async () => {
    const result = new FakeEl();
    let reloads = 0;
    let listener: ((event: unknown) => void) | undefined;
    const context = vm.createContext({
      ...globals(),
      confirmationsEl: { addEventListener: (_type: string, fn: (event: unknown) => void) => { listener = fn; } },
      confirmationsResultEl: result,
      loadConfirmations: () => { reloads += 1; }
    });
    vm.runInContext(`${slice(dashboard, "async function confirmationsCall(action, parameters) {", "function renderConfirmations(data) {")}
${slice(dashboard, "const READ_RESULT_MAX = 4000;", "async function loadConfirmations()")}
${slice(dashboard, 'confirmationsEl.addEventListener("click", (e) => {', "/** D-421")}`, context);
    listener!({ target: { closest: (s: string) => (s.includes("approve") ? { disabled: false, dataset: { confirmId: "c-1" } } : null) } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.textContent).toBe(NOT_SHOWN);
    expect(reloads).toBe(1);
  });
});

describe("rådsmerknaden", () => {
  it("lange linjer i en kodeblokk brytes", () => {
    const rule = /\.bubble pre \{([^}]*)\}/.exec(index)?.[1] ?? "";
    expect(rule).toContain("white-space:pre-wrap");
    expect(rule).toContain("overflow-wrap:anywhere");
  });
});
