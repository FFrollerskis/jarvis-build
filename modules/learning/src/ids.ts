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

/** Alle måtene en lagret korreksjon kan peke på ÉN erfaring: erfarings-id-en, og kildens ref-slag med kildens digest. */
export function correctionRefsOf(experienceId: string, sourceId: string, sourceDigest: string): string[] {
  const kind = Object.keys(SOURCE_OF_REF_KIND).find((k) => SOURCE_OF_REF_KIND[k] === sourceId);
  return [`experience:${experienceId}`, ...(kind === undefined ? [] : [`${kind}:${sourceDigest}`])];
}
