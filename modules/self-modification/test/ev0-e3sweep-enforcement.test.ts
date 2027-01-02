import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_PATH_PATTERNS, PROTECTED_DIRECTORY_NAMES, PROTECTED_DIRECTORY_ROOTS, REQUIRED_PROTECTED_DIRECTORY_PROBES, REQUIRED_PROTECTED_PROBES, ZERO_REVIEW_ALLOWLIST,
  buildConstitution, classifySelfModification, protectionKey, type ConstitutionManifest
} from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";
import { PINS, STAGES, sha } from "./ev0-floors.ts";

/**
 * WP-E3SWEEP (FØR eierens signering): siste gjennomgang av beskyttede stier. Håndhevingskilder (godkjenning/step-up, autorisasjon og eier-/tenantporter, nødbrems og frys, utgiftsgrenser, autonomifullmakt, publisering og
 * tilbakekalling i ekspertregisteret, evalueringsdom som styrer endring, sikkerhetsnivå, innholdskontroll, sletting og gjenoppretting, utrullingsporter) er E3 i BEGGE lag (hardkodede mønstre OG signert manifest), på samme
 * tre former som WP-E3PP (`ev0-e3pp-enforcement.test.ts`):
 *   - Kataloger der HELE treet er håndheving: rot-forankret mønster, katalogsonde og `prefix`-regel. En NY fil i katalogen er E3 uten ny sonde og uten ny konstitusjonsversjon (blokk A).
 *   - Navnefamilier i `apps/api/src/` (`<prefiks>*`): forankret mønster og `prefix`-regel. En NY fil i familien er E3 uten videre (blokk B).
 *   - Enkeltfiler i blandede mapper: eget mønster og `exact`-regel; søsken er vanlig kode (blokk C).
 *   - Navneregler (`basename`/`suffix`) for frys-skanneren og vaktene i systemmodulen, som kode ikke kan navngi med sti (blokk E).
 *   - Kjede 13 (`CHAIN`): håndhevingsfilene pakkene som ble flettet inn etter sveipen la til eller utvidet, og vaktene for ledningen deres. Navngitte filer, SIST (blokk C).
 * Alt nytt står SIST, etter gulvet fra WP-E3PP (blokk D). Fasiten her er skrevet uavhengig av koden: en regel som fjernes, eller en fil som faller ut, gjør testen rød. Ren logikk (ingen DB).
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

/** Gulvet før WP-E3SWEEP = tippen etter WP-E3PP. */
const FLOOR = STAGES.e3pp;

const api = (...names: string[]): string[] => names.map((n) => `apps/api/src/${n}.ts`);
const contracts = (...names: string[]): string[] => names.map((n) => `packages/contracts/src/${n}.ts`);
const tg = (...names: string[]): string[] => names.map((n) => `modules/tool-gateway/src/${n}.ts`);
const fin = (...names: string[]): string[] => names.map((n) => `modules/finance/src/${n}.ts`);

/** Kataloger, i den rekkefølgen de står SIST i mønstre, katalogsonder og manifest. Andre kolonne: representative fil-sonder (tom: pakkenavnet kan ikke stå som streng i produksjonskode, katalogsonden bærer regelen). */
const DIRS: ReadonlyArray<readonly [dir: string, probes: readonly string[]]> = [
  // Ekspertregisteret: publisering, tilbakekalling, evalueringsdom, faglig godkjenning og oppslagets omfangsgrenser.
  ["modules/expert-registry", []],
  // Evalueringslaben: dom og budsjett som styrer om en endring går videre.
  ["modules/eval-lab", ["modules/eval-lab/src/judge.ts"]],
  ["modules/evolution-radar", ["modules/evolution-radar/src/verify.ts"]],
  // Leverandørkjedeportene (installasjonsskript, låsegraf, proveniens og risiko).
  ["ops/supply", ["ops/supply/risk.ts"]],
  ["modules/telephony", ["modules/telephony/src/emergency.ts"]],
  // Sikkerhetsnivå pr. virksomhet: gulv, heving og eierens endringer.
  ["modules/empire-runtime", ["modules/empire-runtime/src/store.ts"]],
  ["modules/learning", ["modules/learning/src/projector.ts"]],
  ["modules/knowledge-gap", ["modules/knowledge-gap/src/service.ts"]],
  // Vaktregistrene systemvaktene leser (unntak, flytliste, porter og sveip).
  ["config/system", ["config/system/gates.json"]],
  // Connector-manifestene: klasse, idempotens og drift mot registeret. En ny manifestfil er også E3.
  ["modules/connector-sdk/src/manifests", ["modules/connector-sdk/src/manifests/index.ts"]],
  // Operatørskriptene (utrulling, innrulling, hemmeligheter og tilkoblinger) med testene deres.
  ["ops/nas", ["ops/nas/release.sh"]]
];

/** Navnefamilier, i den rekkefølgen reglene står i manifestet (etter katalogene), med dagens filer. */
const FAMILIES: ReadonlyArray<{ readonly prefix: string; readonly files: readonly string[] }> = [
  { prefix: "apps/api/src/empire-", files: api("empire-catalog", "empire-routes", "empire-tier-cli", "empire-tier-main", "empire-tier-service", "empire-wiring") },
  { prefix: "apps/api/src/eval-lab", files: api("eval-lab-wiring", "eval-lab") },
  { prefix: "apps/api/src/evolution-radar", files: api("evolution-radar-wiring", "evolution-radar") },
  { prefix: "apps/api/src/experience-ledger-", files: api("experience-ledger-cli", "experience-ledger-main", "experience-ledger-routes", "experience-ledger-wiring") },
  { prefix: "apps/api/src/expert-", files: api("expert-lookup-wiring", "expert-registry-cli", "expert-registry-io", "expert-registry-main", "expert-registry-wiring", "expert-verification") },
  { prefix: "apps/api/src/release-", files: api("release-cli", "release-main", "release-signals", "release-view") },
  { prefix: "apps/api/src/slo-", files: api("slo-extended-source", "slo-source") }
];

/** Enkeltfiler, i den rekkefølgen reglene står i manifestet (etter familiene). */
const EXACT: readonly string[] = [
  // Kobling for frys, utrullingssignaler, penger og telefoni, og eierens ruter med egne eier-/step-up-krav.
  ...api(
    "connector-freeze", "evolution-source", "finance-actions", "finance-owner-wiring", "identity-profile-routes", "knowledge-gap-routes", "situation-signal-routes", "telephony-wiring", "tool-ledger-routes", "vision-routes"
  ),
  // Autonomifullmakten og tjenestemålene utrullingsporten leser; selvmodellens vurdering av personlig innhold.
  "modules/executive/src/service.ts",
  ...["definitions", "evaluate", "extended", "index", "report"].map((n) => `modules/executive/src/slo/${n}.ts`),
  "modules/executive/src/self-model/render.ts",
  // Kunnskapspakkene: verifikasjon, injeksjonskontroll, bruksregler, eksport og tilbakekalling.
  ...["caveats", "export-filter", "freshness", "injection-review", "injection-scanner", "recall", "router", "verification"].map((n) => `modules/expertise/src/${n}.ts`),
  // Utgiftstak, eieravgrensning og beløp.
  ...fin("owner-scope", "spend-cap", "wallester-amount"),
  // Kallstedene som henter hos leverandørene utenom verktøyporten og spør eierens frys (finans-sveipene og avstemmingen).
  ...fin("neonomics-sweep", "reconciliation", "reconciliation-sweep", "stripe-sweep", "vipps-sweep", "wallester-sweep"),
  "modules/business/src/references.ts", "modules/consent/src/merge-group.ts", "modules/incidents/src/cloud-execution.ts", "modules/situations/src/domain-name.ts", "modules/tasks/src/task-service.ts",
  // Slette- og gjenopprettingssperrene.
  "modules/core/src/db/database-registration.ts", "modules/core/src/services/erasure-fence.ts",
  // Verktøylaget: eierstopp og frys, step-up, uavklart utfall, ubetrodd innhold, godkjenningsflate og eiersynlighet.
  ...tg("auth-step", "crm-merge-tools", "daily-brief", "expert-transport", "freeze-coverage", "memory-transport", "nested-outcome", "owner-stop", "pasted-content"),
  ...contracts("change-freeze", "evolution-radar"),
  // Adgangsporten for finjustering.
  "ops/acceptance/finetune-admission-cli.mjs", "ops/acceptance/finetune-admission.d.mts", "ops/acceptance/finetune-admission.mjs",
  // Definisjonsfilene som fastsetter klassen (C/D) og eierkravet for verktøyhandlinger, pakkenes barrel-filer og transporten for dynamisk oppdagede verktøy.
  "apps/api/src/run-rate.ts", "modules/governance/src/index.ts", "modules/governance/src/transport.ts", "modules/growth/src/experiments/experiment-tools.ts", "modules/growth/src/experiments/index.ts",
  "modules/situations/src/signals-transport.ts", "modules/tool-gateway/src/mcp-zapier-transport.ts",
  // Connector-katalogen som gir sikkerhetsnivå-gulvet pr. virksomhet (klassen pr. connector).
  "modules/connector-sdk/src/derive.ts", "modules/connector-sdk/src/index.ts", "modules/connector-sdk/src/production-definitions.ts",
  // Koblingsvaktene (testfiler) og støttefilene som bestemmer hva de sjekker.
  ...[
    "secfix29-read-egress-guard", "secfix32-delegation-and-wiring", "secfix32-idempotent-claims", "wpautonomy1-wiring", "wpev4-eval-wiring", "wpex0b-expert-registry-wiring", "wpex1-expert-lookup-wiring",
    "wpjx6a-identity-authority", "wpjx6a-owner-stop-parity", "wpjx7a-knowledge-gap-wiring", "wpsecfix35-freeze-coverage"
  ].map((n) => `apps/api/test/${n}.test.ts`),
  "apps/api/test/support/class-c-universe.ts", "apps/api/test/support/wpt1-production-definitions.ts",
  // Modellrådgiveren (råd om modell; leverandøren velges av ruteren) og samtykkehåndhevingen.
  "modules/model-gateway/src/routing-advisor.ts", "modules/consent/src/enforcement-service.ts",
  // Kontrollsenterets visninger som holder tilbake begrenset finansinnhold.
  ...api("control-center/ai", "control-center/operations", "control-center/security"),
  // Nettlesergatewayen (isolert surfing), redigering før logg, supporttransporten og signaturkontrollen for produktbruksdata.
  "apps/browser-gateway/src/browser-engine.ts", "apps/browser-gateway/src/server.ts", "modules/incidents/src/redact.ts", "modules/support/src/transport.ts", "modules/business/src/product-usage-sources.ts",
  // Godkjenningssigneringen på eierens enheter (signeren og skjermene som velger hva som signeres).
  "apps/mobile/Sources/JarvisKit/JarvisClient.swift", "apps/mobile/Sources/JarvisWatch/WatchApp.swift", "apps/mobile/Sources/JarvisiOS/JarvisApp.swift",
  // Akseptanseporten for NAS-installasjonen.
  "ops/acceptance/nas-ua0-gate.sh",
  // Vaktene for nødbrems, step-up, stopp før utsendelse og manifestkontrollen, og hjelperne vaktene leser.
  ...["secfix4-worker-register-guard", "wpsecfix20-confirmation-approval", "secfix6-route-auth-register", "wps1-stepup-gate-wiring", "wpg2-apple-dav-routes", "wpg4-signals-wiring", "wpe3sweep-manifest-invariants-wiring"]
    .map((n) => `apps/api/test/${n}.test.ts`),
  "modules/tasks/test/secfix4-drain-gate.test.ts",
  ...["stepup-gate-ast", "grant-client", "h0-db", "scripted-pool"].map((n) => `apps/api/test/support/${n}.ts`),
  "modules/core/test/support/wpmc3-fix1-db.ts", "modules/tool-gateway/test/support/fake-dav-server.ts"
];

/** Filer manifestet alt dekket (navneregelen `-guard.ts`), som de hardkodede mønstrene nå også dekker (lagene skal være like strenge). Ingen egen manifestregel. */
const LAYER_ALIGNED: readonly string[] = ["modules/core/test/support/sink-guard.ts", "modules/tool-gateway/test/support/drive-url-guard.ts"];

/** Navneregler for frys-skanneren og vaktene i systemmodulen (koden kan ikke navngi den med sti): sondene er syntetiske; de virkelige filene finnes og prøves i blokk E. */
const NAME_RULES: ReadonlyArray<{ readonly rule: ConstitutionManifest["protected_paths"][number]; readonly probe: string }> = [
  { rule: { kind: "basename", value: "frozen.ts" }, probe: "name-rule/frozen.ts" },
  { rule: { kind: "suffix", value: ".guard.test.ts" }, probe: "name-rule/sample.guard.test.ts" }
];

/**
 * Kjede 13: WP-WIRE1a (koblingshull) og WP-CI1b (erfaringsrettelser) ble flettet inn etter sveipen. Håndhevingsfilene de la til eller utvidet, og vaktene som feller en ledning i vanlig kode som kobler dem bort.
 */
const CHAIN: readonly string[] = [
  // Eierens rettelse av en erfaring: produsenten (én hendelse per utfall, aktør, kun lukkede felter).
  "apps/api/src/experience-correction.ts",
  // Autoritet-senteret: finans holdt tilbake for skymodeller, og policy-journalen (lukkede felter, kun i eierens HTTP-svar).
  ...api("control-center/authority", "control-center/policy-journal"),
  // Minne-eksporten: JSON-byggeren (helse-isolasjon og hemmelighetsredigering) og den inerte Markdown-visningen (lagret tekst tolkes aldri av den som leser filen).
  "modules/memory/src/export-json.ts", "modules/memory/src/export-markdown.ts",
  // Vaktene for ledningen rundt journalen: HTTP-merket settes kun ett sted, og den ekte `main.ts` gir aldri en skymodell journalen eller finanstilstanden.
  "apps/api/test/wpwire1a-policy-journal-model-flight.test.ts", "apps/api/test/wpwire1a-policy-journal.test.ts"
];
/** Alle navngitte filer (blokk C): sveipens enkeltfiler og kjedens. */
const NAMED: readonly string[] = [...EXACT, ...CHAIN];

/** Manifestets nye regler, i rekkefølge: kataloger (`prefix`), familier (`prefix`), enkeltfiler (`exact`), navneregler, kjedens enkeltfiler (`exact`). */
const NEW_RULES: readonly Rule[] = [
  ...DIRS.map(([dir]): Rule => ({ kind: "prefix", value: `${dir}/` })),
  ...FAMILIES.map(({ prefix }): Rule => ({ kind: "prefix", value: prefix })),
  ...EXACT.map((value): Rule => ({ kind: "exact", value })),
  ...NAME_RULES.map(({ rule }) => rule),
  ...CHAIN.map((value): Rule => ({ kind: "exact", value }))
];
/** Nye fil-sonder i rekkefølge: katalogenes representative filer, familienes filer, enkeltfilene, de lag-like filene, navnereglenes syntetiske sonder og kjedens filer. */
const NEW_PROBES: readonly string[] = [
  ...DIRS.flatMap(([, probes]) => probes), ...FAMILIES.flatMap(({ files }) => files), ...EXACT, ...LAYER_ALIGNED, ...NAME_RULES.map(({ probe }) => probe), ...CHAIN
];
/** Enkeltfil-reglene i manifestet: sveipens (etter katalogene og familiene) og kjedens (helt SIST). */
const namedRules = (): Rule[] => {
  const from = DIRS.length + FAMILIES.length;
  return [...NEW_RULES.slice(from, from + EXACT.length), ...NEW_RULES.slice(-CHAIN.length)];
};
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

describe("B: navnefamilier i apps/api/src", () => {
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

  it("B4: nære navn er vanlig kode (E2): annet navneledd foran, undermappe, kortere navn og samme navn i en annen mappe", () => {
    for (const { prefix } of FAMILIES) {
      const dir = parentOf(prefix);
      const base = nameOf(prefix);
      for (const p of [`${dir}/x-${base}a.ts`, `${dir}/sub/${base}a.ts`, `${dir}/${base.slice(0, -1)}.ts`, `zz/${prefix}a.ts`]) asE2(p);
    }
  });
});

describe("C: navngitte filer i blandede mapper", () => {
  it("C1: hver fil finnes, er en sonde, er E3 av mønstrene ALENE og av manifestet ALENE, i alle skrivemåter", () => {
    expect(new Set(NAMED).size).toBe(NAMED.length);
    const from = DIRS.length + FAMILIES.length;
    expect(manifest().protected_paths.slice(FLOOR.rules + from, FLOOR.rules + from + EXACT.length)).toEqual(NEW_RULES.slice(from, from + EXACT.length));
    expect(manifest().protected_paths.slice(-CHAIN.length)).toEqual(NEW_RULES.slice(-CHAIN.length));
    for (const file of NAMED) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v);
    }
  });

  it("C2: fjernes regelen for en fil, avvises manifestet med akkurat den filen i feilen", () => {
    for (const rule of namedRules()) {
      expect(() => buildConstitution(without(rule)), rule.value).toThrow(`constitution_weakened:unprotected:${rule.value}`);
    }
  });

  it("C3: nære navn er vanlig kode (E2): sikkerhetskopi, annet navneledd foran, ekstra navneledd og samme filnavn i en annen mappe", () => {
    for (const file of NAMED) {
      const dir = file.includes("/") ? `${parentOf(file)}/` : "";
      for (const p of [`${file}.bak`, `${dir}x-${nameOf(file)}`, file.replace(/\.(ts|mts|mjs|js|sh|swift)$/, "-extra.$1"), `zz/${file}`]) asE2(p);
    }
  });
});

/** Alle filer under kodekatalogene (uten avhengigheter og byggeutdata), for navnereglene. */
const codeFiles = (dir: string): string[] =>
  readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).flatMap((e) => {
    if (["node_modules", "dist", "build", "coverage", ".next", ".turbo"].includes(e.name)) return [];
    return e.isDirectory() ? codeFiles(`${dir}/${e.name}`) : [`${dir}/${e.name}`];
  });

describe("E: navneregler for skanneren og vaktene, og lik strenghet i begge lag", () => {
  const all = ["apps", "modules", "packages", "ops"].flatMap(codeFiles);
  const scanners = all.filter((f) => nameOf(f) === "frozen.ts");
  const guards = all.filter((f) => f.endsWith(".guard.test.ts"));

  it("E1: frys-skanneren og vaktene (de virkelige filene på disk) er E3 i begge lag via navnereglene, i alle skrivemåter", () => {
    expect(scanners).toHaveLength(1);
    expect(readFileSync(new URL(scanners[0]!, ROOT), "utf8")).toContain("scanFrozenSurface");
    expect(guards.length).toBeGreaterThanOrEqual(30);
    for (const file of [...scanners, ...guards]) {
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v);
    }
  });

  it("E2: en NY skanner- eller vaktfil med samme navn er E3 i hvilken som helst mappe; nære navn er vanlig kode (E2)", () => {
    for (const p of ["modules/x/src/frozen.ts", "apps/x/test/guard/new-thing.guard.test.ts", "a/b/c/other.guard.test.ts"]) for (const v of variants(p)) asE3(v);
    for (const p of [
      "modules/x/src/frozen-state.ts", "modules/x/src/unfrozen.ts", "modules/x/src/frozen.tsx", "apps/x/test/guard/new-thing.guard.test.mjs", "apps/x/test/guard/new-thing-guard.test.ts", "apps/x/test/guard/new-thing.guards.test.ts"
    ]) asE2(p);
  });

  it("E3: fjernes en navneregel, avvises manifestet med den syntetiske sonden i feilen", () => {
    for (const { rule, probe } of NAME_RULES) {
      expect(REQUIRED_PROTECTED_PROBES, probe).toContain(probe);
      expect(() => buildConstitution(without(rule)), rule.value).toThrow(`constitution_weakened:unprotected:${probe}`);
    }
  });

  it("E4: de to filene manifestet alt dekket er nå også dekket av de hardkodede mønstrene (ingen lag-avvik)", () => {
    for (const file of LAYER_ALIGNED) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
    }
  });

  it("E5: reglene og unntakskontrollen vaktene leser er BEVISST vanlig kode (E2): vaktenes egne negative kontroller (E3) fester oppførselen, og unntaksfilene ligger i `config/system` (E3)", () => {
    const harness = scanners[0]!.split("/").slice(0, 2).join("/");
    const support = all.filter((f) => f.startsWith(`${harness}/test/support/`) && /\/(waivers|unwired-rules|event-rules|table-rules|sweep-rules|gates-rules|flow-file-rules|route-waiver-rules|route-coverage|wiring-graph|sql-reads)\.ts$/.test(f));
    expect(support).toHaveLength(11);
    for (const file of support) asE2(file);
  });
});

describe("D: monotont gulv, ingen overbeskyttelse av E1 og ingen døde regler", () => {
  it("D1: alt fra fix-rundene og WP-E3PP står uendret FØRST (fil-sonder, katalog-sonder, rot-kataloger, mønstre og manifestregler, festet med sha256)", () => {
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, FLOOR.probes))).toBe(PINS.probes571);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, FLOOR.dirProbes))).toBe(PINS.dirProbes40);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, FLOOR.roots))).toBe(PINS.roots37);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, FLOOR.patterns))).toBe(PINS.patterns141);
    expect(sha(manifest().protected_paths.slice(0, FLOOR.rules))).toBe(PINS.rules496);
  });

  it("D2: det nye står SIST i fast rekkefølge, uten duplikater, og ingen annen regel eller sonde er lagt til", () => {
    expect(REQUIRED_PROTECTED_PROBES.slice(FLOOR.probes)).toEqual(NEW_PROBES);
    expect(new Set(REQUIRED_PROTECTED_PROBES).size).toBe(REQUIRED_PROTECTED_PROBES.length);
    expect(manifest().protected_paths.slice(FLOOR.rules)).toEqual(NEW_RULES);
    expect([...PROTECTED_DIRECTORY_NAMES]).toHaveLength(3);
  });

  it("D3: E1-stiene (det selvendring lovlig kan røre) er ubeskyttet av hver ny regel og mønster", () => {
    expect([...ZERO_REVIEW_ALLOWLIST]).toEqual(["config/charlie-personality.json"]);
    for (const path of ZERO_REVIEW_ALLOWLIST) {
      expect(byPatterns(path), path).toBe(false);
      for (const rule of NEW_RULES) expect(ruleCovers(rule, path), `${rule.kind}:${rule.value}`).toBe(false);
      expect(constitution.classify([path]), path).toBe("E1");
    }
  });

  it("D4: hvert nytt hardkodet mønster er nødvendig (minst én sonde dekkes av det alene) og er forankret; hver ny manifestregel er nødvendig (manifestet avvises uten den)", () => {
    const witnesses = [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES].map(protectionKey);
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(FLOOR.patterns)) {
      const others = FORBIDDEN_PATH_PATTERNS.filter((o) => o !== rx);
      expect(witnesses.filter((p) => rx.test(p) && !others.some((o) => o.test(p))).length, String(rx)).toBeGreaterThan(0);
      expect(rx.source.startsWith("^"), String(rx)).toBe(true);
      expect(rx.source.endsWith("$") || rx.source.endsWith("(\\/|$)"), String(rx)).toBe(true);
      expect(rx.flags, String(rx)).toBe("i");
    }
    for (const rule of NEW_RULES) expect(() => buildConstitution(without(rule)), `${rule.kind}:${rule.value}`).toThrow("constitution_weakened:unprotected:");
  });

  it("D5: BEVISST vanlig kode (E2) i denne gjennomgangen: koblingen, visningen, datalagrene, kallstedene for E3-porter, skallomslagene og akseptansekartet (se runbooken)", () => {
    for (const p of [
      // Ledning og lesefelt: identitetsprofilen og tilstedeværelsen mates aldri til policy.
      "apps/api/src/identity-presence-wiring.ts", "apps/api/src/identity-profile-store.ts", "apps/api/src/knowledge-gap-wiring.ts", "apps/api/src/diagnostic-index-wiring.ts",
      "apps/api/src/self-model-connectors.ts", "apps/api/src/personal-wiring.ts", "apps/api/src/situation-signals-wiring.ts",
      // Visning og rapport (Autoritet-senteret holder tilbake finans fra kjede 13 og er E3: se `CHAIN` over). Erfaringsflaten og minnesenteret viser bare; porten, step-up og utelukkelsene ligger i E3-filer.
      "apps/api/src/control-center/evolution.ts", "apps/api/src/owner-ui/surfaces/ledger.ts", "modules/executive/src/slo/drift.ts",
      "apps/api/src/owner-ui/surfaces/experience.ts", "apps/api/src/control-center/memory.ts",
      "modules/executive/src/self-model/capability-claims.ts", "modules/diagnostics/src/projector.ts",
      // Kallsteder for E3-porter og reversibel domenelogikk.
      "modules/business/src/merge.ts", "modules/finance/src/spend-service.ts", "modules/vision/src/service.ts",
      // Overgangstabellene for drift, produkt og salg (domenelogikk bak klasse C-adaptere, som selv er E3).
      "modules/operations/src/state-machine.ts", "modules/product/src/state-machine.ts", "modules/business/src/pipeline-service.ts",
      // Byggehjelperne for connector-manifestene (manifestene selv er E3) og rutefilen med fire klasselitteraler (generell ledning; porten, eierkravet og klassegulvet ligger i E3-filer).
      "modules/connector-sdk/src/builders.ts", "apps/api/src/server.ts",
      // Konfigurasjon som bare kan stramme inn gulvet i koden.
      "config/learning/finetune-admission.json",
      // Leses bare av tester og styrer ingenting.
      "config/learning/acceptance-map.json",
      // Skjema og CI-vakt for connector-manifestene (ikke manifestene selv).
      "modules/connector-sdk/src/manifest.ts", "modules/connector-sdk/src/guard.ts"
    ]) {
      expect(exists(p), `${p} finnes`).toBe(true);
      asE2(p);
    }
  });
});
