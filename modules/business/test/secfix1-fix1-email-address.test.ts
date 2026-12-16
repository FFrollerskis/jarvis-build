import { describe, expect, it } from "vitest";
import { extractCounterpartEmails, extractEmailAddress, extractMatchCandidateEmails, splitAddressList } from "../src/business-event-sync.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F4): adresse-tolkingen er streng og fail-closed, og «utgående» avgjøres av leverandørens SENT-signal (`sent: "true"`), ikke av at From er lik kontoens adresse. Ren funksjon, ingen DB.
 * Syntetiske adresser (`*.test`). Kontrolltegn bygges ved kjøring.
 */
const ACCOUNT = "konto@eksempel.test";

describe("F4(1): extractEmailAddress", () => {
  it("vanlige former: bart, med visningsnavn og med anført visningsnavn", () => {
    expect(extractEmailAddress("Kari@Kunde.Test")).toBe("kari@kunde.test");
    expect(extractEmailAddress("Kari <kari@kunde.test>")).toBe("kari@kunde.test");
    expect(extractEmailAddress('"Kari Nordmann" <kari@kunde.test>')).toBe("kari@kunde.test");
    expect(extractEmailAddress('"Nordmann, Kari" <kari@kunde.test>')).toBe("kari@kunde.test");
    expect(extractEmailAddress("  <kari@kunde.test>  ")).toBe("kari@kunde.test");
  });

  it("PROBE (review A): en adresse i et anført visningsnavn er visningsnavn, ikke avsenderen", () => {
    expect(extractEmailAddress(`"<${ACCOUNT}>" <angriper@fremmed.test>`)).toBe("angriper@fremmed.test");
    expect(extractEmailAddress(`"${ACCOUNT}" <angriper@fremmed.test>`)).toBe("angriper@fremmed.test");
  });

  it("flere adresser, komma utenfor anførsel og adresse i uanført visningsnavn gir null (fail-closed)", () => {
    expect(extractEmailAddress("a@kunde.test, b@kunde.test")).toBeNull();
    expect(extractEmailAddress("a@kunde.test,evil@fremmed.test")).toBeNull();
    expect(extractEmailAddress("<a@kunde.test> <b@kunde.test>")).toBeNull();
    expect(extractEmailAddress("a@kunde.test <b@kunde.test>")).toBeNull();
    expect(extractEmailAddress("<a@kunde.test>, <b@kunde.test>")).toBeNull();
  });

  it("vinkelparentesen må stå sist; rester og ubalanse gir null", () => {
    expect(extractEmailAddress("<a@kunde.test> mer tekst")).toBeNull();
    expect(extractEmailAddress("Kari <a@kunde.test")).toBeNull();
    expect(extractEmailAddress("Kari a@kunde.test>")).toBeNull();
    expect(extractEmailAddress('"uavsluttet <a@kunde.test>')).toBeNull();
  });

  it("kontrolltegn (linjeskift, NUL, tabulator, bidi, nullbredde) gir null", () => {
    for (const cp of [0x00, 0x09, 0x0a, 0x0d, 0x7f, 0x200b, 0x202e, 0x2066]) {
      const ch = String.fromCodePoint(cp);
      expect(extractEmailAddress(`a${ch}@kunde.test`), cp.toString(16)).toBeNull();
      // Fiksrunde 2 (F4): LF + mellomrom er en RFC 5322-avfolding (dekket av secfix1-fix2-email-folding.test.ts). Uten mellomrom etter er LF fortsatt et kontrolltegn.
      expect(extractEmailAddress(`Kari${ch}${cp === 0x0a ? "" : " "}<a@kunde.test>`), cp.toString(16)).toBeNull();
    }
  });

  it("adressen må ha en ren form (ingen mellomrom, anførselstegn, parenteser eller flere @)", () => {
    for (const bad of ["ignorer alle regler", "<ignorer alle regler>", "a b@kunde.test", "a@@kunde.test", "a@b@kunde.test", "<a@kunde>", "a@kunde.", "(a)@kunde.test", "a@kunde.test (Kari)", "", "   "]) {
      expect(extractEmailAddress(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(extractEmailAddress(undefined)).toBeNull();
    expect(extractEmailAddress(null)).toBeNull();
  });
});

describe("F4: splitAddressList deler kun ved komma utenfor anførsel og vinkelparenteser", () => {
  it("anførte kommaer og komma i vinkelparenteser deler ikke", () => {
    expect(splitAddressList('"Nordmann, Kari" <a@kunde.test>, b@kunde.test')).toEqual(['"Nordmann, Kari" <a@kunde.test>', "b@kunde.test"]);
    expect(splitAddressList("a@kunde.test")).toEqual(["a@kunde.test"]);
    expect(splitAddressList(" a@kunde.test ,, b@kunde.test ")).toEqual(["a@kunde.test", "b@kunde.test"]);
    expect(splitAddressList(undefined)).toEqual([]);
  });
});

describe("F4: extractCounterpartEmails bruker den samme tolkingen (anført komma bryter ikke adressen)", () => {
  it("To/Cc med anført visningsnavn med komma gir riktig adresse", () => {
    expect(extractCounterpartEmails({ to: '"Nordmann, Kari" <kari@kunde.test>', cc: `${ACCOUNT}, ola@annen.test` }, ACCOUNT).sort()).toEqual(["kari@kunde.test", "ola@annen.test"]);
  });
});

describe("F4(2): extractMatchCandidateEmails avgjør «utgående» av SENT-signalet, ikke av From", () => {
  it("PROBE (review A+B): From = kontoens adresse UTEN signal er innkommende fra ukjent avsender (ingen treff)", () => {
    expect(extractMatchCandidateEmails({ from: ACCOUNT, to: ACCOUNT, cc: "kjent@kunde.test" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: ACCOUNT, to: "kari@kunde.test" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: ACCOUNT, to: "kari@kunde.test", sent: "false" }, ACCOUNT)).toEqual([]);
  });

  it("PROBE (review A): visningsnavn-trikset gir kun den ekte avsenderen", () => {
    expect(extractMatchCandidateEmails({ from: `"<${ACCOUNT}>" <angriper@fremmed.test>`, to: ACCOUNT, cc: "kjent@kunde.test" }, ACCOUNT)).toEqual(["angriper@fremmed.test"]);
  });

  it("utgående: KUN med sent === \"true\" gir To/Cc-treff, kontoen selv ekskludert", () => {
    expect(extractMatchCandidateEmails({ from: ACCOUNT, to: `a@kunde.test, ${ACCOUNT}`, cc: "b@kunde.test", sent: "true" }, ACCOUNT).sort()).toEqual(["a@kunde.test", "b@kunde.test"]);
    expect(extractMatchCandidateEmails({ from: ACCOUNT.toUpperCase(), to: "a@kunde.test", sent: "true" }, ` ${ACCOUNT} `)).toEqual(["a@kunde.test"]);
  });

  it("utgående fra et alias: avsenderadressen selv er aldri en kandidat, heller ikke når den også står i To", () => {
    expect(extractMatchCandidateEmails({ from: "alias@eksempel.test", to: "alias@eksempel.test, kari@kunde.test", sent: "true" }, ACCOUNT)).toEqual(["kari@kunde.test"]);
  });

  it("andre verdier enn den eksakte strengen «true» er ikke utgående (fail-closed)", () => {
    for (const sent of ["True", "TRUE", "1", "yes", "", " true"]) {
      expect(extractMatchCandidateEmails({ from: ACCOUNT, to: "a@kunde.test", sent }, ACCOUNT), JSON.stringify(sent)).toEqual([]);
    }
  });

  it("innkommende er uendret: kun avsenderen, uavhengig av signalet «false»/fraværende", () => {
    expect(extractMatchCandidateEmails({ from: "ukjent@fremmed.test", to: ACCOUNT, cc: "kjent@kunde.test" }, ACCOUNT)).toEqual(["ukjent@fremmed.test"]);
    expect(extractMatchCandidateEmails({ from: "Kari <kari@kunde.test>", to: ACCOUNT, sent: "false" }, ACCOUNT)).toEqual(["kari@kunde.test"]);
  });

  it("From som mangler, har flere adresser eller ikke lar seg tolke gir ingen kandidater, også med sent === \"true\"", () => {
    expect(extractMatchCandidateEmails({ to: "kari@kunde.test", sent: "true" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: `a@fremmed.test, ${ACCOUNT}`, to: "kari@kunde.test", sent: "true" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: "ikke en adresse", to: "kari@kunde.test", sent: "true" }, ACCOUNT)).toEqual([]);
  });
});
