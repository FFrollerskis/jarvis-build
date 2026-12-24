#!/usr/bin/env node
import { lookup } from "node:dns/promises";
import http from "node:http";
import net, { BlockList, isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFile } from "./lib/config.mjs";
import { CancelToken } from "./lib/errors.mjs";
import { createLogger } from "./lib/log.mjs";
import { forwardToRelay, inspectRelayRequest, isModelVendorHost, replyRelayError } from "./lib/model-relay.mjs";
import { MODEL_RELAY_HOST } from "./lib/spec.mjs";
import { DEFAULT_MAX_CLIENT_HELLO_BYTES, inspectClientHello } from "./lib/tls-hello.mjs";

/**
 * WP-C1 (D-32 port 9, Q-46 punkt 4): egress-proxy for jobb-containere. Jobbnettverket er `docker network create --internal`;
 * containerne når KUN denne proxyen (på nettverkets gateway-adresse) og proxyen slipper kun gjennom en eksplisitt allowlist.
 *
 *   - KUN `CONNECT host:port` (HTTPS-tunneler). Vanlig HTTP-videresending finnes ikke: alt annet svarer 405. ENESTE unntak (WP-SECFIX7, kun med rot-seksjonen `model_relay`): `POST` til nøyaktig
 *     `http://jarvis-model-relay.internal/v1/messages` (+`?beta=true`) og `/relay/health`, videresendt til `127.0.0.1` med nytt header-sett (se `lib/model-relay.mjs`). Da nektes også direkte tunnel til leverandørdomenet.
 *   - Allowlist på eksakt `vert:port` (standard KUN api.anthropic.com:443; github.com/api.github.com er bevisst ikke med: klone/push skjer på verten, og de åpne en eksfiltreringsvei, B-M3). Kun DNS-navn - aldri IP-literaler.
 *   - SSRF/DNS-rebinding: proxyen slår opp DNS SELV, krever at ALLE svar er offentlige adresser (loopback/privat/link-local/ULA/CGNAT/
 *     metadata nektes) og kobler til den VALIDERTE IP-en - aldri et nytt oppslag mellom sjekk og tilkobling.
 *   - Kun klienter fra jobbnettverkets CIDR (forsvar i dybden hvis gateway-adressen skulle nås utenfra).
 *   - Grenser: samtidige tilkoblinger (global + per klient), tilkoblings-/idle-tidsavbrudd, maks tunnel-levetid. RÅ tilkoblinger (før CONNECT er lest) har egne grenser: per klient-IP
 *     (`maxRawConnectionsPerClient`, standard 2 x per-klient-tunnelgrensen) og kort header-timeout (5 s), så én klient ikke kan fylle alle plasser med halvsendte forespørsler (B-L1).
 *   - Når en klient forsvinner (RST/lukking) midt i DNS-oppslag eller oppkobling, rives alt vi har åpnet UMIDDELBART - aldri en upstream-socket som henger til idle-tidsavbruddet (B-M1).
 *   - Logger kun vert:port + årsak - aldri innhold (en CONNECT-tunnel er uansett kryptert) og aldri URL-er.
 *   - SECFIX11 N1 (L-1): tunnelen BINDES til CONNECT-navnet. Etter `200` leser proxyen klientens TLS ClientHello FØR noe sendes videre og krever at SNI er NØYAKTIG CONNECT-verten (små bokstaver). Avvist
 *     (tunnelen rives, ingen byte når oppstrøms): manglende SNI, flere navn, ECH, første byte som ikke er et TLS-håndtrykk, hilsen som ikke er komplett innen fristen eller over byte-taket (delt over
 *     flere TCP-segmenter/TLS-records håndteres; bufferen er begrenset). De leste bytene sendes UENDRET videre etter godkjenning. Dette stopper IKKE «domain fronting» (riktig SNI, annen `Host` inne i TLS)
 *     hos en kant som tillater det: det er en kjent, dokumentert grense (PARTIAL); med `model_relay` går modelltrafikken via reléet, og leverandørdomenet har ingen tunnel.
 *     Konsekvens: allowlisten kan bare inneholde TLS-endepunkter (en oppføring for en ikke-TLS-port kan aldri bære trafikk).
 */

const blocked = new BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
]) {
  blocked.addSubnet(net4, prefix, "ipv4");
}
for (const [net6, prefix] of [
  // «::/96» = IPv4-kompatible adresser (::a.b.c.d, utfaset men fortsatt parsbare - f.eks. ::7f00:1), «fec0::/10» = site-local (utfaset), «64:ff9b:1::/48» = lokal NAT64 (RFC 8215).
  // «2001::/23» = hele IETF-protokolltildelingen (Teredo, benchmarking, ORCHID/ORCHIDv2, AMT ...: ingen av dem er en offentlig tjeneste vi skal nå), «3fff::/20» = dokumentasjon (RFC 9637),
  // «5f00::/16» = SRv6 SID-er (RFC 9602). GitHub, Anthropic og de store CDN-ene ligger utenfor disse områdene.
  // IPv4-mappede (::ffff:a.b.c.d), NAT64 (64:ff9b::/96), SIIT-oversatte (::ffff:0:a.b.c.d) og 6to4 (2002::/16) vurderes mot den INNEBYGDE IPv4-adressen i `embeddedIpv4`.
  ["::", 96], ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64], ["2001::", 23], ["64:ff9b:1::", 48], ["3fff::", 20], ["5f00::", 16]
]) {
  blocked.addSubnet(net6, prefix, "ipv6");
}

/**
 * Utvider en IPv6-adresse (gyldig etter `isIP`) til 16 bytes, i ALLE skrivemåter: komprimert (`::`), full, store/små bokstaver, ledende nuller, punktdesimal hale (`::ffff:1.2.3.4`)
 * og sone-id (`%eth0`, fjernes). `null` hvis noe ikke lar seg tolke (da regnes adressen som ikke-offentlig).
 * @param {string} ip @returns {Uint8Array | null}
 */
function ipv6Bytes(ip) {
  let text = ip.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map((part) => (/^[0-9]{1,3}$/.test(part) ? Number(part) : Number.NaN));
    if (octets.length !== 4 || octets.some((n) => !(n >= 0 && n <= 255))) return null;
    text = `${text.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (/** @type {string} */ part) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0] ?? "");
  const rest = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = halves.length === 2 ? [...head, ...Array.from({ length: fill }, () => "0"), ...rest] : head;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i] ?? "";
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 255;
  }
  return bytes;
}

/**
 * Trekker ut innebygd IPv4 fra IPv6-former som bærer en: IPv4-mappet (::ffff:a.b.c.d), NAT64 (64:ff9b::a.b.c.d), SIIT-oversatt (::ffff:0:a.b.c.d) og 6to4 (2002:ab:cd::).
 * Arbeider på BYTENE, ikke på tekst: `64:ff9b::7f00:1` (hex, slik Node og de fleste resolvere skriver den) er SAMME adresse som `64:ff9b::127.0.0.1`.
 * Speiler apps/browser-gateway/src/egress-policy.ts, men uten at skrivemåten kan lure den.
 * @param {Uint8Array} bytes @returns {string | null}
 */
function embeddedIpv4(bytes) {
  const zero = (/** @type {number} */ from, /** @type {number} */ to) => bytes.subarray(from, to).every((b) => b === 0);
  const v4 = (/** @type {number} */ at) => `${bytes[at]}.${bytes[at + 1]}.${bytes[at + 2]}.${bytes[at + 3]}`;
  if (zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return v4(12); // ::ffff:0:0/96
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12)) return v4(12); // 64:ff9b::/96
  if (zero(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) return v4(12); // ::ffff:0:0:0/96
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return v4(2); // 2002::/16
  return null;
}

/** `true` KUN for en offentlig rutbar adresse. Alt ukjent/uparsbart er `false` (fail-closed). */
export function isPublicAddress(ip) {
  if (typeof ip !== "string") return false;
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    const bytes = ipv6Bytes(ip);
    if (bytes === null) return false;
    const embedded = embeddedIpv4(bytes);
    if (embedded !== null) return isPublicAddress(embedded);
    return !blocked.check(ip.includes("%") ? ip.slice(0, ip.indexOf("%")) : ip, "ipv6");
  }
  return !blocked.check(ip, "ipv4");
}

/** Klienten forsvant (RST/lukking) mens vi slo opp eller koblet til - ikke en feil å svare på, bare noe å rydde. */
class ClientGoneError extends Error {
  constructor() {
    super("client_gone");
    this.name = "ClientGoneError";
  }
}

export class EgressDeniedError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.name = "EgressDeniedError";
    this.reason = reason;
  }
}

/**
 * Parser CONNECT-målet (authority-form). Kun `dns.navn:port` aksepteres: ingen brukerinfo, sti, IP-literaler eller IPv6-klammer.
 * @param {string} authority
 * @returns {{ host: string, port: number }}
 */
export function parseConnectTarget(authority) {
  if (typeof authority !== "string" || authority.length === 0 || authority.length > 300) throw new EgressDeniedError("target_invalid");
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.?):([0-9]{1,5})$/.exec(authority);
  if (!m) throw new EgressDeniedError("target_invalid");
  const host = /** @type {string} */ (m[1]).toLowerCase().replace(/\.$/, "");
  const port = Number(m[2]);
  if (port < 1 || port > 65_535 || host.length === 0 || host.includes("..") || /^\d+(?:\.\d+){3}$/.test(host)) throw new EgressDeniedError("target_invalid");
  return { host, port };
}

/** Klient-IP uten IPv4-mapping-prefiks. */
function clientAddress(socket) {
  const addr = socket.remoteAddress ?? "";
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

export class EgressProxy {
  /**
   * @param {{
   *   allow: readonly string[],
   *   allowedClientCidrs: ReadonlyArray<{ network: string, prefix: number }>,
   *   resolve?: (host: string) => Promise<string[]>,
   *   connect?: (ip: string, port: number) => net.Socket,
   *   maxConnections?: number, maxConnectionsPerClient?: number, maxRawConnectionsPerClient?: number,
   *   idleTimeoutMs?: number, connectTimeoutMs?: number, maxTunnelMs?: number,
   *   headersTimeoutMs?: number, requestTimeoutMs?: number, timeoutCheckIntervalMs?: number,
   *   helloTimeoutMs?: number, maxClientHelloBytes?: number,
   *   onEvent?: (event: { event: string, host?: string, port?: number, reason?: string, client?: string }) => void,
   *   modelRelay?: { upstreamPort: number, maxBodyBytes: number }
   * }} options
   */
  constructor(options) {
    /** WP-SECFIX7: utelatt = proxyen er CONNECT-only som før. Satt = i tillegg den smale videresendingen til modellreléet, og direkte tunnel til leverandøren nektes. */
    this.modelRelay = options.modelRelay;
    /** Sokler som har fått sin ENE videresendte forespørsel (ingen pipelining). */
    this.relaySockets = new WeakSet();
    this.allow = new Set(options.allow.map((e) => e.toLowerCase()));
    this.clients = new BlockList();
    for (const c of options.allowedClientCidrs) this.clients.addSubnet(c.network, c.prefix, "ipv4");
    this.resolveHost = options.resolve ?? (async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address));
    this.dial = options.connect ?? ((ip, port) => net.connect({ host: ip, port }));
    this.maxConnections = options.maxConnections ?? 64;
    this.maxPerClient = options.maxConnectionsPerClient ?? 16;
    /** B-L1: rå TCP-tilkoblinger per klient-IP (inkluderer tunneler og halvsendte forespørsler). Én klient kan aldri fylle `server.maxConnections` alene. */
    this.maxRawPerClient = options.maxRawConnectionsPerClient ?? this.maxPerClient * 2;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.maxTunnelMs = options.maxTunnelMs ?? 3_600_000;
    // B-L1: en CONNECT-forespørsel fra jobbnettet kommer i ett pust. Header-blokken skal være ferdig på sekunder, ikke 15 s; Node sjekker tidsavbruddene bare ved `connectionsCheckingInterval`.
    this.headersTimeoutMs = options.headersTimeoutMs ?? 5_000;
    this.requestTimeoutMs = Math.max(options.requestTimeoutMs ?? 10_000, this.headersTimeoutMs);
    this.timeoutCheckIntervalMs = options.timeoutCheckIntervalMs ?? 1_000;
    /** N1: fristen for en KOMPLETT ClientHello etter at `200` er sendt, og byte-taket for hele hilsenen. */
    this.helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
    this.maxClientHelloBytes = options.maxClientHelloBytes ?? DEFAULT_MAX_CLIENT_HELLO_BYTES;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.active = 0;
    /** @type {Map<string, number>} */
    this.perClient = new Map();
    /** @type {Map<string, number>} rå tilkoblinger per klient-IP (B-L1) */
    this.rawPerClient = new Map();
    this.lastRawDeniedEventAt = 0;
    /** @type {http.Server | undefined} */
    this.server = undefined;
    /** Alle åpne sockets (klientsiden av tunneler): `server.close()` venter ellers på dem for alltid ved avslutning. */
    /** @type {Set<net.Socket>} */
    this.sockets = new Set();
  }

  /**
   * Validerer mål og returnerer de VALIDERTE adressene (alle offentlige). Kaster `EgressDeniedError`.
   * @param {string} host @param {number} port
   */
  async validate(host, port) {
    // WP-SECFIX7 (M2): med modellrelé gis aldri direkte tunnel til leverandøren (uansett `allow`), og relénavnet har ingen tunnel (det finnes bare som videresending).
    if (this.modelRelay !== undefined) {
      if (host === MODEL_RELAY_HOST) throw new EgressDeniedError("relay_host_connect_refused");
      if (isModelVendorHost(host)) throw new EgressDeniedError("model_vendor_direct_refused");
    }
    if (!this.allow.has(`${host}:${port}`)) throw new EgressDeniedError("not_allowlisted");
    /** @type {string[]} */
    let addresses;
    try {
      addresses = await this.resolveHost(host);
    } catch {
      throw new EgressDeniedError("dns_failure");
    }
    if (!Array.isArray(addresses) || addresses.length === 0) throw new EgressDeniedError("dns_empty");
    // Én privat adresse i svaret avviser HELE målet (rebinding/blandede svar).
    if (addresses.some((a) => !isPublicAddress(a))) throw new EgressDeniedError("resolves_to_private_address");
    return addresses;
  }

  /**
   * @param {string[]} addresses @param {number} port
   * @param {CancelToken} [gone] avbrytes når klienten forsvinner: en oppkobling som pågår rives umiddelbart, og ingen flere adresser prøves (B-M1)
   * @returns {Promise<net.Socket>}
   */
  async connectValidated(addresses, port, gone) {
    let lastError;
    for (const ip of addresses) {
      if (gone?.cancelled) throw new ClientGoneError();
      try {
        return await new Promise((resolveConn, rejectConn) => {
          const socket = this.dial(ip, port);
          const unsubscribe = gone ? gone.onCancel(() => socket.destroy(new ClientGoneError())) : () => undefined;
          const settle = () => { clearTimeout(timer); unsubscribe(); };
          const timer = setTimeout(() => socket.destroy(new Error("connect_timeout")), this.connectTimeoutMs);
          socket.once("connect", () => { settle(); resolveConn(socket); });
          socket.once("error", (error) => { settle(); rejectConn(error); });
        });
      } catch (error) {
        lastError = error;
        if (gone?.cancelled) break;
      }
    }
    if (gone?.cancelled) throw new ClientGoneError();
    throw lastError instanceof Error ? lastError : new Error("connect_failed");
  }

  /**
   * Reserverer én av de delte plassene (tunneler og videresendinger). `undefined` = fullt. Den returnerte funksjonen frigir (idempotent).
   * @param {string} client
   * @returns {(() => void) | undefined}
   */
  reserveSlot(client) {
    const used = this.perClient.get(client) ?? 0;
    if (this.active >= this.maxConnections || used >= this.maxPerClient) return undefined;
    this.active += 1;
    this.perClient.set(client, used + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const left = (this.perClient.get(client) ?? 1) - 1;
      if (left <= 0) this.perClient.delete(client);
      else this.perClient.set(client, left);
    };
  }

  /**
   * WP-SECFIX7 (M2/M4): en ikke-CONNECT-forespørsel når modellreléet er satt opp. Kun den smale videresendingen i `lib/model-relay.mjs`; alt annet nektes.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {{ upstreamPort: number, maxBodyBytes: number }} relay
   */
  handleRelay(req, res, relay) {
    const socket = req.socket;
    // Én forespørsel per tilkobling: en pipelinet forespørsel nr. 2 (eller gjenbruk) river tilkoblingen uten å bli behandlet.
    if (this.relaySockets.has(socket)) {
      this.onEvent({ event: "relay_denied", reason: "relay_connection_reused" });
      socket.destroy();
      return;
    }
    this.relaySockets.add(socket);
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    res.on("error", () => res.destroy());
    const client = clientAddress(socket);
    const refuse = (/** @type {number} */ status, /** @type {string} */ reason) => {
      this.onEvent({ event: "relay_denied", reason, client });
      req.resume();
      replyRelayError(res, status, reason);
    };
    if (isIP(client) !== 4 || !this.clients.check(client, "ipv4")) return refuse(403, "relay_client_not_allowed");
    const release = this.reserveSlot(client);
    if (release === undefined) return refuse(503, "relay_too_many_connections");
    res.once("close", release);
    const plan = inspectRelayRequest(req, relay.maxBodyBytes);
    if (!plan.ok) return refuse(plan.status, plan.reason);
    forwardToRelay({
      req, res, plan, upstreamPort: relay.upstreamPort, idleTimeoutMs: this.idleTimeoutMs, maxLifetimeMs: this.maxTunnelMs,
      onEvent: (e) => this.onEvent({ ...e, client })
    });
  }

  /** @param {http.IncomingMessage} req @param {net.Socket} clientSocket @param {Buffer} head */
  async handleConnect(req, clientSocket, head) {
    const reply = (/** @type {number} */ status, /** @type {string} */ text) => {
      clientSocket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    clientSocket.on("error", () => clientSocket.destroy());
    this.sockets.add(clientSocket);
    clientSocket.once("close", () => this.sockets.delete(clientSocket));
    const client = clientAddress(clientSocket);
    if (isIP(client) !== 4 || !this.clients.check(client, "ipv4")) {
      this.onEvent({ event: "connect_denied", reason: "client_not_allowed", client });
      return reply(403, "Forbidden");
    }
    // Plassen reserveres synkront (før første await).
    const release = this.reserveSlot(client);
    if (release === undefined) {
      this.onEvent({ event: "connect_denied", reason: "too_many_connections", client });
      return reply(503, "Busy");
    }
    clientSocket.once("close", release);

    // B-M1: lytteren settes FØR første await. Klienten kan forsvinne (RST/lukking) mens vi slår opp DNS eller kobler til; da må alt vi har åpnet rives umiddelbart. Registrert først ETTER
    // oppkoblingen (som før) ville den aldri fyrt: `close` har da allerede gått, og upstream-socketen hang til idle-tidsavbruddet mens slot-regnskapet (`active`, `perClient`) var frigitt -
    // en jobb kunne dermed omgå `maxConnections` og fylle fd-grensen.
    const gone = new CancelToken();
    /** @type {net.Socket | undefined} */
    let upstream;
    clientSocket.once("close", () => {
      gone.cancel();
      upstream?.destroy();
    });

    let target;
    try {
      target = parseConnectTarget(req.url ?? "");
      const addresses = await this.validate(target.host, target.port);
      if (clientSocket.destroyed) throw new ClientGoneError();
      upstream = await this.connectValidated(addresses, target.port, gone);
      // Oppkoblingen kan ha lyktes i samme øyeblikk klienten forsvant (`close` er ikke nødvendigvis levert ennå): riv og frigi.
      if (clientSocket.destroyed) {
        upstream.destroy();
        throw new ClientGoneError();
      }
      const tunnel = upstream;
      tunnel.on("error", () => tunnel.destroy());
      tunnel.once("close", () => clientSocket.destroy());
      tunnel.setTimeout(this.idleTimeoutMs, () => tunnel.destroy());
      clientSocket.setTimeout(this.idleTimeoutMs, () => clientSocket.destroy());
      const lifetime = setTimeout(() => { clientSocket.destroy(); tunnel.destroy(); }, this.maxTunnelMs);
      lifetime.unref();
      clientSocket.once("close", () => clearTimeout(lifetime));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      // N1: ingenting sendes oppstrøms før ClientHello er lest og SNI er bundet til CONNECT-navnet. Fra nå av finnes det ingen HTTP-svar å gi: avvisning = riv tunnelen.
      this.bindTunnelToHello({ clientSocket, tunnel, head, host: target.host, port: target.port, client });
    } catch (error) {
      release();
      if (error instanceof ClientGoneError || clientSocket.destroyed) {
        upstream?.destroy();
        this.onEvent({ event: "connect_aborted", reason: "client_gone", ...(target ? { host: target.host, port: target.port } : {}), client });
        return; // ingen å svare
      }
      if (error instanceof EgressDeniedError) {
        this.onEvent({ event: "connect_denied", reason: error.reason, ...(target ? { host: target.host, port: target.port } : {}), client });
        return reply(error.reason === "target_invalid" ? 400 : 403, error.reason === "target_invalid" ? "Bad Request" : "Forbidden");
      }
      this.onEvent({ event: "connect_failed", reason: "upstream_unreachable", ...(target ? { host: target.host, port: target.port } : {}), client });
      return reply(502, "Bad Gateway");
    }
  }

  /**
   * N1: leser klientens ClientHello (delt over TCP-segmenter og TLS-records), krever SNI == CONNECT-vert, og kobler FØRST DA klient og tunnel sammen.
   * Hendelsesdrevet (ingen `await` som kan kaste etter at `200` er sendt). Alt avvist = begge sokler rives; ingen byte når oppstrøms.
   * @param {{ clientSocket: net.Socket, tunnel: net.Socket, head: Buffer, host: string, port: number, client: string }} p
   */
  bindTunnelToHello(p) {
    const { clientSocket, tunnel, host, port, client } = p;
    let received = Buffer.from(p.head);
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const stop = () => {
      settled = true;
      clearTimeout(timer);
      clientSocket.off("data", onData);
    };
    const deny = (/** @type {string} */ reason) => {
      if (settled) return;
      stop();
      this.onEvent({ event: "connect_denied", reason, host, port, client });
      received = Buffer.alloc(0);
      clientSocket.destroy();
      tunnel.destroy();
    };
    const evaluate = () => {
      const verdict = inspectClientHello(received, { maxBytes: this.maxClientHelloBytes });
      if (verdict.state === "need_more") return;
      if (verdict.state === "reject") return deny(verdict.reason);
      if (verdict.sni !== host) return deny("sni_mismatch"); // eksakt, små bokstaver: `host` er allerede normalisert av parseConnectTarget
      stop();
      clientSocket.pause();
      this.onEvent({ event: "connect_allowed", host, port, client });
      tunnel.write(received); // nøyaktig de leste bytene (hilsenen og evt. byte etter den), uendret
      received = Buffer.alloc(0);
      tunnel.pipe(clientSocket);
      clientSocket.pipe(tunnel);
    };
    function onData(/** @type {Buffer} */ chunk) {
      if (settled) return;
      received = received.length === 0 ? Buffer.from(chunk) : Buffer.concat([received, chunk]);
      evaluate();
    }
    timer = setTimeout(() => deny("client_hello_timeout"), this.helloTimeoutMs);
    timer.unref();
    clientSocket.once("close", () => { settled = true; clearTimeout(timer); received = Buffer.alloc(0); });
    // HTTP-serverens sokler er halvåpne (allowHalfOpen): en klient som lukker sin side før hilsenen er komplett ville ellers latt tunnelen (og plassen) stå til fristen/idle-tidsavbruddet.
    clientSocket.once("end", () => deny("client_hello_incomplete"));
    clientSocket.on("data", onData);
    if (received.length > 0) evaluate();
  }

  /**
   * @param {number} port @param {string} host
   * @returns {Promise<{ port: number }>}
   */
  async start(port, host) {
    if (isIP(host) !== 4 || host === "0.0.0.0") throw new Error("egress_proxy_requires_specific_ipv4_listen_address");
    const server = http.createServer(
      {
        maxHeaderSize: 8 * 1024, requestTimeout: this.requestTimeoutMs, headersTimeout: this.headersTimeoutMs, keepAliveTimeout: 1_000,
        connectionsCheckingInterval: this.timeoutCheckIntervalMs,
        // WP-SECFIX7: aldri den lempelige parseren, uansett `NODE_OPTIONS` - videresendingen avhenger av streng innramming.
        insecureHTTPParser: false
      },
      (req, res) => {
        // WP-SECFIX7: kun med modellrelé satt opp finnes en (smal) videresending. Uten det er oppførselen uendret.
        if (this.modelRelay !== undefined) return void this.handleRelay(req, res, this.modelRelay);
        // Ingen vanlig HTTP-videresending: alt som ikke er CONNECT avvises, uten å logge URL/innhold.
        this.onEvent({ event: "connect_denied", reason: "method_not_allowed" });
        res.writeHead(405, { allow: "CONNECT", connection: "close", "content-length": "0" });
        res.end();
        req.resume();
      }
    );
    server.on("connect", (req, clientSocket, head) => void this.handleConnect(req, /** @type {net.Socket} */ (clientSocket), head));
    server.on("clientError", (_error, socket) => socket.destroy());
    // B-L1: tak på RÅ tilkoblinger per klient-IP, FØR noe er lest. Uten det kunne én jobb holde alle `server.maxConnections` åpne med halvsendte header-blokker (målt: 128 stk ga «closed-without-answer»
    // til en legitim CONNECT fra en annen jobb), mens slot-regnskapet for tunneler (`maxConnections`/`maxConnectionsPerClient`) aldri så dem.
    server.on("connection", (socket) => {
      const client = clientAddress(socket);
      const count = (this.rawPerClient.get(client) ?? 0) + 1;
      if (count > this.maxRawPerClient) {
        const now = Date.now();
        if (now - this.lastRawDeniedEventAt >= 1_000) { // ett varsel i sekundet: en flom skal ikke bli en loggflom
          this.lastRawDeniedEventAt = now;
          this.onEvent({ event: "connect_denied", reason: "too_many_raw_connections", client });
        }
        socket.destroy();
        return;
      }
      this.rawPerClient.set(client, count);
      socket.once("close", () => {
        const left = (this.rawPerClient.get(client) ?? 1) - 1;
        if (left <= 0) this.rawPerClient.delete(client);
        else this.rawPerClient.set(client, left);
      });
    });
    server.maxConnections = this.maxConnections * 2;
    this.server = server;
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(port, host, () => resolveListen(undefined));
    });
    return { port: /** @type {net.AddressInfo} */ (server.address()).port };
  }

  async stop() {
    const server = this.server;
    this.server = undefined;
    for (const socket of [...this.sockets]) socket.destroy();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
    }
  }
}

async function main() {
  const configPath = process.env["JARVIS_JOB_RUNNER_CONFIG"] ?? "/etc/jarvis/job-runner.json";
  const loaded = await loadConfigFile(configPath, { require: ["egress_proxy"] });
  const cfg = /** @type {NonNullable<typeof loaded.egressProxy>} */ (loaded.egressProxy);
  const logger = createLogger({ component: "egress-proxy" });
  const proxy = new EgressProxy({
    allow: cfg.allow, allowedClientCidrs: cfg.allowedClientCidrs,
    maxConnections: cfg.maxConnections, maxConnectionsPerClient: cfg.maxConnectionsPerClient,
    idleTimeoutMs: cfg.idleTimeoutMs, connectTimeoutMs: cfg.connectTimeoutMs, maxTunnelMs: cfg.maxTunnelMs,
    ...(cfg.modelRelay !== undefined ? { modelRelay: cfg.modelRelay } : {}),
    onEvent: (e) => (e.event === "connect_allowed" || e.event === "relay_forwarded" ? logger.info(e.event, { host: e.host, port: e.port }) : logger.warn(e.event, { host: e.host, port: e.port, reason: e.reason }))
  });
  await proxy.start(cfg.listenPort, cfg.listenHost);
  logger.info("egress_proxy_started", { listen: `${cfg.listenHost}:${cfg.listenPort}`, allow_count: cfg.allow.length, model_relay: cfg.modelRelay !== undefined });
  const stop = () => void proxy.stop().then(() => process.exit(0), () => process.exit(1));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(JSON.stringify({ level: "error", component: "egress-proxy", event: "fatal", code: error?.code ?? "fatal", detail: String(error?.message ?? "").slice(0, 200) }));
    process.exit(1);
  });
}
