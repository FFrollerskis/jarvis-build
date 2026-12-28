import { randomUUID } from "node:crypto";
import type pg from "pg";
import { RADAR_RETENTION_DAYS, type RadarPrimaryStatus, type RadarQuarantineCause, type RadarSecurityEvent, type RadarSecuritySink } from "@jarvis/contracts";
import type { ExaminedDocument, ExaminedElement } from "./examine.ts";
import { buildOpportunity } from "./opportunity.ts";
import { deleteExpiredRadarItems, retireWithdrawnOpportunities, saveRadarElement, type RadarItemWrite, type RadarSaveOutcome } from "./store.ts";
import { isFromPrimary, primaryEvidence, verifyAgainstPrimary } from "./verify.ts";

/**
 * ETT SVEIPS LAGRING (kalles etter at alle kilder er hentet og vurdert): (1) slett utgåtte rader, (2) bygg primærbeviset av dette sveipets primærkilder, (3) lukk muligheter om tilbaketrukne varsler, (4) vurder
 * alle elementene, så ett emne får ÉN mulighet (det første elementets) og ingen hvis noe element for emnet holdes tilbake, (5) lagre med proveniens eller sett i karantene, og si fra til sikkerhetssluket for hver
 * NY karanteneårsak. Ingen nettverk, ingen modell, ingen forslag (L7). En feil i sluket stopper aldri sveipet og skjuler aldri karantenen (raden og revisjonen er allerede skrevet); en lagringsfeil for ett
 * element telles og stopper ikke de andre.
 */
export interface RadarSweepStorage {
  readonly task_id: string;
  /** Nye rader (ubetrodde og karantenerte). */
  stored: number;
  duplicates: number;
  /** Nye karantenerader (mønstertreff og motsigelser). */
  quarantined: number;
  mismatches: number;
  /** Elementer der skanneren fant en mulig hemmelighet (ikke lagret, eller lagret uten sammendrag). */
  secret_detected: number;
  /** Av `secret_detected`: elementer lagret uten sammendrag fordi treffet lå i en del som aldri ville blitt lagret. */
  secret_text_dropped: number;
  /** Nye åpne muligheter. */
  opportunities: number;
  superseded: number;
  upgraded: number;
  downgraded: number;
  /** Muligheter gjenopprettet for et element som observeres igjen. */
  renewed: number;
  /** Muligheter lukket fordi et varsel er trukket tilbake (telles også i `superseded`). */
  withdrawn: number;
  expired: number;
  /** Kall til sikkerhetssluket (én per ny karanteneårsak). */
  security_events: number;
  sink_errors: number;
  store_errors: number;
  parse_errors: number;
  /** Elementer som ikke ble lest fordi en grense ble nådd. */
  dropped: number;
  /** Kilder der lange tekster ble kuttet uten at elementer falt ut. */
  cut_sources: number;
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

interface Assessed {
  readonly document: ExaminedDocument;
  readonly element: ExaminedElement;
  /** `null` når elementet allerede er i karantene. */
  readonly status: RadarPrimaryStatus | null;
  /** Emnet kan ikke få noen mulighet av denne observasjonen. */
  readonly blocks: boolean;
}

/** Tilbaketrukket av kilden selv eller av en primærkilde for elementets økosystem (uten økosystem: av en hvilken som helst primærkilde). */
function isWithdrawn(documents: readonly ExaminedDocument[], document: ExaminedDocument, element: ExaminedElement): boolean {
  const { advisory_id: advisory, ecosystem } = element.facts;
  if (advisory === undefined) return false;
  return documents.some(
    (d) => d.parseError === null && d.withdrawn.includes(advisory) && (d.source.sourceName === document.source.sourceName || (d.source.primaryFor !== null && (ecosystem === undefined || ecosystem === d.source.primaryFor)))
  );
}

export async function storeRadarDocuments(options: RadarPipelineOptions, documents: readonly ExaminedDocument[]): Promise<RadarSweepStorage> {
  const now = (options.now ?? (() => new Date()))();
  const summary: RadarSweepStorage = {
    task_id: radarTaskId(now), stored: 0, duplicates: 0, quarantined: 0, mismatches: 0, secret_detected: 0, secret_text_dropped: 0, opportunities: 0, superseded: 0, upgraded: 0, downgraded: 0, renewed: 0, withdrawn: 0, expired: 0,
    security_events: 0, sink_errors: 0, store_errors: 0, parse_errors: 0, dropped: 0, cut_sources: 0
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
  const assessed: Assessed[] = [];
  for (const document of documents) {
    if (document.parseError !== null) {
      summary.parse_errors += 1;
      continue;
    }
    summary.dropped += document.dropped;
    if (document.dropped === 0 && document.truncated) summary.cut_sources += 1;
    if (document.withdrawn.length > 0) {
      try {
        const retired = await retireWithdrawnOpportunities(options.pool, options.tenantId, document.source, document.withdrawn);
        summary.withdrawn += retired;
        summary.superseded += retired;
      } catch {
        summary.store_errors += 1;
      }
    }
    for (const element of document.elements) {
      const status = element.quarantined ? null : verifyAgainstPrimary({ fromPrimary: isFromPrimary(document, element.facts), facts: element.facts }, evidence);
      const blocks = status === null || status === "mismatch" || element.secret || isWithdrawn(documents, document, element);
      assessed.push({ document, element, status, blocks });
    }
  }

  const blocked = new Set(assessed.filter((a) => a.blocks).map((a) => a.element.subjectKey));
  const held = new Set<string>();
  for (const a of assessed) {
    const key = a.element.subjectKey;
    const holds = !blocked.has(key) && !held.has(key);
    if (holds) held.add(key);
    try {
      await storeElement(options, summary, a, { holds, retire: blocked.has(key) }, emit);
    } catch {
      summary.store_errors += 1;
    }
  }
  return summary;
}

async function storeElement(
  options: RadarPipelineOptions,
  summary: RadarSweepStorage,
  { document, element, status }: Assessed,
  subject: { readonly holds: boolean; readonly retire: boolean },
  emit: (event: RadarSecurityEvent) => Promise<void>
): Promise<void> {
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
  const opportunity = subject.holds && status !== null && !mismatch ? buildOpportunity(document.source.kind, element.facts, status) : null;
  const cause = element.quarantined ? "injection_pattern" : mismatch ? "primary_mismatch" : null;
  const secretTail = element.secretTail && !quarantined;
  const outcome: RadarSaveOutcome = await saveRadarElement(options.pool, options.tenantId, {
    item, subject_key: element.subjectKey, opportunity, retire: subject.retire, cause, secret: element.secret && !quarantined, secretTail
  });

  summary.superseded += outcome.superseded;
  // Lagret uten sammendrag: telles og meldes som hemmelighetstreff (den vanlige lagringen telles under).
  if (secretTail && outcome.kind !== "secret") {
    summary.secret_detected += 1;
    summary.secret_text_dropped += 1;
    await emit({ cause: "secret_detected", source_name: item.source_name, findings: ["secret_detected"], item_id: "item_id" in outcome ? outcome.item_id : null });
  }
  switch (outcome.kind) {
    case "secret":
      summary.secret_detected += 1;
      await emit({ cause: "secret_detected", source_name: outcome.source_name_clean ? item.source_name : "[redacted]", findings: ["secret_detected"], item_id: null });
      return;
    case "duplicate":
      summary.duplicates += 1;
      return;
    case "upgraded":
    case "downgraded":
    case "renewed":
      summary[outcome.kind] += 1;
      summary.opportunities += 1;
      return;
    case "inserted":
    case "replaced":
      summary.stored += 1;
      if (cause !== null) {
        summary.quarantined += 1;
        if (cause === "primary_mismatch") summary.mismatches += 1;
        await emit({ cause, source_name: item.source_name, findings: [...item.findings], item_id: outcome.item_id });
      } else if (opportunity !== null) summary.opportunities += 1;
  }
}
