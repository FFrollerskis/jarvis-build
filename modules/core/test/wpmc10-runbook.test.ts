import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FINANCE_BUDGET_PERIODS, FINANCE_BUDGET_PROVIDERS, FINANCE_ORG_ACTION_CLASS, FINANCE_ORG_AUDIT_TYPES, FINANCE_ORG_DENY_CODES, FINANCE_ORG_MODES, FINANCE_ORG_SIGNAL_TYPES, MC_FINANCE_ORG_ENV,
  clientSafeFinanceOrgReason
} from "@jarvis/contracts";

/**
 * WP-MC10 del a: dokumentvakt for `docs/runbooks/WPMC10_FINANCE_ORG.md`. Runbooken er en del av leveransen: seksjonene i fast rekkefølge, hver nevnt sti finnes, tabellene er det koden faktisk har (rad for rad), flagg/meldinger/kommandoer/SQL finnes
 * i koden, og den er ærlig (NOT VERIFIED, PARTIAL, DEFERRED) uten plassholdere eller adresser.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const doc = read("docs/runbooks/WPMC10_FINANCE_ORG.md");

function section(n: number): string {
  const start = doc.search(new RegExp(`^## ${n}\\. `, "m"));
  expect(start, `seksjon ${n} finnes`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}
const rows = (text: string, first: RegExp): string[][] =>
  text.split("\n").filter((line) => line.startsWith("|") && first.test(line)).map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim().replaceAll("`", "")));

describe("runbooken for WP-MC10 del a", () => {
  it("har de påkrevde seksjonene i fast rekkefølge", () => {
    expect([...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => `${m[1]}. ${m[2]}`)).toEqual([
      "1. Status og omfang", "2. Hva som er koblet, og hva som ikke er det", "3. Flagg og oppstart", "4. Budsjettmodellen", "5. Håndheving: rekkefølge og låser", "6. Nektkoder", "7. Revisjon og signaler",
      "8. Eier-CLI på NAS", "9. Utrulling AV, observe, enforce", "10. Rollback", "11. Begrensninger, NOT VERIFIED, PARTIAL og DEFERRED", "12. Tester og mutanter"
    ]);
  });

  it("hver nevnt kode-, skript- og teststi finnes", () => {
    const paths = [...doc.matchAll(/`((?:apps|modules|packages|ops|docs|infra)\/[A-Za-z0-9_./-]+)`/g)].map((m) => m[1] as string);
    expect(paths.length).toBeGreaterThanOrEqual(12);
    for (const path of paths) expect(existsSync(join(ROOT, path)), path).toBe(true);
  });

  it("nektkode-tabellen er nøyaktig koden sin avbildning", () => {
    const table = rows(section(6), /^\| `budget_/);
    expect(table.map((r) => [r[0], r[1]])).toEqual(FINANCE_ORG_DENY_CODES.map((code) => [code, clientSafeFinanceOrgReason(code)]));
  });

  it("klassifiseringstabellen er nøyaktig den lukkede listen", () => {
    const table = rows(section(6), /^\| `finance(_stripe|_vipps)?\./);
    expect(Object.fromEntries(table.map((r) => [r[0], r[1]]))).toEqual({ ...FINANCE_ORG_ACTION_CLASS });
    expect(table).toHaveLength(Object.keys(FINANCE_ORG_ACTION_CLASS).length);
  });

  it("modusene, periodene, leverandørene, flagget, typene og oppstartslinjene finnes i koden og er nevnt", () => {
    for (const mode of FINANCE_ORG_MODES) expect(section(3), mode).toContain(`\`${mode}\``);
    for (const value of [...FINANCE_BUDGET_PERIODS, ...FINANCE_BUDGET_PROVIDERS]) expect(section(4), value).toContain(`\`${value}\``);
    for (const value of [...FINANCE_ORG_AUDIT_TYPES, ...FINANCE_ORG_SIGNAL_TYPES]) expect(section(7), value).toContain(value);
    expect(section(3)).toContain(MC_FINANCE_ORG_ENV);
    const wiring = read("apps/api/src/finance-org-wiring.ts");
    for (const msg of ["mc_finance_org_enabled", "mc_finance_org_config_invalid_refusing_to_start", "mc_finance_org_startup_failed_refusing_to_start"]) {
      expect(section(3)).toContain(msg);
      expect(wiring).toContain(msg);
    }
    expect(section(7)).toContain("mc_finance_org_signal");
    expect(wiring).toContain("mc_finance_org_signal");
    for (const msg of ["finance_org_audit_write_failed"]) expect(read("modules/finance/src/org-budget-gate.ts")).toContain(msg);
  });

  it("CLI-kommandoene og flaggene finnes i CLI-en og skriptet", () => {
    const cli = read("apps/api/src/finance-budget-cli.ts");
    const script = read("ops/nas/finance-budget.sh");
    for (const command of ["show", "publish", "retire"]) {
      expect(section(8)).toContain(`finance-budget.sh ${command}`);
      expect(cli).toContain(`${command}: {`);
      expect(script).toContain(command);
    }
    for (const flag of ["tenant", "budget", "period", "currency", "hard", "soft", "provider", "category", "confirm"]) expect(cli, flag).toContain(`"${flag}"`);
    for (const flag of [...section(8).matchAll(/--([a-z-]+)/g)].map((m) => m[1] as string)) {
      if (flag === "business-unit") continue;
      expect(cli, flag).toContain(flag);
    }
  });

  it("utrullingens SQL bruker kolonner og typer som finnes", () => {
    const migration = read("modules/core/src/db/migrations/004_audit_cost.sql");
    for (const column of ["audit_id", "at", "reason", "payload", "tenant_id", "type"]) expect(migration).toMatch(new RegExp(`\\b${column}\\b`));
    expect(section(9)).toContain("SELECT at, reason, payload FROM audit_events WHERE tenant_id = '<tenant_id>' AND type = 'finance_org.would_deny' ORDER BY audit_id DESC LIMIT 50;");
  });

  it("er ærlig og uten plassholdere eller adresser", () => {
    const limits = section(11);
    for (const word of ["NOT VERIFIED", "PARTIAL", "DEFERRED"]) expect(limits).toContain(word);
    expect(doc).not.toMatch(/TODO|TBD|XXX|FIXME/);
    expect(doc).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
});
