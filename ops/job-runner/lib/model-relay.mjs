import http from "node:http";
import { MODEL_RELAY_HOST, MODEL_RELAY_TICKET_PATTERN, MODEL_VENDOR_DOMAIN } from "./spec.mjs";

/**
 * WP-SECFIX7 (M2/M4): den ENE, smale HTTP-videresendingen i egress-proxyen - fra jobb-containeren til modellreléet i worker-prosessen på 127.0.0.1. Alt annet forblir nektet som før.
 *
 * Prinsipper (sikkerhetskritisk):
 *  - kun EKSAKTE absolutte mål (`http://jarvis-model-relay.internal` + én av tre stier), kun `POST`; ingen normalisering, ingen prefiksmatch,
 *  - nøyaktig ett `Host` lik relénavnet; innrammingen er KUN `Content-Length` (nøyaktig ett, rene sifre) - `Transfer-Encoding`, `Trailer`, `Upgrade` og `Expect` nektes, så proxyen og reléet aldri kan lese
 *    ulikt hvor en forespørsel slutter (request smuggling). Forespørselen leses helt inn og bygges opp på NYTT oppstrøms,
 *  - kun billett (`x-api-key` med billettformat) videresendes: en ekte leverandørnøkkel, `authorization`, cookies og alle andre headere når aldri reléet,
 *  - én forespørsel per tilkobling (`Connection: close`; en pipelinet forespørsel nr. 2 river tilkoblingen),
 *  - hverken headerverdier eller kropp logges; kun faste årsakskoder.
 */

/** Eksakte mål (rå request-target) → stien som sendes oppstrøms. Ingenting annet videresendes. */
const TARGETS = Object.freeze({
  [`http://${MODEL_RELAY_HOST}/v1/messages`]: "/v1/messages",
  [`http://${MODEL_RELAY_HOST}/v1/messages?beta=true`]: "/v1/messages?beta=true",
  [`http://${MODEL_RELAY_HOST}/relay/health`]: "/relay/health"
});
/** Valgfrie forespørselshodere som går videre, hver formatsjekket. */
const FORWARDED_REQUEST_HEADERS = Object.freeze([
  Object.freeze({ name: "accept", pattern: /^[A-Za-z0-9*/+.,;= -]{1,200}$/ }),
  Object.freeze({ name: "anthropic-version", pattern: /^\d{4}-\d{2}-\d{2}$/ }),
  Object.freeze({ name: "anthropic-beta", pattern: /^[A-Za-z0-9._,-]{1,1024}$/ })
]);
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const CONTENT_LENGTH = /^(?:0|[1-9][0-9]{0,8})$/;

/** `true` for leverandørdomenet og alle underdomener (`api.anthropic.com` osv.). @param {string} host normalisert (små bokstaver, uten sluttpunktum) */
export function isModelVendorHost(host) {
  return host === MODEL_VENDOR_DOMAIN || host.endsWith(`.${MODEL_VENDOR_DOMAIN}`);
}

/**
 * Avgjør om en (ikke-CONNECT-)forespørsel kan videresendes. Ren funksjon av metode, request-target og RÅ headere.
 *
 * @param {{ method?: string, url?: string, rawHeaders: string[] }} req
 * @param {number} maxBodyBytes
 * @returns {{ ok: true, upstreamPath: string, headers: Record<string, string>, contentLength: number } | { ok: false, status: number, reason: string }}
 */
export function inspectRelayRequest(req, maxBodyBytes) {
  const deny = (/** @type {number} */ status, /** @type {string} */ reason) => ({ ok: /** @type {const} */ (false), status, reason });
  if (req.method !== "POST") return deny(405, "relay_method_not_allowed");
  const target = req.url;
  if (typeof target !== "string" || !Object.hasOwn(TARGETS, target)) return deny(403, "relay_target_not_allowed");
  const upstreamPath = TARGETS[target];

  /** Alle forekomster av hver header (navnet i små bokstaver): duplikater må kunne sees, ikke slås sammen av Node. */
  /** @type {Record<string, string[]>} */
  const seen = Object.create(null);
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = /** @type {string} */ (req.rawHeaders[i]).toLowerCase();
    (seen[name] ??= []).push(/** @type {string} */ (req.rawHeaders[i + 1]));
  }
  const one = (/** @type {string} */ name) => (seen[name]?.length === 1 ? seen[name][0] : undefined);
  const present = (/** @type {string} */ name) => seen[name] !== undefined;

  if (one("host") !== MODEL_RELAY_HOST) return deny(400, "relay_host_header_invalid");
  if (present("transfer-encoding")) return deny(400, "relay_transfer_encoding_refused");
  if (present("trailer")) return deny(400, "relay_trailer_refused");
  if (present("upgrade")) return deny(400, "relay_upgrade_refused");
  if (present("expect")) return deny(417, "relay_expect_refused");
  const declared = one("content-length");
  if (declared === undefined || !CONTENT_LENGTH.test(declared)) return deny(411, "relay_content_length_invalid");
  const contentLength = Number(declared);
  if (contentLength > maxBodyBytes) return deny(413, "relay_body_too_large");
  const ticket = one("x-api-key");
  if (ticket === undefined || !MODEL_RELAY_TICKET_PATTERN.test(ticket)) return deny(401, "relay_ticket_required");
  const contentType = one("content-type");
  if (upstreamPath !== "/relay/health" && (contentType === undefined || !JSON_CONTENT_TYPE.test(contentType))) return deny(415, "relay_content_type_refused");

  /** Et NYTT header-sett: kun dette går oppstrøms. */
  /** @type {Record<string, string>} */
  const headers = { host: MODEL_RELAY_HOST, "x-api-key": ticket, "content-length": String(contentLength), connection: "close" };
  if (contentType !== undefined) headers["content-type"] = "application/json";
  for (const { name, pattern } of FORWARDED_REQUEST_HEADERS) {
    if (!present(name)) continue;
    const value = one(name);
    if (value === undefined || !pattern.test(value)) return deny(400, "relay_header_value_refused");
    headers[name] = value;
  }
  return { ok: true, upstreamPath, headers, contentLength };
}

/** Svarer på en nektet (eller ikke nåbar) forespørsel i samme form som leverandøren bruker for feil, slik at CLI-en gir opp i stedet for å vente. @param {import("node:http").ServerResponse} res @param {number} status @param {string} reason */
export function replyRelayError(res, status, reason) {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify({ type: "error", error: { type: status === 401 ? "authentication_error" : "permission_error", message: `jarvis_relay:${reason}` } }));
  res.writeHead(status, { "content-type": "application/json", "content-length": String(body.length), connection: "close" });
  res.end(body);
}

/**
 * Leser forespørselen helt inn og sender den videre til reléet på `127.0.0.1:<upstreamPort>`; svaret strømmes tilbake (SSE). Reléet nede = 403 (ikke 502: CLI-en ville blitt hengende).
 *
 * @param {{
 *   req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse,
 *   plan: { upstreamPath: string, headers: Record<string, string>, contentLength: number },
 *   upstreamPort: number, idleTimeoutMs: number, maxLifetimeMs: number,
 *   onEvent: (event: { event: string, reason?: string }) => void
 * }} p
 */
export function forwardToRelay(p) {
  const { req, res, plan, onEvent } = p;
  /** @type {Buffer[]} */
  const chunks = [];
  let received = 0;
  /** @type {import("node:http").ClientRequest | undefined} */
  let upstream;
  let finished = false;
  const lifetime = setTimeout(() => { upstream?.destroy(); res.destroy(); }, p.maxLifetimeMs);
  lifetime.unref();
  res.once("close", () => {
    finished = true;
    clearTimeout(lifetime);
    // Klienten gikk før svaret var ferdig: reléet (og leverandørkallet) avbrytes.
    if (!res.writableFinished) upstream?.destroy();
  });

  req.on("data", (/** @type {Buffer} */ chunk) => {
    received += chunk.length;
    // Node leverer høyst `content-length` byte; dette er kun et ekstra stopp hvis den antakelsen ikke holder.
    if (received > plan.contentLength) {
      req.destroy();
      res.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on("error", () => res.destroy());
  req.once("end", () => {
    if (finished || received !== plan.contentLength) return void res.destroy();
    const outgoing = http.request({ host: "127.0.0.1", port: p.upstreamPort, method: "POST", path: plan.upstreamPath, headers: plan.headers, agent: false });
    upstream = outgoing;
    outgoing.setTimeout(p.idleTimeoutMs, () => outgoing.destroy(new Error("relay_idle_timeout")));
    outgoing.on("error", () => {
      if (finished) return;
      onEvent({ event: "relay_failed", reason: "relay_unavailable" });
      replyRelayError(res, 403, "relay_unavailable");
    });
    outgoing.once("response", (incoming) => {
      if (finished) return void incoming.destroy();
      const status = incoming.statusCode ?? 0;
      /** @type {Record<string, string>} */
      const headers = { connection: "close" };
      const contentType = incoming.headers["content-type"];
      if (typeof contentType === "string" && /^[A-Za-z0-9*/+.,;= -]{1,200}$/.test(contentType)) headers["content-type"] = contentType;
      const retryAfter = incoming.headers["retry-after"];
      if (typeof retryAfter === "string" && /^\d{1,6}$/.test(retryAfter)) headers["retry-after"] = retryAfter;
      if (status < 200 || status > 599) {
        incoming.destroy();
        return replyRelayError(res, 403, "relay_bad_response");
      }
      res.writeHead(status, headers);
      res.flushHeaders();
      incoming.on("error", () => res.destroy());
      // En brutt strøm fra reléet må aldri bli et «ferdig» svar: ufullstendig = riv klientens tilkobling.
      incoming.once("close", () => { if (!incoming.complete) res.destroy(); });
      incoming.pipe(res);
      onEvent({ event: "relay_forwarded" });
    });
    outgoing.end(Buffer.concat(chunks));
  });
}
