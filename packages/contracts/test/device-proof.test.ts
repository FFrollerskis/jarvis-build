import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import * as messageModule from "../src/device-proof-message.js";
import {
  DEVICE_PROOF_DOMAIN,
  DEVICE_PROOF_PURPOSES,
  DeviceProofPurposeSchema,
  buildDeviceProofMessage,
  deviceKeyDigestFromPem,
  deviceProofBrowserSource,
  isDeviceProofChallenge,
  isDeviceProofKeyDigest,
  isDeviceProofPurpose,
  signDeviceProof,
  transformDeviceProofSourceForBrowser,
  type DeviceProofMessageInput,
  type DeviceProofPurpose
} from "../src/device-proof.ts";
import * as barrel from "../src/index.ts";

/**
 * WP-SECFIX2 (F1-5): den ene meldingsbyggeren for enhetsbeviset. Testvektorene (`device-proof-vectors.json`) deles med nettleserutgaven (kjørt i en `node:vm`-kontekst her) og Swift-håndporten (låst av en tekstvakt i `apps/api/test`).
 */
type VectorInput = Record<string, unknown> & { purpose?: unknown; challenge?: unknown; digest?: unknown };
interface Vectors {
  domain: string;
  purposes: string[];
  valid: Array<{ name: string; input: VectorInput; message: string }>;
  rejected: Array<{ name: string; input: VectorInput; error: string }>;
  key_digest: { spki_pem: string; spki_der_hex: string; sha256_of_spki_der: string };
}
const vectors = JSON.parse(readFileSync(new URL("./device-proof-vectors.json", import.meta.url), "utf8")) as Vectors;
/** Vektorfilen kaller nøkkelavtrykket `digest` (så en hemmelighetsskanner ikke tar det for en nøkkel); byggeren heter feltet `enrolled_key_sha256`. */
function toInput(raw: VectorInput): DeviceProofMessageInput {
  const { digest, ...rest } = raw;
  return (digest === undefined ? rest : { ...rest, enrolled_key_sha256: digest }) as unknown as DeviceProofMessageInput;
}
const PURPOSES = ["session", "voice_session", "enroll"] as const satisfies readonly DeviceProofPurpose[];
const SOURCE_FILE = new URL("../src/device-proof-message.js", import.meta.url);

interface BrowserApi {
  DEVICE_PROOF_DOMAIN: string;
  DEVICE_PROOF_PURPOSES: readonly string[];
  isDeviceProofPurpose(v: unknown): boolean;
  isDeviceProofKeyDigest(v: unknown): boolean;
  isDeviceProofChallenge(v: unknown): boolean;
  buildDeviceProofMessage(input: unknown): string;
}
/** Kjører nettleserutgaven i en ren kontekst uten Node-globaler (som i siden): returnerer `JarvisDeviceProof`. */
function loadBrowserApi(): BrowserApi {
  return runInNewContext(`${deviceProofBrowserSource()}\nJarvisDeviceProof`, Object.create(null) as object) as BrowserApi;
}

describe("A: meldingsformatet (domeneskilt, ett format per formål)", () => {
  it("konstantene er låst: domene, det lukkede formålssettet og at vektorfilen bruker det samme", () => {
    expect(DEVICE_PROOF_DOMAIN).toBe("jarvis.device-proof.v1");
    expect([...DEVICE_PROOF_PURPOSES]).toEqual(["session", "voice_session", "enroll"]);
    expect(vectors.domain).toBe(DEVICE_PROOF_DOMAIN);
    expect(vectors.purposes).toEqual([...DEVICE_PROOF_PURPOSES]);
    expect(Object.isFrozen(DEVICE_PROOF_PURPOSES)).toBe(true);
    expect(DeviceProofPurposeSchema.options).toEqual([...DEVICE_PROOF_PURPOSES]);
  });

  it.each(vectors.valid.map((v) => [v.name, v] as const))("vektor %s: nøyaktig denne meldingen (ingen avsluttende linjeskift)", (_name, v) => {
    const message = buildDeviceProofMessage(toInput(v.input));
    expect(message).toBe(v.message);
    expect(message.endsWith("\n")).toBe(false);
    expect(message.split("\n")[0]).toBe(DEVICE_PROOF_DOMAIN);
    expect(message.split("\n")[1]).toBe(v.input.purpose);
  });

  it("meldingen har 3 linjer for session/voice_session og 4 for enroll (nøkkelavtrykket er siste linje)", () => {
    const challenge = "chal-test-1";
    expect(buildDeviceProofMessage({ purpose: "session", challenge }).split("\n")).toHaveLength(3);
    expect(buildDeviceProofMessage({ purpose: "voice_session", challenge }).split("\n")).toHaveLength(3);
    const digest = "a".repeat(64);
    const lines = buildDeviceProofMessage({ purpose: "enroll", challenge, enrolled_key_sha256: digest }).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe(digest);
  });

  it.each(vectors.rejected.map((v) => [v.name, v] as const))("avvist: %s", (_name, v) => {
    expect(() => buildDeviceProofMessage(toInput(v.input))).toThrowError(new TypeError(v.error));
  });

  it("ikke-objekter og null avvises (aldri en stille tom melding)", () => {
    for (const bad of [null, undefined, "session", 7, true]) {
      expect(() => buildDeviceProofMessage(bad as unknown as DeviceProofMessageInput), String(bad)).toThrowError(new TypeError("device_proof_message_input_invalid"));
    }
  });

  it("hjelperne er strenge: formål må være EN av de tre (også ikke arvede/prototype-navn), avtrykk nøyaktig 64 små heks-tegn, challenge 1 til 256 synlige ASCII-tegn", () => {
    for (const p of PURPOSES) expect(isDeviceProofPurpose(p), p).toBe(true);
    for (const bad of ["", "SESSION", "session ", "toString", "__proto__", "constructor", 1, null, undefined, ["session"]]) expect(isDeviceProofPurpose(bad), String(bad)).toBe(false);
    expect(isDeviceProofKeyDigest("0".repeat(64))).toBe(true);
    for (const bad of ["0".repeat(63), "0".repeat(65), "G".repeat(64), "A".repeat(64), `${"0".repeat(63)}\n`, 5, null]) expect(isDeviceProofKeyDigest(bad), String(bad)).toBe(false);
    expect(isDeviceProofChallenge("x")).toBe(true);
    expect(isDeviceProofChallenge("x".repeat(256))).toBe(true);
    for (const bad of ["", "x".repeat(257), "a b", "a\tb", "a\nb", "a\rb", "æ", `a${String.fromCharCode(0)}b`, 5, null]) expect(isDeviceProofChallenge(bad), JSON.stringify(bad)).toBe(false);
  });

  it("DOMENESEPARASJON: en signatur laget for ett formål verifiserer aldri mot et annet formåls melding (3x3), og aldri mot den rå challengen (gammelt format)", () => {
    const keys = generateKeyPairSync("ed25519");
    const challenge = "chal-00000000-0000-4000-8000-0000000000aa";
    const digest = deviceKeyDigestFromPem(keys.publicKey.export({ type: "spki", format: "pem" }).toString());
    const inputFor = (purpose: DeviceProofPurpose): DeviceProofMessageInput => (purpose === "enroll" ? { purpose, challenge, enrolled_key_sha256: digest } : { purpose, challenge });
    for (const signedFor of PURPOSES) {
      const signature = Buffer.from(signDeviceProof(keys.privateKey, inputFor(signedFor)), "base64");
      for (const checkedAs of PURPOSES) {
        const ok = verify(null, Buffer.from(buildDeviceProofMessage(inputFor(checkedAs)), "utf8"), keys.publicKey, signature);
        expect(ok, `signert som ${signedFor}, sjekket som ${checkedAs}`).toBe(signedFor === checkedAs);
      }
      expect(verify(null, Buffer.from(challenge, "utf8"), keys.publicKey, signature), `${signedFor} mot rå challenge`).toBe(false);
    }
    const rawSignature = Buffer.from(signDeviceProof(keys.privateKey, { purpose: "session", challenge }), "base64");
    expect(verify(null, Buffer.from(challenge, "utf8"), keys.publicKey, rawSignature)).toBe(false);
  });

  it("enroll-beviset er bundet til NØKKELEN: en signatur for avtrykk K1 verifiserer ikke mot en melding med avtrykk K2", () => {
    const keys = generateKeyPairSync("ed25519");
    const challenge = "chal-bind-1";
    const k1 = "1".repeat(64);
    const k2 = "2".repeat(64);
    const signature = Buffer.from(signDeviceProof(keys.privateKey, { purpose: "enroll", challenge, enrolled_key_sha256: k1 }), "base64");
    expect(verify(null, Buffer.from(buildDeviceProofMessage({ purpose: "enroll", challenge, enrolled_key_sha256: k1 }), "utf8"), keys.publicKey, signature)).toBe(true);
    expect(verify(null, Buffer.from(buildDeviceProofMessage({ purpose: "enroll", challenge, enrolled_key_sha256: k2 }), "utf8"), keys.publicKey, signature)).toBe(false);
  });

  it("signDeviceProof avviser det samme som byggeren (ingen signering av en ugyldig melding)", () => {
    const keys = generateKeyPairSync("ed25519");
    expect(() => signDeviceProof(keys.privateKey, { purpose: "enroll", challenge: "chal-1" })).toThrow("device_proof_key_digest_invalid");
    expect(() => signDeviceProof(keys.privateKey, { purpose: "bogus" as DeviceProofPurpose, challenge: "chal-1" })).toThrow("device_proof_purpose_invalid");
  });
});

describe("B: nøkkelavtrykket (SHA-256 av SPKI DER) er kanonisk og IKKE databasens PEM-avtrykk", () => {
  it("vektoren: PEM -> DER -> SHA-256 gir nøyaktig det vektorfilen sier, uavhengig regnet ut", () => {
    const k = vectors.key_digest;
    const der = createPublicKey(k.spki_pem).export({ type: "spki", format: "der" });
    expect(der.toString("hex")).toBe(k.spki_der_hex);
    expect(createHash("sha256").update(Buffer.from(k.spki_der_hex, "hex")).digest("hex")).toBe(k.sha256_of_spki_der);
    expect(deviceKeyDigestFromPem(k.spki_pem)).toBe(k.sha256_of_spki_der);
    expect(vectors.valid.find((v) => v.name === "enroll")?.input.digest).toBe(k.sha256_of_spki_der);
  });

  it("er uavhengig av PEM-formateringen (linjeskift/blanke), men ikke lik SHA-256 av PEM-teksten", () => {
    const pem = vectors.key_digest.spki_pem;
    const reflowed = pem.replace(/\n$/, "").replace(/^(-----BEGIN PUBLIC KEY-----)\n/, "$1\r\n");
    expect(deviceKeyDigestFromPem(reflowed)).toBe(deviceKeyDigestFromPem(pem));
    expect(createHash("sha256").update(pem, "utf8").digest("hex")).not.toBe(deviceKeyDigestFromPem(pem));
  });

  it("en ugyldig PEM kaster (kalleren har validert Ed25519 først; avtrykket regnes aldri ut av noe annet)", () => {
    expect(() => deviceKeyDigestFromPem("ikke en nøkkel")).toThrow();
  });
});

describe("C: nettleserutgaven er SAMME kildetekst (ingen håndskrevet kopi) og gir identisk resultat", () => {
  it("kildeteksten har kun `export function`/`export const`, ingen import, og ingen plattform-API-er", () => {
    const source = readFileSync(SOURCE_FILE, "utf8");
    for (const line of source.split("\n")) {
      if (/^\s*export\b/.test(line)) expect(line, line).toMatch(/^export\s+(?:function|const)\s+[A-Za-z_$][\w$]*/);
      expect(line, line).not.toMatch(/^\s*import\b/);
    }
    // Kommentarene nevner plattform-API-ene (for å forby dem); selve koden skal ikke bruke dem.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\b(?:window|document|process|Buffer|require|globalThis|crypto|fetch|localStorage|eval)\b/);
  });

  it("nettleserutgaven er kildeteksten uten `export`-ordene: hver ikke-eksport-linje er byte-lik", () => {
    const source = readFileSync(SOURCE_FILE, "utf8");
    const browser = deviceProofBrowserSource();
    expect(browser.startsWith("const JarvisDeviceProof = (() => {\n\"use strict\";\n")).toBe(true);
    expect(browser.endsWith("\n})();")).toBe(true);
    expect(browser).toContain(source.replace(/^export\s+/gm, ""));
    expect(browser).not.toMatch(/^\s*(?:export|import)\b/m);
    expect(deviceProofBrowserSource()).toBe(browser);
  });

  it("eksporterer nøyaktig de samme navnene som ES-modulen (ingen mangler, ingen ekstra), og objektet er fryst", () => {
    const api = loadBrowserApi();
    expect(Object.keys(api).sort()).toEqual(Object.keys(messageModule).sort());
    expect(Object.isFrozen(api)).toBe(true);
    expect(api.DEVICE_PROOF_DOMAIN).toBe(DEVICE_PROOF_DOMAIN);
    expect([...api.DEVICE_PROOF_PURPOSES]).toEqual([...DEVICE_PROOF_PURPOSES]);
  });

  it.each(vectors.valid.map((v) => [v.name, v] as const))("vektor %s: nettleserutgaven gir nøyaktig samme melding som tjeneren", (_name, v) => {
    const api = loadBrowserApi();
    expect(api.buildDeviceProofMessage(toInput(v.input))).toBe(v.message);
    expect(api.buildDeviceProofMessage(toInput(v.input))).toBe(buildDeviceProofMessage(toInput(v.input)));
  });

  it.each(vectors.rejected.map((v) => [v.name, v] as const))("avvist også i nettleserutgaven: %s", (_name, v) => {
    const api = loadBrowserApi();
    let caught: { name?: string; message?: string } | undefined;
    try { api.buildDeviceProofMessage(toInput(v.input)); } catch (err) { caught = err as { name?: string; message?: string }; }
    expect(caught?.name).toBe("TypeError");
    expect(caught?.message).toBe(v.error);
  });

  it("hjelperne i nettleserutgaven oppfører seg som tjenerens", () => {
    const api = loadBrowserApi();
    for (const value of ["session", "voice_session", "enroll", "login", "", "toString", 3, null]) expect(api.isDeviceProofPurpose(value), String(value)).toBe(isDeviceProofPurpose(value));
    for (const value of ["0".repeat(64), "0".repeat(63), "A".repeat(64), 5]) expect(api.isDeviceProofKeyDigest(value), String(value)).toBe(isDeviceProofKeyDigest(value));
    for (const value of ["x", "", "a b", "a\nb", "x".repeat(257)]) expect(api.isDeviceProofChallenge(value), JSON.stringify(value)).toBe(isDeviceProofChallenge(value));
  });

  it("omformingen avviser alt utenom `export function`/`export const` i kolonne 0 (en endring i kilden gir aldri en stille feil i nettleseren)", () => {
    const unsupported = "device_proof_browser_source_unsupported_syntax";
    const ok = "export const A = 1;\nexport function f() { return A; }\n";
    expect(transformDeviceProofSourceForBrowser(ok)).toContain("return Object.freeze({ A, f });");
    for (const bad of [
      "import x from \"y\";\nexport const A = 1;\n",
      "export default 1;\nexport const A = 1;\n",
      "export { A };\nconst A = 1;\n",
      "export class C {}\n",
      "export let a = 1;\n",
      "export var a = 1;\n",
      "export async function f() {}\n",
      "export function* g() {}\n",
      "  export const indented = 1;\n",
      "const lazy = () => import(\"./x.js\");\nexport const A = 1;\n",
      "const A = 1;\n"
    ]) {
      expect(() => transformDeviceProofSourceForBrowser(bad), JSON.stringify(bad)).toThrowError(new Error(unsupported));
    }
  });
});

describe("D: pakkens barrel eksporterer byggeren, så tjener og klienter importerer den samme funksjonen", () => {
  it("`@jarvis/contracts` (index.ts) eksporterer funksjonene og konstantene", () => {
    expect(barrel.buildDeviceProofMessage).toBe(buildDeviceProofMessage);
    expect(barrel.signDeviceProof).toBe(signDeviceProof);
    expect(barrel.deviceKeyDigestFromPem).toBe(deviceKeyDigestFromPem);
    expect(barrel.deviceProofBrowserSource).toBe(deviceProofBrowserSource);
    expect(barrel.isDeviceProofPurpose).toBe(isDeviceProofPurpose);
    expect(barrel.DEVICE_PROOF_DOMAIN).toBe(DEVICE_PROOF_DOMAIN);
  });
});
