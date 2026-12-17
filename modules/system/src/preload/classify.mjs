// SYS1a: ren klassifisering for preloaden (`sys-preload.mjs`): ingen sideeffekter, ingen patching, kun funksjoner av argumentene. Skilt ut slik at
// IPv6-formene sandkassen ikke kan kjøre (den har ingen IPv6) likevel er enhetstestet (`test/guard/classify.guard.test.ts`).

import { isIPv6 } from "node:net";

/** Loopback (eller «ingen vert» = localhost): tilkoblinger hit er ikke egress. `0.0.0.0` og `::` er med fordi en tilkobling dit går til denne maskinen. */
export function isLoopbackHost(hostRaw) {
  if (hostRaw === undefined || hostRaw === null || hostRaw === "") return true; // node: connect without a host means localhost
  const h = String(hostRaw).toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "localhost.localdomain" || h === "ip6-localhost") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "::" || h === "0.0.0.0") return true;
  if (h.startsWith("::ffff:")) return isLoopbackHost(h.slice(7));
  return /^127(\.\d{1,3}){3}$/.test(h);
}

/** Alle former for «alle grensesnitt» (IPv4, IPv6 uspesifisert og IPv4-mappet). Rekurserer på `::ffff:` FØRST, så mappede former dømmes som IPv4-adressen. */
export function isUnspecifiedHost(hostRaw) {
  if (hostRaw === undefined || hostRaw === null || hostRaw === "") return true;
  const h = String(hostRaw).toLowerCase().replace(/^\[|\]$/g, "");
  if (h.startsWith("::ffff:")) {
    const rest = h.slice(7);
    // `::ffff:0:0` er den heksadesimale skrivemåten av `::ffff:0.0.0.0`.
    return /^0{1,4}:0{1,4}$/.test(rest) || isUnspecifiedHost(rest);
  }
  if (h === "0.0.0.0") return true;
  // `::`, `::0`, `0::0`, `0:0:0:0:0:0:0:0` og alle andre skrivemåter av den rene nulladressen i IPv6 (kun nuller og kolon, minst ett kolon).
  return isIPv6(h) && /^[0:]+$/.test(h);
}

/** Kopi av et alternativobjekt der getterne er lest ÉN gang og de angitte nøklene er gjort til tekst hvis de er objekter (en `toString` leses ikke to ganger). */
export function snapshotOptions(options, textKeys) {
  const copy = { ...options };
  for (const key of textKeys) {
    if (copy[key] !== null && typeof copy[key] === "object") copy[key] = String(copy[key]);
  }
  return copy;
}

/**
 * Argumentene til `Socket#connect` slik preloaden BÅDE dømmer dem og sender dem videre: ett øyeblikksbilde, tatt én gang. Et alternativobjekt med en
 * getter (eller et `host`-objekt med `toString`) som svarer ulikt andre gang ville ellers blitt dømt som loopback og tilkoblet noe annet. Verdiene i
 * øyeblikksbildet er primitive (`host`, `port`, `path` gjøres til tekst), så det Node leser er nøyaktig det som ble dømt.
 */
export function snapshotConnectArgs(args) {
  const copyOptions = (options) => snapshotOptions(options, ["host", "port", "path"]);
  const first = args[0];
  if (Array.isArray(first)) {
    // Node sender sin egen normaliserte [options, cb]-tuppel (merket med et symbol som må følge med, ellers pakker Node argumentene om en gang til).
    if (first[0] === null || typeof first[0] !== "object") return args;
    const tuple = [...first];
    tuple[0] = copyOptions(first[0]);
    for (const symbol of Object.getOwnPropertySymbols(first)) tuple[symbol] = first[symbol];
    return [tuple, ...args.slice(1)];
  }
  if (first !== null && typeof first === "object") return [copyOptions(first), ...args.slice(1)];
  return args;
}

/** Hva en tilkobling går mot: `{ ipc, path }` (unix/pipe) eller `{ ipc: false, host, port, customLookup }`. Kall med argumentene fra `snapshotConnectArgs`. */
export function connectTarget(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0]; // node passes its own normalised [options, cb] tuple internally
  if (a !== null && typeof a === "object") {
    if (a.path) return { ipc: true, path: a.path };
    return { ipc: false, host: a.host ?? "localhost", port: a.port, customLookup: typeof a.lookup === "function" };
  }
  if (typeof a === "string" && Number.isNaN(Number(a))) return { ipc: true, path: a }; // pipe/unix socket name
  return { ipc: false, host: typeof args[1] === "string" ? args[1] : "localhost", port: a, customLookup: false };
}

/**
 * `dgram.Socket#bind` er en lytting (UDP på alle grensesnitt er like nådd fra nettet som en TCP-tjener): samme regel som `net.Server#listen`.
 * Argumentformene: `bind([port][, address][, callback])` og `bind(options[, callback])` (en usbundet `send`/`connect` binder selv med
 * `bind({ port: 0, exclusive: true }, null)`). Returnerer hva preloaden skal gjøre:
 *   - `{ action: "pass", args }`    loopback (eller en `fd`-binding, som ikke har noen vert): videre med øyeblikksbildet;
 *   - `{ action: "rewrite", args, from, to, port }`  manglende/uspesifisert adresse: skrives om til loopback (`::1` for udp6);
 *   - `{ action: "deny", host, port }`  en ytre adresse.
 */
export function planDgramBind(type, args) {
  const loopback = type === "udp6" ? "::1" : "127.0.0.1";
  const first = args[0];
  if (first !== null && typeof first === "object") {
    const options = snapshotOptions(first, ["address", "port"]);
    const rest = args.slice(1);
    if (options.fd !== undefined) return { action: "pass", args: [options, ...rest] };
    const host = options.address;
    if (isUnspecifiedHost(host)) return { action: "rewrite", from: describeUnspecified(host), to: loopback, port: options.port, args: [{ ...options, address: loopback }, ...rest] };
    if (!isLoopbackHost(host)) return { action: "deny", host: String(host), port: options.port };
    return { action: "pass", args: [options, ...rest] };
  }
  const callback = [...args].reverse().find((value) => typeof value === "function");
  const port = typeof first === "function" ? undefined : first;
  const address = typeof args[1] === "string" ? args[1] : undefined;
  if (isUnspecifiedHost(address)) {
    return { action: "rewrite", from: describeUnspecified(address), to: loopback, port, args: [port ?? 0, loopback, ...(callback === undefined ? [] : [callback])] };
  }
  if (!isLoopbackHost(address)) return { action: "deny", host: String(address), port };
  return { action: "pass", args };
}

function describeUnspecified(host) {
  return host === undefined || host === null || host === "" ? "(unspecified)" : String(host);
}
