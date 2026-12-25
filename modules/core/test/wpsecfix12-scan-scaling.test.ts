import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { scanForSecrets, scanWrittenCards } from "../src/services/secret-scan.ts";
import { bestCpuMs } from "./support/scaling.ts";

/**
 * WP-SECFIX12: skanneren kjøres også på fritekst leverandører sender (skrevet av utenforstående), så kjøretiden må vokse lineært med lengden. CPU-tid måles ved n og 4n: lineær tid gir ca. 4x, kvadratisk ca. 16x. Grensen er romslig
 * (belastet maskin), og under `NOISE_MS` ved 4n regnes forholdet som støy. Regler som er skrevet om av hensyn til kjøretiden, har i tillegg grensetilfellene festet under: de treffer det samme som før.
 */
const MAX_GROWTH = 8;
const NOISE_MS = 150;

const repeat = (unit: string, n: number): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const PEM_HEADER = ["-----BEGIN ", "PRIVATE ", "KEY-----"].join("");
const PEM_FOOTER = ["-----END ", "PRIVATE ", "KEY-----"].join("");
const SPREAD_HEADER = ["----- B E G I N ", "PRIVATE ", "KEY-----"].join("");

describe("skanningen vokser lineært med lengden", () => {
  const cases: ReadonlyArray<[string, (n: number) => unknown, number]> = [
    ["printf-plassholder under et Authorization-navn", (n) => scanForSecrets(`{"authorization_header":"Basic %${"0".repeat(n)}!"}`), 20_000],
    ["printf-plassholder etter Bearer under et token-navn", (n) => scanForSecrets(`{"token":"Bearer %${"0".repeat(n)}!"}`), 20_000],
    ["lang identifikator med KEY_ uten tilordning", (n) => scanForSecrets(repeat("AKEY_", n)), 40_000],
    ["lang identifikator med flere understreker", (n) => scanForSecrets(repeat("XKEY_X_", n)), 40_000],
    ["kodeord bak æøå-grenser", (n) => scanForSecrets(repeat("pinkodeå", n)), 20_000],
    ["kodeord med mange mulige skiller", (n) => scanForSecrets(`pinkode${repeat("er", n)}`), 20_000],
    ["mange kodeordkandidater uten siffer", (n) => scanForSecrets(repeat("pin:", n)), 20_000],
    ["korte sifferløp i rekke (kort fra hvert startpunkt)", (n) => scanWrittenCards(repeat("1 ", n)), 40_000],
    ["firergrupper i rekke (kort fra hvert startpunkt)", (n) => scanWrittenCards(repeat("4111 ", n)), 40_000],
    ["søsken med mange nøkkeloverskrifter uten slutt", (n) => scanStructuredForSecrets({ subject: "x", body_text: repeat(`${PEM_HEADER}\n`, n) }), 50_000],
    ["søsken med mange delte nøkkeloverskrifter uten slutt", (n) => scanStructuredForSecrets({ subject: "x", body_text: repeat(`${SPREAD_HEADER}\n`, n) }), 60_000]
  ];
  it.each(cases)("%s", (_name, run, n) => {
    const small = bestCpuMs(() => run(n), 2);
    const large = bestCpuMs(() => run(n * 4), 2);
    expect(large <= NOISE_MS || large / Math.max(small, 1) < MAX_GROWTH, `${n} tegn: ${small.toFixed(0)} ms, ${n * 4} tegn: ${large.toFixed(0)} ms CPU`).toBe(true);
  });
});

/** Satt sammen ved kjøring (ingen verdi som ser ut som en nøkkel står i filen). */
const PART = ["abc", "123", "xyz", "789"].join("");
const NAMED = "[REDACTED:named_secret]";
const CODE = "[REDACTED:spoken_code]";
const redacted = (text: string): string => scanForSecrets(text).text;

describe("miljøvariabelnavn med KEY: samme treff som før", () => {
  it.each([
    [`AKEY_ID=${PART}`, `AKEY_ID=${NAMED}`],
    [`A1_KEY : '${PART}'`, `A1_KEY : '${NAMED}'`],
    [`INFISICAL_ENCRYPTION_KEY="${PART}"`, `INFISICAL_ENCRYPTION_KEY="${NAMED}"`],
    [`X9_KEY_KEY=${PART}`, `X9_KEY_KEY=${NAMED}`],
    [`X9KEY__Y=${PART}`, `X9KEY__Y=${NAMED}`],
    [`A_KEY=${PART} BKEY_X: ${PART}`, `A_KEY=${NAMED} BKEY_X: ${NAMED}`],
    [`MODE=A_KEY=${PART}`, `MODE=A_KEY=${NAMED}`],
    [`${"A1_".repeat(30_000)}KEY=${PART}`, `${"A1_".repeat(30_000)}KEY=${NAMED}`]
  ])("%#", (text, expected) => {
    expect(redacted(text)).toBe(expected);
  });

  it.each([`monkey=${PART}`, "A_KEY=abc12", `A_KEY ${PART}`])("ingen tilordning eller ikke et slikt navn: %#", (text) => {
    expect(redacted(text)).toBe(text);
  });
});

describe("printf-plassholdere: samme treff som før", () => {
  it.each(["%0s", "%-05d", "%1$s", "%.2f", "%+ 10x", "%00123d"])("en plassholder under et Authorization-navn står: %s", (form) => {
    const text = `{"authorization_header":"Basic ${form}"}`;
    expect(redacted(text)).toBe(text);
  });

  it("en verdi som fortsetter etter formen er ingen plassholder", () => {
    expect(redacted('{"authorization_header":"Basic %000x123456"}')).toBe(`{"authorization_header":"${NAMED}"}`);
  });
});

describe("uttalte koder: samme treff som før", () => {
  it.each([
    ["pinkode er 4821", `pinkode er ${CODE}`],
    ["pin-kode: 4321 og pin: 8765", `pin-kode: ${CODE} og pin: ${CODE}`],
    ["engangskodeer1234", `engangskodeer${CODE}`],
    ["pinkodeerab1cderxxxx", `pinkodeer${CODE}`],
    ["pinkode fra banken er 4821.", `pinkode fra banken er ${CODE}.`],
    ["min pinkode er 'ab12'", `min pinkode er '${CODE}'`],
    ["pinkodeåpinkode er 4821", `pinkodeåpinkode er ${CODE}`],
    ["pinkodeåpin-kode er 4821", `pinkodeåpin-kode er ${CODE}`],
    ["xåpinkode er 4821", `xåpinkode er ${CODE}`],
    ["apinkodeåpinkode er 4821", `apinkodeåpinkode er ${CODE}`],
    ["pinkodeå: abcd, bankid-kode 9 er ikke noe, bankidkode er 1234", `pinkodeå: abcd, bankid-kode 9 er ikke noe, bankidkode er ${CODE}`],
    // Nøkkelord inne i hverandres verdi: et forsøk uten siffer i verdien hopper ikke over neste nøkkelord.
    ["pin: pinkode: 1234", `pin: pinkode: ${CODE}`],
    ["bankidkode er pin: 4321", `bankidkode er pin: ${CODE}`],
    ["engangskode er pinkode er 4821", `engangskode er pinkode er ${CODE}`],
    ["pin: pin: 4321", `pin: pin: ${CODE}`],
    [`pin: ${"a".repeat(3)} pin: ${"b".repeat(3)}4`, `pin: ${"a".repeat(3)} pin: ${CODE}`]
  ])("%s", (text, expected) => {
    expect(redacted(text)).toBe(expected);
  });

  it.each(["engangskoden er sendt til deg", "Pin er satt til høy", "pinkode er ab1", "pinkode er abcd", "pin:pin:pin:abcd"])("ingen kode: %s", (text) => {
    expect(redacted(text)).toBe(text);
  });
});

describe("private nøkler på tvers av søsken", () => {
  const body = "MIIB" + "Q".repeat(24);

  it("en nøkkel delt over to søsken redigeres i begge", () => {
    const out = scanStructuredForSecrets({ a: `${PEM_HEADER}\n${body}`, b: `${body}\n${PEM_FOOTER}` });
    expect(JSON.stringify(out.value)).not.toContain("QQQQ");
  });

  it("flere overskrifter før slutten, og en uten slutt til sist, redigeres fortsatt", () => {
    const out = scanStructuredForSecrets({ a: "x", b: `${PEM_HEADER}\n${PEM_HEADER}\n${body}\n${PEM_FOOTER}\n${PEM_HEADER}\n${body}`, c: "y" });
    expect(JSON.stringify(out.value)).not.toContain("QQQQ");
    expect(out.value).toMatchObject({ a: "x", c: "y" });
  });

  it("en delt overskrift uten slutt spiser ikke de andre søsknene", () => {
    const out = scanStructuredForSecrets({ a: "x", b: `${SPREAD_HEADER}\n${body}`, c: "y" });
    expect(out.value).toMatchObject({ a: "x", c: "y" });
  });
});
