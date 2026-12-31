// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { PROTECTED_DATA_HIDDEN_NOTE } from "@jarvis/contracts";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import type { ToolResultMessage } from "@jarvis/provider-adapters";
import { EXPERT_HIGH_RISK_DISCLAIMER, EXPERT_REFUSAL_MESSAGES, EXPERT_SECTIONS, EXPERT_UNTRUSTED_NOTICE } from "@jarvis/tool-gateway";

/**
 * WP-EX1 (HF4, MC6): skyskjermen for ekspertverktøyene. En skymodell får KUN innhold som er positivt trygt (fail-closed):
 *  - selskaps- og privat innhold (scope annet enn `global`, eller `protected: true` - lisensiert eller intern proveniens) går aldri til en skymodell før organisasjonens AI-regler er avgjort; en hel pakke som ikke er global holdes tilbake i sin helhet,
 *  - all tekst klassifiseres på nytt (helse, sterk økonomi, hemmeligheter = `SECRET_RESTRICTED`), også i global kunnskap,
 *  - ukjent form, ukjente felt, feil typer eller tekst som ikke er de faste merknadene = hele resultatet holdes tilbake.
 * Modellen får beskjed om at noe ble holdt tilbake (aldri innholdet). Den lokale modellen får alt (kallerens `appliesTo`).
 */
export const SCREENED_EXPERT_SOURCES: ReadonlySet<string> = new Set(["expert.search_packs", "expert.read_pack"]);
const SCREENED_EXPERT_TOOL_NAMES: ReadonlySet<string> = new Set(["expert__search_packs", "expert__read_pack"]);

/** Er resultatet fra et ekspertverktøy (kilden, eller mesh-navnet når executoren ikke setter `source`)? */
export function isExpertResult(out: ToolResultMessage, toolName?: string): boolean {
  return out.source !== undefined ? SCREENED_EXPERT_SOURCES.has(out.source) : toolName !== undefined && SCREENED_EXPERT_TOOL_NAMES.has(toolName);
}

export const EXPERT_WITHHELD_ALL_NOTE =
  "Ekspertpakken ble holdt tilbake fra denne modellen fordi innholdet ikke kan deles med en skymodell. Svar uten den og si at den ikke ble lest.";
export const EXPERT_WITHHELD_PART_NOTE =
  "Noe av ekspertpakken ble holdt tilbake fra denne modellen fordi det ikke kan deles med en skymodell. Si at noe er utelatt hvis det påvirker svaret.";

type Bag = Record<string, unknown>;
const isRecord = (value: unknown): value is Bag => typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKnownKeys = (value: Bag, known: ReadonlySet<string>): boolean => Object.keys(value).every((key) => known.has(key));
const keys = (...names: string[]): ReadonlySet<string> => new Set(names);

const REFUSAL_FIELDS = keys("ok", "refused", "message", "note");
const COMMON_FIELDS = ["ok", "notice", "disclaimer", "note", "withheld_count", "withheld_note"];
const READ_FIELDS = keys(...COMMON_FIELDS, "expert", "section", "offset", "total_units", "next_offset", "units", "removed_units", "freshness", "high_risk");
const SEARCH_FIELDS = keys(...COMMON_FIELDS, "results", "uncovered_domains", "uncovered_jurisdictions", "more_results");
const EXPERT_FIELDS = keys("expert_id", "version_id", "title", "domain", "jurisdictions", "language", "risk_class", "scope", "protected");
const UNIT_STRINGS = ["type", "ref", "part_of", "text", "detail", "publisher", "locator", "as_of", "valid_until", "escalation"] as const;
const UNIT_LISTS = ["jurisdictions", "refs"] as const;
const UNIT_FIELDS = keys(...UNIT_STRINGS, ...UNIT_LISTS, "protected", "partial", "group_ok");
/** Avsnittene der enhetene danner grupper (et hode og medlemmene dets), og hodenes type. */
const GROUP_SECTIONS: ReadonlySet<string> = new Set(["procedures", "checklists", "decision_trees"]);
const GROUP_HEADS: ReadonlySet<string> = new Set(["procedure", "checklist", "decision_tree"]);
const FRESHNESS_FIELDS = keys("state", "last_verified_at", "age_days", "window_days", "warning", "confidence");
const HIGH_RISK_FIELDS = keys("jurisdictions", "as_of", "last_verified_at", "confidence", "escalation");
const RESULT_FIELDS = keys("expert_id", "version_id", "title", "domain", "jurisdictions", "risk_class", "scope", "protected", "freshness_state", "confidence", "warnings", "requires_jurisdiction", "counts");

const strings = (value: unknown): string[] | null => (Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null);
const scalar = (value: unknown): boolean => value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
const flatRecord = (value: unknown, known: ReadonlySet<string>): value is Bag =>
  isRecord(value) && onlyKnownKeys(value, known) && Object.values(value).every((v) => scalar(v) || strings(v) !== null);

/** Teksten må ikke være `SECRET_RESTRICTED` (samme klassifisering som minne- og kunnskapsskjermen; ekspertkunnskap har ikke noe minnerom). */
const cloudSafeText = (texts: string[]): boolean => classifyContentSensitivity({ memory_spaces: [], texts }).sensitivity !== "SECRET_RESTRICTED";

/** Gruppen en enhet i et gruppeavsnitt hører til (hodets `ref`); `undefined` når det ikke kan avgjøres. */
function groupOf(unit: unknown): string | undefined {
  if (!isRecord(unit)) return undefined;
  const key = unit["part_of"] === undefined && GROUP_HEADS.has(String(unit["type"])) ? unit["ref"] : unit["part_of"];
  return typeof key === "string" ? key : undefined;
}

/** Én enhet kan til skymodellen: ubeskyttet, hel gruppe (på siden, eller kontrollert av lasteren: `group_ok`), kjent form og trygg tekst. */
function unitIsCloudSafe(unit: unknown): boolean {
  if (!isRecord(unit) || !onlyKnownKeys(unit, UNIT_FIELDS) || unit["protected"] !== false) return false;
  const { partial, group_ok } = unit;
  if (group_ok !== undefined && group_ok !== true) return false;
  if (partial !== undefined && partial !== false && !(partial === true && group_ok === true)) return false;
  const texts: string[] = [];
  for (const field of UNIT_STRINGS) {
    const value = unit[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return false;
    texts.push(value);
  }
  for (const field of UNIT_LISTS) {
    const value = unit[field];
    if (value === undefined) continue;
    const list = strings(value);
    if (list === null) return false;
    texts.push(...list);
  }
  return cloudSafeText(texts);
}

/**
 * Predikatet composition root gir lasteren (`LookupDeps.cloudSafeUnit`): samme regel, uten delingsmerket (en del vurderes som den enheten den er). Lasteren setter `group_ok` på en delt gruppe kun når dette er sant for
 * HVER enhet i hele gruppen.
 */
export function expertUnitCloudSafe(unit: object): boolean {
  return unitIsCloudSafe({ ...unit, partial: false });
}

/** Ett søketreff kan til skymodellen: global, ubeskyttet, kjent form og trygg tekst. */
function resultIsCloudSafe(result: unknown): boolean {
  if (!isRecord(result) || !onlyKnownKeys(result, RESULT_FIELDS) || result["protected"] !== false || result["scope"] !== "global") return false;
  const { title, domain, counts } = result;
  const jurisdictions = strings(result["jurisdictions"]);
  const warnings = strings(result["warnings"]);
  if (typeof title !== "string" || typeof domain !== "string" || jurisdictions === null || warnings === null) return false;
  if (counts !== undefined && !(isRecord(counts) && Object.values(counts).every((v) => typeof v === "number"))) return false;
  return cloudSafeText([title, domain, ...jurisdictions, ...warnings]);
}

/** Toppnivåfelt som bare kan være de faste merknadene transporten og denne skjermen setter. */
function notesAreKnown(output: Bag): boolean {
  const fixed: ReadonlyArray<readonly [string, string]> = [
    ["notice", EXPERT_UNTRUSTED_NOTICE], ["disclaimer", EXPERT_HIGH_RISK_DISCLAIMER], ["note", PROTECTED_DATA_HIDDEN_NOTE], ["withheld_note", EXPERT_WITHHELD_PART_NOTE]
  ];
  const count = output["withheld_count"];
  return fixed.every(([field, value]) => output[field] === undefined || output[field] === value) && (count === undefined || (typeof count === "number" && Number.isInteger(count) && count >= 0));
}

export interface ExpertScreenOutcome {
  result: ToolResultMessage;
  /** Antall utelatte enheter/treff (eller 1 for et helt resultat). 0 = resultatet er urørt (samme objekt). */
  withheld: number;
}

export function screenExpertResultForCloud(out: ToolResultMessage): ExpertScreenOutcome {
  const whole = (): ExpertScreenOutcome => ({ result: { ...out, output: { withheld_count: 1, note: EXPERT_WITHHELD_ALL_NOTE } }, withheld: 1 });
  const untouched = (): ExpertScreenOutcome => ({ result: out, withheld: 0 });
  const output: unknown = out.output;
  if (output === null || output === undefined) return untouched();
  if (!out.success) {
    // En feil skal bare ha en forklaring; bærer den likevel pakkeinnhold, holdes den tilbake.
    return isRecord(output) && ("units" in output || "results" in output || "expert" in output) ? whole() : untouched();
  }
  if (!isRecord(output)) return whole();
  // allerede holdt tilbake i sin helhet (skjermen er idempotent)
  if (Object.keys(output).length === 2 && output["withheld_count"] === 1 && output["note"] === EXPERT_WITHHELD_ALL_NOTE) return untouched();
  if (output["ok"] === false) {
    const code = output["refused"];
    const fixed = typeof code === "string" && Object.hasOwn(EXPERT_REFUSAL_MESSAGES, code) && output["message"] === EXPERT_REFUSAL_MESSAGES[code];
    return fixed && onlyKnownKeys(output, REFUSAL_FIELDS) && notesAreKnown(output) ? untouched() : whole();
  }
  if (output["ok"] !== true || !notesAreKnown(output)) return whole();
  if (Array.isArray(output["units"])) return screenPack(out, output, whole, untouched);
  if (Array.isArray(output["results"])) return screenSearch(out, output, whole, untouched);
  return whole();
}

function screenPack(out: ToolResultMessage, output: Bag, whole: () => ExpertScreenOutcome, untouched: () => ExpertScreenOutcome): ExpertScreenOutcome {
  if (!onlyKnownKeys(output, READ_FIELDS)) return whole();
  const expert = output["expert"];
  if (!flatRecord(expert, EXPERT_FIELDS) || expert["protected"] !== false || expert["scope"] !== "global") return whole();
  const jurisdictions = strings(expert["jurisdictions"]);
  if (typeof expert["title"] !== "string" || typeof expert["domain"] !== "string" || jurisdictions === null || !cloudSafeText([expert["title"], expert["domain"], ...jurisdictions])) return whole();
  if (!(EXPERT_SECTIONS as readonly unknown[]).includes(output["section"])) return whole();
  if (!["offset", "total_units", "removed_units", "next_offset"].every((field) => output[field] === undefined || output[field] === null || typeof output[field] === "number")) return whole();
  if (output["freshness"] !== undefined && !flatRecord(output["freshness"], FRESHNESS_FIELDS)) return whole();
  if (output["high_risk"] !== undefined && !flatRecord(output["high_risk"], HIGH_RISK_FIELDS)) return whole();
  const freshness = (output["freshness"] ?? {}) as Bag;
  if (typeof freshness["warning"] === "string" && !cloudSafeText([freshness["warning"]])) return whole();
  const units = output["units"] as unknown[];
  // En gruppe går aldri halvt til skyen: er én enhet i den utrygg (eller en del av en gruppe lasteren ikke har kontrollert hele), holdes hele gruppen på siden tilbake.
  const grouped = GROUP_SECTIONS.has(output["section"] as string);
  if (grouped && units.some((unit) => groupOf(unit) === undefined)) return whole();
  const safe = units.map(unitIsCloudSafe);
  const blocked = new Set(grouped ? units.filter((_, i) => !safe[i]).map(groupOf) : []);
  const kept = units.filter((unit, i) => safe[i] === true && !(grouped && blocked.has(groupOf(unit))));
  if (kept.length === units.length) return untouched();
  const withheld = units.length - kept.length;
  return { result: { ...out, output: { ...output, units: kept, withheld_count: withheld, withheld_note: EXPERT_WITHHELD_PART_NOTE } as never }, withheld };
}

function screenSearch(out: ToolResultMessage, output: Bag, whole: () => ExpertScreenOutcome, untouched: () => ExpertScreenOutcome): ExpertScreenOutcome {
  if (!onlyKnownKeys(output, SEARCH_FIELDS)) return whole();
  for (const field of ["uncovered_domains", "uncovered_jurisdictions"]) if (output[field] !== undefined && strings(output[field]) === null) return whole();
  if (output["more_results"] !== undefined && typeof output["more_results"] !== "boolean") return whole();
  const results = output["results"] as unknown[];
  const kept = results.filter(resultIsCloudSafe);
  if (kept.length === results.length) return untouched();
  const withheld = results.length - kept.length;
  return { result: { ...out, output: { ...output, results: kept, withheld_count: withheld, withheld_note: EXPERT_WITHHELD_PART_NOTE } as never }, withheld };
}

/** Merknaden i chatten (bak svaret). Ingen parenteser inne i teksten (se `stripSystemNotes`), og ingen ord klassifiseringen reagerer på (låst av en test). */
export function chatExpertWithheldNote(): string {
  return "\n\n(Deler av ekspertpakken ble holdt tilbake fra skymodellen fordi innholdet ikke kan deles der, så svaret kan mangle noe. Skriv «kun lokale modeller» i spørsmålet hvis du vil ha det med.)";
}
