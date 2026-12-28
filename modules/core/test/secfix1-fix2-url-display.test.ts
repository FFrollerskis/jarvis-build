import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { describeBoundCall, sanitizeParameterValue } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F1): når en nettadresse med en hemmelighet skjules på kortet, vises KUN skjema og vert, og bare når adressen er entydig. Påloggingsdelen (brukernavn/passord) og alt etter verten skjules alltid.
 * En adresse ulike klienter kan tolke ulikt (omvendt skråstrek, flere `@` før første `/`, ugyldig port/vert, tom vert) skjules i sin helhet: tvil = ingenting vises.
 * WP-SECFIX31: verten står slik den er skrevet (det er de bytene som sendes); leser en klient den annerledes (små bokstaver, punycode, standardport), står den leste verten i en egen ⟦vert: …⟧-merknad. Hver skjult del viser lengden og at den
 * sendes uendret. Hemmeligheter bygges ved kjøring (ingen hemmelighetslignende literal i kilden); syntetiske verter.
 */
const j = (...parts: string[]): string => parts.join("");
const show = (p: Record<string, JsonValue>): string => {
  const r = describeBoundCall(p);
  return r.ok ? r.detail : `DENIED:${r.reason}`;
};
/** Verdilinjen(e) uten merknaden nederst. */
const firstLine = (p: Record<string, JsonValue>): string => show(p).split("\n")[0]!;
const hidden = (n: number): string => `⟦SKJULT: ${n} tegn, sendes uendret⟧`;
const secret = "a1b2c3d4".repeat(5);
const query = j("access_", "token=", secret);
const withSecret = (base: string): string => `${base}${base.includes("?") ? "&" : "?"}${query}`;
const BACKSLASH = String.fromCharCode(92);
const U_UMLAUT = String.fromCodePoint(0xfc);

/** Forventet visning av en entydig adresse: `skjema://[skjult@]vert[merknad]/skjult`, med nøyaktige lengder. */
function view(url: string, host: string, extra: { userinfo?: string; note?: string } = {}): string {
  const scheme = url.slice(0, url.indexOf("://"));
  const user = extra.userinfo === undefined ? "" : `${extra.userinfo}@`;
  const literal = `${scheme}://${user}${host}/`;
  if (!url.startsWith(literal)) throw new Error(`testadressen starter ikke med ${literal}`);
  const shownUser = extra.userinfo === undefined ? "" : `${hidden(extra.userinfo.length)}@`;
  const note = extra.note === undefined ? "" : `⟦vert: ${extra.note}⟧`;
  return `${scheme}://${shownUser}${host}${note}/${hidden(url.length - literal.length)}`;
}

interface Clear { name: string; url: string; host: string; userinfo?: string; note?: string; observed?: true }
/** Adresser der verten er entydig: kortet viser skjema og vert som skrevet, og aldri påloggingsdelen. */
const CLEAR: ReadonlyArray<Clear> = [
  { name: "vanlig adresse", url: withSecret("https://api.example.test/v1/x"), host: "api.example.test" },
  { name: "brukernavn og passord vises aldri", url: withSecret("https://bruker-1:pass-2@api.example.test/v1/x"), host: "api.example.test", userinfo: "bruker-1:pass-2" },
  { name: "bare brukernavn før @", url: withSecret("https://bruker-1@api.example.test/v1/x"), host: "api.example.test", userinfo: "bruker-1" },
  { name: "port beholdes", url: withSecret("https://api.example.test:8443/hook"), host: "api.example.test:8443" },
  { name: "standardport faller bort slik klienten gjør", url: withSecret("https://api.example.test:443/hook"), host: "api.example.test:443", note: "api.example.test" },
  { name: "store bokstaver i skjema og vert", url: withSecret("HTTPS://API.EXAMPLE.TEST/hook"), host: "API.EXAMPLE.TEST", note: "api.example.test" },
  // I et målfelt legger kortet i tillegg på en egen merknad om uvanlige tegn i den opprinnelige verdien (eksisterende oppførsel, låst andre steder): verten en klient leser er punycode.
  { name: "IDN leses som punycode", url: withSecret(`https://b${U_UMLAUT}cher.example.test/hook`), host: `b${U_UMLAUT}cher.example.test`, note: "xn--bcher-kva.example.test", observed: true },
  { name: "en @ etter første skråstrek teller ikke", url: withSecret("https://bruker-1@api.example.test/x?mail=a@b.example.test"), host: "api.example.test", userinfo: "bruker-1" },
  { name: "ikke-standard skjema med vert", url: withSecret("custom://api.example.test/x"), host: "api.example.test" }
];

/** Adresser ulike klienter kan tolke ulikt, eller som ikke har en brukbar vert: hele adressen skjules. */
const AMBIGUOUS: ReadonlyArray<{ name: string; url: string }> = [
  { name: "omvendt skråstrek rett før @", url: withSecret(`https://first.example.test${BACKSLASH}@second.example.test/hook`) },
  { name: "omvendt skråstrek i stedet for skråstrek", url: withSecret(`https://first.example.test${BACKSLASH}second.example.test/hook`) },
  { name: "omvendt skråstrek etter første skråstrek", url: withSecret(`https://first.example.test/${BACKSLASH}@second.example.test/hook`) },
  { name: "omvendt skråstrek bare i spørringen", url: withSecret(`https://api.example.test/hook?sti=a${BACKSLASH}b`) },
  { name: "to @ før første skråstrek", url: withSecret("https://a@b@api.example.test/hook") },
  { name: "to @ med påloggingsform", url: withSecret("https://x:y@z@api.example.test/hook") },
  { name: "to @ uten skråstrek før spørringen", url: `https://a@b@api.example.test?${query}` },
  { name: "ugyldig port (for stor)", url: withSecret("https://api.example.test:99999/hook") },
  { name: "ugyldig port (ikke tall)", url: withSecret("https://api.example.test:abc/hook") },
  { name: "ugyldig vert (prosentkodet @)", url: withSecret("https://first.example.test%40second.example.test/hook") },
  { name: "tom vert (file)", url: withSecret("file:///tmp/ledger.txt") },
  { name: "påloggingsdel uten vert", url: withSecret("https://bruker-1:pass-2@/hook") }
];

describe("F1: kortet viser verten, når adressen er entydig", () => {
  for (const c of CLEAR) {
    const expected = view(c.url, c.host, c);
    it(`${c.name}: bundet parameter`, () => {
      const line = firstLine({ url: c.url });
      if (c.observed) {
        expect(line.startsWith(`Mål (url): ${expected}`)).toBe(true);
        expect(line).toContain("⟦OBS: uvanlige tegn");
      } else {
        expect(line).toBe(`Mål (url): ${expected}`);
      }
    });
    it(`${c.name}: fritekstfelt`, () => {
      expect(firstLine({ body: `se ${c.url} nå` })).toBe(`body: se ${expected} nå`);
    });
  }

  it("brukernavn og passord står aldri på kortet, og hemmeligheten er borte", () => {
    for (const c of CLEAR) {
      const card = show({ url: c.url });
      expect(card).not.toContain("pass-2");
      expect(card).not.toContain("bruker-1");
      expect(card).not.toContain(secret);
    }
  });
});

describe("F1: uentydig adresse med hemmelighet vises ikke (hele adressen skjules)", () => {
  for (const c of AMBIGUOUS) {
    it(`${c.name}: bundet parameter`, () => {
      expect(firstLine({ url: c.url })).toBe(`Mål (url): ${hidden(c.url.length)}`);
      expect(show({ url: c.url })).not.toContain(secret);
    });
    it(`${c.name}: fritekstfelt`, () => {
      expect(firstLine({ body: `se ${c.url} nå` })).toBe(`body: se ${hidden(c.url.length)} nå`);
    });
  }

  it("ingen av vertene fra en uentydig adresse når kortet", () => {
    for (const c of AMBIGUOUS) {
      const card = show({ url: c.url });
      expect(card).not.toContain("first.example.test");
      expect(card).not.toContain("second.example.test");
      expect(card).not.toContain("://");
    }
  });

  it("flere adresser i en tekst vurderes hver for seg", () => {
    const [ambiguous, clear] = [AMBIGUOUS[0]!.url, CLEAR[0]!];
    expect(firstLine({ body: `a ${ambiguous} b ${clear.url} c` })).toBe(`body: a ${hidden(ambiguous.length)} b ${view(clear.url, clear.host)} c`);
  });
});

describe("F1: invarianten: det som vises er enten REDACTED eller nøyaktig verten klienten bruker", () => {
  it("for hver adresse i begge tabellene", () => {
    for (const { url } of [...CLEAR, ...AMBIGUOUS]) {
      const view = sanitizeParameterValue(url, 400);
      let expected = "REDACTED";
      try {
        const u = new URL(url);
        if (u.host !== "" && !url.includes(BACKSLASH) && url.slice(url.indexOf("://") + 3).split("/")[0]!.split("@").length <= 2) expected = `${u.protocol}//${u.host}/REDACTED`;
      } catch {
        // ugyldig adresse: forventet visning er REDACTED
      }
      expect(view).toBe(expected);
    }
  });

  it("sanitizeParameterValue er idempotent på resultatet for hver adresse", () => {
    for (const { url } of [...CLEAR, ...AMBIGUOUS]) {
      const once = sanitizeParameterValue(url, 400);
      expect(sanitizeParameterValue(once, 400)).toBe(once);
    }
  });
});

describe("F1: grensetilfeller som ikke endres", () => {
  it("IPv6-vert: verten står med klammene, hemmeligheten er borte", () => {
    const url = withSecret("https://[::1]:8443/hook");
    expect(firstLine({ url })).toBe(`Mål (url): ${view(url, "[::1]:8443")}`);
    expect(show({ url })).not.toContain(secret);
  });

  it("uten skjema er det ingen adresse: hemmeligheten byttes på stedet, resten står", () => {
    expect(sanitizeParameterValue(withSecret("api.example.test/hook"), 400)).toBe("api.example.test/hook?access_token=REDACTED");
  });

  it("en adresse uten hemmelighet vises ordrett, også når den er uentydig (ingenting er skjult)", () => {
    const plain = `https://first.example.test${BACKSLASH}@second.example.test/hook`;
    expect(sanitizeParameterValue(plain, 400)).toBe(plain);
    expect(sanitizeParameterValue("https://kunde.example.test/side?x=1", 400)).toBe("https://kunde.example.test/side?x=1");
  });
});
