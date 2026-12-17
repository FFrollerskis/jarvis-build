import { isIP } from "node:net";

/**
 * WP-SECFIX10 G1 (F9-2): Origin-kontroll for tale-WebSocket.
 *
 * En vilkaarlig nettside i eierens nettleser kan aapne `ws://<gateway>` (WebSocket har ingen same-origin-regel), og uten kontroll
 * faar den ubeviste lokale STT/TTS-oekter og kan belaste maskinen. Nettleseren setter ALLTID `Origin` paa en WebSocket-oppkobling
 * og siden kan ikke endre den, saa en tillatt-liste paa serveren stopper den. Regel:
 *   - manglende `Origin` TILLATES (native klienter, tester, `ws`-klienter: de er ikke en nettleser som utnyttes av en annen side);
 *   - `Origin` som er ugyldig, `null`, ikke http(s), eller har sti/soek/innlogging AVVISES;
 *   - `Origin` i den konfigurerte listen (`JARVIS_VOICE_ALLOWED_ORIGINS`, eksakte opprinnelser, ingen jokere) TILLATES;
 *   - «sidens egen opprinnelse»: `Origin`-verten er den samme som `Host`-verten (port og protokoll kan avvike: siden bor paa API-porten,
 *     gatewayen paa sin egen) - MEN KUN naar verten er en IP-adresse eller `localhost`. Et vanlig navn som er likt i Origin og Host
 *     bevises ikke av det (DNS-rebinding: en angripers navn peker plutselig paa maskinen), saa det maa staa i den konfigurerte listen.
 * Ingen cookies eller ambient autoritet er involvert: dette er tilgjengelighet/misbruk av lokale ressurser, ikke autoritet.
 */

/** Syntaks for en opprinnelse: protokoll + vert[:port], ingen sti/soek/hash/innlogging/blanke. */
const ORIGIN_SHAPE = /^https?:\/\/[^/?#@\s]+\/?$/i;
const HOST_SHAPE = /^[^/?#@\s]+$/;

function parseOrigin(raw: string): URL | null {
  if (!ORIGIN_SHAPE.test(raw) || raw.includes("*")) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Kommaseparert liste av eksakte opprinnelser (`https://jarvis.example.test`). Ugyldige oppfoeringer og jokere droppes. */
export function parseAllowedOrigins(raw: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (entry.length === 0) continue;
    const url = parseOrigin(entry);
    if (url !== null) {
      out.add(url.origin);
    }
  }
  return out;
}

function hostnameOfHostHeader(host: string | undefined): string | null {
  if (host === undefined || !HOST_SHAPE.test(host)) {
    return null;
  }
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

/** IP-adresse (v4, eller v6 i hakeparenteser slik URL gir den) eller `localhost`: en vert Origin/Host-likhet faktisk sier noe om. */
function isSelfEvidentHost(hostname: string): boolean {
  if (hostname === "localhost") {
    return true;
  }
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return isIP(bare) !== 0;
}

export function isOriginAllowed(origin: string | undefined, hostHeader: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (origin === undefined) {
    return true;
  }
  const url = parseOrigin(origin);
  if (url === null) {
    return false;
  }
  if (allowed.has(url.origin)) {
    return true;
  }
  const hostName = hostnameOfHostHeader(hostHeader);
  return hostName !== null && hostName === url.hostname && isSelfEvidentHost(hostName);
}
