import net from "node:net";
import tls from "node:tls";

/**
 * SECFIX11 (test): bygger TLS ClientHello-bytes for parser- og proxytestene, og fanger en ekte Node-klients hilsen mot en lokal loopback-sokkel
 * (ingenting forlater maskinen). Byggeren er bevisst enkel og streng; ugyldige varianter lages ved å overstyre enkeltfelt.
 * Verdiene (utvidelsestyper osv.) følger RFC 8446/6066/9849 slik de er kjent; de er `NOT VERIFIED` mot IANA-registeret (dokumentasjonsvertene er sperret i byggemiljøet).
 */

export const EXT = Object.freeze({ SERVER_NAME: 0x0000, SUPPORTED_GROUPS: 0x000a, SIGNATURE_ALGORITHMS: 0x000d, SUPPORTED_VERSIONS: 0x002b, ECH: 0xfe0d, ESNI_DRAFT: 0xffce, ECH_OUTER: 0xfd00 });

const u8 = (n) => Buffer.from([n & 0xff]);
const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff]);
const u24 = (n) => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** @param {number} type @param {Buffer} data */
export const extension = (type, data) => Buffer.concat([u16(type), u16(data.length), data]);

/**
 * server_name-utvidelsens data: liste med (name_type, navn). `rawListLength` overstyrer listens lengdefelt (for ugyldige varianter).
 * @param {Array<string | [number, string | Buffer]>} names
 */
export function serverNameData(names, { rawListLength } = {}) {
  const entries = names.map((entry) => {
    const [type, value] = Array.isArray(entry) ? entry : [0, entry];
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
    return Buffer.concat([u8(type), u16(bytes.length), bytes]);
  });
  const list = Buffer.concat(entries);
  return Buffer.concat([u16(rawListLength ?? list.length), list]);
}
export const sniExtension = (names, options) => extension(EXT.SERVER_NAME, serverNameData(Array.isArray(names) ? names : [names], options));

/** Utvidelser en vanlig klient sender i tillegg (ingen SNI). */
export function commonExtensions() {
  return [
    extension(EXT.SUPPORTED_GROUPS, Buffer.concat([u16(4), u16(0x001d), u16(0x0017)])),
    extension(EXT.SIGNATURE_ALGORITHMS, Buffer.concat([u16(4), u16(0x0403), u16(0x0804)])),
    extension(EXT.SUPPORTED_VERSIONS, Buffer.concat([u8(4), u16(0x0304), u16(0x0303)]))
  ];
}

/**
 * ClientHello som HANDSHAKE-MELDING (type 1 + lengde + innhold), uten record-lag.
 * @param {{ extensions?: Buffer[], omitExtensionsBlock?: boolean, sessionIdLength?: number, trailing?: Buffer, handshakeType?: number, cipherSuitesRaw?: Buffer, compressionRaw?: Buffer }} [o]
 */
export function clientHelloMessage(o = {}) {
  const sessionId = Buffer.alloc(o.sessionIdLength ?? 32, 0x5a);
  const ciphers = o.cipherSuitesRaw !== undefined ? Buffer.concat([u16(o.cipherSuitesRaw.length), o.cipherSuitesRaw]) : Buffer.concat([u16(4), u16(0x1301), u16(0x1302)]);
  const compression = o.compressionRaw !== undefined ? Buffer.concat([u8(o.compressionRaw.length), o.compressionRaw]) : Buffer.concat([u8(1), u8(0)]);
  const extBytes = Buffer.concat(o.extensions ?? []);
  const body = Buffer.concat([
    u16(0x0303), Buffer.alloc(32, 0x11), u8(sessionId.length), sessionId, ciphers, compression,
    ...(o.omitExtensionsBlock ? [] : [u16(extBytes.length), extBytes]),
    ...(o.trailing ? [o.trailing] : [])
  ]);
  return Buffer.concat([u8(o.handshakeType ?? 1), u24(body.length), body]);
}

/**
 * Pakker en handshake-melding i TLS-records. `sizes` = nyttelaststørrelser per record (siste record tar resten). Standard: én record.
 * @param {Buffer} message @param {number[]} [sizes] @param {{ contentType?: number, version?: number }} [o]
 */
export function toRecords(message, sizes = [], o = {}) {
  const records = [];
  let offset = 0;
  for (const size of sizes) {
    if (offset >= message.length) break;
    records.push(record(message.subarray(offset, offset + size), o));
    offset += size;
  }
  if (offset < message.length || records.length === 0) records.push(record(message.subarray(offset), o));
  return Buffer.concat(records);
}
export const record = (payload, o = {}) => Buffer.concat([u8(o.contentType ?? 0x16), u16(o.version ?? 0x0301), u16(payload.length), payload]);

/**
 * Komplett hilsen (records) for et SNI-navn.
 * @param {{ sni?: string | string[] | null, extensions?: Buffer[], split?: number[], ech?: boolean }} [o]
 */
export function clientHello(o = {}) {
  const extensions = [];
  if (o.sni !== null && o.sni !== undefined) extensions.push(sniExtension(o.sni));
  extensions.push(...commonExtensions());
  if (o.ech) extensions.push(extension(EXT.ECH, Buffer.alloc(40, 1)));
  extensions.push(...(o.extensions ?? []));
  return toRecords(clientHelloMessage({ extensions }), o.split ?? []);
}

/**
 * Fanger den FØRSTE ClientHello en ekte Node-TLS-klient sender (lokal loopback-sokkel, ingen handshake fullføres).
 * @param {string} servername
 * @returns {Promise<Buffer>}
 */
export async function captureNodeClientHello(servername) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        resolve(chunk);
        socket.destroy();
        server.close();
      });
      socket.on("error", () => undefined);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {net.AddressInfo} */ (server.address());
      const client = tls.connect({ host: "127.0.0.1", port, servername, rejectUnauthorized: false });
      client.on("error", () => undefined);
      setTimeout(() => { client.destroy(); server.close(); reject(new Error("no_client_hello_captured")); }, 5_000).unref();
    });
  });
}
