// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import type { SourceId } from "./types.ts";

/** Deterministiske id-er og digester: et nytt forsøk eller en krasj midt i en runde gir NØYAKTIG samme id, så en erfaring kan aldri oppstå to ganger. */
const hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);

export const keyDigest = (value: string): string => `k_${hex(value)}`;
export const experienceIdFor = (tenantId: string, sourceId: SourceId, sourceKey: string): string => `exp_${hex(JSON.stringify([tenantId, sourceId, sourceKey]))}`;
export const opportunityIdFor = (tenantId: string, experienceId: string): string => `mop_${hex(JSON.stringify([tenantId, experienceId]))}`;
export const deltaIdFor = (tenantId: string, eventId: string): string => `sd_${hex(JSON.stringify([tenantId, eventId]))}`;

/**
 * SQL-uttrykket som gir NØYAKTIG samme digest som `keyDigest` (testet mot hverandre). `expression` er en kolonne eller et uttrykk fra denne modulens egne spørringer - aldri brukerinput.
 */
export const sqlKeyDigest = (expression: string): string => `('k_' || substr(encode(sha256(convert_to(${expression}, 'UTF8')), 'hex'), 1, 32))`;

const EXPERIENCE_ID = /^exp_[0-9a-f]{32}$/;
export function isExperienceId(value: unknown): value is string {
  return typeof value === "string" && EXPERIENCE_ID.test(value);
}

/** En korreksjons `{kind, id}`-referanse slik hendelsen bærer den. */
export interface CorrectionRef {
  readonly kind: string;
  readonly id: string;
}

/** Slik en korreksjonsreferanse LAGRES: `experience:<erfarings-id>` eller `slag:k_<digest av id-en>` - aldri en rå kildenøkkel (migrasjon 255 krever det samme). */
export function storedCorrectionRef(ref: CorrectionRef): string {
  return ref.kind === "experience" && isExperienceId(ref.id) ? `experience:${ref.id}` : `${ref.kind}:${keyDigest(ref.id)}`;
}

/** Ref-slagene som peker på en fanget kilde. Situasjonssignaler har ingen ref-slag og kan bare pekes på med erfarings-id-en. */
const SOURCE_OF_REF_KIND: Readonly<Record<string, SourceId | undefined>> = Object.freeze({ tool_execution: "tool_executions", task: "tasks" });

/** Merket (kilde, digest) som sperrer en referanse etter «glem»: gravsteinen for en erfarings-id, eller kildens eget sperremerke. `undefined` når registeret ikke kan knytte referansen til en kilde. */
export function correctionBlockMark(ref: CorrectionRef): { readonly sourceId: SourceId; readonly sourceDigest: string } | undefined {
  if (ref.kind === "experience") return isExperienceId(ref.id) ? { sourceId: "events", sourceDigest: keyDigest(`experience:${ref.id}`) } : undefined;
  const sourceId = Object.hasOwn(SOURCE_OF_REF_KIND, ref.kind) ? SOURCE_OF_REF_KIND[ref.kind] : undefined;
  return sourceId === undefined ? undefined : { sourceId, sourceDigest: keyDigest(ref.id) };
}

/**
 * Eierens rettelse «dette stemmer ikke» (WP-CI1b) gjelder ETT utfall: status, grunnlag og observasjonstid slik erfaringen sto da. Versjonen (en digest av dem) står i idempotensnøkkelen, så et dobbeltklikk
 * dedupes mens et NYTT utfall (f.eks. en ny utførelse) kan rettes igjen. Deltaet husker den som `ci_outcome:<versjon>` i `target_ref` (ikke et av hendelsens ref-slag, så ingen nyttelast kan forfalske det).
 */
export const OWNER_CORRECTION_SOURCE = "ci.experience-ledger";
/** Den ene hendelsestypen registeret leser (som spørringsparameter, så koblingsvakten ser hvem som konsumerer typen). */
export const CORRECTION_EVENT_TYPE = "CorrectionReceived";
/** SQL for observasjonstiden i utfallsversjonen: samme uttrykk der nøkkelen lages (`correction.ts`) og der den sammenlignes (`owner-view.ts`). */
export const OUTCOME_OBSERVED_SQL = "extract(epoch FROM outcome_observed_at)::text";
export const outcomeVersion = (status: string, basis: string, observed: string): string => keyDigest(JSON.stringify([status, basis, observed]));
export const ownerCorrectionKey = (experienceId: string, version: string): string => `ci-correction:${experienceId}:${version}`;
const OWNER_CORRECTION_KEY = /^ci-correction:(exp_[0-9a-f]{32}):(k_[0-9a-f]{32})$/;
/** Erfaringen og utfallsversjonen en eierrettelses hendelse gjelder (`undefined` for hendelser fra andre kilder eller med en annen nøkkel). */
export function ownerCorrectionOf(source: string, key: string): { readonly experienceId: string; readonly version: string } | undefined {
  const match = source === OWNER_CORRECTION_SOURCE ? OWNER_CORRECTION_KEY.exec(key) : null;
  return match === null ? undefined : { experienceId: match[1]!, version: match[2]! };
}
export const outcomeRef = (version: string): string => `ci_outcome:${version}`;

/**
 * Gjelder et delta utfallet slik det står nå? En eierrettelse gjelder nøyaktig den versjonen den ble skrevet for; andre rettelser gjelder et utfall som ikke er observert etter rettelsen.
 */
export function deltaAppliesTo(delta: { readonly target_ref: string | null; readonly corrected_ms: number }, current: { readonly version: string; readonly observedMs: number }): boolean {
  return delta.target_ref?.startsWith("ci_outcome:") === true ? delta.target_ref === outcomeRef(current.version) : delta.corrected_ms >= current.observedMs;
}

/** Alle måtene en lagret korreksjon kan peke på ÉN erfaring: erfarings-id-en, og kildens ref-slag med kildens digest. */
export function correctionRefsOf(experienceId: string, sourceId: string, sourceDigest: string): string[] {
  const kind = Object.keys(SOURCE_OF_REF_KIND).find((k) => SOURCE_OF_REF_KIND[k] === sourceId);
  return [`experience:${experienceId}`, ...(kind === undefined ? [] : [`${kind}:${sourceDigest}`])];
}
