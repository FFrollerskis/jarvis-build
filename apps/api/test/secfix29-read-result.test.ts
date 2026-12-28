import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX29: et godkjent oppslag hos en tredjepart skal fortsatt gi eieren svaret (kapabiliteten beholdes). Godkjenningsruten merker svaret `show_result`, og web-flatene viser det som REN TEKST.
 */
const EXTERNAL = '<img src=x> Pizzasted <b>Torget</b>';
const DATA = { results: [{ title: EXTERNAL, url: "https://example.test/a" }] };

let url = "";
let close: () => Promise<void>;

const fakeDeps = {
  grants: { verify: async () => ({ ok: true, grant: { person_id: "p1", tenant_id: "t1", memory_space: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "signed" } }) },
  identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
  executive: { gateway: { get: () => undefined, execute: async (call: { action: string }) => (call.action === "web_search" || call.action === "create_task" ? { ok: true, data: DATA } : { ok: false, reason: "policy_denied" }) } },
  confirmations: {
    peekPending: async () => null,
    approveAndTake: async (_who: unknown, id: string) => (id === "conf-task"
      ? { confirmation_id: id, tool_id: "todoist", action: "create_task", parameters: { content: "kjøp melk" } }
      : { confirmation_id: id, tool_id: "brave_search", action: id === "conf-fail" ? "news_search" : "web_search", parameters: { query: "pizzasteder" } }),
    recordResult: async () => undefined
  }
} as unknown as ApiDeps;

beforeAll(async () => {
  const server = createApiServer(fakeDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
});
afterAll(async () => { await close?.(); });

const approve = async (id: string) => {
  const res = await fetch(`${url}/confirmations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "g", action: "decide", parameters: { confirmation_id: id, decision: "approve" } }) });
  return { status: res.status, data: (await res.json() as { data: Record<string, unknown> }).data };
};

describe("POST /confirmations: svaret på et godkjent oppslag merkes for visning", () => {
  it("et godkjent nettsøk: resultatet og show_result", async () => {
    const out = await approve("conf-search");
    expect(out.status).toBe(200);
    expect(out.data["show_result"]).toBe(true);
    expect(out.data["result"]).toMatchObject({ ok: true, data: DATA });
  });

  it("en godkjent skrivehandling og et feilet oppslag merkes ikke", async () => {
    const task = await approve("conf-task");
    expect(task.status).toBe(200);
    expect(task.data["show_result"]).toBeUndefined();
    const failed = await approve("conf-fail");
    expect(failed.status).toBe(409);
    expect(failed.data["show_result"]).toBeUndefined();
  });
});

const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const index = readFileSync(`${WEB_DIR}index.html`, "utf8");
const dashboard = readFileSync(`${WEB_DIR}dashboard.html`, "utf8");

function slice(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  if (start < 0 || end < 0) throw new Error(`fant ikke ${from} .. ${to}`);
  return source.slice(start, end);
}

/** Liten DOM-fake: `innerHTML` finnes ikke som egenskap som kan skrives uten å bli oppdaget. */
class FakeEl {
  children: FakeEl[] = [];
  className = "";
  style: Record<string, string> = {};
  text = "";
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(value: string) { this.text = String(value); this.children = []; }
  set innerHTML(_value: string) { throw new Error("innerHTML skal aldri brukes på eksternt innhold"); }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
}

const answer = (data: unknown, extra: Record<string, unknown> = {}) => ({ status: 200, body: { ok: true, data: { confirmation_id: "c-1", decision: "approve", executed: true, tool: "brave_search.web_search", result: { ok: true, data, external_id: null }, ...extra } } });
const fetchOf = (a: ReturnType<typeof answer>) => async () => ({ ok: a.status < 400, status: a.status, json: async () => a.body });
const globals = (a: ReturnType<typeof answer>) => ({ ensureGrant: async () => ({ grant_token: "g" }), fetch: fetchOf(a), String, JSON, Object, Error, document: { createElement: () => new FakeEl() } });

async function chat(a: ReturnType<typeof answer>) {
  const result = new FakeEl();
  const title = new FakeEl();
  const card = Object.assign(new FakeEl(), { dataset: { confirmId: "c-1" }, querySelector: (s: string) => (s === ".result" ? result : title), querySelectorAll: () => [], classList: { add: () => undefined } });
  const context = vm.createContext({ ...globals(a), card });
  await vm.runInContext(`${slice(index, "const READ_RESULT_MAX = 4000;", 'log.addEventListener("click"')}\ndecideConfirmation(card, "approve");`, context);
  return { shown: card.children.map((c) => c.textContent).join(""), status: result.textContent };
}

async function board(a: ReturnType<typeof answer>) {
  const result = new FakeEl();
  let listener: ((event: unknown) => void) | undefined;
  const context = vm.createContext({
    ...globals(a),
    confirmationsEl: { addEventListener: (_type: string, fn: (event: unknown) => void) => { listener = fn; } },
    confirmationsResultEl: result,
    loadConfirmations: () => undefined
  });
  vm.runInContext(`${slice(dashboard, "async function confirmationsCall(action, parameters) {", "function renderConfirmations(data) {")}
${slice(dashboard, "const READ_RESULT_MAX = 4000;", "async function loadConfirmations()")}
${slice(dashboard, 'confirmationsEl.addEventListener("click", (e) => {', "/** D-421")}`, context);
  listener!({ target: { closest: (s: string) => (s.includes("approve") ? { disabled: false, dataset: { confirmId: "c-1" } } : null) } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { shown: result.children.map((c) => c.textContent).join(""), status: result.textContent };
}

describe.each([["chat-siden", chat], ["dashbordet", board]] as const)("%s: resultatet av et godkjent oppslag", (_name, view) => {
  it("vises som ren tekst når svaret er merket", async () => {
    const out = await view(answer(DATA, { show_result: true }));
    expect(out.shown).toContain("Pizzasted");
    expect(out.shown).toContain("<img src=x");
    expect(out.status).toContain("tført");
  });

  it("vises ikke uten merket", async () => {
    const out = await view(answer(DATA));
    expect(out.shown).toBe("");
    expect(out.status).toContain("tført");
  });

  it("en lang tekst kuttes, og lengden oppgis", async () => {
    const out = await view(answer("a".repeat(9000), { show_result: true }));
    expect(out.shown).toBe(`${"a".repeat(4000)} … (kuttet, 9000 tegn totalt)`);
  });
});
