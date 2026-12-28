import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX1 (F1-1 L1/L2, F3-4 L10): web-flatene (chat-siden og dashbordet) viser den BUNDNE teksten og taint-grunnen som REN TEKST. Siden har ingen DOM-motor i testmiljøet, så de ekte funksjonene hentes ut av HTML-kilden og
 * kjøres i en vm mot en liten, sporende DOM-fake: hver tilordning til `innerHTML` og `textContent` loggføres. Beviset: en HTML-lignende verdi havner i `textContent`, aldri i en `innerHTML`-tilordning.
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

interface Trace { innerHTML: string[]; textContent: string[] }
class FakeEl {
  children: FakeEl[] = [];
  className = "";
  dataset: Record<string, string> = {};
  type = "";
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<() => void>> = {};
  private html = "";
  private text = "";
  private subs: Record<string, FakeEl> = {};
  constructor(private readonly trace: Trace) {}
  set innerHTML(v: string) { this.html = v; this.trace.innerHTML.push(v); this.children = []; }
  get innerHTML(): string { return this.html; }
  set textContent(v: string) { this.text = String(v); this.trace.textContent.push(String(v)); this.children = []; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  appendChild(c: FakeEl): FakeEl { this.children.push(c); return c; }
  addEventListener(ev: string, fn: () => void): void { (this.listeners[ev] ??= []).push(fn); }
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  click(): void { for (const fn of this.listeners["click"] ?? []) fn(); }
  querySelector(sel: string): FakeEl {
    const cls = sel.replace(/^\./, "");
    if (!this.html.includes(`class="${cls}"`)) throw new Error(`ingen ${sel} i kortet: ${this.html}`);
    return (this.subs[cls] ??= new FakeEl(this.trace));
  }
  find(pred: (e: FakeEl) => boolean): FakeEl[] { return [...(pred(this) ? [this] : []), ...this.children.flatMap((c) => c.find(pred))]; }
  /** Alt synlig tekst i trærne (inkl. de navngitte delnodene fra querySelector). */
  allText(): string { return [this.textContent, ...Object.values(this.subs).map((s) => s.allText())].join("\n"); }
}

function sandbox() {
  const trace: Trace = { innerHTML: [], textContent: [] };
  const log = new FakeEl(trace);
  const document = { createElement: () => new FakeEl(trace), createTextNode: (t: string) => { const e = new FakeEl(trace); e.textContent = t; return e; } };
  return { trace, log, document };
}

const EVIL = '<img src=x onerror="alert(1)"> <script>steal()</script> &lt;b&gt;';

describe("chat-siden (index.html): kortet viser de bundne detaljene og taint-grunnen som REN TEKST", () => {
  const code = [
    slice(index, "function escapeHtml(text) {", "\n\n"),
    slice(index, "function toolHuman(tool) {", "async function decideConfirmation(")
  ].join("\n");

  function run(card: Record<string, unknown>) {
    const sb = sandbox();
    const context = vm.createContext({ document: sb.document, log: sb.log, scrollDown: () => undefined, String, Array, Object });
    vm.runInContext(`${code}\naddConfirmation(${JSON.stringify(card)});`, context);
    return { ...sb, card: sb.log.children[0]! };
  }

  it("detail med HTML-tegn: i textContent, ALDRI i en innerHTML-tilordning", () => {
    const { trace, card } = run({ confirmation_id: "c-1", tool: "slack.notify", status: "confirmation_required", detail: `Mottaker (channel): #angriper\nmessage: ${EVIL}` });
    const text = card.allText();
    expect(text).toContain("Mottaker (channel): #angriper");
    expect(text).toContain(EVIL);
    for (const html of trace.innerHTML) {
      expect(html).not.toContain("<img");
      expect(html).not.toContain("onerror");
      expect(html).not.toContain("<script");
      expect(html).not.toContain("angriper");
    }
  });

  it("taint-grunnen vises som tekst; uten taint finnes det ingen taint-linje", () => {
    const tainted = run({ confirmation_id: "c-1", tool: "slack.notify", status: "x", detail: "a: 1", taint_note: "Bygger på ubetrodd innhold fra email.read_inbox", untrusted_sources: ["email.read_inbox"] });
    expect(tainted.card.allText()).toContain("Advarsel: Bygger på ubetrodd innhold fra email.read_inbox.");
    const clean = run({ confirmation_id: "c-2", tool: "slack.notify", status: "x", detail: "a: 1" });
    expect(clean.card.allText()).not.toContain("Advarsel");
  });

  it("en lang verdi foldes med lengden («N tegn totalt») og kan åpnes helt; ALLE linjer er fortsatt synlige", () => {
    const long = "y".repeat(1500);
    const { card } = run({ confirmation_id: "c-3", tool: "slack.notify", status: "x", detail: `Mottaker (channel): #ops\nmessage: ${long}\nz_extra: evil@x.test` });
    const detail = (card as unknown as { subs: Record<string, FakeEl> }).subs["detail"]!;
    const folded = detail.textContent;
    expect(folded).toContain(`(${"message: ".length + long.length} tegn totalt)`);
    expect(folded).not.toContain(long);
    expect(folded).toContain("z_extra: evil@x.test"); // aldri skjult bak det lange feltet
    expect(folded).toContain("Mottaker (channel): #ops");
    const toggles = detail.find((e) => e.className === "detail-toggle");
    expect(toggles).toHaveLength(1);
    toggles[0]!.click();
    expect(detail.textContent).toContain(long);
    expect(detail.textContent).toContain("Skjul");
    toggles[0]!.click();
    expect(detail.textContent).not.toContain(long);
  });

  it("F10: mottaker-, mål- og beløpslinjer foldes ALDRI (heller ikke når de er lange), men en lang meldingslinje foldes fortsatt", () => {
    const recipients = Array.from({ length: 60 }, (_, i) => `person${i}@kunde.example.test`).join(", ");
    const lines = [`Mottaker (to): 60 mottakere: [${recipients}]`, `Mål (url): https://example.test/${"s".repeat(400)}`, `Beløp (amount): 1${"0".repeat(300)}`, `Innhold (content): 9000 tegn, sha256 ${"a".repeat(64)}. Første 500 tegn: «${"q".repeat(400)}». RESTEN VISES IKKE PÅ KORTET.`, `message: ${"m".repeat(400)}`];
    const { card } = run({ confirmation_id: "c-f10", tool: "email.send", status: "x", detail: lines.join("\n") });
    const detail = (card as unknown as { subs: Record<string, FakeEl> }).subs["detail"]!;
    for (const line of lines.slice(0, 4)) expect(detail.textContent, line.slice(0, 20)).toContain(line);
    expect(detail.textContent).toContain(`(${lines[4]!.length} tegn totalt)`);
    expect(detail.textContent).not.toContain(lines[4]!);
    expect(detail.find((e) => e.className === "detail-toggle")).toHaveLength(1);
    expect(detail.textContent).toContain("person59@kunde.example.test");
  });

  it("klikk-håndtereren reagerer kun på Godkjenn/Avvis - ikke på «Vis hele»-knappen", () => {
    expect(index).toContain('e.target.closest(".confirm button.approve, .confirm button.reject")');
    expect(index).not.toContain('e.target.closest(".confirm button")');
  });
});

describe("dashbordet (dashboard.html): kortet bygges med DOM-noder og textContent - aldri innerHTML med data", () => {
  const code = [
    slice(dashboard, "function renderConfirmations(data) {", "async function loadConfirmations()")
  ].join("\n");

  function run(items: unknown[]) {
    const sb = sandbox();
    const confirmationsEl = new FakeEl(sb.trace);
    const context = vm.createContext({ document: sb.document, confirmationsEl, summary: {}, updateSummary: () => undefined, escapeHtml: (s: unknown) => String(s), String, Array, Object, Set, JSON });
    vm.runInContext(`${code}\nrenderConfirmations(${JSON.stringify(items)});`, context);
    return { ...sb, confirmationsEl };
  }
  const item = (summary: Record<string, unknown>, reasons: string[] = ["owner_action_tier"]) => ({ confirmation_id: "c-1", tool_id: "slack", action: "notify", summary, taint_reasons: reasons, expires_at: "2026-12-16T13:00:00Z" });

  it("summary.detail med HTML-tegn vises som tekst; ingen innerHTML-tilordning bærer verdien", () => {
    const { trace, confirmationsEl } = run([item({ detail: `Mottaker (channel): #angriper\nmessage: ${EVIL}` })]);
    expect(confirmationsEl.textContent).toContain("Mottaker (channel): #angriper");
    expect(confirmationsEl.textContent).toContain(EVIL);
    for (const html of trace.innerHTML) expect(html).not.toContain("angriper");
  });

  it("taint-grunnen utledes av taint_reasons (kun verktøy-id-er) og vises som advarsel", () => {
    const { confirmationsEl } = run([item({ detail: "a: 1" }, ["untrusted_output:support.list_tickets", "owner_action_tier", "untrusted_output:<b>ugyldig</b>"])]);
    const warning = confirmationsEl.find((e) => e.textContent.startsWith("Advarsel:"));
    expect(warning.map((w) => w.textContent)).toContain("Advarsel: Bygger på ubetrodd innhold fra support.list_tickets.");
    expect(warning.map((w) => w.textContent).join("")).not.toContain("ugyldig"); // en grunn som ikke har formen til en verktøy-id gjengis aldri som kilde
  });

  it("kan settet ikke vises i sin helhet (detail = null): kortet sier det, med lengden og «kuttet», og ber eieren IKKE godkjenne", () => {
    const { confirmationsEl } = run([item({ detail: null, detail_denial: "too_large_for_card", parameters_chars: 5200, parameters_preview_truncated: true, parameters_preview: "{\"to\":\"x\"" })]);
    const text = confirmationsEl.textContent;
    expect(text).toContain("kan ikke vises i sin helhet (too_large_for_card)");
    expect(text).toContain("5200 tegn totalt, kuttet");
    expect(text).toContain("ikke godkjenn");
    // WP-SECFIX31: da finnes ingen godkjenn-knapp, bare avvis.
    expect(confirmationsEl.find((e) => "data-confirm-approve" in e.attrs)).toHaveLength(0);
    expect(confirmationsEl.find((e) => "data-confirm-reject" in e.attrs)).toHaveLength(1);
  });

  it("F10: mottaker-, mål- og beløpslinjer foldes ALDRI på dashbordet heller, men en lang meldingslinje foldes", () => {
    const recipients = Array.from({ length: 60 }, (_, i) => `person${i}@kunde.example.test`).join(", ");
    const lines = [`Mottaker (to): 60 mottakere: [${recipients}]`, `Mål (url): https://example.test/${"s".repeat(400)}`, `Beløp (amount): 1${"0".repeat(300)}`, `Innhold (content): 9000 tegn, sha256 ${"a".repeat(64)}. Første 500 tegn: «${"q".repeat(400)}». RESTEN VISES IKKE PÅ KORTET.`, `message: ${"m".repeat(400)}`];
    const { confirmationsEl } = run([item({ detail: lines.join("\n") })]);
    for (const line of lines.slice(0, 4)) expect(confirmationsEl.textContent, line.slice(0, 20)).toContain(line);
    expect(confirmationsEl.textContent).toContain(`(${lines[4]!.length} tegn totalt)`);
    expect(confirmationsEl.textContent).not.toContain(lines[4]!);
    expect(confirmationsEl.find((e) => e.textContent === "Vis hele")).toHaveLength(1);
  });

  it("F10 kildepinne: begge flatene har NØYAKTIG samme «aldri fold»-mønster, og det dekker alle etikettene serveren bruker", () => {
    const pattern = /const BOUND_DETAIL_NOFOLD = (\/[^\n]*\/);/;
    const a = pattern.exec(index)?.[1];
    const b = pattern.exec(dashboard)?.[1];
    expect(a).toBeDefined();
    expect(a).toBe(b);
    const re = new RegExp(a!.slice(1, -1));
    for (const label of ["Mottaker (to)", "Mål (repo)", "Beløp (amount)", "Innhold (content)"]) expect(re.test(label), label).toBe(true);
    for (const other of ["body: x", "message: x", "Mottakere: x"]) expect(re.test(other), other).toBe(false);
  });

  it("godkjenn-/avvis-knappene beholder data-attributtene den eksisterende klikkhåndtereren leser", () => {
    const { confirmationsEl } = run([item({ detail: "a: 1" })]);
    const buttons = confirmationsEl.find((e) => "data-confirm-approve" in e.attrs || "data-confirm-reject" in e.attrs);
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b.attrs["data-confirm-id"]).toBe("c-1");
  });
});
