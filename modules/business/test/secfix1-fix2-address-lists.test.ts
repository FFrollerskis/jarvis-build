import { describe, expect, it } from "vitest";
import { extractCounterpartEmails, extractEmailAddress, extractMatchCandidateEmails, splitAddressList } from "../src/business-event-sync.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F6): pin-tester for adresselister. Komma og semikolon UTENFOR anførsel gir `null` i `extractEmailAddress` også når en vinkelparentes-gruppe står sist (en uanført visningsnavn-del med komma er ikke en tolkbar enkeltadresse),
 * og `splitAddressList` deler bare på komma utenfor anførsel og vinkelparenteser. Før denne testen ble verken `[,;]`-sjekken eller anførselshåndteringen i delingen holdt oppe av noen test: adresseformen avviste de rene tilfellene uansett, og bare
 * formene med en vinkelparentes-gruppe sist avslører at sjekken mangler. Rene funksjoner, ingen DB. Syntetiske adresser (`*.test`).
 */
const ACCOUNT = "konto@eksempel.test";

describe("F6: komma og semikolon utenfor anførsel gir null også med vinkelparentes sist", () => {
  it("uanført visningsnavn med komma gir null (ikke adressen i vinkelparentesen)", () => {
    expect(extractEmailAddress("Nordmann, Kari <kari@x.test>")).toBeNull();
    expect(extractEmailAddress("Kari, <kari@x.test>")).toBeNull();
    expect(extractEmailAddress(",<kari@x.test>")).toBeNull();
  });

  it("uanført visningsnavn med semikolon gir null (ikke adressen i vinkelparentesen)", () => {
    expect(extractEmailAddress("Foo; Bar <a@x.test>")).toBeNull();
    expect(extractEmailAddress("Foo;<a@x.test>")).toBeNull();
    expect(extractEmailAddress(";<a@x.test>")).toBeNull();
  });

  it("komma eller semikolon FØR en anført del gir fortsatt null", () => {
    expect(extractEmailAddress('Nordmann, "Kari" <kari@x.test>')).toBeNull();
    expect(extractEmailAddress('Foo; "Bar" <a@x.test>')).toBeNull();
  });

  it("kontroll: komma og semikolon INNE I anførsel er visningsnavn og gir adressen", () => {
    expect(extractEmailAddress('"Nordmann, Kari" <kari@x.test>')).toBe("kari@x.test");
    expect(extractEmailAddress('"Foo; Bar" <a@x.test>')).toBe("a@x.test");
    expect(extractEmailAddress('"Nordmann, Kari; Jr." <kari@x.test>')).toBe("kari@x.test");
    expect(extractEmailAddress('"Foo \\" ; Bar, Baz" <a@x.test>')).toBe("a@x.test");
  });

  it("kontroll: en ren adresse og en adresse med et enkelt visningsnavn uten tegnsetting gir adressen", () => {
    expect(extractEmailAddress("kari@x.test")).toBe("kari@x.test");
    expect(extractEmailAddress("Kari Nordmann <kari@x.test>")).toBe("kari@x.test");
  });
});

describe("F6: samme regler gjennom samleoppslagene (From er fail-closed, lister deles først)", () => {
  it("From med uanført komma eller semikolon gir ingen kandidater", () => {
    expect(extractMatchCandidateEmails({ from: "Nordmann, Kari <kari@x.test>" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: "Foo; Bar <a@x.test>" }, ACCOUNT)).toEqual([]);
    expect(extractMatchCandidateEmails({ from: '"Nordmann, Kari" <kari@x.test>' }, ACCOUNT)).toEqual(["kari@x.test"]);
  });

  it("en listedel med semikolon utenfor anførsel gir ingen motpart (semikolon deler ikke listen)", () => {
    expect(extractCounterpartEmails({ to: "Foo; Bar <a@x.test>" }, ACCOUNT)).toEqual([]);
    expect(extractCounterpartEmails({ cc: "Foo; Bar <a@x.test>, b@x.test" }, ACCOUNT)).toEqual(["b@x.test"]);
    expect(extractCounterpartEmails({ to: '"Foo; Bar" <a@x.test>' }, ACCOUNT)).toEqual(["a@x.test"]);
  });

  it("et uanført komma i en liste er en listeskille: bare delen som er en gyldig adresse blir med", () => {
    expect(extractCounterpartEmails({ to: "Nordmann, Kari <kari@x.test>" }, ACCOUNT)).toEqual(["kari@x.test"]);
    expect(extractCounterpartEmails({ to: '"Nordmann, Kari" <kari@x.test>' }, ACCOUNT)).toEqual(["kari@x.test"]);
  });
});

describe("F6: splitAddressList og anførsel", () => {
  it("et anført komma deler ikke, heller ikke med escapet anførselstegn inni", () => {
    expect(splitAddressList('"Support, Team" <support@x.test>')).toEqual(['"Support, Team" <support@x.test>']);
    expect(splitAddressList('"A \\", B" <a@x.test>, c@x.test')).toEqual(['"A \\", B" <a@x.test>', "c@x.test"]);
    expect(splitAddressList('"Støtte, Team" <support@x.test>, "Salg, Team" <salg@x.test>')).toEqual(['"Støtte, Team" <support@x.test>', '"Salg, Team" <salg@x.test>']);
  });

  it("et komma i en vinkelparentes deler ikke; komma utenfor deler", () => {
    expect(splitAddressList("Team <a@x.test,b@x.test>, c@x.test")).toEqual(["Team <a@x.test,b@x.test>", "c@x.test"]);
    expect(splitAddressList("a@x.test,b@x.test")).toEqual(["a@x.test", "b@x.test"]);
  });

  it("anførsel som aldri avsluttes gjør resten til én del (fail-closed: delen er ikke tolkbar)", () => {
    const parts = splitAddressList('"Støtte, Team <support@x.test>, b@x.test');
    expect(parts).toHaveLength(1);
    expect(extractEmailAddress(parts[0])).toBeNull();
  });
});
