import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { LoginAttemptSecrets } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";

/**
 * WP-MC1a K5: attempt-lageret for OIDC-innlogging (`oidc_login_attempts`, migrasjon 171). Et forsøk starter FØR noen person/tenant er kjent og eies av den konfigurerte login-/revisjonstenanten.
 *
 * EGENSKAPER (alle testet, DB-nivå og tjenestenivå):
 *  - ENKELTBRUK, varig: forbruket er en transaksjon med radlås (`FOR UPDATE`) og `consumed_at`; et andre forsøk på samme `state` (replay av callback-URL-en) avvises, også etter en omstart. Forbruket skjer FØR
 *    tokenutvekslingen: en feil underveis gir et brukt forsøk, ikke et som kan prøves igjen.
 *  - BUNDET TIL NETTLESEREN: `state` er det IdP-en ekkoer; i tillegg kreves en tilfeldig binding-hemmelighet (cookie) hvis SHA-256 er lagret. En callback uten riktig cookie (innloggings-CSRF: angriperen gir offeret sin
 *    callback-URL) avvises UTEN at forsøket forbrukes (offeret kan fullføre sitt eget). Sammenligningen er konstant-tid.
 *  - KORT TTL: `expires_at` settes av DATABASENS klokke (maks 15 minutter, CHECK i skjemaet); utløpt = avvist.
 *  - Hemmelighetene lagres som SHA-256 (`state`, binding). `nonce` og `code_verifier` lagres rått (de trengs ved callback) men forlater aldri serveren utover `nonce`/`code_challenge` i autorisasjons-URL-en, og raden er
 *    verdiløs uten koden IdP-en gir nettleseren. Idet forsøket FORBRUKES overskrives begge med en fast plassholder (A-LOW-2): en forbrukt rad bærer aldri en ekte verdi. Et uforbrukt forsøk (også et utløpt) beholder verdiene til raden
 *    slettes. Klienten (nettleseren) holder kun `state` og binding-cookien.
 *  - BEGRENSET: en HARD tak på åpne (ikke utløpte, ikke brukte) forsøk (telling + innsetting serialisert per tenant av en advisory lock) hindrer at uautentiserte `/auth/oidc/start`-kall fyller tabellen; utløpte rader slettes KUN opportunistisk ved NESTE `create` (eldre enn en time; ingen tidsstyrt jobb).
 */
export interface AttemptStoreOptions {
  /** Login-/revisjonstenanten (`JARVIS_OIDC_AUDIT_TENANT_ID`, standard eierens tenant). */
  tenantId: string;
  ttlSeconds: number;
  maxPending: number;
}

export type AttemptCreateResult =
  | { ok: true; attemptId: string; bindingSecret: string; ttlSeconds: number }
  | { ok: false; reason: "too_many_pending" };

export type AttemptConsumeResult =
  | { ok: true; attemptId: string; issuer: string; attempt: LoginAttemptSecrets }
  | { ok: false; reason: "unknown_state" | "binding_mismatch" | "already_used" | "expired" };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function hexEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export const OIDC_ATTEMPT_MAX_TTL_SECONDS = 900;

export class OidcAttemptStore {
  constructor(private readonly pool: pg.Pool, private readonly options: AttemptStoreOptions) {
    if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds < 30 || options.ttlSeconds > OIDC_ATTEMPT_MAX_TTL_SECONDS) throw new Error("oidc_attempt_ttl_invalid");
    if (!Number.isInteger(options.maxPending) || options.maxPending < 1 || options.maxPending > 100_000) throw new Error("oidc_attempt_max_pending_invalid");
  }

  async create(attempt: LoginAttemptSecrets, issuer: string): Promise<AttemptCreateResult> {
    const attemptId = `oa_${randomUUID()}`;
    const bindingSecret = randomBytes(32).toString("base64url");
    return withTenantTransaction(this.pool, this.options.tenantId, async (client): Promise<AttemptCreateResult> => {
      // A-LOW-4 / B-L4: taket er HARDT. Telling og innsetting serialiseres per tenant med en transaksjonsbundet advisory lock (frigis ved COMMIT/ROLLBACK); uten den kan samtidige kall alle se «under taket» og alle sette inn.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`oidc-login-attempts:${this.options.tenantId}`]);
      // opportunistisk opprydding av utløpte rader (begrenset batch; indeksen (tenant_id, expires_at) gjør den billig)
      await client.query(
        `DELETE FROM oidc_login_attempts WHERE attempt_id IN (SELECT attempt_id FROM oidc_login_attempts WHERE tenant_id = $1 AND expires_at < now() - interval '1 hour' LIMIT 200)`,
        [this.options.tenantId]
      );
      const pending = await client.query("SELECT count(*)::int AS n FROM oidc_login_attempts WHERE tenant_id = $1 AND consumed_at IS NULL AND expires_at > now()", [this.options.tenantId]);
      if ((pending.rows[0] as { n: number }).n >= this.options.maxPending) return { ok: false, reason: "too_many_pending" };
      await client.query(
        `INSERT INTO oidc_login_attempts (attempt_id, tenant_id, state_hash, binding_hash, issuer, nonce, code_verifier, redirect_uri, started_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10))`,
        [attemptId, this.options.tenantId, sha256(attempt.state), sha256(bindingSecret), issuer, attempt.nonce, attempt.codeVerifier, attempt.redirectUri, new Date(attempt.createdAtMs), this.options.ttlSeconds]
      );
      return { ok: true, attemptId, bindingSecret, ttlSeconds: this.options.ttlSeconds };
    });
  }

  /** Forbruker forsøket atomisk. `bindingSecret` mangler/er feil => `binding_mismatch` og forsøket FORBLIR uforbrukt. */
  async consume(state: string, bindingSecret: string | undefined): Promise<AttemptConsumeResult> {
    if (typeof state !== "string" || state.length < 16 || state.length > 256) return { ok: false, reason: "unknown_state" };
    return withTenantTransaction(this.pool, this.options.tenantId, async (client): Promise<AttemptConsumeResult> => {
      const found = await client.query(
        `SELECT attempt_id, binding_hash, issuer, nonce, code_verifier, redirect_uri, started_at, consumed_at IS NOT NULL AS used, expires_at <= now() AS expired
           FROM oidc_login_attempts WHERE tenant_id = $1 AND state_hash = $2 FOR UPDATE`,
        [this.options.tenantId, sha256(state)]
      );
      const row = found.rows[0] as { attempt_id: string; binding_hash: string; issuer: string; nonce: string; code_verifier: string; redirect_uri: string; started_at: Date; used: boolean; expired: boolean } | undefined;
      if (row === undefined) return { ok: false, reason: "unknown_state" };
      if (typeof bindingSecret !== "string" || bindingSecret.length === 0 || bindingSecret.length > 256 || !hexEqual(row.binding_hash, sha256(bindingSecret))) return { ok: false, reason: "binding_mismatch" };
      if (row.used) return { ok: false, reason: "already_used" };
      if (row.expired) return { ok: false, reason: "expired" };
      // A-LOW-2: verdiene er lest ovenfor (samme transaksjon, radlås), og overskrives nå med en FAST plassholder (lengdene tilfredsstiller CHECK-grensene 16 og 43): en forbrukt rad bærer aldri en ekte nonce/code_verifier.
      const consumed = await client.query(
        "UPDATE oidc_login_attempts SET consumed_at = now(), nonce = repeat('x', 16), code_verifier = repeat('x', 43) WHERE attempt_id = $1 AND consumed_at IS NULL",
        [row.attempt_id]
      );
      if (consumed.rowCount !== 1) return { ok: false, reason: "already_used" };
      return {
        ok: true,
        attemptId: row.attempt_id,
        issuer: row.issuer,
        attempt: { state, nonce: row.nonce, codeVerifier: row.code_verifier, redirectUri: row.redirect_uri, createdAtMs: row.started_at.getTime() }
      };
    });
  }
}
