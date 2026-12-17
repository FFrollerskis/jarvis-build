// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-SECFIX2 (F4-4 d): hvor nettleseren kan koble til Voice Gateway (WebSocket, port 3020) er en del av innholdssikkerhetspolicyen (`connect-src`) til de statiske sidene. Tidligere `ws://*:3020 wss://*:3020`
// (en HVILKEN SOM HELST vert); nå kun sidens EGEN vert pluss verter eieren selv har satt opp. Aldri jokertegn. Denne filen er ren (ingen I/O) slik at oppførselen kan bevises uten server.
//
// Fiksrunde 1 (F4): kun DNS-navn og IPv4. En IPv6-literal (`[::1]`) er ikke en gyldig vertskilde i `connect-src` (grammatikken har ingen hakeparenteser, så nettleseren ville ignorert oppføringen og blokkert tilkoblingen uten
// en synlig årsak). Den avvises derfor med en tydelig kode; bruk et vertsnavn (`voice.example`) eller en IPv4-adresse.

/** Porten Voice Gateway lytter på som standard (CLAUDE.md regel 5: egen prosess); `voice.html` utleder standardadressen fra sidens vertsnavn og denne porten. */
export const VOICE_GATEWAY_DEFAULT_PORT = 3020;

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^${DNS_LABEL}(?:\\.${DNS_LABEL})*$`);
const PORT = /^[1-9][0-9]{0,4}$/;

/** Et gyldig vertsnavn (DNS-navn eller IPv4): små bokstaver, ingen port, ingen jokertegn, ingen hakeparenteser (IPv6-literaler støttes ikke). `null` hvis ikke. */
export function normalizeGatewayHostname(raw: string): string | null {
  const host = raw.trim().toLowerCase();
  if (host.length === 0 || host.length > 253) return null;
  return HOSTNAME.test(host) ? host : null;
}

/** Vertsnavnet (uten port) fra en `Host`-header, eller `null` når headeren mangler eller ikke er et strengt gyldig vertsnavn (da åpnes ingen gateway-vert utledet fra headeren; en IPv6-literal gir alltid `null`). */
export function hostnameFromHostHeader(hostHeader: string | undefined): string | null {
  if (typeof hostHeader !== "string" || hostHeader.length === 0 || hostHeader.length > 300) return null;
  const value = hostHeader.trim();
  const colon = value.lastIndexOf(":");
  let hostPart = value;
  if (colon >= 0) {
    if (!/^:[0-9]{1,5}$/.test(value.slice(colon))) return null;
    hostPart = value.slice(0, colon);
  }
  return normalizeGatewayHostname(hostPart);
}

export type VoiceGatewayHostsResult =
  | { ok: true; hosts: string[] }
  | { ok: false; code: "voice_gateway_hosts_invalid"; reason?: "ipv6_literal_not_supported" };

const INVALID: VoiceGatewayHostsResult = Object.freeze({ ok: false as const, code: "voice_gateway_hosts_invalid" as const });
const IPV6_NOT_SUPPORTED: VoiceGatewayHostsResult = Object.freeze({ ok: false as const, code: "voice_gateway_hosts_invalid" as const, reason: "ipv6_literal_not_supported" as const });

/**
 * Parser `JARVIS_VOICE_GATEWAY_HOSTS`: en kommadelt liste over EKSAKTE verter der Voice Gateway står (`vert` eller `vert:port`; DNS-navn eller IPv4; standardport 3020). Tom/manglende = ingen ekstra verter. Jokertegn, skjema, sti,
 * brukerinfo, tomme elementer eller ugyldige verdier gir `ok: false` (oppstarten stopper; kun koden vises, aldri verdien). En IPv6-literal (`[::1]`, `[2001:db8::1]:3020`) gir i tillegg `reason: "ipv6_literal_not_supported"`, slik at
 * loggen sier hva som må rettes. Resultatet er normaliserte `vert:port`-oppføringer uten duplikater.
 */
export function parseVoiceGatewayHosts(raw: string | undefined): VoiceGatewayHostsResult {
  if (raw === undefined || raw.trim() === "") return { ok: true, hosts: [] };
  const seen = new Set<string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") return INVALID;
    if (trimmed.startsWith("[")) return trimmed.includes("]") ? IPV6_NOT_SUPPORTED : INVALID;
    let hostPart = trimmed;
    let port = String(VOICE_GATEWAY_DEFAULT_PORT);
    if (trimmed.includes(":")) {
      const colon = trimmed.lastIndexOf(":");
      hostPart = trimmed.slice(0, colon);
      port = trimmed.slice(colon + 1);
      if (!PORT.test(port)) return INVALID;
    }
    const host = normalizeGatewayHostname(hostPart);
    if (host === null || Number(port) > 65535) return INVALID;
    seen.add(`${host}:${port}`);
  }
  return { ok: true, hosts: [...seen] };
}

/**
 * `connect-src`-kildene for Voice Gateway: sidens egen vert (fra `Host`-headeren) på standardporten pluss de konfigurerte vertene, hver som `ws://` og `wss://`. Ingen jokertegn. Ugyldige oppføringer hoppes over (kallerne har allerede validert),
 * så resultatet er alltid trygt å sette rett inn i policyen.
 */
export function voiceGatewayConnectSources(hostHeader: string | undefined, configured: readonly string[] = []): string[] {
  const targets = new Set<string>();
  const own = hostnameFromHostHeader(hostHeader);
  if (own !== null) targets.add(`${own}:${VOICE_GATEWAY_DEFAULT_PORT}`);
  for (const entry of configured) {
    const parsed = parseVoiceGatewayHosts(entry);
    if (parsed.ok) for (const host of parsed.hosts) targets.add(host);
  }
  return [...targets].flatMap((target) => [`ws://${target}`, `wss://${target}`]);
}
