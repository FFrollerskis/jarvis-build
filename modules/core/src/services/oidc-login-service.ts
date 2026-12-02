import type pg from "pg";
import { IdentityAssertionSchema, idpAuthStrengthAtLeast, idpFailureCategory, type IdentityProviderAdapter, type IdpAuthStrength, type IdpFailureCategory } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { subjectRef, type ResolvedLink } from "./idp-link-service.ts";
import type { OidcAttemptStore } from "./oidc-attempt-store.ts";
import { VERIFIED_LOGIN_TTL_MS, sealVerifiedLogin, type VerifiedLogin } from "./verified-login.ts";

/**
 * WP-MC1a K3/K5/K6/K8: `OidcLoginService` - orkestreringen av en OIDC-innlogging: start (forsøk + autorisasjons-URL) og callback (forbruk forsøk, verifiser bevis, finn kobling, revider, gi en `VerifiedLogin`).
 *
 * SIKKERHETSEGENSKAPER (testet):
 *  - Forsøket forbrukes ATOMISK og FØR tokenutvekslingen; replay av code/state avvises; callback uten riktig nettleser-binding avvises uten å brenne offerets forsøk (innloggings-CSRF).
 *  - Beviset (`IdentityAssertion`) valideres på nytt her (`.strict()`): en adapter som returnerer roller/organisasjon avvises. Utstederen må være adapterens.
 *  - Autentiseringsstyrken (`passive|active`, aldri `signed`) må nå `minAuthStrength` (standard `active`).
 *  - Koblingen (issuer, subject) -> person leses KUN fra Jarvis' egen tabell; ingen kobling => `identity_not_linked` (aldri automatisk kobling, aldri e-post). IdP-roller/-organisasjoner/e-post påvirker ingenting.
 *  - UTFALLET er en revidert `oidc_login_verified`-hendelse (i koblingens tenant) og en forseglet `VerifiedLogin` (kortlevd, enkeltbruk, aldri serialisert). Ingen sesjon, grant, cookie eller token utstedes (MC3, `DEFERRED`), og en
 *    OIDC-innlogging kan aldri tilfredsstille step-up/klasse D.
 *  - Feil: hver mislykket start/callback revideres (`oidc_login_failed`/`oidc_login_unlinked`) i login-/revisjonstenanten med en LUKKET årsakskode og aldri tokens, kode, verifier, svarkropper eller rå subject. Mot nettleseren
 *    går kun en grov kategori.
 *  - IdP nede: `start`/`callback` feiler lukket (`idp_unavailable`). Eksisterende grant-sesjoner berøres ikke (de verifiseres lokalt og bruker aldri denne tjenesten).
 */
export type OidcFailureCategory = IdpFailureCategory | "identity_not_linked" | "auth_strength_insufficient" | "too_many_attempts";

export type OidcStartResult =
  | { ok: true; authorizationUrl: string; bindingSecret: string; ttlSeconds: number }
  | { ok: false; category: OidcFailureCategory; code: string };

export type OidcCallbackResult = { ok: true; login: VerifiedLogin } | { ok: false; category: OidcFailureCategory; code: string };

export interface OidcCallbackInput {
  code?: string;
  state?: string;
  error?: string;
  iss?: string;
  /** Verdien i nettleserens binding-cookie (kun hemmeligheten), eller `undefined`. */
  bindingSecret?: string;
}

export interface OidcLoginServiceDeps {
  pool: pg.Pool;
  adapter: IdentityProviderAdapter;
  attempts: Pick<OidcAttemptStore, "create" | "consume">;
  links: { resolve(issuer: string, subject: string): Promise<ResolvedLink | null> };
  /** Login-/revisjonstenanten: mottar revisjon av mislykkede og ukoblede forsøk (samme tenant som attempt-lageret). */
  auditTenantId: string;
  minAuthStrength?: IdpAuthStrength;
  now?: () => number;
  /** MC3 kobler seg på her senere; MC1a setter den aldri i produksjon (ingen sesjonsutstedelse). */
  onVerified?: (login: VerifiedLogin) => void | Promise<void>;
}

const SYSTEM_ACTOR = "system";

export class OidcLoginService {
  private readonly minStrength: IdpAuthStrength;
  private readonly now: () => number;

  constructor(private readonly deps: OidcLoginServiceDeps) {
    this.minStrength = deps.minAuthStrength ?? "active";
    this.now = deps.now ?? Date.now;
  }

  private async auditFailure(type: "oidc_login_failed" | "oidc_login_unlinked", stage: "start" | "callback", code: string, category: OidcFailureCategory, extra: Record<string, unknown> = {}): Promise<void> {
    await withTenantTransaction(this.deps.pool, this.deps.auditTenantId, (client) =>
      writeAudit(client, { tenant_id: this.deps.auditTenantId, person_id: SYSTEM_ACTOR }, { type, decision: "DENY", reason: code, action: `oidc_${stage}`, payload: { stage, category, ...extra } })
    );
  }

  private async fail(stage: "start" | "callback", code: string, category: OidcFailureCategory, extra: Record<string, unknown> = {}): Promise<{ ok: false; category: OidcFailureCategory; code: string }> {
    await this.auditFailure("oidc_login_failed", stage, code, category, extra);
    return { ok: false, category, code };
  }

  async start(input: { redirectUri: string }): Promise<OidcStartResult> {
    const begun = await this.deps.adapter.beginLogin({ redirectUri: input.redirectUri });
    if (!begun.ok) return this.fail("start", begun.code, idpFailureCategory(begun.code));
    const stored = await this.deps.attempts.create(begun.attempt, this.deps.adapter.issuer);
    if (!stored.ok) return this.fail("start", stored.reason, "too_many_attempts");
    return { ok: true, authorizationUrl: begun.authorizationUrl, bindingSecret: stored.bindingSecret, ttlSeconds: stored.ttlSeconds };
  }

  async complete(input: OidcCallbackInput): Promise<OidcCallbackResult> {
    if (typeof input.state !== "string" || input.state.length === 0) return this.fail("callback", "callback_params_invalid", "callback_invalid");
    const consumed = await this.deps.attempts.consume(input.state, input.bindingSecret);
    if (!consumed.ok) return this.fail("callback", `attempt_${consumed.reason}`, "callback_invalid");
    const attemptId = consumed.attemptId;
    if (consumed.issuer !== this.deps.adapter.issuer) return this.fail("callback", "attempt_issuer_mismatch", "callback_invalid", { attempt_id: attemptId });

    const done = await this.deps.adapter.completeLogin({
      attempt: consumed.attempt,
      callback: {
        state: input.state,
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.iss !== undefined ? { iss: input.iss } : {})
      }
    });
    if (!done.ok) return this.fail("callback", done.code, idpFailureCategory(done.code), { attempt_id: attemptId });

    // forsvar i dybden: selv om en annen adapter returnerer mer enn et bevis, aksepteres kun nøyaktig `IdentityAssertion`
    const parsed = IdentityAssertionSchema.safeParse(done.assertion);
    if (!parsed.success) return this.fail("callback", "assertion_invalid", "token_invalid", { attempt_id: attemptId });
    const assertion = parsed.data;
    if (assertion.issuer !== this.deps.adapter.issuer) return this.fail("callback", "assertion_issuer_mismatch", "token_invalid", { attempt_id: attemptId });
    const ref = subjectRef(assertion.issuer, assertion.subject);

    if (!idpAuthStrengthAtLeast(assertion.auth_strength, this.minStrength)) {
      return this.fail("callback", "auth_strength_insufficient", "auth_strength_insufficient", { attempt_id: attemptId, subject_ref: ref, auth_strength: assertion.auth_strength });
    }

    const link = await this.deps.links.resolve(assertion.issuer, assertion.subject);
    if (link === null) {
      await this.auditFailure("oidc_login_unlinked", "callback", "identity_not_linked", "identity_not_linked", { attempt_id: attemptId, issuer: assertion.issuer, subject_ref: ref, auth_strength: assertion.auth_strength });
      return { ok: false, category: "identity_not_linked", code: "identity_not_linked" };
    }

    const verifiedAtMs = this.now();
    const member = await withTenantTransaction(this.deps.pool, link.tenant_id, async (client) => {
      const membership = await client.query("SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [link.person_id, link.tenant_id]);
      if (!membership.rowCount) return false;
      await writeAudit(client, { tenant_id: link.tenant_id, person_id: link.person_id }, {
        type: "oidc_login_verified", decision: "ALLOW", reason: "verified", action: "oidc_callback",
        payload: {
          link_id: link.link_id, issuer: assertion.issuer, subject_ref: ref, auth_strength: assertion.auth_strength, attempt_id: attemptId,
          ...(assertion.acr !== undefined ? { acr: assertion.acr } : {}), ...(assertion.amr !== undefined ? { amr: assertion.amr } : {}), ...(assertion.auth_time !== undefined ? { auth_time: assertion.auth_time } : {})
        }
      });
      return true;
    });
    if (!member) {
      await this.auditFailure("oidc_login_unlinked", "callback", "membership_missing", "identity_not_linked", { attempt_id: attemptId, subject_ref: ref, link_id: link.link_id });
      return { ok: false, category: "identity_not_linked", code: "identity_not_linked" };
    }

    const login = sealVerifiedLogin({
      person_id: link.person_id, tenant_id: link.tenant_id, link_id: link.link_id, issuer: assertion.issuer, subject_ref: ref, auth_strength: assertion.auth_strength,
      ...(assertion.acr !== undefined ? { acr: assertion.acr } : {}), ...(assertion.amr !== undefined ? { amr: assertion.amr } : {}), ...(assertion.auth_time !== undefined ? { auth_time: assertion.auth_time } : {}),
      attempt_id: attemptId, verified_at_ms: verifiedAtMs, expires_at_ms: verifiedAtMs + VERIFIED_LOGIN_TTL_MS
    }, this.now);
    if (this.deps.onVerified) await this.deps.onVerified(login);
    return { ok: true, login };
  }
}
