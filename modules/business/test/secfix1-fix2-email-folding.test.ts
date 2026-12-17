import { describe, expect, it } from "vitest";
import { extractCounterpartEmails, extractEmailAddress, extractMatchCandidateEmails } from "../src/business-event-sync.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F4): en brettet header (RFC 5322-avfolding: linjeskift + mellomrom/tab) avfoldes til ett mellomrom FØR kontrolltegn-sjekken, så en vanlig lang header ikke gir tapt kontaktkobling. Alt annet er like strengt som før:
 * et linjeskift uten mellomrom/tab etter, en frittstående CR, en tab uten linjeskift foran og ethvert annet kontroll-/formattegn gir fortsatt `null`. Ren funksjon, ingen DB. Syntetiske adresser (`*.test`); kontrolltegn bygges ved kjøring.
 */
const ACCOUNT = "konto@eksempel.test";
const CR = String.fromCodePoint(0x0d);
const LF = String.fromCodePoint(0x0a);
const CRLF = `${CR}${LF}`;
const TAB = String.fromCodePoint(0x09);
const ZERO_WIDTH = String.fromCodePoint(0x200b);

describe("F4: brettede headere avfoldes", () => {
  it("brett midt i et anført visningsnavn gir adressen", () => {
    expect(extractEmailAddress(`"Kari${CRLF} Nordmann" <kari@kunde.test>`)).toBe("kari@kunde.test");
  });

  it("brett foran vinkelparentesen og rundt adressen inne i den gir adressen", () => {
    expect(extractEmailAddress(`Kari Nordmann${CRLF} <kari@kunde.test>`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`"Kari Nordmann"${CRLF} <kari@kunde.test>`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`Kari <${CRLF} kari@kunde.test${CRLF} >`)).toBe("kari@kunde.test");
  });

  it("brett med tab, med flere mellomrom og bart LF (uten CR) gir adressen", () => {
    expect(extractEmailAddress(`Kari${CRLF}${TAB}<kari@kunde.test>`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`Kari${CRLF}   <kari@kunde.test>`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`Kari${LF} <kari@kunde.test>`)).toBe("kari@kunde.test");
  });

  it("flere brett i samme header avfoldes alle", () => {
    expect(extractEmailAddress(`"Kari${CRLF} Nordmann${CRLF} Jr" <kari@kunde.test>`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`Kari${CRLF} Nordmann${LF}${TAB}<kari@kunde.test>`)).toBe("kari@kunde.test");
  });

  it("brett før eller etter hele adressefeltet gir adressen", () => {
    expect(extractEmailAddress(`${CRLF} kari@kunde.test`)).toBe("kari@kunde.test");
    expect(extractEmailAddress(`kari@kunde.test${CRLF} `)).toBe("kari@kunde.test");
  });

  it("brett INNE I selve adressen gir null (adressen er ikke entydig)", () => {
    expect(extractEmailAddress(`kari@kunde${CRLF} .test`)).toBeNull();
    expect(extractEmailAddress(`kari${CRLF} @kunde.test`)).toBeNull();
    expect(extractEmailAddress(`Kari <kari${CRLF} @kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari <kari@${CRLF} kunde.test>`)).toBeNull();
  });

  it("et brett åpner ikke for flere adresser, adresse i uanført visningsnavn eller anførsel som ikke slutter", () => {
    expect(extractEmailAddress(`a@kunde.test,${CRLF} b@kunde.test`)).toBeNull();
    expect(extractEmailAddress(`a@kunde.test${CRLF} <b@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`"uavsluttet${CRLF} <a@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari <a@kunde.test>${CRLF} mer tekst`)).toBeNull();
  });
});

describe("F4: alt som ikke er et brett er like strengt som før", () => {
  it("bart linjeskift (LF, CR, CRLF) uten mellomrom/tab etter gir null", () => {
    for (const eol of [LF, CR, CRLF]) {
      expect(extractEmailAddress(`Kari${eol}<kari@kunde.test>`), JSON.stringify(eol)).toBeNull();
      expect(extractEmailAddress(`Kari <kari@kunde.test>${eol}`), JSON.stringify(eol)).toBeNull();
      expect(extractEmailAddress(`kari@kunde.test${eol}`), JSON.stringify(eol)).toBeNull();
      expect(extractEmailAddress(`${eol}kari@kunde.test`), JSON.stringify(eol)).toBeNull();
    }
  });

  it("frittstående CR (med eller uten mellomrom etter) er ikke et brett", () => {
    expect(extractEmailAddress(`Kari${CR} <kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari${CR}${TAB}<kari@kunde.test>`)).toBeNull();
  });

  it("tab uten foregående linjeskift gir null", () => {
    expect(extractEmailAddress(`Kari${TAB}<kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari ${TAB} <kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`kari@kunde.test${TAB}`)).toBeNull();
  });

  it("tom linje midt i headeren (linjeskift, linjeskift, mellomrom) er ikke et brett", () => {
    expect(extractEmailAddress(`Kari${LF}${LF} <kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari${CRLF}${CRLF} <kari@kunde.test>`)).toBeNull();
  });

  it("ethvert annet kontroll- eller formattegn gir null, også sammen med et gyldig brett", () => {
    expect(extractEmailAddress(`Kari${CRLF} ${ZERO_WIDTH}<kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari${ZERO_WIDTH}${CRLF} <kari@kunde.test>`)).toBeNull();
    expect(extractEmailAddress(`Kari${CRLF} <kari@kunde.test>${String.fromCodePoint(0x00)}`)).toBeNull();
    expect(extractEmailAddress(`Kari${CRLF} <kari@kunde.test>${String.fromCodePoint(0x202e)}`)).toBeNull();
  });

  it("C0/C1-kontrolltegn utenfor brett (NEL U+0085, VT, FF, U+001C-U+001F, DEL og U+0080/U+009F) gir null, også inne i visningsnavnet og sammen med et gyldig brett (SECFIX1 delta-review 2, L-4)", () => {
    for (const cp of [0x0b, 0x0c, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f, 0x80, 0x85, 0x9f]) {
      const ch = String.fromCodePoint(cp);
      const label = `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
      expect(extractEmailAddress(`Kari${ch} <kari@kunde.test>`), `${label} i visningsnavnet`).toBeNull();
      expect(extractEmailAddress(`Kari${CRLF} ${ch}<kari@kunde.test>`), `${label} etter et gyldig brett`).toBeNull();
      expect(extractEmailAddress(`kari@kunde.test${ch}`), `${label} etter bar adresse`).toBeNull();
      expect(extractEmailAddress(`${ch}kari@kunde.test`), `${label} foran bar adresse`).toBeNull();
    }
  });
});

describe("F4: brettede headere gir kontaktkobling gjennom resten av kjeden", () => {
  it("avsender med brettet visningsnavn gir kandidaten (innkommende)", () => {
    expect(extractMatchCandidateEmails({ from: `"Kari${CRLF} Nordmann" <kari@kunde.test>`, to: ACCOUNT, cc: "kjent@kunde.test" }, ACCOUNT)).toEqual(["kari@kunde.test"]);
  });

  it("To/Cc med brettede deler gir motpartene (utgående)", () => {
    const to = `"Nordmann,${CRLF} Kari" <kari@kunde.test>,${CRLF} ola@annen.test`;
    expect(extractMatchCandidateEmails({ from: ACCOUNT, to, sent: "true" }, ACCOUNT).sort()).toEqual(["kari@kunde.test", "ola@annen.test"]);
    expect(extractCounterpartEmails({ to, cc: `${ACCOUNT}` }, ACCOUNT).sort()).toEqual(["kari@kunde.test", "ola@annen.test"]);
  });

  it("brettet From uten brukbar adresse gir fortsatt ingen kandidater", () => {
    expect(extractMatchCandidateEmails({ from: `Kari${CRLF} Nordmann`, to: ACCOUNT }, ACCOUNT)).toEqual([]);
  });
});
