import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_CLIENT_HELLO_BYTES, inspectClientHello } from "../lib/tls-hello.mjs";
import { captureNodeClientHello, clientHello, clientHelloMessage, commonExtensions, EXT, extension, record, serverNameData, sniExtension, toRecords } from "./support/tls-hello.mjs";

/**
 * SECFIX11 N1 (L-1): ClientHello-parseren er en parser for UBETRODDE byte på en sikkerhetsgrense. Testene dekker: gyldige hilsener (også delt i alle mulige punkter), hvert avvisningsgrunnlag,
 * grensene (byte-tak, record-lengder) og at et gyldig PREFIKS aldri avvises (kun «trenger mer»).
 */

const ok = (buf, options) => {
  const v = inspectClientHello(buf, options);
  expect(v.state, JSON.stringify(v)).toBe("ok");
  return v.sni;
};
const reason = (buf, options) => {
  const v = inspectClientHello(buf, options);
  expect(v.state, JSON.stringify(v)).toBe("reject");
  return v.reason;
};
const withExtensions = (extensions, o = {}) => toRecords(clientHelloMessage({ extensions, ...o }));

describe("gyldige hilsener", () => {
  it("én record med ett host_name gir navnet", () => {
    expect(ok(clientHello({ sni: "api.anthropic.com" }))).toBe("api.anthropic.com");
    expect(ok(clientHello({ sni: "a.b" }))).toBe("a.b");
  });

  it("SNI som siste, første eller eneste utvidelse; ukjente utvidelser hoppes over", () => {
    const sni = sniExtension("host.example");
    const unknown = extension(0x7a7a, Buffer.alloc(300, 9));
    expect(ok(withExtensions([sni]))).toBe("host.example");
    expect(ok(withExtensions([sni, ...commonExtensions()]))).toBe("host.example");
    expect(ok(withExtensions([...commonExtensions(), unknown, sni]))).toBe("host.example");
    expect(ok(withExtensions([unknown, sni, unknown.subarray(0, 4).length ? extension(0x7a7b, Buffer.alloc(0)) : unknown]))).toBe("host.example");
  });

  it("ekte hilsen fra Node-TLS-klienten (fanget på loopback)", async () => {
    expect(ok(await captureNodeClientHello("api.anthropic.example"))).toBe("api.anthropic.example");
  });

  it("alle delinger: hvert strengt prefiks gir «trenger mer» (aldri avvisning), og hele gir ok - uansett hvor TCP-segmentet/recorden deles", () => {
    const hello = clientHello({ sni: "api.anthropic.com", split: [3, 1, 11, 2] });
    for (let n = 0; n < hello.length; n += 1) {
      const v = inspectClientHello(hello.subarray(0, n));
      expect(v.state, `prefiks ${n}/${hello.length}: ${JSON.stringify(v)}`).toBe("need_more");
    }
    expect(ok(hello)).toBe("api.anthropic.com");
    const single = clientHello({ sni: "api.anthropic.com" });
    for (let n = 0; n < single.length; n += 1) expect(inspectClientHello(single.subarray(0, n)).state, `${n}`).toBe("need_more");
  });

  it("byte ETTER hilsenen (0-RTT-data, neste record) hindrer ikke godkjenning; de er ikke en del av hilsenen", () => {
    const hello = clientHello({ sni: "api.anthropic.com" });
    expect(ok(Buffer.concat([hello, record(Buffer.alloc(30, 1), { contentType: 0x17, version: 0x0303 })]))).toBe("api.anthropic.com");
    expect(ok(Buffer.concat([hello, Buffer.from("søppel etter")]))).toBe("api.anthropic.com");
  });

  it("hilsen på nøyaktig byte-taket godtas; én byte over taket (ufullstendig) avvises", () => {
    const hello = clientHello({ sni: "api.anthropic.com" });
    expect(ok(hello, { maxBytes: hello.length })).toBe("api.anthropic.com");
    expect(reason(hello.subarray(0, hello.length - 1), { maxBytes: hello.length - 1 })).toBe("client_hello_too_large");
    expect(DEFAULT_MAX_CLIENT_HELLO_BYTES).toBe(16384);
  });

  it("SECFIX11-fix1 F6/F7 (A INFO, mutant P11): standardtaket teller TRÅDBYTE inkl. record-hode - 16384 godtas, og alt over avvises client_hello_too_large også når den DEKLARERTE hilsenen er innenfor taket", () => {
    // fylle-utvidelse av en type parseren ikke tolker; gir en komplett, gyldig hilsen på nøyaktig `wire` byte (én record)
    const sized = (wire) => {
      const filler = (n) => extension(0x1234, Buffer.alloc(n));
      const base = clientHello({ sni: "api.anthropic.com", extensions: [filler(0)] });
      const hello = clientHello({ sni: "api.anthropic.com", extensions: [filler(wire - base.length)] });
      expect(hello.length).toBe(wire);
      return hello;
    };
    expect(ok(sized(DEFAULT_MAX_CLIENT_HELLO_BYTES))).toBe("api.anthropic.com");
    // tråd 16385..16389 = deklarert hilsen 16380..16384, altså innenfor taket, men hodet på 5 byte presser tråden over: avvises (fail-closed, ingen ekte hilsen er i nærheten)
    for (const wire of [16_385, 16_386, 16_388, 16_389]) expect(reason(sized(wire)), `tråd ${wire}`).toBe("client_hello_too_large");
  });
});

describe("SNI-regler", () => {
  it("manglende server_name-utvidelse, tom liste, og hilsen uten utvidelsesblokk gir sni_missing", () => {
    expect(reason(withExtensions(commonExtensions()))).toBe("sni_missing");
    expect(reason(toRecords(clientHelloMessage({ omitExtensionsBlock: true })))).toBe("sni_missing");
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, Buffer.from([0, 0]))]))).toBe("sni_missing");
  });

  it("flere navn i listen, eller to server_name-utvidelser, gir sni_multiple_names", () => {
    expect(reason(clientHello({ sni: ["a.example", "b.example"] }))).toBe("sni_multiple_names");
    expect(reason(clientHello({ sni: ["a.example", "a.example"] }))).toBe("sni_multiple_names");
    expect(reason(withExtensions([sniExtension("a.example"), sniExtension("a.example")]))).toBe("sni_multiple_names");
  });

  it("annen navnetype enn host_name, tomt navn, for langt navn og ikke-synlige tegn avvises", () => {
    expect(reason(clientHello({ sni: [[1, "a.example"]] }))).toBe("sni_name_type_invalid");
    expect(reason(clientHello({ sni: [[0, ""]] }))).toBe("sni_invalid");
    expect(reason(clientHello({ sni: ["a".repeat(256)] }))).toBe("sni_invalid");
    expect(ok(clientHello({ sni: ["a".repeat(255)] }))).toBe("a".repeat(255));
    for (const bad of ["a b.example", "a\u0000b.example", "a\tb.example", "æ.example", "a\u007f.example", "a\n.example"]) {
      expect(reason(clientHello({ sni: [[0, Buffer.from(bad, "latin1")]] })), JSON.stringify(bad)).toBe("sni_invalid");
    }
  });

  it("lengdefelt i server_name som ikke stemmer (listen lengre/kortere enn utvidelsen, navnet lengre enn listen) avvises", () => {
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, serverNameData(["a.example"], { rawListLength: 3 }))]))).toBe("hello_malformed");
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, serverNameData(["a.example"], { rawListLength: 200 }))]))).toBe("hello_malformed");
    const data = serverNameData(["a.example"]);
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, Buffer.concat([data, Buffer.from([0])]))]))).toBe("hello_malformed");
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, data.subarray(0, data.length - 2))]))).toBe("hello_malformed");
    expect(reason(withExtensions([extension(EXT.SERVER_NAME, Buffer.from([0]))]))).toBe("hello_malformed");
  });
});

describe("ECH", () => {
  it("encrypted_client_hello, ech_outer_extensions og det eldre ESNI-utkastet avvises, selv med riktig SNI og i alle posisjoner", () => {
    for (const type of [EXT.ECH, EXT.ECH_OUTER, EXT.ESNI_DRAFT]) {
      const e = extension(type, Buffer.alloc(24, 3));
      expect(reason(withExtensions([sniExtension("a.example"), e])), `0x${type.toString(16)} etter`).toBe("ech_not_allowed");
      expect(reason(withExtensions([e, sniExtension("a.example")])), `0x${type.toString(16)} før`).toBe("ech_not_allowed");
      expect(reason(withExtensions([e])), `0x${type.toString(16)} uten SNI`).toBe("ech_not_allowed");
    }
  });
});

describe("record-laget og handshake-hodet", () => {
  it("første byte som ikke er 0x16 avvises med én gang (også ett enkelt byte)", () => {
    for (const first of [0x00, 0x14, 0x15, 0x17, 0x80, 0x47, 0xff]) expect(reason(Buffer.from([first])), `0x${first.toString(16)}`).toBe("not_tls_handshake");
    expect(reason(Buffer.from("GET / HTTP/1.1\r\n"))).toBe("not_tls_handshake");
    expect(reason(Buffer.from("CONNECT x:1 HTTP/1.1\r\n"))).toBe("not_tls_handshake");
  });

  it("record-versjon må ha hovedversjon 3; lengde 0 og over 2^14 avvises", () => {
    expect(reason(Buffer.from([0x16, 0x02]))).toBe("tls_version_invalid");
    expect(reason(Buffer.from([0x16, 0x04, 0x01]))).toBe("tls_version_invalid");
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]))).toBe("tls_record_length_invalid");
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x40, 0x01]))).toBe("tls_record_length_invalid");
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0xff, 0xff]))).toBe("tls_record_length_invalid");
  });

  it("handshake-type må være ClientHello (ServerHello, Finished og alt annet avvises)", () => {
    for (const type of [0, 2, 4, 11, 20, 255]) {
      const message = clientHelloMessage({ extensions: [sniExtension("a.example")], handshakeType: type });
      expect(reason(toRecords(message)), `type ${type}`).toBe("not_client_hello");
    }
  });

  it("handshake-lengde under minimum eller over taket avvises uten å vente på mer", () => {
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x20, 0x01, 0x00, 0x00, 0x05, 1, 2, 3]))).toBe("hello_malformed");
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x3f, 0xff, 0x01, 0xff, 0xff, 0xff]), { maxBytes: 4096 })).toBe("client_hello_too_large");
    const big = Buffer.concat([Buffer.from([0x01, 0x00, 0x20, 0x00]), Buffer.alloc(0x2000, 1)]);
    expect(reason(toRecords(big, [8000, 192]), { maxBytes: 4096 })).toBe("client_hello_too_large");
  });

  it("en record som ikke er handshake midt i en uferdig hilsen (f.eks. ChangeCipherSpec eller alert) avvises", () => {
    const message = clientHelloMessage({ extensions: [sniExtension("a.example"), ...commonExtensions()] });
    const first = record(message.subarray(0, 20));
    for (const contentType of [0x14, 0x15, 0x17]) {
      expect(reason(Buffer.concat([first, record(message.subarray(20), { contentType })])), `type ${contentType}`).toBe("not_tls_handshake");
    }
  });

  it("en annen handshake-melding limt inn etter ClientHello i samme strøm avvises (trailing_handshake_data)", () => {
    const message = clientHelloMessage({ extensions: [sniExtension("a.example")] });
    const extra = Buffer.concat([message, Buffer.from([0x0b, 0x00, 0x00, 0x00])]);
    expect(reason(toRecords(extra))).toBe("trailing_handshake_data");
    expect(reason(toRecords(extra, [message.length - 3]))).toBe("trailing_handshake_data");
  });

  it("1-bytes records tilsammen gir en gyldig hilsen (delt maksimalt), men går over taket med for mange", () => {
    const message = clientHelloMessage({ extensions: [sniExtension("a.example")] });
    const sizes = Array.from({ length: message.length }, () => 1);
    const tiny = toRecords(message, sizes);
    expect(ok(tiny, { maxBytes: tiny.length })).toBe("a.example");
    expect(reason(tiny.subarray(0, tiny.length - 1), { maxBytes: tiny.length - 1 })).toBe("client_hello_too_large");
  });
});

describe("ClientHello-innholdet", () => {
  it("session-id lengre enn 32, odde/tomme chiffer-lister og tom komprimeringsliste avvises", () => {
    expect(reason(toRecords(clientHelloMessage({ extensions: [sniExtension("a.example")], sessionIdLength: 33 })))).toBe("hello_malformed");
    expect(ok(toRecords(clientHelloMessage({ extensions: [sniExtension("a.example")], sessionIdLength: 0 })))).toBe("a.example");
    const sni = [sniExtension("a.example")];
    for (const cipherSuitesRaw of [Buffer.alloc(0), Buffer.alloc(3, 1), Buffer.alloc(1, 1)]) {
      expect(reason(toRecords(clientHelloMessage({ extensions: sni, cipherSuitesRaw }))), `chiffer ${cipherSuitesRaw.length}`).toBe("hello_malformed");
    }
    expect(ok(toRecords(clientHelloMessage({ extensions: sni, cipherSuitesRaw: Buffer.alloc(6, 1) })))).toBe("a.example");
    expect(reason(toRecords(clientHelloMessage({ extensions: sni, compressionRaw: Buffer.alloc(0) })))).toBe("hello_malformed");
    expect(ok(toRecords(clientHelloMessage({ extensions: sni, compressionRaw: Buffer.alloc(2) })))).toBe("a.example");
  });

  it("avvisning FØR hele hilsenen er mottatt: feil handshake-type eller for stor erklært lengde i en uferdig/ferdig første record (ingen venting på fristen)", () => {
    // første record er uferdig (erklærer 2000 byte nyttelast, bare 6 sendt), handshake-type 2 (ServerHello)
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x07, 0xd0, 0x02, 0x00, 0x01, 0x00, 1, 2]))).toBe("not_client_hello");
    // første record er KOMPLETT (60 byte), men handshake-lengden (5000) rommer aldri innenfor taket (4096)
    const complete = Buffer.concat([Buffer.from([0x01, 0x00, 0x13, 0x88]), Buffer.alloc(56, 1)]);
    expect(reason(toRecords(complete), { maxBytes: 4096 })).toBe("client_hello_too_large");
    // og uferdig første record med for stor handshake-lengde
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x07, 0xd0, 0x01, 0x00, 0x13, 0x88, 1, 2]), { maxBytes: 4096 })).toBe("client_hello_too_large");
    expect(reason(Buffer.from([0x16, 0x03, 0x01, 0x07, 0xd0, 0x01, 0x00, 0x00, 0x05, 1, 2]))).toBe("hello_malformed");
  });

  it("utvidelsesblokk som er kortere/lengre enn lengdefeltet, utvidelse som går forbi blokken, og halehaler avvises", () => {
    const base = clientHelloMessage({ extensions: [sniExtension("a.example")] });
    // halehale: ett ekstra byte etter utvidelsesblokken, med oppdatert handshake-lengde
    const tailed = Buffer.concat([base, Buffer.from([0x00])]);
    tailed.writeUIntBE(tailed.length - 4, 1, 3);
    expect(reason(toRecords(tailed))).toBe("hello_malformed");
    // utvidelsesblokkens lengdefelt for stort
    const longField = Buffer.from(base);
    const extLenAt = longField.length - (4 + serverNameData(["a.example"]).length) - 2;
    longField.writeUInt16BE(longField.readUInt16BE(extLenAt) + 1, extLenAt);
    expect(reason(toRecords(longField))).toBe("hello_malformed");
    // en utvidelse som erklærer mer data enn blokken har
    const bad = Buffer.concat([Buffer.from([0x7a, 0x7a, 0x00, 0x40]), Buffer.alloc(4)]);
    expect(reason(withExtensions([bad]))).toBe("hello_malformed");
    // avkuttet utvidelseshode (tre byte)
    expect(reason(withExtensions([Buffer.from([0x7a, 0x7a, 0x00])]))).toBe("hello_malformed");
  });

  it("duplikate utvidelser (ikke bare server_name) avvises: en tjener og proxyen kunne ellers lest ulik kopi", () => {
    const a = extension(0x7a7a, Buffer.alloc(2));
    expect(reason(withExtensions([a, sniExtension("a.example"), a]))).toBe("hello_malformed");
  });

  it("legacy_version med annen hovedversjon enn 3 avvises", () => {
    const m = clientHelloMessage({ extensions: [sniExtension("a.example")] });
    m.writeUInt16BE(0x0200, 4);
    expect(reason(toRecords(m))).toBe("tls_version_invalid");
  });
});
