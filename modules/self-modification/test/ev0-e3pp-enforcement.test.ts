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

/** Gulvet før WP-E3PP = tippen etter fix-runde 5. */
const FLOOR = STAGES.fix5;

/** Kataloger, i den rekkefølgen de står SIST i mønstre, katalogsonder og manifest. Andre kolonne: representativ fil-sonde (`null`: pakkenavnet kan ikke stå som streng i produksjonskode, katalogsonden bærer regelen). */
const DIRS: ReadonlyArray<readonly [dir: string, probe: string | null]> = [
  ["config/security", "config/security/kill-switch-routes.json"],
  ["config/ci", "config/ci/gates.json"],
  ["ops/ci", "ops/ci/run-gates.mjs"],
  ["ops/evolution", "ops/evolution/dependency-check.ts"],
  ["config/continuity", "config/continuity/activation.json"],
  ["modules/core/src/connections", "modules/core/src/connections/gate.ts"],
  ["modules/core/src/vault-v2", "modules/core/src/vault-v2/store.ts"],
  ["modules/core/src/security-events", "modules/core/src/security-events/recorder.ts"],
  ["modules/core/src/isolation", "modules/core/src/isolation/object-claims.ts"],
  ["modules/core/src/org-runtime", "modules/core/src/org-runtime/decision.ts"],
  ["modules/outcome-ledger", null],
  ["modules/capability-registry", null],
  // WP-MC13b (flettet inn i samme pakke): hash-kjeden over revisjonsradene.
  ["modules/core/src/audit-chain", "modules/core/src/audit-chain/verify.ts"],
  // Kompletthetsgjennomgangen: slettingen (irreversibel) og koden CI-porten for programindeksen kjører.
  ["modules/erasure/src", "modules/erasure/src/erasure-service.ts"],
  ["packages/contracts/src/program", "packages/contracts/src/program/gates.ts"],
  // Skrivesiden mot annonse- og søkeplattformene: mål-autorisasjon, finans-nødbryter for budsjettøkninger, validering og journal.
  ["modules/growth/src/write", "modules/growth/src/write/tool-factory.ts"]
];

const api = (...names: string[]): string[] => names.map((n) => `apps/api/src/${n}.ts`);
const svc = (...names: string[]): string[] => names.map((n) => `modules/core/src/services/${n}.ts`);
const contracts = (...names: string[]): string[] => names.map((n) => `packages/contracts/src/${n}.ts`);
const tg = (...names: string[]): string[] => names.map((n) => `modules/tool-gateway/src/${n}.ts`);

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
  { prefix: "apps/api/src/security-", files: api("security-alert-channel", "security-channel-selftest-cli", "security-channel-selftest-main") },
  { prefix: "apps/api/src/vault-", files: api("vault-refs-cli", "vault-refs-main", "vault-v2-wiring") },
  { prefix: "modules/core/src/services/recovery-", files: svc("recovery-admin-service", "recovery-approver-facts", "recovery-contact-service", "recovery-notifier", "recovery-service") },
  { prefix: "modules/core/src/services/company-lock-", files: svc("company-lock-admin-service", "company-lock-service") },
  {
    prefix: "packages/contracts/src/device-proof",
    files: ["packages/contracts/src/device-proof-message.d.ts", "packages/contracts/src/device-proof-message.js", "packages/contracts/src/device-proof.ts"]
  },
  { prefix: "packages/contracts/src/recovery", files: contracts("recovery-approval", "recovery") },
  { prefix: "modules/finance/src/org-budget", files: ["admin", "gate", "store"].map((s) => `modules/finance/src/org-budget-${s}.ts`).concat("modules/finance/src/org-budget.ts") },
  { prefix: "modules/tool-gateway/src/credential-", files: tg("credential-groups", "credential-redaction") },
  {
    prefix: "modules/tasks/src/job-",
    files: ["change-scan.ts", "clean-repo.ts", "container-spec.d.mts", "container-spec.mjs", "container.ts", "content.ts", "env-scan.ts", "model-relay.ts", "output-guard.ts", "sensitivity.ts"].map((s) => `modules/tasks/src/job-${s}`)
  },
  { prefix: "apps/api/src/platform-secrets-", files: api("platform-secrets-cli", "platform-secrets-main", "platform-secrets-runtime") }
];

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
  ...["card-service", "service", "vendor-registry", "state-machine"].map((n) => `modules/finance/src/${n}.ts`),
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
  ...api("personal-routes", "personal-finance-read"), "modules/expertise/src/rights.ts", "modules/incidents/src/recovery.ts", ...api("golden-suite")
];

/** Manifestets nye regler, i rekkefølge: kataloger (`prefix`), familier (`prefix`), enkeltfiler (`exact`; CI-konfigfilen i roten er `basename` som de andre gate-konfigene). */
const NEW_RULES: readonly Rule[] = [
  ...DIRS.map(([dir]): Rule => ({ kind: "prefix", value: `${dir}/` })),
  ...FAMILIES.map(({ prefix }): Rule => ({ kind: "prefix", value: prefix })),
  ...EXACT.map((value): Rule => ({ kind: value === "vitest.system.config.ts" ? "basename" : "exact", value }))
];
/** Disse to familiefilene var sonder fra før (fix2); de står ikke en gang til. */
const ALREADY_PROBES: readonly string[] = ["modules/tasks/src/job-container-spec.mjs", "modules/tasks/src/job-container.ts"];
/** Nye fil-sonder i rekkefølge: katalogenes representative filer, familienes filer, enkeltfilene. */
const NEW_PROBES: readonly string[] = [
  ...DIRS.flatMap(([, probe]) => (probe === null ? [] : [probe])),
  ...FAMILIES.flatMap(({ files }) => files),
  ...EXACT
].filter((p) => !ALREADY_PROBES.includes(p));
const without = (rule: Rule): ConstitutionManifest => {
  const m = manifest();
  m.protected_paths = m.protected_paths.filter((r) => !(r.kind === rule.kind && r.value === rule.value));
  return m;
};

describe("A: kataloger der hele treet er håndheving", () => {
  const FORMS = (dir: string): string[] => [dir, `${dir}/`, `${dir}/zz-new-file.ts`, `${dir}/test/zz-new.test.ts`, `${dir}/a/b/c.json`, `${dir}/package.json`, `${dir}/README.md`];

  it("A1: hver katalog finnes, står SIST blant rot-katalogene og katalogsondene, og manifestet har en egen `prefix`-regel", () => {
    const dirs = DIRS.map(([dir]) => dir);
    expect([...PROTECTED_DIRECTORY_ROOTS].slice(FLOOR.roots)).toEqual(dirs);
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(FLOOR.dirProbes)).toEqual(dirs);
    expect(manifest().protected_paths.slice(FLOOR.rules, FLOOR.rules + dirs.length)).toEqual(NEW_RULES.slice(0, dirs.length));
    for (const [dir, probe] of DIRS) {
      expect(statSync(new URL(`${dir}/`, ROOT)).isDirectory(), dir).toBe(true);
      if (probe !== null) expect(exists(probe), probe).toBe(true);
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
      for (const p of [`${dir}/x-${base}a.ts`, `${dir}/sub/${base}a.ts`, `zz/${prefix}a.ts`, `${dir}/${base.slice(0, -1)}.ts`]) asE2(p);
    }
  });
});

describe("C: navngitte filer i blandede mapper", () => {
  it("C1: hver fil finnes, er en sonde, er E3 av mønstrene ALENE og av manifestet ALENE, i alle skrivemåter", () => {
    expect(new Set(EXACT).size).toBe(EXACT.length);
    expect(manifest().protected_paths.slice(FLOOR.rules + DIRS.length + FAMILIES.length)).toEqual(NEW_RULES.slice(DIRS.length + FAMILIES.length));
    for (const file of EXACT) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v);
    }
  });

  it("C2: fjernes regelen for en fil, avvises manifestet med akkurat den filen i feilen", () => {
    for (const rule of NEW_RULES.slice(DIRS.length + FAMILIES.length)) {
      expect(() => buildConstitution(without(rule)), rule.value).toThrow(`constitution_weakened:unprotected:${rule.value}`);
    }
  });

  it("C3: nære navn er vanlig kode (E2): sikkerhetskopi, annet navneledd foran, ekstra navneledd og samme filnavn i en annen mappe", () => {
    // Revisjonsfilenavn dekkes av det generelle revisjonsmønsteret fra før: nærliggende navn med samme ledd er E3 med vilje (bare `exact`-regelen i manifestet gjelder det nøyaktige navnet).
    const auditNamed = new Set(api("audit-chain-wiring", "audit-sink-ack-main"));
    for (const file of EXACT) {
      const dir = file.includes("/") ? `${parentOf(file)}/` : "";
      const near = [`${file}.bak`];
      const x = `${dir}x-${nameOf(file)}`;
      if (auditNamed.has(file)) {
        expect(byManifest(x), `manifest alene: ${x}`).toBe(false);
        asE3(x);
      } else near.push(x);
      // `class-c-*` i tool-gateway er en flat familie fra før (fix4): et ekstra navneledd ligger fortsatt i familien.
      if (!auditNamed.has(file) && (!nameOf(file).startsWith("class-c-") || !file.startsWith("modules/tool-gateway/"))) near.push(file.replace(/\.(ts|mjs|js)$/, "-extra.$1"));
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

  it("D2: det nye står SIST i fast rekkefølge, uten duplikater, og ingen annen regel eller sonde er lagt til", () => {
    expect(REQUIRED_PROTECTED_PROBES.slice(FLOOR.probes)).toEqual(NEW_PROBES);
    expect(new Set(REQUIRED_PROTECTED_PROBES).size).toBe(REQUIRED_PROTECTED_PROBES.length);
    for (const p of ALREADY_PROBES) expect(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes), p).toContain(p);
    expect(manifest().protected_paths.slice(FLOOR.rules)).toEqual(NEW_RULES);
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
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns)) {
      const others = FORBIDDEN_PATH_PATTERNS.filter((o) => o !== rx);
      expect(probes.filter((p) => rx.test(p) && !others.some((o) => o.test(p))).length, String(rx)).toBeGreaterThan(0);
      expect(rx.source.startsWith("^") || rx.source.startsWith("(^|\\/)"), String(rx)).toBe(true);
      expect(rx.source.endsWith("$") || rx.source.endsWith("(\\/|$)"), String(rx)).toBe(true);
      expect(rx.flags, String(rx)).toBe("i");
    }
    for (const rule of NEW_RULES) expect(() => buildConstitution(without(rule)), `${rule.kind}:${rule.value}`).toThrow("constitution_weakened:unprotected:");
  });

  it("D5: BEVISST vanlig kode (E2): ledning, visning, hvilende register, domenelogikk som kaller en E3-port og tidligere utsatte filer (se runbooken)", () => {
    for (const p of [
      "apps/api/src/server.ts", "apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/finance-actions.ts", "apps/web/index.html",
      "apps/voice-gateway/src/server.ts", "apps/voice-gateway/src/limits.ts", "modules/core/src/services/message-store.ts", "modules/tool-gateway/src/knowledge-transport.ts",
      "modules/expert-registry/src/service.ts", "modules/expert-registry/src/scope-resolver.ts", "modules/memory/src/export-json.ts", "modules/core/src/services/context-builder.ts",
      "modules/knowledge/src/sync-state.ts", "modules/model-gateway/src/collaboration.ts", "modules/executive/src/service.ts", "modules/tool-gateway/src/personal/action-executor.ts",
      "modules/situations/src/subscriptions.ts", "modules/conversation-graph/src/service.ts",
      "apps/voice-gateway/src/session.ts", "apps/api/src/owner-ui/routes.ts", "apps/api/src/voice-gateway-hosts.ts", "modules/core/src/services/signal-drain.ts",
      "modules/core/src/services/session-service.ts", "modules/tool-gateway/src/memory-transport.ts",
      // Transportene utfører handlinger som alt er godkjent; visning, datakatalog og oppsett avgjør ingen rettighet.
      "modules/tool-gateway/src/live-transports.ts", "modules/tool-gateway/src/connector-registry.ts", "apps/api/src/tool-turn-route.ts",
      "modules/tool-gateway/src/personal/flags.ts", "packages/contracts/src/job.ts", "packages/contracts/src/model.ts",
      "packages/provider-adapters/src/index.ts", "packages/provider-adapters/src/scripted.ts"
    ]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      asE2(p);
    }
  });
});
