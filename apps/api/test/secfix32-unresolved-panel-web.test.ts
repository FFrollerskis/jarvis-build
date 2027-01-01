import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX32: panelet «Uavklarte handlinger» i dashbordet. Funksjonene hentes ut av HTML-kilden og kjøres i en vm mot en liten DOM-fake og en fetch-fake (samme metode som de andre web-testene).
 */
const dashboard = readFileSync(fileURLToPath(new URL("../../web/dashboard.html", import.meta.url)), "utf8");

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`fant ikke ${from} .. ${to}`);
  return source.slice(start, end);
}

class FakeEl {
  children: FakeEl[] = [];
  className = "";
  disabled = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  listeners: Array<(event: unknown) => void> = [];
  private text = "";
  set innerHTML(_value: string) { throw new Error("panelet skal aldri bruke innerHTML"); }
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  addEventListener(_type: string, fn: (event: unknown) => void): void { this.listeners.push(fn); }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
    if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] = value;
  }
  find(pred: (e: FakeEl) => boolean): FakeEl[] { return [...(pred(this) ? [this] : []), ...this.children.flatMap((c) => c.find(pred))]; }
}

interface Sent { url: string; body: Record<string, unknown> }
type Reply = { status: number; body: unknown } | "nettfeil";
const entry = (over: Record<string, unknown> = {}) => ({
  idempotency_key: "key-1", tool_id: "todoist", action: "close_task", capability_class: "B", step_up_required: false, status: "unverified", status_before_reconcile: null,
  reason: "postcondition_unverified:tool_timeout_outcome_unknown", external_id: "ref-9", executed_at: "2026-12-28T10:00:00Z", reconciled_at: null, age_minutes: 4, recovery: "reopen_task", state_tag: "0123456789abcdef0123456789abcdef", ...over
});

function panel(replies: Record<string, Reply[]>, answer = true) {
  const sent: Sent[] = [];
  const asked: string[] = [];
  const list = new FakeEl();
  const result = new FakeEl();
  const summary: { unresolved?: number | null } = {};
  const context = vm.createContext({
    document: {
      getElementById: (id: string) => (id === "unresolved" ? list : result),
      createElement: () => new FakeEl(),
      createTextNode: (text: string) => { const e = new FakeEl(); e.textContent = text; return e; }
    },
    ensureGrant: async () => ({ grant_token: "g" }),
    confirm: (message: string): boolean => { asked.push(message); return answer; },
    fetch: async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      const reply = replies[url]?.shift() ?? { status: 500, body: {} };
      if (reply === "nettfeil") throw new Error("Failed to fetch");
      return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
    },
    summary, updateSummary: () => undefined, Object, JSON, String, Array, Error
  });
  const code = slice(dashboard, 'const unresolvedEl = document.getElementById("unresolved");', 'const confirmationsEl = document.getElementById("confirmations");');
  vm.runInContext(code, context);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    sent, asked, list, result, summary,
    async load(): Promise<void> { await vm.runInContext("loadUnresolved()", context); },
    async click(label: string): Promise<FakeEl> {
      const button = list.find((e) => e.textContent === label && "data-ledger-resolution" in e.attrs)[0];
      if (!button) throw new Error(`fant ikke knappen ${label}`);
      for (const fn of list.listeners) fn({ target: { closest: () => button } });
      await settle();
      await settle();
      return button;
    }
  };
}

const queue = (...entries: unknown[]): Reply => ({ status: 200, body: { ok: true, data: { total: entries.length, entries } } });
const resolved = (): Reply => ({ status: 200, body: { ok: true, data: { resolution: "not_executed" } } });

describe("panelet «Uavklarte handlinger»", () => {
  it("finnes som egen seksjon med lenke i navigasjonen og lastes med resten", () => {
    expect(dashboard).toContain('<section id="sec-unresolved" data-section="unresolved">');
    expect(dashboard).toContain('<a href="#sec-unresolved">');
    expect(slice(dashboard, "async function loadAll() {", "refreshBtn.addEventListener")).toContain("void loadUnresolved();");
  });

  it("henter køen med bare grantet og viser hver handling med to knapper", async () => {
    const p = panel({ "/tool-ledger/queue": [queue(entry())] });
    await p.load();
    expect(p.sent).toEqual([{ url: "/tool-ledger/queue", body: { grant_token: "g" } }]);
    expect(p.summary.unresolved).toBe(1);
    const text = p.list.textContent;
    expect(text).toContain("todoist.close_task");
    expect(text).toContain("Referanse hos tjenesten: ref-9");
    expect(p.list.find((e) => "data-ledger-resolution" in e.attrs).map((e) => e.textContent)).toEqual(["Jeg har sjekket: utført", "Jeg har sjekket: ikke utført"]);
  });

  it("tom kø sier at det ikke er noe å avklare", async () => {
    const p = panel({ "/tool-ledger/queue": [queue()] });
    await p.load();
    expect(p.list.textContent).toBe("Ingen uavklarte handlinger.");
  });

  it.each([
    { label: "Jeg har sjekket: ikke utført", resolution: "not_executed", message: "Avklart som ikke utført. Handlingen kan kjøres igjen." },
    { label: "Jeg har sjekket: utført", resolution: "executed", message: "Avklart som utført." }
  ])("«$label» sender avgjørelsen med provider_checked og laster køen på nytt", async ({ label, resolution, message }) => {
    const p = panel({ "/tool-ledger/queue": [queue(entry()), queue()], "/tool-ledger/resolve": [resolved()] });
    await p.load();
    await p.click(label);
    expect(p.asked).toHaveLength(1);
    expect(p.sent[1]).toEqual({ url: "/tool-ledger/resolve", body: { grant_token: "g", idempotency_key: "key-1", resolution, provider_checked: true, state_tag: "0123456789abcdef0123456789abcdef" } });
    expect(p.result.textContent).toBe(message);
    expect(p.sent.map((s) => s.url)).toEqual(["/tool-ledger/queue", "/tool-ledger/resolve", "/tool-ledger/queue"]);
  });

  it("«ikke utført» spør først, med handling og alder; avbryter eieren, sendes ingenting", async () => {
    const p = panel({ "/tool-ledger/queue": [queue(entry())] }, false);
    await p.load();
    const button = await p.click("Jeg har sjekket: ikke utført");
    expect(p.asked).toEqual(["Merke todoist.close_task (startet for 4 min siden) som ikke utført?\n\nDet kan ikke angres, og handlingen kan da kjøres på nytt."]);
    expect(p.sent).toHaveLength(1);
    expect(button.disabled).toBe(false);
    expect(p.result.textContent).toBe("");
  });

  it("«utført» spør også først: hva det betyr, at det ikke kan angres (og at en ny forespørsel likevel kan bli utført); avbryter eieren, sendes ingenting", async () => {
    const p = panel({ "/tool-ledger/queue": [queue(entry())] }, false);
    await p.load();
    const button = await p.click("Jeg har sjekket: utført");
    expect(p.asked).toEqual(["Merke todoist.close_task (startet for 4 min siden) som utført?\n\nDet kan ikke angres. Dette forsøket regnes som gjennomført og prøves ikke igjen av seg selv, men en ny forespørsel om det samme kan bli utført."]);
    expect(p.sent).toHaveLength(1);
    expect(button.disabled).toBe(false);
    expect(p.result.textContent).toBe("");
  });

  it.each([
    { error: "ledger_state_changed", text: "Handlingen har endret seg siden listen ble hentet. Ingenting er avgjort. Listen er oppdatert: se over den før du velger." },
    { error: "ledger_not_resolvable", text: "Raden er allerede avgjort eller avsluttet; dette valget ble ikke registrert. Listen er hentet på nytt." }
  ])("raden har endret seg siden listen ($error): valget registreres ikke, listen lastes på nytt og teksten sier det", async ({ error, text }) => {
    const p = panel({ "/tool-ledger/queue": [queue(entry()), queue(entry({ state_tag: "f".repeat(32), age_minutes: 0 }))], "/tool-ledger/resolve": [{ status: 409, body: { error } }] });
    await p.load();
    await p.click("Jeg har sjekket: utført");
    expect(p.result.textContent).toBe(text);
    expect(p.sent.map((s) => s.url)).toEqual(["/tool-ledger/queue", "/tool-ledger/resolve", "/tool-ledger/queue"]);
    expect(p.list.textContent).toContain("0 min siden");
  });

  it("den nye listens merkelapp sendes ved neste valg (aldri den gamle)", async () => {
    const fresh = "a".repeat(32);
    const p = panel({ "/tool-ledger/queue": [queue(entry()), queue(entry({ state_tag: fresh })), queue()], "/tool-ledger/resolve": [{ status: 409, body: { error: "ledger_state_changed" } }, resolved()] });
    await p.load();
    await p.click("Jeg har sjekket: utført");
    await p.click("Jeg har sjekket: utført");
    expect(p.sent.filter((s) => s.url === "/tool-ledger/resolve").map((s) => s.body["state_tag"])).toEqual(["0123456789abcdef0123456789abcdef", fresh]);
  });

  it.each([
    { name: "nettfeil", reply: "nettfeil" as Reply, text: "Feil: Failed to fetch" },
    { name: "500", reply: { status: 500, body: {} } as Reply, text: "Feil: 500" }
  ])("$name ved avgjørelsen: feilen vises, avgjørelsen sendes ALDRI på nytt av siden, og knappen kan brukes igjen", async ({ reply, text }) => {
    const p = panel({ "/tool-ledger/queue": [queue(entry())], "/tool-ledger/resolve": [reply] });
    await p.load();
    const button = await p.click("Jeg har sjekket: utført");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(p.sent.filter((s) => s.url === "/tool-ledger/resolve")).toHaveLength(1);
    expect(p.result.textContent).toBe(text);
    expect(button.disabled).toBe(false);
  });

  it("step-up: ingenting er endret, og knappen kan brukes igjen", async () => {
    const p = panel({ "/tool-ledger/queue": [queue(entry({ capability_class: "D", step_up_required: true }))], "/tool-ledger/resolve": [{ status: 403, body: { error: "step_up_required" } }] });
    await p.load();
    const button = await p.click("Jeg har sjekket: utført");
    expect(p.result.textContent).toBe("Avgjørelsen krever en enhetssignert økt fra web, desktop, api eller mobil. Ingenting er endret, og handlingen står fortsatt som uavklart.");
    expect(button.disabled).toBe(false);
    expect(p.sent).toHaveLength(2);
  });

  it.each([
    { error: "ledger_resolve_too_early", text: "Handlingen kan avgjøres først 10 minutter etter at den startet." },
    { error: "ledger_concurrent_change", text: "Feil: ledger_concurrent_change" }
  ])("feil ved avgjørelsen ($error)", async ({ error, text }) => {
    const p = panel({ "/tool-ledger/queue": [queue(entry())], "/tool-ledger/resolve": [{ status: 409, body: { error } }] });
    await p.load();
    await p.click("Jeg har sjekket: utført");
    expect(p.result.textContent).toBe(text);
  });

  it("en mislykket henting vises som feil, aldri som tom kø", async () => {
    const p = panel({ "/tool-ledger/queue": [{ status: 403, body: { error: "owner_required" } }] });
    await p.load();
    expect(p.list.textContent).toBe("Kunne ikke hente uavklarte handlinger: owner_required");
  });

  it("et avvik etter kontrollen leses aldri som utført", async () => {
    const p = panel({ "/tool-ledger/queue": [queue(entry({ reason: "postcondition_mismatch" }))] });
    await p.load();
    expect(p.list.textContent).toContain("Kontrollen viste at endringen ikke ble slik den skulle");
  });

  it("verdier fra serveren vises som ren tekst", async () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const p = panel({ "/tool-ledger/queue": [queue(entry({ external_id: hostile, recovery: hostile, status: "__proto__" }))] });
    await p.load();
    expect(p.list.textContent).toContain(hostile);
    expect(p.list.textContent).toContain("Status: __proto__");
  });
});
