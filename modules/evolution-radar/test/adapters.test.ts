import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { RadarAdapterResult, RadarSourceAdapter } from "@jarvis/contracts";
import { atomAdapter, cutAtWord, decodeXmlText, jsonDepthExceeds, osvJsonAdapter, registryJsonAdapter, textAdapter, RADAR_MAX_ENTRIES } from "../src/index.ts";

/**
 * WP-EV3: adapterne er rene, lineære og begrensede parsere per FORMAT. Alt her er syntetisk. Fiendtlig inndata (mange `<`, dyp nesting, uavsluttede tagger, entitetsbomber, feil typer) skal AVVISES (hele dokumentet)
 * i lineær tid; tidsbudsjettet er romslig nok for en belastet maskin, men fanger enhver kvadratisk oppførsel over ~200 kB.
 */
const BUDGET_MS = 1_500;

function parse(adapter: RadarSourceAdapter, body: string): RadarAdapterResult {
  return adapter.parse({ body, sourceName: "kilde" });
}

/** Kjører parseren og krever at den er ferdig innenfor budsjettet. */
function timed(adapter: RadarSourceAdapter, body: string): RadarAdapterResult {
  const start = performance.now();
  const result = parse(adapter, body);
  expect(performance.now() - start).toBeLessThan(BUDGET_MS);
  return result;
}

const atom = (inner: string, attrs = 'xmlns="http://www.w3.org/2005/Atom"'): string => `<?xml version="1.0" encoding="utf-8"?>\n<feed ${attrs}>${inner}</feed>`;

describe("tekst-adapteren (dagens oppførsel)", () => {
  it("hele dokumentet er ETT element med kildens navn som tittel, ingen fakta", () => {
    const r = parse(textAdapter, "Versjon 2 av biblioteket er ute.");
    expect(r.error).toBeNull();
    expect(r.entries).toEqual([{ key: "page", title: "kilde", summary: "Versjon 2 av biblioteket er ute.", facts: {}, scan: [], uncut: ["Versjon 2 av biblioteket er ute."] }]);
    expect(r.claims).toEqual([]);
  });

  it("kutter brødteksten ved 20 000 tegn uten å dele et ord, og merker det", () => {
    const r = parse(textAdapter, "ab ".repeat(10_000));
    expect(r.entries[0]!.summary).toHaveLength(20_000);
    expect(r.truncated).toBe(true);
    const split = parse(textAdapter, `${"ab ".repeat(6_665)}abcdefghij`);
    expect(split.entries[0]!.summary).toBe("ab ".repeat(6_665));
  });

  it("190 000 `<` behandles som tekst i lineær tid, og for store dokumenter avvises", () => {
    expect(timed(textAdapter, "<".repeat(190_000)).error).toBeNull();
    expect(timed(textAdapter, "a".repeat(200_001)).error).toBe("too_large");
  });
});

describe("Atom-adapteren", () => {
  it("leser oppføringer med tittel, sammendrag, dato og id, og lar DTD-løse entiteter dekodes", () => {
    const r = parse(
      atomAdapter,
      atom(`<title>feed</title>
        <entry><id>urn:ex:1</id><title>A &amp; B &#x41;</title><summary>Kort &lt;tekst&gt;</summary><updated>2026-01-02T03:04:05Z</updated><link href="https://example.org/1"/><category term="release"/></entry>
        <entry><id>urn:ex:2</id><title type="html">&lt;b&gt;fet&lt;/b&gt; tekst</title><content type="xhtml"><div><p>a</p><p>b</p></div></content><published>2026-02-03</published></entry>`)
    );
    expect(r.error).toBeNull();
    expect(r.entries).toHaveLength(2);
    expect(r.entries[0]).toMatchObject({ key: "urn:ex:1", title: "A & B A", summary: "Kort <tekst>", facts: { published: "2026-01-02T03:04:05.000Z" }, scan: ["release", "urn:ex:1"] });
    expect(r.entries[1]).toMatchObject({ key: "urn:ex:2", title: "fet  tekst", facts: { published: "2026-02-03T00:00:00.000Z" } });
    expect(r.entries[1]!.summary.replace(/\s+/g, " ")).toBe("a b");
  });

  it("når både summary og content finnes, er summary sammendraget og content skannes også", () => {
    const r = parse(atomAdapter, atom(`<entry><id>x</id><title>t</title><summary>s</summary><content>c</content></entry>`));
    expect(r.entries[0]).toMatchObject({ summary: "s", scan: ["c", "x"] });
  });

  it("godtar et prefiks-bundet Atom-navnerom og en tom feed", () => {
    const prefixed = `<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:entry><a:id>1</a:id><a:title>t</a:title></a:entry></a:feed>`;
    expect(parse(atomAdapter, prefixed).entries).toHaveLength(1);
    expect(parse(atomAdapter, atom(""))).toMatchObject({ error: null, entries: [] });
    expect(parse(atomAdapter, '<feed xmlns="http://www.w3.org/2005/Atom"/>')).toMatchObject({ error: null, entries: [] });
  });

  it("høyst 100 oppføringer; resten merkes avkortet", () => {
    const r = timed(atomAdapter, atom("<entry><title>t</title></entry>".repeat(150)));
    expect(r.entries).toHaveLength(RADAR_MAX_ENTRIES);
    expect(r.truncated).toBe(true);
  });

  it("kutter lange felt i stedet for å vokse ubegrenset, uten å dele ord, og legger ikke til senere biter", () => {
    const r = parse(atomAdapter, atom(`<entry><title>${"tt ".repeat(2_000)}</title><summary>${"ss ".repeat(20_000)}</summary></entry>`));
    expect(r.entries[0]!.title).toBe("tt ".repeat(333).trim());
    expect(r.entries[0]!.summary).toHaveLength(20_000);
    expect(r.truncated).toBe(true);
    const tail = parse(atomAdapter, atom(`<entry><title>t</title><summary>${"ab ".repeat(6_665)}abcdefghij<b>zz</b></summary></entry>`));
    expect(tail.entries[0]!.summary).toBe("ab ".repeat(6_665).trim());
  });

  const hostile: Array<[string, string, string]> = [
    ["190 000 `<`", "<".repeat(190_000), "malformed"],
    ["dyp nesting", atom("<a>".repeat(60_000)), "too_deep"],
    ["uavsluttet tagg", '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>x', "malformed"],
    ["uavsluttede kommentarer", atom("<!--".repeat(40_000)), "malformed"],
    ["uavsluttet CDATA", atom("<entry><title><![CDATA[x</title></entry>"), "malformed"],
    ["feil sluttagg", atom("<entry><title>x</entry></title>"), "malformed"],
    ["entitetsbombe (DTD)", '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>&lol2;</title></entry></feed>', "dtd_forbidden"],
    ["ENTITY uten DOCTYPE", atom('<!ENTITY x "y">'), "dtd_forbidden"],
    ["to røtter", `${atom("")}<feed/>`, "malformed"],
    ["tekst utenfor roten", `${atom("")} hei`, "malformed"],
    ["RSS er ikke Atom", '<rss version="2.0"><channel/></rss>', "wrong_shape"],
    ["feed uten Atom-navnerom", "<feed><entry><title>x</title></entry></feed>", "wrong_shape"],
    ["JSON (tekst utenfor rot)", '{"a":1}', "malformed"],
    ["tom", "", "wrong_shape"],
    ["attributt uten anførselstegn", atom("<entry id=1></entry>"), "malformed"],
    ["enormt tagg-navn", atom(`<${"a".repeat(100_000)}>`), "malformed"],
    ["attributtverdi uten slutt", atom(`<entry><link href="${"x".repeat(150_000)}`), "malformed"]
  ];
  for (const [name, body, error] of hostile) {
    it(`avviser fiendtlig inndata (${name}) i lineær tid: ${error}`, () => {
      const r = timed(atomAdapter, body);
      expect(r.error).toBe(error);
      expect(r.entries).toEqual([]);
    });
  }

  it("for stort dokument avvises uten parsing", () => {
    expect(timed(atomAdapter, atom("x".repeat(200_000))).error).toBe("too_large");
  });

  it("egendefinerte entiteter utvides ALDRI, og ugyldige tegnreferanser blir erstatningstegnet", () => {
    expect(decodeXmlText("a &custom; b &amp;lt; &#0; &#xD800; &#1114112;")).toBe(`a &custom; b &lt; ${String.fromCodePoint(0xfffd)} ${String.fromCodePoint(0xfffd)} ${String.fromCodePoint(0xfffd)}`);
  });
});

describe("OSV-adapteren", () => {
  const record = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "GHSA-abcd-efgh-ijkl",
    summary: "Kort beskrivelse",
    details: "Lengre beskrivelse",
    published: "2026-03-01T10:00:00Z",
    affected: [{ package: { ecosystem: "npm", name: "eksempel-pakke" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.2.3" }] }] }],
    database_specific: { severity: "MODERATE" },
    ...extra
  });

  it("gir ett element per (varsel, pakke, fikset versjon) med validerte fakta", () => {
    const r = parse(osvJsonAdapter, JSON.stringify(record()));
    expect(r.error).toBeNull();
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]!.facts).toEqual({ ecosystem: "npm", package: "eksempel-pakke", version: "1.2.3", advisory_id: "GHSA-abcd-efgh-ijkl", severity: "medium", published: "2026-03-01T10:00:00.000Z" });
    expect(r.entries[0]).toMatchObject({ title: "Kort beskrivelse", summary: "Lengre beskrivelse" });
  });

  it("flere fiksede versjoner gir flere elementer, og GIT-områder brukes ikke", () => {
    const r = parse(
      osvJsonAdapter,
      JSON.stringify(record({ affected: [{ package: { ecosystem: "PyPI", name: "Eksempel_Pakke" }, ranges: [{ type: "ECOSYSTEM", events: [{ fixed: "1.0.1" }, { fixed: "2.0.1" }] }, { type: "GIT", events: [{ fixed: "deadbeefdeadbeef" }] }] }] }))
    );
    expect(r.entries.map((e) => e.facts.version)).toEqual(["1.0.1", "2.0.1"]);
    expect(r.entries[0]!.facts).toMatchObject({ ecosystem: "pypi", package: "eksempel-pakke" });
  });

  it("emnenøkkelen er (varsel, pakke); fikset versjon tas bare med når varselet har flere for samme pakke", () => {
    const one = parse(osvJsonAdapter, JSON.stringify(record()));
    expect(one.entries[0]!.key).toBe("GHSA-abcd-efgh-ijkl|npm|eksempel-pakke");
    const two = parse(
      osvJsonAdapter,
      JSON.stringify(record({ affected: [{ package: { ecosystem: "npm", name: "eksempel-pakke" }, ranges: [{ type: "SEMVER", events: [{ fixed: "1.0.1" }, { fixed: "2.0.1" }] }] }] }))
    );
    expect(two.entries.map((e) => e.key)).toEqual(["GHSA-abcd-efgh-ijkl|npm|eksempel-pakke|1.0.1", "GHSA-abcd-efgh-ijkl|npm|eksempel-pakke|2.0.1"]);
  });

  it("godtar lister og {vulns}, hopper over tilbaketrukne, og uten pakke gis bare varsel-fakta", () => {
    expect(parse(osvJsonAdapter, JSON.stringify([record(), record({ id: "GHSA-mnop-qrst-uvwx", withdrawn: "2026-04-01T00:00:00Z" })])).entries).toHaveLength(1);
    expect(parse(osvJsonAdapter, JSON.stringify({ vulns: [record()] })).entries).toHaveLength(1);
    const bare = parse(osvJsonAdapter, JSON.stringify(record({ affected: undefined, database_specific: undefined })));
    expect(bare.entries[0]!.facts).toEqual({ advisory_id: "GHSA-abcd-efgh-ijkl", severity: "unknown", published: "2026-03-01T10:00:00.000Z" });
  });

  it("ugyldige faktaverdier forkastes (aldri ryddet)", () => {
    const r = parse(osvJsonAdapter, JSON.stringify(record({ id: "ikke en id", affected: [{ package: { ecosystem: "npm space", name: "../../x y" }, ranges: [{ type: "SEMVER", events: [{ fixed: "ikke-en-versjon" }] }] }] })));
    expect(r.entries[0]!.facts).toEqual({ severity: "medium", published: "2026-03-01T10:00:00.000Z" });
  });

  const hostile: Array<[string, string, string]> = [
    ["dyp nesting", "[".repeat(190_000), "too_deep"],
    ["dyp nesting i objekter", `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`, "too_deep"],
    ["ødelagt JSON", '{"id": "x", ', "malformed"],
    ["tekst", "<html></html>", "malformed"],
    ["feil type på id", JSON.stringify({ id: 5 }), "wrong_shape"],
    ["affected er ikke en liste", JSON.stringify({ id: "A-1", affected: "x" }), "wrong_shape"],
    ["package har feil type", JSON.stringify({ id: "A-1", affected: [{ package: { ecosystem: 1, name: "x" } }] }), "wrong_shape"],
    ["element i lista er ikke et objekt", JSON.stringify([record(), null]), "wrong_shape"],
    ["tall", "42", "wrong_shape"]
  ];
  for (const [name, body, error] of hostile) {
    it(`avviser fiendtlig inndata (${name}) i lineær tid: ${error}`, () => {
      const r = timed(osvJsonAdapter, body);
      expect(r.error).toBe(error);
      expect(r.entries).toEqual([]);
    });
  }

  it("et dokument over størrelsestaket (200 000 tegn) avvises før parsing, også for pakkeregisteret", () => {
    const padded = `[${" ".repeat(200_000)}]`;
    for (const adapter of [osvJsonAdapter, registryJsonAdapter]) expect(timed(adapter, padded).error).toBe("too_large");
    expect(timed(osvJsonAdapter, `[${" ".repeat(199_000)}]`).error).toBeNull();
  });

  it("grenser: høyst 100 elementer, resten merkes avkortet", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `GHSA-${i}-aaaa-bbbb` }));
    const r = timed(osvJsonAdapter, JSON.stringify(many));
    expect(r.entries).toHaveLength(RADAR_MAX_ENTRIES);
    expect(r.truncated).toBe(true);
  });

  it("dybdekontrollen ignorerer klammer inne i tekststrenger og håndterer escapede anførselstegn", () => {
    expect(jsonDepthExceeds(JSON.stringify({ a: "[[[[[[[[[[\"{{{{" }), 2)).toBe(false);
    expect(jsonDepthExceeds("[[[1]]]", 2)).toBe(true);
    expect(jsonDepthExceeds("[[1]]", 2)).toBe(false);
  });
});

describe("pakkeregister-adapteren", () => {
  const npm = {
    name: "eksempel-pakke",
    description: "Et eksempel",
    "dist-tags": { latest: "2.0.0" },
    versions: { "1.0.0": {}, "2.0.0": {} },
    time: { created: "2025-01-01T00:00:00Z", "1.0.0": "2025-01-01T00:00:00Z", "2.0.0": "2026-01-01T00:00:00Z" }
  };

  it("npm-formen: siste versjon er elementet; alle versjoner er påstander (kun til verifikasjon)", () => {
    const r = parse(registryJsonAdapter, JSON.stringify(npm));
    expect(r.error).toBeNull();
    expect(r.entries).toEqual([
      { key: "npm|eksempel-pakke", title: "eksempel-pakke 2.0.0", summary: "Et eksempel", facts: { ecosystem: "npm", package: "eksempel-pakke", version: "2.0.0", published: "2026-01-01T00:00:00.000Z" }, scan: ["eksempel-pakke", "2.0.0"], uncut: ["eksempel-pakke", "2.0.0", "Et eksempel"] }
    ]);
    expect(r.claims.map((c) => c.version)).toEqual(["1.0.0", "2.0.0"]);
  });

  it("npm-formen uten `versions` bruker `time`-nøklene (ikke created/modified)", () => {
    const r = parse(registryJsonAdapter, JSON.stringify({ ...npm, versions: undefined }));
    expect(r.claims.map((c) => c.version)).toEqual(["1.0.0", "2.0.0"]);
  });

  it("pypi-formen: navnet normaliseres (PEP 503) og versjonen legges til blant påstandene", () => {
    const doc = { info: { name: "Eksempel.Pakke", version: "3.1", summary: "x" }, releases: { "3.0": [] }, urls: [{ upload_time_iso_8601: "2026-05-05T05:05:05.000000Z" }] };
    const r = parse(registryJsonAdapter, JSON.stringify(doc));
    expect(r.entries[0]!.facts).toEqual({ ecosystem: "pypi", package: "eksempel-pakke", version: "3.1", published: "2026-05-05T05:05:05.000Z" });
    expect(r.claims.map((c) => c.version)).toEqual(["3.0", "3.1"]);
  });

  const hostile: Array<[string, string, string]> = [
    ["dyp nesting", "{".repeat(190_000), "too_deep"],
    ["feil type på name", JSON.stringify({ name: 5, "dist-tags": { latest: "1.0.0" } }), "wrong_shape"],
    ["ingen kjent form", JSON.stringify({ hei: 1 }), "wrong_shape"],
    ["liste", "[]", "wrong_shape"],
    ["ødelagt", "{", "malformed"]
  ];
  for (const [name, body, error] of hostile) {
    it(`avviser fiendtlig inndata (${name}) i lineær tid: ${error}`, () => {
      const r = timed(registryJsonAdapter, body);
      expect(r.error).toBe(error);
      expect(r.entries).toEqual([]);
    });
  }

  it("grense: høyst 2 000 påstander (de nyeste), resten merkes avkortet", () => {
    const versions = Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [`1.0.${i}`, {}]));
    const r = parse(registryJsonAdapter, JSON.stringify({ name: "p", "dist-tags": { latest: "1.0.2999" }, versions }));
    expect(r.claims).toHaveLength(2_000);
    expect(r.claims.at(-1)!.version).toBe("1.0.2999");
    expect(r.truncated).toBe(true);
  });
});

describe("kutt ved ordgrense", () => {
  it("fjerner hele det halve ordet; kort tekst og kutt ved en grense røres ikke", () => {
    expect(cutAtWord("abc def", 5)).toBe("abc ");
    expect(cutAtWord("abc def", 4)).toBe("abc ");
    expect(cutAtWord("abc def", 3)).toBe("abc");
    expect(cutAtWord("abc def", 7)).toBe("abc def");
    expect(cutAtWord("abcdef", 3)).toBe("");
    expect(cutAtWord("", 0)).toBe("");
  });

  it("skript uten ordmellomrom kuttes som før, og et surrogatpar deles aldri", () => {
    const han = String.fromCodePoint(0x4e2d).repeat(10);
    expect(cutAtWord(han, 4)).toBe(han.slice(0, 4));
    const emoji = String.fromCodePoint(0x1f600);
    expect(cutAtWord(`a ${emoji}${emoji}`, 3)).toBe("a ");
  });
});

describe("det en grense utelater, telles", () => {
  const record = (i: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: `GHSA-${i}-aaaa-bbbb`, ...extra });
  const affected = (packages: number, versions = 1): unknown[] =>
    Array.from({ length: packages }, (_, p) => ({ package: { ecosystem: "npm", name: `p${p}` }, ranges: [{ type: "SEMVER", events: Array.from({ length: versions }, (_, v) => ({ fixed: `1.${v}.0` })) }] }));

  it("OSV: varsler, pakker, fiksede versjoner og elementer forbi takene telles; tilbaketrukne telles ikke", () => {
    const many = [...Array.from({ length: 130 }, (_, i) => record(i)), record(999, { withdrawn: "2026-01-01T00:00:00Z" })];
    expect(parse(osvJsonAdapter, JSON.stringify(many))).toMatchObject({ dropped: 30, truncated: true, withdrawn: ["GHSA-999-aaaa-bbbb"] });
    expect(parse(osvJsonAdapter, JSON.stringify(record(1, { affected: affected(25) })))).toMatchObject({ dropped: 5, truncated: true });
    expect(parse(osvJsonAdapter, JSON.stringify(record(1, { affected: affected(1, 12) })))).toMatchObject({ dropped: 2, truncated: true });
    // 8 varsler med 20 pakker hver: 160 elementer, høyst 100 leses.
    expect(parse(osvJsonAdapter, JSON.stringify(Array.from({ length: 8 }, (_, i) => record(i, { affected: affected(20) }))))).toMatchObject({ dropped: 60, truncated: true });
    expect(parse(osvJsonAdapter, JSON.stringify([record(1, { affected: affected(2) })]))).toMatchObject({ dropped: 0, truncated: false, withdrawn: [] });
  });

  it("OSV: det utelatte meldes nøyaktig (varselet, og pakken når bare den ble kuttet)", () => {
    const cut = parse(osvJsonAdapter, JSON.stringify([record(1, { affected: affected(21) }), record(2, { affected: affected(1, 11) })]));
    expect(cut.unread).toEqual([
      { advisory_id: "GHSA-1-aaaa-bbbb", ecosystem: "npm", package: "p20" },
      { advisory_id: "GHSA-2-aaaa-bbbb", ecosystem: "npm", package: "p0" }
    ]);
    expect(parse(osvJsonAdapter, JSON.stringify(Array.from({ length: 101 }, (_, i) => record(i)))).unread).toEqual([{ advisory_id: "GHSA-100-aaaa-bbbb" }]);
    expect(parse(osvJsonAdapter, JSON.stringify([record(1, { affected: affected(2) })])).unread).toEqual([]);
  });

  it("OSV: lista over det utelatte har et tak, og en overskridelse meldes", () => {
    const many = (count: number): string => JSON.stringify(Array.from({ length: count }, (_, i) => record(i)));
    // 100 leses; 2 000 utelatte får plass på lista.
    const full = parse(osvJsonAdapter, many(2_100));
    expect([full.unread.length, full.unreadOverflow, full.dropped]).toEqual([2_000, false, 2_000]);
    const over = parse(osvJsonAdapter, many(2_600));
    expect([over.unread.length, over.unreadOverflow, over.dropped]).toEqual([2_000, true, 2_500]);
  });

  it("OSV: tilbaketrekkinger leses av hele lista, også forbi elementtaket", () => {
    const list = [...Array.from({ length: 100 }, (_, i) => record(i)), record(500, { withdrawn: "2026-01-01T00:00:00Z" }), record(501, { withdrawn: "2026-01-01T00:00:00Z", id: "ikke en id" })];
    expect(parse(osvJsonAdapter, JSON.stringify(list))).toMatchObject({ dropped: 0, truncated: false, withdrawn: ["GHSA-500-aaaa-bbbb"] });
    const huge = Array.from({ length: 2_100 }, (_, i) => ({ id: `GHSA-${i}-x`, withdrawn: "2" }));
    const r = parse(osvJsonAdapter, JSON.stringify(huge));
    expect([r.withdrawn.length, r.dropped, r.truncated]).toEqual([2_000, 100, true]);
  });

  it("Atom: oppføringer forbi taket telles, og en ødelagt hale forkaster hele dokumentet", () => {
    expect(timed(atomAdapter, atom("<entry><title>t</title></entry>".repeat(150)))).toMatchObject({ error: null, dropped: 50, truncated: true });
    expect(timed(atomAdapter, atom(`${"<entry><title>t</title></entry>".repeat(150)}<entry/>`))).toMatchObject({ dropped: 51 });
    expect(timed(atomAdapter, atom(`${"<entry><title>t</title></entry>".repeat(150)}<entry>`)).error).toBe("malformed");
  });
});
