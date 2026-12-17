import type { IncomingMessage, ServerResponse } from "node:http";
import { hasControlOrInvalidUnicode, isSelfServiceRecoveryKind, isStoredId, isValidTenantIdInput, type IdentityContext } from "@jarvis/contracts";
import type { RecoveryContactService, RecoveryService, VerifiedSessionGrant } from "@jarvis/core";
import { stepUpDenial } from "./step-up.ts";

/**
 * WP-MC4b K9 (HF3 MC-4 del b, §4): HTTP-rutene for recovery. DORMANT: uten `deps.recovery` (satt av main.ts KUN med `JARVIS_MC_RECOVERY=on`) finnes ingen av dem (404, identisk med main), og ingen av dem er i den strenge per-IP-grensen (med flagget PÅ er alle det).
 *
 *  - `POST /recovery/request`: uten `Authorization` er kroppen `{ tenant_id, person_id, kind }` (uautentisert; en tapt enhet har ingen sesjon). En uautentisert start NEDGRADERER ALDRI noe: den varsler subjektets kontakt med en bekreftelses- og en avbryt-kode (fiks-runde 1, A-HIGH-1/B-H1).
 *    Med `Authorization: Bearer <grant_token>` er kroppen KUN `{ kind }` og identiteten kommer fra det verifiserte grantet (en autentisert start nedgraderer ved start). `kind` er `lost_device`, `new_passkey` eller `account_recovery` (aldri `succession`: den finnes kun som tjeneste og ops-CLI).
 *    MINSTEKRAV (fiks-runde 2, A-M2; skjerpet av WP-SECFIX6, R11): step-up som for eierens øvrige sensitive handlinger (`stepUpDenial`): sesjonen må være bevist med enhetens signatur (`signed`) fra en kanal der personen selv sitter foran en innrullert enhet (`OWNER_STEP_UP_CHANNELS`), OG enheten grantet
 *    tilhører må være `trusted`; ellers `403 { error: "step_up_required" }` (samme svar for alle årsakene, ingen kontoinformasjon: kalleren har et gyldig grant for sin EGEN konto). Et passivt eller `active` bærer-grant, også på en tapt eller stjålet (`limited`) enhet, kan dermed ikke nedgradere ALLE subjektets enheter;
 *    en person som ikke har en signert enhetsøkt bruker den uautentiserte, kontaktbekreftede veien over.
 *  - `POST /recovery/confirm`: kroppen er `{ tenant_id, recovery_id, token }` (bekreftelseskoden fra varselet til kontaktinnehaveren). Først da skjer `recovery_started` (nedgradering av subjektets enheter).
 *  - `POST /recovery/cancel`: kroppen er `{ tenant_id, recovery_id, token }` (avbryt-koden fra varselet). Det finnes INGEN autentisert avbruddsvei (en `limited` enhets passive grant skal ikke kunne avbryte): koden (uavhengig kanal), operatøren (CLI) og eieren er de ene veiene.
 *  - `POST /recovery/contact/cancel`: kroppen er `{ tenant_id, contact_id, token }` (avbryt-koden den GAMLE kontakten fikk da en kontakt ble byttet): fjerner det ventende byttet.
 *    De tre kode-rutene bruker aldri `Authorization` (koden er beviset; en header ignoreres).
 *
 * INGEN KONTO-ORAKEL: hvert velformet svar er det SAMME (`202 { accepted: true }`) uansett utfall (ukjent konto, ingen kontakt, rategrense, åpen recovery fra før, feil kode, intern feil) og tar minst `minResponseMs` (tidsforskjellen mellom en rask avvisning og et utsendt varsel er ikke
 * observerbar). ALL varsling utføres i bakgrunnen etter at svaret er avgjort: startvarselet (`advance`) OG varslene om en bekreftelse eller et avbrudd (fiks-runde 2, A-L1: ellers ville en treg transport gjort svaret til en RIKTIG kode målbart tregere enn svaret til en gal kode).
 * Utfallet er synlig kun for den som eier kontoen: via varselet til eierens kontakt og revisjonen. En misformet kropp er 400 (ingen kontoinformasjon i svaret).
 * Kroppen er liten (maks 2 KB), ukjente nøkler avvises, og identitetsfelt i en autentisert kropp er forbudt (som alle grant-ruter).
 */
export interface RecoveryApiDeps {
  service: Pick<RecoveryService, "request" | "advance" | "cancelWithToken" | "confirmWithToken" | "deviceTrusted">;
  /** Kontaktbytte-avbruddet (`POST /recovery/contact/cancel`). Uten den finnes ikke ruten (404). */
  contacts?: Pick<RecoveryContactService, "cancelChange"> | undefined;
  /** Minste varighet for et svar fra rutene (ms). Standard 800. Injiserbar for test. */
  minResponseMs?: number | undefined;
  /** Utfører varslingen etter at svaret er avgjort (standard: fire-and-forget; en feil logges kun som kode). Injiserbar for test. */
  background?: ((task: () => Promise<unknown>) => void) | undefined;
  /** Ventefunksjonen for utjevningen (standard `setTimeout`). Injiserbar for test. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface RecoveryRouteHelpers {
  res: ServerResponse;
  /** Leser og parser JSON-kroppen med størrelsesgrense (kaster `HttpError` ved for stor eller ugyldig JSON). */
  readBody(maxBytes: number): Promise<unknown>;
  /** `resolveFromGrant`: identiteten fra et verifisert grant (grantet selv følger kun med når org-sesjoner er på; ruten trenger det ikke). `responded: true` = et svar (429) er allerede sendt. */
  resolveGrant(token: string): Promise<{ ok: true; identity: IdentityContext; grant?: VerifiedSessionGrant } | { ok: false; reason: string; responded?: true }>;
  /** Klientens nøkkel (IP via `clientKey`): hashes sammen med tenanten av tjenesten, aldri lagret eller logget i klartekst. */
  clientKey(): string;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
  /** Logger en kode (aldri en verdi). */
  log(line: Record<string, unknown>): void;
}

export const RECOVERY_REQUEST_PATH = "/recovery/request";
export const RECOVERY_CANCEL_PATH = "/recovery/cancel";
export const RECOVERY_CONFIRM_PATH = "/recovery/confirm";
export const RECOVERY_CONTACT_CANCEL_PATH = "/recovery/contact/cancel";
/** Stier som får den strenge per-IP-grensen (som `AUTH_ROUTES`) KUN når rutene finnes. */
export const RECOVERY_STRICT_PATHS: readonly string[] = [RECOVERY_REQUEST_PATH, RECOVERY_CANCEL_PATH, RECOVERY_CONFIRM_PATH, RECOVERY_CONTACT_CANCEL_PATH];

export const RECOVERY_MIN_RESPONSE_MS = 800;
const MAX_BODY_BYTES = 2048;
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;
const BEARER = /^Bearer ([^\s,]{1,512})$/;
const RECOVERY_ID = /^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNAUTH_REQUEST_KEYS = ["tenant_id", "person_id", "kind"] as const;
const AUTH_REQUEST_KEYS = ["kind"] as const;
const TOKEN_KEYS = ["tenant_id", "recovery_id", "token"] as const;
const CONTACT_CANCEL_KEYS = ["tenant_id", "contact_id", "token"] as const;
const CONTACT_ID = /^rcn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Avviser enhver spørringsparameter (en klient-sendt tenant i URL-en kan aldri styre noe). `true` = avvist og besvart. */
function rejectQuery(url: URL, h: RecoveryRouteHelpers): boolean {
  if ([...url.searchParams.keys()].length === 0) return false;
  h.json(400, { error: "malformed_request", request_id: h.requestId() }, NO_STORE);
  return true;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function handleRecoveryRoute(req: IncomingMessage, url: URL, deps: RecoveryApiDeps, h: RecoveryRouteHelpers): Promise<boolean> {
  if (req.method !== "POST") return false;
  const path = url.pathname;
  const isRequest = path === RECOVERY_REQUEST_PATH;
  const isCancel = path === RECOVERY_CANCEL_PATH;
  const isConfirm = path === RECOVERY_CONFIRM_PATH;
  // Kontaktbytte-avbruddet finnes kun når tjenesten er koblet (uten den er stien uvirksom, identisk med main).
  const isContactCancel = path === RECOVERY_CONTACT_CANCEL_PATH && deps.contacts !== undefined;
  if (!isRequest && !isCancel && !isConfirm && !isContactCancel) return false;
  if (rejectQuery(url, h)) return true;
  const started = Date.now();

  // Kode-rutene (bekreft, avbryt, kontakt-avbryt) bruker ALDRI Authorization: koden i varselet er beviset, og en header ignoreres (en `limited` enhets passive grant kan ikke avbryte eller bekrefte noe).
  if (!isRequest) {
    if (isContactCancel) {
      const body = await readObject(h, CONTACT_CANCEL_KEYS);
      if (body === null) return true;
      const tenantId = body["tenant_id"];
      const contactId = body["contact_id"];
      const token = body["token"];
      if (!isValidTenantIdInput(tenantId) || typeof contactId !== "string" || !CONTACT_ID.test(contactId) || typeof token !== "string" || token.length > 128 || hasControlOrInvalidUnicode(token)) return malformed(h);
      const contacts = deps.contacts;
      await settle(deps, h, started, async () => {
        if (contacts === undefined) return;
        const outcome = await contacts.cancelChange({ tenant_id: tenantId, contact_id: contactId, token });
        h.log({ msg: "recovery_contact_change_cancel", cancelled: outcome.ok });
      });
      return true;
    }
    const body = await readObject(h, TOKEN_KEYS);
    if (body === null) return true;
    const tenantId = body["tenant_id"];
    const recoveryId = body["recovery_id"];
    const token = body["token"];
    if (!isValidTenantIdInput(tenantId) || typeof recoveryId !== "string" || !RECOVERY_ID.test(recoveryId) || typeof token !== "string" || token.length > 128 || hasControlOrInvalidUnicode(token)) return malformed(h);
    // Varslene om utfallet (bekreftet, avbrutt) går i bakgrunnen (`defer`), aldri i svaret (fiks-runde 2, A-L1).
    const defer = (task: () => Promise<unknown>): void => runInBackground(deps, h, "recovery_event_notification_failed", task);
    if (isConfirm) {
      await settle(deps, h, started, async () => {
        const outcome = await deps.service.confirmWithToken({ tenant_id: tenantId, recovery_id: recoveryId, token, defer });
        h.log({ msg: "recovery_confirm_with_token", confirmed: outcome.ok });
      });
    } else {
      await settle(deps, h, started, async () => {
        const outcome = await deps.service.cancelWithToken({ tenant_id: tenantId, recovery_id: recoveryId, token, defer });
        h.log({ msg: "recovery_cancel_with_token", cancelled: outcome.ok });
      });
    }
    return true;
  }

  const header = req.headers.authorization;
  let identity: IdentityContext | null = null;
  if (header !== undefined) {
    // Autentisert vei: grantet MÅ være gyldig (en ugyldig Authorization er aldri en stille uautentisert forespørsel).
    const match = typeof header === "string" ? BEARER.exec(header) : null;
    if (match === null || match[1] === undefined || hasControlOrInvalidUnicode(match[1])) {
      h.json(401, { error: "grant_required", request_id: h.requestId() }, NO_STORE);
      return true;
    }
    const resolved = await h.resolveGrant(match[1]);
    if (!resolved.ok) {
      if (resolved.responded === true) return true;
      h.json(403, { error: "identity_denied", request_id: h.requestId() }, NO_STORE);
      return true;
    }
    identity = resolved.identity;
  }
  const body = await readObject(h, identity === null ? UNAUTH_REQUEST_KEYS : AUTH_REQUEST_KEYS);
  if (body === null) return true;
  const kind = body["kind"];
  if (!isSelfServiceRecoveryKind(kind)) return malformed(h);
  if (identity === null) {
    const tenantId = body["tenant_id"];
    const personId = body["person_id"];
    if (!isValidTenantIdInput(tenantId) || typeof personId !== "string" || !isStoredId(personId) || hasControlOrInvalidUnicode(personId)) return malformed(h);
    await settle(deps, h, started, async () => {
      const outcome = await deps.service.request({ tenant_id: tenantId, person_id: personId, kind, via: "unauthenticated_web", source: h.clientKey() });
      if (outcome.ok) startNotification(deps, h, tenantId, outcome.recovery_id);
      else h.log({ msg: "recovery_request_not_started", code: outcome.code });
    });
  } else {
    const subject = identity;
    // Minstekravet til en autentisert start (fiks-runde 2, A-M2; WP-SECFIX6, R11): step-up (enhetssignert økt fra en eier-kanal) OG en `trusted` enhet. Avvist = 403 `step_up_required` (kalleren er subjektet selv: ingen kontoinformasjon, og en stille 202 ville latt en person i en nødsituasjon tro at recoveryen er startet).
    const gate = await authenticatedStartGate(deps, h, subject);
    if (gate === "denied") return stepUpRequired(h);
    await settle(deps, h, started, async () => {
      if (gate === "error") return;
      const outcome = await deps.service.request({ tenant_id: subject.tenant_id, person_id: subject.person_id, kind, via: "authenticated_session", source: subject.session_id });
      if (outcome.ok) startNotification(deps, h, subject.tenant_id, outcome.recovery_id);
      else h.log({ msg: "recovery_request_not_started", code: outcome.code });
    });
  }
  return true;
}

function malformed(h: RecoveryRouteHelpers): true {
  h.json(400, { error: "malformed_request", request_id: h.requestId() }, NO_STORE);
  return true;
}

/** Kroppen må være et objekt med KUN de tillatte nøklene (ukjente nøkler og manglende nøkler er 400; en klientsendt identitet i en autentisert kropp er en ukjent nøkkel). `null` = avvist og besvart. */
async function readObject(h: RecoveryRouteHelpers, allowedKeys: readonly string[]): Promise<Record<string, unknown> | null> {
  const raw = await h.readBody(MAX_BODY_BYTES);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    malformed(h);
    return null;
  }
  const body = raw as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length !== allowedKeys.length || !keys.every((key) => allowedKeys.includes(key))) {
    malformed(h);
    return null;
  }
  return body;
}

/** Utfører arbeidet, FANGER enhver feil (kun en kode i loggen), venter ut minstetiden og svarer det ene, faste svaret: aldri et orakel for utfallet. */
async function settle(deps: RecoveryApiDeps, h: RecoveryRouteHelpers, started: number, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    h.log({ msg: "recovery_route_failed", error: err instanceof Error ? err.name : "non_error" });
  }
  const wait = (deps.minResponseMs ?? RECOVERY_MIN_RESPONSE_MS) - (Date.now() - started);
  if (wait > 0) await (deps.sleep ?? sleepMs)(wait);
  h.json(202, { accepted: true }, NO_STORE);
}

/** Arbeid i bakgrunnen etter at svaret er avgjort (`deps.background`, ellers fire-and-forget): svaret venter aldri på nettverket. En feil logges som kode (aldri en verdi). */
function runInBackground(deps: RecoveryApiDeps, h: RecoveryRouteHelpers, failureMessage: string, work: () => Promise<unknown>): void {
  const task = async (): Promise<void> => {
    try {
      await work();
    } catch (err) {
      h.log({ msg: failureMessage, error: err instanceof Error ? err.name : "non_error" });
    }
  };
  if (deps.background !== undefined) deps.background(task);
  else void task();
}

/** Varslingen (`advance`) i bakgrunnen. `tick()` plukker opp en rad som står (`requested`) etter 60 sekunder. */
function startNotification(deps: RecoveryApiDeps, h: RecoveryRouteHelpers, tenantId: string, recoveryId: string): void {
  runInBackground(deps, h, "recovery_notification_failed", () => deps.service.advance(tenantId, recoveryId));
}

/**
 * `allowed`: step-up er oppfylt (enhetssignert økt fra en eier-kanal) og enheten er `trusted`. `denied`: svakere sesjon, en kanal som ikke er en eier-kanal eller en enhet som ikke er `trusted` (aldri skilt utad). `error`: oppslaget feilet (en INTERN feil: svares som alle andre med det faste 202-svaret).
 * Kun faste koder i loggen. WP-SECFIX6 (R11): en start nedgraderer ALLE subjektets enheter og krever derfor samme step-up (`stepUpDenial`, samme regel som gatewayen og kontrollflaten) som andre handlinger med samme virkning: et `active` bærer-grant er ikke nok.
 */
async function authenticatedStartGate(deps: RecoveryApiDeps, h: RecoveryRouteHelpers, subject: IdentityContext): Promise<"allowed" | "denied" | "error"> {
  if (stepUpDenial(subject, "recovery_start") !== undefined) {
    h.log({ msg: "recovery_authenticated_start_denied", code: "step_up_required" });
    return "denied";
  }
  try {
    if (await deps.service.deviceTrusted(subject.tenant_id, subject.person_id, subject.device_id)) return "allowed";
  } catch (err) {
    h.log({ msg: "recovery_route_failed", error: err instanceof Error ? err.name : "non_error" });
    return "error";
  }
  h.log({ msg: "recovery_authenticated_start_denied", code: "device_not_trusted" });
  return "denied";
}

function stepUpRequired(h: RecoveryRouteHelpers): true {
  h.json(403, { error: "step_up_required", request_id: h.requestId() }, NO_STORE);
  return true;
}
