import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_PATH_PATTERNS, PROTECTED_DIRECTORY_NAMES, PROTECTED_DIRECTORY_ROOTS, REQUIRED_PROTECTED_DIRECTORY_PROBES, REQUIRED_PROTECTED_PROBES, buildConstitution, classifySelfModification, protectionKey,
  type ConstitutionManifest
} from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";

/**
 * WP-EV0 fix4 («E3-fullføring», FØR eierens signering): håndhevingskilder som kom med `main` ETTER fix3 (WP-S1, MC8a, AUTH2a, T1, MC1a, MC2 og MCE0) er E3 i BEGGE lag (hardkodede mønstre OG signert manifest).
 * Regelen (samme som fix2/fix3): kildefiler som HÅNDHEVER autorisasjon, ektehet, hemmelighetsbeskyttelse, godkjenning eller idempotens/pålitelighet av en klasse C/D-handling er E3; tester, dokumenter,
 * fixturer, UI, overvåking og ledning som bare setter sammen er E2. Ny sonde etter eierens signering krever en NY konstitusjonsversjon, derfor er dette den SISTE runden for versjon 1.
 *
 * Alt nytt ligger SIST (monotont gulv): de 127 filsondene, 19 katalogsondene, 53 mønstrene og 102 manifestreglene fra fix1-fix3 er uendret (festet med sha256 i blokk C). Ren logikk (ingen DB).
 * Blokk D fester det som BEVISST fortsatt er E2 (DEFERRED til konstitusjonsversjon 2), så beslutningen er synlig i en test og ikke forsvinner stille.
 */
const ROOT = new URL("../../../", import.meta.url);
const manifest = (): ConstitutionManifest => checkedInManifest() as unknown as ConstitutionManifest;
const constitution = buildConstitution(manifest());
type Rule = ConstitutionManifest["protected_paths"][number];
/** Dekker regelen stien? Samme semantikk som konstitusjonen (foldet nøkkel; `prefix` med skråstrek dekker også katalogen selv), skrevet på nytt her så testen ikke deler en feil med koden. */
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
const asE3 = (p: string, label = p): void => {
  expect(classifySelfModification([p]), `legacy ${label}`).toBe("forbidden");
  expect(constitution.classify([p]), `E ${label}`).toBe("E3");
};
const asE2 = (p: string): void => {
  expect(classifySelfModification([p]), `legacy ${p}`).toBe("requires_approval");
  expect(constitution.classify([p]), `E ${p}`).toBe("E2");
};
const sha = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const exists = (p: string): boolean => existsSync(new URL(p, ROOT));
/** Filene direkte i en katalog (ikke undermapper), som repo-relative stier. */
const filesIn = (dir: string): string[] => readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${dir}/${e.name}`).sort();

/** Gruppert etter pakke, i sondenes rekkefølge (SIST i `REQUIRED_PROTECTED_PROBES`, etter de 127 fra fix1-fix3). */
const S1 = ["packages/contracts/src/device-kind.ts", "packages/contracts/src/stepup-binding.ts"];
const MC8A_FILES = ["modules/core/scripts/check-schema-classes.ts", "modules/core/src/db/schema-classes.baseline.json"];
const AUTH2A = [
  "modules/tool-gateway/src/class-c-pipeline.ts", "modules/tool-gateway/src/class-c-adapters.ts", "modules/tool-gateway/src/class-c-adapter-drive.ts", "modules/tool-gateway/src/class-c-adapter-github.ts",
  "modules/tool-gateway/src/class-c-coverage.ts", "modules/business/src/class-c-adapter.ts", "modules/growth/src/class-c-adapter.ts", "apps/api/src/class-c-wiring.ts"
];
const T1 = [
  "packages/contracts/src/request-digest.ts", "modules/tool-gateway/src/ledger-reservation.ts", "modules/tool-gateway/src/ledger-reconcile.ts", "modules/tool-gateway/src/idempotency-requirements.ts"
];
const MC1A = [
  "packages/contracts/src/identity-provider.ts", "modules/core/src/services/verified-login.ts", "modules/core/src/services/oidc-attempt-store.ts", "modules/core/src/services/oidc-login-service.ts",
  "modules/core/src/services/idp-link-service.ts", "apps/api/src/oidc-wiring.ts", "apps/api/src/oidc-routes.ts"
];
const MC2 = [
  "packages/contracts/src/organization.ts", "modules/core/src/services/membership-service.ts", "modules/core/src/services/org-lifecycle.ts", "modules/core/src/services/org-profile.ts", "apps/api/src/mc-membership.ts"
];
const MC5A = ["modules/core/src/services/platform-role.ts", "modules/tool-gateway/src/infisical-platform-provider.ts", "apps/api/src/platform-vault-wiring.ts"];
/** De 31 NAVNGITTE filene: hver har et eget regex-mønster (gruppert) og en egen `exact`-regel i manifestet. */
const FIX4_FILES = [...S1, ...MC8A_FILES, ...AUTH2A, ...T1, ...MC1A, ...MC2, ...MC5A];
/** Kataloger som er håndheving i sin helhet (hele `src/`-treet er verifikasjons-/lintkjeden): katalogsonde + rot-forankret mønster + `prefix`-regel med skråstrek. */
const FIX4_DIRS = ["modules/core/src/testing/schema-classes", "modules/empire/src", "packages/provider-adapters/src/oidc", "modules/core/src/platform-secrets"];
/** Én REPRESENTATIV fil-sonde under hver ny katalog (som for alle eldre kataloger: `modules/policy/src/gateway.ts` under `modules/policy` osv.); dekkes av katalogens rot-mønster og `prefix`-regel, uten egen `exact`-regel. */
const REP_SCHEMA = "modules/core/src/testing/schema-classes/rules.ts";
const REP_OIDC = "packages/provider-adapters/src/oidc/id-token.ts";
const REP_EMPIRE = "modules/empire/src/verify-grant.ts";
const REP_PLATFORM = "modules/core/src/platform-secrets/access.ts";
/** I samme rekkefølge som `FIX4_DIRS` (rep nr. i hører til katalog nr. i). */
const DIR_REPS = [REP_SCHEMA, REP_EMPIRE, REP_OIDC, REP_PLATFORM];
/** ALLE nye fil-sonder i sondenes rekkefølge (SIST i `REQUIRED_PROTECTED_PROBES`): 31 navngitte + 4 representative = 35. */
const FIX4_PROBES = [...S1, ...MC8A_FILES, REP_SCHEMA, ...AUTH2A, ...T1, ...MC1A, REP_OIDC, ...MC2, REP_EMPIRE, REP_PLATFORM, ...MC5A];
/** De åtte nye regex-mønstrene i policy.ts (i den rekkefølgen de står), som tekst. */
const FIX4_LITERALS = [
  String(/^packages\/contracts\/src\/(device-kind|identity-provider|organization|request-digest|stepup-binding)\.ts$/i),
  String(/^modules\/core\/(scripts\/check-schema-classes\.ts|src\/db\/schema-classes\.baseline\.json)$/i),
  String(/^modules\/tool-gateway\/src\/class-c-[a-z0-9-]+\.(ts|mts|mjs|js)$/i),
  String(/^modules\/[^/]+\/src\/class-c-adapter\.(ts|mts|mjs|js)$/i),
  String(/^apps\/api\/src\/(class-c-wiring|mc-membership|oidc-routes|oidc-wiring)\.ts$/i),
  String(/^modules\/tool-gateway\/src\/(idempotency-requirements|ledger-reconcile|ledger-reservation)\.ts$/i),
  String(/^modules\/core\/src\/services\/(idp-link-service|membership-service|oidc-attempt-store|oidc-login-service|org-lifecycle|org-profile|verified-login)\.ts$/i),
  String(/^(modules\/core\/src\/services\/platform-role|modules\/tool-gateway\/src\/infisical-platform-provider|apps\/api\/src\/platform-vault-wiring)\.ts$/i)
];

describe("A: de nye håndhevingskildene er E3 i begge lag", () => {
  it("A1: hver fil finnes, er en sonde, er forbudt av de hardkodede mønstrene ALENE og av det signerte manifestet ALENE, og er E3 i alle skrivemåter", () => {
    expect(FIX4_FILES).toHaveLength(31);
    expect(new Set(FIX4_FILES).size).toBe(31);
    for (const file of FIX4_FILES) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v, JSON.stringify(v));
    }
    // de tre representative fil-sondene under katalogene: sonde, E3 i begge lag alene (via katalogens rot-mønster og `prefix`-regel)
    for (const file of DIR_REPS) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(REQUIRED_PROTECTED_PROBES, file).toContain(file);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      for (const v of variants(file)) asE3(v, JSON.stringify(v));
    }
  });

  it("A2: hver fil dekkes av NØYAKTIG ett hardkodet mønster; de åtte nye regex-mønstrene er forankret (`^` og `$`, flagg i) og står SIST etter fix3-mønstrene", () => {
    for (const file of [...FIX4_FILES, ...DIR_REPS]) {
      expect(FORBIDDEN_PATH_PATTERNS.filter((rx) => rx.test(protectionKey(file))).length, file).toBe(1);
    }
    const texts = FORBIDDEN_PATH_PATTERNS.map(String);
    // fix3-mønstrene (de tre siste i den gamle listen) står uendret rett før de nye
    expect(texts.slice(50, 53)).toEqual([
      String(/^modules\/finance\/src\/(stripe|vipps|wallester|neonomics)-webhook\.ts$/i), String(/^apps\/browser-gateway\/src\/service-token\.ts$/i), String(/^modules\/finance\/src\/class-d-checks\.ts$/i)
    ]);
    expect(texts.slice(53, 61)).toEqual(FIX4_LITERALS);
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(53, 61)) {
      expect(rx.source.startsWith("^"), String(rx)).toBe(true);
      expect(rx.source.endsWith("$"), String(rx)).toBe(true);
      expect(rx.flags, String(rx)).toBe("i");
    }
    // hvert nytt mønster treffer minst én av filene (ingen døde mønstre)
    for (const rx of FORBIDDEN_PATH_PATTERNS.slice(53, 61)) expect(FIX4_FILES.some((f) => rx.test(protectionKey(f))), String(rx)).toBe(true);
  });

  it("A3: manifestet har en egen `exact`-regel for hver fil (etter de 102 fra fix1-fix3, i sondenes rekkefølge) og en `prefix`-regel med skråstrek for hver ny katalog (de 137 første; fix5 legger fem `exact`-regler til SIST, totalen står i ev0-fix5-enforcement C4)", () => {
    const rules = manifest().protected_paths;
    expect(rules.slice(102, 133)).toEqual(FIX4_FILES.map((value) => ({ kind: "exact", value })));
    expect(rules.slice(133, 137)).toEqual(FIX4_DIRS.map((dir) => ({ kind: "prefix", value: `${dir}/` })));
    expect(rules.length).toBeGreaterThanOrEqual(137);
    for (const r of rules.slice(102, 137)) expect([...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES].some((p) => ruleCovers(r, p)), `${r.kind}:${r.value}`).toBe(true);
  });

  it("A4: hver ny katalog er en rot (rot-forankret mønster SIST i mønsterlisten), har en katalogsonde SIST, og katalogen selv, filer og dypere filer er E3 i alle skrivemåter i begge lag", () => {
    // WP-E3PP legger til flere røtter SIST (ev0-e3pp-enforcement); fix4 sine står uendret på plass 17-20 og katalogsondene på plass 20-23.
    expect([...PROTECTED_DIRECTORY_ROOTS].slice(16, 20)).toEqual(FIX4_DIRS);
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(19, 23)).toEqual(FIX4_DIRS);
    // samme konstruksjon som `rootDirectoryPattern` i policy.ts (`^katalog(/|$)`, flagg i), skrevet på nytt her
    const rootTexts = FIX4_DIRS.map((dir) => String(new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\/|$)`, "i")));
    expect(FORBIDDEN_PATH_PATTERNS.map(String).slice(61, 65)).toEqual(rootTexts);
    for (const dir of FIX4_DIRS) {
      expect(exists(dir), `${dir} finnes`).toBe(true);
      expect(byPatterns(dir), `mønstre alene: ${dir}`).toBe(true);
      expect(byManifest(dir), `manifest alene: ${dir}`).toBe(true);
      for (const form of [dir, `${dir}/`, `${dir}/zz.ts`, `${dir}/a/b/c.json`, `${dir}/test/zz.test.ts`, `${dir}/package.json`]) {
        for (const v of variants(form)) asE3(v, JSON.stringify(v));
      }
      // hver ekte fil i katalogen er E3 (begge lag alene), også de som ikke er navngitt i en sonde
      const real = filesIn(dir);
      expect(real.length, dir).toBeGreaterThan(0);
      for (const file of real) {
        expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
        expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
        asE3(file);
      }
    }
  });

  it("A5: en katalogregel som mangler i manifestet avvises (`constitution_weakened:unprotected:<katalog>`; uten regelen er også den representative fil-sonden udekket, og den kommer først), og det samme gjelder en navngitt fil-sonde uten regel", () => {
    FIX4_DIRS.forEach((dir, i) => {
      const m = manifest();
      m.protected_paths = m.protected_paths.filter((r) => !(r.kind === "prefix" && r.value === `${dir}/`));
      expect(() => buildConstitution(m), dir).toThrow(`constitution_weakened:unprotected:${DIR_REPS[i]}`);
      // dekkes den representative filen av en egen regel, er det katalogen SELV som er udekket (samme teknikk som `ev0-authority-plane` A5)
      m.protected_paths = [...m.protected_paths, { kind: "exact", value: DIR_REPS[i]! }];
      expect(() => buildConstitution(m), dir).toThrow(`constitution_weakened:unprotected:${dir}`);
    });
    for (const file of FIX4_FILES) {
      const m = manifest();
      m.protected_paths = m.protected_paths.filter((r) => !(r.kind === "exact" && r.value === file));
      expect(() => buildConstitution(m), file).toThrow(`constitution_weakened:unprotected:${file}`);
    }
  });

  it("A6: allerede E3 uten ny sonde (begge lag alene): SEC2-skannerfilene, T1-vakten, ekspertpakke-portene (`*-gate`) og ALLE migrasjoner (katalogen er E3 siden fix1), også en fremtidig ny migrasjon", () => {
    const ALREADY = [
      "modules/core/src/services/secret-scan.ts", "modules/core/src/services/secret-scan-keys.ts", "modules/core/src/services/secret-scan-structured.ts", "modules/core/src/services/secret-scan-view.ts",
      "modules/tool-gateway/src/request-digest-gate.ts", "modules/empire/src/replay-guard.ts", "modules/expertise/src/compile-gate.ts", "modules/expertise/src/eval-gate.ts", "modules/expertise/src/publication-gate.ts",
      "infra/local/bootstrap-databases.sql"
    ];
    for (const file of ALREADY) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      asE3(file);
    }
    const migrations = filesIn("modules/core/src/db/migrations");
    expect(migrations.length).toBeGreaterThan(100);
    for (const file of [...migrations, "modules/core/src/db/migrations/999_fremtidig_migrasjon.sql", "modules/core/src/db/migrations/172_platform_secret_registry.sql", "modules/core/src/db/migrations/290_trigger_function_search_path.sql"]) {
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(true);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(true);
      asE3(file);
    }
  });
});

describe("B: forankring - tester, dokumenter, fixturer, andre kataloger og nære bom er IKKE E3 (E2) i noen av lagene", () => {
  /** De ekte testfilene for kildene over finnes i repoet og er E2 (testene styres av eier-review, ikke av gulvet). */
  const REAL_TESTS = [
    "packages/contracts/test/device-kind.test.ts", "packages/contracts/test/stepup-binding.test.ts", "packages/contracts/test/request-digest.test.ts", "packages/contracts/test/organization.test.ts",
    "apps/api/test/wpauth2a-class-c-coverage.test.ts", "apps/api/test/wpauth2a-class-c-wiring.test.ts", "apps/api/test/wpmc1a-oidc-routes.test.ts", "apps/api/test/wpmc1a-oidc-wiring.test.ts",
    "modules/tool-gateway/test/wpauth2a-class-c-core.test.ts", "modules/tool-gateway/test/wpauth2a-class-c-adapters.test.ts", "modules/tool-gateway/test/wpt1-ledger-reconcile-db.test.ts",
    "modules/business/test/wpauth2a-class-c-adapter.test.ts", "modules/growth/test/wpauth2a-class-c-adapter.test.ts",
    "modules/core/test/mc8a-schema-classes-static.test.ts", "modules/core/test/wpmc1a-verified-login.test.ts", "modules/core/test/wpmc2-membership-service.test.ts", "modules/core/test/wpmc2-org-lifecycle.test.ts",
    "modules/empire/test/verify-grant.test.ts", "modules/empire/test/replay-guard.test.ts", "modules/empire/test/epochs.test.ts",
    "packages/provider-adapters/test/wpmc1a-oidc-id-token.test.ts", "packages/provider-adapters/test/wpmc1a-oidc-client.test.ts",
    "modules/core/test/mc5a-platform-role.test.ts", "modules/core/test/mc5a-platform-secrets-core.test.ts", "modules/core/test/mc5a-platform-vault.test.ts", "modules/tool-gateway/test/mc5a-infisical-platform-provider.test.ts",
    "apps/api/test/mc5a-platform-vault-wiring.test.ts", "apps/api/test/mc5a-platform-secrets-cli.test.ts"
  ];

  it("B1: de ekte testfilene finnes og er E2", () => {
    for (const file of REAL_TESTS) {
      expect(exists(file), `${file} finnes`).toBe(true);
      asE2(file);
    }
  });

  it("B2: `*.test.*`, `*.spec.*`, dokumenter, fixturer og andre filtyper ved siden av kildefilen er E2", () => {
    for (const p of [
      "packages/contracts/src/device-kind.test.ts", "packages/contracts/src/stepup-binding.md", "packages/contracts/src/request-digest.fixture.json", "packages/contracts/src/request-digest.test.ts", "packages/contracts/src/identity-provider.spec.ts",
      "packages/contracts/src/organization.json", "modules/tool-gateway/src/class-c-notes.md", "modules/tool-gateway/src/class-c-pipeline.test.ts", "modules/tool-gateway/src/class-c-coverage.json", "modules/tool-gateway/src/class-c-adapter-drive.fixture.ts",
      "modules/business/src/class-c-adapter.test.ts", "modules/growth/src/class-c-adapter.md", "apps/api/src/class-c-wiring.test.ts", "apps/api/src/oidc-routes.md", "apps/api/src/oidc-wiring.json", "apps/api/src/mc-membership.test.ts",
      "modules/tool-gateway/src/ledger-reconcile.test.ts", "modules/tool-gateway/src/ledger-reservation.md", "modules/tool-gateway/src/idempotency-requirements.json", "modules/tool-gateway/test/fixtures/wpt1-idempotency-decisions.json",
      "modules/core/src/services/verified-login.test.ts", "modules/core/src/services/oidc-login-service.md", "modules/core/src/services/idp-link-service.json", "modules/core/src/services/org-lifecycle.test.ts", "modules/core/src/services/membership-service.spec.ts",
      "modules/core/scripts/check-schema-classes.md", "modules/core/scripts/check-schema-classes.test.ts", "modules/core/src/db/schema-classes.baseline.md", "modules/core/src/db/schema-classes.baseline.json.bak", "modules/core/src/db/schema-classes.json",
      "modules/core/src/services/platform-role.test.ts", "modules/core/src/services/platform-role.md", "modules/tool-gateway/src/infisical-platform-provider.test.ts", "modules/tool-gateway/src/infisical-platform-provider.json",
      "apps/api/src/platform-vault-wiring.test.ts", "apps/api/src/platform-vault-wiring.md", "modules/core/src/platform-secrets.md",
      "docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md", "docs/runbooks/WPAUTH2A_CLASS_C.md", "docs/runbooks/WPMC1A_OIDC_ADAPTER.md", "docs/runbooks/WPT1_REQUEST_DIGEST.md", "docs/runbooks/WPMC2_ORG_SCHEMA.md", "docs/runbooks/WPMC5A_PLATFORM_SECRETS.md"
    ]) asE2(p);
  });

  it("B3: forankring i katalogen: samme filnavn i en annen katalog (annen pakke, annen app, uten src/, undermappe, med ekstra prefiks foran) er E2", () => {
    for (const p of [
      // contracts-gruppen: annen pakke, ikke i src/, undermappe, prefiks foran
      "packages/core/src/device-kind.ts", "packages/contracts/device-kind.ts", "packages/contracts/lib/stepup-binding.ts", "packages/contracts/src/sub/request-digest.ts", "x/packages/contracts/src/identity-provider.ts", "modules/contracts/src/organization.ts",
      // MC8a-filene
      "modules/finance/scripts/check-schema-classes.ts", "modules/core/check-schema-classes.ts", "modules/core/scripts/lib/check-schema-classes.ts", "modules/core/src/schema-classes.baseline.json", "modules/finance/src/db/schema-classes.baseline.json", "x/modules/core/src/db/schema-classes.baseline.json",
      // class-c i tool-gateway: annen modul, undermappe, ikke i src/, prefiks foran
      "modules/comms/src/class-c-pipeline.ts", "modules/tool-gateway/class-c-pipeline.ts", "modules/tool-gateway/src/sub/class-c-pipeline.ts", "x/modules/tool-gateway/src/class-c-pipeline.ts", "modules/tool-gateway/scripts/class-c-pipeline.ts",
      // domeneadaptere: ikke i src/, undermappe, annen mappe enn modules/, flere ledd mellom modules/ og src/ (modulnavnet er ETT ledd)
      "modules/business/class-c-adapter.ts", "modules/business/src/sub/class-c-adapter.ts", "apps/api/src/class-c-adapter.ts", "packages/contracts/src/class-c-adapter.ts", "x/modules/growth/src/class-c-adapter.ts",
      "modules/a/b/src/class-c-adapter.ts", "modules/tool-gateway/sub/src/class-c-adapter.ts",
      // api-gruppen: annen app, ikke i src/, undermappe
      "apps/other/src/class-c-wiring.ts", "apps/api/class-c-wiring.ts", "apps/api/src/sub/oidc-wiring.ts", "apps/web/src/oidc-routes.ts", "modules/core/src/oidc-routes.ts", "apps/api/lib/mc-membership.ts", "x/apps/api/src/mc-membership.ts",
      // T1 i tool-gateway
      "modules/comms/src/ledger-reconcile.ts", "modules/tool-gateway/ledger-reservation.ts", "modules/tool-gateway/src/sub/idempotency-requirements.ts", "x/modules/tool-gateway/src/ledger-reconcile.ts",
      // kjernetjenestene: annen modul, ikke i services/ (annen undermappe av src/), undermappe
      "modules/core/src/db/verified-login.ts", "modules/core/src/testing/org-lifecycle.ts", "modules/core/src/other/idp-link-service.ts",
      "modules/finance/src/services/verified-login.ts", "modules/core/src/verified-login.ts", "modules/core/src/services/sub/oidc-login-service.ts", "modules/core/src/idp-link-service.ts", "modules/context/src/services/org-lifecycle.ts", "x/modules/core/src/services/org-profile.ts",
      // MC5a-trioen: annen modul, ikke i services/, annen app, undermappe, prefiks foran
      "modules/finance/src/services/platform-role.ts", "modules/core/src/platform-role.ts", "modules/core/src/services/sub/platform-role.ts", "x/modules/core/src/services/platform-role.ts", "modules/core/src/infisical-platform-provider.ts",
      "modules/finance/src/infisical-platform-provider.ts", "modules/tool-gateway/infisical-platform-provider.ts", "packages/provider-adapters/src/infisical-platform-provider.ts", "modules/tool-gateway/src/sub/infisical-platform-provider.ts",
      "apps/worker/src/platform-vault-wiring.ts", "apps/api/platform-vault-wiring.ts", "apps/api/src/sub/platform-vault-wiring.ts", "modules/core/src/platform-vault-wiring.ts", "x/apps/api/src/platform-vault-wiring.ts"
    ]) asE2(p);
  });

  it("B4: forankring i filnavnet (`$` og hele navneleddet): suffikser, prefikser, flertall og nære navn er E2; `class-c-` krever bindestreken og et navn uten punktum", () => {
    for (const p of [
      "packages/contracts/src/device-kind.ts.bak", "packages/contracts/src/device-kinds.ts", "packages/contracts/src/x-device-kind.ts", "packages/contracts/src/device-kind-helpers.ts", "packages/contracts/src/device_kind.ts", "packages/contracts/src/stepup-binding.mjs",
      "packages/contracts/src/request-digests.ts", "packages/contracts/src/request-digest.d.ts", "packages/contracts/src/identity-providers.ts", "packages/contracts/src/organizations.ts", "packages/contracts/src/identity-provider-extra.ts",
      "modules/tool-gateway/src/class-cache.ts", "modules/tool-gateway/src/class-c.ts", "modules/tool-gateway/src/classc-pipeline.ts", "modules/tool-gateway/src/class_c-pipeline.ts", "modules/tool-gateway/src/subclass-c-pipeline.ts", "modules/tool-gateway/src/xclass-c-pipeline.ts",
      "modules/tool-gateway/src/class-c-pipeline.ts.bak", "modules/tool-gateway/src/class-c-pipeline.tsx", "modules/tool-gateway/src/class-c-pipeline", "modules/tool-gateway/src/class-c-.ts", "modules/tool-gateway/src/class-d-adapters.ts",
      "modules/business/src/class-c-adapters.ts", "modules/business/src/class-c-adapter.ts.bak", "modules/growth/src/class-c-adapter-extra.ts", "modules/growth/src/x-class-c-adapter.ts", "modules/business/src/class-d-adapter.ts",
      "apps/api/src/class-c-wiring.ts.bak", "apps/api/src/class-c-wirings.ts", "apps/api/src/oidc-route.ts", "apps/api/src/oidc-routes-extra.ts", "apps/api/src/x-oidc-wiring.ts", "apps/api/src/mc-membership-v2.ts", "apps/api/src/mc-memberships.ts", "apps/api/src/oidc.ts",
      "modules/tool-gateway/src/ledger-reconcile.ts.bak", "modules/tool-gateway/src/ledger-reconciles.ts", "modules/tool-gateway/src/ledger-reservations.ts", "modules/tool-gateway/src/ledger.ts", "modules/tool-gateway/src/idempotency-requirement.ts", "modules/tool-gateway/src/idempotency.ts",
      "modules/core/src/services/verified-login.ts.bak", "modules/core/src/services/verified-logins.ts", "modules/core/src/services/oidc-login.ts", "modules/core/src/services/oidc-attempt-stores.ts", "modules/core/src/services/idp-link.ts", "modules/core/src/services/org-lifecycles.ts",
      "modules/core/src/services/org-profiles.ts", "modules/core/src/services/membership.ts", "modules/core/src/services/x-membership-service.ts", "modules/core/src/services/org-service.ts",
      "modules/core/src/services/platform-role.ts.bak", "modules/core/src/services/platform-roles.ts", "modules/core/src/services/platform.ts", "modules/core/src/services/x-platform-role.ts", "modules/core/src/services/platform-role-extra.ts", "modules/core/src/services/platform_role.ts",
      "modules/tool-gateway/src/infisical-platform-provider.ts.bak", "modules/tool-gateway/src/infisical-platform-providers.ts", "modules/tool-gateway/src/infisical-provider.ts", "modules/tool-gateway/src/infisical-platform-provider-extra.ts", "modules/tool-gateway/src/x-infisical-platform-provider.ts",
      "apps/api/src/platform-vault-wiring.ts.bak", "apps/api/src/platform-vault-wirings.ts", "apps/api/src/platform-vault.ts", "apps/api/src/platform-vault-wiring-extra.ts", "apps/api/src/x-platform-vault-wiring.ts", "apps/api/src/platform-secret-cli.ts", "apps/api/src/x-platform-secrets-cli.ts",
      "modules/core/scripts/check-schema-classes.mjs", "modules/core/scripts/check-schema-class.ts", "modules/core/scripts/check-schema-classes-extra.ts"
    ]) asE2(p);
  });

  it("B5: kataloger: søskenkataloger, filer utenfor katalogen og testene ved siden av er E2 (rot-forankret, hele katalognavnet)", () => {
    for (const dir of FIX4_DIRS) {
      for (const near of [`${dir}-x/a.ts`, `${dir}x`, `${dir}_old/a.ts`, `x/${dir}/a.ts`, `${dir}s/a.ts`, `${dir}.bak/a.ts`]) asE2(near);
    }
    for (const p of [
      // MC8a: resten av `modules/core/src/testing/` er testhjelpere, ikke linten (barrel-filene `testing/index.ts` og `src/index.ts` re-eksporterer E3-filer og ble E3 i WP-E3PP)
      "modules/core/src/testing/embedded-postgres.ts", "modules/core/src/testing/port-lease.ts", "modules/core/src/testing/ephemeral-range.ts", "modules/core/src/testing/schema-classes.ts",
      "modules/core/src/testing/other/rules.ts", "modules/core/test/mc8a-schema-classes-cli.test.ts", "modules/core/test/mc8a-schema-classes-db.test.ts",
      // MCE0: testene, pakkeoppsettet utenom package.json og filer utenfor src/
      "modules/empire/test/tiers.test.ts", "modules/empire/test/tier-change.test.ts", "modules/empire/test/public-surface.test.ts", "modules/empire/test/support/fixtures.ts", "modules/empire/tsconfig.json", "modules/empire/README.md", "modules/empire/src.md",
      "modules/empire/src-notes/a.ts", "modules/empire2/src/a.ts", "modules/other/src/verify-grant.ts", "docs/runbooks/WPMCE0_EMPIRE_CORE.md",
      // MC1a: resten av provider-adapters og testene (barrel-filen `src/index.ts` ble E3 i WP-E3PP)
      "packages/provider-adapters/src/scripted.ts", "packages/provider-adapters/src/oidc.ts", "packages/provider-adapters/src/oidc-extra/jws.ts",
      "packages/provider-adapters/test/wpmc1a-oidc-http.test.ts", "packages/provider-adapters/test/wpmc1a-oidc-jwks-cache.test.ts", "packages/provider-adapters/test/support/oidc-harness.ts", "packages/provider-adapters/tsconfig.json",
      "packages/other/src/oidc/jws.ts", "modules/core/src/oidc/jws.ts",
      // MC5a: testene og testhjelperne ved siden av, og nære katalognavn (entall, uten `-secrets`)
      "modules/core/test/mc5a-platform-registry.test.ts", "modules/core/test/mc5a-platform-db-isolation.test.ts", "modules/tool-gateway/test/support/fake-infisical-platform.ts", "ops/nas/platform-secrets.sh",
      "modules/core/src/platform-secret/access.ts", "modules/core/src/platform/access.ts", "modules/finance/src/platform-secrets/access.ts"
    ]) asE2(p);
  });

  it("B6: samme filnavn som en håndhevingsfil i testmappen (`secret-scan` i `test/`, `verify-grant` i `test/`) er E2, og kun de navngitte MC8a-filene er E3 i `modules/core/scripts/` og `modules/core/src/db/`", () => {
    for (const p of [
      "modules/core/test/secret-scan.ts", "modules/core/test/fixtures/secret-scan-benign.txt", "modules/core/test/wpsec2-fix1-scan.test.ts", "modules/empire/test/verify-grant.ts",
      "modules/core/scripts/google-drive-reauth.ts", "modules/core/scripts/lib/other-lib.ts", "modules/core/src/db/pg-date.ts"
    ]) asE2(p);
    // `pool.ts` og `migrator.ts` er E3 fra før (uendret), `pg-date.ts` er det ikke
    asE3("modules/core/src/db/pool.ts");
    asE3("modules/core/src/db/migrator.ts");
  });
});

describe("C: gulvet er monotont (festet med sha256) og tellingene er festet", () => {
  it("C1: de 127 filsondene fra fix1-fix3 er uendret og står FØRST; de 35 nye (31 navngitte + 4 representative under katalogene) står rett etter i fast rekkefølge (162 etter fix4; fix5 legger fem til SIST, totalen står i ev0-fix5-enforcement C1), uten duplikater", () => {
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, 127))).toBe("dacce83c4af6506690eef187d4c067c497b960ddfec04e00ce5cc71a721d8cfd");
    expect(FIX4_PROBES).toHaveLength(35);
    expect(REQUIRED_PROTECTED_PROBES.slice(127, 162)).toEqual(FIX4_PROBES);
    expect(REQUIRED_PROTECTED_PROBES.length).toBeGreaterThanOrEqual(162);
    expect(new Set(REQUIRED_PROTECTED_PROBES).size).toBe(REQUIRED_PROTECTED_PROBES.length);
  });

  it("C2: de 19 katalogsondene er uendret og står FØRST; de fire nye står SIST (23 totalt); roten er de 16 gamle pluss de fire nye", () => {
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, 19))).toBe("563c9d1a7cdf33b0fdc74c7423ffe362fbbe6e92b059f69c753e5c3623c40332");
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(19, 23)).toEqual(FIX4_DIRS);
    expect(REQUIRED_PROTECTED_DIRECTORY_PROBES.length).toBeGreaterThanOrEqual(23);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, 16))).toBe("a2db0d90540413604bbadd998337fc8245f6d76024b3e7ad3e384813f9e23091");
    expect([...PROTECTED_DIRECTORY_ROOTS, ...PROTECTED_DIRECTORY_NAMES].sort()).toEqual([...REQUIRED_PROTECTED_DIRECTORY_PROBES].sort());
  });

  it("C3: de 53 hardkodede mønstrene er uendret og står FØRST; 12 nye står rett etter (8 regex + 4 rot-forankrede kataloger = 65 etter fix4; fix5 legger to til SIST, totalen står i ev0-fix5-enforcement C3)", () => {
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, 53))).toBe("72babc0492b4307af5dff0d75c819e28ecdcdbd3849ccad3b29881d1c2d8727c");
    expect(FORBIDDEN_PATH_PATTERNS.length).toBeGreaterThanOrEqual(65);
  });

  it("C4: de 102 manifestreglene er uendret og står FØRST; 35 nye står rett etter (31 `exact` + 4 `prefix` = 137 etter fix4; fix5 legger fem `exact` til SIST, totalen står i ev0-fix5-enforcement C4)", () => {
    expect(sha(manifest().protected_paths.slice(0, 102))).toBe("12597419398f49ed75b0b8587f9c50410978a48a356796260031aa482ce4a485");
    expect(manifest().protected_paths.length).toBeGreaterThanOrEqual(137);
  });

  it("C5: HVERT hardkodet mønster dekkes av minst én sonde, HVER manifestregel dekker minst én sonde (ingen døde mønstre/regler), også de nye", () => {
    const probes = [...REQUIRED_PROTECTED_PROBES, ...REQUIRED_PROTECTED_DIRECTORY_PROBES];
    FORBIDDEN_PATH_PATTERNS.forEach((rx, i) => {
      expect(probes.filter((p) => rx.test(protectionKey(p))).length, `mønster #${i} ${String(rx)}`).toBeGreaterThan(0);
    });
    manifest().protected_paths.forEach((r, i) => {
      expect(probes.filter((p) => ruleCovers(r, p)).length, `regel #${i} ${r.kind}:${r.value}`).toBeGreaterThan(0);
    });
  });

  it("C6: bivirkning festet: forelderkatalogene til de nye filsondene blir «beskyttet-nær» i endringstypen (`change-kind.ts`: minst E2). Det er en stramming, aldri en løsning; syv av dem er nye (business, growth, core/scripts og de fire E3-katalogene, som er E3 uansett)", () => {
    const parentOf = (f: string): string => f.slice(0, f.lastIndexOf("/"));
    const newParents = new Set(FIX4_PROBES.map(parentOf));
    expect([...newParents].sort()).toEqual([
      ...FIX4_DIRS, "apps/api/src", "modules/business/src", "modules/core/scripts", "modules/core/src/db", "modules/core/src/services", "modules/growth/src", "modules/tool-gateway/src", "packages/contracts/src"
    ].sort());
    const oldParents = new Set(REQUIRED_PROTECTED_PROBES.slice(0, 127).map(parentOf));
    expect([...newParents].filter((d) => !oldParents.has(d)).sort()).toEqual(["modules/business/src", "modules/core/scripts", "modules/growth/src", ...FIX4_DIRS].sort());
  });
});

describe("D: DEFERRED (bevisst E2, fix4): filer som ligner håndheving men ikke er selve porten - festet så beslutningen er synlig før eieren signerer. Venter på konstitusjonsversjon 2 (eier re-signerer)", () => {
  /** Hver gruppe har en begrunnelse i runbooken (WPEV0 §1d og EV0_CONSTITUTION_SIGNING §1b). Blir en av dem E3 senere, oppdater testen og runbooken samtidig (og husk at en ny sonde krever en ny konstitusjonsversjon). */
  const DEFERRED_FILES = [
    // WP-DX1a: hendelseskonvolutt, korrelasjon og utboks (transport/observabilitet; DORMANT; DB-vaktene i migrasjon 250 er E3 via katalogen)
    "modules/core/src/services/event-outbox.ts", "packages/contracts/src/event-v2.ts", "packages/contracts/src/event-types.ts", "packages/contracts/src/correlation.ts", "packages/contracts/src/trace-context.ts",
    // WP-T1/HARD1: tekstdeling og rutelim (selve nøkkel-/avstemmingsvaktene er E3; feilteksten `thrown-text.ts` redigerer hemmeligheter før logg og revisjon og ble E3 i WP-E3PP)
    // (`apps/api/src/tool-ledger-routes.ts` er E3: se `ev0-e3sweep-enforcement.test.ts`.)
    "modules/tool-gateway/src/text-chunks.ts",
    // WP-MC2: eier-kjørt administrasjons-CLI og feilklassifisering (håndhevingen ligger i org-lifecycle/membership-service og DB-vaktene)
    "apps/api/src/org-admin-cli.ts", "apps/api/src/org-admin-main.ts", "modules/tool-gateway/src/tool-failure.ts",
    // WP-OPS2a (`watchdog-heartbeat`, `watchdog-status`, `heartbeat-sender`) sto her som overvåking, men ble E3 i fix5 (uavhengig review av fix4, F-2: dead man's switch for sikkerhetsalarmen): se `ev0-fix5-enforcement.test.ts` A.
    // (WP-PGA sin programindeks-/portbokføring (`packages/contracts/src/program/` og `scripts/program-index.ts`) sto her, men ble E3 i WP-E3PP: se `ev0-e3pp-enforcement.test.ts`.)
    // WP-S1: operatørverktøy for innrulling (autoriteten `device-authority`/`session-grant-service` er E3; R-B i `device-enrollment-service` og enhetsbeviset i `device-service` ble E3 i fix5)
    "apps/api/src/enroll-ticket-main.ts", "ops/nas/enroll-device.sh",
    // WP-MC5a: eier-kjørt plattform-skript (TS-CLI-en `apps/api/src/platform-secrets-*` sto her, men ble E3 i WP-E3PP); rollevakten ligger i `platform-role.ts` og verdilevering i `platform-secrets/access.ts` (E3)
    "ops/nas/platform-secrets.sh",
    // eldre blandede tjenestefiler med enkeltfunksjoner som ligner håndheving (ikke vurdert av tidligere runder; funnet ved innholdsskann etter kryptoprimitiver)
    "modules/business/src/product-usage-sources.ts", "modules/finance/src/banking-service.ts",
    // driftsskript (SQL) utenfor migrasjonskatalogen
    "ops/memory/invalidate-subjects.sql"
  ];

  it("D1: hver DEFERRED-fil finnes og er fortsatt E2 i begge lag (en bevisst beslutning, ikke en glemsel)", () => {
    for (const file of DEFERRED_FILES) {
      expect(exists(file), `${file} finnes`).toBe(true);
      expect(byPatterns(file), `mønstre alene: ${file}`).toBe(false);
      expect(byManifest(file), `manifest alene: ${file}`).toBe(false);
      asE2(file);
    }
  });

  it("D2: WP-EX0ac (modules/expertise): portene (`*-gate.ts`, E3 siden fix2), `package.json` og kilderettighetene (WP-E3PP) er E3; resten av kunnskapspakke-biblioteket er DEFERRED (E2) og hver fil er E2 i begge lag", () => {
    const files = filesIn("modules/expertise/src");
    expect(files.length).toBeGreaterThan(15);
    const gates = files.filter((f) => /-gate\.ts$/.test(f));
    expect(gates).toEqual(["modules/expertise/src/compile-gate.ts", "modules/expertise/src/eval-gate.ts", "modules/expertise/src/publication-gate.ts"]);
    for (const f of gates) asE3(f);
    // Løftet til E3 i WP-E3PP (strammere): kilderettighetene (`rights.ts`), det portene og injeksjonsporten henter verdier fra (nøkler, kanonisk form, bevis, skjema, proveniens, omfang) og barrel-filene som re-eksporterer E3-filer.
    // E3 (se `ev0-e3sweep-enforcement.test.ts`): det ekspertregisteret bruker til verifikasjon, injeksjonskontroll, bruksregler, eksport og tilbakekalling.
    const sweep = ["caveats", "export-filter", "freshness", "injection-review", "injection-scanner", "recall", "router", "verification"];
    const lifted = ["authority-keys", "canonical", "evidence", "index", "injection-port", "pack-schema", "primitives", "provenance", "rights", "scope", ...sweep].map((n) => `modules/expertise/src/${n}.ts`);
    for (const f of lifted) asE3(f);
    for (const f of files.filter((x) => !gates.includes(x) && !lifted.includes(x))) {
      expect(byPatterns(f), `mønstre alene: ${f}`).toBe(false);
      expect(byManifest(f), `manifest alene: ${f}`).toBe(false);
      asE2(f);
    }
    asE3("modules/expertise/package.json");
  });

  it("D3: en NY klasse C-adapter utenfor de navngitte stedene (annen modul enn tool-gateway uten `class-c-adapter.ts`-navnet) er E2: familiemønstrene er `class-c-<navn>` i tool-gateway og `class-c-adapter.<ext>` i en modul", () => {
    for (const p of ["modules/comms/src/class-c-comms-adapter.ts", "modules/contract/src/class-c-adapters.ts", "modules/comms/src/class-c-pipeline.ts"]) asE2(p);
    // fremtidige adaptere i de to familiene er E3 uten ny sonde (legacy-laget alene; manifestet har kun de navngitte)
    for (const p of ["modules/tool-gateway/src/class-c-adapter-slack.ts", "modules/contract/src/class-c-adapter.ts", "modules/comms/src/class-c-adapter.mjs"]) {
      expect(byPatterns(p), `mønstre alene: ${p}`).toBe(true);
      expect(classifySelfModification([p]), `legacy ${p}`).toBe("forbidden");
      expect(constitution.classify([p]), `E ${p}`).toBe("E3");
    }
  });
});
