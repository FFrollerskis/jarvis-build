/**
 * SECFIX11 N1 (L-1): streng, avhengighetsfri parser for TLS ClientHello. Brukes av egress-proxyen til å binde en CONNECT-tunnel til TLS-navnet (SNI) FØR noe sendes videre.
 *
 * Inndata er UBETRODDE byte fra jobb-containeren, på en sikkerhetsgrense. Prinsipper:
 *   - fail closed: alt som ikke er en komplett, entydig ClientHello med NØYAKTIG ett `host_name` i `server_name` gir `reject` (aldri «kanskje»),
 *   - ingen ubegrenset buffer: hele hilsenen må rommes i `maxBytes` (standard 16 KiB), og en erklært lengde over taket avvises uten å vente på resten,
 *   - inkrementell: kalles på nytt med den akkumulerte bufferen hver gang det kommer flere byte (hilsenen kan være delt over flere TCP-segmenter og flere TLS-records),
 *   - ingen tolkning av noe annet enn det som trengs: den kjenner kun record-laget, handshake-hodet og utvidelsene (hele resten av innholdet hoppes over etter lengdefelt),
 *   - duplikate utvidelser avvises (en tjener og proxyen kunne ellers lest ulik kopi), og innholdet må ende NØYAKTIG der lengdefeltene sier (ingen halehaler).
 *
 * Utvidelsestypene følger RFC 6066 (server_name = 0) og ECH-spesifikasjonen (encrypted_client_hello = 0xfe0d, ech_outer_extensions = 0xfd00) samt det eldre ESNI-utkastet (0xffce).
 * `NOT VERIFIED` mot IANA-registeret: dokumentasjonsvertene er sperret i byggemiljøet, verdiene er skrevet fra protokollspesifikasjonene slik de er kjent. En feil verdi her ville bare
 * gjort at en ECH-hilsen ikke gjenkjennes som ECH; den avvises uansett (dens ytre SNI må stemme, og et skjult indre navn kan ikke brukes mot en tunnel som uansett går til samme allowlistede IP).
 */

export const DEFAULT_MAX_CLIENT_HELLO_BYTES = 16 * 1024;

const RECORD_HANDSHAKE = 0x16;
const MAX_RECORD_PAYLOAD = 16 * 1024; // 2^14 (RFC 8446 §5.1)
const HANDSHAKE_CLIENT_HELLO = 0x01;
const MIN_CLIENT_HELLO_BODY = 2 + 32 + 1 + 2 + 2 + 1 + 1; // versjon, random, session-id-lengde, ciphers (min 2 + 2), compression (min 1 + 1)

const EXT_SERVER_NAME = 0x0000;
const ECH_EXTENSIONS = new Set([0xfe0d, 0xfd00, 0xffce]);
const NAME_TYPE_HOST_NAME = 0x00;

/** @typedef {{ state: "need_more" } | { state: "ok", sni: string } | { state: "reject", reason: string }} HelloVerdict */

const NEED_MORE = Object.freeze({ state: /** @type {const} */ ("need_more") });
/** @param {string} reason @returns {HelloVerdict} */
const reject = (reason) => ({ state: "reject", reason });

/**
 * Sekvensiell leser med harde grenser: ethvert forsøk på å lese forbi slutten er en avvisning, aldri en stille avkorting.
 */
class Reader {
  /** @param {Buffer} buf */
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }

  get left() {
    return this.buf.length - this.pos;
  }

  /** @param {number} n */
  take(n) {
    if (n < 0 || n > this.left) throw new HelloError("hello_malformed");
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  u8() {
    return /** @type {number} */ (this.take(1)[0]);
  }

  u16() {
    const b = this.take(2);
    return ((b[0] ?? 0) << 8) | (b[1] ?? 0);
  }
}

class HelloError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Setter sammen handshake-strømmen fra TLS-records. Returnerer `{ handshake, complete }` eller et `reject`.
 * `handshake` kan være ufullstendig (da er `complete` false); records som ikke er hele ennå bidrar ikke med byte, men toppen av første record sjekkes tidlig.
 * @param {Buffer} view @param {number} maxBytes
 * @returns {{ handshake: Buffer, complete: boolean } | { reject: string }}
 */
function assembleHandshake(view, maxBytes) {
  /** @type {Buffer[]} */
  const parts = [];
  let have = 0;
  let pos = 0;
  /** `declared` = total størrelse (4 + lengde) av handshake-meldingen så snart hodet er lest. */
  let declared = -1;
  for (;;) {
    // Tidlig avvisning: de første byte i en record sjekkes så snart de finnes (søppel skal ikke vente på en frist).
    if (view.length - pos >= 1 && view[pos] !== RECORD_HANDSHAKE) return { reject: "not_tls_handshake" };
    if (view.length - pos >= 2 && view[pos + 1] !== 0x03) return { reject: "tls_version_invalid" };
    if (view.length - pos < 5) break;
    const length = view.readUInt16BE(pos + 3);
    if (length === 0 || length > MAX_RECORD_PAYLOAD) return { reject: "tls_record_length_invalid" };
    const end = pos + 5 + length;
    if (end > view.length) {
      // Ufullstendig record: bruk det som finnes til å sjekke handshake-hodet tidlig.
      const partial = view.subarray(pos + 5);
      if (have === 0 && partial.length >= 1 && partial[0] !== HANDSHAKE_CLIENT_HELLO) return { reject: "not_client_hello" };
      if (have === 0 && partial.length >= 4) {
        const bodySize = ((partial[1] ?? 0) << 16) | ((partial[2] ?? 0) << 8) | (partial[3] ?? 0);
        if (bodySize < MIN_CLIENT_HELLO_BODY) return { reject: "hello_malformed" };
        if (4 + bodySize > maxBytes) return { reject: "client_hello_too_large" };
      }
      break;
    }
    parts.push(view.subarray(pos + 5, end));
    have += length;
    pos = end;
    if (declared === -1 && have >= 4) {
      const head = Buffer.concat(parts);
      if (head[0] !== HANDSHAKE_CLIENT_HELLO) return { reject: "not_client_hello" };
      declared = 4 + (((head[1] ?? 0) << 16) | ((head[2] ?? 0) << 8) | (head[3] ?? 0));
      if (declared - 4 < MIN_CLIENT_HELLO_BODY) return { reject: "hello_malformed" };
      if (declared > maxBytes) return { reject: "client_hello_too_large" };
    }
    if (declared !== -1 && have >= declared) {
      if (have > declared) return { reject: "trailing_handshake_data" }; // en annen handshake-melding limt inn etter ClientHello: aldri legitimt før ServerHello
      return { handshake: Buffer.concat(parts), complete: true };
    }
  }
  return { handshake: Buffer.concat(parts), complete: false };
}

/**
 * Leser en HELE ClientHello-melding (type + lengde + innhold) og finner SNI. Kaster `HelloError`.
 * @param {Buffer} message
 * @returns {string}
 */
function parseClientHelloMessage(message) {
  const outer = new Reader(message);
  outer.u8(); // type (sjekket av kalleren)
  const bodyLength = (outer.u8() << 16) | (outer.u8() << 8) | outer.u8();
  if (bodyLength !== outer.left) throw new HelloError("hello_malformed");
  const body = new Reader(outer.take(bodyLength));
  const legacyVersion = body.u16();
  if ((legacyVersion >> 8) !== 0x03) throw new HelloError("tls_version_invalid");
  body.take(32); // random
  const sessionIdLength = body.u8();
  if (sessionIdLength > 32) throw new HelloError("hello_malformed");
  body.take(sessionIdLength);
  const cipherLength = body.u16();
  if (cipherLength < 2 || cipherLength % 2 !== 0) throw new HelloError("hello_malformed");
  body.take(cipherLength);
  const compressionLength = body.u8();
  if (compressionLength < 1) throw new HelloError("hello_malformed");
  body.take(compressionLength);
  if (body.left === 0) throw new HelloError("sni_missing"); // ingen utvidelsesblokk = ingen SNI
  const extensionsLength = body.u16();
  if (extensionsLength !== body.left) throw new HelloError("hello_malformed"); // ingen halehaler, ingen avkortet blokk
  const extensions = new Reader(body.take(extensionsLength));
  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {Buffer | undefined} */
  let serverName;
  let echSeen = false;
  while (extensions.left > 0) {
    const type = extensions.u16();
    const length = extensions.u16();
    const data = extensions.take(length);
    if (seen.has(type)) throw new HelloError(type === EXT_SERVER_NAME ? "sni_multiple_names" : "hello_malformed");
    seen.add(type);
    if (ECH_EXTENSIONS.has(type)) echSeen = true;
    if (type === EXT_SERVER_NAME) serverName = data;
  }
  if (echSeen) throw new HelloError("ech_not_allowed"); // ECH skjuler det egentlige navnet: kan ikke bindes
  if (serverName === undefined) throw new HelloError("sni_missing");
  return parseServerName(serverName);
}

/**
 * `ServerNameList` (RFC 6066 §3): 2 byte lengde + oppføringer (name_type, 2 byte lengde, navn). Kun NØYAKTIG én `host_name`-oppføring godtas.
 * @param {Buffer} data
 * @returns {string}
 */
function parseServerName(data) {
  const reader = new Reader(data);
  const listLength = reader.u16();
  if (listLength !== reader.left) throw new HelloError("hello_malformed");
  if (listLength === 0) throw new HelloError("sni_missing");
  const list = new Reader(reader.take(listLength));
  const nameType = list.u8();
  const nameLength = list.u16();
  const name = list.take(nameLength);
  if (list.left > 0) throw new HelloError("sni_multiple_names");
  if (nameType !== NAME_TYPE_HOST_NAME) throw new HelloError("sni_name_type_invalid");
  if (name.length === 0 || name.length > 255) throw new HelloError("sni_invalid");
  // Kun synlig ASCII: alt annet er uansett ikke et DNS-navn proxyen vil sammenligne likt med et allowlistet navn.
  for (const byte of name) if (byte < 0x21 || byte > 0x7e) throw new HelloError("sni_invalid");
  return name.toString("latin1");
}

/**
 * Vurderer de byte som er mottatt så langt. Kall på nytt med hele den akkumulerte bufferen når det kommer mer.
 * @param {Buffer} buf
 * @param {{ maxBytes?: number }} [options]
 * @returns {HelloVerdict}
 */
export function inspectClientHello(buf, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CLIENT_HELLO_BYTES;
  const view = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  const assembled = assembleHandshake(view, maxBytes);
  if ("reject" in assembled) return reject(assembled.reject);
  if (!assembled.complete) {
    // Hele hilsenen må rommes i taket: har vi sett `maxBytes` byte uten en komplett hilsen, kommer den aldri til å romme.
    if (buf.length >= maxBytes) return reject("client_hello_too_large");
    return NEED_MORE;
  }
  try {
    return { state: "ok", sni: parseClientHelloMessage(assembled.handshake) };
  } catch (error) {
    if (error instanceof HelloError) return reject(error.reason);
    throw error;
  }
}
