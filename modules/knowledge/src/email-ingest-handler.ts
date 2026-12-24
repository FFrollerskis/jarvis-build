import { createHash } from "node:crypto";
import type pg from "pg";
import { MemorySpaceSchema, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import type { ClaimedTask, JobContext } from "@jarvis/tasks";
import type { EmbeddingProvider } from "@jarvis/memory";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { EmailAttachmentKnowledgeSource, type EmailMessageSummary } from "./email-attachment-source.ts";
import { ModelGatewayVisionExtractor, ocrSensitivityForSource, type VisionCompleter } from "./ocr-provider.ts";
import { KnowledgeSourceRegistry } from "./registry.ts";
import { KnowledgeSourceError, type KnowledgeSource } from "./source.ts";
import type { KnowledgeSourcePolicy } from "./source-policy.ts";
import { KnowledgeSyncService, type KnowledgeSyncOptions, type SyncReport } from "./sync.ts";
import { DEFAULT_FULL_RESYNC_HOURS, findState, isFullResyncDueFor, type KnowledgeSyncStateOptions, type SyncStateRecord, type SyncStateScope, type SyncStateSnapshot } from "./sync-state.ts";

export interface EmailIngestHandlerOptions {
  pool: pg.Pool;
  toolGateway: ToolGateway;
  embeddings: EmbeddingProvider;
  visionGateway: VisionCompleter;
  registry: KnowledgeSourceRegistry;
  /**
   * WP-UA2a (pkt 6/7): synk-tilstand (`JARVIS_KNOWLEDGE_SYNC_STATE=on`). Utelatt = AV: jobben er ÉN `sync.sync()` over hele vinduet, som før pakken (ingen tilstand leses eller skrives). PÅ: vinduet deles i faste deler, hver del committes sammen med et
   * sjekkpunkt i samme transaksjon, og en jobb som avbrytes og kjøres på nytt fortsetter etter siste fullførte del.
   */
  syncState?: KnowledgeSyncStateOptions | undefined;
  /** Meldinger per del når tilstanden er på (standard 5, mellom 1 og 50). */
  chunkMessages?: number | undefined;
  /**
   * Kildeinstansens egen policy (sensitivitetsgulv/-tak, tillit), hvis den finnes: brukes både til OCR-sensitiviteten (`special` => kun lokal modell) og til selve synken. Utelatt = ingen policy, som før. Registeret til denne jobben er i dag en statisk, ÉN-instans-liste
   * (`email:inbox`, personlig rom) uten policy, så kroken er ikke koblet i worker (DORMANT); den finnes så en fremtidig instans med policy aldri kan ende i skyen ved et uhell.
   */
  policyFor?: ((sourceInstanceId: string) => KnowledgeSourcePolicy | undefined) | undefined;
  /** Klokke for «forfalt full lesing» (kun for tester). */
  now?: (() => Date) | undefined;
}

/** Nøkkelen til inntakssjekkpunktet (ett løp per kildeinstans om gangen; instansen står allerede i radens identitet). */
const CHECKPOINT_KEY = "email-ingest";
const DEFAULT_CHUNK_MESSAGES = 5;
const MAX_CHUNK_MESSAGES = 50;

/** Tellefeltene i en `SyncReport` som summeres over delene. */
const SUMMED_FIELDS = [
  "scanned", "created", "updated", "unchanged", "tombstoned", "reactivated", "failed", "suppressed", "skipped",
  "excluded", "entity_index_failed", "expired", "unchanged_by_version", "version_mismatch", "version_rejected"
] as const;

function chunkSizeOf(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_CHUNK_MESSAGES;
  return Math.min(MAX_CHUNK_MESSAGES, Math.max(1, Math.floor(requested)));
}

/** Faste deler av det sorterte vinduet. Et tomt vindu er ÉN tom del (tilstanden skal likevel committes, og en gammel åpen sjekkpunktrad lukkes). */
function splitChunks(window: readonly EmailMessageSummary[], size: number): EmailMessageSummary[][] {
  const chunks: EmailMessageSummary[][] = [];
  for (let i = 0; i < window.length; i += size) chunks.push(window.slice(i, i + size));
  return chunks.length === 0 ? [[]] : chunks;
}

/**
 * Fingeravtrykk av vinduet: meldings-id-ene (sortert), vedleggsmetadata og delstørrelsen. Er det likt ved gjenopptakelse, betyr «del n» det samme som før avbruddet; ellers starter løpet på nytt fra del 0. Kodet som 16 små bokstaver (a-p) og aldri sifre,
 * så markøren aldri kan ligne et kortnummer eller en nøkkel for hemmelighetsskanneren som vokter alt som lagres som tilstand.
 */
function fingerprintOf(window: readonly EmailMessageSummary[], size: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([size, window.map((m) => [m.id, m.attachments.map((a) => [a.attachment_id, a.size_bytes])])]))
    .digest("hex")
    .slice(0, 16);
  return [...digest].map((c) => String.fromCharCode(97 + Number.parseInt(c, 16))).join("");
}

const cursorOf = (fingerprint: string, nextChunk: number): string => `v1:${fingerprint}:${nextChunk}`;

/** Hvilken del løpet fortsetter på: etter siste fullførte del hvis sjekkpunktet er åpent, ikke ugyldiggjort, og vinduet er det samme; ellers fra del 0. */
function resumeIndex(checkpoint: SyncStateRecord | undefined, fingerprint: string, chunkCount: number): number {
  if (checkpoint === undefined || checkpoint.invalid !== null || checkpoint.cursor === null) return 0;
  const match = /^v1:([a-p]{16}):([0-9]{1,6})$/.exec(checkpoint.cursor);
  if (match === null || match[1] !== fingerprint) return 0;
  const next = Number(match[2]);
  return next >= 1 && next < chunkCount ? next : 0;
}

/**
 * UA-2 P1B-A (D-43 §5): kjører `KnowledgeSyncService.sync()` for ÉN
 * konfigurert `email_attachment`-kildeinstans som en DURABLE jobb - gjenbruker
 * EKSISTERENDE `InProcessWorker`/`PgTaskQueue` (lease/checkpoint/retry på
 * JOBB-nivå, samme mønster som `executiveHandler` i `apps/api/src/executive.ts`).
 *
 * WP-UA2a (pkt 6): med `syncState` PÅ er finkornet inntak BYGGET: vinduet hentes én gang, sorteres og deles i faste deler à `chunkMessages` meldinger; hver del er én
 * `sync.sync()` som committer dokumentene og et sjekkpunkt (`v1:<fingeravtrykk>:<neste del>`) i SAMME transaksjon. Avbrytes jobben i del 3 av 5, rulles del 3 tilbake (ingen halvferdige dokumenter, sjekkpunktet står på del 3), og neste forsøk
 * hopper over del 1-2 (ingen nedlasting, OCR eller embedding for dem). Er vinduet endret (ny melding, annen delstørrelse) starter løpet på nytt fra del 0, og sluttilstanden er lik et uavbrutt løp. Med `syncState` AV er alt som før.
 * «Forfalt full lesing» avgjøres ÉN gang per løp (ikke per del), og målepunktet flyttes først av den siste delen.
 *
 * `task.contract.input.data` MÅ inneholde `source_instance_id`; `memory_space_id`
 * er valgfri (default `"personal"`); `tenant_id`/`owner_person_id` kommer fra
 * `task.contract`/`task.tenant_id` selv (ALDRI fra jobb-input - unngår at en
 * jobb kan late som den tilhører en annen tenant).
 */
export function emailIngestHandler(opts: EmailIngestHandlerOptions) {
  return async (task: ClaimedTask, ctx: JobContext): Promise<Record<string, unknown>> => {
    await ctx.assertNotCancelled();
    const input = task.contract.input.data as {
      source_instance_id?: string;
      memory_space_id?: string;
      session_id?: string;
      device_id?: string;
    };
    const sourceInstanceId = input.source_instance_id;
    if (!sourceInstanceId) {
      throw new Error("email_ingest_handler_requires_source_instance_id");
    }
    // D-396 (JARVIS-032): jobb-input er ikke-betrodd - en ukjent memory space ble tidligere castet rått og endte som en SQL-/RLS-feil dypt nede.
    const parsedSpace = MemorySpaceSchema.safeParse(input.memory_space_id ?? "personal");
    if (!parsedSpace.success) throw new Error("email_ingest_invalid_memory_space");
    const memorySpaceId: MemorySpace = parsedSpace.data;

    const identity: IdentityContext = {
      person_id: task.contract.owner_person_id, tenant_id: task.tenant_id, memory_space_id: memorySpaceId,
      session_id: input.session_id ?? `sess-knowledge-ingest-email-${task.task_id}`,
      device_id: input.device_id ?? "jarvis-core", channel: "api", auth_strength: "active"
    };

    // WP-UA2a (pkt 6, sikkerhetsfiks): bildene rutes etter DET FAKTISKE ROMMET (og kildens policy, hvis kjent), aldri etter en fast standard. Før var sensitiviteten alltid `PRIVATE` (skyleverandør tillatt) selv om rommet kommer fra jobb-input:
    // helse-rommet og et `special`-gulv/-tak gir nå `SECRET_RESTRICTED` (kun lokal modell). Registeret binder en instans til nøyaktig ett rom, så en jobb kan ikke be om et annet rom enn instansen er konfigurert i.
    const policy = opts.policyFor?.(sourceInstanceId);
    const ocr = new ModelGatewayVisionExtractor(opts.visionGateway, task.tenant_id, task.task_id, ocrSensitivityForSource({ memory_space: memorySpaceId, policy: policy ?? {} }));
    const source = opts.registry.build(task.tenant_id, memorySpaceId, sourceInstanceId, {
      toolGateway: opts.toolGateway, identity, ocr
    });

    await ctx.assertNotCancelled();
    const sync = new KnowledgeSyncService(opts.pool, opts.embeddings);
    const base: KnowledgeSyncOptions = policy === undefined ? {} : { policy };
    if (opts.syncState === undefined) {
      // Tilstanden AV: nøyaktig som før pakken (ÉN synk over hele vinduet, ingen tilstand).
      const report = policy === undefined ? await sync.sync(identity, memorySpaceId, source) : await sync.sync(identity, memorySpaceId, source, base);
      return { ...report };
    }
    if (!(source instanceof EmailAttachmentKnowledgeSource)) {
      // En annen kildetype enn e-postvedlegg kan ikke deles i meldingsdeler: én synk med tilstanden, uten sjekkpunkt.
      return { ...(await sync.sync(identity, memorySpaceId, source, { ...base, sync_state: opts.syncState })) };
    }
    return runInChunks({ sync, source, identity, memorySpaceId, state: opts.syncState, base, ctx, chunkMessages: chunkSizeOf(opts.chunkMessages), now: opts.now ?? (() => new Date()) });
  };
}

interface ChunkedRun {
  sync: KnowledgeSyncService;
  source: EmailAttachmentKnowledgeSource;
  identity: IdentityContext;
  memorySpaceId: MemorySpace;
  state: KnowledgeSyncStateOptions;
  base: KnowledgeSyncOptions;
  ctx: JobContext;
  chunkMessages: number;
  now: () => Date;
}

async function runInChunks(run: ChunkedRun): Promise<Record<string, unknown>> {
  const { sync, source, identity, memorySpaceId, state, base, ctx } = run;
  let window: EmailMessageSummary[];
  try {
    window = await source.fetchWindow();
  } catch (err) {
    if (!(err instanceof KnowledgeSourceError)) throw err;
    // Postkassen kunne ikke listes: samme utfall som en vanlig synk (failed = 1 med feilklasse, ingenting tombstones). Én vanlig synk gir rapporten (og fullfører løpet i ett hvis listingen skulle lykkes nå).
    return { ...(await sync.sync(identity, memorySpaceId, source, { ...base, sync_state: state })) };
  }
  const scope: SyncStateScope = { tenant_id: identity.tenant_id, memory_space_id: memorySpaceId, source_type: source.source_type, source_instance_id: source.source_instance_id };
  const chunks = splitChunks(window, run.chunkMessages);
  const fingerprint = fingerprintOf(window, run.chunkMessages);
  let snapshot: SyncStateSnapshot;
  try {
    snapshot = await state.store.read(scope);
  } catch {
    // Tilstanden kan ikke leses: ingenting kjøres (samme regel som i synk-tjenesten). Jobben feiler synlig og prøves igjen.
    throw new Error("email_ingest_sync_state_unavailable");
  }
  const resumeFrom = resumeIndex(findState(snapshot, "ingest_checkpoint", CHECKPOINT_KEY), fingerprint, chunks.length);
  // ÉN avgjørelse per løp: er en full lesing forfalt, leses ALLE deler i sin helhet, og målepunktet flyttes først av den siste (ellers ville bare del 1 blitt lest i sin helhet).
  const due = isFullResyncDueFor(snapshot, run.now(), state.full_resync_hours ?? DEFAULT_FULL_RESYNC_HOURS);
  const total: Record<string, unknown> = { scanned: 0, created: 0, updated: 0, unchanged: 0, tombstoned: 0, reactivated: 0, failed: 0, suppressed: 0, skipped: 0, listing: "partial" };
  let anyFailed = false;
  let chunksRun = 0;
  for (let index = resumeFrom; index < chunks.length; index += 1) {
    await ctx.assertNotCancelled();
    const isLast = index === chunks.length - 1;
    const part: KnowledgeSource = source.forMessages(chunks[index] ?? []);
    const report: SyncReport = await sync.sync(identity, memorySpaceId, part, {
      ...base,
      sync_state: {
        store: state.store,
        ...(state.full_resync_hours !== undefined ? { full_resync_hours: state.full_resync_hours } : {}),
        force_full: due,
        advance_full_listing: due && isLast && !anyFailed,
        checkpoint: { key: CHECKPOINT_KEY, cursor: isLast ? null : cursorOf(fingerprint, index + 1) }
      }
    });
    if (report.sync_state !== undefined) {
      // Delen ble IKKE committet (en annen synk pågår, tilstanden ble flyttet, eller den kan ikke leses): jobben feiler med en fast kode og prøves igjen fra samme del.
      throw new Error(`email_ingest_sync_state_${report.sync_state}`);
    }
    chunksRun += 1;
    if (report.failed > 0) anyFailed = true;
    for (const field of SUMMED_FIELDS) {
      const value = report[field];
      if (typeof value === "number" && value > 0) total[field] = ((total[field] as number | undefined) ?? 0) + value;
    }
    if (report.full_read === true) total["full_read"] = true;
    if (report.error_class !== undefined && total["error_class"] === undefined) total["error_class"] = report.error_class;
  }
  return { ...total, chunks_total: chunks.length, chunks_resumed_from: resumeFrom, chunks_run: chunksRun };
}
