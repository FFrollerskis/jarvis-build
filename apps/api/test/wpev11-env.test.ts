import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAINTENANCE_JOBS } from "@jarvis/contracts";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { OUTCOME_LEDGER_FLAG, OUTCOME_LEDGER_JOB, OUTCOME_LEDGER_SWEEP_HOUR } from "../src/outcome-ledger-wiring.ts";

/**
 * WP-EV11 punkt 8: KOBLINGEN er flagget og er minst mulig. Kildevakter (filene leses som tekst) som låser at:
 *  - `JARVIS_EV_OUTCOME_LEDGER` står i api sitt manifest og i migrate sitt (utgivelses-CLI-en leser vellykkede utfall til SLO-rapporten, WP-EV8), `JARVIS_EV_OUTCOME_RETENTION_DAYS` kun i api sitt, i compose og i `.env.example` (kommentert, AV), og flagget leses KUN i koblingen (aldri i `main.ts`, aldri i en annen kildefil);
 *  - `main.ts` har nøyaktig de tre tilleggene (bygging av koblingen, ÉN betinget spredning av seksjonen i `evolutionSourceDeps`, ÉN betinget jobb) og aldri importerer pakken direkte;
 *  - jobben er klassifisert (`MAINTENANCE_JOBS`) og er fra WP-MC9a et ordinært `run…ForAllTenants`-sveip (`runOutcomeLedgerSweepForAllTenants`, sveipregisterets rad 24: d442-mønsteret og dens liste gjelder den);
 *  - `apps/worker`, `evolution-source.ts` og Evolusjon-senteret kjenner ikke lageret (seksjonen kommer inn kun via den eksisterende `extraSections`-kroken).
 * Kjøretidsbeviset (ekte Postgres, ekte komposisjon) er `wpev11-flow-db.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene (samme grep som `wph3-memory-data-env.test.ts`). */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const read = (path: string): string => code(raw(path));
const MAIN = read("apps/api/src/main.ts");
const FLAG = "JARVIS_EV_OUTCOME_LEDGER";
const RETENTION = "JARVIS_EV_OUTCOME_RETENTION_DAYS";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name === "var") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|mjs|js)$/.test(name)) out.push(path);
  }
  return out;
}
const sources = (...roots: string[]): string[] => roots.flatMap((r) => walk(join(ROOT, r))).filter((f) => !f.includes("/test/") && !f.includes("/node_modules/"));
const rel = (file: string): string => file.slice(ROOT.length);

describe("variablene: api (og flagget i migrate), compose og `.env.example` (kommentert, AV)", () => {
  it("begge står i api sitt manifest; KUN flagget står også i migrate (utgivelses-CLI-en leser vellykkede utfall), og worker, voice og browser får ingen av dem", () => {
    for (const name of [FLAG, RETENTION]) {
      expect(SERVICE_ENV.api, name).toContain(name);
      for (const service of ["worker", "voice", "browser"] as const) expect(SERVICE_ENV[service], `${service} ${name}`).not.toContain(name);
    }
    expect(SERVICE_ENV.migrate).toContain(FLAG);
    expect(SERVICE_ENV.migrate, "oppbevaringen gjelder kun api (CLI-en har verken jobb eller skriver)").not.toContain(RETENTION);
    expect(OUTCOME_LEDGER_FLAG).toBe(FLAG);
  });

  it("compose har nøyaktig én linje per tjeneste og variabel (generert fra manifestet), og verdiene er tomme som standard (`${NAVN:-}`)", () => {
    const compose = raw("infra/local/docker-compose.yml").split("\n");
    for (const [name, services] of [[FLAG, 2], [RETENTION, 1]] as const) {
      const lines = compose.filter((l) => l.trim().startsWith(`${name}:`));
      expect(lines, name).toHaveLength(services);
      for (const line of lines) expect(line.trim(), name).toBe(`${name}: "\${${name}:-}"`);
    }
  });

  it("`.env.example` dokumenterer begge, kun som kommentar (ingen aktiv verdi), med AV som oppgitt standard", () => {
    const example = raw(".env.example").split("\n");
    for (const name of [FLAG, RETENTION]) {
      const lines = example.filter((l) => l.includes(name));
      expect(lines.length, name).toBeGreaterThan(0);
      for (const line of lines) expect(line, line).not.toMatch(new RegExp(`^\\s*${name}=\\S`));
    }
    expect(example).toContain(`# ${FLAG}=off`);
    expect(example).toContain(`# ${RETENTION}=365`);
  });
});

describe("flagget leses KUN i koblingen", () => {
  it("den bokstavelige variabelen står i kode bare der den defineres (koblingen og oppbevaringsmodulen), aldri i `main.ts`, `worker` eller en annen kildefil", () => {
    const all = sources("apps", "modules", "packages", "ops");
    expect(all.filter((f) => read(rel(f)).includes(`"${FLAG}"`)).map(rel).sort()).toEqual(["apps/api/src/outcome-ledger-wiring.ts"]);
    expect(all.filter((f) => read(rel(f)).includes(`"${RETENTION}"`)).map(rel).sort()).toEqual(["modules/outcome-ledger/src/retention-config.ts"]);
    expect(MAIN).not.toContain(FLAG);
    expect(MAIN).not.toContain(RETENTION);
  });

  it("bakgrunnsprosessen (`worker-main.ts`) kjenner verken flagget, koblingen eller pakken: jobben og seksjonen finnes kun i api-prosessen", () => {
    const worker = read("apps/api/src/worker-main.ts");
    expect(worker.length).toBeGreaterThan(1000);
    expect(worker).not.toMatch(/JARVIS_EV_OUTCOME|outcome-ledger|outcomeLedger|outcome_ledger|OutcomeLedger/);
  });

  it("`evolution-source.ts`, Evolusjon-senteret og beredskapsreglene kjenner ikke lageret: seksjonen kommer inn kun via den eksisterende `extraSections`-kroken", () => {
    for (const path of ["apps/api/src/evolution-source.ts", "apps/api/src/control-center/evolution.ts", "modules/self-modification/src/evolution/readiness.ts", "modules/executive/src/evolution/report.ts"]) {
      expect(read(path), path).not.toMatch(/outcome-ledger|outcomeLedger|outcome_ledger|OUTCOME_LEDGER|JARVIS_EV_OUTCOME/);
    }
    // «EV-11 utfallslæring» (den SOVENDE delen i beredskapsreglene) er uendret: lageret er evidens og aktiverer den ikke (L6). Kravene og listen over verifiserte porter er urørt.
    const readiness = read("modules/self-modification/src/evolution/readiness.ts");
    expect(readiness).toMatch(/"EV-11": \{/);
    expect(readiness).not.toMatch(/outcome_ledger_|OutcomeLedger|ev11_/);
  });
});

describe("main.ts: nøyaktig tre tillegg, og AV er identisk med main", () => {
  it("koblingen bygges ÉN gang, rett etter tilkoblingsregisteret, med `pool`, `\"api\"` og `process.env` (samme form som de andre `…OrExit`)", () => {
    expect(MAIN.match(/outcomeLedgerOrExit\(/g)).toHaveLength(1);
    expect(MAIN).toMatch(/const connections = await connectionsOrExit\(pool, "api", process\.env\);\s*const outcomeLedger = await outcomeLedgerOrExit\(pool, "api", process\.env\);/);
    expect(MAIN.match(/import \{ outcomeLedgerOrExit, runOutcomeLedgerSweepForAllTenants \} from "\.\/outcome-ledger-wiring\.ts";/g)).toHaveLength(1);
  });

  it("`main.ts` importerer aldri pakken (verken lese- eller skrive-flaten) og bruker kun disse seks forekomstene av `outcomeLedger`", () => {
    expect(MAIN).not.toMatch(/@jarvis\/outcome-ledger/);
    expect(MAIN).not.toMatch(/OutcomeRecorder|PgOutcomeLedgerReader|runOutcomeRetention|projectTenant/);
    // const + (betingelse og verdi i spredningen) + `enabled` + `sweep` (fra WP-MC9a: jobben får `outcomeLedger.sweep`, ikke metoden `runSweep`) + `successTasks` (WP-EV2: lesingen av vellykkede utfall, kun når flagget er på)
    expect(MAIN.match(/\boutcomeLedger\b/g)).toHaveLength(6);
  });

  it("seksjonen spres inn i `evolutionSourceDeps` KUN betinget (AV = ingen nøkkel = rapporten er identisk med main), og det er den eneste `extraSections` i hele main.ts", () => {
    expect(MAIN.match(/\.\.\.\(outcomeLedger\.section \? \{ extraSections: \[outcomeLedger\.section\] \} : \{\}\)/g)).toHaveLength(1);
    expect(MAIN.match(/\bextraSections\b/g)).toHaveLength(1);
    const block = MAIN.slice(MAIN.indexOf("const evolutionSourceDeps: EvolutionSourceDeps = {"), MAIN.indexOf("const evolutionReports = createEvolutionReportProvider(evolutionSourceDeps);"));
    expect(block).toContain("...(outcomeLedger.section ?");
    expect(block.match(/\.\.\.\(/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("jobben registreres KUN med flagget PÅ, fast kl. 05, og kalles som sveipet `runOutcomeLedgerSweepForAllTenants` (WP-MC9a: et ordinært `run…ForAllTenants` med registerrad 24; d442-mønsteret og dens liste gjelder den, og metoden `runSweep` kalles ikke fra `main.ts`)", () => {
    const registrations = MAIN.match(/new DailyScheduler\(pool, "evolution-outcome-ledger-sweep", 5\)/g);
    expect(registrations).toHaveLength(1);
    expect(MAIN).toMatch(/if \(outcomeLedger\.enabled\) \{\s*new DailyScheduler\(pool, "evolution-outcome-ledger-sweep", 5\)\.start\(\(run\) => failOnSweepFailures\("evolution-outcome-ledger-sweep", \(failures\) => runOutcomeLedgerSweepForAllTenants\(outcomeLedger\.sweep, failures, run\)\)\);\s*\}/);
    expect(MAIN.match(/runOutcomeLedger\w*\(/g)).toEqual(["runOutcomeLedgerSweepForAllTenants("]);
    expect(MAIN).not.toMatch(/outcomeLedger\.runSweep/);
  });

  it("jobbnavn og klokkeslett i koblingen er de samme som i main.ts, og jobben er klassifisert som vedlikeholdsjobb (ny jobb krever bevisst klassifisering)", () => {
    expect(OUTCOME_LEDGER_JOB).toBe("evolution-outcome-ledger-sweep");
    expect(OUTCOME_LEDGER_SWEEP_HOUR).toBe(5);
    expect(MAIN).toContain(`"${OUTCOME_LEDGER_JOB}", ${OUTCOME_LEDGER_SWEEP_HOUR})`);
    expect(MAINTENANCE_JOBS).toContain(OUTCOME_LEDGER_JOB);
  });

  it("main.ts har fortsatt nøyaktig ÉN `createEvolutionReportProvider(` og ÉN `evolutionSourceDeps`-erklæring (WP-B3-vaktene)", () => {
    expect(MAIN.match(/createEvolutionReportProvider\(/g)).toHaveLength(1);
    expect(MAIN.match(/const evolutionSourceDeps: EvolutionSourceDeps = \{/g)).toHaveLength(1);
  });
});

describe("pakken er en avhengighet kun for api", () => {
  it("`apps/api/package.json` deklarerer `@jarvis/outcome-ledger` som workspace-avhengighet, og ingen annen app gjør det", () => {
    const api = JSON.parse(raw("apps/api/package.json")) as { dependencies: Record<string, string> };
    expect(api.dependencies["@jarvis/outcome-ledger"]).toBe("workspace:*");
    for (const app of readdirSync(join(ROOT, "apps")).filter((a) => a !== "api")) {
      let manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
      try {
        manifest = JSON.parse(raw(`apps/${app}/package.json`)) as typeof manifest;
      } catch {
        continue; // en app uten package.json har ingen avhengigheter å deklarere
      }
      expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }), app).not.toContain("@jarvis/outcome-ledger");
    }
  });
});
