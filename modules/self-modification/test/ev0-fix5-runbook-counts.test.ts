import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ConstitutionManifestSchema, E3_ACTION_ENFORCEMENT_PATHS, FORBIDDEN_PATH_PATTERNS, PROTECTED_DIRECTORY_NAMES, PROTECTED_DIRECTORY_ROOTS, REQUIRED_E3_ACTIONS, REQUIRED_PROTECTED_DIRECTORY_PROBES, REQUIRED_PROTECTED_PROBES,
  type ConstitutionManifest
} from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";
import { PINS, STAGES, sha } from "./ev0-floors.ts";

/**
 * WP-EV0 fix5 (F-3): runbook-tellingene er festet av en test. Uavhengig review av fix4: mutant D01 («162 fil-sonder» -> «161 fil-sonder» i `EV0_CONSTITUTION_SIGNING.md`) overlevde alle DB-frie testfiler, så et feil tall i runbooken (som eieren leser FØR
 * hen signerer) kunne stå uten at noe feilet. Denne testen LESER tallene fra koden (`REQUIRED_PROTECTED_PROBES`, `REQUIRED_PROTECTED_DIRECTORY_PROBES`, `FORBIDDEN_PATH_PATTERNS`, manifestet, `E3_ACTION_ENFORCEMENT_PATHS`, skjemaets tak og CODEOWNERS-utkastet) og
 * krever at HVER setning i begge runbooks som nevner dem sier nøyaktig det koden sier. To sikringer:
 *   1. Hver tallsetning er et FRAGMENT (en eksakt tekstbit med tallene satt inn fra koden) som MÅ finnes i runbooken. Et endret tall (eller en omskrevet setning) gir «fragment mangler».
 *   2. Etter at alle fragmentene er fjernet, skal INGEN tall igjen stå ved siden av et av begrepene (fil-sonder, katalog-sonder, mønstre, manifestregler, pilformen «a -> b», «n etter fixN» ...): et tall i en setning ingen har festet feiler.
 * Følsomheten er selv testet (blokk C): å endre ETT tall i ETT fragment i den virkelige runbooken gir minst ett funn, for alle fragmenter. Målte tall (antall sporede filer, filer som skiftet klasse) og historiske tall for andre pakker festes ikke (de foreldes).
 * Endrer du en setning her, endre runbooken i samme commit (og omvendt). Ren logikk (ingen DB).
 */
const read = (p: string): string => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const HARDENING = "docs/runbooks/WPEV0_AUTHORITY_HARDENING.md";
const SIGNING = "docs/runbooks/EV0_CONSTITUTION_SIGNING.md";
const manifest = (): ConstitutionManifest => checkedInManifest() as unknown as ConstitutionManifest;

const S3 = STAGES.fix3;
const S4 = STAGES.fix4;
const S5 = STAGES.fix5;
/** Skjemaets tak da fix-runde 5 ble skrevet (historisk; dagens tak leses fra skjemaet under). */
const OLD_CAP = 200;
/** Skjemaets tak på antall manifestregler (`protected_paths.max`): lest fra selve skjemaet (taket godtas, ett mer avvises), ikke antatt. */
const schemaCap = (): number => {
  const withRules = (k: number): unknown => ({ ...manifest(), protected_paths: Array.from({ length: k }, (_, i) => ({ kind: "exact", value: `x${i}` })) });
  let cap = 0;
  for (const k of [50, 100, 150, 199, 200, 201, 202, 250, 399, 400, 401, 500, 799, 800, 801, 1000]) if (ConstitutionManifestSchema.safeParse(withRules(k)).success) cap = k;
  return cap;
};
const rules = manifest().protected_paths;
/** Tallene dokumentene omtaler, lest fra koden (aldri skrevet inn her). */
const n = {
  probes: REQUIRED_PROTECTED_PROBES.length,
  dirProbes: REQUIRED_PROTECTED_DIRECTORY_PROBES.length,
  patterns: FORBIDDEN_PATH_PATTERNS.length,
  roots: PROTECTED_DIRECTORY_ROOTS.length,
  names: PROTECTED_DIRECTORY_NAMES.length,
  regex: FORBIDDEN_PATH_PATTERNS.length - PROTECTED_DIRECTORY_ROOTS.length - PROTECTED_DIRECTORY_NAMES.length,
  rules: rules.length,
  e3Actions: REQUIRED_E3_ACTIONS.length,
  withPaths: Object.keys(E3_ACTION_ENFORCEMENT_PATHS).length,
  cap: schemaCap()
};

/** Tellingene pr. fix-runde (differanser mellom stadiene), regnet fra de festede stadietallene og kodens dagens tall. */
const d4 = {
  patterns: S4.patterns - S3.patterns, roots: S4.roots - S3.roots, regex: S4.patterns - S3.patterns - (S4.roots - S3.roots),
  probes: S4.probes - S3.probes, dirs: S4.dirProbes - S3.dirProbes, named: S4.probes - S3.probes - (S4.dirProbes - S3.dirProbes),
  rules: S4.rules - S3.rules, exact: S4.rules - S3.rules - (S4.dirProbes - S3.dirProbes)
};
const d5 = { patterns: S5.patterns - S4.patterns, probes: S5.probes - S4.probes, rules: S5.rules - S4.rules };
const SE = STAGES.e3pp;
/** Tillegg mellom to stadier (manifestreglene deles opp etter form). */
type Stage = Readonly<Record<"probes" | "dirProbes" | "roots" | "patterns" | "rules", number>>;
const delta = (from: Stage, to: Stage) => {
  const added = rules.slice(from.rules, to.rules);
  return {
    patterns: to.patterns - from.patterns, roots: to.roots - from.roots, regex: to.patterns - from.patterns - (to.roots - from.roots),
    probes: to.probes - from.probes, dirs: to.dirProbes - from.dirProbes, rules: to.rules - from.rules,
    exact: added.filter((r) => r.kind === "exact").length,
    dirPrefix: added.filter((r) => r.kind === "prefix" && r.value.endsWith("/")).length,
    familyPrefix: added.filter((r) => r.kind === "prefix" && !r.value.endsWith("/")).length,
    basename: added.filter((r) => r.kind === "basename").length,
    suffix: added.filter((r) => r.kind === "suffix").length
  };
};
/** WP-E3PP-tillegget: differansen mot fix-runde 5. */
const dE = delta(S5, SE);
/** WP-E3SWEEP-tillegget: dagens tall mot WP-E3PP-tippen. */
const dS = delta(SE, { probes: n.probes, dirProbes: n.dirProbes, roots: n.roots, patterns: n.patterns, rules: n.rules });

/** Fragmentene i `WPEV0_AUTHORITY_HARDENING.md`: eksakte tekstbiter (tallene er satt inn fra koden). */
const HARDENING_FRAGMENTS: readonly string[] = [
  // K2-raden: de endelige tallene (WP-E3SWEEP) med stadietallene
  `**${n.patterns} hardkodede forbudte mønstre** (\`FORBIDDEN_PATH_PATTERNS\`: ${n.regex} regex-oppføringer + ${n.roots} rot-forankrede kataloger + ${n.names} kataloger på alle nivåer; ${S3.patterns} etter fix3, ${S4.patterns} etter fix4 (§1d), ${S5.patterns} etter fix5 (§1e), ${SE.patterns} etter WP-E3PP (§1f), de ${dS.patterns} siste fra WP-E3SWEEP (§1g); alle uavhengige av store/små bokstaver; mot base 15)`,
  `**${n.probes} fil-sonder** (\`REQUIRED_PROTECTED_PROBES\`; ${S3.probes} etter fix3, ${S4.probes} etter fix4, ${S5.probes} etter fix5, ${SE.probes} etter WP-E3PP)`,
  `**${n.dirProbes} katalog-sonder** (\`REQUIRED_PROTECTED_DIRECTORY_PROBES\`: katalogen SELV, uten skråstrek; ${S3.dirProbes} etter fix3, ${S5.dirProbes} etter fix4 og fix5, ${SE.dirProbes} etter WP-E3PP)`,
  `**${n.rules} manifest-regler** (${S3.rules} etter fix3, ${S4.rules} etter fix4, ${S5.rules} etter fix5, ${SE.rules} etter WP-E3PP) og ${n.e3Actions} påkrevde E3-handlinger, hvorav ${n.withPaths} har sti-dekning`,
  `**E3-handlinger uten håndhevingsfil (DEFERRED):** ${n.withPaths} av ${n.e3Actions} har sti-dekning`,
  // §1b (fix-runde 2): historiske tillegg (2 mønstre, 4 sonder, 4 manifestregler for gate-konfig-søsknene): festet som tekst
  "(alle nivåer; 2 mønstre, 4 sonder, 4 manifestregler)",
  // §1c (fix-runde 3)
  `**${S3.probes} fil-sonder, ${S3.dirProbes} katalog-sonder, ${S3.patterns} hardkodede mønstre og ${S3.rules} manifestregler**`,
  // §1d (fix-runde 4)
  `${d4.regex} nye forankrede regex-mønstre og ${d4.roots} nye rot-forankrede kataloger SIST i \`policy.ts\` (${S3.patterns} -> ${S4.patterns};`,
  `${d4.probes} nye fil-sonder SIST (${d4.named} navngitte + ${d4.dirs} representative under katalogene, som for alle eldre kataloger; ${S3.probes} -> ${S4.probes}) og ${d4.dirs} katalog-sonder SIST (${S3.dirProbes} -> ${S4.dirProbes})`,
  `${d4.exact} \`exact\`-regler + ${d4.dirs} \`prefix\`-regler (med skråstrek) SIST i manifestet (${S3.rules} -> ${S4.rules})`,
  `(${d4.rules} nye linjer; \`node ops/security/github-governance/codeowners.mjs --write\`)`,
  `De ${S3.probes}/${S3.dirProbes}/${S3.patterns}/${S3.rules} fra fix1-fix3 står uendret FØRST`,
  // §1e (fix-runde 5)
  `${d5.patterns} nye forankrede regex-mønstre SIST i \`policy.ts\` (${S4.patterns} -> ${S5.patterns};`,
  `${d5.probes} nye fil-sonder SIST i \`constitution.ts\` (${S4.probes} -> ${S5.probes})`,
  `${d5.rules} \`exact\`-regler SIST i manifestet (${S4.rules} -> ${S5.rules}, den gangen ${OLD_CAP - S5.rules} under skjemaets tak på ${OLD_CAP})`,
  `(${d5.rules} nye linjer; \`node ops/security/github-governance/codeowners.mjs --write\`)`,
  `Katalog-sondene er uendret (${S5.dirProbes}).`,
  `De ${S4.probes}/${S4.dirProbes}/${S4.patterns}/${S4.rules} fra fix1-fix4 står uendret FØRST`,
  `Det er fortsatt ${n.withPaths} av ${n.e3Actions} handlinger med sti-dekning.`,
  // §1f (WP-E3PP): tallene fram til WP-E3PP-tippen (historiske)
  `**${dE.regex} nye forankrede regex-mønstre og ${dE.roots} nye rot-forankrede kataloger** SIST i \`policy.ts\` (${S5.patterns} -> ${SE.patterns})`,
  `**${dE.probes} nye fil-sonder** SIST i \`constitution.ts\` (${S5.probes} -> ${SE.probes}) og **${dE.dirs} nye katalog-sonder** (${S5.dirProbes} -> ${SE.dirProbes})`,
  `**${dE.rules} regler** SIST i manifestet (${S5.rules} -> ${SE.rules}): ${dE.dirPrefix} katalog-\`prefix\`-regler, ${dE.familyPrefix} familie-\`prefix\`-regler, ${dE.exact} \`exact\`-regler og ${dE.basename} \`basename\`-regel`,
  `regenerert med generatoren (${dE.rules} nye linjer)`,
  `er hevet ${OLD_CAP} -> ${n.cap} (den gangen ${n.cap - SE.rules} ledige)`,
  `De ${S5.probes}/${S5.dirProbes}/${S5.patterns}/${S5.rules} fra fix1-fix5 står uendret FØRST`,
  // §1g (WP-E3SWEEP)
  `**${dS.regex} nye forankrede regex-mønstre og ${dS.roots} nye rot-forankrede kataloger** SIST i \`policy.ts\` (${SE.patterns} -> ${n.patterns})`,
  `**${dS.probes} nye fil-sonder** SIST i \`constitution.ts\` (${SE.probes} -> ${n.probes}) og **${dS.dirs} nye katalog-sonder** (${SE.dirProbes} -> ${n.dirProbes})`,
  `**${dS.rules} regler** SIST i manifestet (${SE.rules} -> ${n.rules}): ${dS.dirPrefix} katalog-\`prefix\`-regler, ${dS.familyPrefix} familie-\`prefix\`-regler, ${dS.exact} \`exact\`-regler, ${dS.basename} \`basename\`-regel og ${dS.suffix} \`suffix\`-regel`,
  `(${n.cap - n.rules} ledige under taket på ${n.cap})`,
  `regenerert med generatoren (${dS.rules} nye linjer)`,
  `De ${SE.probes}/${SE.dirProbes}/${SE.patterns}/${SE.rules} fra fix1-WP-E3PP står uendret FØRST`
];

/** Fragmentene i `EV0_CONSTITUTION_SIGNING.md` (eieren leser dette FØR signering). */
const SIGNING_FRAGMENTS: readonly string[] = [
  `Manifestet dekker ${n.probes} fil-sonder og ${n.dirProbes} katalog-sonder (${n.rules} regler;`,
  `har ${n.rules} linjer, en per manifestregel; ${n.rules - S3.rules} av dem er nye etter at EV0 ble merget (${d4.rules} fra fix-runde 4, ${d5.rules} fra fix-runde 5, ${dE.rules} fra WP-E3PP, WP-SECFIX25 og WP-SECFIX29 og ${dS.rules} fra WP-E3SWEEP)`
];

/**
 * Setninger med MÅLTE tall om repoets tilstand (ikke om konstitusjonens lister): antall per-pakke `tsconfig.json` vokser hver gang en pakke kommer til `main`, så tallet festes bevisst ikke her (det foreldes ved design; runbooken sier «etter fix4»).
 * De er unntatt «ufestet tall»-skanningen, men kun disse ordrette setningene: enhver annen tallsetning må være et fragment.
 */
const MEASURED_UNPINNED: readonly string[] = ["(35 ved fix3, 37 etter fix4 fordi `modules/empire` og `modules/expertise` kom til)"];

/**
 * Tallene ved siden av disse begrepene skal ALLTID stå i et festet fragment. Mellom tallet og begrepet kan det stå opptil tre ord fra en LUKKET liste («20 rot-forankrede kataloger», «13 påkrevde E3-handlinger», «5 nye linjer»); «N linjer», «N regler»
 * og «N handlinger» er med uten ledd (reviewerens D01-klasse: en NY setning med et tall ved siden av et begrep som ingen har festet). Et tall rett etter en bokstav eller bindestrek (`R7`, `fix3`) er aldri et antall.
 */
const COUNT_PATTERNS: readonly RegExp[] = [
  /(?<![\d./A-Za-z-])(\d+) (?:(?:nye|påkrevde|rot-forankrede|hardkodede|forbudte|navngitte|representative|forankrede|alle) ){0,3}(?:fil-sonder|katalog-sonder|sonder|mønstre|regex-mønstre|regex-oppføringer|manifest-regler|manifestregler|regler|`exact`-regler|`prefix`-regler|kataloger|linjer|handlinger|E3-handlinger)(?![\w-])/g,
  /(?<![\d./])(\d+) -> (\d+)/g,
  /(?<![\d./])(\d+) etter fix\d/g,
  /(?<![\d./])(\d+) av (\d+) (?:handlinger|har sti-dekning)/g,
  /hvorav (\d+) har sti-dekning/g
];

/** Funn for en runbook-tekst: fragmenter som mangler, og tall ved siden av begrepene som står utenfor et festet fragment. Tom liste = i orden. */
function problems(text: string, fragments: readonly string[]): string[] {
  const out: string[] = [];
  let rest = text;
  for (const f of fragments) {
    if (!text.includes(f)) out.push(`fragment mangler: ${f.slice(0, 120)}`);
    rest = rest.split(f).join("␟");
  }
  for (const m of MEASURED_UNPINNED) rest = rest.split(m).join("␟");
  for (const rx of COUNT_PATTERNS) {
    for (const m of rest.matchAll(rx)) out.push(`ufestet tall: «${m[0]}» (…${rest.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + m[0].length + 20).replace(/\n/g, " ")}…)`);
  }
  return out;
}

describe("A: tallene dokumentene omtaler er lest fra koden og stadietallene er festet", () => {
  it("A1: de endelige tallene (versjon 1): 723 fil-sonder, 51 katalog-sonder, 182 mønstre (131 regex + 48 rot-forankrede kataloger + 3 på alle nivåer), 628 manifestregler (172 under skjemaets tak på 800), 13 E3-handlinger hvorav 8 med sti-dekning", () => {
    expect(n).toEqual({ probes: 723, dirProbes: 51, patterns: 182, roots: 48, names: 3, regex: 131, rules: 628, e3Actions: 13, withPaths: 8, cap: 800 });
  });

  it("A2: stadietallene (fix3, fix4, fix5 og WP-E3PP) er de festede prefiksene: lengdene i dokumentene er sha256-festede prefikser av listene i koden", () => {
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, S3.probes))).toBe(PINS.probes127);
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, S4.probes))).toBe(PINS.probes162);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, S3.dirProbes))).toBe(PINS.dirProbes19);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, S4.dirProbes))).toBe(PINS.dirProbes23);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, S3.roots))).toBe(PINS.roots16);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, S4.roots))).toBe(PINS.roots20);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, S3.patterns))).toBe(PINS.patterns53);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, S4.patterns))).toBe(PINS.patterns65);
    expect(sha(rules.slice(0, S3.rules))).toBe(PINS.rules102);
    expect(sha(rules.slice(0, S4.rules))).toBe(PINS.rules137);
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, S5.probes))).toBe(PINS.probes167);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, S5.dirProbes))).toBe(PINS.dirProbes23);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, S5.roots))).toBe(PINS.roots20);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, S5.patterns))).toBe(PINS.patterns67);
    expect(sha(rules.slice(0, S5.rules))).toBe(PINS.rules142);
    expect(sha(REQUIRED_PROTECTED_PROBES.slice(0, SE.probes))).toBe(PINS.probes571);
    expect(sha(REQUIRED_PROTECTED_DIRECTORY_PROBES.slice(0, SE.dirProbes))).toBe(PINS.dirProbes40);
    expect(sha([...PROTECTED_DIRECTORY_ROOTS].slice(0, SE.roots))).toBe(PINS.roots37);
    expect(sha(FORBIDDEN_PATH_PATTERNS.map(String).slice(0, SE.patterns))).toBe(PINS.patterns141);
    expect(sha(rules.slice(0, SE.rules))).toBe(PINS.rules496);
    // differansene dokumentene bruker: fix4 = 8 regex + 4 kataloger (12 mønstre), 35 sonder (31 navngitte + 4 representative), 4 katalogsonder, 35 regler (31 exact + 4 prefix); fix5 = 2 mønstre, 5 sonder, 5 regler; WP-E3PP (med WP-MC13b sine revisjonskjedefiler, begge kompletthetsgjennomgangenes filer og håndhevingsfilene fra WP-MC6b og WP-MC9, og sporet for skrivinger (WP-SECFIX25) og porten for utgående oppslag (WP-SECFIX29)) = 57 regex + 17 kataloger (74 mønstre), 404 sonder, 17 katalogsonder, 354 regler
    expect(d4).toEqual({ patterns: 12, roots: 4, regex: 8, probes: 35, dirs: 4, named: 31, rules: 35, exact: 31 });
    expect(d5).toEqual({ patterns: 2, probes: 5, rules: 5 });
    expect(dE).toEqual({ patterns: 74, roots: 17, regex: 57, probes: 404, dirs: 17, rules: 354, exact: 312, dirPrefix: 18, familyPrefix: 23, basename: 1, suffix: 0 });
    // WP-E3SWEEP (med kjede 13) = 30 regex + 11 kataloger (41 mønstre), 152 sonder, 11 katalogsonder, 132 regler
    expect(dS).toEqual({ patterns: 41, roots: 11, regex: 30, probes: 152, dirs: 11, rules: 132, exact: 112, dirPrefix: 11, familyPrefix: 7, basename: 1, suffix: 1 });
  });

  it("A3: CODEOWNERS-utkastet har én linje pr. manifestregel (alle mønstrene er unike), og eksemplene i signeringsrunbooken er ekte linjer i utkastet", () => {
    const draft = read("ops/security/github-governance/CODEOWNERS.draft");
    const lines = draft.split("\n").filter((l) => l !== "" && !l.startsWith("#"));
    expect(lines).toHaveLength(n.rules);
    expect(new Set(lines).size).toBe(n.rules);
    const signing = read(SIGNING);
    for (const example of [
      "/modules/empire/src/", "/modules/core/src/platform-secrets/", "/packages/provider-adapters/src/oidc/", "/modules/core/src/testing/schema-classes/",
      "/apps/api/src/oidc-routes.ts", "/modules/core/src/services/device-service.ts", "/apps/api/src/watchdog-heartbeat.ts",
      "/config/security/", "/modules/core/src/connections/", "/apps/api/src/kill-switch-brake.ts"
    ]) {
      expect(lines, example).toContain(`${example} @PLATFORM-OPERATOR`);
      expect(signing, example).toContain(`\`${example}\``);
    }
  });
});

describe("B: begge runbooks sier nøyaktig det koden sier (F-3)", () => {
  it("B1: WPEV0_AUTHORITY_HARDENING.md: alle tallsetninger er festede fragmenter, og ingen tall står ufestet ved siden av et begrep", () => {
    expect(problems(read(HARDENING), HARDENING_FRAGMENTS)).toEqual([]);
  });

  it("B2: EV0_CONSTITUTION_SIGNING.md: alle tallsetninger er festede fragmenter, og ingen tall står ufestet ved siden av et begrep", () => {
    expect(problems(read(SIGNING), SIGNING_FRAGMENTS)).toEqual([]);
  });

  it("B3: ingen av de to runbookene beholder gamle sluttall (162/167/684 fil-sonder, 137/142/591 regler, 65/67 mønstre som «endelige»)", () => {
    for (const doc of [read(HARDENING), read(SIGNING)]) {
      expect(doc).not.toMatch(/\b162 fil-sonder\b/);
      expect(doc).not.toMatch(/\(137 regler/);
      expect(doc).not.toMatch(/\*\*65 hardkodede/);
      expect(doc).not.toMatch(/\*\*137 manifest-regler/);
      expect(doc).not.toMatch(/\*\*167 fil-sonder\*\*|Manifestet dekker 167 /);
      expect(doc).not.toMatch(/\(142 regler/);
      expect(doc).not.toMatch(/\*\*67 hardkodede/);
      expect(doc).not.toMatch(/\*\*142 manifest-regler/);
      expect(doc).not.toMatch(/\*\*684 fil-sonder\*\*|Manifestet dekker 684 /);
      expect(doc).not.toMatch(/\(591 regler|\*\*591 manifest-regler/);
    }
  });
});

describe("C: følsomhet: å endre ETT tall i ETT fragment i den virkelige runbooken gir et funn (mutant D01 og alle like)", () => {
  const cases: Array<[string, string, readonly string[]]> = [[HARDENING, read(HARDENING), HARDENING_FRAGMENTS], [SIGNING, read(SIGNING), SIGNING_FRAGMENTS]];

  it("C1: grunnlinjen er ren for begge dokumentene (ellers er C2 meningsløs)", () => {
    for (const [name, text, fragments] of cases) expect(problems(text, fragments), name).toEqual([]);
  });

  it("C2: for HVERT tall i HVERT fragment: tallet økt med 1 i runbooken gir minst ett funn (inkludert D01: «162 fil-sonder» -> «161»)", () => {
    let mutations = 0;
    for (const [name, text, fragments] of cases) {
      for (const fragment of fragments) {
        const at = text.indexOf(fragment);
        expect(at, `${name}: ${fragment.slice(0, 60)}`).toBeGreaterThanOrEqual(0);
        for (const m of fragment.matchAll(/\d+/g)) {
          for (const delta of [1, -1]) {
            const value = Number(m[0]) + delta;
            if (value < 0) continue;
            const mutatedFragment = `${fragment.slice(0, m.index)}${value}${fragment.slice((m.index ?? 0) + m[0].length)}`;
            const mutated = `${text.slice(0, at)}${mutatedFragment}${text.slice(at + fragment.length)}`;
            expect(problems(mutated, fragments).length, `${name}: «${fragment.slice(0, 70)}» tall ${m[0]} -> ${value}`).toBeGreaterThan(0);
            mutations++;
          }
        }
      }
    }
    expect(mutations).toBeGreaterThan(150);
  });

  it("C3: D01 spesifikt: «549 fil-sonder» -> «548 fil-sonder» i signeringsrunbooken, og et tall lagt til i en ufestet setning, gir funn", () => {
    const signing = read(SIGNING);
    expect(signing).toContain(`${n.probes} fil-sonder`);
    expect(problems(signing.replace(`${n.probes} fil-sonder`, `${n.probes - 1} fil-sonder`), SIGNING_FRAGMENTS).length).toBeGreaterThan(0);
    expect(problems(`${signing}\nEn ny setning med 99 katalog-sonder.\n`, SIGNING_FRAGMENTS).length).toBeGreaterThan(0);
    expect(problems(`${signing}\nOg (61 -> 62) pil.\n`, SIGNING_FRAGMENTS).length).toBeGreaterThan(0);
  });
});
