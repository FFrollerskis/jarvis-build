import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { AiEgressCheck, AiEgressFacts, IdentityContext, ProviderVerificationRow } from "@jarvis/contracts";
import { AiEgressGate, type AiEgressFactsReader } from "@jarvis/core";
import { MemoryTraceSink, ModelGateway, classifyContentSensitivity } from "@jarvis/model-gateway";
import type { ModelProviderAdapter, ModelRequest } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { AI_EGRESS_DENIED_REPLY, ConversationEngine, type ConversationDeps } from "../src/conversation.ts";
import { reserveModelNote, stripSystemNotes } from "../src/tool-turn-route.ts";

/**
 * WP-MC6b (K3, K4): det eieren ser når AI-grensen sier nei. Ekte `ConversationEngine` + `ModelGateway` + `AiEgressGate`; fakta og adaptere er falske (ingen nettverk). Uverifisert sky i `enforce`: fast, tydelig svar (aldri 500),
 * adapteren kalles aldri, svaret lagres i samtalen; `observe` og verifisert leverandør endrer ingenting.
 */
const identity: IdentityContext = { person_id: "p1", tenant_id: "t-mc6b", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "active" };
const ROUTINE = "hva synes du om været i dag?";

const fakePool = (): pg.Pool => {
  const query = async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }], rowCount: 1 } : { rows: [], rowCount: 0 });
  return { connect: async () => ({ query, release: () => undefined }), query } as unknown as pg.Pool;
};

const passed = (tenant: string, provider: string): ProviderVerificationRow => ({
  verification_id: "pver_" + "a".repeat(26), tenant_id: tenant, provider, kind: "legal", status: "passed", evidence_ref: "doc:1", blocks: ["ai_data_egress"], verified_at: "2026-01-01T00:00:00.000Z",
  expires_at: null, created_by: "system:test", created_at: "2026-01-01T00:00:00.000Z", status_changed_at: "2026-01-01T00:00:00.000Z"
});

const facts = (verified: ReadonlySet<string>): AiEgressFactsReader => ({
  facts: async (q: { tenant_id: string; provider_id: string; service: AiEgressCheck["service"] }): Promise<AiEgressFacts> => {
    const local = q.provider_id === "local_llm";
    return {
      registry: local ? null : { provider_id: q.provider_id, service: "llm", registry_version: 1, locality: "external", max_data_class: "S2", verification_status: verified.has(q.provider_id) ? "VERIFIED" : "NOT_VERIFIED", verification_expires_at: null, enabled: true, endpoint_hosts: [] },
      subprocessors: [], org_policy: [], verification_rows: verified.has(q.provider_id) ? [passed(q.tenant_id, q.provider_id)] : []
    };
  }
});

interface Saved { role: string; content: string }
function harness(mode: "observe" | "enforce", opts: { local?: boolean; verified?: string[] } = {}) {
  const calls: string[] = [];
  const adapter = (name: string): ModelProviderAdapter => ({
    name, model: `${name}-test`, available: () => true,
    complete: async (request: ModelRequest, onToken) => {
      calls.push(name);
      const text = `svar fra ${name}`;
      onToken?.(text);
      void request;
      return { text, usage: { input_tokens: 1, output_tokens: 1 }, provider: name, model: `${name}-test` };
    }
  });
  const gateway = new ModelGateway({
    pool: fakePool(), trace: new MemoryTraceSink(),
    providers: [adapter("anthropic"), ...(opts.local ? [adapter("local_llm")] : [])],
    aiEgress: new AiEgressGate({ mode, reader: facts(new Set(opts.verified)), audit: { record: async () => undefined }, log: () => undefined })
  });
  const rows: Saved[] = [];
  const messages = {
    save: async (_identity: unknown, role: string, content: string) => { rows.push({ role, content }); return `m${rows.length}`; },
    markRestricted: async () => true, markTurnRestricted: async () => true, settleTurn: async () => true,
    history: async () => rows.map((r, i) => ({ message_id: `m${i + 1}`, role: r.role, content: r.content, restricted: false }))
  } as unknown as ConversationDeps["messages"];
  const context = { build: async () => ({ history: rows.map((r, i) => ({ message_id: `m${i + 1}`, role: r.role, content: r.content, restricted: false })), open_tasks: [] }) } as unknown as ConversationDeps["context"];
  const engine = new ConversationEngine({ messages, context, gateway, trace: new MemoryTraceSink(), tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker });
  return { engine, rows, calls };
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); vi.spyOn(console, "warn").mockImplementation(() => undefined); vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });

describe("chat med AI-grensen", () => {
  it("enforce uten lokal modell: fast forklaring (routed blocked), lagret i samtalen, og skyen kalles aldri", async () => {
    const h = harness("enforce");
    const streamed: string[] = [];
    const out = await h.engine.handle(identity, ROUTINE, (t) => void streamed.push(t));
    expect(out).toEqual({ reply: AI_EGRESS_DENIED_REPLY, routed: "blocked" });
    expect(streamed).toEqual([AI_EGRESS_DENIED_REPLY]);
    expect(h.calls).toEqual([]);
    expect(h.rows.filter((r) => r.role === "assistant").map((r) => r.content)).toEqual([AI_EGRESS_DENIED_REPLY]);
  });

  it("enforce med lokal modell: den lokale svarer og sier fra, skyen kalles aldri", async () => {
    const h = harness("enforce", { local: true });
    const out = await h.engine.handle(identity, ROUTINE);
    expect(out.routed).toBe("model");
    expect(out.reply).toContain("svar fra local_llm");
    expect(h.calls).toEqual(["local_llm"]);
  });

  it("merknaden sier at kallet ble nektet av AI-egress-regelen, ikke at leverandøren var utilgjengelig", async () => {
    const h = harness("enforce", { local: true });
    const out = await h.engine.handle(identity, ROUTINE);
    // gemma-kjeden er ikke konfigurert i dette oppsettet (ekte «ikke tilgjengelig»); anthropic ble nektet av porten.
    expect(out.reply).toContain("(Reservemodell brukt: gemma_local og gemma_hosted var ikke tilgjengelige og kallet til anthropic ble nektet av AI-egress-regelen, så svaret kom fra den lokale modellen local_llm.)");
    expect(out.reply).not.toMatch(/anthropic[^,]*ikke tilgjengelig/);
  });

  it("merknaden skiller nektede fra utilgjengelige leverandører, i alle former, og er byte-identisk uten nekt", () => {
    const refused = new Set(["anthropic", "openai"]);
    const mixed = reserveModelNote(["gemma_hosted", "anthropic"], "local_llm", false, [], refused);
    expect(mixed).toBe("\n\n(Reservemodell brukt: gemma_hosted var ikke tilgjengelig og kallet til anthropic ble nektet av AI-egress-regelen, så svaret kom fra den lokale modellen local_llm.)");
    expect(reserveModelNote(["anthropic", "openai"], "local_llm", false, [], refused)).toBe("\n\n(Reservemodell brukt: kallene til anthropic og openai ble nektet av AI-egress-regelen, så svaret kom fra den lokale modellen local_llm.)");
    expect(reserveModelNote(["anthropic"], "anthropic", true, ["gemma_hosted"], refused)).toBe("\n\n(Reservemodell brukt: kallet til anthropic ble nektet av AI-egress-regelen i en runde, så en del av svaret kom fra skymodellen gemma_hosted.)");
    expect(reserveModelNote(["gemma_local", "gemma_hosted"], "local_llm", false, [], new Set())).toBe(reserveModelNote(["gemma_local", "gemma_hosted"], "local_llm", false));
    expect(classifyContentSensitivity({ texts: [mixed] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(stripSystemNotes(`Svaret.${mixed}`)).toBe("Svaret.");
  });

  it("enforce med verifisert leverandør og observe: skyen svarer som før", async () => {
    for (const h of [harness("enforce", { verified: ["anthropic"] }), harness("observe")]) {
      const out = await h.engine.handle(identity, ROUTINE);
      expect(out.reply).toContain("svar fra anthropic"); // (merknaden om reservemodell hører til ruten, ikke porten)
      expect(h.calls).toEqual(["anthropic"]);
    }
  });

  it("forklaringen gjør ikke samtalen begrenset og navngir ingen leverandør", () => {
    expect(classifyContentSensitivity({ texts: [AI_EGRESS_DENIED_REPLY], memory_spaces: ["personal"] }).sensitivity).not.toBe("SECRET_RESTRICTED");
    expect(AI_EGRESS_DENIED_REPLY).not.toMatch(/anthropic|openai|gemini|gemma|kimi|hermes|ollama|no_eligible|egress|Error/i);
  });
});
