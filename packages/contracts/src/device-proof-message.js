// WP-SECFIX2 (F1-5): DEN ENE meldingsbyggeren for enhetsbeviset. Ren funksjon uten importer og uten plattform-API-er:
//   - tjeneren (`DeviceService.verifyChallenge`) og alle Node-klienter (tester, skript) importerer den som en vanlig ES-modul (via `device-proof.ts`);
//   - nettsidene får DEN SAMME kildeteksten innsatt i siden (`deviceProofBrowserSource()` i `device-proof.ts`, nonce-skript), så det finnes ingen håndskrevet kopi;
//   - Swift-klienten har en håndport som er låst mot samme testvektorer (`packages/contracts/test/device-proof-vectors.json`).
// Filen er bevisst vanlig JavaScript (ikke TypeScript): nettleseren kan ikke kjøre TypeScript, og en byggeløs kopi ville ellers vært en egen, håndskrevet implementasjon.
// Format og begrunnelse står i `docs/runbooks/WPSECFIX2_DEVICE_PROOF_PURPOSE.md`. Regler for denne filen (låst av `device-proof.test.ts`):
//   - kun `export function` og `export const` (nettleserutgaven fjerner `export ` og samler navnene); ingen `import`, ingen `export default`, ingen `export {}`;
//   - ingen avhengighet av `window`/`process`/`Buffer`.

/** Domeneskille og versjon: en signatur laget for noe annet (godkjenning v2, konstitusjon, en rå challenge) kan aldri gjenbrukes som enhetsbevis. */
export const DEVICE_PROOF_DOMAIN = "jarvis.device-proof.v1";

/** Det lukkede settet av formål et enhetsbevis kan utstedes for. Utvides aldri uten en ny meldingsversjon. */
export const DEVICE_PROOF_PURPOSES = Object.freeze(["session", "voice_session", "enroll"]);

export function isDeviceProofPurpose(value) {
  return typeof value === "string" && DEVICE_PROOF_PURPOSES.includes(value);
}

/** SHA-256 som 64 små heksadesimale tegn (kanonisk form for nøkkelavtrykket i `enroll`-beviset). */
export function isDeviceProofKeyDigest(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Challengen er serverens engangsnonce: synlig ASCII uten blanke og uten linjeskift (linjeskift er skilletegnet i meldingen, så koden er entydig), 1 til 256 tegn. */
export function isDeviceProofChallenge(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value);
}

/**
 * Bygger den domeneskilte meldingen som signeres med enhetsnøkkelen: linjer atskilt med ett linjeskift, uten avsluttende linjeskift.
 *   jarvis.device-proof.v1
 *   <formål: session | voice_session | enroll>
 *   <challenge>
 *   <kun for enroll: SHA-256 (64 små heks-tegn) av den NYE enhetens offentlige nøkkel, SPKI DER>
 * `enroll` krever nøkkelavtrykket (beviset gjelder nettopp den nøkkelen); de andre formålene avviser det (ett format per formål, ingen tvetydighet).
 * Kaster `TypeError` på ugyldig input: en melding som ikke kan bygges entydig finnes ikke, og serveren behandler unntaket som et ugyldig bevis.
 */
export function buildDeviceProofMessage(input) {
  if (typeof input !== "object" || input === null) throw new TypeError("device_proof_message_input_invalid");
  const purpose = input.purpose;
  const challenge = input.challenge;
  const keyDigest = input.enrolled_key_sha256;
  if (!isDeviceProofPurpose(purpose)) throw new TypeError("device_proof_purpose_invalid");
  if (!isDeviceProofChallenge(challenge)) throw new TypeError("device_proof_challenge_invalid");
  const lines = [DEVICE_PROOF_DOMAIN, purpose, challenge];
  if (purpose === "enroll") {
    if (!isDeviceProofKeyDigest(keyDigest)) throw new TypeError("device_proof_key_digest_invalid");
    lines.push(keyDigest);
  } else if (keyDigest !== undefined) {
    throw new TypeError("device_proof_key_digest_not_allowed");
  }
  return lines.join("\n");
}
