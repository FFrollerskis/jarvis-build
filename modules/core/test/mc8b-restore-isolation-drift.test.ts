import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_LINT_CONFIG, analyzeMigrations, loadManifest, readMigrationFiles, resolveClasses } from "@jarvis/core/testing";
import { ISOLATION_SQL_PATH, TRUSTED_ROLES, loadIsolationClasses } from "../../../ops/backup/lib/post-restore-isolation.mjs";

/**
 * WP-MC8b DA6 (drift): isolasjonsbeviset etter restore (`ops/backup/lib/post-restore-isolation.*`) kan ikke importere MC8a-lintens TypeScript (ops-skriptene kjører uten bygg på NAS-en),
 * så klassifiseringen leses der på nytt (manifestet + `-- jarvis-class:`-linjene i migrasjonene). Denne testen er limet som hindrer at de to leserne glir fra hverandre: tabell -> klasse
 * og baseline-unntakene skal være IDENTISKE med det MC8a selv ser. Selve SQL-reglene (regelnavn, detalj-format) er bevist mot MC8a i ops/backup/test/post-restore-isolation.test.mjs
 * (regelnavn finnes i rules.ts) og i apps/api/test/mc8b-restore-flow.test.ts (en migrert, deretter gjenopprettet database gir NØYAKTIG manifestets unntak, ingenting mer).
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../src/db/migrations", import.meta.url));

describe("DA6 drift: ops/backup leser samme klassifisering som MC8a", () => {
  const manifest = loadManifest();
  const resolved = resolveClasses(manifest, analyzeMigrations(readMigrationFiles(MIGRATIONS_DIR), manifest), null);
  const mine = loadIsolationClasses();

  it("tabell -> klasse er IDENTISK (manifest for frosne tabeller, annotasjoner for nye)", () => {
    const mc8a = [...resolved.classes.entries()].map(([table, info]) => `${table}=${info.class}`).sort();
    const ops = Object.entries(mine.classes).flatMap(([cls, tables]) => tables.map((t) => `${t}=${cls}`)).sort();
    expect(ops.length).toBeGreaterThan(200);
    expect(ops).toEqual(mc8a);
  });

  it("baseline-unntakene (regel|tabell|detalj) og forelder-allowlisten er identiske", () => {
    const mc8a = manifest.exceptions.map((e) => `${e.rule}|${e.table}|${e.detail ?? ""}`).sort();
    expect([...mine.exceptions].sort()).toEqual(mc8a);
    expect(mine.parentAllowlist).toEqual(manifest.runtime_parent_allowlist.map((e) => e.role).sort());
  });

  it("rollene beviset stoler på (preamblens `trusted_roles`, og standarden i SQL-skriptet for kjøring for hånd) er MC8a sine `trustedPolicyRoles`, og DEFINER-rollen er blant dem", () => {
    expect([...TRUSTED_ROLES].sort()).toEqual([...DEFAULT_LINT_CONFIG.trustedPolicyRoles].sort());
    expect(TRUSTED_ROLES).toContain(DEFAULT_LINT_CONFIG.definerRole);
    const sql = readFileSync(ISOLATION_SQL_PATH, "utf8");
    const declared = /current_setting\('jarvis_restore\.trusted_roles', true\)[^\n]*?ARRAY\[([^\]]*)\]/.exec(sql);
    expect(declared, "skriptet må ha en standard for trusted_roles").not.toBeNull();
    expect([...(declared?.[1] ?? "").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...TRUSTED_ROLES].sort());
  });

  it("alle regler et unntak finnes for er regler SQL-skriptet faktisk produserer, eller `tenant_index_missing` (ytelse, ikke isolasjon: bevisst ikke sjekket etter restore)", () => {
    const produced = new Set(["platform_app_access", "policy_true", "tenant_fk_missing", "tenant_id_nullable"]);
    for (const e of manifest.exceptions) {
      if (e.rule === "tenant_index_missing") continue;
      expect(produced.has(e.rule), `unntaket ${e.rule}|${e.table} har ingen tilsvarende regel i post-restore-isolation.sql`).toBe(true);
    }
  });
});
