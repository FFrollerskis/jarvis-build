import type { IncomingMessage, ServerResponse } from "node:http";
import { hasControlOrInvalidUnicode, isSelfServiceRecoveryKind, isStoredId, isValidTenantIdInput, type IdentityContext } from "@jarvis/contracts";
import type { RecoveryService, VerifiedSessionGrant } from "@jarvis/core";

/**
 * WP-MC4b K9 (HF3 MC-4 del b, §4): HTTP-rutene for recovery. DORMANT: uten `deps.recovery` (satt av main.ts KUN med `JARVIS_MC_RECOVERY=on`) finnes ingen av dem (404, identisk med main), og ingen av dem er i den strenge per-IP-grensen (med flagget PÅ er begge det).
 *
 *  - `POST /recovery/request`: uten `Authorization` er kroppen `{ tenant_id, person_id, kind }` (uautentisert; en tapt enhet har ingen sesjon). Med `Authorization: Bearer <grant_token>` er kroppen KUN `{ kind }` og identiteten kommer fra det verifiserte grantet.
 *    `kind` er `lost_device`, `new_passkey` eller `account_recovery` (aldri `succession`: den finnes kun som tjeneste og ops-CLI).
 *  - `POST /recovery/cancel`: uten `Authorization` er kroppen `{ tenant_id, recovery_id, token }` (engangskoden fra varselet); med et grant er den KUN `{ recovery_id }` (subjektets egen sesjon).
 *
 * INGEN KONTO-ORAKEL: hvert velformet svar er det SAMME (`202 { accepted: true }`) uansett utfall (ukjent konto, ingen kontakt, rategrense, åpen recovery fra før, feil token, intern feil) og tar minst `minResponseMs` (tidsforskjellen mellom en rask avvisning og et utsendt varsel er ikke
 * observerbar). Varslingen utføres i bakgrunnen etter at svaret er avgjort. Utfallet er synlig kun for den som eier kontoen: via varselet til eierens kontakt og revisjonen. En misformet kropp er 400 (ingen kontoinformasjon i svaret).
 * Kroppen er liten (maks 2 KB), ukjente nøkler avvises, og identitetsfelt i en autentisert kropp er forbudt (som alle grant-ruter).
 */
export interface RecoveryApiDeps {
  service: Pick<RecoveryService, "request" | "advance" | "cancelWithToken" | "cancelBySubject">;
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
/** Stier som får den strenge per-IP-grensen (som `AUTH_ROUTES`) KUN når rutene finnes. */
export const RECOVERY_STRICT_PATHS: readonly string[] = [RECOVERY_REQUEST_PATH, RECOVERY_CANCEL_PATH];

export const RECOVERY_MIN_RESPONSE_MS = 800;
const MAX_BODY_BYTES = 2048;
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;
const BEARER = /^Bearer ([^\s,]{1,512})$/;
const RECOVERY_ID = /^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNAUTH_REQUEST_KEYS = ["tenant_id", "person_id", "kind"] as const;
const AUTH_REQUEST_KEYS = ["kind"] as const;
const UNAUTH_CANCEL_KEYS = ["tenant_id", "recovery_id", "token"] as const;
const AUTH_CANCEL_KEYS = ["recovery_id"] as const;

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
  if (req.method !== "POST" || (url.pathname !== RECOVERY_REQUEST_PATH && url.pathname !== RECOVERY_CANCEL_PATH)) return false;
  if (rejectQuery(url, h)) return true;
  const started = Date.now();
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
  const isRequest = url.pathname === RECOVERY_REQUEST_PATH;
  const allowedKeys: readonly string[] = isRequest ? (identity === null ? UNAUTH_REQUEST_KEYS : AUTH_REQUEST_KEYS) : (identity === null ? UNAUTH_CANCEL_KEYS : AUTH_CANCEL_KEYS);
  const body = await readObject(h, allowedKeys);
  if (body === null) return true;

  if (isRequest) {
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
      await settle(deps, h, started, async () => {
        const outcome = await deps.service.request({ tenant_id: subject.tenant_id, person_id: subject.person_id, kind, via: "authenticated_session", source: subject.session_id });
        if (outcome.ok) startNotification(deps, h, subject.tenant_id, outcome.recovery_id);
        else h.log({ msg: "recovery_request_not_started", code: outcome.code });
      });
    }
    return true;
  }

  // Avbrudd.
  const recoveryId = body["recovery_id"];
  if (typeof recoveryId !== "string" || !RECOVERY_ID.test(recoveryId)) return malformed(h);
  if (identity === null) {
    const tenantId = body["tenant_id"];
    const token = body["token"];
    if (!isValidTenantIdInput(tenantId) || typeof token !== "string" || token.length > 128 || hasControlOrInvalidUnicode(token)) return malformed(h);
    await settle(deps, h, started, async () => {
      const outcome = await deps.service.cancelWithToken({ tenant_id: tenantId, recovery_id: recoveryId, token });
      h.log({ msg: "recovery_cancel_with_token", cancelled: outcome.ok });
    });
  } else {
    const subject = identity;
    await settle(deps, h, started, async () => {
      const outcome = await deps.service.cancelBySubject({ tenant_id: subject.tenant_id, person_id: subject.person_id }, recoveryId);
      h.log({ msg: "recovery_cancel_by_subject", cancelled: outcome.ok });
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

/** Varslingen (`advance`) i bakgrunnen: svaret venter ikke på nettverket. En feil logges som kode; `tick()` plukker opp en rad som står (`requested`) etter 60 sekunder. */
function startNotification(deps: RecoveryApiDeps, h: RecoveryRouteHelpers, tenantId: string, recoveryId: string): void {
  const task = async (): Promise<void> => {
    try {
      await deps.service.advance(tenantId, recoveryId);
    } catch (err) {
      h.log({ msg: "recovery_notification_failed", error: err instanceof Error ? err.name : "non_error" });
    }
  };
  if (deps.background !== undefined) deps.background(task);
  else void task();
}
