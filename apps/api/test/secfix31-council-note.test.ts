import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore } from "@jarvis/core";
import { MemoryTraceSink, buildCouncilProposal, closeOpenCodeFence, renderProposalNoteNo, type AiCouncil, type CouncilProposal, type ModelGateway, type ProposableAction } from "@jarvis/model-gateway";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { describeBoundParameters } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { declarationSources, inlineScripts } from "./support/html-sink-ast.ts";

/**
 * WP-SECFIX31: rådets merknad i chatten viser kortets verdier ORDRETT. Chatten tolker markdown (`renderRich`), så kortet står i et kodegjerde, og et gjerde modellen lot stå åpent lukkes først. Testet mot den EKTE rendereren i `index.html`.
 */
const indexHtml = readFileSync(fileURLToPath(new URL("../../web/index.html", import.meta.url)), "utf8");
const script = inlineScripts(indexHtml).find((s) => /function renderRich\(/.test(s.text))!;
const renderRich = vm.runInNewContext(`${declarationSources(script.text, ["escapeHtml", "inlineRich", "renderRich"]).join("\n")}; renderRich`) as (t: string) => string;
const escapeHtml = vm.runInNewContext(`${declarationSources(script.text, ["escapeHtml"]).join("\n")}; escapeHtml`) as (t: string) => string;

const ACTIONS: ProposableAction[] = [{ name: "todoist__create_task", description: "Opprett en oppgave.", input_schema: { type: "object" }, risk: "B", effect: "write" }];
function proposal(): CouncilProposal {
  const built = buildCouncilProposal({
    council_id: "c", draft: { tool: "todoist__create_task", arguments: { content: "x" }, expected_effect: "Oppretter en oppgave." }, actions: ACTIONS, consensus_status: "MAJORITY", supporting_models: ["anthropic"], dissenting_models: [], confidence: 80, risk_summary: ""
  });
  if (!built.ok) throw new Error(built.reason);
  return built.proposal;
}
/** Verdier chatten ellers ville tolket som markdown. */
const VALUE = "[klikk](https://kunde.example.test/a) **fet** _kursiv_ `kode`\n- punkt\n# overskrift\n| a | b |";
const bound = describeBoundParameters({ content: VALUE });
const cardLines = bound.split("\n").slice(1);

/** Kortlinjene står i ett kodeblokk-element, tegn for tegn, og verdiene gir ingen formatering. */
function assertVerbatim(reply: string): void {
  const html = renderRich(reply);
  expect(html).toContain(`<pre><code>${cardLines.map((l) => escapeHtml(l)).join("\n")}</code></pre>`);
  const outside = html.replace(/<pre><code>[\s\S]*?<\/code><\/pre>/g, "");
  for (const tag of ["<a ", "<b>", "<em>", "<h3", "<h4", "<li>", "<table"]) expect(outside, tag).not.toContain(tag);
}

describe("merknaden i chatten", () => {
  it("kortets verdier står ordrett i et kodegjerde, ikke som markdown", () => {
    expect(cardLines[0]).toContain("⏎");
    assertVerbatim(`Rådet anbefaler å gå videre.\n\n${renderProposalNoteNo(proposal(), 15, bound)}`);
  });

  it("et gjerde som står åpent foran notatet lukkes først, et lukket røres ikke", () => {
    const open = "Se koden:\n```\nnoe";
    expect(closeOpenCodeFence(open)).toBe(`${open}\n\`\`\``);
    const closed = "Se koden:\n```\nnoe\n```\nferdig";
    expect(closeOpenCodeFence(closed)).toBe(closed);
    expect(closeOpenCodeFence("uten gjerde")).toBe("uten gjerde");
    assertVerbatim(`${closeOpenCodeFence(open)}\n\n${renderProposalNoteNo(proposal(), 15, bound)}`);
  });

  it("samtalemotoren lukker et åpent gjerde fra rådets svar før merknaden", async () => {
    const client = { query: async (sql: string) => ({ rows: [], rowCount: typeof sql === "string" && sql.includes("SET turn_restricted") ? 1 : 0 }), release: () => undefined };
    const pool = { connect: async () => client } as unknown as pg.Pool;
    const identity: IdentityContext = { person_id: "p", tenant_id: "tenant-1", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "active" };
    const council = {
      run: async () => ({
        council_id: "c", decision: "Slik kan det se ut:\n```\neksempel", consensus_status: "MAJORITY", supporting_models: ["anthropic"], dissenting_models: [], key_evidence: [], key_disagreements: [],
        risk_summary: "", confidence: 80, recommended_action: "", proposal: proposal(), provenance: { council_id: "c" }
      })
    } as unknown as AiCouncil;
    const engine = new ConversationEngine({
      messages: new MessageStore(pool), context: new ContextBuilder(pool), tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(), council,
      gateway: { complete: async () => ({ text: "", usage: { input_tokens: 1, output_tokens: 1 }, provider: "scripted", model: "s" }) } as unknown as ModelGateway,
      councilProposals: {
        actionsFor: () => ({ actions: ACTIONS }),
        submit: async () => ({ ok: true as const, confirmation_id: "conf-1", tool: "todoist.create_task", reused: false, expires_at: "2026-10-09T12:15:00.000Z", ttl_minutes: 15, bound_summary: bound })
      }
    });
    const result = await engine.handle(identity, "bruk AI-rådet: legg til en todoist-oppgave om å ringe leverandøren");
    expect(result.confirmations).toEqual([{ confirmation_id: "conf-1", tool: "todoist.create_task", status: "confirmation_required", detail: bound }]);
    assertVerbatim(result.reply);
  });
});
