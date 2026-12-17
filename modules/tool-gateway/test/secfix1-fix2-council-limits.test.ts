import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { CARD_PREVIEW_MAX_CHARS } from "@jarvis/core";
import { CouncilProposalGate, type CouncilConfirmationGate, type CouncilProposalSubmission, type CouncilSubmitIdentity } from "../src/council-proposal-gate.ts";
import type { ToolGateway } from "../src/gateway.ts";
import { firstWaveTools } from "../src/integrations.ts";
import { resolveModelToolSurface } from "../src/model-tool-surface.ts";
import { buildToolManifest } from "../src/tool-manifest.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F2): rådets forslagsport avviser et forslag med for store argumenter FØR den leser dem tegn for tegn, med porten sin EKSISTERENDE avvisning (`invalid_parameters` / `too_long_for_card`). Aldri et unntak (som
 * samtalemotoren ellers rapporterte som `confirmation_unavailable`), og aldri en annen årsak enn størrelsen når begge deler er galt. Bekreftelsestjenesten er en stub som teller kall: et avvist forslag når den aldri.
 */
const identity: CouncilSubmitIdentity = { tenant_id: "tenant-a", person_id: "person-owner", memory_space_id: "personal", device_id: "dev-pc", session_id: "sess-1" };
const defs = firstWaveTools();
const gw = { list: () => defs } as unknown as ToolGateway;
const manifest = buildToolManifest(defs);
const surface = resolveModelToolSurface(gw, { onlyRegistered: true, includeChatActTier: true });

function makeGate(): { gate: CouncilProposalGate; proposed: unknown[] } {
  const proposed: unknown[] = [];
  const confirmations: CouncilConfirmationGate = {
    propose: async (call) => {
      proposed.push(call);
      return { ok: true, confirmation_id: `c-${proposed.length}`, reused: false, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() };
    }
  };
  return { gate: new CouncilProposalGate({ mappings: surface, manifest, definitions: defs, confirmations }), proposed };
}
const submission = (args: Record<string, JsonValue>): CouncilProposalSubmission => ({
  council_id: "council-limits-1", proposal_id: "cprop-limits-1", action: { tool: "todoist__create_task", arguments: args }, expected_effect: "Gjør noe nyttig.",
  safety: { risk: "B", effect: "write" }, consensus_status: "MAJORITY", supporting_models: ["anthropic"], dissenting_models: [], confidence: 70, risk_summary: "lav risiko"
});
const TOO_LONG = { ok: false, reason: "invalid_parameters", detail: "too_long_for_card" };
const cp = (code: number): string => String.fromCodePoint(code);
const ZERO_WIDTH_SPACE = cp(0x200b);
const overhead = JSON.stringify({ content: "" }).length;

describe("F2: rådsporten gir riktig avslag for store argumenter (ikke unntak, ikke confirmation_unavailable)", () => {
  it("grunnlinje: et vanlig forslag legges frem", async () => {
    const { gate, proposed } = makeGate();
    const res = await gate.submit(identity, "web_chat", submission({ content: "ring leverandøren" }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(proposed).toHaveLength(1);
  });

  for (const size of [125_000, 200_000, 1_000_000]) {
    it(`${size} tegn i ett argument: too_long_for_card, og bekreftelsestjenesten nås aldri`, async () => {
      const { gate, proposed } = makeGate();
      await expect(gate.submit(identity, "web_chat", submission({ content: "a".repeat(size) }))).resolves.toEqual(TOO_LONG);
      expect(proposed).toHaveLength(0);
    });
  }

  it("astrale kodepunkter: too_long_for_card", async () => {
    const { gate, proposed } = makeGate();
    await expect(gate.submit(identity, "web_chat", submission({ content: cp(0x1f600).repeat(130_000) }))).resolves.toEqual(TOO_LONG);
    await expect(gate.submit(identity, "web_chat", submission({ content: cp(0x20000).repeat(200_000) }))).resolves.toEqual(TOO_LONG);
    expect(proposed).toHaveLength(0);
  });

  it("stor verdi i en nøkkel eller et nøstet felt: too_long_for_card", async () => {
    const { gate, proposed } = makeGate();
    await expect(gate.submit(identity, "web_chat", submission({ content: "x", [`k${"a".repeat(200_000)}`]: 1 }))).resolves.toEqual(TOO_LONG);
    await expect(gate.submit(identity, "web_chat", submission({ content: "x", extra: { a: [["a".repeat(200_000)]] } }))).resolves.toEqual(TOO_LONG);
    expect(proposed).toHaveLength(0);
  });
});

describe("F2: størrelsen vurderes FØR tegnene", () => {
  it("for langt OG et usynlig tegn: årsaken er størrelsen", async () => {
    const { gate, proposed } = makeGate();
    await expect(gate.submit(identity, "web_chat", submission({ content: `${"a".repeat(5_000)}${ZERO_WIDTH_SPACE}` }))).resolves.toEqual(TOO_LONG);
    await expect(gate.submit(identity, "web_chat", submission({ content: `${ZERO_WIDTH_SPACE}${"a".repeat(200_000)}` }))).resolves.toEqual(TOO_LONG);
    expect(proposed).toHaveLength(0);
  });

  it("ett tegn over grensen med et usynlig tegn: fortsatt størrelsen; innenfor grensen: tegnproblemet", async () => {
    const { gate } = makeGate();
    const atLimit = `${"a".repeat(CARD_PREVIEW_MAX_CHARS - overhead - 1)}${ZERO_WIDTH_SPACE}`;
    expect(atLimit.length + overhead).toBe(CARD_PREVIEW_MAX_CHARS);
    const overByOne = `${"a".repeat(CARD_PREVIEW_MAX_CHARS - overhead)}${ZERO_WIDTH_SPACE}`;
    await expect(gate.submit(identity, "web_chat", submission({ content: overByOne }))).resolves.toEqual(TOO_LONG);
    await expect(gate.submit(identity, "web_chat", submission({ content: atLimit }))).resolves.toEqual({ ok: false, reason: "invalid_parameters", detail: "hidden_characters" });
  });

  it("nøyaktig grensen passerer; ett tegn mer avvises", async () => {
    const { gate, proposed } = makeGate();
    const exact = await gate.submit(identity, "web_chat", submission({ content: "x".repeat(CARD_PREVIEW_MAX_CHARS - overhead) }));
    expect(exact.ok, JSON.stringify(exact)).toBe(true);
    await expect(gate.submit(identity, "web_chat", submission({ content: "x".repeat(CARD_PREVIEW_MAX_CHARS - overhead + 1) }))).resolves.toEqual(TOO_LONG);
    expect(proposed).toHaveLength(1);
  });

  it("tegnvakten gjelder fortsatt for små forslag (usynlig tegn avvises som før)", async () => {
    const { gate, proposed } = makeGate();
    await expect(gate.submit(identity, "web_chat", submission({ content: `ring${ZERO_WIDTH_SPACE}leverandøren` }))).resolves.toEqual({ ok: false, reason: "invalid_parameters", detail: "hidden_characters" });
    expect(proposed).toHaveLength(0);
  });

  it("argumenter som ikke lar seg serialisere avvises uten unntak", async () => {
    const { gate, proposed } = makeGate();
    const unserializable = { content: 10n } as unknown as Record<string, JsonValue>;
    await expect(gate.submit(identity, "web_chat", submission(unserializable))).resolves.toEqual({ ok: false, reason: "invalid_parameters", detail: "not_serializable" });
    // serialiseringen gir ingen tekst i det hele tatt
    const hollow = { toJSON: () => undefined } as unknown as Record<string, JsonValue>;
    await expect(gate.submit(identity, "web_chat", submission(hollow))).resolves.toEqual({ ok: false, reason: "invalid_parameters", detail: "not_serializable" });
    expect(proposed).toHaveLength(0);
  });
});
