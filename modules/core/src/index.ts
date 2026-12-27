export * from "./db/pool.ts";
export * from "./db/migrator.ts";
export * from "./db/database-registration.ts";
export * from "./db/pg-date.ts";
export * from "./services/audit-writer.ts";
export * from "./services/confirmation-store.ts";
export * from "./services/bound-call-detail.ts";
export * from "./services/secret-scan.ts";
export * from "./services/secret-scan-structured.ts";
export * from "./services/display-text.ts";
export * from "./services/identity-service.ts";
export * from "./services/session-service.ts";
export * from "./services/event-writer.ts";
export * from "./services/approval-store.ts";
export * from "./services/message-store.ts";
export * from "./services/context-builder.ts";
export * from "./services/fast-router.ts";
export * from "./services/device-service.ts";
export * from "./services/device-enrollment-service.ts";
export * from "./services/session-grant-service.ts";
// WP-MC3 (HF3 MC-3): org-switch og medlemskapsliste (DORMANT bak JARVIS_MC_ORG_SESSIONS).
export * from "./services/org-session-service.ts";
// WP-MC4a (HF3 MC-4 del a): device trust, posture-evidence og nedgradering (DORMANT bak JARVIS_MC_DEVICE_TRUST).
export * from "./services/device-trust-gate.ts";
export * from "./services/device-trust-service.ts";
export * from "./services/device-posture-service.ts";
export * from "./services/device-authority.ts";
// WP-MC7 (HF3 MC-7): authority v2 (godkjennerregister, engangsforbruk v2, policyfakta, revisjon, policytjeneste; DORMANT bak JARVIS_MC_AUTHORITY_V2).
export * from "./services/authority-v2-store.ts";
// WP-MC4b (HF3 MC-4 del b): distinct-device-kilden (andre signerende enhet) og den servereide initiator-vakten. DORMANT bak JARVIS_MC_COMPANY_LOCK=enforce.
export * from "./services/second-device-verifier.ts";
// WP-MC4b: Company Lock-tjenesten (verify/issue/switch) og risikokilden. DORMANT bak JARVIS_MC_COMPANY_LOCK.
export * from "./services/company-lock-service.ts";
export * from "./services/approval-prompt-ledger.ts";
export * from "./services/recovery-notifier.ts";
export * from "./services/recovery-service.ts";
export * from "./services/recovery-admin-service.ts";
export * from "./services/recovery-contact-service.ts";
export * from "./services/succession-service.ts";
export * from "./services/company-lock-admin-service.ts";
export * from "./services/voice-session-authority.ts";
export * from "./services/channel-session-authority.ts";
export * from "./services/telegram-owner-authority.ts";
export * from "./services/runtime-role.ts";
export * from "./services/platform-role.ts";
export * from "./platform-secrets/index.ts";
// WP-MC5b (HF3 MC-5 del b): per-org `secret_ref`-register og -resolver, miljøvakt og rotasjon (DORMANT bak JARVIS_MC_VAULT_V2).
export * from "./vault-v2/index.ts";
// WP-MC6a (HF3 MC-6 del a): connections-register per organisasjon (register, tilgangsport for Tool Gateway, invalidering, sveip, provider-verifisering). DORMANT bak JARVIS_MC_CONNECTIONS.
export * from "./connections/index.ts";
// WP-MC6b (HF3 §7/§13.3): AI-grensen (egress-port, leverandørregister og org-modellpolicy). DORMANT bak JARVIS_MC_AI_EGRESS.
export * from "./ai-egress/index.ts";
// WP-MC9 (HF3 MC-9 del a): agent-runtime per organisasjon og miljø (OrgRuntimeContext, avgjørelsestabell, sveipregister, planlegger, `sweepTargets`/`inOrgRuntime`). BUILT_UNWIRED bak JARVIS_MC_PER_ORG_FANOUT (wiring i del b).
export * from "./org-runtime/index.ts";
export * from "./services/erasure-ledger.ts";
export * from "./services/erasure-fence.ts";
export * from "./services/operational-retention.ts";
// WP-H3 (HF1-rest, migrasjon 300): ÉN felles worker-register + måletabell for permanent-ukjente (DORMANT bak JARVIS_WORKER_REGISTRY=on).
export * from "./services/worker-registry.ts";
// WP-H3 fiksrunde 1 (A-M1): ÉN delt SIGTERM/SIGINT-koordinator for policy-journalen og worker-registeret (de drepte hverandre).
export * from "./services/signal-drain.ts";
export * from "./services/policy-audit-sink.ts";
export * from "./services/tenant-catalog.ts";
export * from "./services/business-tenant-provisioning.ts";
export * from "./services/org-lifecycle.ts";
export * from "./services/org-direct-write.ts";
export * from "./services/membership-service.ts";
export * from "./services/org-profile.ts";
// WP-MC1a (HF3 MC-1a): IdP-koblinger, OIDC-forsøk og innloggingsorkestrering (DORMANT bak JARVIS_OIDC).
export * from "./services/idp-link-service.ts";
export * from "./services/oidc-attempt-store.ts";
export * from "./services/oidc-login-service.ts";
// `sealVerifiedLogin` eksporteres bevisst IKKE fra pakken: kun `OidcLoginService` (relativ import) kan lage en `VerifiedLogin` (kildevakt: wpmc1a-verified-login.test.ts).
export { VERIFIED_LOGIN_TTL_MS, VerifiedLoginError, consumeVerifiedLogin } from "./services/verified-login.ts";
export type { VerifiedLogin, VerifiedLoginData, VerifiedLoginFailure } from "./services/verified-login.ts";
// WP-DX1a (HF6 §15): Postgres-utboks for EventEnvelope v2 (DORMANT, ingen kobling i apps/*).
export * from "./services/event-outbox.ts";
// WP-MC13a (HF3 MC-13 del a): Security Event Plane (regelmotor, lager, recorder, rate-limit-policy og uavhengig varslingskanal; DORMANT bak JARVIS_MC_SECEVENTS).
export * from "./security-events/index.ts";
// WP-MC8b (HF3 MC-8 del b): isolasjonsbevis for retrieval (validering før retur), objektnøkkel-policy + tilgangskrav (DORMANT, ingen leverandør) og tenant-nøklede cachenøkler.
export * from "./isolation/index.ts";
// WP-SECFIX8: den felles parseren for boolske vernebrytere (`@jarvis/contracts`); re-eksportert fordi `apps/api/src/platform-vault-wiring.ts` kun importerer `@jarvis/core`.
export { GuardSwitchInvalidError, assertGuardSwitches, guardSwitchState, type GuardSwitchSpec, type GuardSwitchState } from "@jarvis/contracts";
// WP-MC13b (HF3 MC-13 TA1-TA3): manipulasjonssikker revisjonslogg (hash-kjede i migrasjon 180, sjekkpunkter, verifisering, filsink og monitor). Jobbene er DORMANT bak JARVIS_MC_AUDIT_CHAIN (worker); kjeden bygges alltid av databasen.
export * from "./audit-chain/index.ts";
