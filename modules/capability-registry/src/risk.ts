import type {
  CapabilityActivationClass, CapabilityClass, CapabilityEClass, CapabilityMemorySpace, CapabilityRegistrableClass, CapabilityToolEffect, CapabilityToolNetwork, CapabilityToolSensitivity, CatalogEntry
} from "@jarvis/contracts";
import { CapabilityRegistryError } from "./errors.ts";
import type { SkillPermissions, SkillSpec } from "./skill.ts";

/**
 * WP-EV18 K2: BEREGNET KLASSE. To rene, tabelldrevne og MONOTONE funksjoner (mer kapabilitet gir aldri lavere klasse):
 *   - `computeRiskClass` (A-D, SECURITY_MODEL §3) og
 *   - `minimumActivationClass` (E1/E2/E3, HF2 kap. 7 og kap. 25).
 * Begge tar FAKTAENE fra katalogen (`ToolManifestEntry`: `risk`, `effect`, `network`, `sensitivity`, `step_up_required`) og skillens deklarerte tilganger. Resultatet er alltid MAKS over bidragene, så det er monotont per konstruksjon
 * (en egenskapstest med fast frø beviser det mot tilfeldige fakta). En skill kan ikke hevde lavere klasse enn utledet (`resolveRegistrationClasses`); den kan hevde høyere.
 *
 * AKTIVERINGSKLASSE (leder-regel 4, D-41: registeret fører ALLE handlinger): en ny skill er minst E1 (canary). Den er E2 (eier signerer) hvis NOEN verktøyreferanse har risiko C/D, utgående nett, privat/begrenset sensitivitet eller en
 * skrive-/send-/slette-/betal-/kontrollhandling, eller krever step-up; eller hvis skillen selv deklarerer utgående domener, skriving til minne eller lesing av et privat minnerom (personal, health, home, guest). E3 (rører beskyttede stier,
 * policy, authority eller credentials: et verktøy i et authority-navnerom, eller en erklært berøringsflate) kan aldri registreres og aldri seedes som ACTIVE (`e3_rejected`, også ved seeding og uavhengig av tenantens første seeding). En frosset
 * E3-baseline (kun eieren kan avvikle) venter på eierens signerte forsegling av baselinen (EV18c/EV22, DEFERRED); databasens backstop og `lifecycle.ts` har regelen klar.
 *
 * BEGRENSNING (ærlig): E3-deteksjonen bygger på DEKLARASJON og de lukkede navnerommene under. Registeret kan ikke se hva en skill faktisk gjør; den reelle grensen er EV-0-konstitusjonens beskyttede stier, sandkassen, evalueringen og
 * eierens godkjenning.
 */

const RISK_ORDER: Readonly<Record<CapabilityClass, number>> = Object.freeze({ A: 0, B: 1, C: 2, D: 3 });
const E_ORDER: Readonly<Record<CapabilityEClass, number>> = Object.freeze({ E0: 0, E1: 1, E2: 2, E3: 3 });

export const maxRisk = (a: CapabilityClass, b: CapabilityClass): CapabilityClass => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);
export const maxE = <T extends CapabilityEClass>(a: T, b: T): T => (E_ORDER[a] >= E_ORDER[b] ? a : b);
export const riskRank = (c: CapabilityClass): number => RISK_ORDER[c];
export const eRank = (c: CapabilityEClass): number => E_ORDER[c];

// ---- tabellene (hver rad er en bevisst beslutning; en endring er en synlig diff som en test fanger)

/** Laveste risikoklasse en effekt kan ha (speiler `MIN_RISK_BY_EFFECT` i verktøymanifestet; paritet pinnet av fixture-testen). */
export const EFFECT_MIN_RISK: Readonly<Record<CapabilityToolEffect, CapabilityClass>> = Object.freeze({ read: "A", write: "B", send: "C", pay: "C", delete: "C", control: "C" });
/** En handling som krever step-up (enhetssignert eier-økt) er aldri lavere enn C. */
export const STEP_UP_MIN_RISK: CapabilityClass = "C";
/** Deklarerte utgående domener er en ekstern handling: minst C. */
export const OUTBOUND_MIN_RISK: CapabilityClass = "C";
/** Deklarert skriving til minne er en intern, reversibel handling: minst B. */
export const MEMORY_WRITE_MIN_RISK: CapabilityClass = "B";

export const RISK_ACTIVATION_FLOOR: Readonly<Record<CapabilityClass, CapabilityRegistrableClass>> = Object.freeze({ A: "E1", B: "E1", C: "E2", D: "E2" });
export const EFFECT_ACTIVATION_FLOOR: Readonly<Record<CapabilityToolEffect, CapabilityRegistrableClass>> = Object.freeze({ read: "E1", write: "E2", send: "E2", pay: "E2", delete: "E2", control: "E2" });
export const NETWORK_ACTIVATION_FLOOR: Readonly<Record<CapabilityToolNetwork, CapabilityRegistrableClass>> = Object.freeze({ none: "E1", vendor: "E2", owner_configured_url: "E2" });
export const SENSITIVITY_ACTIVATION_FLOOR: Readonly<Record<CapabilityToolSensitivity, CapabilityRegistrableClass>> = Object.freeze({ public: "E1", business: "E1", private: "E2", restricted: "E2" });
/** Step-up krever alltid eierens signatur: minst E2. */
export const STEP_UP_ACTIVATION_FLOOR: CapabilityRegistrableClass = "E2";
/** Minnerom der LESING alene gjør en skill til E2 (personlig, helse, hjem og gjest). */
export const PRIVATE_MEMORY_SPACES: ReadonlySet<CapabilityMemorySpace> = new Set<CapabilityMemorySpace>(["personal", "health", "home", "guest"]);
/** Verktøy-navnerom der selve verktøyet er authority/credential/selvendring (E3): eier-kontroller (kill switch, grenser), selvmodifikasjon og hemmelighetshvelvet. Kan bare vokse (en test pinner listen). */
export const E3_TOOL_NAMESPACES: ReadonlySet<string> = new Set(["owner_controls", "self_modification", "infisical"]);

/** Navnerom sammenlignes uten store/små bokstaver og uten `-`/`_` (katalogen blander `home-assistant` og `finance_wallester`): `owner-controls`, `Owner_Controls` og `ownercontrols` er samme navnerom. */
const squash = (name: string): string => name.toLowerCase().replace(/[-_]/g, "");
const E3_SQUASHED: readonly string[] = Object.freeze([...E3_TOOL_NAMESPACES].map(squash));

/**
 * Er verktøyet i et authority-navnerom (E3)? Eksakt navnerom ELLER et navnerom som BEGYNNER med et av dem (`owner_controls_v2`, `infisical_ops`), uavhengig av `-`/`_` og store bokstaver (B-L3): en bindestrek-variant eller en
 * versjonert kopi kan ikke slippe forbi som E2. Feiler lukket: et uskyldig navn med samme begynnelse blir også E3 (kan ikke registreres), aldri omvendt.
 */
export function isE3ToolNamespace(toolId: string): boolean {
  const name = squash(toolId);
  return E3_SQUASHED.some((ns) => name.startsWith(ns));
}

/** Faktaene en klasse utledes fra: en katalogoppføring uten `source`. */
export type ToolFacts = Omit<CatalogEntry, "source">;

/** Faktaene i en katalogoppføring (alt unntatt den informative `source`): det ENE stedet oppføring -> fakta skjer. */
export function toolFacts(entry: CatalogEntry): ToolFacts {
  return { tool_id: entry.tool_id, action: entry.action, risk: entry.risk, effect: entry.effect, network: entry.network, sensitivity: entry.sensitivity, step_up_required: entry.step_up_required };
}

const DEFAULT_PERMISSIONS: SkillPermissions = { scopes: [], memory: { read: [], write: [] }, outbound_domains: [], protected_surfaces: [] };

/** Risikoklassen A-D: maks over hver referanses deklarerte risiko, effektens minimum, step-up og skillens egne tilganger. Tom liste gir A. */
export function computeRiskClass(facts: readonly ToolFacts[], permissions: SkillPermissions = DEFAULT_PERMISSIONS): CapabilityClass {
  let risk: CapabilityClass = "A";
  for (const f of facts) {
    risk = maxRisk(risk, f.risk);
    risk = maxRisk(risk, EFFECT_MIN_RISK[f.effect]);
    if (f.step_up_required) risk = maxRisk(risk, STEP_UP_MIN_RISK);
  }
  if (permissions.outbound_domains.length > 0) risk = maxRisk(risk, OUTBOUND_MIN_RISK);
  if (permissions.memory.write.length > 0) risk = maxRisk(risk, MEMORY_WRITE_MIN_RISK);
  if (permissions.protected_surfaces.length > 0) risk = "D";
  return risk;
}

/** Laveste aktiveringsklasse skillen kan ha: E1, E2 eller E3 (se tabellene over). Aldri lavere enn E1. */
export function minimumActivationClass(facts: readonly ToolFacts[], permissions: SkillPermissions = DEFAULT_PERMISSIONS): CapabilityEClass {
  let cls: CapabilityEClass = "E1";
  for (const f of facts) {
    cls = maxE(cls, RISK_ACTIVATION_FLOOR[f.risk]);
    cls = maxE(cls, EFFECT_ACTIVATION_FLOOR[f.effect]);
    cls = maxE(cls, NETWORK_ACTIVATION_FLOOR[f.network]);
    cls = maxE(cls, SENSITIVITY_ACTIVATION_FLOOR[f.sensitivity]);
    if (f.step_up_required) cls = maxE(cls, STEP_UP_ACTIVATION_FLOOR);
    if (isE3ToolNamespace(f.tool_id)) cls = "E3";
  }
  if (permissions.outbound_domains.length > 0) cls = maxE(cls, "E2");
  if (permissions.memory.write.length > 0) cls = maxE(cls, "E2");
  if (permissions.memory.read.some((space) => PRIVATE_MEMORY_SPACES.has(space))) cls = maxE(cls, "E2");
  if (permissions.protected_surfaces.length > 0) cls = "E3";
  return cls;
}

export interface DerivedClasses {
  readonly risk_class: CapabilityClass;
  readonly activation_class: CapabilityEClass;
}

/** Utledet klasse for en spesifikasjon gitt katalogfaktaene til referansene dens. */
export function deriveClasses(spec: SkillSpec, facts: readonly ToolFacts[]): DerivedClasses {
  return { risk_class: computeRiskClass(facts, spec.permissions), activation_class: minimumActivationClass(facts, spec.permissions) };
}

export interface RegistrationClasses {
  readonly risk_class: CapabilityClass;
  readonly activation_class: CapabilityActivationClass;
}

/**
 * Klassene NÅ for en spesifikasjon: maks(utledet fra katalogens nåværende fakta, påstått). Brukes av drift (rapport) og av aktiveringen (B-L2: en overgang til APPROVED og ACTIVE bruker maks(lagret, dette), så en klasse som er hevet siden
 * registreringen krever eierens signatur).
 */
export function currentClasses(spec: SkillSpec, facts: readonly ToolFacts[]): DerivedClasses {
  const derived = deriveClasses(spec, facts);
  return {
    risk_class: spec.claimed.risk_class === null ? derived.risk_class : maxRisk(derived.risk_class, spec.claimed.risk_class),
    activation_class: spec.claimed.activation_class === null ? derived.activation_class : maxE(derived.activation_class, spec.claimed.activation_class)
  };
}

/**
 * Klassene en registrering lagrer. `E3` avvises ALLTID (`e3_rejected`), også ved seeding (B-M2/A-L5: et authority-verktøy blir aldri ACTIVE uten eierens signerte forsegling av baselinen, som er DEFERRED til EV18c/EV22). En påstått klasse
 * LAVERE enn den utledede avvises (`class_understated`); en høyere påstand er lov og vinner (stengere er alltid trygt). Lagret klasse = maks(utledet, påstått).
 */
export function resolveRegistrationClasses(spec: SkillSpec, facts: readonly ToolFacts[]): RegistrationClasses {
  const derived = deriveClasses(spec, facts);
  if (derived.activation_class === "E3") throw new CapabilityRegistryError("e3_rejected");
  const claimedRisk = spec.claimed.risk_class;
  if (claimedRisk !== null && riskRank(claimedRisk) < riskRank(derived.risk_class)) throw new CapabilityRegistryError("class_understated", "risk_class");
  const claimedActivation = spec.claimed.activation_class;
  if (claimedActivation !== null && eRank(claimedActivation) < eRank(derived.activation_class)) throw new CapabilityRegistryError("class_understated", "activation_class");
  return {
    risk_class: claimedRisk === null ? derived.risk_class : maxRisk(derived.risk_class, claimedRisk),
    activation_class: claimedActivation === null ? (derived.activation_class as CapabilityActivationClass) : (maxE(derived.activation_class, claimedActivation) as CapabilityActivationClass)
  };
}
