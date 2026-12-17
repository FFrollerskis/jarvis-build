import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { withMemoryTransaction, type EmbeddingProvider } from "@jarvis/memory";
import { isFingerprintErased, scanForSecrets } from "@jarvis/core";
import {
  KnowledgeSourceError,
  isRetryableSourceClass,
  type KnowledgeIncrementalResult,
  type KnowledgeListResult,
  type KnowledgeRecord,
  type KnowledgeSource,
  type KnowledgeUnchangedRecord,
  type SourceErrorClass
} from "./source.ts";
import { classifyKnowledgeSensitivity, type KnowledgeSensitivity, type KnowledgeTrustLevel } from "./sensitivity.ts";
import { exceedsCeiling, resolveSourcePolicy, type KnowledgeSourcePolicy } from "./source-policy.ts";
import {
  DEFAULT_FULL_RESYNC_HOURS,
  SyncStateConflictError,
  findState,
  generationOf,
  isFullResyncDueFor,
  isStorableCursor,
  type KnowledgeSyncStateOptions,
  type SyncStateScope
} from "./sync-state.ts";

/** UA-2 P0 §9: idempotent sync-rapport - en ny kjøring uten kildeendringer skal være nær no-op. */
export interface SyncReport {
  scanned: number;
  created: number;
  updated: number;
  unchanged: number;
  tombstoned: number;
  reactivated: number;
  failed: number;
  /** Q-20 §5: dokumenter som IKKE ble opprettet fordi de matcher en erasure-fingerprint (resurrection protection). */
  suppressed: number;
  /** UA-2 P1A §16: elementer kilden selv bevisst hoppet over (f.eks. ustøttet binærfil) - IKKE en feil. */
  skipped: number;
  /** UA-2 P1A §16: satt KUN når `source.list()` kastet et klassifisert `KnowledgeSourceError` - observability, endrer ALDRI tombstone-oppførsel. */
  error_class?: SourceErrorClass;
  /** D-396 (JARVIS-032): `partial` når kilden meldte en delvis/vindu-listing - da ble ingenting tombstonet. */
  listing?: "complete" | "partial";
  /** WP-D1: dokumenter som IKKE ble indeksert fordi de er strengere enn kildens `max_sensitivity` (et allerede indeksert slikt dokument tombstones). Utelatt når 0. */
  excluded?: number;
  /** WP-D1: dokumenter der entitetsindekseringen feilet (selve dokumentet er lagret; indekseringen prøves igjen neste synk). Utelatt når 0. */
  entity_index_failed?: number;
  /** WP-D1: dokumenter eldre enn kildens oppbevaringsfrist (`retention_days`) - ikke indeksert (et allerede indeksert slikt dokument tombstones). Utelatt når 0. */
  expired?: number;
  /** WP-UA2a (pkt 4): poster kilden besvarte «uendret» uten å lese innholdet, og som tjenesten godtok (også talt i `unchanged`). Satt kun når synk-tilstanden er på og tallet er over 0. */
  unchanged_by_version?: number;
  /** WP-UA2a (pkt 4): «uendret»-svar tjenesten AVVISTE (dokumentet mangler, er tombstonet eller har en annen lagret versjon). Telt i `skipped`, beskyttet mot tombstone, aldri «til stede». Utelatt når 0. */
  version_mismatch?: number;
  /** WP-UA2a (pkt 4): poster der kilden ga en versjonsmarkør som IKKE ble lagret (for lang eller hemmelighetslignende, se `storableVersion`): de leses i sin helhet neste gang. Satt kun når synk-tilstanden er på og tallet er over 0. */
  version_rejected?: number;
  /** WP-UA2a: satt (`true`) når kjøringen leste ALT innhold uten versjonsgenvei (full lesing forfalt, tilstand ugyldig eller ingen kjente versjoner). Satt kun når synk-tilstanden er på. */
  full_read?: boolean;
  /** WP-UA2a: synk-tilstanden stoppet kjøringen FØR noe ble skrevet: `busy` = en annen synk av samme kilde pågår, `conflict` = tilstanden ble flyttet/ugyldiggjort av en annen, `unavailable` = tilstanden kunne ikke leses. Ingenting ble skrevet eller tombstonet. */
  sync_state?: "busy" | "conflict" | "unavailable";
  /** WP-UA2a (pkt 5): satt kun når kilden ble listet inkrementelt (`listIncremental`, synk-tilstand på): `delta` = kun endringer siden lagret markør (alltid `listing: "partial"`), `full` = hele kildens tilstand. */
  listing_mode?: "delta" | "full";
  /** WP-UA2a (pkt 5): kilden stoppet på sidetaket sitt (`more: true`): markøren står etter siste side som ble lagret, og neste runde fortsetter derfra (løperen prøver igjen innen 30 minutter). */
  delta_more?: true;
  /** WP-UA2a (pkt 5): kilden ga en markør som IKKE kan lagres (for lang eller hemmelighetslignende): dokumentene er lagret, men ingen markør, så neste runde er en full listing. */
  cursor_rejected?: true;
}

/**
 * WP-D1: port mot den DETERMINISTISKE entitetsindekseringen (`KnowledgeEntityIndexer`). Kjøres inline i synk-transaksjonen (rask, ingen modellkall) i en egen delsavepoint: en feil her mister aldri
 * selve dokumentet. Modellassistert uttrekk hører IKKE hjemme her (et modellkall skal aldri holde en databasetransaksjon åpen) - det er et eget pass.
 */
export interface KnowledgeEntityIndexPort {
  /** Versjon av den deterministiske uttrekkeren. Endres den, bygges lenkene på nytt for alle dokumenter ved neste synk (nøkkelen er `<content_hash>:<version>`). */
  readonly version: string;
  index(
    client: pg.PoolClient,
    input: {
      tenant_id: string;
      memory_space_id: MemorySpace;
      knowledge_document_id: string;
      /** Kildetypen (`google_drive`, `meeting_transcript` ...): bestemmer hvilke metadata-felt uttrekkeren kan stole på (f.eks. deltakerlisten i et møtereferat). */
      source_type: string;
      title: string;
      content: string;
      /** Kildens egne (betrodde) proveniens-felt, f.eks. deltakerlisten i et møtereferat. Aldri modellgenerert. */
      metadata: Record<string, JsonValue>;
      sensitivity: KnowledgeSensitivity;
    }
  ): Promise<void>;
}

export interface KnowledgeSyncOptions {
  /** Kildens egne valg (sensitivitetsgulv/-tak, tillit). Utelatt = standardene i `resolveSourcePolicy` (privat, ubetrodd, ingen tak). */
  policy?: KnowledgeSourcePolicy;
  /**
   * Kildens oppbevaringsfrist i dager: et dokument hvis `modified_at` er eldre enn fristen indekseres ikke (og et allerede indeksert tombstones av den vanlige mekanismen). Selve fjerningen av innholdet
   * (hard sletting) gjør `KnowledgeRetentionService.purgeExpired`. Utelatt = ingen frist. Et levende dokument uten `modified_at` regnes aldri som utløpt (alderen er ikke kjent); det fjernes først når det er tombstonet og tombstonen er eldre enn fristen.
   */
  retention_days?: number;
  /** Tidspunkt «nå» for fristberegningen (kun for tester). */
  now?: Date;
  /** Valgfri deterministisk entitetsindeksering (av som standard). */
  entity_indexer?: KnowledgeEntityIndexPort;
  /**
   * WP-UA2a: synk-tilstand (`JARVIS_KNOWLEDGE_SYNC_STATE`). Utelatt = AV: hverken tabellen `knowledge_sync_state` eller kolonnen `knowledge_documents.source_version` leses eller skrives, og kjøringen er byte-lik før pakken.
   * På: kjøringen leser tilstanden, gir kilden `known` (ekstern id -> lagret versjon) så den kan svare «uendret» uten å lese innholdet, tar en transaksjonslås per kildeinstans, og committer tilstanden i SAMME transaksjon som dokumentene.
   */
  sync_state?: KnowledgeSyncStateOptions;
}

/**
 * UA-2 P1A §27 (chunking-safeguard): Drive/Obsidian-dokumenter kan bli langt
 * større enn P0 sine korte GitHub-issues/notater. Ekte embedding-leverandører
 * har et input-tak (OpenAI text-embedding-3-small: 8191 tokens) - uten en
 * grense her ville en stor kilde-fil kastet en API-feil inne i
 * `embedAndStore()`, fanget av `upsertOne()` sin try/catch og telt som
 * `failed` (dokumentet lagres, men uten embedding - kun FTS-søkbart).
 *
 * Bevisst MINIMAL løsning (§18/§27 i byggeordren advarer mot avansert
 * semantisk chunking): trunkerer KUN teksten som sendes til `embed()`.
 * `content`-kolonnen (og dermed FTS-indeksen, generert fra `content`) lagrer
 * ALLTID hele, utrunkerte teksten - ingen informasjon går tapt for
 * fulltekstsøk, kun vektorsøket ser en avkortet representasjon av svært
 * lange dokumenter. Dette er IKKE ekte multi-chunk-retrieval (ingen ny
 * chunk-tabell/rader) - en bevisst, dokumentert grense, ikke en forglemmelse.
 */
const MAX_EMBEDDING_INPUT_CHARS = 24_000;

function truncateForEmbedding(content: string): string {
  return content.length > MAX_EMBEDDING_INPUT_CHARS ? content.slice(0, MAX_EMBEDDING_INPUT_CHARS) : content;
}

/** Korte, ikke-reverserbare referanser i logger: en ekstern id kan være et filnavn (møtereferat, personnavn) og skal ikke stå i klartekst i driftsloggen. */
function logRef(externalId: string): string {
  return createHash("sha256").update(externalId).digest("hex").slice(0, 12);
}

/** Frist -> avskjæringstidspunkt (ms siden epoch); ugyldig/utelatt frist = ingen frist. */
function retentionCutoffOf(days: number | undefined, now: Date): number | undefined {
  if (days === undefined || !Number.isFinite(days) || days <= 0) return undefined;
  return now.getTime() - days * 86_400_000;
}

function isOlderThan(modifiedAt: string | null, cutoffMs: number): boolean {
  if (modifiedAt === null) return false;
  const t = Date.parse(modifiedAt);
  return Number.isFinite(t) && t < cutoffMs;
}

/** Øvre grense for `protected_prefixes` fra en kilde (en feilaktig kilde kan ikke gjøre tombstone-spørringen vilkårlig dyr). */
const MAX_PROTECTED_PREFIXES = 1000;

/** WP-UA2a: høyst så mange (ekstern id -> versjon)-par gis til kilden. Et større bibliotek får resten lest i sin helhet (trygt, bare dyrere). */
const MAX_KNOWN_VERSIONS = 200_000;
/** WP-UA2a (pkt 5): høyst så mange eksplisitte slettinger i ÉN delta-respons. Flere = deltaet kan ikke brukes: markøren ugyldiggjøres og neste runde er en full listing som tombstoner det som mangler. */
const MAX_DELTA_DELETIONS = 10_000;
/** WP-UA2a: samme grense som CHECK-regelen på `knowledge_documents.source_version` (migrasjon 310). */
const MAX_SOURCE_VERSION_CHARS = 256;
/** WP-UA2a: samme grenser som CHECK-regelen `knowledge_sync_state_source_ck` (migrasjon 310) på kildetype og kildeinstans. `String.length` teller UTF-16-enheter og er aldri mindre enn SQL `length()` (tegn): det som består her, består også CHECK-regelen. */
const MAX_STATE_SOURCE_TYPE_CHARS = 128;
const MAX_STATE_SOURCE_INSTANCE_CHARS = 1024;
/** Instans-id-en inngår i den unike indeksen, og en indeksrad kan i Postgres ikke være større enn ca. 2,7 kB (prøvd: 900 CJK-tegn à 3 byte feilet, 800 gikk). 2048 byte = 2 byte per tegn ved 1024 tegn, så for europeiske skrifttyper er tegngrensen den som gjelder. */
const MAX_STATE_SOURCE_INSTANCE_BYTES = 2048;

/** WP-UA2a: kan tilstandstabellen bære denne kildeidentiteten? Ikke-tom og innenfor grensene; ellers ville første skriving feilet med en rå databasefeil (etter at hele listingen er gjort). */
function stateIdentityFits(scope: SyncStateScope): boolean {
  const fits = (value: string, max: number): boolean => value.length >= 1 && value.length <= max;
  return fits(scope.source_type, MAX_STATE_SOURCE_TYPE_CHARS)
    && fits(scope.source_instance_id, MAX_STATE_SOURCE_INSTANCE_CHARS)
    && Buffer.byteLength(scope.source_instance_id, "utf8") <= MAX_STATE_SOURCE_INSTANCE_BYTES;
}

/** WP-UA2a: en versjonsmarkør lagres kun når den er en kort, ikke-tom streng uten hemmelighetslignende innhold. Ellers lagres ingen, og posten leses i sin helhet neste gang (trygt). */
function storableVersion(value: string | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SOURCE_VERSION_CHARS) return null;
  return scanForSecrets(value).findings.length > 0 ? null : value;
}

/** WP-UA2a: `, source_version = $n` KUN når tilstanden er på. Med tilstanden av nevnes ikke kolonnen i noen setning (koden virker også før migrasjon 310 er kjørt). */
function versionSet(versioned: boolean, param: number): string {
  return versioned ? `, source_version = $${param}` : "";
}

/** Kastes inne i synk-transaksjonen når en annen synk av samme kildeinstans holder transaksjonslåsen. Transaksjonen rulles tilbake og rapporten blir `sync_state: "busy"`. */
class SyncStateBusyError extends Error {
  constructor() {
    super("sync_state_busy");
    this.name = "SyncStateBusyError";
  }
}

/** Det som leses i en kort lesetransaksjon FØR `source.list()` (som kjøres utenfor skrivetransaksjonen). */
interface PreparedSyncState {
  /** Generasjonen av `listing_watermark`-raden da den ble lest (0 = ingen rad). `commit` forventer nøyaktig denne. */
  generation: number;
  /** Ekstern id -> lagret versjon for levende dokumenter som ikke er rørt av en synk uten tilstand. Tom = ingen versjonsgenvei (full lesing). */
  known: ReadonlyMap<string, string>;
  /** `true` når ingen versjonsgenvei ble gitt: kjøringen leser alt innhold. */
  full_read: boolean;
  previous_full_listing_at: Date | null;
  /** WP-UA2a (pkt 5): markøren en inkrementell kilde får (`null` = be om en full listing). Satt kun for en kilde med `listIncremental`, når ingen full avstemming er forfalt og markøren finnes og er gyldig. */
  delta_cursor: string | null;
  /** Generasjonen av `listing_cursor`-raden da den ble lest (0 = ingen rad). */
  cursor_generation: number;
}

/** Hva `upsertOne` får vite om modusen: `versioned` = tilstanden er på (skriv `source_version`), `existing_only` = et «uendret»-svar (aldri opprett, aldri reaktiver, aldri endre innhold). */
interface UpsertMode {
  versioned: boolean;
  existing_only: boolean;
}

/** Det lagrede dokumentet et «uendret»-svar skal verifiseres mot. */
interface StoredForAnswer {
  content: string;
  content_hash: string;
  deleted: boolean;
  source_version: string | null;
  metadata: Record<string, JsonValue> | null;
}

/**
 * WP-UA2a: metadata for et godtatt «uendret»-svar = lagret metadata med svarets nøkler lagt over (grunn: noen nøkler utledes av innholdet, f.eks. radtall for et regneark, og kilden har ikke lest innholdet). Innholdet er uendret per versjonsmarkøren,
 * så en lagret nøkkel kan ikke være utdatert; en nøkkel kilden alltid gir (tittel-/størrelsesfelt osv.) overstyrer lagret verdi.
 */
function mergeAnswerMetadata(stored: Record<string, JsonValue> | null, answer: Record<string, JsonValue>): Record<string, JsonValue> {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return answer;
  return { ...stored, ...answer };
}

/**
 * WP-UA2a (pkt 5): kontrollerer et `listIncremental`-svar FØR noe av det brukes. Returnerer `true` for et delta. Et ugyldig svar kastes (hele runden feiler uten skriving og uten tombstone):
 *  - ukjent `mode`, eller et delta som svar på en forespørsel UTEN markør (kilden har ingenting å regne et delta fra: å flytte en markør på det ville hoppet over innhold som aldri ble listet);
 *  - for mange eksplisitte slettinger i ett delta: `CURSOR_INVALID` (markøren ugyldiggjøres, neste runde er en full listing som tombstoner det som faktisk mangler).
 */
function validateIncremental(result: KnowledgeIncrementalResult, requestedCursor: string | null): boolean {
  if (result.mode !== "delta" && result.mode !== "full") throw new Error("incremental_mode_invalid");
  if (result.mode === "full") return false;
  if (requestedCursor === null) throw new Error("incremental_delta_without_cursor");
  if (result.deleted !== undefined && (!Array.isArray(result.deleted) || result.deleted.length > MAX_DELTA_DELETIONS)) throw new KnowledgeSourceError("CURSOR_INVALID", "delta_deletions_unusable");
  return true;
}

const EMPTY_REPORT: SyncReport = {
  scanned: 0, created: 0, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0
};

/** Det som utledes per dokument av kildens policy + teksten (se `source-policy.ts`). */
interface DerivedMarks {
  sensitivity: KnowledgeSensitivity;
  trust_level: KnowledgeTrustLevel;
}

/**
 * UA-2 P0 §4-§6/§9: kilde-uavhengig sync-orkestrering. Kilden vet kun å liste
 * sine records (`KnowledgeSource.list()`); ALL canonical-identity/dedupe/
 * tombstone-logikk bor her, én gang, felles for alle kilder.
 *
 * WP-D1 (JARVIS-032): identiteten er nå SPACE-BEVISST - (tenant, memory space, source_type, source_instance_id, external_id) - så en kildeinstans kan finnes i flere rom i
 * samme tenant (migrasjon 086). Alle oppslag og tombstone-spørringer er eksplisitt skopet til rommet, i tillegg til RLS.
 */
export class KnowledgeSyncService {
  private pgVectorCache: boolean | undefined;

  constructor(
    private readonly pool: pg.Pool,
    private readonly embeddings: EmbeddingProvider
  ) {}

  async sync(identity: IdentityContext, memorySpace: MemorySpace, source: KnowledgeSource, options: KnowledgeSyncOptions = {}): Promise<SyncReport> {
    const policy = resolveSourcePolicy(options.policy);
    // WP-UA2a: synk-tilstanden er AV med mindre kalleren oppgir `sync_state`. AV = ingen lesing/skriving av tabellen eller kolonnen, `source.list()` kalles uten argumenter, og alt under er som før pakken.
    const stateOptions = options.sync_state;
    const scope: SyncStateScope = { tenant_id: identity.tenant_id, memory_space_id: memorySpace, source_type: source.source_type, source_instance_id: source.source_instance_id };
    // WP-UA2a (pkt 5): en kilde med `listIncremental` listes inkrementelt KUN når tilstanden er på; ellers (og for alle dagens kilder) kalles `list()` som før.
    const incrementalSource = stateOptions !== undefined && source.listIncremental !== undefined;
    let prepared: PreparedSyncState | undefined;
    if (stateOptions !== undefined) {
      try {
        prepared = await this.prepareState(scope, stateOptions, options.now ?? new Date(), incrementalSource);
      } catch {
        // Tilstanden kan ikke leses (eller kilden har en identitet tabellen ikke kan bære): ingenting kjøres (en synk uten tilstand ville brutt «markøren flytter seg hvis og bare hvis postene er lagret»), og ingenting tombstones.
        return { ...EMPTY_REPORT, failed: 1, sync_state: "unavailable" };
      }
    }
    let records: KnowledgeRecord[];
    let unchangedAnswers: KnowledgeUnchangedRecord[] = [];
    let skippedExternalIds: string[] = [];
    let listingPartial = false;
    let tombstoneScope: { metadata_key: string; values: string[] } | undefined;
    let protectedPrefixes: string[] = [];
    let incremental: KnowledgeIncrementalResult | undefined;
    let deltaRound = false;
    let explicitDeletions: string[] = [];
    let retryableSkip = false;
    try {
      let result: KnowledgeListResult;
      if (prepared !== undefined && source.listIncremental !== undefined) {
        incremental = await source.listIncremental({ cursor: prepared.delta_cursor, ...(prepared.known.size > 0 ? { known: prepared.known } : {}) });
        deltaRound = validateIncremental(incremental, prepared.delta_cursor);
        result = incremental;
      } else {
        result = prepared !== undefined && prepared.known.size > 0 ? await source.list({ known: prepared.known }) : await source.list();
      }
      records = result.records;
      unchangedAnswers = result.unchanged ?? [];
      // Et delta er ALLTID partielt og har ingen `tombstone_scope`: fravær i et delta betyr aldri sletting (kun `deleted` og poster tjenesten selv dropper, se under).
      listingPartial = result.listing === "partial" || deltaRound;
      tombstoneScope = deltaRound ? undefined : result.tombstone_scope;
      skippedExternalIds = result.skipped.map((s) => s.external_id);
      retryableSkip = result.skipped.some((s) => isRetryableSourceClass(s.reason));
      protectedPrefixes = (result.protected_prefixes ?? []).filter((p) => typeof p === "string" && p.length > 0).slice(0, MAX_PROTECTED_PREFIXES);
      if (deltaRound) explicitDeletions = (incremental?.deleted ?? []).filter((id) => typeof id === "string" && id.length > 0);
    } catch (err) {
      // Hele kilden feilet (f.eks. nettverk/credential) - ingen dokumenter ble
      // sett, derfor INGEN tombstoning (§5: vi skal aldri tombstone pga. en
      // feilet listing - kun pga. et dokument som faktisk mangler i en VELLYKKET listing).
      // §16: klassifisert kun for observability - påvirker ALDRI dette utfallet.
      const error_class = err instanceof KnowledgeSourceError ? err.errorClass : undefined;
      // WP-UA2a (pkt 5): en utløpt/ugyldig delta-markør ugyldiggjøres, så neste runde er en FULL listing. Ingenting tombstones i denne runden. Lykkes ikke ugyldiggjøringen, prøver neste runde samme markør og får samme svar (aldri en stille delta).
      if (error_class === "CURSOR_INVALID" && stateOptions !== undefined && prepared !== undefined && prepared.delta_cursor !== null) {
        try {
          await stateOptions.store.invalidate(scope, "listing_cursor", "cursor_invalid");
        } catch {
          // Se over.
        }
      }
      return { ...EMPTY_REPORT, failed: 1, ...(error_class ? { error_class } : {}) };
    }

    // «Full lesing» = ingen versjonsgenvei og hele kildens tilstand: for en inkrementell kilde avgjør kildens EGET svar (`mode`), ikke hva tjenesten ba om.
    const fullRead = prepared !== undefined && (incremental !== undefined ? incremental.mode === "full" && prepared.known.size === 0 : prepared.full_read);
    const report: SyncReport = {
      ...EMPTY_REPORT,
      skipped: skippedExternalIds.length,
      ...(listingPartial ? { listing: "partial" as const } : {}),
      ...(fullRead ? { full_read: true } : {}),
      ...(incremental !== undefined ? { listing_mode: incremental.mode } : {}),
      ...(deltaRound && incremental?.more === true ? { delta_more: true as const } : {})
    };
    const seenExternalIds: string[] = [];
    // WP-UA2a (pkt 5): poster tjenesten selv dropper (oppbevaringsfrist, sensitivitetstak). I en full runde tombstones de av fraværet; i et delta finnes ikke den mekanismen, så de fjernes eksplisitt (ellers ville utdatert, nå utilatt innhold bli stående til neste full avstemming).
    const droppedExternalIds: string[] = [];
    const retentionCutoff = retentionCutoffOf(options.retention_days, options.now ?? new Date());

    try {
      await withMemoryTransaction(this.pool, identity.tenant_id, [memorySpace], async (client) => {
        let checkpointGeneration = 0;
        if (stateOptions !== undefined && prepared !== undefined) {
          // WP-UA2a: ÉN synk om gangen per kildeinstans (transaksjonslås, eget 64-bit frø så den aldri kolliderer med domenelåsene eller `situation-tuning`). Opptatt = vent ikke: kjøringen avbrytes uten å skrive noe (neste runde prøver igjen).
          const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 8300310)) AS locked", [
            `knowledge-sync|${identity.tenant_id}|${memorySpace}|${source.source_type}|${source.source_instance_id}`
          ]);
          if ((lock.rows[0] as { locked: boolean } | undefined)?.locked !== true) throw new SyncStateBusyError();
          // Tilstanden leses PÅ NYTT etter låsen: er den flyttet siden listingen ble gjort (en annen synk rakk å committe, eller markøren ble ugyldiggjort), er listingen utdatert - avbryt FØR noen embedding-kall.
          const current = await stateOptions.store.read(scope, client);
          if (generationOf(findState(current, "listing_watermark")) !== prepared.generation) throw new SyncStateConflictError();
          // Markørraden (WP-UA2a pkt 5) har egen generasjon: er den flyttet eller ugyldiggjort siden listingen ble gjort, er deltaet utdatert.
          if (incrementalSource && generationOf(findState(current, "listing_cursor")) !== prepared.cursor_generation) throw new SyncStateConflictError();
          if (stateOptions.checkpoint !== undefined) checkpointGeneration = generationOf(findState(current, "ingest_checkpoint", stateOptions.checkpoint.key));
        }

        /**
         * Én post gjennom hele løypa (oppbevaring, sensitivitet, tak, upsert). `existingOnly` = posten stammer fra et «uendret»-svar: den får aldri opprette, reaktivere eller endre innhold (se `upsertOne`).
         * `rejected` = et «uendret»-svar ble avvist ved selve skrivingen (dokumentet forsvant/ble tombstonet/endret mellom verifiseringen og skrivingen); `dropped` = ikke indeksert (utløpt/over taket); `failed` = feilet (telt).
         */
        const handle = async (record: KnowledgeRecord, existingOnly: boolean): Promise<"applied" | "rejected" | "dropped" | "failed"> => {
          report.scanned += 1;
          // WP-D1: oppbevaringsfrist - for gammelt innhold indekseres ikke (og regnes ikke som «sett», så et indeksert dokument tombstones og senere fjernes av purge).
          if (retentionCutoff !== undefined && isOlderThan(record.modified_at, retentionCutoff)) {
            report.expired = (report.expired ?? 0) + 1;
            droppedExternalIds.push(record.external_id);
            return "dropped";
          }
          // WP-D1: sensitivitet = strengeste av kildens gulv og klassifiseringen av tittel + innhold (rommet teller: helse er alltid special). Et dokument over kildens tak indekseres ikke, og
          // regnes bevisst IKKE som «sett»: et allerede indeksert dokument som nå er over taket tombstones av den vanlige mekanismen under (ikke beskyttet som `skipped`).
          const marks: DerivedMarks = {
            sensitivity: classifyKnowledgeSensitivity({ memory_space: memorySpace, texts: [record.title, record.content], floor: policy.floor }).sensitivity,
            trust_level: policy.trust
          };
          if (exceedsCeiling(marks.sensitivity, policy.ceiling)) {
            report.excluded = (report.excluded ?? 0) + 1;
            droppedExternalIds.push(record.external_id);
            return "dropped";
          }
          if (!existingOnly) seenExternalIds.push(record.external_id);
          // D-396 (JARVIS-032): én mislykket SQL-setning i en Postgres-transaksjon avbryter HELE transaksjonen («current transaction is aborted») -
          // alle påfølgende records og tombstone-spørringen feilet da også. SAVEPOINT per record isolerer feilen til akkurat dette dokumentet.
          await client.query("SAVEPOINT knowledge_record");
          try {
            const outcome = await this.upsertOne(client, identity.tenant_id, memorySpace, record, report, marks, options.entity_indexer, { versioned: stateOptions !== undefined, existing_only: existingOnly });
            await client.query("RELEASE SAVEPOINT knowledge_record");
            if (existingOnly && outcome === "applied") seenExternalIds.push(record.external_id);
            return outcome;
          } catch (err) {
            await client.query("ROLLBACK TO SAVEPOINT knowledge_record");
            await client.query("RELEASE SAVEPOINT knowledge_record");
            report.failed += 1;
            // Et feilet «uendret»-svar er fortsatt ikke bekreftet borte: dokumentet beskyttes mot tombstone akkurat som en vanlig post som feilet.
            if (existingOnly) seenExternalIds.push(record.external_id);
            // Kun feilmelding (aldri innhold) - tidligere ble årsaken svelget helt.
            console.warn(JSON.stringify({
              msg: "knowledge_sync_record_failed", source_type: source.source_type, external_id_ref: logRef(record.external_id),
              error: (err as Error).message.slice(0, 200)
            }));
            return "failed";
          }
        };

        for (const record of records) await handle(record, false);

        // WP-UA2a (pkt 4): kildens «uendret»-svar. Et svar godtas KUN når dokumentet finnes (ikke tombstonet) under kildens EGEN identitet og den lagrede versjonen er byte-lik svarets; ellers er posten `skipped` (beskyttet mot tombstone, aldri «til stede»,
        // aldri opprettet uten innhold). Det lagrede innholdet går deretter gjennom nøyaktig samme løype som en vanlig post, så oppbevaring og sensitivitet vurderes uansett. Tilstanden AV: ingen svar godtas (en kilde skal ikke gi dem uten `known`).
        const rejectAnswer = (externalId: string): void => {
          skippedExternalIds.push(externalId);
          report.skipped += 1;
          report.version_mismatch = (report.version_mismatch ?? 0) + 1;
        };
        for (const answer of unchangedAnswers) {
          const stored = stateOptions === undefined ? undefined : await this.loadStoredForAnswer(client, scope, answer.external_id);
          if (stored === undefined || stored.deleted || stored.source_version === null || stored.source_version !== answer.source_version) {
            report.scanned += 1;
            rejectAnswer(answer.external_id);
            continue;
          }
          const outcome = await handle(
            {
              source_type: source.source_type, source_instance_id: source.source_instance_id, external_id: answer.external_id, canonical_uri: answer.canonical_uri, title: answer.title,
              content: stored.content, content_type: answer.content_type, content_hash: stored.content_hash, modified_at: answer.modified_at, metadata: mergeAnswerMetadata(stored.metadata, answer.metadata), source_version: answer.source_version
            },
            true
          );
          if (outcome === "applied") report.unchanged_by_version = (report.unchanged_by_version ?? 0) + 1;
          else if (outcome === "rejected") rejectAnswer(answer.external_id);
        }

        // §5/§16: tombstone alt som IKKE ble sett OG IKKE ble eksplisitt hoppet
        // over i denne VELLYKKEDE listingen. Et `skipped`-element (f.eks. en
        // enkelt fil kilden midlertidig ikke fikk lest pga. rate-limit/nettverk)
        // er IKKE bekreftet borte - det skal ALDRI tombstones bare fordi ETT
        // element feilet, kun elementer kilden faktisk så mangle. Aldri
        // hard-delete her uansett - historikk/provenance blir stående.
        const protectedExternalIds = [...seenExternalIds, ...skippedExternalIds];
        if (deltaRound) {
          // WP-UA2a (pkt 5): et delta tombstoner ALDRI ved fravær. Kun (a) slettinger kilden eksplisitt rapporterte og (b) poster tjenesten selv droppet (oppbevaring/sensitivitetstak: samme utfall som en full runde ville gitt).
          // Begge skopet til kildens EGEN identitet (tenant, rom, kildetype, kildeinstans; kilden kan ikke peke på noe annet), og en post som er «til stede» i samme svar (sett, uendret eller hoppet over) fjernes aldri.
          const present = new Set(protectedExternalIds);
          const gone = [...new Set([...explicitDeletions, ...droppedExternalIds])].filter((id) => !present.has(id));
          if (gone.length > 0) {
            const removed = await client.query(
              `UPDATE knowledge_documents SET deleted = true, deleted_at = now(), updated_at = now()
               WHERE tenant_id = $1 AND memory_space_id = $5 AND source_type = $2 AND source_instance_id = $3 AND deleted = false
                 AND external_id = ANY($4::text[])`,
              [identity.tenant_id, source.source_type, source.source_instance_id, gone, memorySpace]
            );
            report.tombstoned = removed.rowCount ?? 0;
          }
        } else if (listingPartial) {
          // D-396 (JARVIS-032): partiell listing (vindu/avkortet) - fravær er ikke bevis på sletting. Kilden kan peke ut en trygg delmengde
          // (`tombstone_scope`, f.eks. meldinger som faktisk ble listet); uten scope tombstones ingenting.
          if (!tombstoneScope || tombstoneScope.values.length === 0 || !/^[a-z_][a-z0-9_]*$/.test(tombstoneScope.metadata_key)) {
            report.tombstoned = 0;
          } else {
            const scoped = await client.query(
              `UPDATE knowledge_documents SET deleted = true, deleted_at = now(), updated_at = now()
               WHERE tenant_id = $1 AND memory_space_id = $7 AND source_type = $2 AND source_instance_id = $3 AND deleted = false
                 AND (metadata ->> $5) = ANY($6::text[]) AND NOT (external_id = ANY($4::text[]))
                 AND NOT EXISTS (SELECT 1 FROM unnest($8::text[]) AS p(prefix) WHERE left(external_id, length(p.prefix)) = p.prefix)`,
              [identity.tenant_id, source.source_type, source.source_instance_id, protectedExternalIds, tombstoneScope.metadata_key, tombstoneScope.values, memorySpace, protectedPrefixes]
            );
            report.tombstoned = scoped.rowCount ?? 0;
          }
        } else {
          const tombstoneResult = await client.query(
            `UPDATE knowledge_documents SET deleted = true, deleted_at = now(), updated_at = now()
             WHERE tenant_id = $1 AND memory_space_id = $5 AND source_type = $2 AND source_instance_id = $3 AND deleted = false
               AND NOT (external_id = ANY($4::text[]))
               AND NOT EXISTS (SELECT 1 FROM unnest($6::text[]) AS p(prefix) WHERE left(external_id, length(p.prefix)) = p.prefix)`,
            [identity.tenant_id, source.source_type, source.source_instance_id, protectedExternalIds, memorySpace, protectedPrefixes]
          );
          report.tombstoned = tombstoneResult.rowCount ?? 0;
        }

        if (stateOptions !== undefined && prepared !== undefined) {
          // WP-UA2a: tilstanden committes i SAMME transaksjon som dokumentene: markøren/målepunktet flytter seg hvis og bare hvis postene er lagret. Tidspunktet er databasens (`now()` er lik `last_synced_at` på dokumentene skrevet i denne transaksjonen).
          // Som TEKST med databasens fulle presisjon: en JS-`Date` har kun millisekunder og ville ligget før `last_synced_at` på dokumentene som ble skrevet i denne transaksjonen.
          const clock = await client.query("SELECT now()::text AS at");
          const at = (clock.rows[0] as { at: string }).at;
          // «Siste fulle lesing» flyttes kun av en kjøring som faktisk leste alt innhold: ingen post feilet og ingen post ble forbigående hoppet over (rate-limit, nettverk, kilden utilgjengelig). Ellers beholdes det forrige målepunktet.
          // En feilet post leses igjen neste gang fordi dens lagrede versjon ikke stemmer; en forbigående hoppet-over post er IKKE lest, og dens lagrede innhold kan være utdatert mens leverandørens markør er uendret, så neste runde må fortsatt være en full lesing.
          // En deterministisk hoppet-over post (f.eks. en filtype som ikke kan leses) hindrer ikke flyttingen: den hoppes over ved enhver lesing, så én slik post ville ellers stoppet alle fremtidige fulle lesinger.
          // `advance_full_listing: false` (en løpsdel som ikke er den siste, se `force_full`) flytter aldri målepunktet: det flyttes først når HELE løpet er ferdig.
          // En inkrementell kilde som svarte `full` men `partial` har ikke avstemt noe: da flyttes målepunktet heller ikke.
          const fullDone = fullRead && report.failed === 0 && !retryableSkip && stateOptions.advance_full_listing !== false && !(incrementalSource && listingPartial);
          const committed = await stateOptions.store.commit(
            scope,
            { kind: "listing_watermark", expected_generation: prepared.generation, cursor: null, watermark_at: at, full_listing_at: fullDone ? at : prepared.previous_full_listing_at },
            client
          );
          if (!committed.ok) throw new SyncStateConflictError();
          if (incremental !== undefined) {
            // WP-UA2a (pkt 5): markøren flytter seg hvis og bare hvis ALT i svaret er lagret: ingen post feilet, ingen forbigående hoppet-over post, ingen avvist «uendret»-svar (de trenger en ny lesing). Ellers står markøren (samme delta kommer igjen, null duplikater: identiteten er innholdshashen).
            // En full listing gir kun en startmarkør når den var fullstendig (`partial` = vindu/avkortet: ingenting er avstemt). Markøren committes i SAMME transaksjon som dokumentene og tombstonene, med generasjonen som ble lest, så to synker aldri begge flytter den.
            const cursorMayMove = report.failed === 0 && !retryableSkip && (report.version_mismatch ?? 0) === 0 && (deltaRound || !listingPartial);
            if (cursorMayMove) {
              const proposed = typeof incremental.next_cursor === "string" ? incremental.next_cursor : null;
              const storable = proposed !== null && isStorableCursor(proposed) ? proposed : null;
              if (proposed !== null && storable === null) report.cursor_rejected = true;
              const moved = await stateOptions.store.commit(
                scope,
                { kind: "listing_cursor", expected_generation: prepared.cursor_generation, cursor: storable, watermark_at: at, full_listing_at: null },
                client
              );
              if (!moved.ok) throw new SyncStateConflictError();
            }
          }
          if (stateOptions.checkpoint !== undefined) {
            const checkpoint = await stateOptions.store.commit(
              scope,
              { kind: "ingest_checkpoint", key: stateOptions.checkpoint.key, expected_generation: checkpointGeneration, cursor: stateOptions.checkpoint.cursor, watermark_at: at, full_listing_at: null },
              client
            );
            if (!checkpoint.ok) throw new SyncStateConflictError();
          }
        }
      });
    } catch (err) {
      // Hele transaksjonen er rullet tilbake (ingen dokumenter, ingen tombstones, ingen tilstand): en annen synk var først, eller tilstanden ble flyttet. Alle andre feil kastes som før.
      if (err instanceof SyncStateBusyError) return { ...EMPTY_REPORT, sync_state: "busy" };
      if (err instanceof SyncStateConflictError) return { ...EMPTY_REPORT, sync_state: "conflict" };
      throw err;
    }

    return report;
  }

  /** WP-UA2a: kort lesetransaksjon FØR `source.list()` (kilden kalles utenfor skrivetransaksjonen): tilstandsradene og, når en full lesing ikke er forfalt, kartet over lagrede versjoner. */
  private async prepareState(scope: SyncStateScope, options: KnowledgeSyncStateOptions, now: Date, incremental: boolean): Promise<PreparedSyncState> {
    // En kildeidentitet utenfor tabellens grenser kaster HER (før noe leses, listes eller skrives): `sync` gir da `sync_state: "unavailable"`, aldri en rå databasefeil.
    if (!stateIdentityFits(scope)) throw new Error("sync_state_identity_out_of_limits");
    return withMemoryTransaction(this.pool, scope.tenant_id, [scope.memory_space_id], async (client) => {
      const snapshot = await options.store.read(scope, client);
      const watermark = findState(snapshot, "listing_watermark");
      const cursorRow = findState(snapshot, "listing_cursor");
      // `force_full`: kalleren (e-postinntak i deler) har avgjort ÉN gang for hele løpet at alt leses i sin helhet; ellers avgjør tilstanden.
      const due = options.force_full === true || isFullResyncDueFor(snapshot, now, options.full_resync_hours ?? DEFAULT_FULL_RESYNC_HOURS);
      const watermarkAt = watermark?.watermark_exact ?? null;
      // WP-UA2a (pkt 5): en inkrementell kilde får markøren KUN når ingen full avstemming er forfalt (det inkluderer en ugyldiggjort markør) og en lagret markør finnes. `force_full` og forfalt intervall gir alltid `null` = full listing.
      const deltaCursor = incremental && !due && cursorRow !== undefined ? cursorRow.cursor : null;
      const known: ReadonlyMap<string, string> = due || watermarkAt === null || deltaCursor !== null ? new Map<string, string>() : await this.loadKnownVersions(client, scope, watermarkAt);
      return {
        generation: generationOf(watermark),
        known,
        full_read: deltaCursor === null && known.size === 0,
        previous_full_listing_at: watermark?.full_listing_at ?? null,
        delta_cursor: deltaCursor,
        cursor_generation: generationOf(cursorRow)
      };
    });
  }

  /**
   * WP-UA2a: ekstern id -> lagret versjon for LEVENDE dokumenter i denne kildeinstansen og dette rommet som har en versjon og IKKE er rørt av en synk uten tilstand (`last_synced_at` høyst lik målepunktet fra siste synk MED tilstand). En synk med tilstanden av
   * oppdaterer `last_synced_at` men aldri `source_version`: de dokumentene har potensielt utdatert versjon og leses derfor i sin helhet neste gang tilstanden er på.
   */
  private async loadKnownVersions(client: pg.PoolClient, scope: SyncStateScope, upTo: string): Promise<ReadonlyMap<string, string>> {
    const result = await client.query(
      `SELECT external_id, source_version FROM knowledge_documents
       WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4
         AND deleted = false AND source_version IS NOT NULL AND last_synced_at <= $5::timestamptz
       ORDER BY external_id
       LIMIT $6`,
      [scope.tenant_id, scope.memory_space_id, scope.source_type, scope.source_instance_id, upTo, MAX_KNOWN_VERSIONS]
    );
    const known = new Map<string, string>();
    for (const row of result.rows as Array<{ external_id: string; source_version: string }>) known.set(row.external_id, row.source_version);
    return known;
  }

  /** WP-UA2a: det lagrede dokumentet et «uendret»-svar verifiseres mot (kildens EGEN identitet i dette rommet, aldri en identitet fra svaret). */
  private async loadStoredForAnswer(client: pg.PoolClient, scope: SyncStateScope, externalId: string): Promise<StoredForAnswer | undefined> {
    const result = await client.query(
      `SELECT content, content_hash, deleted, source_version, metadata FROM knowledge_documents
       WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4 AND external_id = $5`,
      [scope.tenant_id, scope.memory_space_id, scope.source_type, scope.source_instance_id, externalId]
    );
    return result.rows[0] as StoredForAnswer | undefined;
  }

  private async upsertOne(
    client: pg.PoolClient,
    tenantId: string,
    space: MemorySpace,
    record: KnowledgeRecord,
    report: SyncReport,
    marks: DerivedMarks,
    indexer: KnowledgeEntityIndexPort | undefined,
    mode: UpsertMode = { versioned: false, existing_only: false }
  ): Promise<"applied" | "rejected"> {
    const existing = await client.query(
      `SELECT knowledge_document_id, content_hash, deleted, entities_indexed_key FROM knowledge_documents
       WHERE tenant_id = $1 AND memory_space_id = $2 AND source_type = $3 AND source_instance_id = $4 AND external_id = $5`,
      [tenantId, space, record.source_type, record.source_instance_id, record.external_id]
    );
    const row = existing.rows[0] as { knowledge_document_id: string; content_hash: string; deleted: boolean; entities_indexed_key: string | null } | undefined;
    // WP-UA2a: et «uendret»-svar får KUN berøre et levende dokument med samme innholdshash som ble verifisert rett før. Mangler det (slettet/slettet av erasure), er tombstonet eller har et annet innhold nå, avvises svaret: aldri opprett uten innhold, aldri reaktiver.
    if (mode.existing_only && (row === undefined || row.deleted || row.content_hash !== record.content_hash)) return "rejected";
    // Versjonsmarkøren skrives kun når tilstanden er på (ellers nevnes kolonnen aldri). `null` = ingen gyldig markør: posten leses i sin helhet neste gang.
    const versionParam = mode.versioned ? [storableVersion(record.source_version)] : [];
    // En markør kilden ga men som ikke kan lagres (for lang/hemmelighetslignende) telles, så en kilde som aldri får snarveien kan oppdages i stedet for å være stille treg.
    if (mode.versioned && record.source_version !== undefined && versionParam[0] === null) report.version_rejected = (report.version_rejected ?? 0) + 1;

    if (!row) {
      // Q-20 §5: dette external_id-et finnes ikke i knowledge_documents - enten
      // fordi det er reelt nytt, ELLER fordi det tidligere ble hard-slettet
      // (executeErasure fjerner selve raden, i motsetning til tombstoning).
      // En matchende erasure-fingerprint betyr "slettet - skal IKKE gjenoppstå".
      const erased = await isFingerprintErased(client, tenantId, record.source_type, record.source_instance_id, record.external_id);
      if (erased) {
        report.suppressed += 1;
        return "applied";
      }
      // §4: ny canonical document.
      const id = `kd-${randomUUID()}`;
      await client.query(
        `INSERT INTO knowledge_documents
           (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id,
            canonical_uri, title, content, content_type, content_hash, modified_at, metadata, sensitivity, trust_level${mode.versioned ? ", source_version" : ""})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15${mode.versioned ? ",$16" : ""})`,
        [
          id, tenantId, space, record.source_type, record.source_instance_id, record.external_id,
          record.canonical_uri, record.title, record.content, record.content_type, record.content_hash,
          record.modified_at, JSON.stringify(record.metadata), marks.sensitivity, marks.trust_level, ...versionParam
        ]
      );
      await this.embedAndStore(client, id, tenantId, space, record.content);
      await this.indexEntities(client, indexer, tenantId, space, id, record, marks.sensitivity, report);
      report.created += 1;
      return "applied";
    }

    if (row.content_hash === record.content_hash && !row.deleted) {
      // §9: uendret INNHOLD - nær no-op, INGEN re-embedding. Tittel/uri/
      // metadata oppdateres likevel (billig, ingen embedding involvert) -
      // UA-2 P1A §25: en Drive-omdøpning endrer `title` men ALDRI
      // `external_id` (stabil fil-id), og skal derfor synes i neste sync
      // uten å telle som et innholds-"updated".
      // WP-D1: sensitivitet/tillit regnes om hver gang (kildens policy eller ordforrådet kan ha endret seg) - billig, ingen embedding.
      await client.query(
        `UPDATE knowledge_documents
         SET title = $2, canonical_uri = $3, modified_at = $4, metadata = $5, last_synced_at = now(), sensitivity = $6, trust_level = $7${versionSet(mode.versioned, 8)}
         WHERE knowledge_document_id = $1`,
        [row.knowledge_document_id, record.title, record.canonical_uri, record.modified_at, JSON.stringify(record.metadata), marks.sensitivity, marks.trust_level, ...versionParam]
      );
      await this.indexEntities(client, indexer, tenantId, space, row.knowledge_document_id, record, marks.sensitivity, report, row.entities_indexed_key);
      report.unchanged += 1;
      return "applied";
    }

    if (row.content_hash === record.content_hash && row.deleted) {
      // §5: reappearing document, INGEN innholdsendring - reaktiveres
      // deterministisk uten unødvendig re-embedding (embedding-raden ble
      // aldri slettet ved tombstoning, kun dokumentet markert deleted).
      await client.query(
        `UPDATE knowledge_documents
         SET deleted = false, deleted_at = NULL, title = $2, canonical_uri = $3, modified_at = $4,
             metadata = $5, last_synced_at = now(), updated_at = now(), sensitivity = $6, trust_level = $7${versionSet(mode.versioned, 8)}
         WHERE knowledge_document_id = $1`,
        [row.knowledge_document_id, record.title, record.canonical_uri, record.modified_at, JSON.stringify(record.metadata), marks.sensitivity, marks.trust_level, ...versionParam]
      );
      await this.indexEntities(client, indexer, tenantId, space, row.knowledge_document_id, record, marks.sensitivity, report, row.entities_indexed_key);
      report.reactivated += 1;
      return "applied";
    }

    // Innhold endret (§4: ny versjon/hash) - og/eller reappearing MED endring (§5: reaktiveres samtidig).
    await client.query(
      `UPDATE knowledge_documents
       SET content = $2, content_hash = $3, version = version + 1, deleted = false, deleted_at = NULL,
           title = $4, canonical_uri = $5, content_type = $6, modified_at = $7, metadata = $8,
           last_synced_at = now(), updated_at = now(), sensitivity = $9, trust_level = $10${versionSet(mode.versioned, 11)}
       WHERE knowledge_document_id = $1`,
      [
        row.knowledge_document_id, record.content, record.content_hash, record.title, record.canonical_uri,
        record.content_type, record.modified_at, JSON.stringify(record.metadata), marks.sensitivity, marks.trust_level, ...versionParam
      ]
    );
    await this.embedAndStore(client, row.knowledge_document_id, tenantId, space, record.content);
    await this.indexEntities(client, indexer, tenantId, space, row.knowledge_document_id, record, marks.sensitivity, report, null);
    if (row.deleted) {
      report.reactivated += 1;
    } else {
      report.updated += 1;
    }
    return "applied";
  }

  /**
   * WP-D1: deterministisk entitetsindeksering inline, i en EGEN delsavepoint (en feil mister aldri dokumentet). Hopper over når nøkkelen (`<content_hash>:<versjon>`) allerede stemmer -
   * dermed er en uendret synk fortsatt nær no-op, mens endret innhold, en ny uttrekker-versjon eller et dokument som aldri ble indeksert (grafen ble slått på senere) bygges på nytt.
   * Tombstonede dokumenter indekseres ikke (kun levende innhold skal kunne nås via grafen).
   */
  private async indexEntities(
    client: pg.PoolClient,
    indexer: KnowledgeEntityIndexPort | undefined,
    tenantId: string,
    space: MemorySpace,
    documentId: string,
    record: KnowledgeRecord,
    sensitivity: KnowledgeSensitivity,
    report: SyncReport,
    currentKey?: string | null
  ): Promise<void> {
    if (indexer === undefined) return;
    const key = `${record.content_hash}:${indexer.version}`;
    if (currentKey !== undefined && currentKey === key) return;
    await client.query("SAVEPOINT knowledge_entities");
    try {
      await indexer.index(client, {
        tenant_id: tenantId, memory_space_id: space, knowledge_document_id: documentId, source_type: record.source_type, title: record.title, content: record.content, metadata: record.metadata, sensitivity
      });
      await client.query("UPDATE knowledge_documents SET entities_indexed_key = $2 WHERE knowledge_document_id = $1", [documentId, key]);
      await client.query("RELEASE SAVEPOINT knowledge_entities");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT knowledge_entities");
      await client.query("RELEASE SAVEPOINT knowledge_entities");
      report.entity_index_failed = (report.entity_index_failed ?? 0) + 1;
      console.warn(JSON.stringify({ msg: "knowledge_entity_index_failed", source_type: record.source_type, external_id_ref: logRef(record.external_id), error: (err as Error).message.slice(0, 200) }));
    }
  }

  /** Speiler mønsteret i modules/memory/src/memory-writer.ts (D-28: pgvector når tilgjengelig). */
  private async embedAndStore(
    client: pg.PoolClient,
    knowledgeDocumentId: string,
    tenantId: string,
    space: MemorySpace,
    content: string
  ): Promise<void> {
    const vector = await this.embeddings.embed(truncateForEmbedding(content));
    await client.query(
      `INSERT INTO knowledge_embeddings (knowledge_document_id, tenant_id, memory_space_id, model, dim, embedding)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (knowledge_document_id) DO UPDATE SET model = $4, dim = $5, embedding = $6`,
      [knowledgeDocumentId, tenantId, space, this.embeddings.model, this.embeddings.dim, vector]
    );
    if (this.pgVectorCache === undefined) {
      const r = await client.query(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='knowledge_embeddings' AND column_name='vec') AS has"
      );
      this.pgVectorCache = (r.rows[0] as { has: boolean }).has;
    }
    if (this.pgVectorCache) {
      await client.query("UPDATE knowledge_embeddings SET vec = ($2::text)::vector WHERE knowledge_document_id = $1", [
        knowledgeDocumentId,
        JSON.stringify(vector)
      ]);
    }
  }
}
