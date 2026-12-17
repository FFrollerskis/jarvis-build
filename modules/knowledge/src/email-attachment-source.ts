import { createHash } from "node:crypto";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import type { ToolGateway } from "@jarvis/tool-gateway";
import {
  EXTRACTION_TIMEOUT_MS,
  assertWithinPageLimit,
  assertWithinSizeLimit,
  classifyFileKind,
  decideExtractionTier,
  sanitizeAttachmentFilename
} from "./extraction-safety.ts";
import type { ImageInput, OcrProvider, VisionDescriptionProvider } from "./ocr-provider.ts";
import { PdfExtractor } from "./pdf-extraction.ts";
import {
  KnowledgeSourceError,
  classifyToolFailure,
  type KnowledgeListOptions,
  type KnowledgeListResult,
  type KnowledgeRecord,
  type KnowledgeSource,
  type KnowledgeUnchangedRecord,
  type SkippedRecord
} from "./source.ts";

interface GmailAttachmentSummary {
  attachment_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
}

interface GmailMessageSummary {
  id: string;
  thread: string;
  from: string;
  subject: string;
  at: string;
  body_text: string;
  attachments: GmailAttachmentSummary[];
  account: string;
}

/** WP-UA2a (pkt 6): en melding i vinduet fra `EmailAttachmentKnowledgeSource.fetchWindow()` (kun metadata og meldingstekst). */
export type EmailMessageSummary = GmailMessageSummary;

/** Detaljen på en side/et bilde som verken OCR eller vision fant innhold i (en deterministisk «tom» side, ikke en feil). */
const NO_CONTENT_DETAIL = "vision_no_content_found";

/**
 * WP-UA2a (pkt 4): markør for ET HELT VEDLEGG = vedleggs-id + størrelse + antall dokumenter utvinningen ga (1 for tekst/bilde, antall sider med innhold for en PDF). Lagres likt på ALLE vedleggets dokumenter. E-post er uforanderlig, så
 * (melding, vedlegg-id, størrelse) bestemmer innholdet; antallet gjør «hele sidesettet finnes» kontrollerbart. Versjonsprefikset (`att-v1`) bumpes når utvinningen endres slik at lagret innhold bør leses på nytt.
 */
export function attachmentSourceVersion(attachment: { attachment_id: string; size_bytes: number }, documentCount: number): string {
  return `att-v1:${JSON.stringify([attachment.attachment_id, attachment.size_bytes, documentCount])}`;
}

/** `att:<melding>:<vedlegg>` eller `att:<melding>:<vedlegg>:page:<n>` -> vedleggets basis-id og evt. sidetall. Alt annet (f.eks. `msg:<id>`) er ikke et vedleggsdokument. */
function splitAttachmentKey(key: string): { base: string; page: number | null } | undefined {
  const match = /^(att:[^:]+:[^:]+)(?::page:([1-9][0-9]{0,5}))?$/.exec(key);
  if (match === null || match[1] === undefined) return undefined;
  return { base: match[1], page: match[2] === undefined ? null : Number(match[2]) };
}

/** Én gang per `list()`: lagrede vedleggsdokumenter gruppert på vedlegg. */
function indexKnownAttachments(known: ReadonlyMap<string, string> | undefined): Map<string, Array<{ external_id: string; page: number | null; version: string }>> {
  const index = new Map<string, Array<{ external_id: string; page: number | null; version: string }>>();
  if (known === undefined) return index;
  for (const [externalId, version] of known) {
    if (!externalId.startsWith("att:")) continue;
    const parts = splitAttachmentKey(externalId);
    if (parts === undefined) continue;
    const group = index.get(parts.base);
    const entry = { external_id: externalId, page: parts.page, version };
    if (group === undefined) index.set(parts.base, [entry]);
    else group.push(entry);
  }
  return index;
}

/** §7: en attachment-utvinning som henger (nettverk/modell) skal ALDRI blokkere resten av synkroniseringen på ubestemt tid. */
async function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * UA-2 P1B-A: e-post-vedlegg + OCR/vision som kunnskapskilde - går gjennom
 * EKSISTERENDE `ToolGateway`/`GmailTransport` (samme mønster som
 * `GoogleDriveKnowledgeSource`/`GithubKnowledgeSource`) - ingen ny
 * autentiseringsvei (gjenbruker `JARVIS_EMAIL_TOKEN`, se §2/D-43).
 *
 * Nøkkelbeslutninger (D-43/D-44, dokumentert her - ikke bare i hodet):
 * - `external_id`-skjema (side-granulær "chunking" UTEN ny tabell, D-43 §2):
 *   `msg:<message_id>` for selve e-postteksten, `att:<message_id>:
 *   <attachment_id>` for et ikke-paginert vedlegg (tekst/bilde),
 *   `att:<message_id>:<attachment_id>:page:<n>` for HVER PDF-side. En
 *   endring i sideantall ved neste sync tombstoner automatisk de sidene som
 *   ikke lenger finnes - ren gjenbruk av `KnowledgeSyncService` sin
 *   eksisterende "fraværende i vellykket listing = tombstone"-mekanisme.
 * - Routing (D-43 §1/D-44): native tekst-lag FØRST (ingen modellkall);
 *   under terskelen → OCR (`ocr.transcribeText()`); OCR uten treff → vision-
 *   beskrivelse (`ocr.describeImage()`) som siste fallback. PDF-sider rastres
 *   KUN når native tekst er utilstrekkelig (se D-44 for `pdf-parse`-valget).
 * - Fail-closed (§7): størrelse/side/tidsgrenser håndheves FØR/RUNDT enhver
 *   ekstraksjon (`extraction-safety.ts`); arkiver/docx/xlsx/pptx hoppes over
 *   som `UNSUPPORTED_CONTENT` (ALDRI åpnet/utpakket - ingen archive-
 *   rekursjon); filnavn saneres (`sanitizeAttachmentFilename`) FØR bruk i
 *   metadata (path-traversal-vern - ingen fil skrives faktisk til disk her,
 *   men navnet kan senere brukes av en kaller til akkurat det).
 * - Per-vedlegg/per-side feilisolasjon (§`processAttachment`/side-løkken i
 *   `extractPdf`): ÉN korrupt/utidsavbrutt fil eller side blir en
 *   `SkippedRecord` - stopper ALDRI resten av meldingen/postkassen.
 * - AUTH/PERMISSION på `read_attachment`/`list_messages` eskaleres til
 *   `KnowledgeSourceError` for HELE listingen (samme §15-mønster som
 *   `GoogleDriveKnowledgeSource` - en slik feil er typisk systemisk, ALDRI
 *   tolket som at vedlegg/meldinger faktisk er slettet).
 */
export class EmailAttachmentKnowledgeSource implements KnowledgeSource {
  readonly source_type = "email_attachment";
  readonly source_instance_id: string;

  constructor(
    private readonly toolGateway: ToolGateway,
    private readonly identity: IdentityContext,
    private readonly ocr: OcrProvider & VisionDescriptionProvider,
    sourceInstanceId?: string,
    private readonly listParams: { max?: number; query?: string } = {}
  ) {
    this.source_instance_id = sourceInstanceId ?? "email:inbox";
  }

  /**
   * WP-UA2a (pkt 4): `options.known` (ekstern id -> lagret markør, gitt av synk-tjenesten KUN når synk-tilstanden er på) lar et vedlegg besvares «uendret» UTEN nedlasting og utvinning (OCR/vision/PDF) når HELE settet av vedleggets dokumenter finnes med riktig markør:
   * antall lagrede dokumenter er nøyaktig antallet utvinningen ga, og alle bærer markøren `att-v1:[vedlegg-id, størrelse, antall]`. Mangler én side (tombstonet, slettet, aldri lagret), eller bærer en side en annen markør, utvinnes hele vedlegget på nytt.
   * Et vedlegg får markør kun når utvinningen var REN: hver side ble enten et dokument eller var deterministisk tom (`vision_no_content_found`); en side som feilet (render/OCR/tidsavbrudd) gir ingen markør, så vedlegget prøves igjen neste runde.
   * Meldingsteksten (`msg:<id>`) følger med selve listingen og leses alltid. Vedlegg som ikke ga noen dokumenter har ingenting å bære markøren og utvinnes på nytt hver gang (`PARTIAL`).
   */
  async list(options: KnowledgeListOptions = {}): Promise<KnowledgeListResult> {
    const { messages } = await this.fetchMessages();
    return this.listMessages(messages, options);
  }

  /**
   * WP-UA2a (pkt 6): henter meldingsvinduet ÉN gang (ett `list_messages`-kall) og sorterer det deterministisk (stigende meldings-id), slik at et inntak i deler kan dele det i faste deler og gjenoppta etter et avbrudd. Kaster `KnowledgeSourceError` akkurat som `list()`.
   * Selve vinduet er kun metadata og meldingstekst fra postkassen (aldri vedleggsinnhold: det hentes først når en del behandles).
   */
  async fetchWindow(): Promise<EmailMessageSummary[]> {
    const { messages } = await this.fetchMessages();
    return [...messages].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * WP-UA2a (pkt 6): en kilde som behandler KUN disse allerede hentede meldingene (en del av vinduet fra `fetchWindow`): ingen nytt `list_messages`-kall, samme utvinning, samme `partial`-listing, og `tombstone_scope` er nøyaktig disse meldingene - et dokument i en
   * melding utenfor delen røres aldri av denne delen. Unionen av alle deler gir dermed samme sluttilstand som ett løp over hele vinduet.
   */
  forMessages(messages: readonly EmailMessageSummary[]): KnowledgeSource {
    return { source_type: this.source_type, source_instance_id: this.source_instance_id, list: (options: KnowledgeListOptions = {}) => this.listMessages(messages, options) };
  }

  private async listMessages(messages: readonly GmailMessageSummary[], options: KnowledgeListOptions): Promise<KnowledgeListResult> {
    const records: KnowledgeRecord[] = [];
    const skipped: SkippedRecord[] = [];
    const unchanged: KnowledgeUnchangedRecord[] = [];
    const knownAttachments = indexKnownAttachments(options.known);

    for (const message of messages) {
      if (message.body_text.trim().length > 0) {
        records.push(
          this.buildTextRecord(
            message,
            `msg:${message.id}`,
            this.canonicalUri(message.id),
            message.subject || "(uten emne)",
            message.body_text,
            "text/plain",
            { kind: "email_body", message_id: message.id, thread_id: message.thread, from: message.from }
          )
        );
      }
      for (const attachment of message.attachments) {
        const answers = this.answerUnchanged(message, attachment, knownAttachments.get(`att:${message.id}:${attachment.attachment_id}`));
        if (answers !== undefined) {
          unchanged.push(...answers);
          continue;
        }
        const outcome = await this.processAttachment(message, attachment);
        // Markør kun på en REN utvinning (se `list`): minst ett dokument, og alt som ble hoppet over er deterministisk tomt.
        const clean = outcome.records.length > 0 && outcome.skipped.every((s) => s.reason === "UNSUPPORTED_CONTENT" && s.detail === NO_CONTENT_DETAIL);
        const version = clean ? attachmentSourceVersion(attachment, outcome.records.length) : undefined;
        records.push(...(version === undefined ? outcome.records : outcome.records.map((record) => ({ ...record, source_version: version }))));
        skipped.push(...outcome.skipped);
      }
    }
    // D-396 (JARVIS-032): e-postlistingen er ALLTID et vindu (`query` = f.eks. siste 14 dager, `max` = tak) - eldre meldinger er ikke «slettet» selv om de
    // ikke er med. Derfor `partial`: sync tombstoner aldri e-postdokumenter ut fra fravær i vinduet - KUN vedlegg/sider som mangler i en melding som FAKTISK ble listet (`tombstone_scope`).
    return {
      records, skipped, listing: "partial", tombstone_scope: { metadata_key: "message_id", values: messages.map((m) => m.id) },
      ...(unchanged.length > 0 ? { unchanged } : {})
    };
  }

  /**
   * WP-UA2a (pkt 4): «uendret»-svar for HELE vedlegget, eller `undefined` (utvinn som vanlig). Krever en støttet filtype, at alle lagrede dokumenter har formen filtypen gir (ett dokument for tekst/bilde, sidedokumenter for PDF), og at de alle bærer markøren for NØYAKTIG
   * antallet lagrede dokumenter. Tittel/URI/innholdstype/metadata utledes av listingen og filtypen; `extraction_method` utledes av innholdet og beholdes fra det lagrede dokumentet (synk-tjenesten legger svarets metadata over lagret).
   */
  private answerUnchanged(
    message: GmailMessageSummary, attachment: GmailAttachmentSummary, stored: Array<{ external_id: string; page: number | null; version: string }> | undefined
  ): KnowledgeUnchangedRecord[] | undefined {
    if (stored === undefined || stored.length === 0) return undefined;
    const kind = classifyFileKind(attachment.mime_type);
    if (kind !== "text" && kind !== "pdf" && kind !== "image") return undefined;
    const expected = attachmentSourceVersion(attachment, stored.length);
    if (!stored.every((entry) => entry.version === expected)) return undefined;
    if (stored.some((entry) => (kind === "pdf") !== (entry.page !== null))) return undefined;
    const safeFilename = sanitizeAttachmentFilename(attachment.filename);
    const common: Record<string, JsonValue> = { message_id: message.id, thread_id: message.thread, from: message.from, filename: safeFilename, mime_type: attachment.mime_type };
    return stored.map((entry) => ({
      external_id: entry.external_id,
      canonical_uri: this.canonicalUri(message.id),
      title: entry.page === null ? safeFilename : `${safeFilename} (side ${entry.page})`,
      content_type: kind === "text" ? attachment.mime_type : "text/plain",
      modified_at: message.at,
      metadata: entry.page === null ? { ...common, kind: "email_attachment" } : { ...common, kind: "email_attachment_page", page: entry.page },
      source_version: expected
    }));
  }

  private canonicalUri(messageId: string): string {
    return `https://mail.google.com/mail/u/0/#all/${messageId}`;
  }

  private async fetchMessages(): Promise<{ messages: GmailMessageSummary[]; truncated: boolean }> {
    const result = await this.toolGateway.execute({
      identity: this.identity, tool_id: "email", action: "list_messages",
      parameters: { max: this.listParams.max ?? 15, ...(this.listParams.query ? { query: this.listParams.query } : {}) }
    });
    if (!result.ok) {
      throw new KnowledgeSourceError(classifyToolFailure(result.reason), `email_list_messages_failed: ${result.reason}`);
    }
    const body = result.data as { messages: GmailMessageSummary[]; truncated?: boolean } | undefined;
    return { messages: body?.messages ?? [], truncated: body?.truncated === true };
  }

  private buildTextRecord(
    message: GmailMessageSummary, externalId: string, canonicalUri: string, title: string,
    content: string, contentType: string, metadata: Record<string, JsonValue>
  ): KnowledgeRecord {
    return {
      source_type: this.source_type, source_instance_id: this.source_instance_id,
      external_id: externalId, canonical_uri: canonicalUri, title, content, content_type: contentType,
      content_hash: createHash("sha256").update(content).digest("hex"), modified_at: message.at, metadata
    };
  }

  private async processAttachment(
    message: GmailMessageSummary, attachment: GmailAttachmentSummary
  ): Promise<{ records: KnowledgeRecord[]; skipped: SkippedRecord[] }> {
    const baseExternalId = `att:${message.id}:${attachment.attachment_id}`;
    const safeFilename = sanitizeAttachmentFilename(attachment.filename);
    const kind = classifyFileKind(attachment.mime_type);

    if (kind === "unsupported" || kind === "unsupported_archive" || kind === "unsupported_office") {
      return { records: [], skipped: [{ external_id: baseExternalId, reason: "UNSUPPORTED_CONTENT", detail: `${kind}:${attachment.mime_type}` }] };
    }

    try {
      assertWithinSizeLimit(attachment.size_bytes, safeFilename);
    } catch (err) {
      return { records: [], skipped: [{ external_id: baseExternalId, reason: "UNSUPPORTED_CONTENT", detail: (err as Error).message }] };
    }

    try {
      return await withTimeout(
        this.extractAttachment(message, attachment, baseExternalId, safeFilename, kind),
        EXTRACTION_TIMEOUT_MS,
        `attachment_extraction_timeout:${baseExternalId}`
      );
    } catch (err) {
      // §15-mønster: en systemisk AUTH/PERMISSION-feil skal ALDRI fanges som en per-vedlegg-skip.
      if (err instanceof KnowledgeSourceError) throw err;
      return { records: [], skipped: [{ external_id: baseExternalId, reason: "SOURCE_UNAVAILABLE", detail: (err as Error).message.slice(0, 200) }] };
    }
  }

  private async extractAttachment(
    message: GmailMessageSummary, attachment: GmailAttachmentSummary,
    baseExternalId: string, safeFilename: string, kind: "text" | "pdf" | "image"
  ): Promise<{ records: KnowledgeRecord[]; skipped: SkippedRecord[] }> {
    const downloadResult = await this.toolGateway.execute({
      identity: this.identity, tool_id: "email", action: "read_attachment",
      parameters: { message_id: message.id, attachment_id: attachment.attachment_id }
    });
    if (!downloadResult.ok) {
      const errorClass = classifyToolFailure(downloadResult.reason);
      if (errorClass === "AUTH" || errorClass === "PERMISSION") {
        throw new KnowledgeSourceError(errorClass, `email_read_attachment_failed: ${downloadResult.reason}`);
      }
      return { records: [], skipped: [{ external_id: baseExternalId, reason: errorClass, detail: downloadResult.reason }] };
    }
    const body = downloadResult.data as { content_base64: string; size_bytes: number } | undefined;
    if (!body?.content_base64) {
      return { records: [], skipped: [{ external_id: baseExternalId, reason: "SOURCE_UNAVAILABLE", detail: "empty_attachment_body" }] };
    }
    const bytes = Buffer.from(body.content_base64, "base64");
    const commonMetadata: Record<string, JsonValue> = {
      message_id: message.id, thread_id: message.thread, from: message.from,
      filename: safeFilename, mime_type: attachment.mime_type
    };

    if (kind === "text") {
      const text = bytes.toString("utf8");
      return {
        records: [this.buildTextRecord(message, baseExternalId, this.canonicalUri(message.id), safeFilename, text, attachment.mime_type, {
          ...commonMetadata, kind: "email_attachment", extraction_method: "native"
        })],
        skipped: []
      };
    }

    if (kind === "image") {
      const image: ImageInput = { media_type: attachment.mime_type, data: body.content_base64 };
      const { text, method } = await this.extractFromImage(image);
      if (text.trim().length === 0) {
        return { records: [], skipped: [{ external_id: baseExternalId, reason: "UNSUPPORTED_CONTENT", detail: NO_CONTENT_DETAIL }] };
      }
      return {
        records: [this.buildTextRecord(message, baseExternalId, this.canonicalUri(message.id), safeFilename, text, "text/plain", {
          ...commonMetadata, kind: "email_attachment", extraction_method: method
        })],
        skipped: []
      };
    }

    return this.extractPdf(message, attachment, baseExternalId, safeFilename, bytes, commonMetadata);
  }

  /** OCR FØRST (transkriber synlig tekst); vision-beskrivelse KUN som fallback når OCR ikke fant meningsfull tekst (D-43 §1). */
  private async extractFromImage(image: ImageInput): Promise<{ text: string; method: "ocr" | "vision" }> {
    const transcribed = await this.ocr.transcribeText(image);
    if (transcribed.trim().length > 0) return { text: transcribed, method: "ocr" };
    const description = await this.ocr.describeImage(image);
    return { text: description, method: "vision" };
  }

  private async extractPdf(
    message: GmailMessageSummary, attachment: GmailAttachmentSummary,
    baseExternalId: string, safeFilename: string, bytes: Buffer, commonMetadata: Record<string, JsonValue>
  ): Promise<{ records: KnowledgeRecord[]; skipped: SkippedRecord[] }> {
    const extractor = new PdfExtractor(bytes);
    try {
      const pageCount = await extractor.pageCount();
      try {
        assertWithinPageLimit(pageCount, safeFilename);
      } catch (err) {
        return { records: [], skipped: [{ external_id: baseExternalId, reason: "UNSUPPORTED_CONTENT", detail: (err as Error).message }] };
      }

      const nativeTextByPage = await extractor.nativeTextByPage();
      const records: KnowledgeRecord[] = [];
      const skipped: SkippedRecord[] = [];

      for (let page = 1; page <= pageCount; page++) {
        const pageExternalId = `${baseExternalId}:page:${page}`;
        const nativeText = nativeTextByPage.get(page) ?? "";
        const tier = decideExtractionTier(nativeText);

        if (tier === "native") {
          records.push(this.buildTextRecord(message, pageExternalId, this.canonicalUri(message.id), `${safeFilename} (side ${page})`, nativeText, "text/plain", {
            ...commonMetadata, kind: "email_attachment_page", page, extraction_method: "native"
          }));
          continue;
        }

        // §7-per-side-isolasjon: én dårlig side (rendering-/OCR-/vision-feil) hopper KUN over DEN siden.
        try {
          const image = await extractor.renderPageToImage(page);
          const { text, method } = await this.extractFromImage(image);
          if (text.trim().length === 0) {
            skipped.push({ external_id: pageExternalId, reason: "UNSUPPORTED_CONTENT", detail: NO_CONTENT_DETAIL });
            continue;
          }
          records.push(this.buildTextRecord(message, pageExternalId, this.canonicalUri(message.id), `${safeFilename} (side ${page})`, text, "text/plain", {
            ...commonMetadata, kind: "email_attachment_page", page, extraction_method: method
          }));
        } catch (err) {
          skipped.push({ external_id: pageExternalId, reason: "SOURCE_UNAVAILABLE", detail: (err as Error).message.slice(0, 200) });
        }
      }
      return { records, skipped };
    } finally {
      await extractor.destroy();
    }
  }
}
