import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as api from "../src/index.ts";
import { DEFAULT_EVAL_POLICY, strengthenPolicy } from "../src/eval-gate.ts";
import { planRecall } from "../src/recall.ts";
import { NOW } from "./fixtures.ts";

/**
 * K10 / A-M5 / B-M6 (MCE0-laerdommen): ALLE eksporterte tabeller, lister, records og regelsett er DYPT frosset. En eksportert «sikkerhetskonstant» (`INTERNAL_EVIDENCE_CLASSES`, `REJECTION_PRIORITY`,
 * `EXPECTED_ORIGIN_KIND` ...) som kan endres av en importoer i samme prosess kan slaa av en regel i en port (reviewer A: `INTERNAL_EVIDENCE_CLASSES.length = 0` fjernet `internal_provenance` fra porten).
 * Vakten itererer HELE den offentlige flaten (`src/index.ts`), ikke en fast liste, og har en positiv kontroll (en syntetisk ufrosset eksport felles).
 */
const isZodSchema = (v: unknown): boolean => typeof v === "object" && v !== null && "_def" in v && typeof (v as { safeParse?: unknown }).safeParse === "function";

/** Sti til hver ufrosset verdi (objekt/liste) i en eksport, rekursivt. `Map`/`Set` kan ikke fryses i praksis og er alltid funn. Funksjoner, klasser, zod-skjema og RegExp hoppes over. */
function unfrozenPaths(namespace: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const walk = (value: unknown, path: string): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    if (isZodSchema(value) || value instanceof RegExp) return;
    seen.add(value);
    if (value instanceof Map || value instanceof Set) {
      out.push(`${path} (${value instanceof Map ? "Map" : "Set"}: kan ikke fryses)`);
      return;
    }
    if (!Object.isFrozen(value)) out.push(path);
    for (const key of Reflect.ownKeys(value)) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d !== undefined && "value" in d) walk(d.value, `${path}.${String(key)}`);
    }
  };
  for (const [name, value] of Object.entries(namespace)) walk(value, name);
  return out;
}

describe("K10 / A-M5 / B-M6: ingen eksport kan endres av en importoer", () => {
  const exports = api as unknown as Record<string, unknown>;

  it("vakten ser hele flaten (mange eksporter, mange objekt-/liste-eksporter, og skjemaene hoppes over)", () => {
    const names = Object.keys(exports);
    expect(names.length).toBeGreaterThan(150);
    const objects = names.filter((n) => typeof exports[n] === "object" && exports[n] !== null && !isZodSchema(exports[n]) && !(exports[n] instanceof RegExp));
    expect(objects.length).toBeGreaterThan(30);
    expect(names.filter((n) => isZodSchema(exports[n])).length).toBeGreaterThan(20);
    // Kjente sikkerhetskonstanter MAA vaere med i det vakten gransker.
    for (const must of ["PACK_SCOPES", "EVIDENCE_CLASSES", "INTERNAL_EVIDENCE_CLASSES", "EXPECTED_ORIGIN_KIND", "KNOWLEDGE_LAYERS", "GATE_RULE_REFERENCE", "SCOPE_BREADTH", "FRESHNESS_TRANSITIONS", "CONFIDENCE_MULTIPLIER", "REJECTION_PRIORITY", "DEFAULT_SUITE_OPS", "DEFAULT_EVAL_POLICY", "CLOSURE_REQUIREMENTS", "SUITE_CATEGORIES", "FALLBACK_MODES", "CLEAN_TAINT"]) {
      expect(objects, must).toContain(must);
    }
  });

  it("ALLE objekt-/liste-eksporter er dypt frosset (Object.isFrozen paa hver node)", () => {
    expect(unfrozenPaths(exports)).toEqual([]);
  });

  it("positiv kontroll: en syntetisk ufrosset eksport (toppnivaa, nestet, i liste, Map/Set) felles av vakten, frosset og skjema/funksjon/RegExp felles ikke", () => {
    const sample: Record<string, unknown> = {
      GOOD_LIST: Object.freeze(["a"]),
      GOOD_NESTED: Object.freeze({ inner: Object.freeze({ x: 1 }), list: Object.freeze([Object.freeze({ y: 2 })]) }),
      BAD_LIST: ["a"],
      BAD_NESTED: Object.freeze({ inner: { x: 1 } }),
      BAD_IN_LIST: Object.freeze([{ z: 1 }]),
      BAD_MAP: new Map([["k", 1]]),
      BAD_SET: new Set([1]),
      SCHEMA: z.object({ a: z.string() }),
      FN: () => 1,
      RX: /x/,
      N: 5,
      S: "s",
      NULLISH: null
    };
    expect(unfrozenPaths(sample)).toEqual(["BAD_LIST", "BAD_NESTED.inner", "BAD_IN_LIST.0", "BAD_MAP (Map: kan ikke fryses)", "BAD_SET (Set: kan ikke fryses)"]);
  });

  it("endring av en eksport kaster (strengt modus): push, length=0, tildeling og sletting paa tabeller og lister", () => {
    const guarded: Array<[string, () => void]> = [
      ["PACK_SCOPES.push", () => (api.PACK_SCOPES as unknown as string[]).push("x")],
      ["INTERNAL_EVIDENCE_CLASSES.length", () => ((api.INTERNAL_EVIDENCE_CLASSES as unknown as string[]).length = 0)],
      ["EXPECTED_ORIGIN_KIND.internal_company", () => ((api.EXPECTED_ORIGIN_KIND as Record<string, unknown>)["internal_company"] = null)],
      ["KNOWLEDGE_LAYERS.push", () => (api.KNOWLEDGE_LAYERS as unknown as string[]).push("x")],
      ["GATE_RULE_REFERENCE.schema_invalid", () => ((api.GATE_RULE_REFERENCE as Record<string, unknown>)["schema_invalid"] = "x")],
      ["SCOPE_BREADTH.global", () => ((api.SCOPE_BREADTH as Record<string, number>)["global"] = 0)],
      ["FRESHNESS_TRANSITIONS.recalled.verified", () => ((api.FRESHNESS_TRANSITIONS.recalled as Record<string, unknown>)["verified"] = "fresh")],
      ["CONFIDENCE_MULTIPLIER.stale", () => ((api.CONFIDENCE_MULTIPLIER as Record<string, number>)["stale"] = 5)],
      ["REJECTION_PRIORITY.length", () => ((api.REJECTION_PRIORITY as unknown as string[]).length = 0)],
      ["DEFAULT_SUITE_OPS.evaluate", () => ((api.DEFAULT_SUITE_OPS as unknown as Record<string, unknown>)["evaluate"] = () => null)],
      ["CLOSURE_REQUIREMENTS.push", () => (api.CLOSURE_REQUIREMENTS as unknown as string[]).push("x")],
      ["SUITE_CATEGORIES.pop", () => (api.SUITE_CATEGORIES as unknown as string[]).pop()],
      ["FALLBACK_MODES.shift", () => (api.FALLBACK_MODES as unknown as string[]).shift()],
      ["DEFAULT_EVAL_POLICY.required_kinds.low.length", () => ((DEFAULT_EVAL_POLICY.required_kinds.low as unknown as string[]).length = 0)],
      ["DEFAULT_EVAL_POLICY.required_kinds.medium.push", () => (DEFAULT_EVAL_POLICY.required_kinds.medium as unknown as string[]).push("x")]
    ];
    for (const [name, attempt] of guarded) expect(attempt, name).toThrow(TypeError);
  });
});

describe("B-M6: delte kopier og standardverdier (RB-E1, RB-Q3)", () => {
  it("RB-E1: required_kinds.low og .medium er SEPARATE, frosne lister (ingen delt referanse), og strengthenPolicy gir aldri det delte objektet", () => {
    expect(DEFAULT_EVAL_POLICY.required_kinds.low).not.toBe(DEFAULT_EVAL_POLICY.required_kinds.medium);
    expect(DEFAULT_EVAL_POLICY.required_kinds.low).toEqual(DEFAULT_EVAL_POLICY.required_kinds.medium);
    for (const risk of ["low", "medium", "high"] as const) expect(Object.isFrozen(DEFAULT_EVAL_POLICY.required_kinds[risk]), risk).toBe(true);
    const copy = strengthenPolicy(undefined);
    expect(copy).not.toBe(DEFAULT_EVAL_POLICY);
    expect(copy).toEqual(DEFAULT_EVAL_POLICY);
    expect(copy.required_kinds).not.toBe(DEFAULT_EVAL_POLICY.required_kinds);
    expect(copy.required_kinds.low).not.toBe(DEFAULT_EVAL_POLICY.required_kinds.low);
    expect(copy.min_pass_rate).not.toBe(DEFAULT_EVAL_POLICY.min_pass_rate);
    // En kaller som endrer kopien paavirker ikke standarden eller neste kall.
    (copy.required_kinds.low as unknown as string[]).length = 0;
    (copy.min_pass_rate as unknown as Record<string, number>)["factual"] = 0;
    expect(strengthenPolicy(undefined)).toEqual(DEFAULT_EVAL_POLICY);
    expect(DEFAULT_EVAL_POLICY.required_kinds.low.length).toBeGreaterThan(0);
  });

  it("RB-Q3: planRecall gir en egen kopi av lukkekravene per plan", () => {
    const target = { expert_id: "p", version_id: `exv1_${"0123456789abcdef".repeat(4)}`, risk_class: "low" as const, recalled_at: null };
    const a = planRecall(target, "factual_defect", [], [], [], { now: NOW });
    const b = planRecall(target, "factual_defect", [], [], [], { now: NOW });
    expect(a.closure_requirements).not.toBe(b.closure_requirements);
    expect(a.closure_requirements).not.toBe(api.CLOSURE_REQUIREMENTS);
  });
});

describe("mutant-triage: deepFreeze fryser vanlige objekter og lister dypt, og beroerer ikke Map/Set/RegExp/Date, funksjoner eller tilgangsmetoder", () => {
  it("nestede objekter, lister og symbolnoekler fryses; samme referanse returneres; primitiver og null er uendret", () => {
    const sym = Symbol("s");
    const input = { a: { b: [{ c: 1 }, [2]] }, [sym]: { d: 1 } };
    const out = api.deepFreeze(input);
    expect(out).toBe(input);
    for (const part of [input, input.a, input.a.b, input.a.b[0], input.a.b[1], input[sym]]) expect(Object.isFrozen(part)).toBe(true);
    expect(api.deepFreeze(5)).toBe(5);
    expect(api.deepFreeze(null)).toBeNull();
    expect(api.deepFreeze("x")).toBe("x");
    expect(api.deepFreeze(undefined)).toBeUndefined();
  });

  it("Map, Set, RegExp og Date beroeres ikke (de kan ikke fryses i praksis), heller ikke naar de ligger inni et frosset objekt", () => {
    for (const special of [new Map([["k", { v: 1 }]]), new Set([{ v: 1 }]), /x/u, new Date(0)]) {
      const holder = api.deepFreeze({ special });
      expect(Object.isFrozen(holder)).toBe(true);
      expect(Object.isFrozen(special), special.constructor.name).toBe(false);
      expect(api.deepFreeze(special)).toBe(special);
      expect(Object.isFrozen(special), special.constructor.name).toBe(false);
    }
    const map = new Map<string, number>();
    api.deepFreeze(map);
    map.set("ok", 1);
    expect(map.get("ok")).toBe(1);
  });

  it("sykler gir ingen uendelig rekursjon, funksjoner fryses ikke, og en tilgangsmetode kalles aldri", () => {
    const cyclic: { self?: unknown; list: unknown[] } = { list: [] };
    cyclic.self = cyclic;
    cyclic.list.push(cyclic);
    expect(() => api.deepFreeze(cyclic)).not.toThrow();
    expect(Object.isFrozen(cyclic)).toBe(true);
    const fn = (): number => 1;
    const holder = api.deepFreeze({ fn });
    expect(Object.isFrozen(holder)).toBe(true);
    expect(Object.isFrozen(fn)).toBe(false);
    let calls = 0;
    const withGetter = Object.defineProperty({}, "lazy", { get: () => ((calls += 1), { inner: 1 }), enumerable: true });
    api.deepFreeze(withGetter);
    expect(calls).toBe(0);
  });
});
