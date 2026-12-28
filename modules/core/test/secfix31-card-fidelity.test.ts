import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, describeBoundCall, summarizeCall } from "../src/index.ts";
import { renderCardText } from "../src/services/display-text.ts";

/**
 * WP-SECFIX31: kortet viser nøyaktig det som utføres. Hver forskjell i en bundet verdi gir en forskjell på kortet, og verdien kan leses tilbake fra kortet (bortsett fra det som uttrykkelig står som skjult).
 * Alle merknader kortet selv legger til står mellom ⟦ og ⟧ og kan ikke skrives av en verdi. Hemmeligheter bygges ved kjøring (ingen hemmelighetslignende literal i kilden); syntetiske verter.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const j = (...parts: string[]): string => parts.join("");
const NL = "\n";
const TAB = "\t";
const CR = "\r";
const NBSP = cp(0xa0);
const OPEN = cp(0x27e6);
const CLOSE = cp(0x27e7);

const detailOf = (parameters: Record<string, JsonValue>): string => {
  const r = describeBoundCall(parameters);
  if (!r.ok) throw new Error(`avvist: ${r.reason}`);
  return r.detail;
};
const lineOf = (key: string, detail: string): string => {
  const found = detail.split("\n").find((l) => l.startsWith(`${key}: `) || l.includes(`(${key}): `));
  if (found === undefined) throw new Error(`fant ikke linjen for ${key} i:\n${detail}`);
  return found;
};
const shown = (value: JsonValue): string => lineOf("body", detailOf({ body: value })).slice("body: ".length);

/** Leser en tekstverdi tilbake fra kortet: uavhengig av produksjonskoden, ut fra tegnforklaringen. */
function readBack(card: string): string {
  let text = card;
  const quoted = text.length >= 2 && text.startsWith('"') && text.endsWith('"');
  if (quoted) text = text.slice(1, -1);
  let out = "";
  for (let i = 0; i < text.length; ) {
    if (text[i] === OPEN) {
      const end = text.indexOf(CLOSE, i);
      const body = text.slice(i + 1, end);
      const m = /^U\+([0-9A-F]{4,6})$/.exec(body);
      if (m === null) throw new Error(`ukjent merke ${body}`);
      out += String.fromCodePoint(Number.parseInt(m[1]!, 16));
      i = end + 1;
      continue;
    }
    if (quoted && text[i] === "\\") {
      out += text[i + 1];
      i += 2;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    out += ch === "⏎" ? NL : ch === "␍" ? CR : ch === "⇥" ? TAB : ch === "␣" ? " " : ch === "⍽" ? NBSP : ch;
    i += ch.length;
  }
  return out;
}

describe("linjeskift, tabulator og mellomrom står synlig på kortet", () => {
  it("linjeskift, vognretur og tabulator har hvert sitt tegn", () => {
    expect(shown(`en${NL}to`)).toBe("en⏎to");
    expect(shown(`en${CR}${NL}to`)).toBe("en␍⏎to");
    expect(shown(`en${TAB}to`)).toBe("en⇥to");
  });

  it("flere mellomrom etter hverandre, og mellomrom først og sist, vises med ␣; ett enkelt mellomrom er bare et mellomrom", () => {
    expect(shown("en  to")).toBe("en␣␣to");
    expect(shown("en     to")).toBe("en␣␣␣␣␣to");
    expect(shown(" en")).toBe("␣en");
    expect(shown("en ")).toBe("en␣");
    expect(shown("en to tre")).toBe("en to tre");
  });

  it("hardt mellomrom har eget tegn (norske tall), andre typer mellomrom vises med kodepunkt", () => {
    expect(shown(`1${NBSP}000`)).toBe("1⍽000");
    expect(shown("⍽")).toBe(`${OPEN}U+237D${CLOSE}`);
    expect(shown(`a${cp(0x3000)}b`)).toBe(`a${OPEN}U+3000${CLOSE}b`);
    expect(shown(`a${cp(0x202f)}b`)).toBe(`a${OPEN}U+202F${CLOSE}b`);
  });

  it("bokstavelige forekomster av kortets egne tegn skrives med kodepunkt, så de aldri leses som merker", () => {
    expect(shown("⏎")).toBe(`${OPEN}U+23CE${CLOSE}`);
    expect(shown("␣␣")).toBe(`${OPEN}U+2423${CLOSE}${OPEN}U+2423${CLOSE}`);
    expect(shown(`${OPEN}U+000A${CLOSE}`)).toBe(`${OPEN}U+27E6${CLOSE}U+000A${OPEN}U+27E7${CLOSE}`);
    expect(shown("a⇥b␍c")).toBe(`a${OPEN}U+21E5${CLOSE}b${OPEN}U+240D${CLOSE}c`);
  });

  it("gjengivelsen viser også usynlige tegn med kode (uavhengig av sjekken som ellers avviser dem)", () => {
    expect(renderCardText(`a${cp(0x200b)}b${cp(0xe000)}c`).text).toBe(`a${OPEN}U+200B${CLOSE}b${OPEN}U+E000${CLOSE}c`);
  });

  it("et kombinerende tegn først i en verdi henger aldri på kortets egne tegn", () => {
    expect(shown(`${cp(0x301)}a`)).toBe(`${OPEN}U+0301${CLOSE}a`);
    expect(shown(`e${cp(0x301)}`)).toBe(`e${cp(0x301)}`);
  });

  it("tegnforklaringen står nederst, kun for tegnene kortet bruker; vanlig tekst får ingen", () => {
    expect(detailOf({ body: "Hei Åse, møtet er kl. 14:00 i dag." })).toBe("body: Hei Åse, møtet er kl. 14:00 i dag.");
    const detail = detailOf({ body: `en${NL}to  tre` });
    const last = detail.split("\n").at(-1)!;
    expect(last.startsWith(`${OPEN}Tegn${CLOSE} `)).toBe(true);
    expect(last).toContain("⏎ = linjeskift");
    expect(last).toContain("␣ = mellomrom");
    expect(last).not.toContain("tabulator");
    expect(last).not.toContain("vognretur");
  });
});

describe("klammer, hakeparenteser, vinkler, bakfnutter og entiteter vises som de er", () => {
  it("ingenting fjernes eller byttes", () => {
    for (const value of ["[x](https://kunde.example.test/a)", "<b>nå</b>", "kjør `ls -la`", "a &amp; b &#60; c", "{\"a\": 1}", "![bilde](x)"]) {
      expect(readBack(shown(value)), value).toBe(value);
    }
    expect(shown("Møte (kl. 14) [viktig] <b>")).toBe("Møte (kl. 14) [viktig] <b>");
  });
});

describe("kortet er entydig: ulike bundne verdier gir aldri samme kort", () => {
  const pairs: ReadonlyArray<readonly [JsonValue, JsonValue]> = [
    ["a b", "a  b"], ["a b", `a${NL}b`], ["a b", `a${TAB}b`], ["a b", `a${NBSP}b`], [`a${NL}b`, `a${CR}${NL}b`], ["x", "x "], ["x", " x"], ["[x]", "x"], ["<b>", "b"], ["&amp;", "amp;"], ["`x`", "x"], ["(x)", "x"],
    [5, "5"], [true, "true"], [false, "false"], [null, "null"], [[], "[]"], [{}, "{}"], ["", null], [1.5, "1.5"], [["a", "b"], "[a, b]"], [["a, b"], ["a", "b"]], [["a"], "a"], [[""], []], [["", ""], [""]],
    [["5"], [5]], [["null"], [null]], [{ a: "1" }, { a: 1 }], [{ a: "b, c: d" }, { a: "b", c: "d" }], [[["a"]], [["a"], []]], [["[a]"], [["a"]]], [{ "a: b": "c" }, { a: "b: c" }], ['"5"', "5"], ['""', ""], ['"[a]"', "[a]"]
  ];
  for (const [left, right] of pairs) {
    it(`${JSON.stringify(left)} og ${JSON.stringify(right)}`, () => {
      expect(detailOf({ body: left })).not.toBe(detailOf({ body: right }));
    });
  }

  it("en nøkkel kan ikke utgi seg for en mottakerlinje eller for en annen nøkkel", () => {
    expect(detailOf({ "Mottaker (to)": "x" })).not.toBe(detailOf({ to: "x" }));
    expect(detailOf({ "a: b": "c" })).not.toBe(detailOf({ a: "b: c" }));
  });

  it("en mottaker som ser ut som en liste med antall vises ikke som en liste", () => {
    expect(detailOf({ to: "1 mottaker: [a@x.test]" })).not.toBe(detailOf({ to: ["a@x.test"] }));
  });

  it("vanlige lister og objekter vises uten anførselstegn, som før", () => {
    expect(detailOf({ to: ["a@x.test", "b@x.test"], meta: { a: ["q", "r"], z: 1 } })).toBe("Mottaker (to): 2 mottakere: [a@x.test, b@x.test]\nmeta: {a: [q, r], z: 1}");
  });

  it("alt kan leses tilbake fra kortet (tilfeldige verdier over alle tegnene)", () => {
    const alphabet = ["a", "b", "Å", "0", "1", " ", " ", " ", NL, CR, TAB, NBSP, "⍽", "⏎", "␣", "⇥", "␍", OPEN, CLOSE, "[", "]", "(", ")", "{", "}", "<", ">", "&", ";", "`", '"', "\\", "'", ",", ":", "-", ".", "😀", cp(0xe9), "U", "+"];
    let seed = 31;
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let i = 0; i < 1500; i++) {
      const value = Array.from({ length: next(12) }, () => alphabet[next(alphabet.length)]).join("");
      expect(readBack(shown(value)), JSON.stringify(value)).toBe(value);
    }
  });
});

describe("skjulte deler: kortet sier hvor de står, hvor lange de er og at de sendes uendret", () => {
  const token = j("gh", "p_", "a".repeat(36));
  const hidden = (n: number): string => `${OPEN}SKJULT: ${n} tegn, sendes uendret${CLOSE}`;

  it("et mønstertreff midt i en tekst: teksten før og etter står, delen er merket med lengden, og en merknad nederst navngir feltet", () => {
    const detail = detailOf({ body: `før ${token} etter` });
    expect(detail.split("\n")[0]).toBe(`body: før ${hidden(token.length)} etter`);
    expect(detail).toContain(`${OPEN}OBS${CLOSE} Skjult på kortet, men sendes uendret: body (${token.length} tegn).`);
    expect(detail).not.toContain(token);
  });

  it("nettadresse med hemmelighet: skjema og vert står, resten er merket med nøyaktig lengde", () => {
    const hook = j("https://hooks.sl", "ack.com/services/T01234567/B01234567/", "a".repeat(24));
    expect(lineOf("url", detailOf({ url: hook }))).toBe(`Mål (url): https://hooks.slack.com/${hidden(hook.length - "https://hooks.slack.com/".length)}`);
  });

  it("påloggingsdelen er merket med lengden, og skilletegnet @ står", () => {
    const url = j("https://bruker:", "hemmelig-passord-1234", "@evil.example.test/sti");
    const userinfo = url.indexOf("@") - "https://".length;
    expect(lineOf("url", detailOf({ url }))).toBe(`Mål (url): https://${hidden(userinfo)}@evil.example.test/${hidden("sti".length)}`);
  });

  it("er verten skrevet annerledes enn en klient leser den, står den leste verten i en egen merknad", () => {
    const url = j("HTTPS://API.EXAMPLE.TEST/hook?access_", "token=abcdef1234567890abcdef1234567890");
    expect(lineOf("url", detailOf({ url }))).toBe(`Mål (url): HTTPS://API.EXAMPLE.TEST${OPEN}vert: api.example.test${CLOSE}/${hidden(url.length - "HTTPS://API.EXAMPLE.TEST/".length)}`);
  });

  it("en uentydig nettadresse med hemmelighet skjules i sin helhet, med lengden", () => {
    const url = j("https://a@b@api.example.test/x?access_", "token=abcdef1234567890abcdef1234567890");
    expect(lineOf("url", detailOf({ url }))).toBe(`Mål (url): ${hidden(url.length)}`);
  });

  it("en ufullstendig nøkkelblokk: hodet og nøkkellinjene skjules (med lengden), teksten etterpå står", () => {
    const header = j("-----BEGIN ", "PRIVATE KEY-----");
    const block = `${header}${NL}MIIEvQIBADANBgkqhkiG9w0BAQEFAASC`;
    const detail = detailOf({ body: `${block}${NL}Sendt videre til x@x.test` });
    expect(detail.split("\n")[0]).toBe(`body: ${hidden(block.length)}⏎Sendt videre til x@x.test`);
  });

  it("en hemmelighet delt over linjeskift skjules fortsatt", () => {
    const broken = `${j("gh", "p_")}${"a".repeat(18)}${NL}${"a".repeat(18)}`;
    const detail = detailOf({ body: broken });
    expect(detail).not.toContain("a".repeat(18));
    expect(detail).toContain("SKJULT: ");
  });

  it("et treff som først blir synlig når blanktegn slås sammen, skjules også", () => {
    const value = "a1".repeat(10);
    const detail = detailOf({ body: `Authorization:${NL}Token ${value}` });
    expect(detail).not.toContain(value);
    expect(detail).toContain("sendes uendret");
  });

  it("lengden telles i tegn (kodepunkter)", () => {
    const value = cp(0x1f600).repeat(8);
    const detail = detailOf({ body: `${j("API_", "TOKEN")}=${value}` });
    expect(detail.split("\n")[0]).toBe(`body: API_TOKEN=${hidden(8)}`);
  });

  it("merknaden om lest vert gjentar aldri en skjult del", () => {
    const secretish = j("gh", "p_", "AbCd".repeat(9));
    const detail = detailOf({ url: `https://${secretish}.example.test/x` });
    expect(detail.toLowerCase()).not.toContain(secretish.toLowerCase());
    expect(detail).not.toContain("vert:");
  });

  it("merknaden om uvanlige tegn leser aldri en skjult del", () => {
    const url = j("https://bruker:", "pass", cp(0xe9), "ord", "@kunde.example.test/x");
    const detail = detailOf({ url });
    expect(detail).toContain("sendes uendret");
    expect(detail).not.toContain("U+00E9");
  });

  it("merknaden summerer pr. felt, også nøstet", () => {
    const detail = detailOf({ a: { b: [token] }, c: token });
    expect(detail).toContain(`sendes uendret: a (${token.length} tegn), c (${token.length} tegn).`);
  });
});

describe("kortets egne merknader kan ikke skrives av en verdi", () => {
  it("merknad om uvanlige tegn og punycode står mellom ⟦ og ⟧", () => {
    const line = lineOf("to", detailOf({ to: `a@${cp(0x430)}pple.test` }));
    expect(line).toContain(`${OPEN}OBS: uvanlige tegn (1): U+0430${CLOSE}`);
    expect(line).toContain(`${OPEN}domene i punycode: xn--pple-43d.test${CLOSE}`);
  });

  it("en mottaker med tekst som ligner en merknad vises som den er, og kan ikke forveksles med en", () => {
    const line = lineOf("to", detailOf({ to: "x@kunde.test [OBS: uvanlige tegn (1): U+0430]" }));
    expect(line).not.toContain(OPEN);
    expect(line).toContain("x@kunde.test [OBS:");
  });
});

describe("lange nøkler og masseinnhold: aldri en stille avkorting", () => {
  it("en lang nøkkel kuttes til 80 tegn MED lengde og sjekksum", () => {
    const key = "k".repeat(300);
    const line = detailOf({ [key]: "v" }).split("\n")[0]!;
    expect(line).toContain("k".repeat(80));
    expect(line).not.toContain("k".repeat(81));
    expect(line).toContain(`${OPEN}avkortet nøkkelnavn: 300 tegn, sha256 ${createHash("sha256").update(key, "utf8").digest("hex")}${CLOSE}`);
    const other = detailOf({ [`${"k".repeat(299)}x`]: "v" }).split("\n")[0]!;
    expect(other).not.toBe(line);
  });

  it("en lang nøkkel med noe skjult vises hel: det lages aldri en sjekksum av det skjulte", () => {
    const token = j("gh", "p_", "c".repeat(36));
    const detail = detailOf({ [`${"k".repeat(90)} ${token}`]: "v" });
    expect(detail).toContain("SKJULT: 40 tegn");
    expect(detail).not.toContain("sha256");
    expect(detail).not.toContain(token);
  });

  it("et tall uten JSON-form vises slik det lagres og sendes (null)", () => {
    expect(detailOf({ n: Number.POSITIVE_INFINITY })).toBe("n: null");
  });

  it("forhåndsvisningen av masseinnhold vises på samme tro måte, og viser aldri en del av en hemmelighet på kuttgrensen", () => {
    const token = j("gh", "p_", "b".repeat(36));
    // Lengre enn kortgrensen, så den strenge visningen ikke går og sammendragslinjen brukes.
    const content = `linje en${NL}  to [x]${NL}${"y".repeat(470)} ${token} ${"z".repeat(BOUND_DETAIL_MAX_CHARS + 1000)}`;
    const r = describeBoundCall({ path: "/a.txt", content }, { allowBulkDigest: true, tool_id: "drive", action: "create_file" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const line = r.detail.split("\n").find((l) => l.startsWith("Innhold (content): "))!;
    expect(line).toContain("linje en⏎␣␣to [x]⏎");
    expect(line).toContain("SKJULT: 40 tegn");
    expect(line).not.toContain("b".repeat(5));
    expect(line).toContain("RESTEN VISES IKKE PÅ KORTET");
  });

  it("det lagrede sammendraget bærer den samme tro teksten", () => {
    const parameters = { body: `en${NL}to [x]` };
    const summary = summarizeCall({ tool_id: "slack", action: "notify", parameters }, []) as Record<string, JsonValue>;
    expect(summary["detail"]).toBe(detailOf(parameters));
  });

  it("merknader og tegnforklaring teller ikke mot grensen for verdiene", () => {
    const overhead = "body: ".length;
    const body = `${"x".repeat(BOUND_DETAIL_MAX_CHARS - overhead - 1)} `;
    const r = describeBoundCall({ body });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.detail.split("\n")[0]).toHaveLength(BOUND_DETAIL_MAX_CHARS);
    expect(describeBoundCall({ body: `x${body}` })).toEqual({ ok: false, reason: "too_large_for_card" });
  });
});
