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
import { scanStructuredForSecrets } from "@jarvis/core";
import { ingestRadarItem, sanitizeUntrustedText } from "@jarvis/self-modification/radar";
import { cutAtWord, failed } from "./adapters/bounded.ts";
import { RADAR_ADAPTERS } from "./adapters/index.ts";

/**
 * Fra hentet dokument til vurderte elementer: adapteren (ren parser) trekker ut tekst og fakta, og HVER uttrukne tekst går gjennom sikkerhetssonen (`ingestRadarItem`: sanering + injeksjonsmønstre) FØR noe annet skjer
 * (verifikasjon, lagring). Sonen sjekker både det rå uttrekket og NØYAKTIG det som skal lagres (tittel, sammendrag og hver faktaverdi etter all sanering og kutting), også i en inspeksjonsvisning uten usynlige tegn.
 * Hemmelighetsskanneren får den ukuttede teksten: treff i det som ville blitt lagret holder elementet tilbake; treff kun i sammendragets ulagrede hale dropper sammendraget. Et element i karantene beholder KUN digest og
 * funnkoder: aldri tittel, sammendrag eller fakta. Ren funksjon: ingen I/O.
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
  /** Kalleren har allerede kuttet kroppen (tekstkildene): dokumentet er avkortet. */
  readonly precut?: boolean;
  /** Hele innholdet når kalleren har kuttet kroppen: KUN til innholdsdigesten (aldri skannet eller lagret). */
  readonly uncut?: string;
}

export interface ExaminedElement {
  /** sha256 over uttrekket, også det som er kuttet bort: et uendret element gir samme digest (og dermed ingen ny rad). */
  readonly digest: string;
  /** sha256 over kilde og stabil nøkkel: en nyere vurdering av det samme erstatter den eldre muligheten. */
  readonly subjectKey: string;
  readonly quarantined: boolean;
  readonly securityEvent: boolean;
  readonly findings: readonly string[];
  /** Tittelen, faktaene eller det sammendraget som ville blitt lagret, har en mulig hemmelighet: elementet lagres ikke. */
  readonly secret: boolean;
  /** Treff KUN i den delen av sammendraget som ikke ville blitt lagret: tittel og fakta lagres, sammendraget ikke. */
  readonly secretTail: boolean;
  readonly title: string | null;
  readonly summary: string | null;
  readonly facts: RadarFacts;
  /** Faktaene til et element i karantene. KUN for at primærbeviset aldri tolker fraværet av akkurat dette faktumet som motsigelse; lagres aldri. */
  readonly withheld: RadarFacts | null;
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
  /** Akkurat de varslene og pakkene en grense utelot. */
  readonly unread: readonly RadarFacts[];
  /** `unread` er selv kuttet. */
  readonly unreadOverflow: boolean;
  /** Elementer en grense utelot. */
  readonly dropped: number;
  /** Varsler kilden har trukket tilbake. */
  readonly withdrawn: readonly string[];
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

/**
 * Inspeksjonsvisning for mønstersjekken: usynlige og formaterende tegn fjernes (samme klasse som hemmelighetsskannerens visning i kjernen, som kjernen ikke eksporterer), kompatibilitetstegn foldes (NFKC) og
 * blanktegn blir vanlige mellomrom. KUN til sjekken, aldri til det som lagres; mønstrene er uendret, og originalen sjekkes også, så visningen kan bare legge til treff.
 */
const INVISIBLE = new RegExp(`[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Mn}\\p{Me}\\x80-\\x9f${[0x2800, 0xfffc, 0xfffd].map((cp) => String.fromCodePoint(cp)).join("")}]`, "gu");
const inspectionView = (text: string): string => sanitizeUntrustedText(text.normalize("NFKC").replace(INVISIBLE, "").replace(/[\p{Zs}\t]+/gu, " "), Number.MAX_SAFE_INTEGER);

interface Verdict {
  readonly findings: readonly string[];
  readonly quarantined: boolean;
  readonly securityEvent: boolean;
}

/** Sjekkene for ett dokument, husket per TEKST: delte strenger (ett varsels beskrivelse i mange elementer) sjekkes én gang, så arbeidet er lineært i dokumentet. */
function createInspector(document: RadarDocument) {
  const sanitized = new Map<string, string>();
  const zones = new Map<string, Verdict>();
  const secrets = new Map<string, boolean>();
  const digests = new Map<string, string>();
  const once = <T>(known: Map<string, T>, key: string, make: () => T): T => {
    let value = known.get(key);
    if (value === undefined) known.set(key, (value = make()));
    return value;
  };
  const probe = (text: string): Verdict => {
    const findings: string[] = [];
    let quarantined = false;
    let securityEvent = false;
    const view = inspectionView(text);
    for (const candidate of view === text ? [text] : [text, view]) {
      for (const body of zoneChunks(candidate)) {
        const zone = ingestRadarItem({ kind: document.kind, source_url: document.sourceUrl, source_name: document.sourceName, title: "-", body, fetched_at: document.fetchedAt });
        quarantined ||= zone.quarantined;
        securityEvent ||= zone.security_event;
        findings.push(...zone.findings);
      }
    }
    return { findings, quarantined, securityEvent };
  };
  return {
    sanitized: (raw: string): string => once(sanitized, raw, () => sanitizeUntrustedText(raw, Number.MAX_SAFE_INTEGER)),
    zone: (text: string): Verdict => once(zones, text, () => probe(text)),
    hasSecret: (text: string): boolean => once(secrets, text, () => scanStructuredForSecrets(text).findings.length > 0),
    digest: (text: string): string => once(digests, text, () => sha256(text))
  };
}

function examineEntry(document: RadarDocument, entry: RadarAdapterEntry, inspect: ReturnType<typeof createInspector>): ExaminedElement {
  const fullTitle = inspect.sanitized(entry.title);
  const fullSummary = inspect.sanitized(entry.summary);
  // NØYAKTIG det som lagres hvis elementet ikke holdes tilbake.
  const title = cutAtWord(fullTitle, RADAR_TITLE_MAX_CHARS) || cutAtWord(inspect.sanitized(document.sourceName), RADAR_TITLE_MAX_CHARS) || "radar";
  const summary = cutAtWord(fullSummary, RADAR_SUMMARY_MAX_CHARS) || null;
  const factValues = Object.values(entry.facts) as string[];
  // Det rå uttrekket (også det som aldri lagres), hver del for seg (mønstrene krysser aldri linjeskift), og deretter det som skal lagres.
  const parts = [entry.title.trim() === "" ? document.sourceName : entry.title, entry.summary, ...entry.scan, title, summary ?? "", ...factValues];
  const verdicts = parts.filter((part) => part !== "").map((part) => inspect.zone(part));
  const quarantined = verdicts.some((v) => v.quarantined);
  const hit = (text: string): boolean => text !== "" && inspect.hasSecret(text);
  const secret = !quarantined && [fullTitle, summary ?? "", ...factValues].some(hit);
  const secretTail = !quarantined && !secret && hit(fullSummary);
  const uncut = [...entry.uncut, ...(document.uncut === undefined ? [] : [document.uncut])];
  return {
    digest: sha256(JSON.stringify([document.format, entry.title, entry.summary, entry.scan, entry.facts, uncut.map(inspect.digest)])),
    subjectKey: sha256(JSON.stringify([document.sourceName, entry.key])),
    quarantined,
    securityEvent: verdicts.some((v) => v.securityEvent),
    findings: [...new Set(verdicts.flatMap((v) => v.findings))].slice(0, RADAR_MAX_FINDINGS),
    secret,
    secretTail,
    title: quarantined ? null : title,
    // Treff i den ulagrede halen: INGENTING av fritekstsammendraget lagres.
    summary: quarantined || secretTail ? null : summary,
    facts: quarantined ? {} : entry.facts,
    withheld: quarantined ? entry.facts : null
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
  const inspect = createInspector(document);
  const elements: ExaminedElement[] = [];
  const seen: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const entry of parsed.entries) {
    const element = examineEntry(document, entry, inspect);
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
    truncated: parsed.truncated || document.precut === true,
    unread: parsed.unread,
    unreadOverflow: parsed.unreadOverflow,
    dropped: parsed.dropped,
    withdrawn: parsed.withdrawn
  };
}
