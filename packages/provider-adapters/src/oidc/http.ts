import { IdpError } from "./errors.ts";

/**
 * WP-MC1a K2: ALL nettverkstrafikk mot IdP-en (discovery, JWKS, token) går gjennom `requestJson`. Den gjør IdP-en til en BEGRENSET, ubetrodd motpart:
 *   - kun adresser som er tillatt av `EndpointPolicy` (https; vert i allowlisten, som standard kun utsteder-verten; ingen innlogging i URL-en; ingen fragment; http kun mot loopback og kun når testmodus er på);
 *   - `redirect: "error"`: en omdirigering er en feil (ingen SSRF via 3xx, ingen lekkasje av tokenforespørselen til en annen vert);
 *   - tidsavbrudd for HELE forespørselen (headere og kropp), med `AbortController`;
 *   - størrelsesgrense på kroppen (lest strømmende; en for stor kropp avbrytes umiddelbart og leses ikke ferdig);
 *   - svaret må være JSON (`application/json` eller `+json`); alt annet er `idp_response_invalid`;
 *   - FEIL bærer kun en lukket kode: aldri svarkroppen, aldri URL-en, aldri `cause` (tokens og klienthemmeligheter kan ellers lekke inn i logg og revisjon).
 */
export interface EndpointPolicy {
  /** Tillatte verter (host[:port], små bokstaver). */
  allowedHosts: ReadonlySet<string>;
  /** KUN tester: tillat `http` mot loopback (127.0.0.1, localhost, [::1]). */
  allowInsecureLoopback: boolean;
}

export interface HttpLimits {
  timeoutMs: number;
  maxBytes: number;
}

export type FetchLike = typeof fetch;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function hostKey(url: URL): string {
  return url.host.toLowerCase();
}

/** Normaliserer en vert-oppføring (`host` eller `host:port`) på samme måte som `URL.host`. `undefined` = ugyldig. */
export function normalizeHostEntry(entry: string): string | undefined {
  if (!/^[A-Za-z0-9.\-[\]:]+$/.test(entry)) return undefined;
  try {
    const url = new URL(`https://${entry}`);
    return url.username === "" && url.password === "" && url.pathname === "/" && url.host !== "" ? url.host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** `URL` hvis adressen er tillatt for et IdP-endepunkt, ellers `undefined`. */
export function parseEndpointUrl(value: unknown, policy: EndpointPolicy): URL | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  const secure = url.protocol === "https:";
  const loopbackHttp = url.protocol === "http:" && policy.allowInsecureLoopback && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopbackHttp) return undefined;
  if (!policy.allowedHosts.has(hostKey(url))) return undefined;
  return url;
}

export interface JsonResponse {
  status: number;
  json: unknown;
}

function isJsonContentType(header: string | null): boolean {
  if (header === null) return false;
  const type = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "application/json" || type.endsWith("+json");
}

export async function requestJson(
  url: URL,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  limits: HttpLimits,
  fetchImpl: FetchLike
): Promise<JsonResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limits.timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: init.method,
        headers: { accept: "application/json", ...(init.headers ?? {}) },
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: "error",
        signal: controller.signal
      });
    } catch {
      throw new IdpError(timedOut ? "idp_timeout" : "idp_unavailable");
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      controller.abort();
      throw new IdpError("idp_response_too_large");
    }
    let text: string;
    try {
      text = await readLimited(response, limits.maxBytes);
    } catch (err) {
      if (err instanceof IdpError) throw err;
      throw new IdpError(timedOut ? "idp_timeout" : "idp_unavailable");
    }
    if (!isJsonContentType(response.headers.get("content-type"))) {
      // Et feilsvar (4xx/5xx) uten JSON er fortsatt kun «utilgjengelig»; et 2xx-svar uten JSON er en ugyldig respons.
      throw new IdpError(response.status >= 200 && response.status < 300 ? "idp_response_invalid" : "idp_unavailable");
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new IdpError(response.status >= 200 && response.status < 300 ? "idp_response_invalid" : "idp_unavailable");
    }
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new IdpError("idp_response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // en avbrutt lesing kan ikke frigjøres: strømmen er uansett lukket
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}
