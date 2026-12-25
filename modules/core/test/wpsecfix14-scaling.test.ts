import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { isCardNumber, redactLogText, scanForSecrets } from "../src/services/secret-scan.ts";
import { repeatedTo, scalingFinding } from "./support/scaling.ts";

/**
 * WP-SECFIX14: skanneren kjøres på fritekst utenfra, så de nye reglene (kortsøk fra hvert sifferløp, navn med ledd etter KEY, nøkkeloverskrifter med mellomrom) må vokse lineært. CPU-tid måles ved 100 000 og 400 000 tegn
 * (se `support/scaling.ts`).
 */
const SIZE = 100_000;
/** Antall målinger ved første gangs måling (minste tid teller): ett enkelt utslag fra minnehåndtering skal ikke gi falskt funn. Grensen for forholdet er uendret. */
const RUNS = 3;
const J = (...parts: string[]): string => parts.join("");
const HEADER = J("-----BEGIN ", "PRIVATE ", "KEY-----");
/** Fire grupper med utstedersiffer som går opp i kontrollsifferet. Også hver forskyvning med en hel gruppe går da opp, så en gjentakelse gir et treff ved hvert sifferløp. */
const PERIOD = ((): string => {
  for (let d = 0; d < 10; d += 1) {
    const digits = `400050004000500${d}`;
    if (isCardNumber(digits)) return (digits.match(/.{4}/g) as string[]).join(" ");
  }
  throw new Error("no check digit");
})();

const TEXTS: ReadonlyArray<[string, (n: number) => string, number?]> = [
  ["firergrupper med utstedersiffer", (n) => repeatedTo("4000 ", n)],
  ["korte sifferløp", (n) => repeatedTo("4 ", n)],
  ["13-sifrede grupper", (n) => repeatedTo("4111111111111 ", n)],
  ["åttesifrede grupper", (n) => repeatedTo("41111111 ", n)],
  ["grupper med bindestrek", (n) => repeatedTo("4111-1111-", n)],
  ["én lang sifferrekke", (n) => "4".repeat(n)],
  ["grupper med faste mellomrom (to pass)", (n) => repeatedTo(`4111${String.fromCodePoint(0xa0)}`, n)],
  ["UUID-er", (n) => repeatedTo("41111111-2222-4333-8444-555555555555 ", n)],
  ["kort etter passordnavn", (n) => repeatedTo("password: 4111 1111 11111111 ", n)],
  ["kode og kort", (n) => repeatedTo("engangskode: 480000 4111 1111 1111 1111 ", n)],
  ["key_ uten tilordning", (n) => repeatedTo("key_", n)],
  ["encryption_key_ uten tilordning", (n) => repeatedTo("encryption_key_", n)],
  ["encryption_key og lange blanke", (n) => repeatedTo(`encryption_key${" ".repeat(60)}`, n)],
  ["stripe og key", (n) => repeatedTo("stripe_stripe_stripe_key_", n)],
  ["stripe uten key", (n) => repeatedTo("stripestripe", n)],
  ["service_role_", (n) => repeatedTo("service_role_", n)],
  ["signing_key_path", (n) => repeatedTo("signing_key_path", n)],
  ["miljønavn med KEY_", (n) => repeatedTo("A_KEY_", n)],
  ["miljønavn med langt ledd etter KEY_", (n) => repeatedTo(`A_KEY_${"A".repeat(30)}_`, n)],
  ["miljønavn uten skille", (n) => repeatedTo("_KEY_", n)],
  ["JSON-nøkler med _key_id", (n) => repeatedTo('{"aws_access_key_id":"', n)],
  ["streker med blanke", (n) => repeatedTo("- ", n)],
  ["streker med lange blanke", (n) => repeatedTo(`-${" ".repeat(40)}`, n)],
  ["B E G uten I N", (n) => repeatedTo("B E G ", n)],
  // kortnære felt (`secret-scan-card-data.ts`)
  ["mange kort med kode", (n) => repeatedTo("4111 1111 1111 1111 987 ", n)],
  ["mange kort med utløpsord", (n) => repeatedTo("4111 1111 1111 1111 utløper ", n)],
  ["ett kort og mange tall", (n) => `4111111111111111 ${repeatedTo("123 ", n)}`],
  ["ett kort og lange skilletegnsrekker", (n) => `4111111111111111 ${repeatedTo(`123${", ".repeat(19)}`, n)}`],
  ["kort og blanke", (n) => repeatedTo(`4111111111111111${" ".repeat(60)}`, n)],
  ["merker", (n) => repeatedTo("[REDACTED:card_number] 123 ", n)],
  ["merker uten tall", (n) => repeatedTo("[REDACTED:card_number]", n)],
  ["kort og merkelapper uten verdi", (n) => `4111111111111111 ${repeatedTo("cvv utløper gyldig til exp ", n)}`],
  ["kort og lange blanke etter merkelapp", (n) => `4111111111111111 ${repeatedTo(`utløper${" ".repeat(40)}`, n)}`],
  ["kort og skråstreker", (n) => `4111111111111111 ${repeatedTo("1/27 ", n)}`],
  ["poster med kort og felt", (n) => repeatedTo("4111111111111111,7,27,987,", n)],
  ["overlappende kort ved hvert sifferløp", (n) => repeatedTo(`${PERIOD} `, n)],
  ["overlappende kort med felt mellom", (n) => repeatedTo(`${PERIOD} ${PERIOD} 12/27 987 `, n)],
  ["passordnavn foran overlappende kort", (n) => repeatedTo(`password: ${PERIOD} ${PERIOD} `, n)],
  ["kort og en lang rekke fortløpende tall", (n) => `4111111111111111 ${Array.from({ length: Math.floor(n / 5) }, (_, i) => String(1000 + (i % 9000))).join(" ")}`],
  // Målt ved 200 000 -> 800 000 tegn: forholdet ved de minste størrelsene påvirkes av minnehåndteringen ved to pass, selv om veksten er lineær.
  ["usynlige tegn mellom kort og tall", (n) => repeatedTo(`4111111111111111${String.fromCodePoint(0x2060)} 987 `, n), 2 * SIZE],
  ["kort og lange rekker usynlige tegn", (n) => `4111111111111111 ${repeatedTo(`123${String.fromCodePoint(0x2060).repeat(190)}`, n)}`],
  ["magnetstripespor uten slutt", (n) => repeatedTo("B4111111111111111^NAVN^", n)],
  ["mange cvv-merkelapper", (n) => repeatedTo("cvv 987 og litt tekst imellom ", n)],
  ["cvv uten siffer", (n) => repeatedTo(`cvv${" ".repeat(20)}`, n)],
  // Lange rekker av skilletegn i en verdi etter et nøkkelnavn (verdien trimmes bakfra).
  ...[";", ",", ".", ")"].flatMap((mark): ReadonlyArray<[string, (n: number) => string, number]> => [
    [`skilletegnsrekke ${mark} etter øktnøkkel`, (n) => J("SESSION_", "KEY=", repeatedTo(mark, n, "a")), 40_000],
    [`skilletegnsrekke ${mark} etter krypteringsnøkkel`, (n) => J("encryption_", "key: ", repeatedTo(mark, n, "a")), 40_000],
    [`skilletegnsrekke ${mark} etter miljønavn`, (n) => J("A_", "KEY_X=", repeatedTo(mark, n, "a")), 40_000]
  ])
];

describe("skanningen vokser lineært for de nye formene", () => {
  it.each(TEXTS)("%s", (name, make, size) => {
    expect(scalingFinding(name, (t) => scanForSecrets(t), make, size ?? SIZE, RUNS)).toBeNull();
  });
});

describe("loggredaksjonen vokser lineært", () => {
  const card = "4111 1111 1111 1111";
  const wide = card.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  it.each([
    ["mange kort etter navn", (n: number) => repeatedTo(`password: ${card} 987 `, n)],
    ["mange kort med brede sifre etter navn", (n: number) => repeatedTo(`token: ${wide} 987 `, n)],
    ["ett navn foran overlappende kort", (n: number) => `token: ${repeatedTo(`${PERIOD} `, n)}`]
  ] as ReadonlyArray<[string, (n: number) => string]>)("%s", (name, make) => {
    expect(scalingFinding(name, (t) => redactLogText(t), make, SIZE, RUNS)).toBeNull();
  });
});

describe("søskenfelt vokser lineært", () => {
  it.each([
    ["mange BEGIN med blanke", (n: number) => repeatedTo("B E G I N ", n)],
    ["nøkkeloverskrifter uten slutt", (n: number) => repeatedTo(`${HEADER}\n`, n)],
    ["B-er uten E", (n: number) => repeatedTo(`B${" ".repeat(50)}`, n)],
    ["kort og koder", (n: number) => repeatedTo("4111 1111 1111 1111 987 ", n)]
  ] as ReadonlyArray<[string, (n: number) => string]>)("%s", (name, make) => {
    expect(scalingFinding(name, (t) => scanStructuredForSecrets({ a: "x", b: t, c: "y" }), make, SIZE, RUNS)).toBeNull();
  });

  it.each([
    ["mange felt ved et kort", (n: number) => Object.fromEntries(Array.from({ length: n / 20 }, (_, i) => [`cvc_${i}_exp`, "123"]).concat([["number", "4111111111111111"]]))],
    ["mange rader med kort", (n: number) => Array.from({ length: n / 100 }, () => ["4111 1111 1111 1111", "11/29", "987"])],
    ["mange tekstfelt ved et kort", (n: number) => ({ number: "4111111111111111", rader: Array.from({ length: n / 40 }, () => ({ tekst: "utløper 11/29" })) })]
  ] as ReadonlyArray<[string, (n: number) => unknown]>)("strukturert: %s", (name, make) => {
    expect(scalingFinding(name, (t) => scanStructuredForSecrets(JSON.parse(t)), (n) => JSON.stringify(make(n)), SIZE, RUNS)).toBeNull();
  });
});
