import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { LayerViolationError, asMemory, containsPackContent, tagLayer } from "../src/layers.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { validPack } from "./fixtures.ts";

/**
 * Fiks-runde 2, A-D3: `containsPackContent` hadde ingen arbeidsgrense. En LAT graf (getter/Proxy som returnerer ferske objekter for hver tilgang) ga en uendelig lokke (ORM-lignende lat-relasjoner).
 * Naa har den et nodebudsjett (1 000 000 verdier): overskrides det regnes verdien som pakkeinnhold (fail-closed). Kjoeringene gaar i en vm med tidsgrense, saa en tilbakefalt (uendelig) lokke feiler testen
 * i stedet for aa henge hele testkjoeringen.
 */
const TIME_LIMIT_MS = 8000;
/** Kjoerer `expr` i en ny vm-kontekst med tidsgrense; globalene er verdiene testen gir. */
const inVm = <T>(expr: string, globals: Record<string, unknown>): T => runInNewContext(expr, globals, { timeout: TIME_LIMIT_MS }) as T;

const lazyGetter = (): Record<string, unknown> => ({
  get next() {
    return lazyGetter();
  }
});
const lazyProxy = (): object =>
  new Proxy(
    {},
    {
      ownKeys: () => ["a"],
      getOwnPropertyDescriptor: () => ({ value: lazyProxy(), enumerable: true, configurable: true, writable: true })
    }
  );

describe("A-D3: containsPackContent har en arbeidsgrense (fail-closed) mot uendelige late grafer", () => {
  it("uendelig lat getter-kjede regnes som pakkeinnhold, og kallet returnerer", () => {
    expect(inVm<boolean>("containsPackContent(lazy())", { containsPackContent, lazy: lazyGetter })).toBe(true);
  });

  it("uendelig lat Proxy-kjede regnes som pakkeinnhold, og kallet returnerer", () => {
    expect(inVm<boolean>("containsPackContent(lazy())", { containsPackContent, lazy: lazyProxy })).toBe(true);
  });

  it("tagLayer nekter en uendelig lat verdi (pack_content_not_allowed) i stedet for aa henge, og en over-budsjett-verdi for alle tre ikke-ekspertise-lag", () => {
    const thrown = inVm<unknown>("(() => { try { tag('memory', lazy()); return null; } catch (e) { return e; } })()", { tag: tagLayer, lazy: lazyGetter });
    expect(thrown).toBeInstanceOf(LayerViolationError);
    expect((thrown as LayerViolationError).code).toBe("pack_content_not_allowed");
    const wide = Array.from({ length: 1_100_000 }, (_, i) => i);
    for (const layer of ["memory", "company_knowledge", "current_context"] as const) {
      expect(() => tagLayer(layer, wide), layer).toThrow(new LayerViolationError("pack_content_not_allowed", layer, "expertise"));
    }
    // `expertise` er det eneste laget som tar imot pakkeinnhold, saa budsjettet gir ingen feil der.
    expect(() => tagLayer("expertise", wide)).not.toThrow();
  });

  it("uendelig forgrening (hver tilgang gir en ny liste med to late noder) regnes som pakkeinnhold", () => {
    const branching = (): Record<string, unknown> => ({
      get kids() {
        return [branching(), branching()];
      }
    });
    expect(inVm<boolean>("containsPackContent(mk())", { containsPackContent, mk: branching })).toBe(true);
  });

  it("en iterator uten slutt (Set/Map/liste med egen Symbol.iterator) stoppes INNE I lokken, ikke bare mellom noder", () => {
    const endless = function* (): Generator<unknown> {
      for (let i = 0; ; i++) yield { i };
    };
    const endlessSet = new Set<unknown>();
    Object.defineProperty(endlessSet, Symbol.iterator, { value: endless });
    expect(inVm<boolean>("containsPackContent(s)", { containsPackContent, s: endlessSet })).toBe(true);
    const endlessMap = new Map<unknown, unknown>();
    Object.defineProperty(endlessMap, Symbol.iterator, {
      value: function* () {
        for (let i = 0; ; i++) yield [i, { i }];
      }
    });
    expect(inVm<boolean>("containsPackContent(m)", { containsPackContent, m: endlessMap })).toBe(true);
    const endlessArray: unknown[] = [];
    Object.defineProperty(endlessArray, Symbol.iterator, { value: endless });
    expect(inVm<boolean>("containsPackContent(a)", { containsPackContent, a: endlessArray })).toBe(true);
  });

  it("budsjettet teller HVER verdi: en Set over budsjettet, og et Map teller baade noekkel og verdi (600 000 par er over, 400 000 par er under)", () => {
    expect(containsPackContent(new Set(Array.from({ length: 1_100_000 }, (_, i) => i)))).toBe(true);
    const pairs = (n: number): Array<[number, number]> => Array.from({ length: n }, (_, i) => [i, i]);
    expect(containsPackContent(new Map(pairs(600_000)))).toBe(true);
    expect(containsPackContent(new Map(pairs(400_000)))).toBe(false);
  });

  it("grensen er noeyaktig: roten teller som ett, og verdien fra tolket JSON teller (999 998 tall + en JSON-streng er ett over, 999 997 er noeyaktig paa grensen)", () => {
    const zeros = (n: number): unknown[] => new Array<unknown>(n).fill(0);
    // Roten (1) + n tall + selve strengen (1) + den tolkede strengen (1) = n + 3 verdier; budsjettet er 1 000 000.
    expect(containsPackContent([...zeros(999_998), '"x"'])).toBe(true);
    expect(containsPackContent([...zeros(999_997), '"x"'])).toBe(false);
  });

  it("JSON-tekst som pakker ut til en uendelig-nok (over budsjett) struktur teller ogsaa (budsjettet gjelder verdier fra tolket JSON)", () => {
    const wide = JSON.stringify(Array.from({ length: 600_000 }, (_, i) => i));
    expect(containsPackContent(wide)).toBe(false);
    // To slike tekster i en liste: summen overskrider budsjettet (budsjettet er felles for hele kallet).
    expect(containsPackContent([wide, wide])).toBe(true);
  });

  it("en bred men endelig struktur UNDER budsjettet er ikke pakkeinnhold (budsjettet er ikke trangere enn noedvendig)", () => {
    const wide = Array.from({ length: 900_000 }, (_, i) => i);
    expect(containsPackContent(wide)).toBe(false);
    const nested = { a: Array.from({ length: 300_000 }, (_, i) => ({ i })), b: "plain note" };
    expect(containsPackContent(nested)).toBe(false);
  });

  it("en bred struktur OVER budsjettet (1,1 mill. verdier) regnes som pakkeinnhold (fail-closed)", () => {
    const wide = Array.from({ length: 1_100_000 }, (_, i) => i);
    expect(containsPackContent(wide)).toBe(true);
    expect(() => tagLayer("memory", wide)).toThrow(LayerViolationError);
    // JSON-streng som pakker ut til en bred liste teller som verdier ogsaa.
    expect(containsPackContent(JSON.stringify(wide))).toBe(true);
  });

  it("kontroller: ekte pakkeinnhold og vanlig minne er uendret (budsjettgrenen har ikke endret resultatet for dem)", () => {
    const pack = ExpertPackSchema.parse(validPack());
    expect(containsPackContent(pack)).toBe(true);
    expect(containsPackContent({ nested: { deep: [pack.claims[0]] } })).toBe(true);
    expect(containsPackContent({ memory_id: "m-1", text: "Customer prefers email." })).toBe(false);
    expect(() => asMemory({ memory_id: "m-1", text: "Customer prefers email." })).not.toThrow();
    // Sirkulaer struktur uten pakke er fortsatt ikke pakkeinnhold (sykel-vernet virker foer budsjettet).
    const cyc: Record<string, unknown> = {};
    cyc["self"] = cyc;
    expect(containsPackContent(cyc)).toBe(false);
  });
});
