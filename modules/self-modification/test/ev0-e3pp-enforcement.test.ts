import { existsSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_PATH_PATTERNS, PROTECTED_DIRECTORY_NAMES, PROTECTED_DIRECTORY_ROOTS, REQUIRED_PROTECTED_DIRECTORY_PROBES, REQUIRED_PROTECTED_PROBES, ZERO_REVIEW_ALLOWLIST,
  buildConstitution, classifySelfModification, protectionKey, type ConstitutionManifest
} from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";
import { PINS, STAGES, sha } from "./ev0-floors.ts";

/**
 * WP-E3PP (FØR eierens signering): håndhevingskilder og -konfigurasjon som kom med `main` etter fix-runde 5 er E3 i BEGGE lag (hardkodede mønstre OG signert manifest).
 *   - Kataloger der HELE treet er håndheving: rot-forankret mønster, katalogsonde og `prefix`-regel. En NY fil i katalogen er E3 uten ny sonde og uten ny konstitusjonsversjon (blokk A).
 *   - Navnefamilier i blandede mapper (`<mappe>/<prefiks>*`): forankret mønster og `prefix`-regel. En NY fil i familien er E3 uten videre (blokk B).
 *   - Enkeltfiler i blandede mapper: eget mønster og `exact`-regel; søsken er vanlig kode (blokk C).
 * Alt nytt står SIST (monotont gulv, festet i blokk D). Fasiten her er skrevet uavhengig av koden: en regel som fjernes, eller en fil som faller ut, gjør testen rød. Ren logikk (ingen DB).
 */
const ROOT = new URL("../../../", import.meta.url);
const manifest = (): ConstitutionManifest => checkedInManifest() as unknown as ConstitutionManifest;
const constitution = buildConstitution(manifest());
type Rule = ConstitutionManifest["protected_paths"][number];
/** Dekker regelen stien? Samme semantikk som konstitusjonen, skrevet på nytt her så testen ikke deler en feil med koden. */
const ruleCovers = (r: Rule, probe: string): boolean => {
  const key = protectionKey(probe);
  const v = protectionKey(r.value);
  if (r.kind === "prefix") return key.startsWith(v) || (v.endsWith("/") && key === v.slice(0, -1));
  return r.kind === "exact" ? key === v : r.kind === "suffix" ? key.endsWith(v) : key === v || key.endsWith(`/${v}`);
};
const byPatterns = (p: string): boolean => FORBIDDEN_PATH_PATTERNS.some((rx) => rx.test(protectionKey(p)));
const byManifest = (p: string): boolean => manifest().protected_paths.some((r) => ruleCovers(r, p));
const variants = (p: string): string[] => [
  p, p.toUpperCase(), `./${p}`, p.replace(/\//g, "\\"), p.replace(/\//g, "//"), `${p}.`, `${p} `, p.replace("/", "/./"), p.replace(/\//g, String.fromCodePoint(0xff0f))
];
const asE3 = (p: string): void => {
  expect(classifySelfModification([p]), `legacy ${JSON.stringify(p)}`).toBe("forbidden");
  expect(constitution.classify([p]), `E ${JSON.stringify(p)}`).toBe("E3");
};
const asE2 = (p: string): void => {
  expect(byPatterns(p), `mønstre alene: ${p}`).toBe(false);
  expect(byManifest(p), `manifest alene: ${p}`).toBe(false);
  expect(classifySelfModification([p]), `legacy ${p}`).toBe("requires_approval");
  expect(constitution.classify([p]), `E ${p}`).toBe("E2");
};
const exists = (p: string): boolean => existsSync(new URL(p, ROOT));
const parentOf = (p: string): string => p.slice(0, p.lastIndexOf("/"));
const nameOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
/** Alle filer på disk under en katalog (uten `node_modules`), med repo-relative stier. */
const filesUnder = (dir: string): string[] =>
  readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).flatMap((e) => (e.name === "node_modules" ? [] : e.isDirectory() ? filesUnder(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));

/** Gulvet før WP-E3PP = tippen etter fix-runde 5. WP-E3PPs egne tillegg slutter ved `STAGES.e3pp`; det som ligger etter, er fra senere gjennomganger (`ev0-e3sweep-enforcement.test.ts`). */
const FLOOR = STAGES.fix5;
const TIP = STAGES.e3pp;

const api = (...names: string[]): string[] => names.map((n) => `apps/api/src/${n}.ts`);
const svc = (...names: string[]): string[] => names.map((n) => `modules/core/src/services/${n}.ts`);
const contracts = (...names: string[]): string[] => names.map((n) => `packages/contracts/src/${n}.ts`);
const tg = (...names: string[]): string[] => names.map((n) => `modules/tool-gateway/src/${n}.ts`);
const fin = (...names: string[]): string[] => names.map((n) => `modules/finance/src/${n}.ts`);

/** Kataloger, i den rekkefølgen de står SIST i mønstre, katalogsonder og manifest. Andre kolonne: representative fil-sonder (tom: pakkenavnet kan ikke stå som streng i produksjonskode, katalogsonden bærer regelen). */
const DIRS: ReadonlyArray<readonly [dir: string, probes: readonly string[]]> = [
  ["config/security", ["config/security/kill-switch-routes.json"]],
  ["config/ci", ["config/ci/gates.json"]],
  ["ops/ci", ["ops/ci/run-gates.mjs"]],
  ["ops/evolution", ["ops/evolution/dependency-check.ts"]],
  ["config/continuity", ["config/continuity/activation.json"]],
  ["modules/core/src/connections", ["modules/core/src/connections/gate.ts"]],
  ["modules/core/src/vault-v2", ["modules/core/src/vault-v2/store.ts"]],
  ["modules/core/src/security-events", ["modules/core/src/security-events/recorder.ts"]],
  ["modules/core/src/isolation", ["modules/core/src/isolation/object-claims.ts"]],
  ["modules/core/src/org-runtime", ["modules/core/src/org-runtime/decision.ts"]],
  ["modules/outcome-ledger", []],
  ["modules/capability-registry", []],
  // WP-MC13b (flettet inn i samme pakke): hash-kjeden over revisjonsradene.
  ["modules/core/src/audit-chain", ["modules/core/src/audit-chain/verify.ts"]],
  // Kompletthetsgjennomgangen: slettingen (irreversibel) og koden CI-porten for programindeksen kjører.
  ["modules/erasure/src", ["modules/erasure/src/erasure-service.ts"]],
  ["packages/contracts/src/program", ["packages/contracts/src/program/gates.ts"]],
  // Skrivesiden mot annonse- og søkeplattformene: mål-autorisasjon, finans-nødbryter for budsjettøkninger, validering og journal.
  ["modules/growth/src/write", ["modules/growth/src/write/tool-factory.ts"]],
  // WP-MC6b (flettet inn etter E3-PP, FØR signering): AI-grensens port og faktaleser.
  ["modules/core/src/ai-egress", ["modules/core/src/ai-egress/gate.ts"]]
];

/** Navnefamilier, i den rekkefølgen reglene står i manifestet (etter katalogene), med dagens filer. */
const FAMILIES: ReadonlyArray<{ readonly prefix: string; readonly files: readonly string[] }> = [
  { prefix: "apps/api/src/authority-", files: api("authority-policy-cli", "authority-policy-io", "authority-policy-main", "authority-v2-wiring") },
  { prefix: "apps/api/src/cloud-", files: api("cloud-knowledge-screen", "cloud-tool-screen") },
  { prefix: "apps/api/src/company-lock-", files: api("company-lock-cli", "company-lock-main", "company-lock-wiring") },
  { prefix: "apps/api/src/connections-", files: api("connections-catalog", "connections-cli", "connections-main", "connections-sinks", "connections-wiring") },
  { prefix: "apps/api/src/device-trust-", files: api("device-trust-cli", "device-trust-main", "device-trust-wiring") },
  { prefix: "apps/api/src/finance-budget-", files: api("finance-budget-cli", "finance-budget-main") },
  { prefix: "apps/api/src/guard-", files: api("guard-modes", "guard-switches") },
  { prefix: "apps/api/src/memory-data", files: api("memory-data-routes", "memory-data") },
  { prefix: "apps/api/src/org-session", files: api("org-session-routes", "org-sessions-wiring") },
  { prefix: "apps/api/src/outcome-ledger-", files: api("outcome-ledger-projector", "outcome-ledger-wiring") },
  { prefix: "apps/api/src/recovery-", files: api("recovery-cli", "recovery-main", "recovery-routes", "recovery-wiring") },
  { prefix: "apps/api/src/sanitized-export-", files: api("sanitized-export-cli", "sanitized-export-main") },
  { prefix: "apps/api/src/security-", files: api("security-alert-channel", "security-channel-selftest-cli", "security-channel-selftest-main", "security-gateway-wiring", "security-request-identity") },
  { prefix: "apps/api/src/vault-", files: api("vault-refs-cli", "vault-refs-main", "vault-v2-wiring") },
  { prefix: "modules/core/src/services/recovery-", files: svc("recovery-admin-service", "recovery-approver-facts", "recovery-contact-service", "recovery-notifier", "recovery-service") },
  { prefix: "modules/core/src/services/company-lock-", files: svc("company-lock-admin-service", "company-lock-service") },
  {
    prefix: "packages/contracts/src/device-proof",
    files: ["packages/contracts/src/device-proof-message.d.ts", "packages/contracts/src/device-proof-message.js", "packages/contracts/src/device-proof.ts"]
  },
  { prefix: "packages/contracts/src/recovery", files: contracts("recovery-approval", "recovery") },
  { prefix: "modules/finance/src/org-budget", files: fin("org-budget-admin", "org-budget-gate", "org-budget-store", "org-budget") },
  { prefix: "modules/tool-gateway/src/credential-", files: tg("credential-groups", "credential-redaction") },
  {
    prefix: "modules/tasks/src/job-",
    files: ["change-scan.ts", "clean-repo.ts", "container-spec.d.mts", "container-spec.mjs", "container.ts", "content.ts", "env-scan.ts", "model-relay.ts", "output-guard.ts", "sensitivity.ts"].map((s) => `modules/tasks/src/job-${s}`)
  },
  { prefix: "apps/api/src/platform-secrets-", files: api("platform-secrets-cli", "platform-secrets-main", "platform-secrets-runtime") },
  // WP-MC6b: AI-grensens ledning, eierruten (kun deny), tale-autorisasjonen og eier-CLI-en (verifisering og policy).
  { prefix: "apps/api/src/ai-egress-", files: api("ai-egress-cli", "ai-egress-main", "ai-egress-route", "ai-egress-voice", "ai-egress-wiring") }
];
/** Navn med `egress` dekkes i alle `src/`-mapper av det generelle egress-mønsteret fra før: naboer med samme ledd er E3 med vilje (B4 og C3). */
const EGRESS_NAMED: ReadonlySet<string> = new Set(["apps/api/src/ai-egress-", "packages/contracts/src/ai-egress.ts", "apps/voice-gateway/src/speech-egress.ts", "modules/tool-gateway/src/read-egress.ts"]);

/** Enkeltfiler, i den rekkefølgen reglene står i manifestet (etter familiene). */
const EXACT: readonly string[] = [
  ...api("finance-org-wiring", "history-levels", "job-model-relay", "kill-switch-brake", "local-model-endpoints", "mc-security-events", "memory-ingest", "owner-control-targets", "provider-pause", "task-effect", "watchdog-alert-sink"),
  ...svc("device-posture-service", "device-trust-service", "org-session-service", "authority-v2-store", "approval-prompt-ledger", "bound-call-detail", "card-keys", "display-text", "second-device-verifier", "succession-service"),
  ...contracts("approval-v2", "authority-v2", "capability-registry", "company-lock", "connections", "device-trust", "finance-org", "guard-switch", "learning-events", "learning-phases", "org-runtime", "org-session", "outcome-ledger", "second-device", "security-event", "succession", "task-family", "vault-v2"),
  "modules/knowledge/src/sensitivity.ts", "modules/knowledge/src/retriever.ts", "modules/knowledge/src/claim-service.ts",
  "modules/memory/src/retriever.ts", "modules/memory/src/memory-writer.ts", "modules/memory/src/owner-support.ts", "modules/memory/src/resensitize-sweep.ts",
  "modules/model-gateway/src/health-debt-patterns.ts",
  ...tg("external-text-fields", "reviewed-internal-reads", "infisical-org-vault", "job-scope", "overwrite-actions", "per-org-credentials", "revocation-aware-secrets"),
  ...tg("class-c-adapter-status-machine", "class-c-adapter-vercel", "class-c-extension-tools", "class-c-fingerprint", "class-c-note"),
  "modules/agreements/src/class-c-adapter.ts", "modules/comms/src/class-c-adapter.ts", "modules/operations/src/class-c-adapter.ts", "modules/product/src/class-c-adapter.ts",
  "modules/business/src/class-c-adapter-open-loops.ts", "modules/business/src/class-c-adapter-pipeline.ts", "modules/growth/src/class-c-adapter-experiment.ts",
  "modules/model-gateway/src/job-relay.ts", "packages/provider-adapters/src/anthropic-relay.ts",
  "apps/voice-gateway/src/authority-monitor.ts", "apps/voice-gateway/src/echo-normalize.ts", "apps/voice-gateway/src/playback-clock.ts", "apps/web/device-key.js",
  "modules/context/src/family/service.ts", "modules/situations/src/external-trigger-caps.ts",
  "vitest.system.config.ts", "ops/acceptance/jx-activation.mjs",
  ...api("audit-chain-wiring", "audit-sink-ack-main"),
  // Kompletthetsgjennomgangen: hele filer der en håndhevingsavgjørelse tas. Modellagene, talekanalen og kontraktene deres.
  ...["router", "model-gateway", "capability-registry", "pricing"].map((n) => `modules/model-gateway/src/${n}.ts`),
  ...["types", "anthropic", "gemma", "gemini", "openai", "kimi", "hermes", "hermes-tools", "openai-compat-tools", "local-llm", "ollama", "tool-result-envelope"].map((n) => `packages/provider-adapters/src/${n}.ts`),
  "apps/voice-gateway/src/stt.ts", "apps/voice-gateway/src/tts.ts", "apps/voice-gateway/src/failover.ts",
  "packages/contracts/scripts/program-index.ts", ...contracts("speech", "github-repo"),
  // Verktøylaget: risikoklasser, taint og bekreftelse, finansinnhold, modellskop, sensur, utfall, GitHub og tokens, kritiske handlinger.
  ...tg("integrations", "mesh-bridge", "turn-context", "owner-stated-memory", "finance-withheld", "model-scope", "vendor-text", "transport-errors", "github-repo-lock"),
  ...tg("cloudflare-tools", "infisical-tools", "postgres-ops-tools", "home-assistant", "github-app-auth", "github-token-provider", "oauth-refresh", "personal/home-critical", "personal/car-critical"),
  // Situasjonsmotoren og penger.
  ...["service", "domain-pause", "signal-types", "advisory-lock", "transport", "assist"].map((n) => `modules/situations/src/${n}.ts`),
  ...fin("card-service", "service", "vendor-registry", "state-machine"),
  // Minne, familie, kunnskap og syn.
  ...["spaces", "extraction", "embedding", "summaries"].map((n) => `modules/memory/src/${n}.ts`),
  "modules/context/src/family/permissions.ts", "modules/context/src/family/types.ts",
  "modules/knowledge/src/knowledge-hits.ts", "modules/knowledge/src/entity-llm.ts", "modules/knowledge/src/ocr-provider.ts", "modules/vision/src/classifier.ts",
  // Utgående kommunikasjon, ledelsesverktøy, kodejobber og leietakerlisten.
  ...["funnel", "tools", "channels", "optout", "owner-actions", "webhooks/ingest"].map((n) => `modules/comms/src/${n}.ts`),
  "modules/executive/src/finance-withheld.ts", "modules/executive/src/transport.ts", "modules/executive/src/control-center/tools.ts",
  ...["coding", "git-auth", "host-job-runner"].map((n) => `modules/tasks/src/${n}.ts`), ...svc("tenant-catalog"),
  // API-pakken: samtalemotoren, jobbenes og delegeringens følsomhet, eieridentiteten og oppsettet.
  ...api("conversation", "chat-jobs", "executive", "owner", "seed"),
  // Andre runde av søket etter hele filer med håndheving.
  "modules/model-gateway/src/model-catalog.ts", "modules/model-gateway/src/council.ts",
  ...tg("call-signal", "control-target-http", "cloud-control-tools", "postgres-ops-transport", "infisical-transport"),
  "modules/knowledge/src/claim-verification.ts", "modules/memory/src/profile.ts",
  "modules/consent/src/service.ts", "modules/consent/src/types.ts",
  "modules/support/src/email-ingress.ts", ...svc("erasure-ledger"),
  "modules/tasks/src/process-exec.ts", "modules/comms/src/config.ts",
  ...api("personal-dav", "vision-runtime"),
  // Private ruters eier-/step-up-regler, kilderettigheter, gjenopprettingsstrategiene og den låste regresjonssuiten.
  ...api("personal-routes", "personal-finance-read"), "modules/expertise/src/rights.ts", "modules/incidents/src/recovery.ts", ...api("golden-suite"),
  // Barrels som re-eksporterer E3-filer (en ny eksportlinje kan erstatte en kontroll; `ev0-barrel-invariant.test.ts` beregner kravet).
  ...["agreements", "business", "comms", "consent"].map((m) => `modules/${m}/src/index.ts`),
  "modules/context/src/family/index.ts", "modules/context/src/index.ts", "modules/conversation-graph/src/index.ts", "modules/core/src/index.ts",
  "modules/core/src/testing/index.ts", "modules/executive/src/control-center/index.ts", "modules/executive/src/index.ts", "modules/executive/src/self-model/index.ts",
  "modules/expert-registry/src/expertise-adapter.ts", "modules/expert-registry/src/index.ts", "modules/expert-registry/src/writer.ts",
  "modules/expertise/src/index.ts", "modules/expertise/src/injection-port.ts",
  ...["finance", "growth", "incidents", "knowledge", "memory", "model-gateway", "operations", "product", "situations", "support", "tasks", "tool-gateway"].map((m) => `modules/${m}/src/index.ts`),
  "modules/tool-gateway/src/personal/index.ts", "modules/vision/src/index.ts", "packages/contracts/src/index.ts", "packages/provider-adapters/src/index.ts",
  // Det som kjører før alt annet i hver prosess, og koblingsvaktene i testene (med registerhjelperen en av dem leser).
  "packages/contracts/src/env.ts", "apps/api/src/normalize-env.ts", "apps/voice-gateway/src/normalize-env.ts",
  ...["wpf1-review-source-guards", "secfix6-registry-guard", "wpsecfix8-root-parity", "wpmc7-startup-wiring", "secfix4-register-guard", "e1-review-m3-owner-gate"].map((n) => `apps/api/test/${n}.test.ts`),
  "apps/api/test/support/production-registry.ts",
  // Verdier E3-filene henter fra andre filer: flagg, klassifisering, identitet, tid, mottakere, redigering, kjeding, beløp og samtykkevalg.
  ...api("tool-turn-route", "vision-flags", "chat-candidates"), "apps/voice-gateway/src/debug-audio-dump.ts",
  ...svc("context-builder", "fast-router", "message-store"), "modules/core/scripts/lib/package-manager-resolve.ts",
  "modules/business/src/business-event-sync.ts", "modules/business/src/credential.ts",
  ...["adapters", "contacts", "holidays", "store", "transport", "webhooks/parsers"].map((n) => `modules/comms/src/${n}.ts`),
  "modules/conversation-graph/src/normalize.ts", "modules/growth/src/state-machine.ts", "modules/agreements/src/state-machine.ts",
  "modules/incidents/src/cloudflare-recovery.ts", "modules/incidents/src/infra-execution.ts", "modules/memory/src/vectors.ts",
  ...["authority-keys", "canonical", "evidence", "pack-schema", "primitives", "provenance", "scope"].map((n) => `modules/expertise/src/${n}.ts`),
  ...["council-limiter", "mesh-verification", "tool-honesty", "council-proposal", "override-parser"].map((n) => `modules/model-gateway/src/${n}.ts`),
  "modules/situations/src/types.ts", "modules/tasks/src/pr-publisher.ts",
  ...tg("after-accepted-mutation", "connector-registry", "knowledge-transport", "langfuse-tools", "live-transports", "oauth-client-config", "thrown-text", "personal/car-adapter", "personal/flags"),
  ...contracts("model", "owner-config", "job"),
  "ops/acceptance/record-gate-evidence.mjs", "ops/acceptance/record-gate-evidence.d.mts", "ops/acceptance/record-evidence.mjs",
  // Kontrollsentrenes porter, penger (beløp, transporter, svarvalidering, tilstander) og kamera.
  ...api("control-center/register", "control-center/shared", "control-center/integration"), "modules/executive/src/control-center/registry.ts",
  ...fin("ore", "http", "fiken-transport", "neonomics-transport", "stripe-transport", "vipps-transport", "wallester-transport", "fiken-oauth", "provider-response", "types", "banking-types", "card-types"),
  ...["capture", "cameras", "labels", "pipeline", "snapshots", "storage", "sweep", "embeddings", "ha-source"].map((n) => `modules/vision/src/${n}.ts`),
  // WP-MC6b og WP-MC9 (flettet inn etter E3-PP): AI-grensens avgjørelse og tale-porten, org-runtimens oppstartskobling og skriveporten, og koblingsvaktene for portene (med registeret og hjelperne de leser).
  "packages/contracts/src/ai-egress.ts", "apps/voice-gateway/src/speech-egress.ts", "apps/api/src/org-runtime-wiring.ts", "modules/core/src/services/org-direct-write.ts",
  ...["wpmc6b-ai-callsites", "wpmc9-startup-wiring", "wpmc9-guards", "wpmc9d-direct-writers"].map((n) => `apps/api/test/${n}.test.ts`),
  "apps/api/test/support/org-direct-writers.ts", "apps/api/test/support/org-runtime-ast.ts", "apps/api/test/support/route-auth-ast.ts",
  "apps/voice-gateway/test/wpmc6b-voice-egress.test.ts",
  // Skriveporten på oppgaveinnsending (koblingsvakten) og gateway-harnesset talevakten leser.
  "apps/api/test/wpmc2-fix1-tasks-gate.test.ts", "apps/voice-gateway/test/wpv2-harness.ts",
  // Sporet for skrivinger: sperren etter et uavklart utfall og når den slippes.
  "modules/tool-gateway/src/ledger-trail.ts",
  // WP-SECFIX29: porten for lesekall med tekst til en tredjepart i en tur med ubetrodd innhold.
  ...tg("read-egress")
];

/** Navnene i `EXACT` som også ligger under en katalog en senere gjennomgang gjorde E3 (strammere); deres egne regler og mønstre står uendret (monotont gulv). */
const LATER_DIRECTORY = "modules/expert-registry";
const ALSO_UNDER_LATER_DIRECTORY: ReadonlySet<string> = new Set(EXACT.filter((p) => p.startsWith(`${LATER_DIRECTORY}/`)));

/** Alle nivåer: pakkekatalogene (rot-`node_modules/` i manifestet; mønsteret treffer også nestede). */
const ANY_DEPTH: ReadonlyArray<{ readonly rule: Rule; readonly probe: string; readonly nested: readonly string[] }> = [
  { rule: { kind: "prefix", value: "node_modules/" }, probe: "node_modules/.modules.yaml", nested: ["apps/api/src/node_modules/@jarvis/policy/index.js", "modules/core/node_modules/x/y.js"] }
];

/** Manifestets nye regler, i rekkefølge: kataloger (`prefix`), familier (`prefix`), enkeltfiler (`exact`; CI-konfigfilen i roten er `basename` som de andre gate-konfigene), alle nivåer. */
const NEW_RULES: readonly Rule[] = [
  ...DIRS.map(([dir]): Rule => ({ kind: "prefix", value: `${dir}/` })),
  ...FAMILIES.map(({ prefix }): Rule => ({ kind: "prefix", value: prefix })),
  ...EXACT.map((value): Rule => ({ kind: value === "vitest.system.config.ts" ? "basename" : "exact", value })),
  ...ANY_DEPTH.map(({ rule }) => rule)
];
/** Disse to familiefilene var sonder fra før (fix2); de står ikke en gang til. */
const ALREADY_PROBES: readonly string[] = ["modules/tasks/src/job-container-spec.mjs", "modules/tasks/src/job-container.ts"];
/** Nye fil-sonder i rekkefølge: katalogenes representative filer, familienes filer, enkeltfilene, alle nivåer. */
const NEW_PROBES: readonly string[] = [
  ...DIRS.flatMap(([, probes]) => probes),
  ...FAMILIES.flatMap(({ files }) => files),
  ...EXACT,
  ...ANY_DEPTH.map(({ probe }) => probe)
].filter((p) => !ALREADY_PROBES.includes(p));
/** Stier der et mønster er ALENE om å dekke (ingen sonde kan vise det): familiene som sondene og de eldre mønstrene allerede dekker, men ikke for alle endelser. */
const PATTERN_ONLY: readonly string[] = [
  "modules/core/src/services/secret-scan.v2.json", "modules/model-gateway/src/claude-budget_x/deep.ts", "apps/api/src/autonomy-x.json",
  "modules/situations/src/autonomy-x/deep.ts", "apps/browser-gateway/src/egress-x.cjs"
];
const without = (rule: Rule): ConstitutionManifest => {
  const m = manifest();
  m.protected_paths = m.protected_paths.filter((r) => !(r.kind === rule.kind && r.value === rule.value));
  return m;
};

describe("A: kataloger der hele treet er håndheving", () => {
  const FORMS = (dir: string): string[] => [dir, `${dir}/`, `${dir}/zz-new-file.ts`, `${dir}/test/zz-new.test.ts`, `${dir}/a/b/c.json`, `${dir}/package.json`, `${dir}/README.md`];

  it("A1: hver katalog finnes, står SIST blant rot-katalogene og katalogsondene, og manifestet har en egen `prefix`-regel", () => {
    const dirs = DIRS.map(([dir]) => dir);
    expect([...PROTECTED_DIRECTORY_ROOTS].slice(FLOOR.roots, TIP.roots)).toEqual(dirs);
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(FLOOR.dirProbes, TIP.dirProbes)).toEqual(dirs);
    expect(manifest().protected_paths.slice(FLOOR.rules, FLOOR.rules + dirs.length)).toEqual(NEW_RULES.slice(0, dirs.length));
    for (const [dir, probes] of DIRS) {
      expect(statSync(new URL(`${dir}/`, ROOT)).isDirectory(), dir).toBe(true);
      for (const probe of probes) expect(exists(probe), probe).toBe(true);
    }
  });

  it("A2: katalogen selv, en NY fil, testfil, dypt tre, package.json og dokument er E3 i begge lag, i alle skrivemåter", () => {
    for (const [dir] of DIRS) {
      for (const form of FORMS(dir)) for (const v of variants(form)) asE3(v);
    }
  });

  it("A3: hver fil som finnes på disk under katalogene er E3 (en ny fil kan ikke komme til uten beskyttelse)", () => {
    for (const [dir] of DIRS) {
      const files = filesUnder(dir);
      expect(files.length, dir).toBeGreaterThan(0);
      for (const file of files) asE3(file);
    }
  });

  it("A4: fjernes katalogregelen, avvises manifestet med katalogen (eller en fil i den) i feilen", () => {
    for (const [dir] of DIRS) {
      expect(() => buildConstitution(without({ kind: "prefix", value: `${dir}/` })), dir).toThrow(`constitution_weakened:unprotected:${dir}`);
    }
  });

  it("A5: nære navn er vanlig kode (E2): søsken med samme prefiks og samme mappe under en annen forelder", () => {
    for (const [dir] of DIRS) for (const p of [`${dir}-x/a.ts`, `${dir}x/a.ts`, `${dir}_old/a.ts`, `zz/${dir}/a.ts`]) asE2(p);
  });
});

describe("B: navnefamilier i blandede mapper", () => {
  const added = (prefix: string): string => `${prefix}${prefix.endsWith("-") ? "" : "-"}zz-new.ts`;

  it("B1: hver familie har en `prefix`-regel; dagens filer finnes, er sonder og er E3 i begge lag (i alle skrivemåter); alt annet på disk med samme prefiks er også E3", () => {
    expect(manifest().protected_paths.slice(FLOOR.rules + DIRS.length, FLOOR.rules + DIRS.length + FAMILIES.length)).toEqual(NEW_RULES.slice(DIRS.length, DIRS.length + FAMILIES.length));
    for (const { prefix, files } of FAMILIES) {
      for (const file of files) {
        expect(exists(file), `${file} finnes`).toBe(true);
        expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
        expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
        expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
        for (const v of variants(file)) asE3(v);
      }
      const onDisk = readdirSync(new URL(`${parentOf(prefix)}/`, ROOT), { withFileTypes: true }).filter((e) => e.isFile() && e.name.startsWith(nameOf(prefix)));
      expect(onDisk.length, prefix).toBeGreaterThanOrEqual(files.length);
      for (const e of onDisk) asE3(`${parentOf(prefix)}/${e.name}`);
    }
  });

  it("B2: en NY fil i familien er E3 i begge lag uten ny sonde", () => {
    for (const { prefix } of FAMILIES) for (const v of variants(added(prefix))) asE3(v);
  });

  it("B3: fjernes familieregelen, avvises manifestet (en av familiens filer faller ut)", () => {
    for (const { prefix } of FAMILIES) {
      expect(() => buildConstitution(without({ kind: "prefix", value: prefix })), prefix).toThrow(`constitution_weakened:unprotected:${prefix}`);
    }
  });

  it("B4: nære navn er vanlig kode (E2): annet navneledd foran, undermappe, annen mappe og kortere navn", () => {
    for (const { prefix } of FAMILIES) {
      const dir = parentOf(prefix);
      const base = nameOf(prefix);
      const near = [`${dir}/x-${base}a.ts`, `${dir}/sub/${base}a.ts`, `${dir}/${base.slice(0, -1)}.ts`];
      if (EGRESS_NAMED.has(prefix)) {
        // Familieregelen gjelder kun sin egen mappe og sitt prefiks; det generelle egress-mønsteret tar naboene.
        for (const p of near) {
          expect(byManifest(p), `manifest alene: ${p}`).toBe(false);
          asE3(p);
        }
        asE2(`zz/${prefix}a.ts`);
      } else for (const p of [...near, `zz/${prefix}a.ts`]) asE2(p);
    }
  });
});

describe("C: navngitte filer i blandede mapper", () => {
  it("C1: hver fil finnes, er en sonde, er E3 av mønstrene ALENE og av manifestet ALENE, i alle skrivemåter", () => {
    expect(new Set(EXACT).size).toBe(EXACT.length);
    const from = DIRS.length + FAMILIES.length;
    expect(manifest().protected_paths.slice(FLOOR.rules + from, FLOOR.rules + from + EXACT.length)).toEqual(NEW_RULES.slice(from, from + EXACT.length));
    for (const file of EXACT) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v);
    }
  });

  it("C2: fjernes regelen for en fil, avvises manifestet med akkurat den filen i feilen (unntatt filer en senere katalogregel også dekker)", () => {
    for (const rule of NEW_RULES.slice(DIRS.length + FAMILIES.length, DIRS.length + FAMILIES.length + EXACT.length)) {
      if (ALSO_UNDER_LATER_DIRECTORY.has(rule.value)) expect(() => buildConstitution(without(rule)), rule.value).not.toThrow();
      else expect(() => buildConstitution(without(rule)), rule.value).toThrow(`constitution_weakened:unprotected:${rule.value}`);
    }
  });

  it("C3: nære navn er vanlig kode (E2): sikkerhetskopi, annet navneledd foran, ekstra navneledd og samme filnavn i en annen mappe", () => {
    // Revisjonsfilenavn dekkes av det generelle revisjonsmønsteret fra før: nærliggende navn med samme ledd er E3 med vilje (bare `exact`-regelen i manifestet gjelder det nøyaktige navnet).
    const auditNamed = new Set(api("audit-chain-wiring", "audit-sink-ack-main"));
    for (const file of EXACT) {
      // Filene under en senere katalogregel har ingen vanlige naboer lenger: sikkerhetskopien ligger også i katalogen.
      if (ALSO_UNDER_LATER_DIRECTORY.has(file)) {
        asE3(`${file}.bak`);
        continue;
      }
      const dir = file.includes("/") ? `${parentOf(file)}/` : "";
      const near = [`${file}.bak`];
      const x = `${dir}x-${nameOf(file)}`;
      const namedByGeneric = auditNamed.has(file) || EGRESS_NAMED.has(file);
      if (namedByGeneric) {
        expect(byManifest(x), `manifest alene: ${x}`).toBe(false);
        asE3(x);
      } else near.push(x);
      // `class-c-*` i tool-gateway er en flat familie fra før (fix4): et ekstra navneledd ligger fortsatt i familien.
      if (!namedByGeneric && (!nameOf(file).startsWith("class-c-") || !file.startsWith("modules/tool-gateway/"))) near.push(file.replace(/\.(ts|mts|mjs|js)$/, "-extra.$1"));
      // gate-konfigen i roten er `basename` (alle nivåer), de andre gjelder kun sin mappe
      if (file !== "vitest.system.config.ts") near.push(`zz/${file}`);
      for (const p of near) asE2(p);
    }
  });
});

describe("D: monotont gulv, ingen overbeskyttelse av E1 og ingen døde regler", () => {
  it("D1: alt fra fix-runde 1-5 står uendret FØRST (fil-sonder, katalog-sonder, rot-kataloger, mønstre og manifestregler, festet med sha256)", () => {
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes))).toBe(PINS.probes167);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, FLOOR.dirProbes))).toBe(PINS.dirProbes23);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, FLOOR.roots))).toBe(PINS.roots20);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, FLOOR.patterns))).toBe(PINS.patterns67);
    expect(sha(manifest().protected_paths.slice(0, FLOOR.rules))).toBe(PINS.rules142);
  });

  it("D2: det WP-E3PP la til, står etter fix-rundene i fast rekkefølge, uten duplikater, og ingen annen regel eller sonde er lagt inn blant dem", () => {
    expect(REQUIRED_PROTECTED_PROBES.slice(FLOOR.probes, TIP.probes)).toEqual(NEW_PROBES);
    expect(new Set(REQUIRED_PROTECTED_PROBES).size).toBe(REQUIRED_PROTECTED_PROBES.length);
    for (const p of ALREADY_PROBES) expect(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes), p).toContain(p);
    expect(manifest().protected_paths.slice(FLOOR.rules, TIP.rules)).toEqual(NEW_RULES);
    expect([...PROTECTED_DIRECTORY_NAMES]).toHaveLength(3);
  });

  it("D3: E1-stiene (det selvendring lovlig kan røre) er ubeskyttet av hver ny regel og mønster; en ny regel over dem avvises (`e1_path_is_protected`)", () => {
    expect([...ZERO_REVIEW_ALLOWLIST]).toEqual(["config/charlie-personality.json"]);
    for (const path of ZERO_REVIEW_ALLOWLIST) {
      expect(byPatterns(path), path).toBe(false);
      for (const rule of NEW_RULES) expect(ruleCovers(rule, path), `${rule.kind}:${rule.value}`).toBe(false);
      expect(constitution.classify([path]), path).toBe("E1");
    }
    for (const rule of [{ kind: "prefix", value: "config/" }, { kind: "exact", value: "config/charlie-personality.json" }] as const) {
      const m = manifest();
      m.protected_paths = [...m.protected_paths, rule];
      expect(() => buildConstitution(m), `${rule.kind}:${rule.value}`).toThrow("e1_path_is_protected:config/charlie-personality.json");
    }
  });

  it("D4: hvert nytt hardkodet mønster er nødvendig (minst én sonde dekkes av det alene) og er forankret; hver ny manifestregel er nødvendig (manifestet avvises uten den)", () => {
    const probes = [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES].map(protectionKey);
    const witnesses = [...probes, ...PATTERN_ONLY.map(protectionKey)];
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns, TIP.patterns)) {
      const others = FORBIDDEN_PATH_PATTERNS.filter((o) => o !== rx);
      expect(witnesses.filter((p) => rx.test(p) && !others.some((o) => o.test(p))).length, String(rx)).toBeGreaterThan(0);
      expect(rx.source.startsWith("^") || rx.source.startsWith("(^|\\/)"), String(rx)).toBe(true);
      expect(rx.source.endsWith("$") || rx.source.endsWith("(\\/|$)"), String(rx)).toBe(true);
      expect(rx.flags, String(rx)).toBe("i");
    }
    for (const rule of NEW_RULES.filter((r) => !ALSO_UNDER_LATER_DIRECTORY.has(r.value))) {
      expect(() => buildConstitution(without(rule)), `${rule.kind}:${rule.value}`).toThrow("constitution_weakened:unprotected:");
    }
  });

  it("D5: BEVISST vanlig kode (E2): ledning, visning, hvilende register, domenelogikk som kaller en E3-port og tidligere utsatte filer (se runbooken)", () => {
    // Det senere gjennomganger gjør E3, festes i `ev0-e3sweep-enforcement.test.ts`.
    for (const p of [
      "apps/api/src/server.ts", "apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/web/index.html",
      "apps/voice-gateway/src/server.ts", "apps/voice-gateway/src/limits.ts",
      // (`modules/memory/src/export-json.ts` sto her som domenelogikk; den er selv håndhevingsstedet for helse-isolasjon og hemmelighetsredigering i eksporten og ble E3: se `ev0-e3sweep-enforcement.test.ts`.)
      "modules/knowledge/src/sync-state.ts", "modules/model-gateway/src/collaboration.ts", "modules/tool-gateway/src/personal/action-executor.ts",
      "modules/situations/src/subscriptions.ts", "modules/conversation-graph/src/service.ts",
      "apps/voice-gateway/src/session.ts", "apps/api/src/owner-ui/routes.ts", "apps/api/src/voice-gateway-hosts.ts", "modules/core/src/services/signal-drain.ts",
      "modules/core/src/services/session-service.ts", "packages/provider-adapters/src/scripted.ts",
      // Visnings- og avstemmingskode, spørretjenester og helsemerking ved siden av de beskyttede filene i samme mapper.
      // (`apps/api/src/control-center/security.ts` holder tilbake begrenset finansinnhold og ble E3: se `ev0-e3sweep-enforcement.test.ts`.)
      "apps/api/src/control-center/finance.ts", "modules/vision/src/service.ts",
      "modules/tool-gateway/src/policy-denied.ts",
      "ops/acceptance/test/skip-guard.mjs", "ops/acceptance/test/ci-skip-guard.mjs",
      // WP-MC6b/MC9: talens ledning (innpakningen festes av tale-vakten over), typen for talekonteksten, skriveportens kallsted i domenetjenesten, varsellevering, meldingstekst og operatørskriptet.
      "apps/voice-gateway/src/main.ts", "apps/voice-gateway/src/speech-context.ts", "modules/business/src/product-usage-service.ts",
      "apps/api/src/finance-alert-notifier.ts", "modules/tool-gateway/src/tool-failure.ts"
      // (operatørskriptene i `ops/nas/` sto her, men hele katalogen ble E3: se `ev0-e3sweep-enforcement.test.ts`.)
    ]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      asE2(p);
    }
  });
});

describe("E: alle nivåer", () => {
  it("E1: `node_modules` på alle nivåer er E3, og regelen for rot-katalogen står sist blant WP-E3PPs regler", () => {
    expect(manifest().protected_paths.slice(FLOOR.rules + DIRS.length + FAMILIES.length + EXACT.length, TIP.rules)).toEqual(ANY_DEPTH.map(({ rule }) => rule));
    for (const { rule, probe, nested } of ANY_DEPTH) {
      for (const p of [probe, ...nested]) for (const v of variants(p)) expect(classifySelfModification([v]), v).toBe("forbidden");
      // `node_modules/` i manifestet er rot-forankret; de nestede dekkes av mønsteret.
      expect(constitution.classify([probe]), probe).toBe("E3");
      expect(() => buildConstitution(without(rule)), rule.value).toThrow(`constitution_weakened:unprotected:${probe}`);
    }
    for (const p of ["apps/api/src/node_modules.ts", "apps/api/src/node_modules_old/a.js", "modules/core/xnode_modules/a.js"]) asE2(p);
  });
});

describe("F: familiene treffer hele prefikset i begge lag", () => {
  /** Alle `prefix`-regler uten avsluttende skråstrek, i hele manifestet (gulvet medregnet). */
  const families = manifest().protected_paths.filter((r) => r.kind === "prefix" && !r.value.endsWith("/")).map((r) => r.value);
  const variantsOf = (prefix: string): string[] => {
    const base = prefix.endsWith("-") ? `${prefix}zz` : prefix;
    return [`${base}.v2.ts`, `${base}_x.ts`, `${base}.json`, `${base}.tsx`, `${base}.cjs`, `${base}.d.mts`, `${base}/sub/deep.ts`, `${base}zz.ts`];
  };

  it("F1: en ny fil i en familie med en annen endelse, et annet navneledd eller i en undermappe er E3 av mønstrene ALENE og av manifestet ALENE", () => {
    expect(families.length).toBeGreaterThan(25);
    for (const prefix of families) {
      for (const p of variantsOf(prefix)) {
        expect(byPatterns(p), `mønstre alene: ${p}`).toBe(true);
        expect(byManifest(p), `manifest alene: ${p}`).toBe(true);
      }
    }
  });
});
