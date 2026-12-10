import { describe, expect, it } from "vitest";
import type { CapabilityClass, CapabilityEClass, CapabilityMemorySpace, CapabilityToolEffect, CapabilityToolNetwork, CapabilityToolSensitivity } from "@jarvis/contracts";
import { CAPABILITY_MEMORY_SPACES, CAPABILITY_TOOL_EFFECTS, CAPABILITY_TOOL_NETWORKS, CAPABILITY_TOOL_SENSITIVITIES } from "@jarvis/contracts";
import { CapabilityRegistryError } from "../src/errors.ts";
import {
  E3_TOOL_NAMESPACES, EFFECT_ACTIVATION_FLOOR, EFFECT_MIN_RISK, NETWORK_ACTIVATION_FLOOR, PRIVATE_MEMORY_SPACES, RISK_ACTIVATION_FLOOR, SENSITIVITY_ACTIVATION_FLOOR, computeRiskClass, currentClasses, deriveClasses, eRank,
  isE3ToolNamespace, minimumActivationClass, resolveRegistrationClasses, riskRank, type ToolFacts
} from "../src/risk.ts";
import { parseSkillSpec, type SkillPermissions } from "../src/skill.ts";

/**
 * WP-EV18 K2: beregnet klasse. Rene, tabelldrevne, MONOTONE funksjoner. Hvert felt som løfter en skill til E2 har en egen test (en mutant som fjerner en rad i tabellen feller den), og monotoniteten er bevist med en
 * egenskapstest med FAST frø (mulberry32) mot tilfeldige fakta: mer kapabilitet gir aldri lavere klasse, rekkefølge og duplikater spiller ingen rolle.
 */
const LOWEST: ToolFacts = { tool_id: "notes", action: "read_notes", risk: "A", effect: "read", network: "none", sensitivity: "public", step_up_required: false };
const facts = (over: Partial<ToolFacts> = {}): ToolFacts => ({ ...LOWEST, ...over });
const perms = (over: Partial<{ scopes: string[]; read: CapabilityMemorySpace[]; write: CapabilityMemorySpace[]; outbound: string[]; protectedSurfaces: Array<"protected_paths" | "policy" | "authority" | "credentials"> }> = {}): SkillPermissions => ({
  scopes: over.scopes ?? [],
  memory: { read: over.read ?? [], write: over.write ?? [] },
  outbound_domains: over.outbound ?? [],
  protected_surfaces: over.protectedSurfaces ?? []
});
const E = (...f: ToolFacts[]): CapabilityEClass => minimumActivationClass(f);

describe("grunnlinjen: den laveste kapabiliteten er E1/A, og en ny skill er aldri lavere enn E1", () => {
  it("én ren lesing uten nett og med offentlige data er E1 og A; ingen referanser gir også E1 og A", () => {
    expect(minimumActivationClass([LOWEST])).toBe("E1");
    expect(computeRiskClass([LOWEST])).toBe("A");
    expect(minimumActivationClass([])).toBe("E1");
    expect(computeRiskClass([])).toBe("A");
  });
});

describe("hvert verktøyfaktum som løfter til E2 (leder-regel 4)", () => {
  it.each([["C"], ["D"]] as const)("risiko %s gir E2", (risk) => {
    expect(E(facts({ risk }))).toBe("E2");
  });
  it.each([["A"], ["B"]] as const)("risiko %s alene holder seg på E1 (effekten og nettet avgjør resten)", (risk) => {
    expect(E(facts({ risk }))).toBe("E1");
  });
  it.each(["write", "send", "pay", "delete", "control"] as const)("effekt %s gir E2 (skrive-/send-/betal-/slette-/kontrollhandling)", (effect) => {
    expect(E(facts({ effect }))).toBe("E2");
  });
  it("effekt read holder seg på E1", () => {
    expect(E(facts({ effect: "read" }))).toBe("E1");
  });
  it.each(["vendor", "owner_configured_url"] as const)("utgående nett (%s) gir E2", (network) => {
    expect(E(facts({ network }))).toBe("E2");
  });
  it.each(["private", "restricted"] as const)("sensitivitet %s (privat/begrenset) gir E2", (sensitivity) => {
    expect(E(facts({ sensitivity }))).toBe("E2");
  });
  it.each(["public", "business"] as const)("sensitivitet %s holder seg på E1", (sensitivity) => {
    expect(E(facts({ sensitivity }))).toBe("E1");
  });
  it("step-up gir E2 (eierens enhetssignatur kreves allerede)", () => {
    expect(E(facts({ step_up_required: true }))).toBe("E2");
  });
  it("EN enkelt referanse som løfter er nok: resten av referansene kan være E1 og skillen er likevel E2", () => {
    expect(E(facts(), facts({ tool_id: "b", action: "x" }), facts({ tool_id: "c", action: "y", effect: "write" }))).toBe("E2");
  });
});

describe("risikoklassen A-D", () => {
  it.each([["read", "A"], ["write", "B"], ["send", "C"], ["pay", "C"], ["delete", "C"], ["control", "C"]] as const)("effekt %s gir minst %s selv med deklarert risiko A", (effect, expected) => {
    expect(computeRiskClass([facts({ effect })])).toBe(expected);
  });
  it("deklarert risiko vinner når den er høyere enn effektens minimum", () => {
    expect(computeRiskClass([facts({ effect: "read", risk: "D" })])).toBe("D");
    expect(computeRiskClass([facts({ effect: "write", risk: "C" })])).toBe("C");
  });
  it("step-up gir minst C", () => {
    expect(computeRiskClass([facts({ step_up_required: true })])).toBe("C");
  });
  it("deklarerte utgående domener gir minst C, skriving til minne minst B, og en erklært beskyttet flate gir D", () => {
    expect(computeRiskClass([LOWEST], perms({ outbound: ["api.example.org"] }))).toBe("C");
    expect(computeRiskClass([LOWEST], perms({ write: ["shared"] }))).toBe("B");
    expect(computeRiskClass([LOWEST], perms({ read: ["shared"] }))).toBe("A");
    expect(computeRiskClass([LOWEST], perms({ protectedSurfaces: ["policy"] }))).toBe("D");
  });
  it("maks over referansene", () => {
    expect(computeRiskClass([facts(), facts({ tool_id: "b", action: "x", effect: "write" }), facts({ tool_id: "c", action: "y", risk: "C" })])).toBe("C");
  });
});

describe("skillens egne deklarerte tilganger", () => {
  it("utgående domener gir E2", () => {
    expect(minimumActivationClass([LOWEST], perms({ outbound: ["api.example.org"] }))).toBe("E2");
  });
  it.each(CAPABILITY_MEMORY_SPACES)("skriving til minnerom %s gir E2 (en skrivekapabilitet)", (space) => {
    expect(minimumActivationClass([LOWEST], perms({ write: [space] }))).toBe("E2");
  });
  it.each(["personal", "health", "home", "guest"] as const)("lesing av privat minnerom %s gir E2", (space) => {
    expect(minimumActivationClass([LOWEST], perms({ read: [space] }))).toBe("E2");
  });
  it.each(["business", "project", "shared"] as const)("lesing av %s gir ikke E2 alene", (space) => {
    expect(minimumActivationClass([LOWEST], perms({ read: [space] }))).toBe("E1");
  });
  it("scopes alene løfter ikke klassen (scopes er Jarvis' egne etiketter; effekten kommer fra verktøyene)", () => {
    expect(minimumActivationClass([LOWEST], perms({ scopes: ["repo:read"] }))).toBe("E1");
  });
  it.each(["protected_paths", "policy", "authority", "credentials"] as const)("en erklært berøringsflate (%s) gir E3", (surface) => {
    expect(minimumActivationClass([LOWEST], perms({ protectedSurfaces: [surface] }))).toBe("E3");
  });
});

describe("E3: authority-navnerommene", () => {
  it("listen er pinnet (den kan bare vokse): eier-kontroller, selvmodifikasjon og hemmelighetshvelvet", () => {
    expect([...E3_TOOL_NAMESPACES].sort()).toEqual(["infisical", "owner_controls", "self_modification"]);
  });
  it.each(["owner_controls", "self_modification", "infisical"])("et verktøy i %s er E3 uansett handling og fakta", (tool_id) => {
    expect(E(facts({ tool_id }))).toBe("E3");
    expect(E(facts({ tool_id, action: "set_state", effect: "control", risk: "D" }))).toBe("E3");
  });
  it("varianter av et authority-navnerom er E3 (B-L3): bindestrek/understrek, store bokstaver, versjonerte og utvidede navn feiler lukket", () => {
    for (const tool_id of ["owner-controls", "Owner_Controls", "ownercontrols", "owner_controls_v2", "owner-controls-v2", "self-modification", "selfmodification", "self_modification_x", "infisical_ops", "infisical2", "infisical-vault"]) {
      expect(E(facts({ tool_id })), tool_id).toBe("E3");
      expect(isE3ToolNamespace(tool_id), tool_id).toBe(true);
    }
  });
  it("ukjente og urelaterte navnerom er IKKE E3 (kun navnerom som BEGYNNER med et authority-navnerom)", () => {
    for (const tool_id of ["owner_control", "owner", "controls", "selfmod", "self", "governance", "finance", "finance_wallester", "consent", "docker", "gce", "cloudflare", "langfuse", "postgres_ops", "browser", "home-assistant", "notes"]) {
      expect(isE3ToolNamespace(tool_id), tool_id).toBe(false);
    }
  });
  it("Q-C: docker, gce, cloudflare, langfuse, postgres_ops og browser er E2 (aldri E3), også for kontroll- og skrivehandlinger", () => {
    for (const tool_id of ["docker", "gce", "cloudflare", "langfuse", "postgres_ops", "browser"]) {
      expect(E(facts({ tool_id, effect: "control", risk: "D", step_up_required: true })), tool_id).toBe("E2");
    }
  });
});

describe("currentClasses (B-L2): maks av utledet NÅ og påstått, samme beregning som drift og aktivering", () => {
  const spec = (over: Record<string, unknown> = {}) => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], ...over });
  it("følger katalogens nåværende fakta og påstanden (den høyeste vinner)", () => {
    expect(currentClasses(spec(), [LOWEST])).toEqual({ risk_class: "A", activation_class: "E1" });
    expect(currentClasses(spec(), [facts({ effect: "delete", risk: "D" })])).toEqual({ risk_class: "D", activation_class: "E2" });
    expect(currentClasses(spec({ claimed: { activation_class: "E2", risk_class: "B" } }), [LOWEST])).toEqual({ risk_class: "B", activation_class: "E2" });
    expect(currentClasses(spec({ claimed: { risk_class: "A" } }), [facts({ effect: "write" })])).toEqual({ risk_class: "B", activation_class: "E2" });
    expect(currentClasses(spec(), [facts({ tool_id: "infisical", effect: "write", risk: "D" })]).activation_class).toBe("E3");
  });
});

describe("tabellene er pinnet (en endret rad er en synlig diff)", () => {
  it("risiko- og effektgulvene", () => {
    expect(EFFECT_MIN_RISK).toEqual({ read: "A", write: "B", send: "C", pay: "C", delete: "C", control: "C" });
    expect(RISK_ACTIVATION_FLOOR).toEqual({ A: "E1", B: "E1", C: "E2", D: "E2" });
    expect(EFFECT_ACTIVATION_FLOOR).toEqual({ read: "E1", write: "E2", send: "E2", pay: "E2", delete: "E2", control: "E2" });
    expect(NETWORK_ACTIVATION_FLOOR).toEqual({ none: "E1", vendor: "E2", owner_configured_url: "E2" });
    expect(SENSITIVITY_ACTIVATION_FLOOR).toEqual({ public: "E1", business: "E1", private: "E2", restricted: "E2" });
    expect([...PRIVATE_MEMORY_SPACES].sort()).toEqual(["guest", "health", "home", "personal"]);
  });
  it("tabellene dekker hele ordforrådet (ingen verdi mangler en rad)", () => {
    expect(Object.keys(EFFECT_MIN_RISK).sort()).toEqual([...CAPABILITY_TOOL_EFFECTS].sort());
    expect(Object.keys(NETWORK_ACTIVATION_FLOOR).sort()).toEqual([...CAPABILITY_TOOL_NETWORKS].sort());
    expect(Object.keys(SENSITIVITY_ACTIVATION_FLOOR).sort()).toEqual([...CAPABILITY_TOOL_SENSITIVITIES].sort());
    expect(Object.keys(EFFECT_ACTIVATION_FLOOR).sort()).toEqual([...CAPABILITY_TOOL_EFFECTS].sort());
  });
});

// ---- egenskapstest med fast frø

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RISKS: readonly CapabilityClass[] = ["A", "B", "C", "D"];
const EFFECT_CHAIN: ReadonlyArray<readonly CapabilityToolEffect[]> = [["read"], ["write"], ["send", "pay", "delete", "control"]];
const NETWORK_CHAIN: ReadonlyArray<readonly CapabilityToolNetwork[]> = [["none"], ["vendor", "owner_configured_url"]];
const SENSITIVITY_CHAIN: ReadonlyArray<readonly CapabilityToolSensitivity[]> = [["public"], ["business"], ["private"], ["restricted"]];
const TOOL_IDS = ["notes", "github", "email", "calendar", "memory", "owner_controls", "finance", "growth", "business", "infisical"];

describe("MONOTONI (egenskapstest, fast frø): mer kapabilitet gir aldri lavere klasse", () => {
  const SEED = 20261209;
  const ITERATIONS = 1500;

  function pick<T>(rand: () => number, items: readonly T[]): T {
    return items[Math.floor(rand() * items.length)] as T;
  }
  function randomFacts(rand: () => number, i: number): ToolFacts {
    return {
      tool_id: pick(rand, TOOL_IDS),
      action: `act_${i}`,
      risk: pick(rand, RISKS),
      effect: pick(rand, CAPABILITY_TOOL_EFFECTS),
      network: pick(rand, CAPABILITY_TOOL_NETWORKS),
      sensitivity: pick(rand, CAPABILITY_TOOL_SENSITIVITIES),
      step_up_required: rand() < 0.2
    };
  }
  function randomPerms(rand: () => number): SkillPermissions {
    const some = <T>(items: readonly T[]): T[] => items.filter(() => rand() < 0.15);
    return {
      scopes: [],
      memory: { read: some(CAPABILITY_MEMORY_SPACES), write: some(CAPABILITY_MEMORY_SPACES) },
      outbound_domains: rand() < 0.2 ? ["api.example.org"] : [],
      protected_surfaces: rand() < 0.03 ? ["policy"] : []
    };
  }
  /** Høyere eller lik verdi langs kjeden (aldri lavere). */
  function raised<T>(rand: () => number, chain: ReadonlyArray<readonly T[]>, current: T): T {
    const index = chain.findIndex((level) => level.includes(current));
    const next = chain[index + Math.floor(rand() * (chain.length - index))] as readonly T[];
    return pick(rand, next);
  }

  it("å heve et enkelt felt i en referanse lover aldri en lavere klasse (risiko, effekt, nett, sensitivitet, step-up)", () => {
    const rand = mulberry32(SEED);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const set = Array.from({ length: 1 + Math.floor(rand() * 5) }, (_, k) => randomFacts(rand, k));
      const permissions = randomPerms(rand);
      const before = { e: eRank(minimumActivationClass(set, permissions)), r: riskRank(computeRiskClass(set, permissions)) };
      const target = Math.floor(rand() * set.length);
      const ref = set[target] as ToolFacts;
      const field = Math.floor(rand() * 5);
      const changed: ToolFacts =
        field === 0 ? { ...ref, risk: RISKS[Math.min(3, Math.max(RISKS.indexOf(ref.risk), 0) + Math.floor(rand() * 3))] as CapabilityClass }
        : field === 1 ? { ...ref, effect: raised(rand, EFFECT_CHAIN, ref.effect) }
        : field === 2 ? { ...ref, network: raised(rand, NETWORK_CHAIN, ref.network) }
        : field === 3 ? { ...ref, sensitivity: raised(rand, SENSITIVITY_CHAIN, ref.sensitivity) }
        : { ...ref, step_up_required: ref.step_up_required || rand() < 0.5 };
      const after = set.map((f, k) => (k === target ? changed : f));
      expect(eRank(minimumActivationClass(after, permissions)), JSON.stringify({ set, changed })).toBeGreaterThanOrEqual(before.e);
      expect(riskRank(computeRiskClass(after, permissions)), JSON.stringify({ set, changed })).toBeGreaterThanOrEqual(before.r);
    }
  });

  it("å legge til en referanse eller en deklarert tilgang lover aldri en lavere klasse", () => {
    const rand = mulberry32(SEED + 1);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const set = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, k) => randomFacts(rand, k));
      const permissions = randomPerms(rand);
      const e0 = eRank(minimumActivationClass(set, permissions));
      const r0 = riskRank(computeRiskClass(set, permissions));
      const more = [...set, randomFacts(rand, 99)];
      expect(eRank(minimumActivationClass(more, permissions))).toBeGreaterThanOrEqual(e0);
      expect(riskRank(computeRiskClass(more, permissions))).toBeGreaterThanOrEqual(r0);
      const wider: SkillPermissions = {
        ...permissions,
        outbound_domains: [...permissions.outbound_domains, "extra.example.org"],
        memory: { read: [...permissions.memory.read, "personal"], write: [...permissions.memory.write, "shared"] }
      };
      expect(eRank(minimumActivationClass(set, wider))).toBeGreaterThanOrEqual(e0);
      expect(riskRank(computeRiskClass(set, wider))).toBeGreaterThanOrEqual(r0);
    }
  });

  it("rekkefølge og duplikater spiller ingen rolle, klassen er alltid minst E1/A og aldri utenfor ordforrådet", () => {
    const rand = mulberry32(SEED + 2);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const set = Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, k) => randomFacts(rand, k));
      const permissions = randomPerms(rand);
      const e = minimumActivationClass(set, permissions);
      const reversed = [...set].reverse();
      const doubled = [...set, ...set];
      expect(minimumActivationClass(reversed, permissions)).toBe(e);
      expect(minimumActivationClass(doubled, permissions)).toBe(e);
      expect(computeRiskClass(reversed, permissions)).toBe(computeRiskClass(set, permissions));
      expect(["E1", "E2", "E3"]).toContain(e);
      expect(eRank(e)).toBeGreaterThanOrEqual(eRank("E1"));
      expect(["A", "B", "C", "D"]).toContain(computeRiskClass(set, permissions));
    }
  });

  it("modellen kan ikke senkes av en senere referanse: en skill med en E2-referanse er E2 uansett hvor mange E1-referanser som kommer til", () => {
    const e2 = facts({ effect: "write" });
    const many = [e2, ...Array.from({ length: 40 }, (_, k) => facts({ tool_id: "notes", action: `r${k}` }))];
    expect(minimumActivationClass(many)).toBe("E2");
  });
});

describe("registrering: en skill kan ikke hevde lavere klasse enn utledet", () => {
  const spec = (over: Record<string, unknown> = {}) => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], ...over });
  const reasonOf = (fn: () => unknown): string | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return e instanceof CapabilityRegistryError ? `${e.reason}:${e.detail ?? ""}` : "other";
    }
  };

  it("uten påstand lagres den utledede klassen", () => {
    expect(resolveRegistrationClasses(spec(), [LOWEST])).toEqual({ risk_class: "A", activation_class: "E1" });
    expect(resolveRegistrationClasses(spec(), [facts({ effect: "send", network: "vendor" })])).toEqual({ risk_class: "C", activation_class: "E2" });
  });
  it("en påstand LAVERE enn utledet avvises (aktiveringsklasse og risikoklasse hver for seg)", () => {
    expect(reasonOf(() => resolveRegistrationClasses(spec({ claimed: { activation_class: "E1" } }), [facts({ effect: "write" })]))).toBe("class_understated:activation_class");
    expect(reasonOf(() => resolveRegistrationClasses(spec({ claimed: { risk_class: "A" } }), [facts({ effect: "write" })]))).toBe("class_understated:risk_class");
    expect(reasonOf(() => resolveRegistrationClasses(spec({ claimed: { risk_class: "B" } }), [facts({ effect: "send" })]))).toBe("class_understated:risk_class");
  });
  it("en påstand LIK eller HØYERE enn utledet er lov, og den høyeste vinner (stengere er alltid trygt)", () => {
    expect(resolveRegistrationClasses(spec({ claimed: { activation_class: "E2", risk_class: "C" } }), [LOWEST])).toEqual({ risk_class: "C", activation_class: "E2" });
    expect(resolveRegistrationClasses(spec({ claimed: { activation_class: "E2" } }), [facts({ effect: "write" })])).toEqual({ risk_class: "B", activation_class: "E2" });
  });
  it("utledet E3 avvises ALLTID ved registrering (e3_rejected): også ved seeding finnes det ingen vei som lagrer den (B-M2/A-L5)", () => {
    const authority = [facts({ tool_id: "owner_controls", action: "set_kill_switch", effect: "control", risk: "D" })];
    expect(reasonOf(() => resolveRegistrationClasses(spec(), authority))).toBe("e3_rejected:");
    // et tredje argument (den gamle `allowE3`) finnes ikke lenger: selv om en kaller sender det, avvises E3
    expect(reasonOf(() => (resolveRegistrationClasses as (...a: unknown[]) => unknown)(spec(), authority, { allowE3: true }))).toBe("e3_rejected:");
    expect(reasonOf(() => resolveRegistrationClasses(spec({ permissions: { protected_surfaces: ["credentials"] } }), [LOWEST]))).toBe("e3_rejected:");
  });
  it("deriveClasses gir de rene utledede klassene (uten påstand)", () => {
    expect(deriveClasses(spec({ permissions: { outbound_domains: ["api.example.org"] } }), [LOWEST])).toEqual({ risk_class: "C", activation_class: "E2" });
  });
});
