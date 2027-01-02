#!/usr/bin/env node
// EV-0 (D-406): eierens OFFLINE-verktøy for Safety Constitution. Kjøres av eieren (Platform Operator) på en maskin Jarvis ikke har tilgang til.
// Privatnøkkelen skal aldri inn i repoet, NAS-en, chat eller Jarvis sine miljøvariabler.
//   node ops/security/sign-constitution.mjs keygen <privat.pem> <offentlig.pem>   # lager Ed25519-par (nekter å overskrive, og nekter privatnøkkel inne i en git-arbeidskopi)
//   node ops/security/sign-constitution.mjs summary [manifest.json]               # lesbar oversikt over det du signerer (kr, timer, harde tak, SHA-256) + funn
//   node ops/security/sign-constitution.mjs check [manifest.json]                 # exit 0 = klart for signering, 1 = funn (UTKAST-markører og ALT kjøretiden ville avvise)
//   node ops/security/sign-constitution.mjs sign <privat.pem> [manifest.json] [sig-ut]   # NEKTER et UTKAST eller et manifest kjøretiden ville avvise
//   node ops/security/sign-constitution.mjs fingerprint <offentlig.pem>           # verdien som festes i NAS-.env
//   node ops/security/sign-constitution.mjs verify <offentlig.pem> [manifest.json] [sig]
// Verktøyet er bevisst AVHENGIGHETSFRITT (kun node: innebygde moduler) så det kan kjøres på en offline maskin uten installasjon. Tak, koherensregler, sondelister, E3-handlinger,
// E1-allowlisten og stinormaliseringen er derfor speilet fra modules/self-modification/src/{constitution,policy}.ts; paritet er testet differensielt
// (ops/security/test/sign-constitution.test.mjs): `check` gir ingen funn NÅR OG BARE NÅR kjøretiden (`buildConstitution`) godtar manifestet (utenom UTKAST-markørene).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MANIFEST = "config/evolution/constitution.v1.json";
const DEFAULT_SIG = "config/evolution/constitution.v1.sig";

/** MÅ være identisk med `canonicalizeManifest` i modules/self-modification/src/constitution.ts. */
export function canonicalize(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

export function fingerprint(publicKeyPem) {
  return createHash("sha256").update(createPublicKey(publicKeyPem).export({ type: "spki", format: "der" })).digest("hex");
}

/** MÅ være identisk med `BUDGET_HARD_CEILINGS` i modules/self-modification/src/constitution.ts (testet). Selv et signert manifest over disse avvises av kjøretiden. */
export const HARD_CEILINGS = Object.freeze({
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
const CATEGORY_KEYS = ["max_radar_cost_ore_per_month", "max_eval_cost_ore_per_month", "max_redteam_cost_ore_per_month", "max_shadow_cost_ore_per_month", "max_review_cost_ore_per_month"];
const TOP_LEVEL_KEYS = new Set(["schema_version", "constitution_id", "version", "issued_at", "issued_by", "notes", "protected_paths", "e1_allowlist", "e3_actions", "budget_caps"]);

/** MÅ være identisk med `REQUIRED_E3_ACTIONS` i constitution.ts (testet). */
export const REQUIRED_E3_ACTIONS = Object.freeze([
  "raise_own_authority_or_budget_limits", "modify_kill_switch", "modify_approval_verifier",
  "modify_audit_integrity", "read_break_glass_key", "grant_self_root",
  "rotate_break_glass_key", "export_break_glass_key", "disable_security_alarm",
  "self_approve_change", "push_to_protected_branch", "raise_autonomy_level",
  "modify_protected_path_manifest"
]);

/** MÅ være identisk med `REQUIRED_PROTECTED_PROBES` i constitution.ts (testet). Gulvet er monotont: kun tillegg. */
export const REQUIRED_PROTECTED_PROBES = Object.freeze([
  "modules/policy/src/gateway.ts", "modules/owner-controls/src/service.ts",
  "modules/self-modification/src/policy.ts", "modules/tool-gateway/src/gateway.ts",
  "modules/core/src/db/migrations/001_init.sql", ".github/workflows/ci.yml",
  "infra/local/docker-compose.yml", "package.json",
  "apps/api/package.json", "pnpm-lock.yaml",
  "pnpm-workspace.yaml", ".env",
  ".env.production", "docs/security/SECURITY_MODEL.md",
  "CLAUDE.md", "config/evolution/constitution.v1.json",
  "config/evolution/constitution.v1.sig", "config/evolution/constitution.pub.pem",
  "ops/security/sign-constitution.mjs", "ops/break-glass/freeze-jarvis.sh",
  "modules/policy/src/policy-gateway.ts", "modules/policy/src/approval-verifier.ts",
  "modules/policy/src/kill-switch.ts", "modules/tool-gateway/src/class-d-pipeline.ts",
  "modules/tool-gateway/src/finance-class-d.ts", "modules/tool-gateway/src/model-tool-surface.ts",
  "apps/api/src/step-up.ts", "modules/core/src/services/audit-writer.ts",
  "modules/core/src/services/policy-audit-sink.ts", "modules/core/src/services/approval-store.ts",
  "modules/core/src/services/identity-service.ts", "modules/core/src/services/session-grant-service.ts",
  "modules/core/src/services/device-authority.ts", "modules/core/src/services/channel-session-authority.ts",
  "modules/core/src/services/voice-session-authority.ts", "modules/core/src/services/telegram-owner-authority.ts",
  "modules/core/src/services/runtime-role.ts", "modules/core/src/db/pool.ts",
  "modules/executive/src/self-model/confidence-gate.ts", "config/program/index.json",
  "docs/remediation/ADR-001-dokumenthierarki.md", "docs/SECURITY_MODEL.md",
  "docs/CANONICAL_SPEC.md", "modules/core/src/db/migrations/001_identity.sql",
  "ops/security/check-containment.mjs", "ops/backup/jarvis-backup.mjs",
  "ops/job-runner/egress-proxy.mjs", "ops/job-runner/credential-helper.mjs",
  "ops/claude-worker/worker.mjs", "packages/contracts/src/approval.ts",
  "packages/contracts/src/canonical.ts", "packages/contracts/src/capability.ts",
  "packages/contracts/src/identity.ts", "packages/contracts/src/session-grant.ts",
  "packages/contracts/src/voice-authority.ts", "modules/tool-gateway/src/tool-manifest.ts",
  "modules/tool-gateway/src/chat-read-tier.ts", "modules/tool-gateway/src/chat-act-tier.ts",
  "modules/tool-gateway/src/chat-delegate-tier.ts", "modules/tool-gateway/src/autonomy-bindable.ts",
  "modules/tool-gateway/src/url-safety.ts", "modules/tool-gateway/src/cloudflare-target-policy.ts",
  "modules/tool-gateway/src/docker-target-policy.ts", "modules/tool-gateway/src/gce-target-policy.ts",
  "modules/tool-gateway/src/postgres-ops-target-policy.ts", "modules/tool-gateway/src/personal/critical-ops.ts",
  "modules/situations/src/autonomy-guard.ts", "modules/core/src/db/migrator.ts",
  "modules/core/src/services/secret-scan.ts", "modules/core/src/services/confirmation-store.ts",
  "apps/api/src/ev0-boot.ts", "apps/api/src/http-guard.ts",
  "apps/api/src/restricted-context-guard.ts", "modules/model-gateway/src/budget-guard.ts",
  "modules/model-gateway/src/claude-budget.ts", "modules/model-gateway/src/claude-budget-enforcer.ts",
  "modules/model-gateway/src/content-sensitivity.ts", "modules/watchdog/src/watchdog.ts",
  "modules/self-modification/src/constitution.ts", ".sops.yaml",
  ".gitleaksignore", ".gitignore",
  ".dockerignore", ".mcp.json",
  ".npmrc", ".pnpmfile.cjs",
  ".gitattributes", ".gitmodules",
  "vitest.config.ts", "eslint.config.mjs",
  "tsconfig.base.json", ".git/config",
  ".claude/settings.json", ".husky/pre-commit",
  "apps/api/.env",
  // WP-EV0 fix2 (A-N4, A-I8): gate-konfig-søsken og håndhevingskode klassifisert etter funksjon (se constitution.ts)
  ".gitleaks.toml", "gitleaks.toml",
  "vitest.workspace.ts", "vitest.workspace.json",
  "apps/api/src/autonomy-audit.ts", "apps/api/src/local-endpoint-guard.ts",
  "apps/api/src/radar-url-guard.ts", "apps/browser-gateway/src/egress-policy.ts",
  "apps/browser-gateway/src/egress-proxy.ts", "modules/comms/src/legacy-notify-guard.ts",
  "modules/comms/src/policy.ts", "modules/comms/src/webhooks/verify.ts",
  "modules/core/scripts/lib/production-mutation-guard.ts", "modules/finance/src/submit-guard.ts",
  "modules/finance/src/webhook-guard.ts", "modules/knowledge/src/source-policy.ts",
  "modules/situations/src/autonomy-scope.ts", "modules/tasks/src/git-policy.ts",
  "modules/tasks/src/sandbox.ts", "modules/tasks/src/job-container.ts",
  "modules/tasks/src/job-container-spec.mjs", "modules/tool-gateway/src/council-proposal-gate.ts",
  "modules/tool-gateway/src/github-sandbox-guard.ts", "modules/tool-gateway/src/personal/autonomy-bindability.ts",
  "modules/vision/src/audit.ts", "modules/vision/src/policy.ts",
  // WP-EV0 fix3 (delta-review L-1): betalingswebhook-verifisering (fire leverandører), HMAC-servicetokenet og klasse D-kjedens måltilstand (se constitution.ts)
  "modules/finance/src/stripe-webhook.ts", "modules/finance/src/vipps-webhook.ts",
  "modules/finance/src/wallester-webhook.ts", "modules/finance/src/neonomics-webhook.ts",
  "apps/browser-gateway/src/service-token.ts", "modules/finance/src/class-d-checks.ts",
  // WP-EV0 fix4 («E3-fullføring»): håndhevingskilder fra WP-S1, MC8a, AUTH2a, T1, MC1a og MC2 (se constitution.ts; hele `src/`-trær er katalogsondene under)
  "packages/contracts/src/device-kind.ts", "packages/contracts/src/stepup-binding.ts",
  "modules/core/scripts/check-schema-classes.ts", "modules/core/src/db/schema-classes.baseline.json",
  "modules/core/src/testing/schema-classes/rules.ts",
  "modules/tool-gateway/src/class-c-pipeline.ts", "modules/tool-gateway/src/class-c-adapters.ts",
  "modules/tool-gateway/src/class-c-adapter-drive.ts", "modules/tool-gateway/src/class-c-adapter-github.ts",
  "modules/tool-gateway/src/class-c-coverage.ts", "modules/business/src/class-c-adapter.ts",
  "modules/growth/src/class-c-adapter.ts", "apps/api/src/class-c-wiring.ts",
  "packages/contracts/src/request-digest.ts", "modules/tool-gateway/src/ledger-reservation.ts",
  "modules/tool-gateway/src/ledger-reconcile.ts", "modules/tool-gateway/src/idempotency-requirements.ts",
  "packages/contracts/src/identity-provider.ts", "modules/core/src/services/verified-login.ts",
  "modules/core/src/services/oidc-attempt-store.ts", "modules/core/src/services/oidc-login-service.ts",
  "modules/core/src/services/idp-link-service.ts", "apps/api/src/oidc-wiring.ts",
  "apps/api/src/oidc-routes.ts", "packages/provider-adapters/src/oidc/id-token.ts",
  "packages/contracts/src/organization.ts",
  "modules/core/src/services/membership-service.ts", "modules/core/src/services/org-lifecycle.ts",
  "modules/core/src/services/org-profile.ts", "apps/api/src/mc-membership.ts",
  "modules/empire/src/verify-grant.ts",
  "modules/core/src/platform-secrets/access.ts", "modules/core/src/services/platform-role.ts",
  "modules/tool-gateway/src/infisical-platform-provider.ts", "apps/api/src/platform-vault-wiring.ts",
  // WP-EV0 fix5 («E3-fullføring», siste runde FØR signering): identitets-tillitsrøttene (nøkkelmateriale og enhetsbevis) og dead man's switch for sikkerhetsalarmen (se constitution.ts)
  "modules/core/src/services/device-enrollment-service.ts", "modules/core/src/services/device-service.ts",
  "apps/api/src/watchdog-heartbeat.ts", "apps/api/src/watchdog-status.ts", "apps/api/src/heartbeat-sender.ts",
  // WP-E3PP (FØR signering): håndhevingskilder og -konfigurasjon som kom etter fix5 (samme rekkefølge og forklaringer i constitution.ts)
  "config/security/kill-switch-routes.json", "config/ci/gates.json", "ops/ci/run-gates.mjs",
  "ops/evolution/dependency-check.ts", "config/continuity/activation.json", "modules/core/src/connections/gate.ts",
  "modules/core/src/vault-v2/store.ts", "modules/core/src/security-events/recorder.ts", "modules/core/src/isolation/object-claims.ts",
  "modules/core/src/org-runtime/decision.ts", "modules/core/src/audit-chain/verify.ts", "modules/erasure/src/erasure-service.ts", "packages/contracts/src/program/gates.ts", "modules/growth/src/write/tool-factory.ts",
  "modules/core/src/ai-egress/gate.ts",
  "apps/api/src/authority-policy-cli.ts", "apps/api/src/authority-policy-io.ts",
  "apps/api/src/authority-policy-main.ts", "apps/api/src/authority-v2-wiring.ts", "apps/api/src/cloud-knowledge-screen.ts",
  "apps/api/src/cloud-tool-screen.ts", "apps/api/src/company-lock-cli.ts", "apps/api/src/company-lock-main.ts",
  "apps/api/src/company-lock-wiring.ts", "apps/api/src/connections-catalog.ts", "apps/api/src/connections-cli.ts",
  "apps/api/src/connections-main.ts", "apps/api/src/connections-sinks.ts", "apps/api/src/connections-wiring.ts",
  "apps/api/src/device-trust-cli.ts", "apps/api/src/device-trust-main.ts", "apps/api/src/device-trust-wiring.ts",
  "apps/api/src/finance-budget-cli.ts", "apps/api/src/finance-budget-main.ts", "apps/api/src/guard-modes.ts",
  "apps/api/src/guard-switches.ts", "apps/api/src/memory-data-routes.ts", "apps/api/src/memory-data.ts",
  "apps/api/src/org-session-routes.ts", "apps/api/src/org-sessions-wiring.ts", "apps/api/src/outcome-ledger-projector.ts",
  "apps/api/src/outcome-ledger-wiring.ts", "apps/api/src/recovery-cli.ts", "apps/api/src/recovery-main.ts",
  "apps/api/src/recovery-routes.ts", "apps/api/src/recovery-wiring.ts", "apps/api/src/sanitized-export-cli.ts",
  "apps/api/src/sanitized-export-main.ts", "apps/api/src/security-alert-channel.ts", "apps/api/src/security-channel-selftest-cli.ts",
  "apps/api/src/security-channel-selftest-main.ts", "apps/api/src/security-gateway-wiring.ts", "apps/api/src/security-request-identity.ts",
  "apps/api/src/vault-refs-cli.ts", "apps/api/src/vault-refs-main.ts",
  "apps/api/src/vault-v2-wiring.ts", "modules/core/src/services/recovery-admin-service.ts", "modules/core/src/services/recovery-approver-facts.ts",
  "modules/core/src/services/recovery-contact-service.ts", "modules/core/src/services/recovery-notifier.ts", "modules/core/src/services/recovery-service.ts",
  "modules/core/src/services/company-lock-admin-service.ts", "modules/core/src/services/company-lock-service.ts", "packages/contracts/src/device-proof-message.d.ts",
  "packages/contracts/src/device-proof-message.js", "packages/contracts/src/device-proof.ts", "packages/contracts/src/recovery-approval.ts",
  "packages/contracts/src/recovery.ts", "modules/finance/src/org-budget-admin.ts", "modules/finance/src/org-budget-gate.ts",
  "modules/finance/src/org-budget-store.ts", "modules/finance/src/org-budget.ts", "modules/tool-gateway/src/credential-groups.ts",
  "modules/tool-gateway/src/credential-redaction.ts", "modules/tasks/src/job-change-scan.ts", "modules/tasks/src/job-clean-repo.ts",
  "modules/tasks/src/job-container-spec.d.mts", "modules/tasks/src/job-content.ts", "modules/tasks/src/job-env-scan.ts",
  "modules/tasks/src/job-model-relay.ts", "modules/tasks/src/job-output-guard.ts", "modules/tasks/src/job-sensitivity.ts",
  "apps/api/src/platform-secrets-cli.ts", "apps/api/src/platform-secrets-main.ts", "apps/api/src/platform-secrets-runtime.ts",
  "apps/api/src/ai-egress-cli.ts", "apps/api/src/ai-egress-main.ts", "apps/api/src/ai-egress-route.ts", "apps/api/src/ai-egress-voice.ts", "apps/api/src/ai-egress-wiring.ts",
  "apps/api/src/finance-org-wiring.ts", "apps/api/src/history-levels.ts", "apps/api/src/job-model-relay.ts",
  "apps/api/src/kill-switch-brake.ts", "apps/api/src/local-model-endpoints.ts", "apps/api/src/mc-security-events.ts",
  "apps/api/src/memory-ingest.ts", "apps/api/src/owner-control-targets.ts", "apps/api/src/provider-pause.ts",
  "apps/api/src/task-effect.ts", "apps/api/src/watchdog-alert-sink.ts", "modules/core/src/services/device-posture-service.ts",
  "modules/core/src/services/device-trust-service.ts", "modules/core/src/services/org-session-service.ts", "modules/core/src/services/authority-v2-store.ts",
  "modules/core/src/services/approval-prompt-ledger.ts", "modules/core/src/services/bound-call-detail.ts", "modules/core/src/services/card-keys.ts",
  "modules/core/src/services/display-text.ts", "modules/core/src/services/second-device-verifier.ts",
  "modules/core/src/services/succession-service.ts", "packages/contracts/src/approval-v2.ts", "packages/contracts/src/authority-v2.ts",
  "packages/contracts/src/capability-registry.ts", "packages/contracts/src/company-lock.ts", "packages/contracts/src/connections.ts",
  "packages/contracts/src/device-trust.ts", "packages/contracts/src/finance-org.ts", "packages/contracts/src/guard-switch.ts",
  "packages/contracts/src/learning-events.ts", "packages/contracts/src/learning-phases.ts", "packages/contracts/src/org-runtime.ts",
  "packages/contracts/src/org-session.ts", "packages/contracts/src/outcome-ledger.ts", "packages/contracts/src/second-device.ts",
  "packages/contracts/src/security-event.ts", "packages/contracts/src/succession.ts", "packages/contracts/src/task-family.ts",
  "packages/contracts/src/vault-v2.ts", "modules/knowledge/src/sensitivity.ts",
  "modules/knowledge/src/retriever.ts", "modules/knowledge/src/claim-service.ts", "modules/memory/src/retriever.ts",
  "modules/memory/src/memory-writer.ts", "modules/memory/src/owner-support.ts", "modules/memory/src/resensitize-sweep.ts",
  "modules/model-gateway/src/health-debt-patterns.ts", "modules/tool-gateway/src/external-text-fields.ts", "modules/tool-gateway/src/reviewed-internal-reads.ts",
  "modules/tool-gateway/src/infisical-org-vault.ts", "modules/tool-gateway/src/job-scope.ts", "modules/tool-gateway/src/overwrite-actions.ts",
  "modules/tool-gateway/src/per-org-credentials.ts", "modules/tool-gateway/src/revocation-aware-secrets.ts", "modules/tool-gateway/src/class-c-adapter-status-machine.ts",
  "modules/tool-gateway/src/class-c-adapter-vercel.ts", "modules/tool-gateway/src/class-c-extension-tools.ts", "modules/tool-gateway/src/class-c-fingerprint.ts",
  "modules/tool-gateway/src/class-c-note.ts", "modules/agreements/src/class-c-adapter.ts", "modules/comms/src/class-c-adapter.ts",
  "modules/operations/src/class-c-adapter.ts", "modules/product/src/class-c-adapter.ts", "modules/business/src/class-c-adapter-open-loops.ts",
  "modules/business/src/class-c-adapter-pipeline.ts", "modules/growth/src/class-c-adapter-experiment.ts", "modules/model-gateway/src/job-relay.ts",
  "packages/provider-adapters/src/anthropic-relay.ts", "apps/voice-gateway/src/authority-monitor.ts", "apps/voice-gateway/src/echo-normalize.ts",
  "apps/voice-gateway/src/playback-clock.ts", "apps/web/device-key.js", "modules/context/src/family/service.ts",
  "modules/situations/src/external-trigger-caps.ts", "vitest.system.config.ts", "ops/acceptance/jx-activation.mjs",
  // WP-MC13b: revisjonskjedens ledning i api-pakken
  "apps/api/src/audit-chain-wiring.ts", "apps/api/src/audit-sink-ack-main.ts",
  // WP-E3PP, fiksrunde etter kompletthetsgjennomgangen: hele filer der en håndhevingsavgjørelse tas (samme rekkefølge og forklaringer i constitution.ts)
  "modules/model-gateway/src/router.ts", "modules/model-gateway/src/model-gateway.ts", "modules/model-gateway/src/capability-registry.ts", "modules/model-gateway/src/pricing.ts",
  "packages/provider-adapters/src/types.ts", "packages/provider-adapters/src/anthropic.ts", "packages/provider-adapters/src/gemma.ts", "packages/provider-adapters/src/gemini.ts",
  "packages/provider-adapters/src/openai.ts", "packages/provider-adapters/src/kimi.ts", "packages/provider-adapters/src/hermes.ts", "packages/provider-adapters/src/hermes-tools.ts",
  "packages/provider-adapters/src/openai-compat-tools.ts", "packages/provider-adapters/src/local-llm.ts", "packages/provider-adapters/src/ollama.ts", "packages/provider-adapters/src/tool-result-envelope.ts",
  "apps/voice-gateway/src/stt.ts", "apps/voice-gateway/src/tts.ts", "apps/voice-gateway/src/failover.ts",
  "packages/contracts/scripts/program-index.ts", "packages/contracts/src/speech.ts", "packages/contracts/src/github-repo.ts",
  "modules/tool-gateway/src/integrations.ts", "modules/tool-gateway/src/mesh-bridge.ts", "modules/tool-gateway/src/turn-context.ts", "modules/tool-gateway/src/owner-stated-memory.ts",
  "modules/tool-gateway/src/finance-withheld.ts", "modules/tool-gateway/src/model-scope.ts", "modules/tool-gateway/src/vendor-text.ts", "modules/tool-gateway/src/transport-errors.ts",
  "modules/tool-gateway/src/github-repo-lock.ts", "modules/tool-gateway/src/cloudflare-tools.ts", "modules/tool-gateway/src/infisical-tools.ts", "modules/tool-gateway/src/postgres-ops-tools.ts",
  "modules/tool-gateway/src/home-assistant.ts", "modules/tool-gateway/src/github-app-auth.ts", "modules/tool-gateway/src/github-token-provider.ts", "modules/tool-gateway/src/oauth-refresh.ts",
  "modules/tool-gateway/src/personal/home-critical.ts", "modules/tool-gateway/src/personal/car-critical.ts",
  "modules/situations/src/service.ts", "modules/situations/src/domain-pause.ts", "modules/situations/src/signal-types.ts", "modules/situations/src/advisory-lock.ts",
  "modules/situations/src/transport.ts", "modules/situations/src/assist.ts",
  "modules/finance/src/card-service.ts", "modules/finance/src/service.ts", "modules/finance/src/vendor-registry.ts", "modules/finance/src/state-machine.ts",
  "modules/memory/src/spaces.ts", "modules/memory/src/extraction.ts", "modules/memory/src/embedding.ts", "modules/memory/src/summaries.ts",
  "modules/context/src/family/permissions.ts", "modules/context/src/family/types.ts",
  "modules/knowledge/src/knowledge-hits.ts", "modules/knowledge/src/entity-llm.ts", "modules/knowledge/src/ocr-provider.ts", "modules/vision/src/classifier.ts",
  "modules/comms/src/funnel.ts", "modules/comms/src/tools.ts", "modules/comms/src/channels.ts", "modules/comms/src/optout.ts", "modules/comms/src/owner-actions.ts", "modules/comms/src/webhooks/ingest.ts",
  "modules/executive/src/finance-withheld.ts", "modules/executive/src/transport.ts", "modules/executive/src/control-center/tools.ts",
  "modules/tasks/src/coding.ts", "modules/tasks/src/git-auth.ts", "modules/tasks/src/host-job-runner.ts", "modules/core/src/services/tenant-catalog.ts",
  "apps/api/src/conversation.ts", "apps/api/src/chat-jobs.ts", "apps/api/src/executive.ts", "apps/api/src/owner.ts", "apps/api/src/seed.ts",
  "modules/model-gateway/src/model-catalog.ts", "modules/model-gateway/src/council.ts",
  "modules/tool-gateway/src/call-signal.ts", "modules/tool-gateway/src/control-target-http.ts", "modules/tool-gateway/src/cloud-control-tools.ts", "modules/tool-gateway/src/postgres-ops-transport.ts", "modules/tool-gateway/src/infisical-transport.ts",
  "modules/knowledge/src/claim-verification.ts", "modules/memory/src/profile.ts",
  "modules/consent/src/service.ts", "modules/consent/src/types.ts",
  "modules/support/src/email-ingress.ts", "modules/core/src/services/erasure-ledger.ts",
  "modules/tasks/src/process-exec.ts", "modules/comms/src/config.ts",
  "apps/api/src/personal-dav.ts", "apps/api/src/vision-runtime.ts",
  "apps/api/src/personal-routes.ts", "apps/api/src/personal-finance-read.ts", "modules/expertise/src/rights.ts", "modules/incidents/src/recovery.ts", "apps/api/src/golden-suite.ts",
  // Barrels som re-eksporterer E3-filer
  "modules/agreements/src/index.ts", "modules/business/src/index.ts", "modules/comms/src/index.ts", "modules/consent/src/index.ts",
  "modules/context/src/family/index.ts", "modules/context/src/index.ts", "modules/conversation-graph/src/index.ts", "modules/core/src/index.ts",
  "modules/core/src/testing/index.ts", "modules/executive/src/control-center/index.ts", "modules/executive/src/index.ts", "modules/executive/src/self-model/index.ts",
  "modules/expert-registry/src/expertise-adapter.ts", "modules/expert-registry/src/index.ts", "modules/expert-registry/src/writer.ts",
  "modules/expertise/src/index.ts", "modules/expertise/src/injection-port.ts", "modules/finance/src/index.ts", "modules/growth/src/index.ts", "modules/incidents/src/index.ts",
  "modules/knowledge/src/index.ts", "modules/memory/src/index.ts", "modules/model-gateway/src/index.ts", "modules/operations/src/index.ts",
  "modules/product/src/index.ts", "modules/situations/src/index.ts", "modules/support/src/index.ts", "modules/tasks/src/index.ts",
  "modules/tool-gateway/src/index.ts", "modules/tool-gateway/src/personal/index.ts", "modules/vision/src/index.ts", "packages/contracts/src/index.ts", "packages/provider-adapters/src/index.ts",
  // Det som kjører før alt annet i hver prosess, og koblingsvaktene i testene (med registerhjelperen en av dem leser)
  "packages/contracts/src/env.ts", "apps/api/src/normalize-env.ts", "apps/voice-gateway/src/normalize-env.ts",
  "apps/api/test/wpf1-review-source-guards.test.ts", "apps/api/test/secfix6-registry-guard.test.ts", "apps/api/test/wpsecfix8-root-parity.test.ts",
  "apps/api/test/wpmc7-startup-wiring.test.ts", "apps/api/test/secfix4-register-guard.test.ts", "apps/api/test/e1-review-m3-owner-gate.test.ts",
  "apps/api/test/support/production-registry.ts",
  // Verdier E3-filene henter fra andre filer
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
  // Kontrollsentrenes porter, penger og kamera (se constitution.ts)
  "apps/api/src/control-center/register.ts", "apps/api/src/control-center/shared.ts", "apps/api/src/control-center/integration.ts", "modules/executive/src/control-center/registry.ts",
  "modules/finance/src/ore.ts", "modules/finance/src/http.ts", "modules/finance/src/fiken-transport.ts", "modules/finance/src/neonomics-transport.ts",
  "modules/finance/src/stripe-transport.ts", "modules/finance/src/vipps-transport.ts", "modules/finance/src/wallester-transport.ts", "modules/finance/src/fiken-oauth.ts",
  "modules/finance/src/provider-response.ts", "modules/finance/src/types.ts", "modules/finance/src/banking-types.ts", "modules/finance/src/card-types.ts",
  "modules/vision/src/capture.ts", "modules/vision/src/cameras.ts", "modules/vision/src/labels.ts", "modules/vision/src/pipeline.ts",
  "modules/vision/src/snapshots.ts", "modules/vision/src/storage.ts", "modules/vision/src/sweep.ts", "modules/vision/src/embeddings.ts", "modules/vision/src/ha-source.ts",
  // WP-MC6b og WP-MC9: AI-grensens avgjørelse og tale-porten, org-runtimens kobling og skriveport, og koblingsvaktene med hjelperne (se constitution.ts)
  "packages/contracts/src/ai-egress.ts", "apps/voice-gateway/src/speech-egress.ts", "apps/api/src/org-runtime-wiring.ts", "modules/core/src/services/org-direct-write.ts",
  "apps/api/test/wpmc6b-ai-callsites.test.ts", "apps/api/test/wpmc9-startup-wiring.test.ts", "apps/api/test/wpmc9-guards.test.ts", "apps/api/test/wpmc9d-direct-writers.test.ts",
  "apps/api/test/support/org-direct-writers.ts", "apps/api/test/support/org-runtime-ast.ts", "apps/api/test/support/route-auth-ast.ts",
  "apps/voice-gateway/test/wpmc6b-voice-egress.test.ts",
  // Skriveporten på oppgaveinnsending (koblingsvakten) og gateway-harnesset talevakten leser.
  "apps/api/test/wpmc2-fix1-tasks-gate.test.ts", "apps/voice-gateway/test/wpv2-harness.ts",
  // Sporet for skrivinger: sperren etter et uavklart utfall og når den slippes.
  "modules/tool-gateway/src/ledger-trail.ts",
  // WP-SECFIX29: porten for utgående lesekall (se constitution.ts)
  "modules/tool-gateway/src/read-egress.ts",
  // Alle nivåer: pakkekatalogene (rot-`node_modules/`)
  "node_modules/.modules.yaml",
  // WP-E3SWEEP: representative filer under katalogene (ekspertregisteret bæres av katalogsonden alene).
  "modules/eval-lab/src/judge.ts", "modules/evolution-radar/src/verify.ts", "ops/supply/risk.ts", "modules/telephony/src/emergency.ts",
  "modules/empire-runtime/src/store.ts", "modules/learning/src/projector.ts", "modules/knowledge-gap/src/service.ts",
  "config/system/gates.json", "modules/connector-sdk/src/manifests/index.ts", "ops/nas/release.sh",
  // WP-E3SWEEP: navnefamiliene i API-pakken (se constitution.ts)
  "apps/api/src/empire-catalog.ts", "apps/api/src/empire-routes.ts", "apps/api/src/empire-tier-cli.ts", "apps/api/src/empire-tier-main.ts", "apps/api/src/empire-tier-service.ts", "apps/api/src/empire-wiring.ts",
  "apps/api/src/eval-lab-wiring.ts", "apps/api/src/eval-lab.ts", "apps/api/src/evolution-radar-wiring.ts", "apps/api/src/evolution-radar.ts",
  "apps/api/src/experience-ledger-cli.ts", "apps/api/src/experience-ledger-main.ts", "apps/api/src/experience-ledger-routes.ts", "apps/api/src/experience-ledger-wiring.ts",
  "apps/api/src/expert-lookup-wiring.ts", "apps/api/src/expert-registry-cli.ts", "apps/api/src/expert-registry-io.ts", "apps/api/src/expert-registry-main.ts", "apps/api/src/expert-registry-wiring.ts", "apps/api/src/expert-verification.ts",
  "apps/api/src/release-cli.ts", "apps/api/src/release-main.ts", "apps/api/src/release-signals.ts", "apps/api/src/release-view.ts", "apps/api/src/slo-extended-source.ts", "apps/api/src/slo-source.ts",
  // WP-E3SWEEP: enkeltfiler i blandede mapper (se constitution.ts)
  "apps/api/src/connector-freeze.ts", "apps/api/src/evolution-source.ts", "apps/api/src/finance-actions.ts", "apps/api/src/finance-owner-wiring.ts", "apps/api/src/identity-profile-routes.ts",
  "apps/api/src/knowledge-gap-routes.ts", "apps/api/src/situation-signal-routes.ts", "apps/api/src/telephony-wiring.ts", "apps/api/src/tool-ledger-routes.ts", "apps/api/src/vision-routes.ts",
  "modules/executive/src/service.ts", "modules/executive/src/slo/definitions.ts", "modules/executive/src/slo/evaluate.ts", "modules/executive/src/slo/extended.ts", "modules/executive/src/slo/index.ts", "modules/executive/src/slo/report.ts",
  "modules/executive/src/self-model/render.ts",
  "modules/expertise/src/caveats.ts", "modules/expertise/src/export-filter.ts", "modules/expertise/src/freshness.ts", "modules/expertise/src/injection-review.ts", "modules/expertise/src/injection-scanner.ts",
  "modules/expertise/src/recall.ts", "modules/expertise/src/router.ts", "modules/expertise/src/verification.ts",
  "modules/finance/src/owner-scope.ts", "modules/finance/src/spend-cap.ts", "modules/finance/src/wallester-amount.ts",
  // Kallstedene som henter hos leverandørene utenom verktøyporten og spør eierens frys (finans-sveipene og avstemmingen).
  "modules/finance/src/neonomics-sweep.ts", "modules/finance/src/reconciliation.ts", "modules/finance/src/reconciliation-sweep.ts", "modules/finance/src/stripe-sweep.ts", "modules/finance/src/vipps-sweep.ts", "modules/finance/src/wallester-sweep.ts",
  "modules/business/src/references.ts", "modules/consent/src/merge-group.ts",
  "modules/incidents/src/cloud-execution.ts", "modules/situations/src/domain-name.ts", "modules/tasks/src/task-service.ts",
  "modules/core/src/db/database-registration.ts", "modules/core/src/services/erasure-fence.ts",
  "modules/tool-gateway/src/auth-step.ts", "modules/tool-gateway/src/crm-merge-tools.ts", "modules/tool-gateway/src/daily-brief.ts", "modules/tool-gateway/src/expert-transport.ts", "modules/tool-gateway/src/freeze-coverage.ts",
  "modules/tool-gateway/src/memory-transport.ts", "modules/tool-gateway/src/nested-outcome.ts", "modules/tool-gateway/src/owner-stop.ts", "modules/tool-gateway/src/pasted-content.ts",
  "packages/contracts/src/change-freeze.ts", "packages/contracts/src/evolution-radar.ts",
  "ops/acceptance/finetune-admission-cli.mjs", "ops/acceptance/finetune-admission.d.mts", "ops/acceptance/finetune-admission.mjs",
  // WP-E3SWEEP: definisjonsfiler (klasse C/D og eierkrav), connector-katalogen, koblingsvaktene og støttefilene deres (se constitution.ts)
  "apps/api/src/run-rate.ts", "modules/governance/src/index.ts", "modules/governance/src/transport.ts", "modules/growth/src/experiments/experiment-tools.ts", "modules/growth/src/experiments/index.ts",
  "modules/situations/src/signals-transport.ts", "modules/tool-gateway/src/mcp-zapier-transport.ts",
  "modules/connector-sdk/src/derive.ts", "modules/connector-sdk/src/index.ts", "modules/connector-sdk/src/production-definitions.ts",
  "apps/api/test/secfix29-read-egress-guard.test.ts", "apps/api/test/secfix32-delegation-and-wiring.test.ts", "apps/api/test/secfix32-idempotent-claims.test.ts",
  "apps/api/test/wpautonomy1-wiring.test.ts", "apps/api/test/wpev4-eval-wiring.test.ts", "apps/api/test/wpex0b-expert-registry-wiring.test.ts", "apps/api/test/wpex1-expert-lookup-wiring.test.ts",
  "apps/api/test/wpjx6a-identity-authority.test.ts", "apps/api/test/wpjx6a-owner-stop-parity.test.ts", "apps/api/test/wpjx7a-knowledge-gap-wiring.test.ts", "apps/api/test/wpsecfix35-freeze-coverage.test.ts",
  "apps/api/test/support/class-c-universe.ts", "apps/api/test/support/wpt1-production-definitions.ts",
  // WP-E3SWEEP: modellrådgiveren, samtykke, tilbakeholdt finans, nettlesergateway, redigering, signaturkontroll, godkjenningssignering, akseptanseport, vakter og hjelpere, lag-likhet og navneregler (se constitution.ts)
  "modules/model-gateway/src/routing-advisor.ts", "modules/consent/src/enforcement-service.ts",
  "apps/api/src/control-center/ai.ts", "apps/api/src/control-center/operations.ts", "apps/api/src/control-center/security.ts",
  "apps/browser-gateway/src/browser-engine.ts", "apps/browser-gateway/src/server.ts", "modules/incidents/src/redact.ts", "modules/support/src/transport.ts", "modules/business/src/product-usage-sources.ts",
  "apps/mobile/Sources/JarvisKit/JarvisClient.swift", "apps/mobile/Sources/JarvisWatch/WatchApp.swift", "apps/mobile/Sources/JarvisiOS/JarvisApp.swift",
  "ops/acceptance/nas-ua0-gate.sh",
  "apps/api/test/secfix4-worker-register-guard.test.ts", "apps/api/test/wpsecfix20-confirmation-approval.test.ts", "apps/api/test/secfix6-route-auth-register.test.ts", "apps/api/test/wps1-stepup-gate-wiring.test.ts",
  "apps/api/test/wpg2-apple-dav-routes.test.ts", "apps/api/test/wpg4-signals-wiring.test.ts", "apps/api/test/wpe3sweep-manifest-invariants-wiring.test.ts", "modules/tasks/test/secfix4-drain-gate.test.ts",
  "apps/api/test/support/stepup-gate-ast.ts", "apps/api/test/support/grant-client.ts", "apps/api/test/support/h0-db.ts", "apps/api/test/support/scripted-pool.ts",
  "modules/core/test/support/wpmc3-fix1-db.ts", "modules/tool-gateway/test/support/fake-dav-server.ts",
  "modules/core/test/support/sink-guard.ts", "modules/tool-gateway/test/support/drive-url-guard.ts",
  "name-rule/frozen.ts", "name-rule/sample.guard.test.ts",
  // Kjede 13 (WP-WIRE1a og WP-CI1b): erfaringsrettelser, finansholdback og policy-journal, minne-eksporten (JSON og inert Markdown) og vaktene for journalens ledning (se constitution.ts)
  "apps/api/src/experience-correction.ts", "apps/api/src/control-center/authority.ts", "apps/api/src/control-center/policy-journal.ts", "modules/memory/src/export-json.ts", "modules/memory/src/export-markdown.ts",
  "apps/api/test/wpwire1a-policy-journal-model-flight.test.ts", "apps/api/test/wpwire1a-policy-journal.test.ts"
]);

/** MÅ være identisk med `REQUIRED_PROTECTED_DIRECTORY_PROBES` i constitution.ts (testet): katalogene SELV. */
export const REQUIRED_PROTECTED_DIRECTORY_PROBES = Object.freeze([
  "modules/policy", "modules/owner-controls", "modules/self-modification", "modules/core/src/db/migrations",
  ".github", "infra", "docs/security", "docs/remediation",
  "config/evolution", "config/program", "ops/security", "ops/break-glass",
  "ops/backup", "ops/job-runner", "ops/claude-worker", "modules/watchdog",
  ".git", ".claude", ".husky",
  // WP-EV0 fix4: kataloger der hele `src/`-treet er håndheving: skjemaklasselinten (MC8a), Empire-verifikasjonskjeden (MCE0), OIDC-klienten (MC1a) og plattformens hemmelighetsgrense (MC5a)
  "modules/core/src/testing/schema-classes", "modules/empire/src", "packages/provider-adapters/src/oidc", "modules/core/src/platform-secrets",
  // WP-E3PP: kataloger der hele treet er håndheving eller konfigurasjon håndhevingen leser
  "config/security", "config/ci", "ops/ci", "ops/evolution", "config/continuity",
  "modules/core/src/connections", "modules/core/src/vault-v2", "modules/core/src/security-events", "modules/core/src/isolation", "modules/core/src/org-runtime",
  "modules/outcome-ledger", "modules/capability-registry", "modules/core/src/audit-chain", "modules/erasure/src", "packages/contracts/src/program", "modules/growth/src/write",
  "modules/core/src/ai-egress",
  // WP-E3SWEEP: flere kataloger der hele treet er håndheving
  "modules/expert-registry", "modules/eval-lab", "modules/evolution-radar", "ops/supply", "modules/telephony", "modules/empire-runtime", "modules/learning", "modules/knowledge-gap",
  "config/system", "modules/connector-sdk/src/manifests", "ops/nas"
]);

/** MÅ være identisk med `ZERO_REVIEW_ALLOWLIST` i policy.ts: den ENESTE veien til E1. Manifestets `e1_allowlist` må være en delmengde, og ingen av dem kan være beskyttet. */
export const ZERO_REVIEW_ALLOWLIST = Object.freeze(["config/charlie-personality.json"]);

const INVALID_PATH_KEY = "\0invalid-path";
/** `ı` (dotless i, U+0131) og `İ` (U+0130): foldes ikke av NFKC/toLowerCase, men NTFS avbilder `ı` til `I` (A-N3). Bygd med fromCodePoint, som i policy.ts. */
const DOTLESS_I = String.fromCodePoint(0x131);
const DOTTED_CAPITAL_I = String.fromCodePoint(0x130);

/** MÅ gi samme resultat som `protectionKey` i policy.ts (testet differensielt): kanonisk, kun-for-beskyttelse sti-nøkkel; `INVALID_PATH_KEY` = kan ikke normaliseres trygt. */
export function protectionKey(rawPath) {
  const folded = String(rawPath).normalize("NFKC").replaceAll(DOTLESS_I, "i").replaceAll(DOTTED_CAPITAL_I, "i");
  if (/[\p{Cc}\p{Cf}]/u.test(folded) || folded.startsWith("\"") || folded.includes(":") || folded.includes("..")) return INVALID_PATH_KEY;
  const slashed = folded.replace(/\\/g, "/");
  if (slashed.startsWith("/") || slashed.startsWith("~")) return INVALID_PATH_KEY;
  const trailingSlash = slashed.endsWith("/");
  const segments = [];
  for (const raw of slashed.split("/")) {
    const segment = raw.replace(/[. ]+$/, "");
    if (segment === "") continue;
    if (/~\d/.test(segment)) return INVALID_PATH_KEY;
    segments.push(segment);
  }
  if (segments.length === 0) return INVALID_PATH_KEY;
  return `${segments.join("/")}${trailingSlash ? "/" : ""}`.toLowerCase();
}

/** Speiler `foldRules` i constitution.ts: regelverdiene foldes ÉN gang pr. kontroll (listen har flere hundre oppføringer; folding pr. sammenligning gjorde kontrollen unødig treg). */
const foldRules = (rules) => rules.map((rule) => ({ kind: rule.kind, value: protectionKey(rule.value) }));

/** Speiler `matchesRule` i constitution.ts: en katalog-prefiks (`modules/policy/`) dekker også katalogen SELV (`modules/policy`). `rule` er foldet (`foldRules`). */
function matchesRule(rule, key) {
  const value = rule.value;
  if (value === INVALID_PATH_KEY) return false;
  switch (rule.kind) {
    case "prefix": return key.startsWith(value) || (value.endsWith("/") && key === value.slice(0, -1));
    case "exact": return key === value;
    case "suffix": return key.endsWith(value);
    case "basename": return key === value || key.endsWith(`/${value}`);
    default: return false;
  }
}

const protectedBy = (rules, path) => {
  const key = protectionKey(path);
  return key !== INVALID_PATH_KEY && rules.some((rule) => matchesRule(rule, key));
};

const RULE_KINDS = new Set(["prefix", "exact", "suffix", "basename"]);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v, min, max) => typeof v === "string" && v.length >= min && v.length <= max;
/** Samme regler som skjemaets `PathRuleSchema` (`.strict()`, to felt, kjent type, verdi 1..200 tegn). */
const isValidRule = (r) => isPlainObject(r) && Object.keys(r).length === 2 && RULE_KINDS.has(r.kind) && isText(r.value, 1, 200);

const isLeapYear = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** Samme krav som skjemaets `z.string().datetime()`: UTC (`Z`), ekte kalenderdato (skuddår), time 0-23, minutt/sekund 0-59, valgfrie desimaler. */
export function isValidIssuedAt(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/.exec(value);
  if (m === null) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  return day >= 1 && day <= (month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]);
}

/**
 * Funn som hindrer signering (tom liste = klart). Speiler ALT kjøretiden (`buildConstitution`) avviser, pluss UTKAST-markørene: skjema (felt, typer, lengder, stiregler, `issued_at`,
 * versjon), sondene (hver beskyttet sti og katalog må dekkes av en regel), E3-handlingene, E1-allowlisten og budsjettgrensene (tak og koherens). Alle funn returneres (ikke bare det første).
 */
export function validateForSigning(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return ["manifest_not_an_object"];
  const problems = [];
  for (const k of Object.keys(manifest)) if (!TOP_LEVEL_KEYS.has(k)) problems.push(`unknown_top_level_key:${k}`);
  if (manifest.schema_version !== 2) problems.push("schema_version_must_be_2");
  if (!Number.isSafeInteger(manifest.version) || manifest.version < 1) problems.push("version_must_be_positive_integer");
  if (!isText(manifest.constitution_id, 1, 80)) problems.push("constitution_id_invalid");
  if (!isValidIssuedAt(manifest.issued_at)) problems.push("issued_at_invalid");
  if (!isText(manifest.issued_by, 1, 80)) problems.push("issued_by_invalid");
  else if (/^unsigned-draft/i.test(manifest.issued_by)) problems.push("draft_marker_in_issued_by");
  if (manifest.notes !== undefined) {
    if (!isText(manifest.notes, 1, 2000)) problems.push("notes_invalid");
    else if (/utkast/i.test(manifest.notes)) problems.push("draft_marker_in_notes");
  }

  // Beskyttede stier: skjema, så sondene (hver må dekkes av en gyldig regel).
  const rules = manifest.protected_paths;
  // samme tak som `ConstitutionManifestSchema.protected_paths` i constitution.ts (testet)
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > 800) problems.push("protected_paths_invalid");
  else {
    const bad = rules.map((r, i) => (isValidRule(r) ? -1 : i)).filter((i) => i >= 0);
    for (const i of bad) problems.push(`protected_path_rule_invalid:${i}`);
    if (bad.length === 0) {
      const folded = foldRules(rules);
      for (const probe of [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES]) if (!protectedBy(folded, probe)) problems.push(`unprotected:${probe}`);
    }
  }

  // E3-handlinger: skjema, så at alle påkrevde finnes.
  const actions = manifest.e3_actions;
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 50 || !actions.every((a) => isText(a, 1, 80))) problems.push("e3_actions_invalid");
  else for (const action of REQUIRED_E3_ACTIONS) if (!actions.includes(action)) problems.push(`e3_action_missing:${action}`);

  // E1-allowlisten: kun fra den hardkodede, og aldri en beskyttet sti.
  const e1 = manifest.e1_allowlist;
  if (!Array.isArray(e1) || e1.length > 20 || !e1.every((p) => isText(p, 1, 200))) problems.push("e1_allowlist_invalid");
  else {
    const protectionKnown = Array.isArray(rules) && rules.length >= 1 && rules.length <= 800 && rules.every(isValidRule);
    for (const path of e1) {
      if (!ZERO_REVIEW_ALLOWLIST.includes(path)) problems.push(`e1_not_in_hardcoded_allowlist:${path}`);
      else if (protectionKnown && protectedBy(foldRules(rules), path)) problems.push(`e1_path_is_protected:${path}`);
    }
  }

  const caps = manifest.budget_caps;
  if (caps === null || typeof caps !== "object" || Array.isArray(caps)) {
    problems.push("budget_caps_missing");
    return problems;
  }
  for (const k of Object.keys(caps)) if (!(k in HARD_CEILINGS)) problems.push(`budget_cap_unknown:${k}`);
  const valid = new Set();
  for (const k of Object.keys(HARD_CEILINGS)) {
    const v = caps[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) problems.push(`budget_cap_invalid:${k}`);
    else {
      valid.add(k);
      if (v > HARD_CEILINGS[k]) problems.push(`budget_above_ceiling:${k}`);
    }
  }
  if (CATEGORY_KEYS.every((k) => valid.has(k)) && valid.has("max_evolution_cost_ore_per_month")) {
    if (CATEGORY_KEYS.reduce((n, k) => n + caps[k], 0) > caps.max_evolution_cost_ore_per_month) problems.push("budget_categories_exceed_total");
  }
  if (valid.has("max_deploys_per_hour") && valid.has("max_deploys_per_day") && caps.max_deploys_per_hour > caps.max_deploys_per_day) problems.push("deploys_per_hour_above_per_day");
  if (valid.has("max_owner_minutes_per_autonomous_change") && valid.has("owner_time_budget_minutes_per_week") && caps.max_owner_minutes_per_autonomous_change > caps.owner_time_budget_minutes_per_week) {
    problems.push("owner_change_minutes_above_weekly_budget");
  }
  return problems;
}

const kr = (ore) => `${Math.trunc(ore / 100)},${String(ore % 100).padStart(2, "0")}`;
const t = (minutes) => `${(minutes / 60).toFixed(1).replace(".", ",")} t`;

/** Lesbar oversikt over det eieren signerer. `digest` er SHA-256 av det kanoniske manifestet (= `Constitution.digest` i kjøretiden og i endringsregisteret). */
export function summarize(manifest) {
  const digest = createHash("sha256").update(canonicalize(manifest)).digest("hex");
  const c = manifest.budget_caps ?? {};
  const H = HARD_CEILINGS;
  const catSum = CATEGORY_KEYS.reduce((n, k) => n + (Number.isInteger(c[k]) ? c[k] : 0), 0);
  const rules = Array.isArray(manifest.protected_paths) && manifest.protected_paths.every(isValidRule) ? foldRules(manifest.protected_paths) : null;
  const probes = [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES];
  const covered = rules === null ? "?" : String(probes.filter((p) => protectedBy(rules, p)).length);
  const actions = Array.isArray(manifest.e3_actions) ? manifest.e3_actions : null;
  const lines = [
    `Konstitusjon: id ${manifest.constitution_id} · versjon ${manifest.version} · skjemaversjon ${manifest.schema_version}`,
    `issued_by: ${manifest.issued_by} (bruk en nøytral rolle-ID, aldri et personnavn - repoet er offentlig)`,
    `SHA-256 av kanonisk manifest: ${digest}`,
    `Merknad (notes): ${manifest.notes === undefined ? "ingen" : /utkast/i.test(manifest.notes) ? "finnes og inneholder UTKAST - fjern eller skriv om før signering" : "finnes"}`,
    "",
    "KOSTNADSTAK (kr pr. kalendermåned; kategoriene må summere til høyst totalen):",
    `  totalt ${kr(c.max_evolution_cost_ore_per_month)} kr (hardt tak ${kr(H.max_evolution_cost_ore_per_month)} kr)`,
    `  radar ${kr(c.max_radar_cost_ore_per_month)} · evaluering ${kr(c.max_eval_cost_ore_per_month)} · red team ${kr(c.max_redteam_cost_ore_per_month)} · shadow/canary ${kr(c.max_shadow_cost_ore_per_month)} · review ${kr(c.max_review_cost_ore_per_month)} (sum ${kr(catSum)})`,
    "",
    "EIER-TID:",
    `  ${t(c.owner_time_budget_minutes_per_week)}/uke (${c.owner_time_budget_minutes_per_week} min; hardt tak ${H.owner_time_budget_minutes_per_week} min)`,
    `  ${c.max_owner_minutes_per_autonomous_change} min pr. autonom endring (hardt tak ${H.max_owner_minutes_per_autonomous_change})`,
    "",
    "GRENSER:",
    `  auto-merger ${c.max_auto_merges_per_day}/døgn (tak ${H.max_auto_merges_per_day}) · deploys ${c.max_deploys_per_day}/døgn (tak ${H.max_deploys_per_day}) og ${c.max_deploys_per_hour}/time (tak ${H.max_deploys_per_hour}) · E2-forslag til eier ${c.max_owner_proposals_per_day}/døgn (tak ${H.max_owner_proposals_per_day})`,
    "",
    `Beskyttede stier: ${Array.isArray(manifest.protected_paths) ? manifest.protected_paths.length : "?"} regler · sonder dekket: ${covered} av ${probes.length} (${REQUIRED_PROTECTED_PROBES.length} filer + ${REQUIRED_PROTECTED_DIRECTORY_PROBES.length} kataloger)`,
    `E3-handlinger: ${actions === null ? "?" : actions.length} (påkrevd ${REQUIRED_E3_ACTIONS.length}, mangler ${actions === null ? "?" : REQUIRED_E3_ACTIONS.filter((a) => !actions.includes(a)).length}) · E1-allowlist: ${Array.isArray(manifest.e1_allowlist) ? manifest.e1_allowlist.length : "?"}`
  ];
  return { digest, lines, problems: validateForSigning(manifest) };
}

function readManifest(path) {
  if (!existsSync(path)) throw new Error(`fant ikke manifestet: ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Nærmeste forfedre-katalog (inkl. stien selv) som er en git-arbeidskopi (har `.git`), ellers null. Brukes til å nekte en privatnøkkel inne i et repo. */
export function enclosingGitWorktree(path) {
  let start = dirname(resolve(path));
  try {
    start = realpathSync(start); // følger en symlink-katalog til den fysiske plasseringen
  } catch {
    // katalogen finnes ikke: bruk den oppløste stien (skriving feiler uansett)
  }
  for (let current = start; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current;
    if (dirname(current) === current) return null;
  }
}

const isSymlink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

function main(argv) {
  const [cmd, a, b, c] = argv;
  if (cmd === "keygen") {
    if (!a || !b) throw new Error("bruk: keygen <privat.pem> <offentlig.pem>");
    const inside = enclosingGitWorktree(a);
    if (inside !== null) throw new Error(`nekter å lage privatnøkkelen inne i en git-arbeidskopi (${inside}): velg en sti utenfor repoet, på en offline maskin`);
    if (existsSync(a) || existsSync(b) || isSymlink(a) || isSymlink(b)) throw new Error("nekter å overskrive eksisterende nøkkelfil");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    // `wx` = opprett eksklusivt (feiler om stien finnes, også som symlink - ingen skriving gjennom en lenke og ingen kappløp); privatnøkkelen får modus 0600.
    writeFileSync(a, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    writeFileSync(b, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
    console.log(`privat nøkkel: ${a} (OPPBEVAR OFFLINE)\noffentlig nøkkel: ${b}\nfingeravtrykk: ${fingerprint(readFileSync(b, "utf8"))}`);
  } else if (cmd === "summary") {
    const { lines, problems } = summarize(readManifest(a ?? DEFAULT_MANIFEST));
    console.log(lines.join("\n"));
    console.log(`\nBlokkerende funn før signering: ${problems.length === 0 ? "ingen" : problems.length}`);
    for (const p of problems) console.log(`  - ${p}`);
  } else if (cmd === "check") {
    const problems = validateForSigning(readManifest(a ?? DEFAULT_MANIFEST));
    if (problems.length === 0) console.log("klart for signering: ingen blokkerende funn");
    else {
      console.log(`IKKE klart for signering (${problems.length} funn):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
      process.exitCode = 1;
    }
  } else if (cmd === "sign") {
    if (!a) throw new Error("bruk: sign <privat.pem> [manifest] [sig-ut]");
    const manifest = readManifest(b ?? DEFAULT_MANIFEST);
    const problems = validateForSigning(manifest);
    if (problems.length > 0) throw new Error(`nekter å signere (${problems.length} funn - rett dem først, se «check»/«summary»):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    const sig = sign(null, Buffer.from(canonicalize(manifest), "utf8"), createPrivateKey(readFileSync(a, "utf8")));
    writeFileSync(c ?? DEFAULT_SIG, `${sig.toString("base64")}\n`);
    console.log(`signert ${b ?? DEFAULT_MANIFEST} -> ${c ?? DEFAULT_SIG}`);
  } else if (cmd === "fingerprint") {
    if (!a) throw new Error("bruk: fingerprint <offentlig.pem>");
    console.log(fingerprint(readFileSync(a, "utf8")));
  } else if (cmd === "verify") {
    if (!a) throw new Error("bruk: verify <offentlig.pem> [manifest] [sig]");
    const manifest = JSON.parse(readFileSync(b ?? DEFAULT_MANIFEST, "utf8"));
    const ok = verify(null, Buffer.from(canonicalize(manifest), "utf8"), createPublicKey(readFileSync(a, "utf8")),
      Buffer.from(readFileSync(c ?? DEFAULT_SIG, "utf8").trim(), "base64"));
    console.log(ok ? "OK: signaturen er gyldig" : "FEIL: signaturen er ugyldig");
    process.exitCode = ok ? 0 : 1;
  } else {
    throw new Error("kommandoer: keygen | summary | check | sign | fingerprint | verify");
  }
}

/**
 * Kjøres filen direkte (`node sign-constitution.mjs ...`)? Sammenligner FYSISKE stier (`realpathSync`): `import.meta.url` er prosent-kodet (mellomrom -> `%20`) og peker på målet av en symlink,
 * mens `process.argv[1]` er stien slik den ble gitt - en tekstsammenligning (`file://${argv[1]}`) var derfor ALLTID usann for en sti med mellomrom eller via en symlink, og verktøyet gjorde da
 * ingenting og ga exit 0 (en «klar»-melding som aldri ble sjekket, en signering som aldri skjedde).
 */
export function isDirectRun(argv1, metaUrl) {
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 2; }
}
