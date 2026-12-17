import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { describeBoundCall, sanitizeParameterValue } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F1): når en nettadresse med en hemmelighet redigeres på kortet, vises KUN verten klienten faktisk bruker (`new URL(...).host`: småbokstaver, IDN som punycode, aldri brukernavn/passord),
 * og bare når adressen er entydig. En adresse ulike klienter kan tolke ulikt (omvendt skråstrek, flere `@` før første `/`, ugyldig port/vert, tom vert) vises som `REDACTED`: tvil = ingenting vises.
 * Hemmeligheter bygges ved kjøring (ingen hemmelighetslignende literal i kilden); syntetiske verter.
 */
const j = (...parts: string[]): string => parts.join("");
const show = (p: Record<string, JsonValue>): string => {
  const r = describeBoundCall(p);
  return r.ok ? r.detail : `DENIED:${r.reason}`;
};
const secret = "a1b2c3d4".repeat(5);
const query = j("access_", "token=", secret);
const withSecret = (base: string): string => `${base}${base.includes("?") ? "&" : "?"}${query}`;
const BACKSLASH = String.fromCharCode(92);
const U_UMLAUT = String.fromCodePoint(0xfc);

/** Adresser der verten er entydig: kortet viser nøyaktig verten klienten bruker, og aldri påloggingsdelen. */
const CLEAR: ReadonlyArray<{ name: string; url: string; shown: string; observed?: true }> = [
  { name: "vanlig adresse", url: withSecret("https://api.example.test/v1/x"), shown: "https://api.example.test/REDACTED" },
  { name: "brukernavn og passord vises aldri", url: withSecret("https://bruker-1:pass-2@api.example.test/v1/x"), shown: "https://api.example.test/REDACTED" },
  { name: "bare brukernavn før @", url: withSecret("https://bruker-1@api.example.test/v1/x"), shown: "https://api.example.test/REDACTED" },
  { name: "port beholdes", url: withSecret("https://api.example.test:8443/hook"), shown: "https://api.example.test:8443/REDACTED" },
  { name: "standardport faller bort slik klienten gjør", url: withSecret("https://api.example.test:443/hook"), shown: "https://api.example.test/REDACTED" },
  { name: "store bokstaver i skjema og vert blir små", url: withSecret("HTTPS://API.EXAMPLE.TEST/hook"), shown: "https://api.example.test/REDACTED" },
  // I et målfelt legger kortet i tillegg på en egen merknad om uvanlige tegn i den opprinnelige verdien (eksisterende oppførsel, låst andre steder): selve visningen av verten er punycode.
  { name: "IDN vises som punycode", url: withSecret(`https://b${U_UMLAUT}cher.example.test/hook`), shown: "https://xn--bcher-kva.example.test/REDACTED", observed: true },
  { name: "en @ etter første skråstrek teller ikke", url: withSecret("https://bruker-1@api.example.test/x?mail=a@b.example.test"), shown: "https://api.example.test/REDACTED" },
  { name: "ikke-standard skjema med vert", url: withSecret("custom://api.example.test/x"), shown: "custom://api.example.test/REDACTED" }
];

/** Adresser ulike klienter kan tolke ulikt, eller som ikke har en brukbar vert: hele adressen vises som `REDACTED`. */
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

describe("F1: kortet viser verten klienten bruker, når adressen er entydig", () => {
  for (const c of CLEAR) {
    it(`${c.name}: bundet parameter`, () => {
      const line = show({ url: c.url });
      if (c.observed) {
        expect(line.startsWith(`Mål (url): ${c.shown}`)).toBe(true);
        expect(line).toContain("[OBS");
      } else {
        expect(line).toBe(`Mål (url): ${c.shown}`);
      }
    });
    it(`${c.name}: fritekstfelt`, () => {
      expect(show({ body: `se ${c.url} nå` })).toBe(`body: se ${c.shown} nå`);
    });
  }

  it("brukernavn og passord står aldri på kortet, og hemmeligheten er borte", () => {
    for (const c of CLEAR) {
      const line = show({ url: c.url });
      expect(line).not.toContain("pass-2");
      expect(line).not.toContain("bruker-1");
      expect(line).not.toContain(secret);
    }
  });
});

describe("F1: uentydig adresse med hemmelighet vises ikke (hele adressen blir REDACTED)", () => {
  for (const c of AMBIGUOUS) {
    it(`${c.name}: bundet parameter`, () => {
      const line = show({ url: c.url });
      expect(line).toBe("Mål (url): REDACTED");
      expect(line).not.toContain(secret);
    });
    it(`${c.name}: fritekstfelt`, () => {
      expect(show({ body: `se ${c.url} nå` })).toBe("body: se REDACTED nå");
    });
  }

  it("ingen av vertene fra en uentydig adresse når kortet", () => {
    for (const c of AMBIGUOUS) {
      const line = show({ url: c.url });
      expect(line).not.toContain("first.example.test");
      expect(line).not.toContain("second.example.test");
      expect(line).not.toContain("://");
    }
  });

  it("flere adresser i en tekst vurderes hver for seg", () => {
    const [ambiguous, clear] = [AMBIGUOUS[0]!.url, CLEAR[0]!.url];
    expect(show({ body: `a ${ambiguous} b ${clear} c` })).toBe("body: a REDACTED b https://api.example.test/REDACTED c");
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
  it("IPv6-vert: verten og porten er lesbare, hemmeligheten er borte (kosmetikk: klammene blir mellomrom)", () => {
    const line = show({ url: withSecret("https://[::1]:8443/hook") });
    expect(line).toContain("::1");
    expect(line).toContain("8443");
    expect(line).toContain("REDACTED");
    expect(line).not.toContain(secret);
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
