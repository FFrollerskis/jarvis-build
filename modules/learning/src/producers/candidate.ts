// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { ErasureCutoffs } from "../erasure-cutoffs.ts";
import type { WriteResult } from "../store.ts";
import type { ExperiencePorts, LearningClient, MarkDisposition, RetentionWindows, SourceId } from "../types.ts";

/**
 * Formen hver produsent gir prosjektoren: én kilderad med merkenøkkel og tilstand, og en `process` som vurderer og eventuelt skriver den. Prosjektoren kjører hver kandidat i sitt eget savepoint og setter
 * merket - så én ødelagt rad aldri velter runden og aldri vurderes i det uendelige.
 */
export interface ProducerContext {
  readonly tenantId: string;
  readonly ports: ExperiencePorts;
  readonly windows: RetentionWindows;
  readonly cutoffs: ErasureCutoffs;
  readonly batch: number;
}

export interface Processed {
  readonly disposition: MarkDisposition;
  readonly write?: WriteResult | "delta";
}

export interface Candidate {
  readonly sourceId: SourceId;
  readonly sourceDigest: string;
  readonly state: string;
  readonly anchorAt: string;
  process(client: LearningClient): Promise<Processed>;
}

export type Producer = (client: LearningClient, ctx: ProducerContext) => Promise<readonly Candidate[]>;

export const done = (disposition: MarkDisposition): Processed => ({ disposition });
