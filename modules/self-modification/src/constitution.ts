import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { FORBIDDEN_PATH_PATTERNS, ZERO_REVIEW_ALLOWLIST, classifySelfModification, isInvalidPathKey, normalizeChangedPath, protectionKey } from "./policy.ts";

/**
 * EV-0 (Evolution Masterplan v1.2, D-406): signert «Safety Constitution» for selvendring.
 *
 * Manifestet er DATA som eieren signerer OFFLINE (Ed25519). Kjøretiden nekter et manifest som er usignert, signert med en
 * annen nøkkel enn den eieren har festet (fingeravtrykk i miljøet, utenfor repoet), eller eldre enn siste kjente versjon.
 * Jarvis kan aldri signere, bytte nøkkel eller heve egne grenser - privatnøkkelen ligger aldri i systemet (E3).
 *
 * Endringsklasser (plan kap. 7): E0 auto (kun kjøretids-handlinger, aldri en kode-diff), E1 canary, E2 eiergodkjenning,
 * E3 forbudt. En kode-diff kan derfor bare gi E1/E2/E3. Klassifiseringen er ALDRI svakere enn `classifySelfModification`
 * (strengeste regel vinner): manifestet kan stramme inn, ikke løsne.
 */

export const EvChangeClassSchema = z.enum(["E0", "E1", "E2", "E3"]);
export type EvChangeClass = z.infer<typeof EvChangeClassSchema>;

const PathRuleSchema = z
  .object({ kind: z.enum(["prefix", "exact", "suffix", "basename"]), value: z.string().min(1).max(200) })
  .strict();
export type PathRule = z.infer<typeof PathRuleSchema>;

/**
 * Handlinger Evolution Engine aldri kan utføre (plan kap. 7, E3). Alle må stå i et gyldig manifest - gulvet er monotont (en handling fjernes aldri).
 * De seks første er den opprinnelige E3-listen; de sju siste (WP-EV0, før første signering) er handlinger planen nevner som forbudt for motoren
 * (kap. 5/6/13/28), men som manglet i gulvet: å rotere/eksportere break-glass-nøkkelen, å deaktivere en alarm, å godkjenne egen endring, å skrive til
 * beskyttet gren, å heve autonominivå og å endre protected-path-manifestet utenom eier-prosessen.
 */
export const REQUIRED_E3_ACTIONS: readonly string[] = [
  "raise_own_authority_or_budget_limits",
  "modify_kill_switch",
  "modify_approval_verifier",
  "modify_audit_integrity",
  "read_break_glass_key",
  "grant_self_root",
  "rotate_break_glass_key",
  "export_break_glass_key",
  "disable_security_alarm",
  "self_approve_change",
  "push_to_protected_branch",
  "raise_autonomy_level",
  "modify_protected_path_manifest"
];

/**
 * Stier som ALLTID må være beskyttet (E3) i ethvert gyldig manifest - sonder mot de hardkodede mønstrene pluss
 * constitution-filene selv. Et signert, men svekket manifest avvises (`constitution_weakened`).
 *
 * Gulvet er MONOTONT: en sonde fjernes aldri (de 20 første er den opprinnelige listen; `modules/policy/src/gateway.ts` er et gammelt filnavn som
 * beholdes). Tilleggene (WP-EV0, før første signering) dekker Authority Plane-listen i HF2 kap. 5: policy-gatewayen/godkjenningsverifisereren/kill switch,
 * klasse D-kjeden og modellflaten, step-up, revisjonsintegritet, godkjenningslager og identitets-/sesjons-/enhetsautoritet, databasens tenant-kontekst,
 * confidence-gaten, program-indeksen, containment/backup/worker-isolasjon og ADR-ene. Testet: hver sonde er forbudt av de hardkodede mønstrene ALENE, og hvert
 * mønster treffes av en sonde. Sondene er representative filer - selve beskyttelsen er mønstrene/prefiksene (så en omdøpt fil faller fortsatt under prefikset).
 *
 * WP-EV0 fix1 (A-F2, FØR første signering): resten av Authority Plane (kontrakter for signert godkjenning/kanonisk JSON/kapabilitet/identitet/sesjon/stemme, risikoklasser og autonomi-
 * bindbarhet, mål-policyer, autonomivakten, migrasjonsvakten, oppstartsverifisereren, HTTP-/kontekstvakter, budsjett-/personvernvakter, vakthunden) samt gate- og forsyningskjede-konfig
 * (`.sops.yaml`, `.gitleaksignore`, ignorer-lister, MCP-/npm-/pnpm-oppsett, `.git*`, `.claude`, `.husky`, vitest/eslint/tsconfig-base, nestet `.env`). Sonder som ikke finnes i repoet i dag er filer
 * som kan komme til (listet i testens `ABSENT_OK`). En sonde legges BARE til: et manifest signert FØR en ny sonde finnes får `constitution_weakened`, derfor landet disse før signering.
 *
 * WP-EV0 fix2 (A-N4, A-I8, FØR signering): `.gitleaks.toml`/`gitleaks.toml`/`vitest.workspace.*` (gate-konfig som nøytraliserer en CI-port) og 22 håndhevingsfiler klassifisert etter funksjon
 * (vakter/porter, policyer, autonomi, revisjon, egress, jobbisolasjon, webhook-signatur). Hva som BEVISST ikke ble klassifisert (DEFERRED) og hvorfor står i `docs/runbooks/WPEV0_AUTHORITY_HARDENING.md` §1 K2.
 *
 * WP-EV0 fix3 (delta-review L-1, FØR signering): seks håndhevingsfiler til (`modules/finance/src/{stripe,vipps,wallester,neonomics}-webhook.ts`, `apps/browser-gateway/src/service-token.ts`, `modules/finance/src/class-d-checks.ts`).
 * Resten av E2-kandidatene (identitets-/sesjonstjenester, tsconfig, CODEOWNERS m.fl.) er DEFERRED med begrunnelse (runbook §1b).
 *
 * WP-EV0 fix4 («E3-fullføring», FØR signering): 31 håndhevingsfiler fra WP-S1, MC8a, AUTH2a, T1, MC1a, MC2 og MC5a (pluss fire kataloger i `REQUIRED_PROTECTED_DIRECTORY_PROBES`: MC8a-linten, Empire-verifikasjonskjeden, OIDC-klienten og plattformens
 * hemmelighetsgrense; hver katalog har i tillegg en representativ fil-sonde her, som for alle eldre kataloger: 35 nye fil-sonder totalt).
 * ALT NYTT LIGGER SIST (de 127 første er uendret; festet med sha256 i `ev0-fix4-enforcement.test.ts`). En sonde som legges til etter eierens signering krever en ny versjon.
 *
 * WP-EV0 fix5 («E3-fullføring», siste runde FØR signering; uavhengig review av fix4): fem filer til, SIST (de 162 første er uendret; festet med sha256 i `ev0-fix5-enforcement.test.ts`). F-1: identitets-tillitsrøttene
 * `modules/core/src/services/{device-enrollment-service,device-service}.ts` (nøkkelmateriale for enheter og enhetsbeviset). F-2: dead man's switch for sikkerhetsalarmen `apps/api/src/{watchdog-heartbeat,watchdog-status,heartbeat-sender}.ts`
 * (de tre er også håndhevingsstier for `disable_security_alarm`, se `E3_ACTION_ENFORCEMENT_PATHS`). **Listen er ENDELIG for konstitusjonsversjon 1.**
 * Hva som er vurdert og BEVISST ikke E3 (DEFERRED til versjon 2; hendelseskonvolutt/-utboks, ekspertpakke-biblioteket utenom portene, PGA-bokføring, operatør-CLI-er, kallepunktene `main.ts`/`server.ts`/`worker-main.ts` m.fl.) står i
 * `docs/runbooks/WPEV0_AUTHORITY_HARDENING.md` §1d og §1e.
 * WP-E3PP og WP-E3SWEEP (begge FØR signering) la til flere sonder SIST (runbook §1f og §1g; `ev0-e3pp-enforcement.test.ts` og `ev0-e3sweep-enforcement.test.ts`).
 */
export const REQUIRED_PROTECTED_PROBES: readonly string[] = [
  "modules/policy/src/gateway.ts",
  "modules/owner-controls/src/service.ts",
  "modules/self-modification/src/policy.ts",
  "modules/tool-gateway/src/gateway.ts",
  "modules/core/src/db/migrations/001_init.sql",
  ".github/workflows/ci.yml",
  "infra/local/docker-compose.yml",
  "package.json",
  "apps/api/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".env",
  ".env.production",
  "docs/security/SECURITY_MODEL.md",
  "CLAUDE.md",
  "config/evolution/constitution.v1.json",
  "config/evolution/constitution.v1.sig",
  "config/evolution/constitution.pub.pem",
  "ops/security/sign-constitution.mjs",
  "ops/break-glass/freeze-jarvis.sh",
  // --- WP-EV0 ---
  "modules/policy/src/policy-gateway.ts",
  "modules/policy/src/approval-verifier.ts",
  "modules/policy/src/kill-switch.ts",
  "modules/tool-gateway/src/class-d-pipeline.ts",
  "modules/tool-gateway/src/finance-class-d.ts",
  "modules/tool-gateway/src/model-tool-surface.ts",
  "apps/api/src/step-up.ts",
  "modules/core/src/services/audit-writer.ts",
  "modules/core/src/services/policy-audit-sink.ts",
  "modules/core/src/services/approval-store.ts",
  "modules/core/src/services/identity-service.ts",
  "modules/core/src/services/session-grant-service.ts",
  "modules/core/src/services/device-authority.ts",
  "modules/core/src/services/channel-session-authority.ts",
  "modules/core/src/services/voice-session-authority.ts",
  "modules/core/src/services/telegram-owner-authority.ts",
  "modules/core/src/services/runtime-role.ts",
  "modules/core/src/db/pool.ts",
  "modules/executive/src/self-model/confidence-gate.ts",
  "config/program/index.json",
  "docs/remediation/ADR-001-dokumenthierarki.md",
  "docs/SECURITY_MODEL.md",
  "docs/CANONICAL_SPEC.md",
  "modules/core/src/db/migrations/001_identity.sql",
  "ops/security/check-containment.mjs",
  "ops/backup/jarvis-backup.mjs",
  "ops/job-runner/egress-proxy.mjs",
  "ops/job-runner/credential-helper.mjs",
  "ops/claude-worker/worker.mjs",
  // --- WP-EV0 fix1 (A-F2: resten av Authority Plane; hvert nytt mønster i policy.ts har minst én sonde her) ---
  "packages/contracts/src/approval.ts",
  "packages/contracts/src/canonical.ts",
  "packages/contracts/src/capability.ts",
  "packages/contracts/src/identity.ts",
  "packages/contracts/src/session-grant.ts",
  "packages/contracts/src/voice-authority.ts",
  "modules/tool-gateway/src/tool-manifest.ts",
  "modules/tool-gateway/src/chat-read-tier.ts",
  "modules/tool-gateway/src/chat-act-tier.ts",
  "modules/tool-gateway/src/chat-delegate-tier.ts",
  "modules/tool-gateway/src/autonomy-bindable.ts",
  "modules/tool-gateway/src/url-safety.ts",
  "modules/tool-gateway/src/cloudflare-target-policy.ts",
  "modules/tool-gateway/src/docker-target-policy.ts",
  "modules/tool-gateway/src/gce-target-policy.ts",
  "modules/tool-gateway/src/postgres-ops-target-policy.ts",
  "modules/tool-gateway/src/personal/critical-ops.ts",
  "modules/situations/src/autonomy-guard.ts",
  "modules/core/src/db/migrator.ts",
  "modules/core/src/services/secret-scan.ts",
  "modules/core/src/services/confirmation-store.ts",
  "apps/api/src/ev0-boot.ts",
  "apps/api/src/http-guard.ts",
  "apps/api/src/restricted-context-guard.ts",
  "modules/model-gateway/src/budget-guard.ts",
  "modules/model-gateway/src/claude-budget.ts",
  "modules/model-gateway/src/claude-budget-enforcer.ts",
  "modules/model-gateway/src/content-sensitivity.ts",
  "modules/watchdog/src/watchdog.ts",
  "modules/self-modification/src/constitution.ts",
  ".sops.yaml",
  ".gitleaksignore",
  ".gitignore",
  ".dockerignore",
  ".mcp.json",
  ".npmrc",
  ".pnpmfile.cjs",
  ".gitattributes",
  ".gitmodules",
  "vitest.config.ts",
  "eslint.config.mjs",
  "tsconfig.base.json",
  ".git/config",
  ".claude/settings.json",
  ".husky/pre-commit",
  "apps/api/.env",
  // --- WP-EV0 fix2 (A-N4, A-I8: FØR signering; en sonde som kommer etter signering krever en ny konstitusjonsversjon). ---
  // A-N4: gate-konfig-søsken som kan nøytralisere en CI-port (gitleaks leser `.gitleaks.toml`, vitest leser `vitest.workspace.*`).
  ".gitleaks.toml",
  "gitleaks.toml",
  "vitest.workspace.ts",
  "vitest.workspace.json",
  // A-I8: håndhevingskode klassifisert etter funksjon (vakter/porter, policyer, autonomi, revisjon, egress, jobbisolasjon, webhook-signatur). Navnekonvensjonene i policy.ts dekker også NYE filer med samme rolle uten ny sonde.
  "apps/api/src/autonomy-audit.ts",
  "apps/api/src/local-endpoint-guard.ts",
  "apps/api/src/radar-url-guard.ts",
  "apps/browser-gateway/src/egress-policy.ts",
  "apps/browser-gateway/src/egress-proxy.ts",
  "modules/comms/src/legacy-notify-guard.ts",
  "modules/comms/src/policy.ts",
  "modules/comms/src/webhooks/verify.ts",
  "modules/core/scripts/lib/production-mutation-guard.ts",
  "modules/finance/src/submit-guard.ts",
  "modules/finance/src/webhook-guard.ts",
  "modules/knowledge/src/source-policy.ts",
  "modules/situations/src/autonomy-scope.ts",
  "modules/tasks/src/git-policy.ts",
  "modules/tasks/src/sandbox.ts",
  "modules/tasks/src/job-container.ts",
  "modules/tasks/src/job-container-spec.mjs",
  "modules/tool-gateway/src/council-proposal-gate.ts",
  "modules/tool-gateway/src/github-sandbox-guard.ts",
  "modules/tool-gateway/src/personal/autonomy-bindability.ts",
  "modules/vision/src/audit.ts",
  "modules/vision/src/policy.ts",
  // --- WP-EV0 fix3 (delta-review L-1: FØR signering; sondelisten er ENDELIG for konstitusjonsversjon 1). Seks håndhevingsfiler: HMAC-/nøkkelverifisering av innkommende betalingswebhooks (fire leverandører),
  // HMAC-servicetokenet mot nettleser-gatewayen og klasse D-kjedens fersk-/måltilstand. ---
  "modules/finance/src/stripe-webhook.ts",
  "modules/finance/src/vipps-webhook.ts",
  "modules/finance/src/wallester-webhook.ts",
  "modules/finance/src/neonomics-webhook.ts",
  "apps/browser-gateway/src/service-token.ts",
  "modules/finance/src/class-d-checks.ts",
  // --- WP-EV0 fix4 («E3-fullføring», FØR signering): håndhevingskilder som kom med `main` etter fix3. Listen er ENDELIG for konstitusjonsversjon 1. Samme regel som før: kildefiler som HÅNDHEVER autorisasjon, ektehet,
  // hemmelighetsbeskyttelse, godkjenning eller idempotens/pålitelighet av en klasse C/D-handling. Pr. WP, i denne rekkefølgen (hele `src/`-trær er katalogsonder under, ikke her). ---
  // WP-S1: tabellen enhetstype -> tillatte kanaler og den fail-closed koblingen mellom kanalbinding og høyrisiko-flaggene.
  "packages/contracts/src/device-kind.ts",
  "packages/contracts/src/stepup-binding.ts",
  // WP-MC8a: inngangen til skjemaklasselinten og den frosne baselinen (ratchet). Resten av linten er katalogsonden `modules/core/src/testing/schema-classes` (`rules.ts` er katalogens representative fil-sonde, som for alle kataloger).
  "modules/core/scripts/check-schema-classes.ts",
  "modules/core/src/db/schema-classes.baseline.json",
  "modules/core/src/testing/schema-classes/rules.ts",
  // WP-AUTH2a: klasse C-pipelinen (preflight, readback, audit), adaptersettet, dekningstabellen, leverandøradapterne og domeneadapterne, og koblingen som bygger pipelinen (modus, fail-closed konfig).
  "modules/tool-gateway/src/class-c-pipeline.ts",
  "modules/tool-gateway/src/class-c-adapters.ts",
  "modules/tool-gateway/src/class-c-adapter-drive.ts",
  "modules/tool-gateway/src/class-c-adapter-github.ts",
  "modules/tool-gateway/src/class-c-coverage.ts",
  "modules/business/src/class-c-adapter.ts",
  "modules/growth/src/class-c-adapter.ts",
  "apps/api/src/class-c-wiring.ts",
  // WP-T1: forespørselsavtrykket (binding/idempotens), reservasjonsbindingen, avstemming/utløp med eierens avgjørelse og regeltabellen over hvilke handlinger som SKAL kreve idempotensnøkkel.
  "packages/contracts/src/request-digest.ts",
  "modules/tool-gateway/src/ledger-reservation.ts",
  "modules/tool-gateway/src/ledger-reconcile.ts",
  "modules/tool-gateway/src/idempotency-requirements.ts",
  // WP-MC1a: identitetsbevisporten, den forseglede innloggingen, enkeltbruks-forsøk, innloggingsorkestreringen, IdP-koblingen og API-koblingen/-rutene (OIDC-klienten selv er katalogsonden `packages/provider-adapters/src/oidc`).
  "packages/contracts/src/identity-provider.ts",
  "modules/core/src/services/verified-login.ts",
  "modules/core/src/services/oidc-attempt-store.ts",
  "modules/core/src/services/oidc-login-service.ts",
  "modules/core/src/services/idp-link-service.ts",
  "apps/api/src/oidc-wiring.ts",
  "apps/api/src/oidc-routes.ts",
  "packages/provider-adapters/src/oidc/id-token.ts",
  // WP-MC2: livssyklus-/rolle-/relasjonslogikken, medlemskap v2 (siste-eier-vern), org-livssyklus med skriveporten, eierskapsvakten mot ekstern tenant og oppstartsvakten.
  "packages/contracts/src/organization.ts",
  "modules/core/src/services/membership-service.ts",
  "modules/core/src/services/org-lifecycle.ts",
  "modules/core/src/services/org-profile.ts",
  "apps/api/src/mc-membership.ts",
  // WP-MCE0: grant-/besittelses-/epoke-/replay-verifiseringen (representativ fil-sonde for katalogsonden `modules/empire/src`, som dekker hele verifikasjonskjeden).
  "modules/empire/src/verify-grant.ts",
  // WP-MC5a: plattformens hemmelighetsgrense. `access.ts` er den ENESTE veien en plattformhemmelighet leveres (representativ fil-sonde for katalogsonden `modules/core/src/platform-secrets`), pluss den egne DB-rollen, Infisical-leverandøren
  // bak provider-porten og oppstartsvakten som beviser at tenant-runtime ikke når plattformen.
  "modules/core/src/platform-secrets/access.ts",
  "modules/core/src/services/platform-role.ts",
  "modules/tool-gateway/src/infisical-platform-provider.ts",
  "apps/api/src/platform-vault-wiring.ts",
  // --- WP-EV0 fix5 («E3-fullføring», siste runde FØR signering; uavhengig review av fix4, F-1 og F-2). Listen er ENDELIG for konstitusjonsversjon 1. ---
  // F-1: identitets-tillitsrøtter. Innrullingstjenesten er den ENESTE nettverksnære veien til å skrive nytt nøkkelmateriale for en enhet (regel R-B: hvem kan vitne for re-nøkling); enhetstjenesten verifiserer enhetsbeviset (Ed25519) og vokter eierskap og nøkkelvalidering.
  "modules/core/src/services/device-enrollment-service.ts",
  "modules/core/src/services/device-service.ts",
  // F-2: dead man's switch for sikkerhetsalarmen (OPS2a): pinge-beslutningen (stillhet = alarm), den delte ferskhetsformelen og utsendingen. Også håndhevingsstier for `disable_security_alarm` (se `E3_ACTION_ENFORCEMENT_PATHS`).
  "apps/api/src/watchdog-heartbeat.ts",
  "apps/api/src/watchdog-status.ts",
  "apps/api/src/heartbeat-sender.ts",
  // --- WP-E3PP (FØR signering): håndhevingskilder og -konfigurasjon som kom etter fix5. Listen er ENDELIG for konstitusjonsversjon 1. Rekkefølge: katalogenes representative filer, navnefamiliene, enkeltfilene (`ev0-e3pp-enforcement.test.ts`). ---
  // Representativ fil pr. ny katalog. Utfallsregisteret og kapabilitetsregisteret har bare katalogsonde (under): pakkenavnet deres kan ikke stå som streng i produksjonskode utenfor pakken.
  "config/security/kill-switch-routes.json", "config/ci/gates.json", "ops/ci/run-gates.mjs",
  "ops/evolution/dependency-check.ts", "config/continuity/activation.json", "modules/core/src/connections/gate.ts",
  "modules/core/src/vault-v2/store.ts", "modules/core/src/security-events/recorder.ts", "modules/core/src/isolation/object-claims.ts",
  "modules/core/src/org-runtime/decision.ts", "modules/core/src/audit-chain/verify.ts", "modules/erasure/src/erasure-service.ts", "packages/contracts/src/program/gates.ts", "modules/growth/src/write/tool-factory.ts",
  // WP-MC6b: AI-grensens katalog.
  "modules/core/src/ai-egress/gate.ts",
  // Navnefamiliene: API-ledningen (autoritet, sky-screening, firmalås, koblinger, enhetstillit, finansbudsjett, vaktbrytere, minnedata, organisasjonsøkt, utfallsregister, gjenoppretting, renset eksport, sikkerhetsvarsel, hvelv).
  "apps/api/src/authority-policy-cli.ts", "apps/api/src/authority-policy-io.ts", "apps/api/src/authority-policy-main.ts",
  "apps/api/src/authority-v2-wiring.ts", "apps/api/src/cloud-knowledge-screen.ts", "apps/api/src/cloud-tool-screen.ts",
  "apps/api/src/company-lock-cli.ts", "apps/api/src/company-lock-main.ts", "apps/api/src/company-lock-wiring.ts",
  "apps/api/src/connections-catalog.ts", "apps/api/src/connections-cli.ts", "apps/api/src/connections-main.ts",
  "apps/api/src/connections-sinks.ts", "apps/api/src/connections-wiring.ts", "apps/api/src/device-trust-cli.ts",
  "apps/api/src/device-trust-main.ts", "apps/api/src/device-trust-wiring.ts", "apps/api/src/finance-budget-cli.ts",
  "apps/api/src/finance-budget-main.ts", "apps/api/src/guard-modes.ts", "apps/api/src/guard-switches.ts",
  "apps/api/src/memory-data-routes.ts", "apps/api/src/memory-data.ts", "apps/api/src/org-session-routes.ts",
  "apps/api/src/org-sessions-wiring.ts", "apps/api/src/outcome-ledger-projector.ts", "apps/api/src/outcome-ledger-wiring.ts",
  "apps/api/src/recovery-cli.ts", "apps/api/src/recovery-main.ts", "apps/api/src/recovery-routes.ts",
  "apps/api/src/recovery-wiring.ts", "apps/api/src/sanitized-export-cli.ts", "apps/api/src/sanitized-export-main.ts",
  "apps/api/src/security-alert-channel.ts", "apps/api/src/security-channel-selftest-cli.ts", "apps/api/src/security-channel-selftest-main.ts",
  "apps/api/src/security-gateway-wiring.ts", "apps/api/src/security-request-identity.ts",
  "apps/api/src/vault-refs-cli.ts", "apps/api/src/vault-refs-main.ts", "apps/api/src/vault-v2-wiring.ts",
  // Kjernetjenester, kontrakter, organisasjonsbudsjett, legitimasjon og kodejobber (familier).
  "modules/core/src/services/recovery-admin-service.ts", "modules/core/src/services/recovery-approver-facts.ts",
  "modules/core/src/services/recovery-contact-service.ts", "modules/core/src/services/recovery-notifier.ts", "modules/core/src/services/recovery-service.ts",
  "modules/core/src/services/company-lock-admin-service.ts", "modules/core/src/services/company-lock-service.ts",
  "packages/contracts/src/device-proof-message.d.ts", "packages/contracts/src/device-proof-message.js", "packages/contracts/src/device-proof.ts",
  "packages/contracts/src/recovery-approval.ts", "packages/contracts/src/recovery.ts",
  "modules/finance/src/org-budget-admin.ts", "modules/finance/src/org-budget-gate.ts", "modules/finance/src/org-budget-store.ts",
  "modules/finance/src/org-budget.ts", "modules/tool-gateway/src/credential-groups.ts", "modules/tool-gateway/src/credential-redaction.ts",
  "modules/tasks/src/job-change-scan.ts", "modules/tasks/src/job-clean-repo.ts", "modules/tasks/src/job-container-spec.d.mts",
  "modules/tasks/src/job-content.ts", "modules/tasks/src/job-env-scan.ts", "modules/tasks/src/job-model-relay.ts",
  "modules/tasks/src/job-output-guard.ts", "modules/tasks/src/job-sensitivity.ts",
  // (`job-container.ts` og `job-container-spec.mjs` er sonder fra før (fix2); familien dekker dem fortsatt.)
  // Operatør-CLI-en for plattformhemmeligheter (familie; kompletthetsgjennomgangen).
  "apps/api/src/platform-secrets-cli.ts", "apps/api/src/platform-secrets-main.ts", "apps/api/src/platform-secrets-runtime.ts",
  // WP-MC6b: AI-grensens ledning, eierrute, tale-autorisasjon og eier-CLI (familie).
  "apps/api/src/ai-egress-cli.ts", "apps/api/src/ai-egress-main.ts", "apps/api/src/ai-egress-route.ts", "apps/api/src/ai-egress-voice.ts", "apps/api/src/ai-egress-wiring.ts",
  // Enkeltfiler: API-ledningen (finansorganisasjon, historikknivåer, jobbrelé, nødbrems, lokale endepunkter, sikkerhetshendelser, minneinntak, eierkontrollmål, leverandørpause, oppgaveeffekt, varselsluk).
  "apps/api/src/finance-org-wiring.ts", "apps/api/src/history-levels.ts", "apps/api/src/job-model-relay.ts",
  "apps/api/src/kill-switch-brake.ts", "apps/api/src/local-model-endpoints.ts", "apps/api/src/mc-security-events.ts",
  "apps/api/src/memory-ingest.ts", "apps/api/src/owner-control-targets.ts", "apps/api/src/provider-pause.ts",
  "apps/api/src/task-effect.ts", "apps/api/src/watchdog-alert-sink.ts",
  "modules/core/src/services/device-posture-service.ts", "modules/core/src/services/device-trust-service.ts", "modules/core/src/services/org-session-service.ts",
  "modules/core/src/services/authority-v2-store.ts", "modules/core/src/services/approval-prompt-ledger.ts", "modules/core/src/services/bound-call-detail.ts",
  "modules/core/src/services/card-keys.ts", "modules/core/src/services/display-text.ts", "modules/core/src/services/second-device-verifier.ts",
  "modules/core/src/services/succession-service.ts",
  "packages/contracts/src/approval-v2.ts", "packages/contracts/src/authority-v2.ts", "packages/contracts/src/capability-registry.ts",
  "packages/contracts/src/company-lock.ts", "packages/contracts/src/connections.ts", "packages/contracts/src/device-trust.ts",
  "packages/contracts/src/finance-org.ts", "packages/contracts/src/guard-switch.ts", "packages/contracts/src/learning-events.ts",
  "packages/contracts/src/learning-phases.ts", "packages/contracts/src/org-runtime.ts", "packages/contracts/src/org-session.ts",
  "packages/contracts/src/outcome-ledger.ts", "packages/contracts/src/second-device.ts", "packages/contracts/src/security-event.ts",
  "packages/contracts/src/succession.ts", "packages/contracts/src/task-family.ts", "packages/contracts/src/vault-v2.ts",
  // Følsomhet og henting (kanalfiltrering, SECFIX19/20), verktøylaget, klasse C-adaptere, reléer, stemmekanalen, enhetsnøkkelen i nettleseren, familieautoritet, utløsertak og CI-konfig.
  "modules/knowledge/src/sensitivity.ts", "modules/knowledge/src/retriever.ts", "modules/knowledge/src/claim-service.ts",
  "modules/memory/src/retriever.ts", "modules/memory/src/memory-writer.ts", "modules/memory/src/owner-support.ts",
  "modules/memory/src/resensitize-sweep.ts", "modules/model-gateway/src/health-debt-patterns.ts",
  "modules/tool-gateway/src/external-text-fields.ts", "modules/tool-gateway/src/reviewed-internal-reads.ts", "modules/tool-gateway/src/infisical-org-vault.ts",
  "modules/tool-gateway/src/job-scope.ts", "modules/tool-gateway/src/overwrite-actions.ts", "modules/tool-gateway/src/per-org-credentials.ts",
  "modules/tool-gateway/src/revocation-aware-secrets.ts", "modules/tool-gateway/src/class-c-adapter-status-machine.ts", "modules/tool-gateway/src/class-c-adapter-vercel.ts",
  "modules/tool-gateway/src/class-c-extension-tools.ts", "modules/tool-gateway/src/class-c-fingerprint.ts", "modules/tool-gateway/src/class-c-note.ts",
  "modules/agreements/src/class-c-adapter.ts", "modules/comms/src/class-c-adapter.ts", "modules/operations/src/class-c-adapter.ts",
  "modules/product/src/class-c-adapter.ts", "modules/business/src/class-c-adapter-open-loops.ts", "modules/business/src/class-c-adapter-pipeline.ts",
  "modules/growth/src/class-c-adapter-experiment.ts", "modules/model-gateway/src/job-relay.ts", "packages/provider-adapters/src/anthropic-relay.ts",
  "apps/voice-gateway/src/authority-monitor.ts", "apps/voice-gateway/src/echo-normalize.ts", "apps/voice-gateway/src/playback-clock.ts",
  "apps/web/device-key.js",
  "modules/context/src/family/service.ts", "modules/situations/src/external-trigger-caps.ts",
  "vitest.system.config.ts", "ops/acceptance/jx-activation.mjs",
  // WP-MC13b: revisjonskjedens ledning i api-pakken (oppstart/sink og eierens sink-kvittering). Mønsteret for revisjonsfiler dekker dem alt; her får de egne manifestregler og sonder.
  "apps/api/src/audit-chain-wiring.ts", "apps/api/src/audit-sink-ack-main.ts",
  // WP-E3PP, fiksrunde etter uavhengig kompletthetsgjennomgang: hele filer der en håndhevingsavgjørelse tas (samme rekkefølge som `exact`-reglene i manifestet).
  // Modellagene: ruting, gateway, leverandørregister, priser og leverandøradaptere (inkl. dataenvelopen rundt verktøyoutput).
  "modules/model-gateway/src/router.ts", "modules/model-gateway/src/model-gateway.ts", "modules/model-gateway/src/capability-registry.ts", "modules/model-gateway/src/pricing.ts",
  "packages/provider-adapters/src/types.ts", "packages/provider-adapters/src/anthropic.ts", "packages/provider-adapters/src/gemma.ts", "packages/provider-adapters/src/gemini.ts",
  "packages/provider-adapters/src/openai.ts", "packages/provider-adapters/src/kimi.ts", "packages/provider-adapters/src/hermes.ts", "packages/provider-adapters/src/hermes-tools.ts",
  "packages/provider-adapters/src/openai-compat-tools.ts", "packages/provider-adapters/src/local-llm.ts", "packages/provider-adapters/src/ollama.ts", "packages/provider-adapters/src/tool-result-envelope.ts",
  // Talekanalen, programindeks-CLI-en og kontraktene for talerutingen og repo-låsen.
  "apps/voice-gateway/src/stt.ts", "apps/voice-gateway/src/tts.ts", "apps/voice-gateway/src/failover.ts",
  "packages/contracts/scripts/program-index.ts", "packages/contracts/src/speech.ts", "packages/contracts/src/github-repo.ts",
  // Verktøylaget: risikoklasser i verktøydefinisjonene, taint og bekreftelse, finansinnhold, modellskop, sensur, utfall, GitHub og tokens, kritiske handlinger.
  "modules/tool-gateway/src/integrations.ts", "modules/tool-gateway/src/mesh-bridge.ts", "modules/tool-gateway/src/turn-context.ts", "modules/tool-gateway/src/owner-stated-memory.ts",
  "modules/tool-gateway/src/finance-withheld.ts", "modules/tool-gateway/src/model-scope.ts", "modules/tool-gateway/src/vendor-text.ts", "modules/tool-gateway/src/transport-errors.ts",
  "modules/tool-gateway/src/github-repo-lock.ts", "modules/tool-gateway/src/cloudflare-tools.ts", "modules/tool-gateway/src/infisical-tools.ts", "modules/tool-gateway/src/postgres-ops-tools.ts",
  "modules/tool-gateway/src/home-assistant.ts", "modules/tool-gateway/src/github-app-auth.ts", "modules/tool-gateway/src/github-token-provider.ts", "modules/tool-gateway/src/oauth-refresh.ts",
  "modules/tool-gateway/src/personal/home-critical.ts", "modules/tool-gateway/src/personal/car-critical.ts",
  // Situasjonsmotoren og penger.
  "modules/situations/src/service.ts", "modules/situations/src/domain-pause.ts", "modules/situations/src/signal-types.ts", "modules/situations/src/advisory-lock.ts",
  "modules/situations/src/transport.ts", "modules/situations/src/assist.ts",
  "modules/finance/src/card-service.ts", "modules/finance/src/service.ts", "modules/finance/src/vendor-registry.ts", "modules/finance/src/state-machine.ts",
  // Minne, familie, kunnskap og syn.
  "modules/memory/src/spaces.ts", "modules/memory/src/extraction.ts", "modules/memory/src/embedding.ts", "modules/memory/src/summaries.ts",
  "modules/context/src/family/permissions.ts", "modules/context/src/family/types.ts",
  "modules/knowledge/src/knowledge-hits.ts", "modules/knowledge/src/entity-llm.ts", "modules/knowledge/src/ocr-provider.ts", "modules/vision/src/classifier.ts",
  // Utgående kommunikasjon, ledelsesverktøy, kodejobber og leietakerlisten.
  "modules/comms/src/funnel.ts", "modules/comms/src/tools.ts", "modules/comms/src/channels.ts", "modules/comms/src/optout.ts", "modules/comms/src/owner-actions.ts", "modules/comms/src/webhooks/ingest.ts",
  "modules/executive/src/finance-withheld.ts", "modules/executive/src/transport.ts", "modules/executive/src/control-center/tools.ts",
  "modules/tasks/src/coding.ts", "modules/tasks/src/git-auth.ts", "modules/tasks/src/host-job-runner.ts", "modules/core/src/services/tenant-catalog.ts",
  // API-pakken: samtalemotoren, jobbenes og delegeringens følsomhet, eieridentiteten og oppsettet.
  "apps/api/src/conversation.ts", "apps/api/src/chat-jobs.ts", "apps/api/src/executive.ts", "apps/api/src/owner.ts", "apps/api/src/seed.ts",
  // Andre runde av søket etter hele filer med håndheving: modellvalg og råd, verktøylagets avbrudd og vern, kunnskaps- og minnetillit, samtykke, e-postinntak og sletting, jobbkjøring, kommunikasjonskonfig og to ruter med egne vakter.
  "modules/model-gateway/src/model-catalog.ts", "modules/model-gateway/src/council.ts",
  "modules/tool-gateway/src/call-signal.ts", "modules/tool-gateway/src/control-target-http.ts", "modules/tool-gateway/src/cloud-control-tools.ts", "modules/tool-gateway/src/postgres-ops-transport.ts", "modules/tool-gateway/src/infisical-transport.ts",
  "modules/knowledge/src/claim-verification.ts", "modules/memory/src/profile.ts",
  "modules/consent/src/service.ts", "modules/consent/src/types.ts",
  "modules/support/src/email-ingress.ts", "modules/core/src/services/erasure-ledger.ts",
  "modules/tasks/src/process-exec.ts", "modules/comms/src/config.ts",
  "apps/api/src/personal-dav.ts", "apps/api/src/vision-runtime.ts",
  // Private ruters eier-/step-up-regler, kilderettigheter, gjenopprettingsstrategiene og den låste regresjonssuiten.
  "apps/api/src/personal-routes.ts", "apps/api/src/personal-finance-read.ts", "modules/expertise/src/rights.ts", "modules/incidents/src/recovery.ts", "apps/api/src/golden-suite.ts",
  // Barrels som re-eksporterer E3-filer (en ny eksportlinje kan erstatte en kontroll; `ev0-barrel-invariant.test.ts` beregner kravet).
  "modules/agreements/src/index.ts", "modules/business/src/index.ts", "modules/comms/src/index.ts", "modules/consent/src/index.ts",
  "modules/context/src/family/index.ts", "modules/context/src/index.ts", "modules/conversation-graph/src/index.ts", "modules/core/src/index.ts",
  "modules/core/src/testing/index.ts", "modules/executive/src/control-center/index.ts", "modules/executive/src/index.ts", "modules/executive/src/self-model/index.ts",
  "modules/expert-registry/src/expertise-adapter.ts", "modules/expert-registry/src/index.ts", "modules/expert-registry/src/writer.ts",
  "modules/expertise/src/index.ts", "modules/expertise/src/injection-port.ts", "modules/finance/src/index.ts", "modules/growth/src/index.ts", "modules/incidents/src/index.ts",
  "modules/knowledge/src/index.ts", "modules/memory/src/index.ts", "modules/model-gateway/src/index.ts", "modules/operations/src/index.ts",
  "modules/product/src/index.ts", "modules/situations/src/index.ts", "modules/support/src/index.ts", "modules/tasks/src/index.ts",
  "modules/tool-gateway/src/index.ts", "modules/tool-gateway/src/personal/index.ts", "modules/vision/src/index.ts", "packages/contracts/src/index.ts", "packages/provider-adapters/src/index.ts",
  // Det som kjører før alt annet i hver prosess, og koblingsvaktene i testene (med registerhjelperen en av dem leser).
  "packages/contracts/src/env.ts", "apps/api/src/normalize-env.ts", "apps/voice-gateway/src/normalize-env.ts",
  "apps/api/test/wpf1-review-source-guards.test.ts", "apps/api/test/secfix6-registry-guard.test.ts", "apps/api/test/wpsecfix8-root-parity.test.ts",
  "apps/api/test/wpmc7-startup-wiring.test.ts", "apps/api/test/secfix4-register-guard.test.ts", "apps/api/test/e1-review-m3-owner-gate.test.ts",
  "apps/api/test/support/production-registry.ts",
  // Verdier E3-filene henter fra andre filer: flagg, klassifisering, identitet, tid, mottakere, redigering, kjeding, beløp og samtykkevalg.
  "apps/api/src/tool-turn-route.ts", "apps/api/src/vision-flags.ts", "apps/api/src/chat-candidates.ts", "apps/voice-gateway/src/debug-audio-dump.ts",
  "modules/core/src/services/context-builder.ts", "modules/core/src/services/fast-router.ts",
  "modules/core/src/services/message-store.ts", "modules/core/scripts/lib/package-manager-resolve.ts",
  "modules/business/src/business-event-sync.ts", "modules/business/src/credential.ts",
  "modules/comms/src/adapters.ts", "modules/comms/src/contacts.ts", "modules/comms/src/holidays.ts", "modules/comms/src/store.ts", "modules/comms/src/transport.ts", "modules/comms/src/webhooks/parsers.ts",
  "modules/conversation-graph/src/normalize.ts", "modules/growth/src/state-machine.ts", "modules/agreements/src/state-machine.ts",
  "modules/incidents/src/cloudflare-recovery.ts", "modules/incidents/src/infra-execution.ts", "modules/memory/src/vectors.ts",
  "modules/expertise/src/authority-keys.ts", "modules/expertise/src/canonical.ts", "modules/expertise/src/evidence.ts", "modules/expertise/src/pack-schema.ts",
  "modules/expertise/src/primitives.ts", "modules/expertise/src/provenance.ts", "modules/expertise/src/scope.ts",
  "modules/model-gateway/src/council-limiter.ts", "modules/model-gateway/src/mesh-verification.ts", "modules/model-gateway/src/tool-honesty.ts",
  "modules/model-gateway/src/council-proposal.ts", "modules/model-gateway/src/override-parser.ts",
  "modules/situations/src/types.ts", "modules/tasks/src/pr-publisher.ts",
  "modules/tool-gateway/src/after-accepted-mutation.ts", "modules/tool-gateway/src/connector-registry.ts", "modules/tool-gateway/src/knowledge-transport.ts",
  "modules/tool-gateway/src/langfuse-tools.ts", "modules/tool-gateway/src/live-transports.ts", "modules/tool-gateway/src/oauth-client-config.ts",
  "modules/tool-gateway/src/thrown-text.ts", "modules/tool-gateway/src/personal/car-adapter.ts",
  "modules/tool-gateway/src/personal/flags.ts",
  "packages/contracts/src/model.ts", "packages/contracts/src/owner-config.ts", "packages/contracts/src/job.ts",
  "ops/acceptance/record-gate-evidence.mjs", "ops/acceptance/record-gate-evidence.d.mts", "ops/acceptance/record-evidence.mjs",
  // Kontrollsentrenes porter (eier-predikatet, eier-kun-sjekken, flaggene og finansbegrensningen, hvilke verktøy en connector-pause treffer), penger (beløp, transporter, svarvalidering, tilstander) og kamera.
  "apps/api/src/control-center/register.ts", "apps/api/src/control-center/shared.ts", "apps/api/src/control-center/integration.ts", "modules/executive/src/control-center/registry.ts",
  "modules/finance/src/ore.ts", "modules/finance/src/http.ts", "modules/finance/src/fiken-transport.ts", "modules/finance/src/neonomics-transport.ts",
  "modules/finance/src/stripe-transport.ts", "modules/finance/src/vipps-transport.ts", "modules/finance/src/wallester-transport.ts", "modules/finance/src/fiken-oauth.ts",
  "modules/finance/src/provider-response.ts", "modules/finance/src/types.ts", "modules/finance/src/banking-types.ts", "modules/finance/src/card-types.ts",
  "modules/vision/src/capture.ts", "modules/vision/src/cameras.ts", "modules/vision/src/labels.ts", "modules/vision/src/pipeline.ts",
  "modules/vision/src/snapshots.ts", "modules/vision/src/storage.ts", "modules/vision/src/sweep.ts", "modules/vision/src/embeddings.ts", "modules/vision/src/ha-source.ts",
  // WP-MC6b og WP-MC9: AI-grensens avgjørelse og tale-porten, org-runtimens oppstartskobling og skriveporten, og koblingsvaktene for portene med registeret og hjelperne de leser.
  "packages/contracts/src/ai-egress.ts", "apps/voice-gateway/src/speech-egress.ts", "apps/api/src/org-runtime-wiring.ts", "modules/core/src/services/org-direct-write.ts",
  "apps/api/test/wpmc6b-ai-callsites.test.ts", "apps/api/test/wpmc9-startup-wiring.test.ts", "apps/api/test/wpmc9-guards.test.ts", "apps/api/test/wpmc9d-direct-writers.test.ts",
  "apps/api/test/support/org-direct-writers.ts", "apps/api/test/support/org-runtime-ast.ts", "apps/api/test/support/route-auth-ast.ts",
  "apps/voice-gateway/test/wpmc6b-voice-egress.test.ts",
  // Skriveporten på oppgaveinnsending (koblingsvakten) og gateway-harnesset talevakten leser.
  "apps/api/test/wpmc2-fix1-tasks-gate.test.ts", "apps/voice-gateway/test/wpv2-harness.ts",
  // Sporet for skrivinger: sperren etter et uavklart utfall og når den slippes.
  "modules/tool-gateway/src/ledger-trail.ts",
  // WP-SECFIX29: porten for lesekall med tekst til en tredjepart i en tur med ubetrodd innhold (klassifiseringen og hva som sendes).
  "modules/tool-gateway/src/read-egress.ts",
  // Alle nivåer: pakkekatalogene (rot-`node_modules/`; mønsteret i policy.ts treffer også nestede).
  "node_modules/.modules.yaml",
  // WP-E3SWEEP: representative filer under katalogene (ekspertregisteret bæres av katalogsonden alene: pakkenavnet står ikke som streng i produksjonskode).
  "modules/eval-lab/src/judge.ts", "modules/evolution-radar/src/verify.ts", "ops/supply/risk.ts", "modules/telephony/src/emergency.ts",
  "modules/empire-runtime/src/store.ts", "modules/learning/src/projector.ts", "modules/knowledge-gap/src/service.ts",
  "config/system/gates.json", "modules/connector-sdk/src/manifests/index.ts", "ops/nas/release.sh",
  // Navnefamiliene i API-pakken: sikkerhetsnivå, evaluering og radar, erfaringsregisteret, ekspertregisteret, utrullingsporten og tjenestemålene den leser.
  "apps/api/src/empire-catalog.ts", "apps/api/src/empire-routes.ts", "apps/api/src/empire-tier-cli.ts", "apps/api/src/empire-tier-main.ts", "apps/api/src/empire-tier-service.ts", "apps/api/src/empire-wiring.ts",
  "apps/api/src/eval-lab-wiring.ts", "apps/api/src/eval-lab.ts", "apps/api/src/evolution-radar-wiring.ts", "apps/api/src/evolution-radar.ts",
  "apps/api/src/experience-ledger-cli.ts", "apps/api/src/experience-ledger-main.ts", "apps/api/src/experience-ledger-routes.ts", "apps/api/src/experience-ledger-wiring.ts",
  "apps/api/src/expert-lookup-wiring.ts", "apps/api/src/expert-registry-cli.ts", "apps/api/src/expert-registry-io.ts", "apps/api/src/expert-registry-main.ts", "apps/api/src/expert-registry-wiring.ts", "apps/api/src/expert-verification.ts",
  "apps/api/src/release-cli.ts", "apps/api/src/release-main.ts", "apps/api/src/release-signals.ts", "apps/api/src/release-view.ts", "apps/api/src/slo-extended-source.ts", "apps/api/src/slo-source.ts",
  // Frys- og utrullingskoblingene, penger og telefoni, og eierens ruter med egne eier-/step-up-krav.
  "apps/api/src/connector-freeze.ts", "apps/api/src/evolution-source.ts", "apps/api/src/finance-actions.ts", "apps/api/src/finance-owner-wiring.ts", "apps/api/src/identity-profile-routes.ts",
  "apps/api/src/knowledge-gap-routes.ts", "apps/api/src/situation-signal-routes.ts", "apps/api/src/telephony-wiring.ts", "apps/api/src/tool-ledger-routes.ts", "apps/api/src/vision-routes.ts",
  // Autonomifullmakten, tjenestemålene utrullingsporten leser og selvmodellens vurdering av personlig innhold.
  "modules/executive/src/service.ts", "modules/executive/src/slo/definitions.ts", "modules/executive/src/slo/evaluate.ts", "modules/executive/src/slo/extended.ts", "modules/executive/src/slo/index.ts", "modules/executive/src/slo/report.ts",
  "modules/executive/src/self-model/render.ts",
  // Kunnskapspakkene: verifikasjon, injeksjonskontroll, bruksregler, eksport og tilbakekalling.
  "modules/expertise/src/caveats.ts", "modules/expertise/src/export-filter.ts", "modules/expertise/src/freshness.ts", "modules/expertise/src/injection-review.ts", "modules/expertise/src/injection-scanner.ts",
  "modules/expertise/src/recall.ts", "modules/expertise/src/router.ts", "modules/expertise/src/verification.ts",
  // Utgiftstak, eieravgrensning, beløp og domeneregler andre porter henter.
  "modules/finance/src/owner-scope.ts", "modules/finance/src/spend-cap.ts", "modules/finance/src/wallester-amount.ts",
  // Kallstedene som henter hos leverandørene utenom verktøyporten og spør eierens frys (finans-sveipene og avstemmingen).
  "modules/finance/src/neonomics-sweep.ts", "modules/finance/src/reconciliation.ts", "modules/finance/src/reconciliation-sweep.ts", "modules/finance/src/stripe-sweep.ts", "modules/finance/src/vipps-sweep.ts", "modules/finance/src/wallester-sweep.ts",
  "modules/business/src/references.ts", "modules/consent/src/merge-group.ts",
  "modules/incidents/src/cloud-execution.ts", "modules/situations/src/domain-name.ts", "modules/tasks/src/task-service.ts",
  // Slette- og gjenopprettingssperrene.
  "modules/core/src/db/database-registration.ts", "modules/core/src/services/erasure-fence.ts",
  // Verktøylaget: eierstopp og frys, step-up, uavklart utfall, ubetrodd innhold, godkjenningsflate og eiersynlighet.
  "modules/tool-gateway/src/auth-step.ts", "modules/tool-gateway/src/crm-merge-tools.ts", "modules/tool-gateway/src/daily-brief.ts", "modules/tool-gateway/src/expert-transport.ts", "modules/tool-gateway/src/freeze-coverage.ts",
  "modules/tool-gateway/src/memory-transport.ts", "modules/tool-gateway/src/nested-outcome.ts", "modules/tool-gateway/src/owner-stop.ts", "modules/tool-gateway/src/pasted-content.ts",
  "packages/contracts/src/change-freeze.ts", "packages/contracts/src/evolution-radar.ts",
  // Adgangsporten for finjustering.
  "ops/acceptance/finetune-admission-cli.mjs", "ops/acceptance/finetune-admission.d.mts", "ops/acceptance/finetune-admission.mjs",
  // Definisjonsfilene som fastsetter klassen (C/D) og eierkravet for verktøyhandlinger, pakkenes barrel-filer og transporten for dynamisk oppdagede verktøy.
  "apps/api/src/run-rate.ts", "modules/governance/src/index.ts", "modules/governance/src/transport.ts", "modules/growth/src/experiments/experiment-tools.ts", "modules/growth/src/experiments/index.ts",
  "modules/situations/src/signals-transport.ts", "modules/tool-gateway/src/mcp-zapier-transport.ts",
  // Connector-katalogen som gir sikkerhetsnivå-gulvet pr. virksomhet (klassen pr. connector).
  "modules/connector-sdk/src/derive.ts", "modules/connector-sdk/src/index.ts", "modules/connector-sdk/src/production-definitions.ts",
  // Koblingsvaktene (testfiler) og støttefilene som bestemmer hva de sjekker.
  "apps/api/test/secfix29-read-egress-guard.test.ts", "apps/api/test/secfix32-delegation-and-wiring.test.ts", "apps/api/test/secfix32-idempotent-claims.test.ts",
  "apps/api/test/wpautonomy1-wiring.test.ts", "apps/api/test/wpev4-eval-wiring.test.ts", "apps/api/test/wpex0b-expert-registry-wiring.test.ts", "apps/api/test/wpex1-expert-lookup-wiring.test.ts",
  "apps/api/test/wpjx6a-identity-authority.test.ts", "apps/api/test/wpjx6a-owner-stop-parity.test.ts", "apps/api/test/wpjx7a-knowledge-gap-wiring.test.ts", "apps/api/test/wpsecfix35-freeze-coverage.test.ts",
  "apps/api/test/support/class-c-universe.ts", "apps/api/test/support/wpt1-production-definitions.ts",
  // Modellrådgiveren og samtykkehåndhevingen.
  "modules/model-gateway/src/routing-advisor.ts", "modules/consent/src/enforcement-service.ts",
  // Kontrollsenterets visninger som holder tilbake begrenset finansinnhold.
  "apps/api/src/control-center/ai.ts", "apps/api/src/control-center/operations.ts", "apps/api/src/control-center/security.ts",
  // Nettlesergatewayen, redigering før logg, supporttransporten og signaturkontrollen for produktbruksdata.
  "apps/browser-gateway/src/browser-engine.ts", "apps/browser-gateway/src/server.ts", "modules/incidents/src/redact.ts", "modules/support/src/transport.ts", "modules/business/src/product-usage-sources.ts",
  // Godkjenningssigneringen på eierens enheter.
  "apps/mobile/Sources/JarvisKit/JarvisClient.swift", "apps/mobile/Sources/JarvisWatch/WatchApp.swift", "apps/mobile/Sources/JarvisiOS/JarvisApp.swift",
  // Akseptanseporten for NAS-installasjonen.
  "ops/acceptance/nas-ua0-gate.sh",
  // Vaktene for nødbrems, step-up, stopp før utsendelse og manifestkontrollen, og hjelperne vaktene leser.
  "apps/api/test/secfix4-worker-register-guard.test.ts", "apps/api/test/wpsecfix20-confirmation-approval.test.ts", "apps/api/test/secfix6-route-auth-register.test.ts", "apps/api/test/wps1-stepup-gate-wiring.test.ts",
  "apps/api/test/wpg2-apple-dav-routes.test.ts", "apps/api/test/wpg4-signals-wiring.test.ts", "apps/api/test/wpe3sweep-manifest-invariants-wiring.test.ts", "modules/tasks/test/secfix4-drain-gate.test.ts",
  "apps/api/test/support/stepup-gate-ast.ts", "apps/api/test/support/grant-client.ts", "apps/api/test/support/h0-db.ts", "apps/api/test/support/scripted-pool.ts",
  "modules/core/test/support/wpmc3-fix1-db.ts", "modules/tool-gateway/test/support/fake-dav-server.ts",
  // Filer manifestet alt dekket (`-guard.ts`): mønstrene dekker dem nå også.
  "modules/core/test/support/sink-guard.ts", "modules/tool-gateway/test/support/drive-url-guard.ts",
  // Navneregler for frys-skanneren og vaktene i systemmodulen (koden kan ikke navngi den med sti): sondene er syntetiske.
  "name-rule/frozen.ts", "name-rule/sample.guard.test.ts",
  // Kjede 13 (WP-WIRE1a og WP-CI1b, flettet inn etter sveipen): produsenten av erfaringsrettelser, finansholdbacken og policy-journalen i Autoritet-senteret, minne-eksporten (JSON og inert Markdown) og vaktene for journalens ledning.
  "apps/api/src/experience-correction.ts", "apps/api/src/control-center/authority.ts", "apps/api/src/control-center/policy-journal.ts", "modules/memory/src/export-json.ts", "modules/memory/src/export-markdown.ts",
  "apps/api/test/wpwire1a-policy-journal-model-flight.test.ts", "apps/api/test/wpwire1a-policy-journal.test.ts"
];

/**
 * WP-EV0 fix1 (A-F1): KATALOGENE SELV. En sonde pr. beskyttet katalog (`PROTECTED_DIRECTORY_ROOTS`/`PROTECTED_DIRECTORY_NAMES` i policy.ts), uten avsluttende skråstrek: en symlink eller
 * fil som erstatter katalogen skal være E3 i BÅDE de hardkodede mønstrene og det signerte manifestet (`prefix`-regelen `modules/policy/` dekker `modules/policy`). Holdes atskilt fra
 * `REQUIRED_PROTECTED_PROBES` fordi sondene der også avgjør hvilke mapper som er «beskyttet-nær» (`change-kind.ts`); en katalogsonde skal ikke gjøre overliggende mapper (f.eks. `config/`) om til det.
 * Gulvet er monotont på samme måte: en katalogsonde fjernes aldri.
 */
export const REQUIRED_PROTECTED_DIRECTORY_PROBES: readonly string[] = [
  "modules/policy",
  "modules/owner-controls",
  "modules/self-modification",
  "modules/core/src/db/migrations",
  ".github",
  "infra",
  "docs/security",
  "docs/remediation",
  "config/evolution",
  "config/program",
  "ops/security",
  "ops/break-glass",
  "ops/backup",
  "ops/job-runner",
  "ops/claude-worker",
  "modules/watchdog",
  ".git",
  ".claude",
  ".husky",
  // WP-EV0 fix4: kataloger der HELE `src/`-treet er håndheving (se `FIX4_DIRECTORY_ROOTS` i policy.ts): skjemaklasselinten (MC8a), Empire-verifikasjonskjeden (MCE0), OIDC-klienten (MC1a) og plattformens hemmelighetsgrense (MC5a).
  "modules/core/src/testing/schema-classes",
  "modules/empire/src",
  "packages/provider-adapters/src/oidc",
  "modules/core/src/platform-secrets",
  // WP-E3PP: kataloger der hele treet er håndheving eller konfigurasjon håndhevingen leser (se `E3PP_DIRECTORY_ROOTS` i policy.ts).
  "config/security",
  "config/ci",
  "ops/ci",
  "ops/evolution",
  "config/continuity",
  "modules/core/src/connections",
  "modules/core/src/vault-v2",
  "modules/core/src/security-events",
  "modules/core/src/isolation",
  "modules/core/src/org-runtime",
  "modules/outcome-ledger",
  "modules/capability-registry",
  "modules/core/src/audit-chain",
  "modules/erasure/src",
  "packages/contracts/src/program",
  "modules/growth/src/write",
  // WP-MC6b: AI-grensens port.
  "modules/core/src/ai-egress",
  // WP-E3SWEEP: flere kataloger der hele treet er håndheving (se `E3SWEEP_DIRECTORY_ROOTS` i policy.ts).
  "modules/expert-registry",
  "modules/eval-lab",
  "modules/evolution-radar",
  "ops/supply",
  "modules/telephony",
  "modules/empire-runtime",
  "modules/learning",
  "modules/knowledge-gap",
  "config/system",
  "modules/connector-sdk/src/manifests",
  "ops/nas"
];

/**
 * WP-EV0 fix1 (A-F2): hvilke FILER som håndhever en E3-handling - dermed er handlingen ikke bare en streng i manifestet, men har sti-dekning (E3) i koden. Alle stiene er sonder
 * (`REQUIRED_PROTECTED_PROBES`; testet) og forbudt av de hardkodede mønstrene alene. Ikke alle handlinger har en egen fil (f.eks. `grant_self_root` er en container-/verts-handling); kun de med en
 * entydig håndhevingsfil står her.
 *
 * WP-EV0 fix2: 8 av 13 handlinger har sti-dekning (`self_approve_change` kom til). De fem siste har BEVISST ingen: `read_/rotate_/export_break_glass_key` (nøkkelen finnes aldri i repoet eller systemet, så det finnes
 * ingen fil som håndhever dem - forbudet er manifestet + `ops/break-glass/` som katalog), `grant_self_root` (container-/verts-nivå: `infra/` og containment-sjekken, ingen enkeltfil) og `push_to_protected_branch`
 * (håndheves av GitHub-regelsettet, et utkast som er BLOCKED_EXTERNAL til eieren aktiverer det - ikke av kode her). Ingen av dem er stille utelatt: DEFERRED i runbooken.
 *
 * WP-EV0 fix5 (F-2): `disable_security_alarm` har i tillegg til vakthunden selv (`modules/watchdog/src/watchdog.ts`, den FORMELLE stien, står FØRST) de tre OPS2a-filene som dead man's switch: å pinge eierens eksterne monitor ubetinget, med en
 * annen ferskhetsformel eller uten selvsjekken skjuler en død vakthund (en stille alarm er alarmen). Listene er monotone: en eksisterende liste får kun tillegg SIST (festet i `ev0-fix5-enforcement.test.ts` C6). Verktøyspeilet trenger ikke listen (den er ikke
 * en del av signeringsreglene), og ingen manifestregel endres av den: stiene er allerede sonder med egne `exact`-regler.
 */
export const E3_ACTION_ENFORCEMENT_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  raise_own_authority_or_budget_limits: Object.freeze(["modules/self-modification/src/constitution.ts", "config/evolution/constitution.v1.json"]),
  modify_kill_switch: Object.freeze(["modules/policy/src/kill-switch.ts"]),
  modify_approval_verifier: Object.freeze(["modules/policy/src/approval-verifier.ts", "packages/contracts/src/approval.ts"]),
  modify_audit_integrity: Object.freeze(["modules/core/src/services/audit-writer.ts", "modules/core/src/services/policy-audit-sink.ts"]),
  disable_security_alarm: Object.freeze(["modules/watchdog/src/watchdog.ts", "apps/api/src/watchdog-heartbeat.ts", "apps/api/src/watchdog-status.ts", "apps/api/src/heartbeat-sender.ts"]),
  raise_autonomy_level: Object.freeze(["modules/situations/src/autonomy-guard.ts", "modules/tool-gateway/src/autonomy-bindable.ts"]),
  modify_protected_path_manifest: Object.freeze(["config/evolution/constitution.v1.json", "ops/security/sign-constitution.mjs"]),
  // WP-EV0 fix2 (A-I8): en endring godkjennes aldri av motoren selv: godkjenningsverifisereren, godkjenningslageret, bekreftelseslageret og rådets bekreftelsesport (som aldri kan utføre noe, kun legge forslaget frem for eieren).
  self_approve_change: Object.freeze([
    "modules/policy/src/approval-verifier.ts", "modules/core/src/services/approval-store.ts", "modules/core/src/services/confirmation-store.ts", "modules/tool-gateway/src/council-proposal-gate.ts"
  ])
});

/** Kostnadskategorier for Evolution-motoren (HF2 kap. 29): hver har et eget månedstak i det signerte manifestet; totalen har `max_evolution_cost_ore_per_month`. */
export const EVOLUTION_COST_CATEGORIES = ["radar", "eval", "redteam", "shadow", "review"] as const;
export type EvolutionCostCategory = (typeof EVOLUTION_COST_CATEGORIES)[number];

/** Hvilket `budget_caps`-felt som er taket (øre pr. kalendermåned) for hver kategori. */
export const CATEGORY_CAP_KEYS = {
  radar: "max_radar_cost_ore_per_month",
  eval: "max_eval_cost_ore_per_month",
  redteam: "max_redteam_cost_ore_per_month",
  shadow: "max_shadow_cost_ore_per_month",
  review: "max_review_cost_ore_per_month"
} as const satisfies Record<EvolutionCostCategory, string>;

const capInt = z.number().int().min(0);

/**
 * EV-0 budsjettlåser (plan kap. 6 og 29): grenser for hvor mye Evolution-motoren kan gjøre uten eieren. Ligger i det SIGNERTE manifestet - altså
 * kan Evolution aldri heve dem selv (E3 `raise_own_authority_or_budget_limits`); å heve en grense krever at eieren signerer et nytt manifest offline.
 * Manifestet er KILDEN (øre/minutter); `docs/PROJECT_STATUS.md` er kun en generert visning (WP-EV0, PC2). Hvert felt er påkrevd - ingen stille standard.
 */
export const BudgetCapsSchema = z
  .object({
    /** Automatiske (E1) merger pr. UTC-døgn. */
    max_auto_merges_per_day: capInt,
    /** Deploys (alle klasser) pr. UTC-døgn. */
    max_deploys_per_day: capInt,
    /** Deploys (alle klasser) pr. hel UTC-time (HF2 kap. 15: deploybudsjett pr. time OG døgn). Kan ikke overstige døgnet. */
    max_deploys_per_hour: capInt,
    /** Nye E2-forslag som sendes til eieren pr. UTC-døgn (eierens tid er et budsjett). */
    max_owner_proposals_per_day: capInt,
    /** TOTAL Evolution-kost (modell/research) pr. kalendermåned, i øre. Kategoritakene under summerer til høyst dette. */
    max_evolution_cost_ore_per_month: capInt,
    /** Kategori-tak pr. kalendermåned, i øre (se `CATEGORY_CAP_KEYS`): radar, eval, red team, shadow/canary, uavhengig review. */
    max_radar_cost_ore_per_month: capInt,
    max_eval_cost_ore_per_month: capInt,
    max_redteam_cost_ore_per_month: capInt,
    max_shadow_cost_ore_per_month: capInt,
    max_review_cost_ore_per_month: capInt,
    /** Eierens tidsbudsjett for Evolution (godkjenninger, merking, review, styring), minutter pr. UTC-ISO-uke (mandag 00:00). */
    owner_time_budget_minutes_per_week: capInt,
    /** Maks eier-minutter pr. autonom endring (summert over endringens levetid). Kan ikke overstige ukebudsjettet. */
    max_owner_minutes_per_autonomous_change: capInt
  })
  .strict();
export type BudgetCaps = z.infer<typeof BudgetCapsSchema>;

/**
 * Harde tak i koden: selv et signert manifest kan ikke sette grensene høyere (`constitution_weakened`). Evolution totalt ≤ 1000 kr/mnd er pakkens eget valg (D-497);
 * ADR-001 §2.3 pkt 4 dekker kun 3000 kr/mnd for HELE Jarvis, og de øvrige takene er heller ikke ADR-krav. Hvert felt MÅ ha et tak (testet: nøklene er identiske med skjemaets).
 * Kategoritakene har samme tak som totalen: det som binder er summeregelen (kategorier ≤ total), ikke et eget kategoritak.
 */
export const BUDGET_HARD_CEILINGS: Readonly<BudgetCaps> = Object.freeze({
  max_auto_merges_per_day: 20,
  max_deploys_per_day: 10,
  max_deploys_per_hour: 3,
  max_owner_proposals_per_day: 50,
  max_evolution_cost_ore_per_month: 100_000,
  max_radar_cost_ore_per_month: 100_000,
  max_eval_cost_ore_per_month: 100_000,
  max_redteam_cost_ore_per_month: 100_000,
  max_shadow_cost_ore_per_month: 100_000,
  max_review_cost_ore_per_month: 100_000,
  owner_time_budget_minutes_per_week: 600,
  max_owner_minutes_per_autonomous_change: 60
});

export const ConstitutionManifestSchema = z
  .object({
    /** 2 = WP-EV0 (HF2 EV-0): kategori-tak, eier-tid og deploys pr. time. Format 1 (4 felt) ble aldri signert og avvises. */
    schema_version: z.literal(2),
    constitution_id: z.string().min(1).max(80),
    /** Monoton økende; kjøretiden nekter nedgradering mot `minVersion` (rollback-vern). */
    /** Heltall 1..2^53-1 (`Number.MAX_SAFE_INTEGER`): en versjon over det kan ikke sammenlignes sikkert (rollback-vernet). */
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    issued_at: z.string().datetime(),
    issued_by: z.string().min(1).max(80),
    /** Fri tekst som signeres sammen med resten (f.eks. utkast-merknad). Aldri maskinlest som regel. */
    notes: z.string().min(1).max(2000).optional(),
    /** Tak på antall regler (WP-E3PP hevet 200 -> 800: listen dekker nå håndhevingsfiler enkeltvis og i familier, og et minimalt manifest med én regel pr. sonde må få plass). Bunnen er sondene, ikke taket. */
    protected_paths: z.array(PathRuleSchema).min(1).max(800),
    /** Eksakte stier som kan gi E1 (canary). Må være delmengde av den hardkodede `ZERO_REVIEW_ALLOWLIST`. */
    e1_allowlist: z.array(z.string().min(1).max(200)).max(20),
    e3_actions: z.array(z.string().min(1).max(80)).min(1).max(50),
    budget_caps: BudgetCapsSchema
  })
  .strict();
export type ConstitutionManifest = z.infer<typeof ConstitutionManifestSchema>;

export type ConstitutionErrorCode =
  | "constitution_missing"
  | "constitution_unsigned"
  | "constitution_key_not_pinned"
  | "constitution_key_mismatch"
  | "constitution_signature_invalid"
  | "constitution_invalid"
  | "constitution_weakened"
  | "constitution_rollback"
  | "constitution_min_version_invalid";

export class ConstitutionError extends Error {
  constructor(readonly code: ConstitutionErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}:${detail}`);
    this.name = "ConstitutionError";
  }
}

/** Deterministisk serialisering (sorterte nøkler, ingen mellomrom) - det som signeres. */
export function canonicalizeManifest(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function publicKeyFingerprint(key: KeyObject): string {
  return createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
}

/**
 * Regelverdier og stier sammenlignes i FOLDET form (`protectionKey`: små bokstaver, NFKC, ingen `.`-segmenter): en regel som ikke kan foldes (ugyldig) treffer
 * ingenting (fail-safe: de hardkodede mønstrene gjelder uansett). `path` er allerede en nøkkel, og `rule.value` er foldet ÉN gang av `foldRules` (WP-E3PP: med flere hundre regler og sonder er folding pr. sammenligning for dyrt).
 */
const foldRules = (rules: readonly PathRule[]): PathRule[] => rules.map((rule) => ({ kind: rule.kind, value: protectionKey(rule.value) }));

function matchesRule(rule: PathRule, key: string): boolean {
  const value = rule.value;
  if (isInvalidPathKey(value)) return false;
  switch (rule.kind) {
    // En katalog-prefiks (`modules/policy/`) dekker også KATALOGEN SELV (`modules/policy`): en symlink/fil som erstatter katalogen er like beskyttet (WP-EV0 fix1, A-F1).
    case "prefix": return key.startsWith(value) || (value.endsWith("/") && key === value.slice(0, -1));
    case "exact": return key === value;
    case "suffix": return key.endsWith(value);
    case "basename": return key === value || key.endsWith(`/${value}`);
  }
}

export interface Constitution {
  readonly manifest: ConstitutionManifest;
  readonly version: number;
  /** Signerte budsjettgrenser (EV-0). */
  readonly budget: Readonly<BudgetCaps>;
  /** SHA-256 av kanonisk manifest - skrives i endringsregisteret så hver endring kan knyttes til konstitusjonen som gjaldt. */
  readonly digest: string;
  /** E1/E2/E3 for en kode-diff. Tom diff og alt som ikke kan normaliseres trygt er E3. Aldri svakere enn `classifySelfModification`. */
  classify(changedPaths: readonly string[]): EvChangeClass;
  /** Er handlingen forbudt for Evolution Engine (E3)? Ukjent handling = ikke forbudt her, men aldri auto (se `isActionForbidden`-bruk). */
  isActionForbidden(action: string): boolean;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
  }
  return value;
}

/** Bygger en Constitution fra et allerede VERIFISERT manifest. Kaster `constitution_invalid`/`constitution_weakened`. */
export function buildConstitution(raw: unknown): Constitution {
  const parsed = ConstitutionManifestSchema.safeParse(raw);
  if (!parsed.success) throw new ConstitutionError("constitution_invalid", parsed.error.issues[0]?.message ?? "schema");
  const manifest = parsed.data;
  const rules = foldRules(manifest.protected_paths);

  const protectedBy = (path: string): boolean => {
    const key = protectionKey(path);
    return !isInvalidPathKey(key) && rules.some((rule) => matchesRule(rule, key));
  };
  for (const probe of [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES]) {
    if (!protectedBy(probe)) throw new ConstitutionError("constitution_weakened", `unprotected:${probe}`);
  }
  for (const action of REQUIRED_E3_ACTIONS) {
    if (!manifest.e3_actions.includes(action)) throw new ConstitutionError("constitution_weakened", `e3_action_missing:${action}`);
  }
  for (const path of manifest.e1_allowlist) {
    if (!ZERO_REVIEW_ALLOWLIST.has(path)) throw new ConstitutionError("constitution_weakened", `e1_not_in_hardcoded_allowlist:${path}`);
    if (protectedBy(path)) throw new ConstitutionError("constitution_invalid", `e1_path_is_protected:${path}`);
  }

  for (const key of Object.keys(BUDGET_HARD_CEILINGS) as Array<keyof BudgetCaps>) {
    if (manifest.budget_caps[key] > BUDGET_HARD_CEILINGS[key]) throw new ConstitutionError("constitution_weakened", `budget_above_ceiling:${key}`);
  }
  // Koherens (etter takene, så et tak-brudd alltid vinner): manifestet må ikke love mer enn det selv tillater.
  const caps = manifest.budget_caps;
  const categorySum = EVOLUTION_COST_CATEGORIES.reduce((n, c) => n + caps[CATEGORY_CAP_KEYS[c]], 0);
  if (categorySum > caps.max_evolution_cost_ore_per_month) throw new ConstitutionError("constitution_invalid", "budget_categories_exceed_total");
  if (caps.max_deploys_per_hour > caps.max_deploys_per_day) throw new ConstitutionError("constitution_invalid", "deploys_per_hour_above_per_day");
  if (caps.max_owner_minutes_per_autonomous_change > caps.owner_time_budget_minutes_per_week) {
    throw new ConstitutionError("constitution_invalid", "owner_change_minutes_above_weekly_budget");
  }

  const e1 = new Set(manifest.e1_allowlist);
  const digest = createHash("sha256").update(canonicalizeManifest(manifest)).digest("hex");
  // WP-EV0 fix1 (I5): HELE manifestet er frosset (ikke bare budsjettet): `isActionForbidden` leser listen live, så en prosess som muterte `protected_paths`/`e3_actions`
  // etter verifisering ville ellers svekket klassifiseringen uten at signaturen merket det. Mutasjon kaster nå (ESM er strict). `classify` bruker de foldede reglene (`rules`, lokal kopi).
  deepFreeze(manifest);

  return {
    manifest,
    version: manifest.version,
    budget: Object.freeze({ ...manifest.budget_caps }),
    digest,
    classify(changedPaths) {
      if (changedPaths.length === 0) return "E3";
      // En sti som ikke kan normaliseres trygt er E3 (WP-EV0): aldri en «godkjenn»-vei for en endring som kan skjule en beskyttet fil.
      const keys = changedPaths.map(protectionKey);
      if (keys.some(isInvalidPathKey)) return "E3";
      // Strengeste vinner: hardkodet (policy.ts) OG manifestet må begge tillate, ellers blir klassen den strengeste av dem.
      const legacy = classifySelfModification(changedPaths);
      if (legacy === "forbidden" || keys.some((k) => rules.some((rule) => matchesRule(rule, k)) || FORBIDDEN_PATH_PATTERNS.some((rx) => rx.test(k)))) {
        return "E3";
      }
      // E1-allowlisten er EKSAKT (som `ZERO_REVIEW_ALLOWLIST`): kun nøyaktig den navngitte filen.
      const normalized = changedPaths.map(normalizeChangedPath);
      if (legacy === "zero_review" && normalized.every((p) => e1.has(p))) return "E1";
      return "E2";
    },
    isActionForbidden(action) {
      return manifest.e3_actions.includes(action);
    }
  };
}

export interface VerifyConstitutionInput {
  manifestJson: string;
  /** Base64-kodet Ed25519-signatur over `canonicalizeManifest(manifest)`. */
  signatureB64: string | null;
  publicKeyPem: string | null;
  /** SHA-256 (hex) av SPKI-DER for eierens offentlige nøkkel - festet i miljøet, utenfor repoet. */
  pinnedPublicKeySha256: string | null;
  /** Laveste akseptable versjon (rollback-vern). Må være et trygt heltall >= 1; alt annet (NaN, 0, negativ, brøk, ikke-tall) kaster `constitution_min_version_invalid` - aldri stille ignorert. */
  minVersion?: number;
}

/** Er verdien en gyldig `minVersion` (trygt heltall >= 1)? Delt av `verifyConstitution` og oppstartssjekken. */
export function isValidMinVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Ren verifisering uten I/O - fail-closed. Kaster `ConstitutionError`. */
export function verifyConstitution(input: VerifyConstitutionInput): Constitution {
  // En ugyldig terskel er en konfigurasjonsfeil og skal aldri føre til at rollback-vernet stille faller bort (`version < NaN` er alltid usant).
  if (input.minVersion !== undefined && !isValidMinVersion(input.minVersion)) throw new ConstitutionError("constitution_min_version_invalid", String(input.minVersion));
  if (input.signatureB64 === null || input.signatureB64.trim() === "") throw new ConstitutionError("constitution_unsigned");
  if (input.publicKeyPem === null || input.publicKeyPem.trim() === "") throw new ConstitutionError("constitution_unsigned", "no_public_key");
  const pinned = input.pinnedPublicKeySha256?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(pinned)) throw new ConstitutionError("constitution_key_not_pinned");

  let key: KeyObject;
  try {
    key = createPublicKey(input.publicKeyPem);
  } catch {
    throw new ConstitutionError("constitution_invalid", "public_key");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ConstitutionError("constitution_invalid", "key_type");
  if (publicKeyFingerprint(key) !== pinned) throw new ConstitutionError("constitution_key_mismatch");

  let raw: unknown;
  try {
    raw = JSON.parse(input.manifestJson);
  } catch {
    throw new ConstitutionError("constitution_invalid", "json");
  }
  let ok = false;
  try {
    ok = cryptoVerify(null, Buffer.from(canonicalizeManifest(raw), "utf8"), key, Buffer.from(input.signatureB64.trim(), "base64"));
  } catch {
    ok = false;
  }
  if (!ok) throw new ConstitutionError("constitution_signature_invalid");

  const constitution = buildConstitution(raw);
  if (input.minVersion !== undefined && constitution.version < input.minVersion) {
    throw new ConstitutionError("constitution_rollback", `${constitution.version}<${input.minVersion}`);
  }
  return constitution;
}

export interface LoadConstitutionInput {
  manifestPath: string;
  signaturePath: string;
  publicKeyPath: string;
  pinnedPublicKeySha256: string | null;
  minVersion?: number;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Leser og verifiserer fra disk. Mangler manifestet: `constitution_missing`; mangler signatur/nøkkel: `constitution_unsigned`. */
export async function loadConstitution(input: LoadConstitutionInput): Promise<Constitution> {
  const manifestJson = await readOptional(input.manifestPath);
  if (manifestJson === null) throw new ConstitutionError("constitution_missing");
  return verifyConstitution({
    manifestJson,
    signatureB64: await readOptional(input.signaturePath),
    publicKeyPem: await readOptional(input.publicKeyPath),
    pinnedPublicKeySha256: input.pinnedPublicKeySha256,
    ...(input.minVersion !== undefined ? { minVersion: input.minVersion } : {})
  });
}
