import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { LlmExtractionAdapter, type ExistingMemoryHint, type ExtractionContext } from "../src/extraction.ts";

/** WP-SECFIX27: nivået og entitetene uttrekket setter når konteksten bygger på en begrenset tur. Syntetiske data. */
const identity: IdentityContext = { person_id: "person-eier", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "s-27-m", device_id: "d-27", channel: "web", auth_strength: "active" };
const OWNER_TEXT = "ja, eplene i hagen min er gode";
const CONTENT = "eierens hage har kappelunde";

const extract = async (context: ExtractionContext, extra: { existing?: ExistingMemoryHint[]; content?: string; entities?: Array<{ kind: string; name: string }> } = {}) => {
  const candidate = { type: "preference", subject: "eieren.hage", content: extra.content ?? CONTENT, confidence: 0.95, ...(extra.entities ? { entities: extra.entities } : {}) };
  const extractor = new LlmExtractionAdapter({ complete: async () => ({ text: "", structured_output: { candidates: [candidate] } }) });
  return (await extractor.extract(OWNER_TEXT, identity, "trusted", extra.existing ?? [], context))[0]!;
};
const restricted: ExtractionContext = { restricted_context: true };

describe("gulvet i en begrenset kontekst", () => {
  it("et faktum som ikke er eierens ord får strengeste gulv, også når et minne har samme innhold (skrivelaget avgjør om gjentakelsen hever raden)", async () => {
    expect((await extract(restricted)).sensitivity_floor).toBe("special");
    expect((await extract(restricted, { existing: [{ type: "preference", subject: "eieren.hage", content: CONTENT, sensitivity: "normal" }] })).sensitivity_floor).toBe("special");
  });

  it("eierens egne ord og en vanlig kontekst får ikke noe gulv", async () => {
    expect((await extract(restricted, { content: "eplene i hagen er gode" })).sensitivity_floor).toBeUndefined();
    expect((await extract({})).sensitivity_floor).toBeUndefined();
  });
});

describe("entitetene i en begrenset kontekst", () => {
  const entities = [{ kind: "sted", name: "hagen" }, { kind: "kappelunde rom", name: "eplene" }, { kind: "person", name: "kappelunde" }];

  it("bare de definerte typene og eierens egne ord", async () => {
    expect((await extract(restricted, { entities })).entities).toEqual([{ kind: "sted", name: "hagen" }]);
  });

  it("uten begrenset kontekst er de uendret", async () => {
    expect((await extract({}, { entities })).entities).toEqual(entities);
  });
});
