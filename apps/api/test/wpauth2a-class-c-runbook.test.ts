import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLASS_C_COVERAGE } from "@jarvis/tool-gateway";

/**
 * WP-AUTH2a (K5/K8): DRIFT-TEST for runbooken `docs/runbooks/WPAUTH2A_CLASS_C.md`. Dekningstabellen i runbooken (alle klasse C-handlinger: handling, status, kode:linje, test) skal være NØYAKTIG den samme som
 * `CLASS_C_COVERAGE` i koden: samme nøkler, samme status og kategori, kodereferanser som faktisk peker på riktig linje, og testfiler som finnes. Endres koden uten at tabellen regenereres, feiler denne testen
 * og viser hva som avviker. Ren filtest (ingen database).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUNBOOK_PATH = "docs/runbooks/WPAUTH2A_CLASS_C.md";
const RUNBOOK = readFileSync(join(ROOT, RUNBOOK_PATH), "utf8");

interface Row { key: string; status: string; category: string | null; anchors: string; tests: string }

function coverageRows(): Row[] {
  const rows: Row[] = [];
  for (const line of RUNBOOK.split("\n")) {
    if (!/^\| `[a-z0-9_]+\.[a-z0-9_]+` \| `(covered|existing_chain|owner_override|deferred|internal_audited)` \| /.test(line)) continue;
    const cells = line.slice(2, -2).split(" | ");
    if (cells.length < 6) throw new Error(`tabellrad med feil antall kolonner: ${line.slice(0, 120)}`);
    const strip = (cell: string): string => cell.replace(/`/g, "");
    rows.push({ key: strip(cells[0]!), status: strip(cells[1]!), category: cells[2] === "-" ? null : strip(cells[2]!), anchors: cells[3]!, tests: cells[4]! });
  }
  return rows;
}

const ROWS = coverageRows();
const MANIFEST = Object.entries(CLASS_C_COVERAGE);

/** De åtte fra AUTH2a (§5 og §7 her), og de som WP-AUTH2b la til som `covered` (17 fra `sibling_of_covered` + 3 i del 2; kun §7 her, full tabell i AUTH2B-runbooken). */
const AUTH2A_COVERED = [
  "business.update_lead_status", "drive.create_file", "drive.move", "drive.rename", "drive.trash", "drive.update_content", "github.create_pr", "growth.set_campaign_status"
];
const AUTH2B_COVERED = [
  "business.close_lead", "business.close_opportunity", "business.defer_open_loop", "business.delete_lead", "business.delete_opportunity", "business.resolve_open_loop",
  "business.update_opportunity_stage", "comms.contacts_create", "comms.contacts_update", "comms.edit_message", "contract.set_status", "drive.create_folder",
  "growth.conclude_experiment", "growth.set_experiment_status", "operations.escalate_task", "operations.set_status", "product.set_status",
  // del 2 (D-41): `vercel.upsert_env`, `github.comment_on_issue` og den NYE handlingen `drive.untrash`
  "vercel.upsert_env", "github.comment_on_issue", "drive.untrash"
];
const AUTH2B_RUNBOOK = readFileSync(join(ROOT, "docs/runbooks/WPAUTH2B_CLASS_C_ADAPTERS.md"), "utf8");

function lineOf(relativeToModules: string, line: number): string {
  const path = join(ROOT, "modules", relativeToModules);
  expect(existsSync(path), `${relativeToModules} finnes ikke`).toBe(true);
  const lines = readFileSync(path, "utf8").split("\n");
  expect(line, `${relativeToModules}:${line} er utenfor filen`).toBeGreaterThanOrEqual(1);
  expect(line, `${relativeToModules}:${line} er utenfor filen`).toBeLessThanOrEqual(lines.length);
  return lines[line - 1] ?? "";
}

describe("runbooken er sannhetstro mot dekningsmanifestet (CLASS_C_COVERAGE)", () => {
  it("tabellen har NØYAKTIG en rad per klasse C-handling i manifestet - ingen manglende, ingen ekstra, ingen duplikater", () => {
    const keys = ROWS.map((r) => r.key);
    expect(new Set(keys).size, "duplikate rader").toBe(keys.length);
    expect([...keys].sort()).toEqual(Object.keys(CLASS_C_COVERAGE).sort());
    expect(ROWS.length).toBeGreaterThanOrEqual(100);
  });

  it("status og kategori i hver rad er lik manifestets", () => {
    for (const row of ROWS) {
      const entry = CLASS_C_COVERAGE[row.key]!;
      expect(row.status, row.key).toBe(entry.status);
      expect(row.category, row.key).toBe(entry.category ?? null);
    }
  });

  it("sumlinjen stemmer med manifestet (totalt og per status)", () => {
    const m = RUNBOOK.match(/\*\*Sum:\*\* (\d+) klasse C-handlinger = (\d+) `covered` \+ (\d+) `existing_chain` \+ (\d+) `owner_override` \+ (\d+) `internal_audited` \+ (\d+) `deferred`\./);
    expect(m, "sumlinjen mangler eller har endret format").not.toBeNull();
    const count = (status: string): number => MANIFEST.filter(([, e]) => e.status === status).length;
    expect(Number(m![1])).toBe(MANIFEST.length);
    expect([Number(m![2]), Number(m![3]), Number(m![4]), Number(m![5]), Number(m![6])]).toEqual([count("covered"), count("existing_chain"), count("owner_override"), count("internal_audited"), count("deferred")]);
  });

  it("hver kodereferanse (sti relativt til modules/, linje) peker på linjen som faktisk deklarerer handlingen", () => {
    for (const row of ROWS) {
      const anchors = [...row.anchors.matchAll(/`([A-Za-z0-9_./-]+):(\d+)`/g)].map((m) => ({ file: m[1]!, line: Number(m[2]) }));
      expect(anchors.length, `${row.key}: ingen kodereferanse`).toBeGreaterThanOrEqual(1);
      const seen = new Set<string>();
      for (const anchor of anchors) {
        const text = lineOf(anchor.file, anchor.line);
        if (anchor.file === "tool-gateway/src/class-c-coverage.ts") {
          expect(text.startsWith(`  "${row.key}": {`), `${row.key}: ${anchor.file}:${anchor.line} er ikke manifestlinjen (${text.slice(0, 60)})`).toBe(true);
          seen.add("coverage");
        } else if (anchor.file === "tool-gateway/src/class-c-pipeline.ts") {
          expect(text, `${row.key}: ${anchor.file}:${anchor.line}`).toContain("export function isClassCOwnerOverride");
          seen.add("owner");
        } else if (anchor.file === "growth/src/write/tool-factory.ts") {
          expect(text, `${row.key}: ${anchor.file}:${anchor.line}`).toContain("export function buildGrowthToolDefinitions");
          seen.add("chain");
        } else {
          expect(text, `${row.key}: ${anchor.file}:${anchor.line} er ikke adapterens deklarasjon`).toContain(`"${row.key}"`);
          seen.add("adapter");
        }
      }
      expect(seen.has("coverage"), `${row.key}: mangler manifestreferansen`).toBe(true);
      expect(seen.has("adapter"), `${row.key}: adapterreferanse kun for covered`).toBe(row.status === "covered");
      expect(seen.has("owner"), `${row.key}: eierreferanse kun for owner_override`).toBe(row.status === "owner_override");
      expect(seen.has("chain"), `${row.key}: kjedereferanse kun for existing_chain`).toBe(row.status === "existing_chain");
    }
  });

  it("hver testfil i tabellen finnes, og hver dekket handling har sin adaptertest", () => {
    const covered = ROWS.filter((r) => r.status === "covered");
    expect(covered.map((r) => r.key).sort()).toEqual([...AUTH2A_COVERED, ...AUTH2B_COVERED].sort());
    for (const row of ROWS) {
      const tests = [...row.tests.matchAll(/`([A-Za-z0-9_./-]+\.test\.ts)`/g)].map((m) => m[1]!);
      expect(tests.length, `${row.key}: ingen testreferanse`).toBeGreaterThanOrEqual(1);
      for (const test of tests) expect(existsSync(join(ROOT, test)), `${row.key}: ${test} finnes ikke`).toBe(true);
      if (row.status === "covered") expect(tests.some((t) => t.includes("class-c-adapter")), `${row.key}: adaptertest mangler`).toBe(true);
    }
  });

  it("de åtte AUTH2a-handlingene står også i adaptertabellen (§5), AUTH2b-handlingene kun i §7 og i AUTH2B-runbooken, og runbooken nevner flagget, modusene og at alt er NOT VERIFIED", () => {
    for (const key of AUTH2A_COVERED) {
      expect(RUNBOOK.split(`| \`${key}\` |`).length - 1, `${key}: skal stå i både §5 og §7`).toBe(2);
    }
    for (const key of AUTH2B_COVERED) {
      expect(RUNBOOK.split(`| \`${key}\` |`).length - 1, `${key}: AUTH2b-handlingen står kun i §7 her`).toBe(1);
      expect(AUTH2B_RUNBOOK, `${key}: mangler i AUTH2B-runbooken`).toContain(`| \`${key}\` |`);
    }
    for (const word of ["JARVIS_CLASS_C_PIPELINE", "observe", "enforce", "NOT VERIFIED", "DORMANT", "Rollback", "owner_override", "unobservable"]) expect(RUNBOOK, word).toContain(word);
    expect(RUNBOOK, "uoppløste plassholdere").not.toMatch(/@@[A-Z_]+@@/);
  });

  it("runbooken er norsk dokumentasjon uten hemmelighetslignende verdier eller lenker til slettede statusfiler", () => {
    expect(RUNBOOK).not.toMatch(/SESSION_LOG|HANDOFF_REPORT/);
    expect(RUNBOOK).not.toMatch(/(?:ghp|gho|sk-[a-z]{2,}|xox[bap])[-_][A-Za-z0-9]{16,}/);
  });
});

/**
 * WP-AUTH2b: DRIFT-TEST for før/etter-tabellen (§8) i `docs/runbooks/WPAUTH2B_CLASS_C_ADAPTERS.md`: alle 66 handlinger som sto `deferred` på main (`88791905`) pluss den nye `drive.untrash`. Etter-kolonnen skal være
 * manifestets status (og kategori for `deferred`), kodereferansene skal peke på linjen som deklarerer handlingen, og testforkortelsene skal være forklart og peke på filer som finnes. Endres manifestet eller en adapter uten at tabellen
 * regenereres, feiler testen. Ren filtest (ingen database).
 */
describe("AUTH2B-runbooken (§8): før/etter-tabellen for alle tidligere utsatte handlinger er sannhetstro mot manifestet", () => {
  const BEFORE_CATEGORIES = ["sibling_of_covered", "internal_registration", "no_readback_action", "async_effect", "finance_owner_gated", "effect_not_observable", "no_live_write_transport", "ny handling"];
  interface BeforeRow { key: string; before: string; after: string; segments: string[] }
  const beforeRows: BeforeRow[] = [];
  for (const line of AUTH2B_RUNBOOK.split("\n")) {
    const m = /^\| `([a-z0-9_]+\.[a-z0-9_]+)` \| `([a-z_ ]+)` \| (`[a-z_]+`(?: \/ `[a-z_]+`)?) \| (.+) \|$/.exec(line);
    if (m !== null && BEFORE_CATEGORIES.includes(m[2]!)) beforeRows.push({ key: m[1]!, before: m[2]!, after: m[3]!.replace(/`/g, ""), segments: m[4]!.split("; ") });
  }
  const legend = new Map<string, string>([...AUTH2B_RUNBOOK.matchAll(/\*\*([A-Z]{1,2})\*\* `([A-Za-z0-9_./-]+\.test\.ts)`/g)].map((m) => [m[1]!, m[2]!]));

  it("tabellen har 75 rader (66 utsatte på main + drive.untrash + eval_lab.set_budget + de tre autonomi-handlingene fra WP-AUTONOMY1 + de to telefonihandlingene fra WP-JX5a + de to sammenslåingsverktøyene fra WP-JX4b), uten duplikater, og alle står i manifestet", () => {
    const keys = beforeRows.map((r) => r.key);
    expect(new Set(keys).size, "duplikate rader").toBe(keys.length);
    expect(beforeRows).toHaveLength(75);
    expect(beforeRows.filter((r) => r.before !== "ny handling")).toHaveLength(66);
    expect(beforeRows.filter((r) => r.before === "ny handling").map((r) => r.key).sort()).toEqual(["business.merge_records", "business.split_merge", "drive.untrash", "eval_lab.set_budget", "executive.restore_autonomy_binding", "executive.set_autonomy_binding", "situations.restore_autonomy_policy", "telephony.configure_number", "telephony.enqueue_call"]);
    for (const row of beforeRows) expect(CLASS_C_COVERAGE[row.key], `${row.key}: står ikke i manifestet`).toBeDefined();
  });

  it("etter-kolonnen er manifestets status (og kategori for deferred), og ingen tidligere utsatt handling mangler: hver AUTH2b-dekket, internal_audited og deferred står i tabellen", () => {
    for (const row of beforeRows) {
      const entry = CLASS_C_COVERAGE[row.key]!;
      expect(row.after, `${row.key}: etter-kolonnen avviker fra manifestet`).toBe(entry.status === "deferred" ? `deferred / ${entry.category}` : entry.status);
      expect(["covered", "internal_audited", "deferred"], `${row.key}: en tidligere utsatt handling kan ikke være ${entry.status}`).toContain(entry.status);
    }
    const keys = new Set(beforeRows.map((r) => r.key));
    for (const [key, entry] of MANIFEST) {
      if (entry.status === "deferred" || entry.status === "internal_audited") expect(keys.has(key), `${key}: ${entry.status} men mangler i §8`).toBe(true);
    }
    for (const key of AUTH2B_COVERED) expect(keys.has(key), `${key}: AUTH2b-dekket men mangler i §8`).toBe(true);
  });

  it("hver kodereferanse peker på linjen som deklarerer handlingen (adapter bare for covered), og hver testforkortelse er forklart og peker på en fil som finnes", () => {
    expect(legend.size, "forklaringen av testforkortelsene mangler").toBeGreaterThanOrEqual(8);
    for (const row of beforeRows) {
      const entry = CLASS_C_COVERAGE[row.key]!;
      const anchors = [...row.segments[0]!.matchAll(/`([A-Za-z0-9_./-]+):(\d+)`/g)].map((m) => ({ file: m[1]!, line: Number(m[2]) }));
      let coverage = false;
      let adapter = false;
      for (const anchor of anchors) {
        const text = lineOf(anchor.file, anchor.line);
        if (anchor.file === "tool-gateway/src/class-c-coverage.ts") {
          expect(text.startsWith(`  "${row.key}": {`), `${row.key}: ${anchor.file}:${anchor.line} er ikke manifestlinjen`).toBe(true);
          coverage = true;
        } else {
          expect(text, `${row.key}: ${anchor.file}:${anchor.line} er ikke adapterens deklarasjon`).toContain(`"${row.key}"`);
          adapter = true;
        }
      }
      expect(coverage, `${row.key}: mangler manifestreferansen`).toBe(true);
      expect(adapter, `${row.key}: adapterreferanse kun for covered`).toBe(entry.status === "covered");
      const tests = (row.segments[1] ?? "").split(", ");
      expect(tests.length, `${row.key}: ingen testforkortelse`).toBeGreaterThanOrEqual(1);
      for (const abbreviation of tests) {
        const path = legend.get(abbreviation);
        expect(path, `${row.key}: testforkortelsen ${abbreviation} er ikke forklart i §8`).toBeDefined();
        expect(existsSync(join(ROOT, path!)), `${row.key}: ${path} finnes ikke`).toBe(true);
      }
      if (entry.status === "covered") expect(tests.some((t) => (legend.get(t) ?? "").includes("class-c-adapter")), `${row.key}: adaptertest mangler`).toBe(true);
    }
  });

  it("AUTH2B-runbooken har ingen uoppløste plassholdere, ingen hemmelighetslignende verdier og ingen lenker til slettede statusfiler", () => {
    expect(AUTH2B_RUNBOOK, "uoppløste plassholdere").not.toMatch(/@@[A-Z_]+@@/);
    expect(AUTH2B_RUNBOOK).not.toMatch(/SESSION_LOG|HANDOFF_REPORT/);
    expect(AUTH2B_RUNBOOK).not.toMatch(/(?:ghp|gho|sk-[a-z]{2,}|xox[bap])[-_][A-Za-z0-9]{16,}/);
    for (const word of ["JARVIS_CLASS_C_PIPELINE", "observe", "enforce", "NOT VERIFIED", "DORMANT", "DEFERRED", "PARTIAL", "HARD_EXTERNAL_BLOCKER", "internal_audited", "A-I2", "CORE_DEPENDENCY_DECISION_REQUIRED"]) expect(AUTH2B_RUNBOOK, word).toContain(word);
  });
});
