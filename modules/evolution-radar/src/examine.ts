import { createHash } from "node:crypto";
import {
  RADAR_MAX_FINDINGS,
  RADAR_SOURCE_NAME_MAX_CHARS,
  RADAR_SUMMARY_MAX_CHARS,
  RADAR_TITLE_MAX_CHARS,
  RADAR_URL_MAX_CHARS,
  type RadarAdapterEntry,
  type RadarFacts,
  type RadarFormat,
  type RadarKind,
  type RadarParseError
} from "@jarvis/contracts";
import { ingestRadarItem, sanitizeUntrustedText } from "@jarvis/self-modification/radar";
import { failed } from "./adapters/bounded.ts";
import { RADAR_ADAPTERS } from "./adapters/index.ts";

/**
 * Fra hentet dokument til vurderte elementer: adapteren (ren parser) trekker ut tekst og fakta, og HVER uttrukne tekst går gjennom sikkerhetssonen (`ingestRadarItem`: sanering + injeksjonsmønstre) FØR noe annet skjer
 * (verifikasjon, lagring). Et element i karantene beholder KUN digest og funnkoder: aldri tittel, sammendrag eller fakta. Ren funksjon: ingen I/O.
 */
export interface RadarDocument {
  readonly sourceName: string;
  readonly sourceUrl: string;
  readonly kind: RadarKind;
  readonly format: RadarFormat;
  /** Økosystemet kilden er primærkilde for, ellers `null`. */
  readonly primaryFor: string | null;
  readonly body: string;
  readonly bytes: number;
  readonly fetchedAt: string;
}

export interface ExaminedElement {
  /** sha256 over det rå uttrekket: et uendret element gir samme digest (og dermed ingen ny rad). */
  readonly digest: string;
  /** sha256 over kilde og stabil nøkkel: en nyere vurdering av det samme erstatter den eldre muligheten. */
  readonly subjectKey: string;
  readonly quarantined: boolean;
  readonly securityEvent: boolean;
  readonly findings: readonly string[];
  readonly title: string | null;
  readonly summary: string | null;
  readonly facts: RadarFacts;
}

export interface ExaminedDocument {
  readonly source: Pick<RadarDocument, "sourceName" | "sourceUrl" | "kind" | "format" | "primaryFor">;
  readonly adapter: { readonly id: string; readonly version: string };
  readonly bytes: number;
  readonly fetchedAt: string;
  /** Ikke-`null`: dokumentet er forkastet i sin helhet (ingen elementer, ingen påstander). */
  readonly parseError: RadarParseError | null;
  readonly elements: readonly ExaminedElement[];
  readonly claims: readonly RadarFacts[];
  readonly truncated: boolean;
}

/** Sonen tar høyst så mange tegn brødtekst per kall; lengre uttrekk skannes i overlappende deler (overlappet er større enn det lengste mønstertreffet). */
const ZONE_BODY_CHARS = 20_000;
const ZONE_OVERLAP_CHARS = 400;

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export function zoneChunks(text: string): string[] {
  if (text.length <= ZONE_BODY_CHARS) return [text];
  const out: string[] = [];
  for (let at = 0; at < text.length; at += ZONE_BODY_CHARS - ZONE_OVERLAP_CHARS) out.push(text.slice(at, at + ZONE_BODY_CHARS));
  return out;
}

function examineEntry(document: RadarDocument, entry: RadarAdapterEntry): ExaminedElement {
  const zoneTitle = (entry.title.trim() === "" ? document.sourceName : entry.title).slice(0, RADAR_TITLE_MAX_CHARS);
  // Tittelen skannes av sonen selv; kun det som ikke får plass i tittelfeltet legges i brødteksten.
  const parts = [entry.summary, ...entry.scan, ...(entry.title.length > RADAR_TITLE_MAX_CHARS ? [entry.title] : [])].filter((p) => p !== "");
  const findings: string[] = [];
  let quarantined = false;
  let securityEvent = false;
  for (const body of zoneChunks(parts.join("\n"))) {
    const zone = ingestRadarItem({ kind: document.kind, source_url: document.sourceUrl, source_name: document.sourceName, title: zoneTitle, body, fetched_at: document.fetchedAt });
    quarantined ||= zone.quarantined;
    securityEvent ||= zone.security_event;
    for (const finding of zone.findings) if (!findings.includes(finding)) findings.push(finding);
  }
  const title = quarantined ? null : sanitizeUntrustedText(entry.title, RADAR_TITLE_MAX_CHARS) || sanitizeUntrustedText(document.sourceName, RADAR_TITLE_MAX_CHARS) || "radar";
  const summary = quarantined ? null : sanitizeUntrustedText(entry.summary, RADAR_SUMMARY_MAX_CHARS) || null;
  return {
    digest: sha256(JSON.stringify([document.format, entry.title, entry.summary, entry.scan, entry.facts])),
    subjectKey: sha256(JSON.stringify([document.sourceName, entry.key])),
    quarantined,
    securityEvent,
    findings: findings.slice(0, RADAR_MAX_FINDINGS),
    title,
    summary,
    facts: quarantined ? {} : entry.facts
  };
}

/** Kildens navn og URL må oppfylle det samme som lageret krever (https uten brukerinfo, begrenset lengde): ellers forkastes HELE dokumentet, i stedet for at sonen avviser hvert element som «injeksjon». */
function sourceIsStorable(document: RadarDocument): boolean {
  if (document.sourceName.length === 0 || document.sourceName.length > RADAR_SOURCE_NAME_MAX_CHARS || document.sourceUrl.length > RADAR_URL_MAX_CHARS) return false;
  try {
    const url = new URL(document.sourceUrl);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

export function examineRadarDocument(document: RadarDocument): ExaminedDocument {
  const adapter = RADAR_ADAPTERS[document.format];
  const parsed = sourceIsStorable(document) ? adapter.parse({ body: document.body, sourceName: document.sourceName }) : failed("wrong_shape");
  const elements: ExaminedElement[] = [];
  const seen: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const entry of parsed.entries) {
    const element = examineEntry(document, entry);
    if (seen[element.digest] === true) continue;
    seen[element.digest] = true;
    elements.push(element);
  }
  return {
    source: { sourceName: document.sourceName, sourceUrl: document.sourceUrl, kind: document.kind, format: document.format, primaryFor: document.primaryFor },
    adapter: { id: adapter.id, version: adapter.version },
    bytes: document.bytes,
    fetchedAt: document.fetchedAt,
    parseError: parsed.error,
    elements,
    claims: parsed.claims,
    truncated: parsed.truncated
  };
}
