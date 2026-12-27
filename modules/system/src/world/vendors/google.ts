import { randomBytes } from "node:crypto";
import type { FakeWorld } from "../fake-world.ts";
import type { ExpectedCredential, Vendor, WorldRequest, WorldResponse } from "../vendor.ts";

/**
 * Google, lesevei (pluss navnebytte for Drive-filer merket `editable`): OAuth-token-utveksling (refresh token -> access token), Gmail-lesing, Calendar-lesing og Contacts-listing (People API). Formen er tatt fra
 * transportene i modules/tool-gateway/src/live-transports.ts (`googleTokenExchange`, `gmailListIds`, `GmailTransport.readInbox/listMessages`, `calendarListPaged`,
 * `GoogleCalendarTransport.readEvents/listEvents`) og modules/comms/src/contacts.ts (`GoogleContacts.list`), ikke gjettet. Fakens jobb er å bevise VÅR side av kontrakten (hva transporten sender og leser),
 * aldri å påstå hva Google faktisk gjør: det er ikke VERIFIED av en hermetisk kjøring.
 *
 * Modellert (det koden vår sender/leser):
 * - `POST oauth2.googleapis.com/token` (skjema: client_id, client_secret, grant_type=refresh_token, refresh_token) -> `{ access_token, expires_in }`.
 * - `GET gmail.googleapis.com/gmail/v1/users/me/messages?maxResults&q[&pageToken]` -> `{ messages: [{ id }], nextPageToken? }`, og
 *   `GET .../messages/{id}?format=metadata|full` -> `{ id, threadId, labelIds, internalDate, payload: { headers, ... } }`.
 * - Vedlegg (WP-SYS9), KUN for meldinger som har `attachments`: `format=full` gir da `multipart/mixed` med tekstdelen og én del per vedlegg (`filename`, `mimeType`, `body.attachmentId`), og
 *   `GET .../messages/{id}/attachments/{attachmentId}` -> `{ size, data }` (base64url). En annen melding eller et ukjent vedlegg-id behandles som før/404. NOT VERIFIED mot Googles dokumentasjon.
 * - `GET www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents&orderBy&timeMin&timeMax&maxResults[&pageToken]` -> `{ items, nextPageToken? }`.
 * - `GET people.googleapis.com/v1/people/me/connections?personFields&pageSize[&pageToken]` -> `{ connections, nextPageToken? }` (kun feltene koden leser: resourceName,
 *   etag, names.displayName, emailAddresses.value, phoneNumbers.value, organizations.name). NOT VERIFIED mot Googles dokumentasjon.
 * - Drive, kun lesing (`GoogleDriveTransport`): `GET www.googleapis.com/drive/v3/files?q&fields&pageSize&spaces[&pageToken]` -> `{ files: [{ id, name, mimeType, modifiedTime, size }], nextPageToken? }`
 *   (`q` forstås kun som `trashed=false`, eventuelt med `'<mappe>' in parents and` foran), `GET .../files/{id}/export?mimeType` (Google-dokumenter) og `GET .../files/{id}?alt=media` (rå filer).
 *   NOT VERIFIED mot Googles dokumentasjon.
 * - Drive, KUN for filer merket `editable` (klasse C-flyten `drive.rename`): `GET .../files/{id}?fields=…` -> `{ id, name, mimeType, trashed, parents, headRevisionId, modifiedTime, explicitlyTrashed, capabilities }`
 *   og `PATCH .../files/{id}?fields=id,name` med `{ name }` -> `{ id, name }`. `scriptDrive` avviser valgte kall og `holdNextRename` utfører navnebyttet men holder svaret tilbake. NOT VERIFIED mot Googles dokumentasjon.
 *
 * IKKE modellert (uhåndtert = 404 og uventet utgående trafikk som feiler flyten): ALLE skrivekall (Gmail send, Calendar insert/patch/delete,
 * Contacts create/update/delete, Drive opplasting/flytting/sletting/deling), Contacts-søk og -enkeltlesing, vedlegg på meldinger uten `attachments`, Drive-metadata og navnebytte for filer uten `editable`, Drive-tillatelser, Sheets, Maps, og Googles søkespråk (Gmails `q` registreres,
 * men postkassen filtreres ikke: hele den skriptede postkassen returneres).
 * Autorisasjonsheaderen er maskert av FakeWorld før leverandøren ser den. Uten `expectOAuth` kan faken bare kreve at den ER til stede. Med `expectOAuth` må hver lesing bære `Bearer <access token>` med et token denne faken selv har utstedt
 * (FakeWorld sammenligner den råe verdien før maskering): refresh-tokenet, en annen verdi eller et token fra før `reset` gir 401. Selve utvekslingen sjekkes i kroppen (klient-id, secret og refresh-token).
 */
export const GOOGLE_OAUTH_HOST = "oauth2.googleapis.com";
export const GOOGLE_GMAIL_HOST = "gmail.googleapis.com";
export const GOOGLE_API_HOST = "www.googleapis.com";
export const GOOGLE_PEOPLE_HOST = "people.googleapis.com";

const GMAIL_MESSAGES_PATH = "/gmail/v1/users/me/messages";
const GMAIL_MESSAGE_PATH = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/;
const GMAIL_ATTACHMENT_PATH = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/;
const CALENDAR_EVENTS_PATH = "/calendar/v3/calendars/primary/events";
const PEOPLE_CONNECTIONS_PATH = "/v1/people/me/connections";
const DRIVE_FILES_PATH = "/drive/v3/files";
const DRIVE_FILE_PATH = /^\/drive\/v3\/files\/([^/]+?)(\/export)?$/;
const DRIVE_QUERY = /^(?:'([^']+)' in parents and )?trashed=false$/;
/** Gmail `internalDate` er millisekunder siden epoch (som streng på wire); en fast verdi gjør svarene deterministiske. */
const DEFAULT_INTERNAL_DATE = 1_767_225_600_000;

export interface FakeGoogleMessage {
  readonly id: string;
  readonly from: string;
  readonly subject: string;
  readonly to?: string;
  readonly date?: string;
  readonly internalDate?: number;
  readonly labelIds?: readonly string[];
  /** Innholdet i text/plain-delen; sendes bare for `format=full`. */
  readonly bodyText?: string;
  readonly attachments?: readonly FakeGoogleAttachment[];
}

export interface FakeGoogleAttachment {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  /** Innholdet som lastes ned (UTF-8). */
  readonly content: string;
}

export interface FakeGoogleContact {
  /** Googles ressursnavn (`people/c<siffer>`). */
  readonly resourceName: string;
  readonly name?: string;
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly organization?: string;
}

export interface FakeGoogleEvent {
  readonly id: string;
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  readonly attendees?: readonly { readonly email: string }[];
  readonly start: { readonly dateTime?: string; readonly date?: string };
  readonly end: { readonly dateTime?: string; readonly date?: string };
  readonly organizer?: { readonly email: string };
  readonly htmlLink?: string;
}

/** Én fil i den skriptede Drive-en. `content` er det `export` (Google-dokumenter) og `alt=media` (rå filer) returnerer. */
export interface FakeDriveFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly modifiedTime: string;
  /** Mappen filen ligger i. */
  readonly parentId: string;
  readonly content: string;
  /** KUN filer merket slik svarer på metadata-lesing og navnebytte (se filhodet). Uten flagget er begge uhåndtert: 404 og uventet utgående trafikk. */
  readonly editable?: boolean;
}

export type FakeDriveOp = "metadata" | "rename";

/** Én metadata-lesing eller ett navnebytte mot en `editable`-fil, i ankomstrekkefølge (også de et manus avviste). */
export interface FakeDriveCall {
  readonly seq: number;
  readonly op: FakeDriveOp;
  readonly fileId: string;
  /** Kun `rename`: navnet som ble sendt. */
  readonly name?: string;
}

const MAX_HOLD_MS = 60_000;

/**
 * Hva token-endepunktet godtar. Uten en forventning godtas enhver ikke-tom trippel; med en avvises alt annet som `invalid_grant`/`invalid_client`.
 * `refreshToken` kan være flere verdier (en connector per refresh token: e-post og kalender har hver sin referanse).
 */
export interface GoogleOAuthExpectation {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string | readonly string[];
}

const json = (status: number, body: unknown): WorldResponse => ({ status, body: JSON.stringify(body) });
const apiError = (status: number, message: string): WorldResponse => json(status, { error: { code: status, message } });

export class GoogleFake {
  #mailbox: FakeGoogleMessage[] = [];
  #calendar: FakeGoogleEvent[] = [];
  #contacts: FakeGoogleContact[] = [];
  #drive: FakeDriveFile[] = [];
  #driveScript: Record<FakeDriveOp, Array<number | "ok">> = { metadata: [], rename: [] };
  #renameHoldMs = 0;
  /** Metadata-lesinger og navnebytter mot `editable`-filer. */
  readonly driveCalls: FakeDriveCall[] = [];
  #expected: GoogleOAuthExpectation | undefined;
  /**
   * Access tokens token-endepunktet har utstedt (kun i minnet). En flyt melder dem som kanarier før sluttkontrollen: et access token som havner i en
   * prosesslogg er en lekkasje, og harnessen kjenner verdien bare her.
   */
  readonly issuedAccessTokens: string[] = [];

  /** Antall access tokens token-endepunktet har utstedt (en vellykket utveksling = ett). */
  get accessTokensIssued(): number {
    return this.issuedAccessTokens.length;
  }

  /** Erstatter postkassen (nyeste først, som Gmail lister). */
  setMailbox(...messages: readonly FakeGoogleMessage[]): this {
    this.#mailbox = [...messages];
    return this;
  }

  setCalendar(...events: readonly FakeGoogleEvent[]): this {
    this.#calendar = [...events];
    return this;
  }

  setContacts(...contacts: readonly FakeGoogleContact[]): this {
    this.#contacts = [...contacts];
    return this;
  }

  setDrive(...files: readonly FakeDriveFile[]): this {
    this.#drive = [...files];
    return this;
  }

  /** Filen slik leverandøren har den nå (etter eventuelle navnebytter). */
  driveFile(id: string): FakeDriveFile | undefined {
    return this.#drive.find((f) => f.id === id);
  }

  /** Svarmanus for de neste kallene av denne typen: en statuskode avviser (ingenting endres), `"ok"` slipper gjennom. Tom kø = normalt. */
  scriptDrive(op: FakeDriveOp, ...outcomes: ReadonlyArray<number | "ok">): this {
    this.#driveScript[op] = [...outcomes];
    return this;
  }

  /** Neste navnebytte UTFØRES hos leverandøren, men svaret holdes tilbake i `ms` (én gang): klienten er «midt i kallet» så lenge. */
  holdNextRename(ms: number): this {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_HOLD_MS) throw new Error(`google_hold_out_of_range:${ms}`);
    this.#renameHoldMs = ms;
    return this;
  }

  /** Krever at token-forespørselen bærer nøyaktig disse verdiene (verdiene lagres kun i minnet, aldri i noen logg), og at lesingene etterpå bærer et utstedt access token. */
  expectOAuth(expected: GoogleOAuthExpectation): this {
    this.#expected = expected;
    return this;
  }

  /** Lesingene (ikke token-endepunktet) må bære et utstedt access token når `expectOAuth` er satt. */
  expectedCredential(request: WorldRequest): ExpectedCredential | undefined {
    if (this.#expected === undefined || request.originalHost === GOOGLE_OAUTH_HOST) return undefined;
    return { header: "authorization", values: this.issuedAccessTokens.map((token) => `Bearer ${token}`) };
  }

  reset(): void {
    this.#mailbox = [];
    this.#calendar = [];
    this.#contacts = [];
    this.#drive = [];
    this.#driveScript = { metadata: [], rename: [] };
    this.#renameHoldMs = 0;
    this.driveCalls.length = 0;
    this.#expected = undefined;
    this.issuedAccessTokens.length = 0;
  }

  exchange(request: WorldRequest): WorldResponse {
    const form = new URLSearchParams(request.bodyText);
    const clientId = form.get("client_id") ?? "";
    const clientSecret = form.get("client_secret") ?? "";
    const refreshToken = form.get("refresh_token") ?? "";
    if (form.get("grant_type") !== "refresh_token") return json(400, { error: "unsupported_grant_type", error_description: "sys_fake_google_only_refresh_token" });
    if (clientId === "" || clientSecret === "" || refreshToken === "") return json(400, { error: "invalid_request", error_description: "sys_fake_google_missing_field" });
    const expected = this.#expected;
    if (expected !== undefined) {
      if (clientId !== expected.clientId || clientSecret !== expected.clientSecret) return json(401, { error: "invalid_client", error_description: "sys_fake_google_client_mismatch" });
      const accepted = typeof expected.refreshToken === "string" ? [expected.refreshToken] : expected.refreshToken;
      if (!accepted.includes(refreshToken)) return json(400, { error: "invalid_grant", error_description: "sys_fake_google_refresh_token_mismatch" });
    }
    // Komponert i kjøretid, aldri en leverandørformet verdi: hver utveksling gir en ny, tilfeldig streng.
    const accessToken = `sysat-${randomBytes(12).toString("base64url")}`;
    this.issuedAccessTokens.push(accessToken);
    return json(200, { access_token: accessToken, expires_in: 3600 });
  }

  /** Alle lese-endepunktene krever en autorisasjonsheader (verdien er maskert; en feil verdi leveres hit som manglende, se `expectedCredential`). */
  static unauthorized(request: WorldRequest): WorldResponse | undefined {
    return request.headers["authorization"] === undefined ? apiError(401, "sys_fake_google_missing_authorization") : undefined;
  }

  gmailList(request: WorldRequest): WorldResponse {
    const params = new URLSearchParams(request.query);
    const max = Math.max(1, Number(params.get("maxResults") ?? "100") || 100);
    const token = params.get("pageToken");
    const offset = token === null ? 0 : Number(/^sysp-(\d+)$/.exec(token)?.[1] ?? Number.NaN);
    if (!Number.isFinite(offset)) return apiError(400, "sys_fake_google_bad_page_token");
    const page = this.#mailbox.slice(offset, offset + max);
    const next = offset + max < this.#mailbox.length ? `sysp-${offset + max}` : undefined;
    return json(200, { messages: page.map((m) => ({ id: m.id })), ...(next !== undefined ? { nextPageToken: next } : {}) });
  }

  gmailGet(request: WorldRequest, id: string): WorldResponse {
    const index = this.#mailbox.findIndex((m) => m.id === id);
    const message = this.#mailbox[index];
    if (message === undefined) return apiError(404, "Requested entity was not found.");
    const params = new URLSearchParams(request.query);
    const format = params.get("format") ?? "full";
    const wanted = new Set(params.getAll("metadataHeaders").map((h) => h.toLowerCase()));
    const rows: [string, string | undefined][] = [["From", message.from], ["To", message.to], ["Subject", message.subject], ["Date", message.date]];
    const headers = rows.flatMap(([name, value]) => (value !== undefined && (format !== "metadata" || wanted.has(name.toLowerCase())) ? [{ name, value }] : []));
    const text = message.bodyText === undefined ? undefined : { mimeType: "text/plain", body: { size: message.bodyText.length, data: Buffer.from(message.bodyText, "utf8").toString("base64url") } };
    const files = (message.attachments ?? []).map((a) => ({ mimeType: a.mimeType, filename: a.filename, body: { attachmentId: a.id, size: Buffer.byteLength(a.content, "utf8") } }));
    const body = files.length === 0 ? (text ?? {}) : { mimeType: "multipart/mixed", parts: [...(text ? [text] : []), ...files] };
    return json(200, {
      id: message.id,
      threadId: message.id,
      labelIds: message.labelIds ?? [],
      internalDate: String(message.internalDate ?? DEFAULT_INTERNAL_DATE - index * 60_000),
      payload: { headers, ...(format === "full" ? body : {}) }
    });
  }

  /** `undefined` = ikke modellert (meldingen har ingen vedlegg): uhåndtert, som før. */
  gmailAttachment(id: string, attachmentId: string): WorldResponse | undefined {
    const files = this.#mailbox.find((m) => m.id === id)?.attachments;
    if (files === undefined || files.length === 0) return undefined;
    const file = files.find((a) => a.id === attachmentId);
    if (file === undefined) return apiError(404, "Requested entity was not found.");
    const data = Buffer.from(file.content, "utf8");
    return json(200, { attachmentId, size: data.length, data: data.toString("base64url") });
  }

  peopleConnections(request: WorldRequest): WorldResponse {
    const params = new URLSearchParams(request.query);
    if ((params.get("personFields") ?? "") === "") return apiError(400, "sys_fake_google_missing_person_fields");
    const max = Math.max(1, Number(params.get("pageSize") ?? "100") || 100);
    const token = params.get("pageToken");
    const offset = token === null ? 0 : Number(/^sysp-(\d+)$/.exec(token)?.[1] ?? Number.NaN);
    if (!Number.isFinite(offset)) return apiError(400, "sys_fake_google_bad_page_token");
    const page = this.#contacts.slice(offset, offset + max).map((c) => ({
      resourceName: c.resourceName,
      etag: `%Sys-${c.resourceName.slice("people/".length)}`,
      ...(c.name !== undefined ? { names: [{ displayName: c.name }] } : {}),
      ...(c.emails !== undefined ? { emailAddresses: c.emails.map((value) => ({ value })) } : {}),
      ...(c.phones !== undefined ? { phoneNumbers: c.phones.map((value) => ({ value })) } : {}),
      ...(c.organization !== undefined ? { organizations: [{ name: c.organization }] } : {})
    }));
    const next = offset + max < this.#contacts.length ? `sysp-${offset + max}` : undefined;
    return json(200, { connections: page, ...(next !== undefined ? { nextPageToken: next } : {}) });
  }

  driveList(request: WorldRequest): WorldResponse {
    const params = new URLSearchParams(request.query);
    const match = DRIVE_QUERY.exec(params.get("q") ?? "");
    if (match === null) return apiError(400, "sys_fake_google_drive_query_not_modelled");
    const folder = match[1];
    const max = Math.max(1, Number(params.get("pageSize") ?? "100") || 100);
    const token = params.get("pageToken");
    const offset = token === null ? 0 : Number(/^sysp-(\d+)$/.exec(token)?.[1] ?? Number.NaN);
    if (!Number.isFinite(offset)) return apiError(400, "sys_fake_google_bad_page_token");
    const all = folder === undefined ? this.#drive : this.#drive.filter((f) => f.parentId === folder);
    const files = all.slice(offset, offset + max).map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime, size: String(Buffer.byteLength(f.content, "utf8")) }));
    const next = offset + max < all.length ? `sysp-${offset + max}` : undefined;
    return json(200, { files, ...(next !== undefined ? { nextPageToken: next } : {}) });
  }

  /** `export` (kun Google-egne dokumenttyper) eller `alt=media` (kun andre filer): feil kombinasjon er en 400, ikke en gjetning om hva Google gjør. */
  driveRead(request: WorldRequest, id: string, exported: boolean): WorldResponse {
    const file = this.#drive.find((f) => f.id === id);
    if (file === undefined) return apiError(404, "sys_fake_google_drive_file_not_found");
    const params = new URLSearchParams(request.query);
    const native = file.mimeType.startsWith("application/vnd.google-apps.");
    const mime = exported ? params.get("mimeType") : file.mimeType;
    if (mime === null || exported !== native) return apiError(400, "sys_fake_google_drive_read_not_modelled");
    return { status: 200, headers: { "content-type": mime }, body: file.content };
  }

  /** Målet for en metadata-lesing eller et navnebytte: kun `editable`-filer; alt annet (også `alt=media` og `/export`) går til de vanlige veiene. */
  editableTarget(request: WorldRequest): FakeDriveFile | undefined {
    if (request.method !== "GET" && request.method !== "PATCH") return undefined;
    const match = DRIVE_FILE_PATH.exec(request.path);
    if (match === null || match[2] !== undefined || new URLSearchParams(request.query).get("alt") === "media") return undefined;
    const file = this.driveFile(decodeURIComponent(match[1] as string));
    return file?.editable === true ? file : undefined;
  }

  driveMetadata(request: WorldRequest, file: FakeDriveFile): WorldResponse {
    this.driveCalls.push({ seq: request.seq, op: "metadata", fileId: file.id });
    const queued = this.#driveScript.metadata.shift();
    if (typeof queued === "number") return apiError(queued, "sys_fake_google_drive_scripted_failure");
    if ((new URLSearchParams(request.query).get("fields") ?? "") === "") return apiError(400, "sys_fake_google_drive_missing_fields");
    return json(200, {
      id: file.id, name: file.name, mimeType: file.mimeType, trashed: false, parents: [file.parentId], headRevisionId: "sys-rev-1", modifiedTime: file.modifiedTime,
      explicitlyTrashed: false, capabilities: { canTrash: true, canUntrash: true }
    });
  }

  driveRename(request: WorldRequest, file: FakeDriveFile): WorldResponse {
    const name = (request.json as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || name === "") return apiError(400, "sys_fake_google_drive_rename_needs_name");
    this.driveCalls.push({ seq: request.seq, op: "rename", fileId: file.id, name });
    const queued = this.#driveScript.rename.shift();
    if (typeof queued === "number") return apiError(queued, "sys_fake_google_drive_scripted_failure");
    this.#drive = this.#drive.map((f) => (f.id === file.id ? { ...f, name } : f));
    const delayMs = this.#renameHoldMs;
    this.#renameHoldMs = 0;
    return { ...json(200, { id: file.id, name }), ...(delayMs > 0 ? { delayMs } : {}) };
  }

  calendarList(request: WorldRequest): WorldResponse {
    const params = new URLSearchParams(request.query);
    const max = Math.max(1, Number(params.get("maxResults") ?? "250") || 250);
    const token = params.get("pageToken");
    const offset = token === null ? 0 : Number(/^sysp-(\d+)$/.exec(token)?.[1] ?? Number.NaN);
    if (!Number.isFinite(offset)) return apiError(400, "sys_fake_google_bad_page_token");
    const page = this.#calendar.slice(offset, offset + max);
    const next = offset + max < this.#calendar.length ? `sysp-${offset + max}` : undefined;
    return json(200, { items: page, ...(next !== undefined ? { nextPageToken: next } : {}) });
  }
}

/** `register(world)` for Google: returnerer styringsflaten (`setMailbox`, `setCalendar`, `setContacts`, `setDrive`, `scriptDrive`, `holdNextRename`, `expectOAuth`). */
export function registerGoogle(world: FakeWorld): GoogleFake {
  const fake = new GoogleFake();
  const vendor: Vendor = {
    id: "google",
    hosts: [GOOGLE_OAUTH_HOST, GOOGLE_GMAIL_HOST, GOOGLE_API_HOST, GOOGLE_PEOPLE_HOST],
    pathPrefixes: [],
    expectedCredential: (request) => fake.expectedCredential(request),
    handle(request) {
      if (request.originalHost === GOOGLE_OAUTH_HOST) return request.method === "POST" && request.path === "/token" ? fake.exchange(request) : undefined;
      const editable = request.originalHost === GOOGLE_API_HOST ? fake.editableTarget(request) : undefined;
      if (editable !== undefined) return GoogleFake.unauthorized(request) ?? (request.method === "PATCH" ? fake.driveRename(request, editable) : fake.driveMetadata(request, editable));
      // Alt annet enn lesing (send, insert, patch, delete) er ikke modellert: uhåndtert, 404 og uventet utgående trafikk.
      if (request.method !== "GET") return undefined;
      if (request.originalHost === GOOGLE_GMAIL_HOST) {
        if (request.path === GMAIL_MESSAGES_PATH) return GoogleFake.unauthorized(request) ?? fake.gmailList(request);
        const file = GMAIL_ATTACHMENT_PATH.exec(request.path);
        if (file !== null) {
          const found = fake.gmailAttachment(decodeURIComponent(file[1] as string), decodeURIComponent(file[2] as string));
          return found === undefined ? undefined : (GoogleFake.unauthorized(request) ?? found);
        }
        const id = GMAIL_MESSAGE_PATH.exec(request.path)?.[1];
        return id === undefined ? undefined : (GoogleFake.unauthorized(request) ?? fake.gmailGet(request, decodeURIComponent(id)));
      }
      if (request.originalHost === GOOGLE_API_HOST) {
        if (request.path === CALENDAR_EVENTS_PATH) return GoogleFake.unauthorized(request) ?? fake.calendarList(request);
        if (request.path === DRIVE_FILES_PATH) return GoogleFake.unauthorized(request) ?? fake.driveList(request);
        const file = DRIVE_FILE_PATH.exec(request.path);
        // Uten `editable` er kun innholdslesing modellert: en metadata-GET (verken `/export` eller `alt=media`) er uventet utgående trafikk som alt annet umodellert.
        if (file !== null && (file[2] !== undefined || new URLSearchParams(request.query).get("alt") === "media")) {
          return GoogleFake.unauthorized(request) ?? fake.driveRead(request, decodeURIComponent(file[1] as string), file[2] !== undefined);
        }
        return undefined;
      }
      if (request.originalHost === GOOGLE_PEOPLE_HOST && request.path === PEOPLE_CONNECTIONS_PATH) return GoogleFake.unauthorized(request) ?? fake.peopleConnections(request);
      return undefined;
    }
  };
  world.addVendor(vendor);
  return fake;
}
