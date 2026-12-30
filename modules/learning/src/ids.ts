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
