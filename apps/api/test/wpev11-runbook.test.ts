import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAINTENANCE_JOBS, OUTCOME_EXPORT_MAX_ROWS, OUTCOME_RETENTION_DEFAULT_DAYS, OUTCOME_RETENTION_MAX_DAYS, OUTCOME_RETENTION_MIN_DAYS } from "@jarvis/contracts";
import { scanForSecrets } from "@jarvis/core";
import { ERASURE_CATALOGUE_VERSION, ERASURE_RETAINED } from "@jarvis/erasure";
import { DAILY_SCHEDULER_CLAIM_LEASE_MINUTES, DAILY_SCHEDULER_MAX_ATTEMPTS } from "@jarvis/tool-gateway";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { RETENTION_JOBS } from "../src/control-center/privacy.ts";
import { MAX_EXPERIMENTS_PER_TENANT_RUN, SKIP_REASONS } from "../src/outcome-ledger-projector.ts";
import { MAX_CLAIM_LINES, OUTCOME_LEDGER_FLAG, OUTCOME_LEDGER_JOB, OUTCOME_LEDGER_SWEEP_HOUR, SWEEP_TENANT_LIMIT } from "../src/outcome-ledger-wiring.ts";

/**
 * WP-EV11 punkt 10: dokumentvakt for `docs/runbooks/WPEV11_OUTCOME_LEDGER.md`. Runbooken er en del av leveransen (hva som ER koblet og ikke, aktivering, tilbakerulling, ærlig NOT VERIFIED/DEFERRED/PARTIAL) og skal ikke råtne uten at noe feiler:
 *  A. STRUKTUR OG ÆRLIGHET: seksjonene i fast rekkefølge, statusordene, «VERIFIED» kun i nektende sammenhenger, ingen plassholdere, og ingen e-poster/telefon/URL-er/IP-er/personnavn/hemmeligheter (offentlig repo).
 *  B. DOKUMENTET FØLGER KODEN: hver sti den nevner finnes; flagg, jobb, miljøvariabler, tall, lukkede koder og logglinjer er KODENS (en endret verdi i koden uten dokumentasjon feller testen).
 *  C. DET SOM ER DEFERRED ER FORTSATT SANT: jobben står ikke i personvernsenteret, EV-11 står ikke i kontrollsenterets porter, ingen rute eller annen fil kobler lageret, og læringsfasene og den frosne gulvregelen er urørt.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPEV11_OUTCOME_LEDGER.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const wiring = read("apps/api/src/outcome-ledger-wiring.ts");

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

/** Tekst fra en overskrift (første treff) til neste overskrift på samme nivå. */
function section(heading: RegExp, level = "## "): string {
  const start = doc.search(heading);
  expect(start, `fant ikke seksjonen ${String(heading)}`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(doc.indexOf("\n", start) + 1);
  const end = rest.search(new RegExp(`^${level}`, "m"));
  return end < 0 ? rest : rest.slice(0, end);
}

/** Et heltall slik runbooken kan skrive det: «20000», «20 000». */
const numberForms = (n: number): string[] => {
  const plain = String(n);
  const spaced = plain.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return plain === spaced ? [plain] : [plain, spaced];
};
const mentionsNumber = (text: string, n: number): boolean => numberForms(n).some((f) => text.includes(f));

describe("A: struktur og ærlighet", () => {
  it("har seksjonene 1-15 i fast rekkefølge og underseksjonene 7.1-7.4", () => {
    const headings = [...doc.matchAll(/^## (.+)$/gm)].map((m) => m[1] as string);
    const expected = [
      /^1\. Hva er koblet og hva er ikke koblet$/, /^2\. Filene$/, /^3\. Modellen$/, /^4\. Påstandsvakten/, /^5\. Erfaringsmotoren/, /^6\. Personvern og sletting$/, /^7\. Koblingen i `apps\/api`$/, /^8\. Aktivering/, /^9\. Tilbakerulling$/,
      /^10\. Risikoklasse per handling/, /^11\. Idempotens, samtidighet og klokker$/, /^12\. Sikkerhetsflater endret/, /^13\. Hva er DEFERRED eller PARTIAL/, /^14\. Tester og NOT VERIFIED$/, /^15\. Eierhandlinger/
    ];
    expect(headings, headings.join(" | ")).toHaveLength(expected.length);
    expected.forEach((re, i) => expect(headings[i], `seksjon ${i + 1}`).toMatch(re));
    const subs = [...section(/^## 7\. /m).matchAll(/^### (.+)$/gm)].map((m) => m[1] as string);
    expect(subs).toEqual(["7.1 Flagget og oppstartskontrollen", "7.2 Rapportseksjonen EV-11", "7.3 Jobben `evolution-outcome-ledger-sweep`", "7.4 Første produsent: vekst-eksperimenter"]);
  });

  it("har statustabellen med de ærlige ordene (BUILT/WIRED/DORMANT/PARTIAL/DEFERRED/NOT VERIFIED) og aldri en påstand om at noe er verifisert i drift", () => {
    const head = doc.slice(0, doc.indexOf("## 1. "));
    expect(head).toContain("**Status (etter del 2): DORMANT og `NOT VERIFIED`.**");
    expect(head).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    for (const word of ["**BUILT**", "**WIRED", "DORMANT som standard", "**PARTIAL**", "**DEFERRED**", "`NOT VERIFIED`"]) expect(head, word).toContain(word);
    expect(head).toContain(`**WIRED bak \`${OUTCOME_LEDGER_FLAG}=on\`, DORMANT som standard, \`NOT VERIFIED\`**`);
    // «VERIFIED» står bare i nektende sammenhenger og i variabelnavnet JARVIS_EV_VERIFIED_GATES
    expect(doc.replace(/NOT VERIFIED/g, "")).not.toMatch(/\bVERIFIED\b/);
    expect(doc).not.toMatch(/\b(produksjonsklar|verifisert i drift|bekreftet på NAS)\b/i);
    const deferred = section(/^## 13\. /m);
    expect(deferred).toContain("**DEFERRED:**");
    expect(deferred).toContain("**PARTIAL:**");
  });

  it("har ingen plassholdere, og er så utfyllende som en runbook skal være", () => {
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX|«…»|<fyll|\?\?\?/);
    expect(doc.length).toBeGreaterThan(18_000);
    for (const heading of ["Aktivering", "Tilbakerulling", "NOT VERIFIED", "Eierhandlinger"]) expect(doc).toContain(heading);
  });

  it("har ingen e-postadresser, telefonnumre, URL-er, IP-adresser, hemmeligheter eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(doc).not.toMatch(/\+?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b(?!\d)/);
    expect(doc).not.toMatch(/https?:\/\//);
    expect(doc).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
    expect(scanForSecrets(doc).findings).toEqual([]);
  });
});

describe("B: dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes), og de to koblingsfilene og runbooken selv er nevnt", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(20); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const file of ["apps/api/src/outcome-ledger-wiring.ts", "apps/api/src/outcome-ledger-projector.ts", "apps/api/test/wpev11-runbook.test.ts"]) expect(doc, file).toContain(file);
    // migrasjonen runbooken kaller 285 er den som finnes (stinavnet står ikke som strengliteral her: tabellnavn-vakten i importgrafen teller slike)
    expect(doc).toMatch(/modules\/core\/src\/db\/migrations\/285_[a-z_]+\.sql/);
    expect(readdirSync(join(ROOT, "modules/core/src/db/migrations")).filter((f) => f.startsWith("285_"))).toHaveLength(1);
  });

  it("flagget, jobben og miljøvariablene er kodens: kun api (aldri workeren), og jobben er klassifisert i MAINTENANCE_JOBS", () => {
    expect(OUTCOME_LEDGER_FLAG).toBe("JARVIS_EV_OUTCOME_LEDGER");
    expect(OUTCOME_LEDGER_JOB).toBe("evolution-outcome-ledger-sweep");
    for (const name of [OUTCOME_LEDGER_FLAG, "JARVIS_EV_OUTCOME_RETENTION_DAYS"]) {
      expect(doc, name).toContain(name);
      expect(SERVICE_ENV.api, name).toContain(name);
      for (const service of ["worker", "voice", "browser"] as const) expect(SERVICE_ENV[service], `${service} ${name}`).not.toContain(name);
    }
    // WP-EV8 del a: `migrate` kjører eierens utgivelses-CLI, som leser KUN flagget (lesingen av vellykkede utfall til SLO-rapporten), aldri oppbevaringen.
    expect(SERVICE_ENV.migrate).toContain(OUTCOME_LEDGER_FLAG);
    expect(SERVICE_ENV.migrate).not.toContain("JARVIS_EV_OUTCOME_RETENTION_DAYS");
    expect(doc).toContain(`\`${OUTCOME_LEDGER_JOB}\``);
    expect(MAINTENANCE_JOBS).toContain(OUTCOME_LEDGER_JOB);
    expect(read("apps/api/src/main.ts")).toContain(`new DailyScheduler(pool, "${OUTCOME_LEDGER_JOB}", ${OUTCOME_LEDGER_SWEEP_HOUR})`);
    expect(doc).toContain(`new DailyScheduler(pool, "${OUTCOME_LEDGER_JOB}", ${OUTCOME_LEDGER_SWEEP_HOUR})`);
    expect(doc).toContain(`kl. ${String(OUTCOME_LEDGER_SWEEP_HOUR).padStart(2, "0")}`);
  });

  it("tallene i dokumentet er kodens: oppbevaring, eksporttak, tak per kjøring, påstandslinjer og planleggerens forsøk og lease", () => {
    const retention = section(/^## 6\. /m);
    expect(retention).toContain(`standard ${OUTCOME_RETENTION_DEFAULT_DAYS} dager`);
    expect(retention).toContain(`${OUTCOME_RETENTION_MIN_DAYS} til ${OUTCOME_RETENTION_MAX_DAYS}`);
    expect(mentionsNumber(retention, OUTCOME_EXPORT_MAX_ROWS)).toBe(true);
    const wired = section(/^## 7\. /m);
    expect(wired).toContain(`${OUTCOME_RETENTION_MIN_DAYS} til ${OUTCOME_RETENTION_MAX_DAYS}`);
    expect(wired).toContain(`høyst ${SWEEP_TENANT_LIMIT} per kjøring`);
    expect(wired).toContain(`Høyst ${MAX_EXPERIMENTS_PER_TENANT_RUN} eksperimenter per tenant per kjøring`);
    expect(wired).toContain(`høyst ${MAX_CLAIM_LINES}`);
    expect(wired).toContain(`høyst ${DAILY_SCHEDULER_MAX_ATTEMPTS} forsøk per dag`);
    expect(wired).toContain(`etter ${DAILY_SCHEDULER_CLAIM_LEASE_MINUTES} minutter`);
    expect(doc).toContain("endret ikke `ERASURE_CATALOGUE_VERSION` (den er senere hevet til 5");
    expect(ERASURE_CATALOGUE_VERSION).toBe(5);
  });

  it("de lukkede kodene og logglinjene i dokumentet er kodens (hoppe-årsaker, konfigurasjonskoder, oppstarts- og sveipelinjer)", () => {
    for (const reason of SKIP_REASONS) expect(section(/^### 7\.4 /m, "##"), reason).toContain(`\`${reason}\``);
    for (const code of ["ev11_flag_invalid", "ev11_retention_days_invalid"]) {
      expect(doc, code).toContain(`\`${code}\``);
      expect(wiring, code).toContain(`"${code}"`);
    }
    for (const line of [
      "ev11_outcomes_enabled", "ev11_outcomes_sweep_completed", "ev11_outcomes_projection_failed", "ev11_outcomes_retention_failed", "ev11_outcomes_config_invalid_refusing_to_start", "ev11_outcomes_startup_failed_refusing_to_start"
    ]) {
      expect(doc, line).toContain(`\`${line}\``);
      expect(wiring, line).toContain(`"${line}"`);
    }
    // alle logglinjene koden kan skrive er dokumentert (ingen ukjent linje i koblingen)
    const emitted = new Set([...wiring.matchAll(/msg: "(ev11_[a-z_]+)"/g)].map((m) => m[1] as string));
    for (const line of emitted) expect(doc, line).toContain(line);
  });

  it("programindeksen sier det samme som runbooken: dormant, NOT_VERIFIED, begge koblingsfilene som kodestier, og runbooken som eierens runbook", () => {
    const component = JSON.parse(read("config/program/components/ev.outcome-ledger.json")) as { runtime_state: string; verification: string; code_paths: string[]; owner: { runbook: string }; dependencies: Array<{ component_id: string }> };
    expect(component.runtime_state).toBe("dormant");
    expect(component.verification).toBe("NOT_VERIFIED");
    expect(component.code_paths).toEqual(expect.arrayContaining(["apps/api/src/outcome-ledger-wiring.ts", "apps/api/src/outcome-ledger-projector.ts"]));
    expect(component.owner.runbook).toBe("docs/runbooks/WPEV11_OUTCOME_LEDGER.md");
    expect(component.dependencies.map((d) => d.component_id)).toEqual(expect.arrayContaining(["core.memory", "ua.growth"]));
    const api = JSON.parse(read("config/program/components/core.api.json")) as { dependencies: Array<{ component_id: string }> };
    expect(api.dependencies.map((d) => d.component_id)).toContain("ev.outcome-ledger");
  });
});

describe("C: det som er DEFERRED er fortsatt sant", () => {
  it("jobben er ikke listet i personvernsenterets RETENTION_JOBS, og EV-11 er ikke en port i kontrollsenterets evolusjonsside", () => {
    expect(RETENTION_JOBS.map((j) => j.job)).not.toContain(OUTCOME_LEDGER_JOB);
    expect(read("apps/api/src/control-center/evolution.ts")).not.toMatch(/ev: "EV-11"/);
    expect(section(/^## 13\. /m)).toContain("`RETENTION_JOBS`");
    expect(section(/^## 13\. /m)).toContain("`PORTS`");
  });

  it("ingen rute eller annen api-fil kobler lageret: kun koblingen, projektoren, oppstartskallet i main.ts og utgivelses-CLI-ens lesing av vellykkede utfall (WP-EV8) nevner det", () => {
    const mentioners = readdirSync(join(ROOT, "apps/api/src"), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ts|mjs|js)$/.test(e.name))
      .map((e) => join(e.parentPath, e.name).slice(ROOT.length + 1))
      .filter((path) => /outcome[-_]ledger/i.test(readFileSync(join(ROOT, path), "utf8")))
      .sort();
    expect(mentioners).toEqual(["apps/api/src/main.ts", "apps/api/src/outcome-ledger-projector.ts", "apps/api/src/outcome-ledger-wiring.ts", "apps/api/src/release-main.ts"]);
    // CLI-en henter KUN lesingen (`successTaskReaderFromEnv`) gjennom koblingen: ingen skriver, jobb eller seksjon.
    expect(read("apps/api/src/release-main.ts").match(/outcome-ledger-wiring\.ts/g)).toHaveLength(1);
    expect(read("apps/api/src/release-main.ts")).toContain('import { successTaskReaderFromEnv } from "./outcome-ledger-wiring.ts";');
    expect(read("apps/api/src/release-main.ts")).not.toMatch(/OutcomeRecorder|runOutcomeRetention|startOutcomeLedger|outcomeLedgerOrExit/);
    expect(read("apps/api/src/server.ts")).not.toMatch(/outcome[-_]ledger/i);
    expect(doc).toMatch(/ingen ny rute/i);
  });

  it("læringsfasene, den frosne gulvregelen og lese-/beredskapsveiene er urørt (forslagene står i leveringsrapporten, ikke i koden)", () => {
    for (const file of ["packages/contracts/src/learning-phases.ts", "packages/contracts/src/program/frozen-rules.ts", "packages/contracts/src/readiness.ts"]) {
      if (existsSync(join(ROOT, file))) expect(read(file), file).not.toMatch(/outcome[-_]?ledger|single-outcome/i);
    }
    expect(doc).toContain("`learning-phases.ts`");
    expect(doc).toContain("`MANIFEST_MINIMUMS`");
  });

  it("lageret står ikke i erasure-katalogen over det som består (det slettes av erasure-planen)", () => {
    expect(JSON.stringify(ERASURE_RETAINED)).not.toMatch(/outcome[-_]ledger/i);
    expect(read("modules/erasure/src/plan.ts")).toMatch(/outcome_ledger_observations/);
  });
});
