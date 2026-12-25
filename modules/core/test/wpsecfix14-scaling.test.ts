import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { scanForSecrets } from "../src/services/secret-scan.ts";
import { repeatedTo, scalingFinding } from "./support/scaling.ts";

/**
 * WP-SECFIX14: skanneren kjøres på fritekst utenfra, så de nye reglene (kortsøk fra hvert sifferløp, navn med ledd etter KEY, nøkkeloverskrifter med mellomrom) må vokse lineært. CPU-tid måles ved 100 000 og 200 000 tegn
 * (se `support/scaling.ts`).
 */
const SIZE = 100_000;
const J = (...parts: string[]): string => parts.join("");
const HEADER = J("-----BEGIN ", "PRIVATE ", "KEY-----");

const TEXTS: ReadonlyArray<[string, (n: number) => string]> = [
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
  ["B E G uten I N", (n) => repeatedTo("B E G ", n)]
];

describe("skanningen vokser lineært for de nye formene", () => {
  it.each(TEXTS)("%s", (name, make) => {
    expect(scalingFinding(name, (t) => scanForSecrets(t), make, SIZE)).toBeNull();
  });
});

describe("søskenfelt vokser lineært", () => {
  it.each([
    ["mange BEGIN med blanke", (n: number) => repeatedTo("B E G I N ", n)],
    ["nøkkeloverskrifter uten slutt", (n: number) => repeatedTo(`${HEADER}\n`, n)],
    ["B-er uten E", (n: number) => repeatedTo(`B${" ".repeat(50)}`, n)]
  ] as ReadonlyArray<[string, (n: number) => string]>)("%s", (name, make) => {
    expect(scalingFinding(name, (t) => scanStructuredForSecrets({ a: "x", b: t, c: "y" }), make, SIZE)).toBeNull();
  });
});
