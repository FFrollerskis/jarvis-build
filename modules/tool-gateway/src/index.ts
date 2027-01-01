export * from "./gateway.ts";
export * from "./request-digest-gate.ts";
export * from "./idempotency-requirements.ts";
export * from "./ledger-reconcile.ts";
export * from "./ledger-reservation.ts";
export * from "./text-chunks.ts";
export * from "./call-signal.ts";
// WP-N1b (K1): modell-stemplet kontekst gjennom nøstede kall (AsyncLocalStorage); skopet SETTES kun av `ToolGateway.execute()` (importerer setteren direkte fra `./model-scope.ts`).
// FIX-4 (fiks-runde 1): KUN lesere og typer er offentlig API - setteren (`runWithModelScope`) eksporteres ALDRI herfra, så ingen annen modul kan vaske skopet (`{ cloud: false }`) inne i et skykall.
export { currentModelScope, currentServingModel, withholdFinanceFromCurrentModel } from "./model-scope.ts";
export type { ModelScope, ScopedServingModel } from "./model-scope.ts";
// WP-MC5b fiks-runde 1 (B-M1): ambient jobbklasse for vault v2 (samme mønster). KUN leseren, aktiveringen og typen er offentlig API - setterne (`runWithJobScope`, `runScheduledJob`) brukes kun av `ToolGateway.execute()` og `DailyScheduler.start` (importert direkte), så ingen annen modul kan sette en klasse.
export { activateScheduledJobScopes, currentJobScope, scheduledJobScopesActive } from "./job-scope.ts";
export type { JobScope } from "./job-scope.ts";
// WP-N1b (K2): felles byggeklosser for tilbakehold av finansAVLEDET innhold (nøytralt merke, finanskoblings-/credential-gjenkjenning, situasjonsdomene).
export * from "./finance-withheld.ts";
export * from "./transport-errors.ts";
// WP-SECFIX32: innlogging/token-henting før leverandørkallet (finansklientene har egne), og merket for at noe sendes.
export { LOGIN_TIMEOUT_REASON, authenticationStep } from "./auth-step.ts";
export { noteOutboundEffect } from "./nested-outcome.ts";
// WP-SECFIX12 (R4): gjenoppretting må kunne kjenne igjen et redigert øyeblikksbilde. Verdi-redigeringen av transporten er intern for gatewayen.
export { containsRedactionMarker } from "./credential-redaction.ts";
// WP-SECFIX12 (fiksrunde 1): hvilke handlinger som overskriver innhold (markør i parametrene avslås); brukes av vakttesten over alle registrerte handlinger.
export { REDACTION_WRITEBACK_REASON, overwritesExistingContent } from "./overwrite-actions.ts";
export * from "./policy-denied.ts";
export * from "./after-accepted-mutation.ts";
export * from "./class-d-pipeline.ts";
// WP-AUTH2a (JARVIS-014): deterministisk klasse C-behandling (preflight, før/etter-diff, rollback-plan, forsterket audit); modus AV = identisk med main.
// A-I6 (fiks-runde 1): KUN det kobling og adapterforfattere trenger er offentlig API. De generiske hjelperne (`canonicalJson`, `sanitizeEvidence`, `diffStates`, `evaluateExpectation`) er interne (andre pakker har egne
// `canonicalJson`, og `export *` ville gitt TS2308-kollisjoner); tester importerer dem direkte fra `./class-c-pipeline.ts`.
export {
  CLASS_C_AUDIT_MAX_CHARS,
  CLASS_C_OWNER_OVERRIDE_ACTIONS,
  CLASS_C_PIPELINE_FLAG,
  CLASS_C_READBACK_RETRY_DELAY_MS,
  CLASS_C_READ_TIMEOUT_MS,
  CLASS_C_SNAPSHOT_MAX_CHARS,
  CLASS_C_TOTAL_READ_BUDGET_MS,
  ClassCPipeline,
  ClassCRun,
  createClassCPipeline,
  isClassCOwnerOverride,
  isClassCReadAllowed,
  parseClassCMode,
  requestDigestOf,
  textFingerprint as classCTextFingerprint
} from "./class-c-pipeline.ts";
export type {
  ClassCAdapter,
  ClassCDiffEntry,
  ClassCExpectation,
  ClassCMode,
  ClassCMutation,
  ClassCPipelineOptions,
  ClassCPreflightResult,
  ClassCRead,
  ClassCReadFn,
  ClassCReadResult,
  ClassCReads,
  ClassCRollbackDraft,
  ClassCRollbackPlan,
  ClassCRollbackStep,
  ClassCRunExtras,
  ClassCSnapshot,
  ClassCVerdict,
  ClassCVerifyResult,
  ClassCViolation
} from "./class-c-pipeline.ts";
// WP-AUTH2b fiksrunde 1 (B-F2): nøklet avtrykk (HMAC, per-prosess-nøkkel) for personopplysninger med lav entropi i klasse C-bevis. Nøkkelen eksporteres aldri.
export { classCKeyedFingerprint, createClassCKeyedFingerprinter } from "./class-c-fingerprint.ts";
export type { ClassCKeyedFingerprint, ClassCKeyedFingerprinter } from "./class-c-fingerprint.ts";
export * from "./class-c-adapters.ts";
export * from "./class-c-coverage.ts";
export * from "./class-c-extension-tools.ts";
export * from "./finance-class-d.ts";
export * from "./freeze-coverage.ts";
export * from "./integrations.ts";
export * from "./home-assistant.ts";
export * from "./home-assistant-transport.ts";
export * from "./oauth-refresh.ts";
export * from "./oauth-client-config.ts";
export * from "./daily-brief.ts";
export * from "./live-transports.ts";
export * from "./docker-transport.ts";
export * from "./docker-target-policy.ts";
export * from "./gce-transport.ts";
export * from "./gce-target-policy.ts";
export * from "./cloudflare-target-policy.ts";
export * from "./cloudflare-transport.ts";
export * from "./cloudflare-tools.ts";
export * from "./postgres-ops-target-policy.ts";
export * from "./postgres-ops-transport.ts";
export * from "./postgres-ops-tools.ts";
export * from "./control-target-http.ts";
export * from "./vendor-text.ts";
export * from "./langfuse-transport.ts";
export * from "./langfuse-tools.ts";
export * from "./infisical-transport.ts";
export * from "./infisical-tools.ts";
export * from "./infisical-platform-provider.ts";
// WP-MC5b (HF3 MC-5 del b): tenant-sidens hvelv-leser (lokator, miljø- og scope-bundet) og universal-auth-identitet per scope (DORMANT bak JARVIS_MC_VAULT_V2).
export * from "./infisical-org-vault.ts";
export * from "./cloud-control-tools.ts";
// WP-JX4b: duplikatkandidater og reversibel sammenslåing/oppdeling (registreres kun med JARVIS_CRM_IMPORT=on).
export * from "./crm-merge-tools.ts";
export * from "./mcp-zapier-transport.ts";
export * from "./browser-transport.ts";
export * from "./github-rate-limit-controller.ts";
export * from "./github-repo-lock.ts";
export * from "./github-sandbox-guard.ts";
export * from "./github-app-auth.ts";
export * from "./github-token-provider.ts";
export * from "./scheduler.ts";
export * from "./scheduler-health.ts";
export * from "./mesh-bridge.ts";
export * from "./model-tool-surface.ts";
export * from "./chat-read-tier.ts";
export * from "./chat-act-tier.ts";
export * from "./external-text-fields.ts";
export * from "./reviewed-internal-reads.ts";
export * from "./chat-delegate-tier.ts";
export * from "./council-proposal-gate.ts";
export * from "./tool-catalog.ts";
export * from "./tool-failure.ts";
export * from "./memory-transport.ts";
export * from "./knowledge-transport.ts";
// WP-EX1: lese-verktøyene over ekspertregisteret (strukturell port, koblet i apps/api).
export * from "./expert-transport.ts";
export * from "./connector-registry.ts";
// WP-SECFIX3 (L1): tilbakekalling gjelder hele konnektorens refs (gatewayen), og leserne i api/worker er revokasjonsbevisste.
export * from "./credential-groups.ts";
export * from "./owner-stop.ts";
export * from "./revocation-aware-secrets.ts";
export * from "./per-org-credentials.ts";
export * from "./connector-health-sweep.ts";
export * from "./owner-stated-memory.ts";
// WP-SECFIX29: lesekall som sender tekst ut til en tredjepart (klassifisering og eierens-ord-regelen).
export * from "./read-egress.ts";
// WP-SECFIX30: innlimt innhold er ikke eierens egne ord.
export * from "./pasted-content.ts";
export * from "./tool-manifest.ts";
// WP-G4b K1 (D-484): bindbarhet til autonom ACT som egenskap per verktøydefinisjon (default-deny).
export * from "./autonomy-bindable.ts";
export * from "./turn-context.ts";
export * from "./url-safety.ts";
// WP-MC6a (K4): brokoblingen til tilkoblingsregisteret (porten `ConnectionGate` selv eies av `@jarvis/core`, så kun funksjonen og inndatatypen er offentlig API her).
export { connectionDenial } from "./connection-gate.ts";
export type { ConnectionDenialInput } from "./connection-gate.ts";
// WP-G2 (D-464): personlig-domenet (dormant bak JARVIS_PERSONAL_*-flagg).
export * from "./personal/index.ts";
