import { randomUUID } from "node:crypto";
import type pg from "pg";
import { RADAR_RETENTION_DAYS, type RadarQuarantineCause, type RadarSecurityEvent, type RadarSecuritySink } from "@jarvis/contracts";
import type { ExaminedDocument, ExaminedElement } from "./examine.ts";
import { buildOpportunity } from "./opportunity.ts";
import { deleteExpiredRadarItems, saveRadarElement, type RadarItemWrite, type RadarSaveOutcome } from "./store.ts";
import { isFromPrimary, primaryEvidence, verifyAgainstPrimary } from "./verify.ts";

/**
 * ETT SVEIPS LAGRING (kalles etter at alle kilder er hentet og vurdert): (1) slett utgåtte rader, (2) bygg primærbeviset av dette sveipets primærkilder, (3) per element: verifiser, lagre med proveniens,
 * ranger (mulighet) eller sett i karantene, (4) si fra til sikkerhetssluket for hver NY karanteneårsak. Ingen nettverk, ingen modell, ingen forslag (L7). En feil i sluket stopper aldri sveipet og skjuler
 * aldri karantenen (raden og revisjonen er allerede skrevet); en lagringsfeil for ett element telles og stopper ikke de andre.
 */
export interface RadarSweepStorage {
  readonly task_id: string;
  /** Nye rader (ubetrodde og karantenerte). */
  stored: number;
  duplicates: number;
  /** Nye karantenerader (mønstertreff og motsigelser). */
  quarantined: number;
  mismatches: number;
  /** Elementer som ikke ble lagret fordi skanneren fant en hemmelighet. */
  secret_detected: number;
  opportunities: number;
  superseded: number;
  upgraded: number;
  expired: number;
  /** Kall til sikkerhetssluket (én per ny karanteneårsak). */
  security_events: number;
  sink_errors: number;
  store_errors: number;
  parse_errors: number;
}

export interface RadarPipelineOptions {
  readonly pool: pg.Pool;
  /** Installasjonens eier-tenant (`JARVIS_TENANT_ID`). */
  readonly tenantId: string;
  readonly sink: RadarSecuritySink;
  readonly now?: () => Date;
}

export interface RadarCounterSink extends RadarSecuritySink {
  readonly total: () => number;
  readonly byCause: () => Readonly<Partial<Record<RadarQuarantineCause, number>>>;
}

/** Eneste sluk i denne pakken: en teller (MC13a-adapteren hører til en senere pakke). */
export function createRadarCounterSink(): RadarCounterSink {
  const counts: Partial<Record<RadarQuarantineCause, number>> = {};
  let total = 0;
  return {
    record(event: RadarSecurityEvent): void {
      total += 1;
      counts[event.cause] = (counts[event.cause] ?? 0) + 1;
    },
    total: () => total,
    byCause: () => ({ ...counts })
  };
}

export const radarTaskId = (now: Date): string => `radar-sweep-${now.toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;

export const radarRetentionCutoff = (now: Date): string => new Date(now.getTime() - RADAR_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();

export async function storeRadarDocuments(options: RadarPipelineOptions, documents: readonly ExaminedDocument[]): Promise<RadarSweepStorage> {
  const now = (options.now ?? (() => new Date()))();
  const summary: RadarSweepStorage = {
    task_id: radarTaskId(now), stored: 0, duplicates: 0, quarantined: 0, mismatches: 0, secret_detected: 0, opportunities: 0, superseded: 0, upgraded: 0, expired: 0, security_events: 0, sink_errors: 0, store_errors: 0, parse_errors: 0
  };
  const emit = async (event: RadarSecurityEvent): Promise<void> => {
    summary.security_events += 1;
    try {
      await options.sink.record(event);
    } catch {
      summary.sink_errors += 1;
    }
  };

  // Utgåtte rader først: et uendret element som har utløpt, lagres på nytt i samme sveip i stedet for å forsvinne til neste.
  summary.expired = await deleteExpiredRadarItems(options.pool, options.tenantId, radarRetentionCutoff(now));
  const evidence = primaryEvidence(documents);

  for (const document of documents) {
    if (document.parseError !== null) {
      summary.parse_errors += 1;
      continue;
    }
    for (const element of document.elements) {
      try {
        await storeElement(options, summary, evidence, document, element, emit);
      } catch {
        summary.store_errors += 1;
      }
    }
  }
  return summary;
}

async function storeElement(
  options: RadarPipelineOptions,
  summary: RadarSweepStorage,
  evidence: ReturnType<typeof primaryEvidence>,
  document: ExaminedDocument,
  element: ExaminedElement,
  emit: (event: RadarSecurityEvent) => Promise<void>
): Promise<void> {
  const status = element.quarantined ? null : verifyAgainstPrimary({ fromPrimary: isFromPrimary(document, element.facts), facts: element.facts }, evidence);
  const mismatch = status === "mismatch";
  const quarantined = element.quarantined || mismatch;
  const item: RadarItemWrite = {
    source_name: document.source.sourceName,
    source_url: document.source.sourceUrl,
    radar_kind: document.source.kind,
    source_format: document.source.format,
    adapter_id: document.adapter.id,
    adapter_version: document.adapter.version,
    fetched_at: document.fetchedAt,
    content_digest: element.digest,
    bytes: document.bytes,
    trust: quarantined ? "quarantined" : "untrusted",
    findings: mismatch ? [...element.findings, "primary_mismatch"] : element.findings,
    title: quarantined ? null : element.title,
    summary: quarantined ? null : element.summary,
    facts: quarantined ? {} : element.facts,
    task_id: summary.task_id
  };
  const opportunity = status === null || mismatch ? null : { ...buildOpportunity(document.source.kind, element.facts, status), subject_key: element.subjectKey };
  const cause = element.quarantined ? "injection_pattern" : mismatch ? "primary_mismatch" : null;
  const outcome: RadarSaveOutcome = await saveRadarElement(options.pool, options.tenantId, { item, opportunity, cause });

  switch (outcome.kind) {
    case "secret":
      summary.secret_detected += 1;
      await emit({ cause: "secret_detected", source_name: outcome.source_name_clean ? item.source_name : "[redacted]", findings: ["secret_detected"], item_id: null });
      return;
    case "duplicate":
      summary.duplicates += 1;
      return;
    case "upgraded":
      summary.upgraded += 1;
      summary.opportunities += 1;
      summary.superseded += outcome.superseded;
      return;
    case "inserted":
    case "replaced":
      summary.stored += 1;
      if (cause !== null) {
        summary.quarantined += 1;
        if (cause === "primary_mismatch") summary.mismatches += 1;
        await emit({ cause, source_name: item.source_name, findings: [...item.findings], item_id: outcome.item_id });
      } else if (opportunity !== null) {
        summary.opportunities += 1;
        if (outcome.kind === "inserted") summary.superseded += outcome.superseded;
      }
  }
}
