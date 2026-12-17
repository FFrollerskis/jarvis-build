// Typene til `device-proof-message.js` (WP-SECFIX2, F1-5). Filen er vanlig JavaScript fordi nettleseren får samme kildetekst innsatt i siden; typene ligger her.
export declare const DEVICE_PROOF_DOMAIN: "jarvis.device-proof.v1";
export declare const DEVICE_PROOF_PURPOSES: readonly ["session", "voice_session", "enroll"];
export type DeviceProofPurpose = "session" | "voice_session" | "enroll";
export interface DeviceProofMessageInput {
  purpose: DeviceProofPurpose;
  challenge: string;
  /** Kun og alltid for `enroll`: SHA-256 (64 små heks-tegn) av den nye enhetens offentlige nøkkel i SPKI DER-form. */
  enrolled_key_sha256?: string;
}
export declare function isDeviceProofPurpose(value: unknown): value is DeviceProofPurpose;
export declare function isDeviceProofKeyDigest(value: unknown): value is string;
export declare function isDeviceProofChallenge(value: unknown): value is string;
export declare function buildDeviceProofMessage(input: DeviceProofMessageInput): string;
