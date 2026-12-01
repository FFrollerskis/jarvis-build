import { describe, expect, it } from "vitest";
import {
  LayerViolationError,
  asCompanyKnowledge,
  asCurrentContext,
  asExpertise,
  asMemory,
  assertLayer,
  composeContext,
  containsPackContent,
  isLayerItem,
  tagLayer,
  type ContextBundle,
  type ContextParts,
  type LayerItem
} from "../src/layers.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { validPack } from "./fixtures.ts";

/**
 * Fiks-runde 1 (A-M4): lag-separasjonen kan ikke forfalskes med en `{layer, value}`-literal (medlemskap i en modul-privat mengde), `composeContext` sjekker innholdet paa nytt, og innholdsvakten har ingen
 * dybdegrense og kjenner ALLE seksjonsformer, Map/Set og JSON-tekst. Type-testene under verifiseres av `tsc` (en fjernet merkelapp gir TS2578 «unused @ts-expect-error»).
 */
const pack = ExpertPackSchema.parse(validPack());
const memoryEntry = { memory_id: "m-1", text: "Customer prefers email." };

const wrap = (depth: number, inner: unknown): unknown => {
  let cur = inner;
  for (let i = 0; i < depth; i++) cur = { w: cur };
  return cur;
};

describe("A-M4(a): en forfalsket merking aksepteres aldri", () => {
  it("composeContext avviser en {layer, value}-literal i HVER plass, ogsaa med en hel pakke som verdi (not_a_layer_item)", () => {
    for (const slot of ["memory", "company_knowledge", "expertise", "current_context"] as const) {
      const forged = { layer: slot, value: pack };
      let thrown: unknown = null;
      try {
        composeContext({ [slot]: [forged] } as never);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, slot).toBeInstanceOf(LayerViolationError);
      expect((thrown as LayerViolationError).code, slot).toBe("not_a_layer_item");
    }
    expect(() => composeContext({ memory: [{ layer: "memory", value: pack }] } as never)).toThrow(LayerViolationError);
  });

  it("kopier og etterligninger av et ekte element er ikke elementer: spread, JSON-rundtur, Object.create, Object.assign, Proxy, frosset literal", () => {
    const real = asMemory(memoryEntry);
    expect(isLayerItem(real)).toBe(true);
    const fakes: Array<[string, unknown]> = [
      ["spread", { ...real }],
      ["JSON-rundtur", JSON.parse(JSON.stringify(real)) as unknown],
      ["Object.create", Object.create(real) as unknown],
      ["Object.assign", Object.assign({}, real)],
      ["Proxy", new Proxy(real, {})],
      ["frosset literal", Object.freeze({ layer: "memory", value: memoryEntry })],
      ["literal med ekstra felt", { layer: "memory", value: memoryEntry, extra: 1 }],
      ["klasseinstans", new (class Forged { layer = "memory"; value = memoryEntry; })()]
    ];
    for (const [name, fake] of fakes) {
      expect(isLayerItem(fake), name).toBe(false);
      expect(() => assertLayer(fake, "memory"), name).toThrow(LayerViolationError);
      try {
        assertLayer(fake, "memory");
      } catch (e) {
        expect((e as LayerViolationError).code, name).toBe("not_a_layer_item");
      }
      expect(() => composeContext({ memory: [fake] } as never), name).toThrow(LayerViolationError);
    }
  });

  it("alle fire utstedere (as*, tagLayer) gir elementer som godtas i riktig plass og bare der (medlemskap + lag)", () => {
    const items = { memory: asMemory(memoryEntry), company_knowledge: asCompanyKnowledge({ f: 1 }), expertise: asExpertise(pack), current_context: asCurrentContext({ t: 1 }), tagged: tagLayer("current_context", { z: 1 }) };
    for (const [key, item] of Object.entries(items)) expect(isLayerItem(item), key).toBe(true);
    const ctx = composeContext({ memory: [items.memory], company_knowledge: [items.company_knowledge], expertise: [items.expertise], current_context: [items.current_context, items.tagged] });
    expect(ctx.current_context).toHaveLength(2);
    expect(() => composeContext({ memory: [items.company_knowledge] } as never)).toThrow(LayerViolationError);
  });
});

describe("A-M4(b): composeContext sjekker innholdet paa nytt i alle ikke-ekspertise-plasser", () => {
  it("en verdi som faar pakkeinnhold ETTER merking (muterbar verdi) avvises ved sammensetting (pack_content_not_allowed)", () => {
    for (const slot of ["memory", "company_knowledge", "current_context"] as const) {
      const holder: { entries: unknown[] } = { entries: [] };
      const item = tagLayer(slot, holder);
      holder.entries.push(pack.procedures[0]);
      let thrown: unknown = null;
      try {
        composeContext({ [slot]: [item] } as never);
      } catch (e) {
        thrown = e;
      }
      expect(thrown, slot).toBeInstanceOf(LayerViolationError);
      expect((thrown as LayerViolationError).code, slot).toBe("pack_content_not_allowed");
      expect((thrown as LayerViolationError).expected, slot).toBe(slot);
    }
    // Ekspertise-plassen skal tvert imot kunne holde pakkeinnhold.
    expect(() => composeContext({ expertise: [asExpertise(pack)] })).not.toThrow();
  });
});

describe("A-M4(c): containsPackContent - ingen dybdegrense, alle seksjonsformer, Map/Set, JSON-tekst, skjulte egenskaper", () => {
  const SECTIONS: Array<[string, unknown]> = [
    ["hel pakke", pack],
    ["manifest", pack.expert],
    ["claim", pack.claims[0]],
    ["prosedyre", pack.procedures[0]],
    ["beslutningstre", pack.decision_trees[0]],
    ["eksempel", pack.examples[0]],
    ["sjekkliste", pack.checklists[0]],
    ["kjent ukjent", pack.known_unknowns[0]],
    ["kilde", pack.sources[0]],
    ["kildeliste", pack.sources],
    ["claimliste", pack.claims]
  ];

  it("hver pakkeseksjon ALENE er pakkeinnhold, og tagLayer nekter den for memory/company_knowledge/current_context (ekspertise tar den)", () => {
    for (const [name, value] of SECTIONS) {
      expect(containsPackContent(value), name).toBe(true);
      for (const layer of ["memory", "company_knowledge", "current_context"] as const) {
        expect(() => tagLayer(layer, value), `${name}/${layer}`).toThrow(LayerViolationError);
      }
      expect(() => tagLayer("expertise", value), name).not.toThrow();
    }
  });

  it("dybde: en pakke/seksjon pakket 0..60 nivaaer dypt (objekter og lister) oppdages alltid", () => {
    for (const [name, value] of SECTIONS) {
      for (const depth of [0, 1, 2, 3, 4, 5, 6, 10, 25, 60]) {
        expect(containsPackContent(wrap(depth, value)), `${name} dybde ${depth}`).toBe(true);
        expect(containsPackContent(wrap(depth, [value])), `${name} liste dybde ${depth}`).toBe(true);
      }
    }
  });

  it("uten dybdegrense og uten stakkoverflyt: 100 000 nivaaer med pakke nederst oppdages, og 100 000 nivaaer godartet innhold er rent", () => {
    const deepPack = wrap(100_000, pack.claims[0]);
    expect(containsPackContent(deepPack)).toBe(true);
    expect(containsPackContent(wrap(100_000, memoryEntry))).toBe(false);
    expect(() => tagLayer("memory", deepPack)).toThrow(LayerViolationError);
  });

  it("Map (noekkel og verdi), Set, nestet i hverandre, og sykliske strukturer med pakke inni", () => {
    expect(containsPackContent(new Map([["p", pack]]))).toBe(true);
    expect(containsPackContent(new Map([[pack, "x"]]))).toBe(true);
    expect(containsPackContent(new Set([pack]))).toBe(true);
    expect(containsPackContent(new Set([new Map([["k", [pack.procedures[0]]]])]))).toBe(true);
    expect(containsPackContent(new Map([["a", memoryEntry]]))).toBe(false);
    expect(containsPackContent(new Set([memoryEntry, "x", 3]))).toBe(false);
    const cyclic: Record<string, unknown> = { id: 1 };
    cyclic["self"] = cyclic;
    expect(containsPackContent(cyclic)).toBe(false);
    cyclic["pack"] = pack;
    expect(containsPackContent(cyclic)).toBe(true);
    const a: unknown[] = [];
    a.push(a, { b: a });
    expect(containsPackContent(a)).toBe(false);
    a.push(pack.sources[0]);
    expect(containsPackContent(a)).toBe(true);
  });

  it("JSON-tekst: en serialisert pakke/seksjon (ogsaa dobbeltkodet, i liste, avkortet eller ugyldig) er pakkeinnhold; godartet JSON og prosa er det ikke", () => {
    const json = JSON.stringify(pack);
    expect(containsPackContent(json)).toBe(true);
    expect(containsPackContent(JSON.stringify(pack.procedures[0]))).toBe(true);
    expect(containsPackContent(JSON.stringify({ note: json }))).toBe(true);
    expect(containsPackContent(JSON.stringify([json]))).toBe(true);
    expect(containsPackContent(JSON.stringify(JSON.stringify(json)))).toBe(true);
    expect(containsPackContent({ wrapper: json })).toBe(true);
    expect(containsPackContent(json.slice(0, 400))).toBe(true);
    expect(containsPackContent('{"claim_id": "x", broken')).toBe(true);
    expect(containsPackContent('{"schema_version":"expert-pack/1"}')).toBe(true);
    for (const benign of ["expert-pack/1", "The claim_id column is stored here.", JSON.stringify(memoryEntry), JSON.stringify([memoryEntry, 1, null]), "[1,2,3]", "{", "[", "", "   ", "plain prose about packs"]) {
      expect(containsPackContent(benign), JSON.stringify(benign)).toBe(false);
    }
    expect(() => tagLayer("memory", json)).toThrow(LayerViolationError);
    expect(() => tagLayer("memory", { note: JSON.stringify(memoryEntry) })).not.toThrow();
  });

  it("skjulte egenskaper: ikke-tellbare, getter, prototypekjeden og symbolnoekler", () => {
    expect(containsPackContent(Object.defineProperty({}, "x", { enumerable: false, value: pack }))).toBe(true);
    expect(containsPackContent(Object.defineProperty({}, "x", { enumerable: true, get: () => pack }))).toBe(true);
    expect(containsPackContent(Object.defineProperty({}, "x", { enumerable: false, get: () => pack }))).toBe(true);
    expect(containsPackContent(Object.create({ p: pack }))).toBe(true);
    expect(containsPackContent({ [Symbol("s")]: pack })).toBe(true);
    expect(containsPackContent(Object.create(Object.create({ deep: [pack] })))).toBe(true);
    expect(containsPackContent(Object.create({ p: memoryEntry }))).toBe(false);
  });

  it("fail-closed: en verdi som ikke lar seg inspisere (tilbakekalt proxy, kastende getter) regnes som pakkeinnhold", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(containsPackContent(revoked.proxy)).toBe(true);
    expect(containsPackContent({ nested: revoked.proxy })).toBe(true);
    const throwing = Object.defineProperty({}, "boom", { enumerable: true, get: () => { throw new Error("nope"); } });
    expect(containsPackContent(throwing)).toBe(true);
    expect(() => tagLayer("memory", throwing)).toThrow(LayerViolationError);
  });

  it("negative kontroller: godartede verdier av alle slag er ikke pakkeinnhold (ingen falske positiver)", () => {
    for (const benign of [null, undefined, 0, 1, true, "x", Symbol("s"), () => 1, memoryEntry, { id: 1, source: "wiki", claim: "no id key" }, [1, 2, [3, [4]]], new Date(0), /x/, { schema_version: "other/1" }, { claim_ident: "c-1" }, { evidence_scope: "global", taint: {} }]) {
      expect(containsPackContent(benign), String(benign)).toBe(false);
    }
    // Noekkelen maa ha en TEKSTVERDI: `claim_id: undefined` eller et tall er ikke en seksjonsid.
    expect(containsPackContent({ claim_id: 5 })).toBe(false);
    expect(containsPackContent({ claim_id: "c-1" })).toBe(true);
    expect(containsPackContent({ schema_version: "expert-pack/1" })).toBe(true);
  });
});

describe("A-M4(d): typenivaaet - merkelappen og plassene (tsc verifiserer @ts-expect-error; en fjernet merkelapp/utvidet plass gir TS2578)", () => {
  it("en strukturelt lik literal kan ikke tilordnes et lag-element (merkelappen), og elementene er ikke utbyttbare paa tvers av lag", () => {
    // @ts-expect-error - literalen mangler merkelappen: bare tagLayer kan utstede et LayerItem
    const literal: LayerItem<"memory", number> = { layer: "memory", value: 1 };
    // @ts-expect-error - et memory-element er ikke et expertise-element
    const crossed: LayerItem<"expertise", unknown> = asMemory(memoryEntry);
    const ok: LayerItem<"memory", unknown> = asMemory(memoryEntry);
    expect([literal, crossed, ok]).toHaveLength(3);
  });

  it("plassene i konteksten er typet per lag (ContextBundle og ContextParts)", () => {
    const bundle: ContextBundle = composeContext({});
    // @ts-expect-error - memory-plassen tar ikke et expertise-element
    const wrongSlot: ContextBundle["memory"] = [asExpertise(1)];
    // @ts-expect-error - company_knowledge-plassen tar ikke et memory-element
    const wrongParts: ContextParts = { company_knowledge: [asMemory(memoryEntry)] };
    // @ts-expect-error - current_context-plassen tar ikke et company_knowledge-element
    const wrongContext: ContextParts = { current_context: [asCompanyKnowledge({ f: 1 })] };
    // @ts-expect-error - expertise-plassen tar ikke et current_context-element
    const wrongExpertise: ContextBundle["expertise"] = [asCurrentContext({ t: 1 })];
    expect([bundle, wrongSlot, wrongParts, wrongContext, wrongExpertise]).toHaveLength(5);
  });
});

describe("mutant-triage: en pakke pakket inn i en JSON-STRENG avsloeres ogsaa naar noeklene er escapet (unicode-escape) og strengen er nestet flere ganger", () => {
  // `c` skrevet som tegnene backslash-u-0063 (ikke som escape i kilden): byggeren velger kodingen, saa dekoding maa skje foer noekkelen leses.
  const escapedKeyObject = `{"${"\\"}u0063laim_id":"x"}`;
  it("JSON-streng som inneholder et objekt med unicode-escapet pakkenoekkel gir treff, ogsaa tre lag dypt; en vanlig JSON-streng og tall/bool gir ikke treff", () => {
    expect(containsPackContent(JSON.stringify(escapedKeyObject))).toBe(true);
    expect(containsPackContent(JSON.stringify(JSON.stringify(JSON.stringify(escapedKeyObject))))).toBe(true);
    expect(containsPackContent([JSON.stringify(escapedKeyObject)])).toBe(true);
    expect(containsPackContent({ wrapper: JSON.stringify(escapedKeyObject) })).toBe(true);
    // Uten dekoding er den escapede noekkelen ikke et treff, og vanlig tekst er det ikke heller.
    expect(containsPackContent(escapedKeyObject)).toBe(true); // et JSON-objekt: dekodes som objekt
    for (const benign of ['"hello world"', "123", "true", "null", '"claim"', '"{}"', '"[]"', "\"\"", '"', "{", "[x", '"{\\"a\\":1}"']) expect(containsPackContent(benign), benign).toBe(false);
  });
});
