import { createHash, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { DEVICE_PROOF_PURPOSES, buildDeviceProofMessage, type DeviceProofMessageInput } from "./device-proof-message.js";

/**
 * WP-SECFIX2 (F1-5, «signer det du autoriserer»): enhetsbeviset er en signatur over en DOMENESKILT melding (`jarvis.device-proof.v1`, formål, challenge, og for `enroll` SHA-256 av den nye nøkkelen), ikke den rå challenge-strengen.
 * Samme bevis kan dermed ikke brukes til et annet formål enn det challengen ble utstedt for, og et innrulleringsbevis kan aldri innrullere en annen nøkkel enn den som ble signert (mønster: signert godkjenning v2, `approval-v2.ts`).
 *
 * ÉN kilde til meldingen: `device-proof-message.js` (ren funksjon). Denne filen re-eksporterer den og legger til det som trenger Node (skjema, nøkkelavtrykk, signering for Node-klienter, nettleserutgaven av kildeteksten).
 */
export * from "./device-proof-message.js";

export const DeviceProofPurposeSchema = z.enum(DEVICE_PROOF_PURPOSES);

/**
 * Kanonisk form for «nøkkelen beviset gjelder»: SHA-256 (små heks-tegn) av den offentlige nøkkelen i SPKI DER-form. IKKE av PEM-teksten (linjebryting og blanke varierer), og IKKE den samme verdien som lagringsavtrykket i databasen
 * (`fingerprintPem`, SHA-256 av PEM-teksten): her må tjener og klient (nettleser: `exportKey("spki")`, Swift: DER fra `rawRepresentation`) kunne regne ut det samme uten å dele PEM-formatering.
 * Kaster ved en ugyldig PEM (kalleren har allerede validert Ed25519 før den bruker avtrykket).
 */
export function deviceKeyDigestFromPem(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

/** Signerer enhetsbeviset (Node-klienter: tester, skript). Nettleseren og Swift gjør det samme med `buildDeviceProofMessage`/håndporten; ingen klient signerer den rå challengen. */
export function signDeviceProof(privateKey: KeyObject, input: DeviceProofMessageInput): string {
  return sign(null, Buffer.from(buildDeviceProofMessage(input), "utf8"), privateKey).toString("base64");
}

const EXPORT_DECLARATION = /^export\s+(?:function|const)\s+([A-Za-z_$][\w$]*)/;
const UNSUPPORTED = "device_proof_browser_source_unsupported_syntax";

/**
 * Ren omforming av `device-proof-message.js` til et klassisk nettleserskript (eksportert for testene): SAMME kildetekst, uten `export`, som definerer `const JarvisDeviceProof = { ... }` med kun de eksporterte navnene. Støttede former er
 * NØYAKTIG `export function NAVN` og `export const NAVN` i kolonne 0; alt annet (`import`, `export default`, `export { ... }`, `export class/let/var`, innrykket `export`, generatorfunksjoner, dynamisk `import(`) kaster, slik at en endring i kilden aldri
 * gir en stille feil i nettleseren.
 */
export function transformDeviceProofSourceForBrowser(source: string): string {
  const names: string[] = [];
  for (const line of source.split("\n")) {
    if (/^\s*import\b/.test(line)) throw new Error(UNSUPPORTED);
    if (/^\s*export\b/.test(line)) {
      const match = EXPORT_DECLARATION.exec(line);
      if (match === null) throw new Error(UNSUPPORTED);
      names.push(match[1] as string);
    }
  }
  if (names.length === 0 || /\bimport\s*\(/.test(source)) throw new Error(UNSUPPORTED);
  const body = source.replace(/^export\s+/gm, "");
  return `const JarvisDeviceProof = (() => {\n"use strict";\n${body}\nreturn Object.freeze({ ${names.join(", ")} });\n})();`;
}

let browserSource: string | undefined;

/**
 * Nettleserutgaven av `device-proof-message.js` (se `transformDeviceProofSourceForBrowser`). Sidene får den innsatt som et `<script nonce>` (CSP tillater ikke eksterne skript eller `unsafe-inline`), så det finnes ingen håndskrevet kopi av
 * meldingsbyggeren i HTML-filene.
 */
export function deviceProofBrowserSource(): string {
  if (browserSource !== undefined) return browserSource;
  browserSource = transformDeviceProofSourceForBrowser(readFileSync(new URL("./device-proof-message.js", import.meta.url), "utf8"));
  return browserSource;
}
