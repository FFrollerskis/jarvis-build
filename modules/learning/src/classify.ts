// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { DataSensitivity, TaskFamilyDecision } from "@jarvis/contracts";
import { LEARNING_SPACES, type LearningSpace } from "./types.ts";

/**
 * Rene avgjørelser om sensitivitet, minneområde og utelatelse. Ingen gjetning: en påkrevd del som mangler gir «ukjent» (undefined), og ukjent er aldri det mildeste nivået.
 */
const RANK: Readonly<Record<DataSensitivity, number>> = Object.freeze({ PUBLIC_OR_LOW_SENSITIVITY: 0, PRIVATE: 1, BUSINESS_CONFIDENTIAL: 2, SECRET_RESTRICTED: 3 });

/**
 * Sensitiviteten til et materiale satt sammen av flere påkrevde kilder. Et kjent SECRET_RESTRICTED avgjør alene (utelatelse); ellers krever svaret at ALLE kildene er kjent (en ukjent verdi er ukjent,
 * også ved kjøring), og det strengeste vinner.
 */
export function combinedSensitivity(required: ReadonlyArray<DataSensitivity | undefined>): DataSensitivity | undefined {
  if (required.includes("SECRET_RESTRICTED")) return "SECRET_RESTRICTED";
  if (required.length === 0) return undefined;
  let strictest: DataSensitivity | undefined;
  for (const value of required) {
    if (value === undefined || !Object.hasOwn(RANK, value)) return undefined;
    if (strictest === undefined || RANK[value] > RANK[strictest]) strictest = value;
  }
  return strictest;
}

export type SpaceChoice = { readonly kind: "space"; readonly space: LearningSpace } | { readonly kind: "restricted" } | { readonly kind: "unknown" };

/** Rekkefølgen når en jobb har flere områder: det mest private vinner. */
const SPACE_PRIORITY: readonly LearningSpace[] = Object.freeze(["personal", "home", "shared", "project", "business"]);

/** Ett område for en erfaring ut fra områdene kilden hadde. Helse eller gjesterom i lista = utelatt, uansett hva mer som står der. Tom eller ukjent liste = ukjent. */
export function learningSpace(spaces: readonly unknown[]): SpaceChoice {
  if (spaces.includes("health") || spaces.includes("guest")) return { kind: "restricted" };
  const space = SPACE_PRIORITY.find((s) => spaces.includes(s));
  return space === undefined ? { kind: "unknown" } : { kind: "space", space };
}

export function isLearningSpace(value: unknown): value is LearningSpace {
  return typeof value === "string" && (LEARNING_SPACES as readonly string[]).includes(value);
}

/** Blokkeringer som betyr at erfaringen IKKE lagres i det hele tatt. */
const EXCLUDING_BLOCKS: readonly string[] = Object.freeze(["restricted_space", "restricted_sensitivity", "restricted_flag", "restricted_domain"]);

export function exclusionOf(decision: TaskFamilyDecision): "excluded_restricted" | "space_unknown" | null {
  if (decision.learning_blocks.some((b) => EXCLUDING_BLOCKS.includes(b))) return "excluded_restricted";
  if (decision.learning_blocks.includes("unknown_space")) return "space_unknown";
  return null;
}
