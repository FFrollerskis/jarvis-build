import { describe, expect, it } from "vitest";
import {
  KNOWLEDGE_LAYERS,
  LayerViolationError,
  asCompanyKnowledge,
  asCurrentContext,
  asExpertise,
  asMemory,
  assertLayer,
  composeContext,
  containsPackContent,
  crossLayer,
  isKnowledgeLayer,
  isLayerItem,
  tagLayer,
  type AnyLayerItem,
  type KnowledgeLayer,
  type LayerItem
} from "../src/layers.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { claim, validPack } from "./fixtures.ts";

const pack = ExpertPackSchema.parse(validPack());
const memoryEntry = { memory_id: "m-1", text: "Customer prefers email." };
const companyFact = { fact_id: "f-1", text: "Our list price is 40." };

describe("K3: fire lag skilt (X08)", () => {
  it("de fire lagene er nøyaktig Memory / Company Knowledge / Expertise / Current Context", () => {
    expect([...KNOWLEDGE_LAYERS]).toEqual(["memory", "company_knowledge", "expertise", "current_context"]);
    for (const l of KNOWLEDGE_LAYERS) expect(isKnowledgeLayer(l)).toBe(true);
    expect(isKnowledgeLayer("company")).toBe(false);
    expect(isKnowledgeLayer(1)).toBe(false);
  });

  it("merking: lag og verdi er synlige i kjoeretiden, elementet er frosset og verdien er den samme referansen", () => {
    const item = asExpertise(pack);
    expect(item.layer).toBe("expertise");
    expect(item.value).toBe(pack);
    expect(Object.isFrozen(item)).toBe(true);
    expect(asMemory(memoryEntry).layer).toBe("memory");
    expect(asCompanyKnowledge(companyFact).layer).toBe("company_knowledge");
    expect(asCurrentContext({ task: "t" }).layer).toBe("current_context");
  });

  it("isLayerItem godtar merkede elementer og avviser alt annet", () => {
    expect(isLayerItem(asMemory(memoryEntry))).toBe(true);
    for (const bad of [null, undefined, 1, "memory", {}, { layer: "memory" }, { layer: "somewhere", value: 1 }, { value: 1 }, []]) expect(isLayerItem(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("K3: typene skiller lagene (@ts-expect-error verifiseres av tsc)", () => {
  it("et ekspertise-element kan ikke tilordnes en minne-/selskapsplass, og omvendt", () => {
    const expertise = asExpertise(pack);
    // @ts-expect-error - expertise er ikke memory
    const asMem: LayerItem<"memory", unknown> = expertise;
    // @ts-expect-error - memory er ikke expertise
    const asExp: LayerItem<"expertise", unknown> = asMemory(memoryEntry);
    // @ts-expect-error - company_knowledge er ikke current_context
    const asCtx: LayerItem<"current_context", unknown> = asCompanyKnowledge(companyFact);
    expect([asMem, asExp, asCtx]).toHaveLength(3);
  });

  it("en pakke (eller en claim) kan ikke gis til memory/company_knowledge/current_context: type- og kjoeretidsfeil", () => {
    // @ts-expect-error - en pakke er aldri minne
    expect(() => asMemory(pack)).toThrow(LayerViolationError);
    // @ts-expect-error - en pakke er aldri selskapskunnskap
    expect(() => asCompanyKnowledge(pack)).toThrow(LayerViolationError);
    // @ts-expect-error - en pakke er aldri aktuell kontekst
    expect(() => asCurrentContext(pack)).toThrow(LayerViolationError);
    // @ts-expect-error - en pakke-claim er aldri minne
    expect(() => asMemory(pack.claims[0])).toThrow(LayerViolationError);
  });

  it("composeContext tar kun riktig lag i hver plass (typefeil ved feil plass)", () => {
    // @ts-expect-error - et ekspertise-element i minneplassen
    const bad = (): unknown => composeContext({ memory: [asExpertise(pack)] });
    expect(bad).toThrow(LayerViolationError);
    const ok = composeContext({ memory: [asMemory(memoryEntry)], expertise: [asExpertise(pack)] });
    expect(ok.memory).toHaveLength(1);
  });
});

describe("K3: pakkeinnhold kan aldri bli selskapsminne (negativ test, ogsaa med vilje og ved cast)", () => {
  it("containsPackContent finner en hel pakke, en claim og pakkeinnhold gjemt i en struktur", () => {
    expect(containsPackContent(pack)).toBe(true);
    expect(containsPackContent(pack.claims[0])).toBe(true);
    expect(containsPackContent({ wrapper: { list: [pack] } })).toBe(true);
    expect(containsPackContent([{ x: [claim("c-9")] }])).toBe(true);
    expect(containsPackContent(memoryEntry)).toBe(false);
    expect(containsPackContent(null)).toBe(false);
    expect(containsPackContent("expert-pack/1")).toBe(false);
    const cyc: Record<string, unknown> = { a: 1 };
    cyc["self"] = cyc;
    expect(containsPackContent(cyc)).toBe(false);
  });

  it("tagLayer nekter pakkeinnhold i alle lag unntatt expertise, ogsaa med cast og skjult i wrapper", () => {
    for (const layer of ["memory", "company_knowledge", "current_context"] as const) {
      for (const payload of [pack, pack.claims[0], { nested: [pack] }, JSON.parse(JSON.stringify(pack)) as unknown]) {
        let thrown: unknown = null;
        try {
          tagLayer(layer, payload);
        } catch (e) {
          thrown = e;
        }
        expect(thrown, layer).toBeInstanceOf(LayerViolationError);
        expect((thrown as LayerViolationError).code).toBe("pack_content_not_allowed");
        expect((thrown as LayerViolationError).expected).toBe(layer);
      }
    }
    expect(tagLayer("expertise", pack).layer).toBe("expertise");
  });

  it("ingen eksportert funksjon flytter en verdi mellom lag: crossLayer avviser ALLE ulike par", () => {
    const items: AnyLayerItem[] = [asMemory(memoryEntry), asCompanyKnowledge(companyFact), asExpertise(pack), asCurrentContext({ task: "t" })];
    let forbidden = 0;
    for (const item of items) {
      for (const target of KNOWLEDGE_LAYERS) {
        const r = crossLayer(item, target);
        if (item.layer === target) {
          expect(r).toEqual({ ok: true, item });
        } else {
          expect(r).toEqual({ ok: false, code: "layer_crossing_forbidden", from: item.layer, to: target });
          forbidden += 1;
        }
      }
    }
    expect(forbidden).toBe(12);
    const specific = crossLayer(asExpertise(pack), "company_knowledge");
    expect(specific.ok).toBe(false);
    const back = crossLayer(asCompanyKnowledge(companyFact), "expertise");
    expect(back.ok).toBe(false);
  });
});

describe("K3: kjoeretidssjekker og kontekst", () => {
  const all = (layer: KnowledgeLayer): AnyLayerItem => tagLayer(layer, layer === "expertise" ? pack : { v: layer });

  it("assertLayer godtar riktig lag og kaster layer_mismatch for hvert av de 12 feil-parene", () => {
    let mismatches = 0;
    for (const actual of KNOWLEDGE_LAYERS) {
      for (const expected of KNOWLEDGE_LAYERS) {
        const item = all(actual);
        if (actual === expected) {
          expect(() => assertLayer(item, expected)).not.toThrow();
        } else {
          try {
            assertLayer(item, expected);
            expect.unreachable("skulle kastet");
          } catch (e) {
            expect(e).toBeInstanceOf(LayerViolationError);
            expect((e as LayerViolationError).code).toBe("layer_mismatch");
            expect((e as LayerViolationError).expected).toBe(expected);
            expect((e as LayerViolationError).actual).toBe(actual);
            mismatches += 1;
          }
        }
      }
    }
    expect(mismatches).toBe(12);
  });

  it("assertLayer: ikke-lag-elementer gir not_a_layer_item", () => {
    for (const bad of [null, {}, { layer: "x", value: 1 }, 5]) {
      try {
        assertLayer(bad, "memory");
        expect.unreachable("skulle kastet");
      } catch (e) {
        expect((e as LayerViolationError).code).toBe("not_a_layer_item");
      }
    }
  });

  it("composeContext: fire adskilte plasser, frosset, ingen element flyttet eller konvertert; feil plass avvises ogsaa med cast", () => {
    const mem = asMemory(memoryEntry);
    const exp = asExpertise(pack);
    const ctx = composeContext({ memory: [mem], expertise: [exp] });
    expect(Object.keys(ctx)).toEqual(["memory", "company_knowledge", "expertise", "current_context"]);
    expect(ctx.memory[0]).toBe(mem);
    expect(ctx.expertise[0]).toBe(exp);
    expect(ctx.company_knowledge).toEqual([]);
    expect(ctx.current_context).toEqual([]);
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.memory)).toBe(true);
    for (const slot of ["memory", "company_knowledge", "current_context"] as const) {
      expect(() => composeContext({ [slot]: [exp] } as never), slot).toThrow(LayerViolationError);
    }
    expect(() => composeContext({ expertise: [mem] } as never)).toThrow(LayerViolationError);
    expect(() => composeContext({ expertise: [{ layer: "expertise" }] } as never)).toThrow(LayerViolationError);
  });
});
