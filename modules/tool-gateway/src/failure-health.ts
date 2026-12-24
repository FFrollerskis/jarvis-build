import { NON_ERROR_THROWN } from "./thrown-text.ts";
import { isIndeterminateTransportError, isProvenPreSendTransportError, vendorHttpStatus } from "./transport-errors.ts";
import { UnsafeOutboundParameterError } from "./url-safety.ts";

/**
 * WP-SECFIX12 (R2): hva et feilet kall sier om CONNECTOR-helsen (BO-03). `null` = ingenting, helsen står: leverandøren svarte og avviste selve forespørselen (4xx: ikke funnet, ugyldig, konflikt), eller en utgående
 * parameter ble avvist før sending. Degraderer: auth (401/403), rate limit (429), nettverk/tidsavbrudd, 408, 5xx, et svar som ikke lar seg lese og feil uten lesbar melding.
 * Status leses der feilen bærer den. Ordene i teksten brukes bare når den ikke gjør det, og da som HELE ord («author» er ikke «auth», «generate» er ikke «rate»).
 */
export type FailureHealth = "auth_failed" | "rate_limited" | "unavailable" | null;

/** Innlogging/token-henting feilet med denne statusen (`google_auth_failed_400`, `infisical_login_failed_401`). `drive_auth_error_401` leses av den vanlige `_error_<status>`-regelen. */
const CREDENTIAL_STATUS = /_(?:auth|login|token)_failed_(\d{3})$/;
/** Koder der en avvisning (4xx) gjelder selve credentialen. */
const CREDENTIAL_CODE = /_(?:auth|login|token)_(?:failed|error)_\d{3}$/;
const AUTH_WORDS = /(?<![a-z0-9])(?:401|403|oauth2?|auth|authed|unauthorized|authorized|authentication|authorization|forbidden)(?![a-z0-9])/i;
const RATE_WORDS = /(?<![a-z0-9])(?:429|ratelimit(?:ed)?|rate[ _-]limit(?:ed|ing|s)?|too[ _-]many[ _-]requests)(?![a-z0-9])/i;

/** GitHub kan svare 403 for rate limit: transporten har klassifisert svaret, og da er det ikke et credential-problem. */
function isGithubRateLimit(err: unknown): boolean {
  try {
    const kind = (err as { rateLimitClassification?: unknown } | null | undefined)?.rateLimitClassification;
    return kind === "PRIMARY_RATE_LIMIT" || kind === "SECONDARY_RATE_LIMIT";
  } catch {
    return false;
  }
}

/**
 * Status adapteren selv oppgir for et avslag (`rejectionStatus`): Slack svarer HTTP 200 med en feilkode, og noen avslag skjer uten HTTP-svar. Leses KUN her (helsen) - utfallsklassifiseringen ser bare `httpStatus`.
 */
function declaredRejectionStatus(err: unknown): number | null {
  try {
    const status = (err as { rejectionStatus?: unknown } | null | undefined)?.rejectionStatus;
    return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  } catch {
    return null;
  }
}

function fromStatus(status: number, credentialStep: boolean): FailureHealth {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "auth_failed";
  // Andre 4xx: forespørselen ble avvist (ikke connectoren), unntatt når avvisningen gjelder innloggingen/tokenet.
  if (status >= 400 && status < 500 && status !== 408) return credentialStep ? "auth_failed" : null;
  return "unavailable"; // 408, 5xx, og 2xx/3xx der svaret ikke kunne leses
}

/** `raw` er `thrownMessage(err)` (aldri et nytt kast her: kalleren har allerede lest den). */
export function failureHealth(err: unknown, raw: string): FailureHealth {
  if (raw === NON_ERROR_THROWN) return "unavailable";
  if (isGithubRateLimit(err)) return "rate_limited";
  if (err instanceof UnsafeOutboundParameterError) return null;
  const code = raw.split(":", 1)[0]!;
  const credential = CREDENTIAL_STATUS.exec(code);
  const status = declaredRejectionStatus(err) ?? vendorHttpStatus(err) ?? (credential === null ? null : Number(credential[1]));
  if (status !== null) return fromStatus(status, CREDENTIAL_CODE.test(code));
  if (isIndeterminateTransportError(err) || isProvenPreSendTransportError(err)) return "unavailable";
  if (AUTH_WORDS.test(raw)) return "auth_failed";
  return RATE_WORDS.test(raw) ? "rate_limited" : "unavailable";
}
