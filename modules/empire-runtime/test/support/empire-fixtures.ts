import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { fingerprintPem } from "@jarvis/core";
import { seedBusiness } from "./db.ts";

/**
 * WP-MCE2: syntetiske fixturer for empire-sammensetning og grants. Rader settes inn som superbruker, slik innrulling og innlogging ville gjort (kolonnene speiler `session_grants`/`devices`). Nøytrale identifikatorer; ingen personnavn.
 */
export interface DeviceKeys {
  readonly publicKeyPem: string;
  readonly privateKey: KeyObject;
  readonly fingerprint: string;
}

export function newDeviceKeys(): DeviceKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { publicKeyPem, privateKey, fingerprint: fingerprintPem(publicKeyPem) };
}

export interface SeededSession {
  readonly identity: IdentityContext;
  /** `session_grants.grant_id` = sha256 av bærer-tokenet. */
  readonly session_grant_id: string;
  readonly token: string;
  readonly keys: DeviceKeys;
}

export interface SessionOptions {
  readonly home: string;
  readonly person: string;
  readonly device: string;
  readonly channel?: string;
  readonly auth?: "passive" | "active" | "signed";
  readonly ttlMs?: number;
  readonly keys?: DeviceKeys;
}

/** Personens hjemtenant (kind `person`) med medlemskap; idempotent. */
export async function seedHome(admin: pg.Pool, home: string, person: string): Promise<void> {
  await seedBusiness(admin, home, person, { profile: false, kind: "person" });
}

/** Enhet med nøkkel + et sesjonsgrant på den (som innlogging ville laget). Samtalesesjonen deles per (tenant, person). */
export async function seedSession(admin: pg.Pool, options: SessionOptions): Promise<SeededSession> {
  const keys = options.keys ?? newDeviceKeys();
  const channel = options.channel ?? "web";
  const auth = options.auth ?? "signed";
  const conversation = `conv-${options.home}-${options.person}`;
  await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1, $2, $3, 'web', $4) ON CONFLICT (device_id) DO NOTHING", [options.device, options.home, options.person, keys.publicKeyPem]);
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [conversation, options.home, options.person, channel, options.device]);
  const token = randomBytes(32).toString("base64url");
  const grantId = createHash("sha256").update(token, "utf8").digest("hex");
  await admin.query(
    `INSERT INTO session_grants (grant_id, tenant_id, person_id, device_id, session_id, memory_space, channel, auth_strength, device_key_fingerprint, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'personal', $6, $7, $8, now() + make_interval(secs => $9::double precision / 1000))`,
    [grantId, options.home, options.person, options.device, conversation, channel, auth, keys.fingerprint, options.ttlMs ?? 15 * 60 * 1000]
  );
  return {
    identity: { person_id: options.person, tenant_id: options.home, memory_space_id: "personal", session_id: conversation, device_id: options.device, channel: channel as IdentityContext["channel"], auth_strength: auth },
    session_grant_id: grantId,
    token,
    keys
  };
}

/** Besittelsesbevis: enhetsnøkkelen signerer `bytes` (Ed25519). */
export function signBytes(keys: DeviceKeys, bytes: Uint8Array): string {
  return sign(null, bytes, keys.privateKey).toString("base64");
}
