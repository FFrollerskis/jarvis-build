// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { RADAR_ECOSYSTEM_PATTERN, RADAR_FORMATS, type RadarCounts, type RadarFormat } from "@jarvis/contracts";
import { RADAR_TEXT_MAX_CHARS, cutAtWord, examineRadarDocument, htmlToText, type ExaminedDocument, type RadarSweepStorage } from "@jarvis/evolution-radar";
import { RADAR_KINDS, ingestRadarItem, type RadarKind } from "@jarvis/self-modification";
import { assertSafeVendorUrl, guardedFetch } from "@jarvis/tool-gateway";
import { RadarHostBlockedError, assertPublicHost, radarHostRejection, systemLookup, type LookupImpl } from "./radar-url-guard.ts";

/**
 * EV-3 (D-452, WP-B): selve INNHENTINGEN for Continuous Improvement Radar - nettverksdelen som `evolution/radar.ts` bevisst lot stå DEFERRED. Sikkerhetssonen (`ingestRadarItem`: alt tagges UNTRUSTED_RESEARCH,
 * instruksjoner i kilden er data, mistenkelig innhold i karantene, sikkerhetshendelse) er uendret; her hentes bare tekst fra KILDER EIEREN SELV HAR VALGT (`JARVIS_RADAR_SOURCES`) og sendes gjennom sonen.
 *
 * Inert som standard: uten kilder gjøres ingen nettverkskall. Observasjon: rapporten får kun antall og statuskategorier per kilde (aldri innholdet) og ingenting utføres. Innholdet kan ikke bli evidens eller instruks - uten
 * `JARVIS_EV_RADAR_PERSIST=on` forlater det aldri denne funksjonen; med flagget PÅ (WP-EV3) går det kontrollerte elementene til radarlageret (`@jarvis/evolution-radar`: sonen først, hemmelighetsskann, karantene uten innhold), aldri
 * til en modell, et forslag eller et verktøy. Forsvar mot en feilkonfigurert eller ondsinnet kilde: kun https (port 443) mot et vanlig, OFFENTLIG vertsnavn uten brukerinfo - vertsreglene og adresseklassifiseringen står i
 * `radar-url-guard.ts`: reserverte/interne suffikser, jokertegn-DNS med innebygd IP og IP-litteraler avvises syntaktisk (etter normalisering), og vertsnavnet LØSES FØR HVER HENTING slik at en privat/loopback/link-local/CGNAT/
 * metadata/unik-lokal adresse i svaret avviser kilden. Videre: ingen redirect (en 3xx er en feil, så en kilde kan ikke sende oss videre til en intern adresse), tekst-innholdstype, størrelsestak (strøm avbrytes), tidsavbrudd og
 * høyst 20 kilder. KJENT RESTRISIKO: DNS-rebinding mellom kontrollen og tilkoblingen er ikke lukket (global `fetch` kan ikke festes til den kontrollerte IP-en) - se `radar-url-guard.ts` for hva som begrenser skaden.
 */
export const MAX_RADAR_SOURCES = 20;
export const RADAR_MAX_BYTES = 200_000;
export const RADAR_TIMEOUT_MS = 15_000;

export interface RadarSourceConfig {
  kind: RadarKind;
  name: string;
  url: string;
  /** Formatet (standard `text` = sideinnhold, som før). Leses kun med lagring PÅ. */
  format?: RadarFormat;
  /** Økosystemet (f.eks. `npm`) kilden er primærkilde for i verifikasjonen. Leses kun med lagring PÅ og krever et strukturert format. */
  primaryFor?: string;
}

/** Godtatte medietyper per format: `text` er dagens liste; de strukturerte godtar KUN sine egne. */
const TEXT_CONTENT_TYPE = /^(?:text\/|application\/(?:json|xml|atom\+xml|rss\+xml|xhtml\+xml))/i;
const STRUCTURED_MEDIA_TYPES: Readonly<Record<Exclude<RadarFormat, "text">, readonly string[]>> = Object.freeze({
  atom: ["application/atom+xml", "application/rss+xml", "application/xml", "text/xml"],
  osv_json: ["application/json"],
  registry_json: ["application/json"]
});
const ACCEPT: Readonly<Record<RadarFormat, string>> = Object.freeze({
  text: "text/html, text/plain, application/json, application/xml, application/atom+xml, text/xml;q=0.9",
  atom: "application/atom+xml, application/rss+xml;q=0.9, application/xml;q=0.8, text/xml;q=0.8",
  osv_json: "application/json",
  registry_json: "application/json"
});

/** Medietypen uten parametre, i små bokstaver. */
const mediaType = (header: string): string => header.split(";")[0]!.trim().toLowerCase();
const acceptsContentType = (format: RadarFormat, header: string): boolean => (format === "text" ? TEXT_CONTENT_TYPE.test(header) : STRUCTURED_MEDIA_TYPES[format].includes(mediaType(header)));

export interface RadarSourcesParse {
  sources: RadarSourceConfig[];
  /** Antall oppføringer som ble forkastet (ugyldig form/URL, for mange). Aldri innholdet. */
  rejected: number;
}

/**
 * Én kilde er gyldig bare hvis den er `https` mot et vanlig, offentlig vertsnavn uten brukerinfo og port. SYNTAKTISK sjekk (ingen DNS): den rå strengen må bestå samme regler som `guardedFetch` (ren ASCII-vert, ingen kontrolltegn/backslash/
 * punktum-segmenter/stille normalisering), og verten vurderes ETTER normalisering (`radarHostRejection`). Den oppløste adressen kontrolleres separat rett før hver henting (`assertPublicHost`).
 */
export function isAcceptableRadarUrl(raw: string): boolean {
  if (typeof raw !== "string" || raw.length > 500) return false;
  try {
    assertSafeVendorUrl(raw);
  } catch {
    return false;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  return radarHostRejection(url.hostname) === null;
}

/** `structured` = `format` og `primary_for` leses (kun med lagring PÅ; ellers ignoreres nøklene, som før). En ukjent verdi forkaster HELE kilden. */
function sourceExtras(entry: { format?: unknown; primary_for?: unknown }): { ok: boolean; format?: RadarFormat; primaryFor?: string } {
  const format = entry.format === undefined ? "text" : entry.format;
  if (typeof format !== "string" || !(RADAR_FORMATS as readonly string[]).includes(format)) return { ok: false };
  const primaryFor = entry.primary_for;
  // `primary_for` uten strukturert format gir ingen fakta å bekrefte med, og ville gitt en falsk følelse av verifikasjon.
  if (primaryFor !== undefined && (typeof primaryFor !== "string" || !RADAR_ECOSYSTEM_PATTERN.test(primaryFor) || format === "text")) return { ok: false };
  return { ok: true, ...(format === "text" ? {} : { format: format as RadarFormat }), ...(primaryFor === undefined ? {} : { primaryFor }) };
}

/** Navnet slik det sammenlignes: navn som bare skiller seg i bokstavstørrelse, blanktegn, usynlige tegn eller kompatibilitetsformer er det samme. */
const comparableName = (name: string): string => name.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim().toLowerCase();

export function parseRadarSources(raw: string | undefined, options: { structured?: boolean } = {}): RadarSourcesParse {
  if (raw === undefined || raw.trim() === "") return { sources: [], rejected: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { sources: [], rejected: 1 };
  }
  if (!Array.isArray(parsed)) return { sources: [], rejected: 1 };
  const valid: RadarSourceConfig[] = [];
  let rejected = 0;
  for (const entry of parsed) {
    const e = entry as { kind?: unknown; name?: unknown; url?: unknown; format?: unknown; primary_for?: unknown } | null;
    const ok =
      e !== null && typeof e === "object" && typeof e.kind === "string" && (RADAR_KINDS as readonly string[]).includes(e.kind) &&
      typeof e.name === "string" && e.name.trim().length > 0 && e.name.length <= 100 && typeof e.url === "string" && isAcceptableRadarUrl(e.url);
    const extras = ok && options.structured === true ? sourceExtras(e) : { ok: true };
    if (!ok || !extras.ok) {
      rejected += 1;
      continue;
    }
    valid.push({ kind: e.kind as RadarKind, name: (e.name as string).trim(), url: e.url as string, ...("format" in extras ? { format: extras.format } : {}), ...("primaryFor" in extras ? { primaryFor: extras.primaryFor } : {}) });
  }
  // Med lagring er kildenavnet identiteten (lagerets unike nøkkel og emnene): deles et navn, forkastes ALLE kildene som bruker det (lukket feil, aldri «den første vinner»).
  const uses = new Map<string, number>();
  if (options.structured === true) for (const s of valid) uses.set(comparableName(s.name), (uses.get(comparableName(s.name)) ?? 0) + 1);
  const unique = valid.filter((s) => (uses.get(comparableName(s.name)) ?? 0) <= 1);
  return { sources: unique.slice(0, MAX_RADAR_SOURCES), rejected: rejected + valid.length - Math.min(unique.length, MAX_RADAR_SOURCES) };
}

export type RadarSourceStatus = "ok" | "quarantined" | "fetch_failed";

export interface RadarSourceResult {
  name: string;
  kind: RadarKind;
  status: RadarSourceStatus;
  /** Funn-kategorier fra sikkerhetssonen (f.eks. `injection:role_override`) eller feilklasse (`http_503`, `too_large`, `not_text`, `timeout`, `url_rejected`, `blocked_address`, `dns_failure`). Aldri innhold. */
  findings: string[];
  bytes: number;
}

export interface RadarSweepResult {
  at: string;
  configured: number;
  ok: number;
  quarantined: number;
  failed: number;
  security_events: number;
  per_source: RadarSourceResult[];
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Leser høyst `maxBytes` fra strømmen og avbryter den ved overskridelse. */
async function readCapped(response: Response, maxBytes: number): Promise<{ text: string; bytes: number } | "too_large"> {
  if (response.body === null) return { text: "", bytes: 0 };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return "too_large";
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), bytes };
}

// WP-EV3: HTML→tekst-skanneren (lineær, se modulfilen) og taket for sonen ligger i radarmodulen (Atom-adapteren bruker den samme) og re-eksporteres her.
export { RADAR_TEXT_MAX_CHARS, htmlToText };

export interface RadarSweepDeps {
  sources: ReadonlyArray<RadarSourceConfig>;
  fetchImpl?: FetchLike;
  /** DNS-oppløsning FØR hver henting (L1). Standard: `dns.promises.lookup(host, { all: true })`. Tester injiserer en falsk - ingen test kaller nettet. Kan ikke hoppes over ved å injisere `fetchImpl`. */
  lookupImpl?: LookupImpl;
  now?: () => Date;
  maxBytes?: number;
  timeoutMs?: number;
  /** Får det vurderte dokumentet for hver kilde som faktisk ble hentet (lagringen bruker det). Uten den gjøres ingen ekstra vurdering for tekstkilder. */
  onDocument?: (document: ExaminedDocument) => void;
}

export async function runRadarSweep(deps: RadarSweepDeps): Promise<RadarSweepResult> {
  const now = deps.now ?? (() => new Date());
  const doFetch: FetchLike = deps.fetchImpl ?? ((url, init) => guardedFetch(url, init));
  const lookup: LookupImpl = deps.lookupImpl ?? systemLookup;
  const maxBytes = deps.maxBytes ?? RADAR_MAX_BYTES;
  const timeoutMs = deps.timeoutMs ?? RADAR_TIMEOUT_MS;
  const per_source: RadarSourceResult[] = [];
  let securityEvents = 0;
  for (const source of deps.sources) {
    const result: RadarSourceResult = { name: source.name, kind: source.kind, status: "fetch_failed", findings: [], bytes: 0 };
    try {
      // L1: kilden vurderes på nytt her (ikke bare ved parsing av konfigurasjonen), og vertsnavnet løses FØR hver henting. Ingenting hentes hvis noen av delene avviser kilden.
      if (!isAcceptableRadarUrl(source.url)) {
        result.findings = ["url_rejected"];
        per_source.push(result);
        continue;
      }
      await assertPublicHost(new URL(source.url).hostname, lookup, timeoutMs);
      const format = source.format ?? "text";
      // Kun `accept`: aldri autorisasjonshoder eller informasjonskapsler (L2).
      const response = await doFetch(source.url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { accept: ACCEPT[format] } });
      const contentType = response.headers.get("content-type") ?? "";
      if (response.status >= 300) {
        result.findings = [response.status >= 300 && response.status < 400 ? "redirect_refused" : `http_${response.status}`];
      } else if (!acceptsContentType(format, contentType)) {
        result.findings = [format === "text" ? "not_text" : "wrong_content_type"];
      } else {
        const body = await readCapped(response, maxBytes);
        if (body === "too_large") {
          result.findings = ["too_large"];
        } else {
          result.bytes = body.bytes;
          const fetchedAt = now().toISOString();
          const examine = (text: string, whole: { readonly precut: boolean; readonly uncut?: string } = { precut: false }): ExaminedDocument =>
            examineRadarDocument({ sourceName: source.name, sourceUrl: source.url, kind: source.kind, format, primaryFor: source.primaryFor ?? null, body: text, bytes: body.bytes, fetchedAt, ...whole });
          if (format === "text") {
            // M1: kuttet gjøres på RÅ tekst, FØR enhver stripping/regex (en kropp på opptil 200 kB skal aldri nå skanneren i full lengde).
            const raw = body.text.slice(0, RADAR_TEXT_MAX_CHARS);
            const text = (/html/i.test(contentType) ? htmlToText(raw) : raw).slice(0, RADAR_TEXT_MAX_CHARS);
            const ingested = ingestRadarItem({ kind: source.kind, source_url: source.url, source_name: source.name, title: source.name, body: text, fetched_at: fetchedAt });
            if (ingested.security_event) securityEvents += 1;
            result.status = ingested.quarantined ? "quarantined" : "ok";
            result.findings = ingested.findings;
            if (deps.onDocument !== undefined) {
              // Lagring PÅ: det som lagres kuttes aldri midt i et ord (et halvt token kjennes ikke igjen som hemmelighet), og den strengere sjekken av det lagrede vises i statusen.
              const html = /html/i.test(contentType);
              const safe = cutAtWord(body.text, RADAR_TEXT_MAX_CHARS);
              // Digesten bygges av HELE teksten (skanneren er lineær), så en endring forbi taket oppdages.
              const examined = examine(html ? htmlToText(safe) : safe, { precut: body.text.length > RADAR_TEXT_MAX_CHARS, uncut: html ? htmlToText(body.text, body.text.length) : body.text });
              deps.onDocument(examined);
              if (examined.elements.some((element) => element.quarantined)) {
                result.status = "quarantined";
                result.findings = [...new Set([...result.findings, ...examined.elements.flatMap((element) => element.findings)])];
              }
              if (!ingested.security_event && examined.elements.some((element) => element.securityEvent)) securityEvents += 1;
            }
          } else {
            // Strukturerte formater leses i sin helhet (byte-taket gjelder) og hvert uttrekk går gjennom sonen i `examineRadarDocument`; et dokument som ikke kan tolkes forkastes i sin helhet.
            const examined = examine(body.text);
            deps.onDocument?.(examined);
            if (examined.parseError !== null) {
              result.findings = [`parse_error_${examined.parseError}`];
            } else {
              if (examined.elements.some((element) => element.securityEvent)) securityEvents += 1;
              result.status = examined.elements.some((element) => element.quarantined) ? "quarantined" : "ok";
              result.findings = [...new Set(examined.elements.flatMap((element) => element.findings))];
            }
          }
        }
      }
    } catch (err) {
      result.findings = [err instanceof RadarHostBlockedError ? err.reason : (err as Error).name === "TimeoutError" || (err as Error).name === "AbortError" ? "timeout" : "network_error"];
    }
    per_source.push(result);
  }
  return {
    at: now().toISOString(),
    configured: deps.sources.length,
    ok: per_source.filter((s) => s.status === "ok").length,
    quarantined: per_source.filter((s) => s.status === "quarantined").length,
    failed: per_source.filter((s) => s.status === "fetch_failed").length,
    security_events: securityEvents,
    per_source
  };
}

/** Prosess-lokal holder for siste sveip (rapporten leser den; sveipet kjører planlagt, aldri fra rapporten). */
/**
 * Hva en planlagt kjøring skal feile høyt på (D-442, L6): KUN når ALLE kilder feilet - da er nett/DNS eller konfigurasjonen nede, og scheduleren kan prøve igjen med backoff og til slutt gi opp synlig. En
 * delvis svikt (noen kilder hentet) er et funn i EV-3-seksjonen, ikke en feilet kjøring. Feilen bærer kun kildenavn (eierens eget) og feilkoder - aldri innhold, URL eller meldingstekst.
 */
export function radarSweepFailures(result: RadarSweepResult, tenantId: string): Array<{ tenant_id: string; scope: string; error: string }> {
  if (result.configured === 0 || result.failed === 0 || result.ok + result.quarantined > 0) return [];
  return result.per_source.filter((s) => s.status === "fetch_failed").map((s) => ({ tenant_id: tenantId, scope: s.name, error: s.findings.join(",") || "fetch_failed" }));
}

/** Lagringen av sveipet (kun med `JARVIS_EV_RADAR_PERSIST=on`; bygges i `evolution-radar-wiring.ts`). */
export interface RadarPersistence {
  /** Installasjonens eier-tenant (`JARVIS_TENANT_ID`): her skriver sveipet, og kun for den kan tallene leses. */
  readonly tenantId: string;
  store(documents: readonly ExaminedDocument[], now: () => Date): Promise<RadarSweepStorage>;
  counts(): Promise<RadarCounts>;
}

/** Det rapporten får se av lageret: tall og koder, aldri innhold. */
export interface RadarStoredState {
  readonly tenantId: string;
  counts(): Promise<RadarCounts>;
  /** Siste lagringsresultat; null før første lagring eller hvis siste lagring feilet helt. */
  lastStorage(): RadarSweepStorage | null;
  /** Sant når den siste lagringen feilet (helt eller for enkelte elementer). */
  storageFailed(): boolean;
}

export interface RadarState {
  configured: number;
  rejected: number;
  last(): RadarSweepResult | null;
  run(): Promise<RadarSweepResult>;
  /** Finnes kun med lagring PÅ. */
  readonly persisted?: RadarStoredState;
}

export function createRadarState(
  env: Readonly<Record<string, string | undefined>>,
  overrides: Partial<Pick<RadarSweepDeps, "fetchImpl" | "lookupImpl" | "now" | "maxBytes" | "timeoutMs">> = {},
  persistence: RadarPersistence | null = null
): RadarState {
  const { sources, rejected } = parseRadarSources(env["JARVIS_RADAR_SOURCES"], { structured: persistence !== null });
  let last: RadarSweepResult | null = null;
  let lastStorage: RadarSweepStorage | null = null;
  let storageFailed = false;
  return {
    configured: sources.length,
    rejected,
    last: () => last,
    run: async () => {
      const documents: ExaminedDocument[] = [];
      last = await runRadarSweep({ sources, ...overrides, ...(persistence === null ? {} : { onDocument: (document) => void documents.push(document) }) });
      if (persistence !== null) {
        let result: RadarSweepStorage;
        try {
          result = await persistence.store(documents, overrides.now ?? (() => new Date()));
        } catch (err) {
          lastStorage = null;
          storageFailed = true;
          throw err;
        }
        lastStorage = result;
        storageFailed = result.store_errors > 0;
        // En lagringsfeil skal synes: scheduleren prøver igjen med backoff (uendrede elementer dedupliseres, så et nytt forsøk er trygt).
        if (storageFailed) throw new Error(`radar_store_failed:${result.store_errors}`);
      }
      return last;
    },
    ...(persistence === null ? {} : { persisted: { tenantId: persistence.tenantId, counts: () => persistence.counts(), lastStorage: () => lastStorage, storageFailed: () => storageFailed } })
  };
}
