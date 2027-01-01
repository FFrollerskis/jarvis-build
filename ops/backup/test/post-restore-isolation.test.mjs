import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  EVENT_TRIGGER_BASELINE,
  ISOLATION_SQL_PATH,
  IsolationConfigError,
  MAX_REPORTED_VIOLATIONS,
  PRIVILEGED_LOGIN_BASELINE,
  REPORT_MARKER,
  SCHEMA_MANIFEST_PATH,
  buildIsolationPreamble,
  isJarvisDatabase,
  loadIsolationClasses,
  parseIsolationReport,
  runPostRestoreIsolation
} from "../lib/post-restore-isolation.mjs";
import { cleanupTempDirs, fakeScratchRunner, tempDir } from "./helpers.mjs";

/**
 * WP-MC8b DA6: isolasjonsbeviset etter restore, uten Postgres. Her bevises limet (klassifiseringen, forhåndsinnstillingene, tolkingen av rapporten, fail-closed ved alt som
 * ikke er en lesbar OK-rapport) og at SQL-skriptet ikke KAN skrive. Selve katalog- og atferdssjekkene mot en ekte gjenopprettet database (positiv + mutanter + hele flyten
 * sikkerhetskopi -> restore -> bevis) ligger i apps/api/test/mc8b-restore-flow.test.ts.
 */
afterAll(() => cleanupTempDirs());

/** En falsk psql som svarer med en fast tekst (stdout) og exit-kode, uansett hva som mates inn. */
function cannedRunner(stdout, exit = 0) {
  return {
    mode: "direct",
    endpoint: "127.0.0.1:1",
    command: () => ({
      file: process.execPath,
      args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => { process.stdout.write(process.env.CANNED); process.exit(Number(process.env.EXIT)); });"],
      env: { ...process.env, CANNED: stdout, EXIT: String(exit) }
    })
  };
}
const report = (over = {}) => ({ version: 1, runtime_role: "jarvis_app", classes: "manifest", roles_checked: ["jarvis_app"], tables_present: 216, violations_total: 0, by_rule: {}, violations: [], counts: { probes: 12, foreign_rows_hidden: 3 }, ...over });
const countByRule = (violations) => violations.reduce((acc, v) => ({ ...acc, [v.rule]: (acc[v.rule] ?? 0) + 1 }), {});
const line = (r) => `JARVIS_RESTORE_ISOLATION_REPORT ${JSON.stringify(r)}\n`;
const withViolations = (violations, extra = {}) => report({ violations, violations_total: violations.length, by_rule: countByRule(violations), ...extra });

describe("klassifiseringen (MC8a-manifest + annotasjoner)", () => {
  it("dekker alle klassene, har ingen tabell med to klasser og tar med alle 27 baseline-unntakene", () => {
    const cfg = loadIsolationClasses();
    expect(cfg.classes.USER_OWNED).toEqual(["people"]);
    // WP-MC6b: AI-leverandørregisteret og underdatabehandlerne er plattformbrede metadata uten tenant-/personkolonne (migrasjon 181; appen har kun SELECT).
    // WP-EV8: utgivelsesregisteret (release_*) gjelder den delte kodebasen og har ingen tenant-/personkolonne (migrasjon 288; appen har kun SELECT).
    expect(cfg.classes.GLOBAL).toEqual(["capabilities", "model_provider_registry", "release_events", "release_manifests", "release_runs", "schema_migrations", "subprocessors"]);
    expect(cfg.classes.ORG_OWNED.length).toBeGreaterThanOrEqual(173);
    expect(cfg.classes.ORG_OWNED).toContain("tenants");
    expect(cfg.classes.PLATFORM).toContain("scheduler_state");
    const all = Object.values(cfg.classes).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(cfg.tables).toBe(all.length);
    expect(cfg.exceptions.size).toBe(27);
    expect(cfg.exceptions.has("tenant_fk_missing|audit_events|")).toBe(true);
    expect(cfg.exceptions.has("policy_true|people|people_via_membership:check")).toBe(true);
    expect(cfg.parentAllowlist).toEqual([]);
  });

  it("nyere tabeller klassifiseres av `-- jarvis-class:` (ikke bare av manifestet)", () => {
    const cfg = loadIsolationClasses();
    expect(cfg.classes.ORG_OWNED).toContain("business_units"); // 160_org_profile_membership_v2.sql
    expect(cfg.classes.ORG_OWNED).toContain("device_posture_evidence"); // 163_device_trust.sql
  });

  it("mangler manifestet, migrasjonsmappen eller klassen - eller har en tabell to klasser: IsolationConfigError (feil lukket)", () => {
    const dir = tempDir("mc8b-iso-");
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    const manifest = (classes) => JSON.stringify({ classes: { ORG_OWNED: [], USER_OWNED: [], PLATFORM: [], GLOBAL: [], ...classes }, exceptions: [], definer_allowlist: [] });
    writeFileSync(join(dir, "ok.json"), manifest({ ORG_OWNED: ["a"] }));
    writeFileSync(join(migrations, "001_x.sql"), "CREATE TABLE b (tenant_id text);\n-- jarvis-class: b ORG_OWNED\n");
    expect(loadIsolationClasses({ manifestPath: join(dir, "ok.json"), migrationsDir: migrations }).classes.ORG_OWNED).toEqual(["a", "b"]);

    expect(() => loadIsolationClasses({ manifestPath: join(dir, "finnes-ikke.json"), migrationsDir: migrations })).toThrow(IsolationConfigError);
    writeFileSync(join(dir, "kaputt.json"), "{ not json");
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "kaputt.json"), migrationsDir: migrations })).toThrow(IsolationConfigError);
    writeFileSync(join(dir, "noclass.json"), JSON.stringify({ classes: { ORG_OWNED: [] } }));
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "noclass.json"), migrationsDir: migrations })).toThrow(IsolationConfigError);
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "ok.json"), migrationsDir: join(dir, "finnes-ikke") })).toThrow(IsolationConfigError);
    const empty = join(dir, "tom");
    mkdirSync(empty);
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "ok.json"), migrationsDir: empty })).toThrow(IsolationConfigError);

    writeFileSync(join(migrations, "002_y.sql"), "-- jarvis-class: a PLATFORM\n"); // a er ORG_OWNED i manifestet
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "ok.json"), migrationsDir: migrations })).toThrow(/to klasser/);
  });

  it("en ukjent klasse i en `-- jarvis-class:`-annotasjon og en ugyldig rolle i runtime_parent_allowlist gjør klassifiseringen ubrukelig (aldri stille droppet)", () => {
    const dir = tempDir("mc8b-iso-allow-");
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(join(migrations, "001_x.sql"), "CREATE TABLE b (tenant_id text);\n-- jarvis-class: b ORG_OWNED\n");
    const load = (allow) => {
      writeFileSync(join(dir, "m.json"), JSON.stringify({ classes: { ORG_OWNED: [], USER_OWNED: [], PLATFORM: [], GLOBAL: [] }, exceptions: [], definer_allowlist: [], runtime_parent_allowlist: allow }));
      return loadIsolationClasses({ manifestPath: join(dir, "m.json"), migrationsDir: migrations });
    };
    // gyldige former: `{ role, reason }` (slik manifestet har dem) og ren streng, sortert
    expect(load([{ role: "pg_read_all_data", reason: "r" }, "pg_monitor"]).parentAllowlist).toEqual(["pg_monitor", "pg_read_all_data"]);
    for (const bad of ["x'; DROP TABLE tenants; --", "Rolle", "a b", "", 5, null, { role: "Bad-Role" }, {}]) {
      expect(() => load([bad]), JSON.stringify(bad)).toThrow(IsolationConfigError);
    }
    writeFileSync(join(migrations, "002_y.sql"), "-- jarvis-class: c SUPERSECRET\n");
    expect(() => load([])).toThrow(/ugyldig tabell- eller klassenavn/);
  });

  it("et ugyldig tabellnavn i klassifiseringen når aldri SQL-et (kun `[a-z_][a-z0-9_]*`)", () => {
    const base = { ORG_OWNED: [], USER_OWNED: [], PLATFORM: [], GLOBAL: [] };
    for (const evil of ["x'; DROP TABLE tenants; --", "Tenants", "a b", "", "a.b", "x".repeat(70)]) {
      expect(() => buildIsolationPreamble({ classes: { ...base, ORG_OWNED: [evil] } }), evil).toThrow(IsolationConfigError);
    }
    expect(() => buildIsolationPreamble({ classes: base, runtimeRole: "jarvis_app'; --" })).toThrow(IsolationConfigError);
    expect(() => buildIsolationPreamble({ classes: base, parentAllowlist: ["pg_x'"] })).toThrow(IsolationConfigError);
    const ok = buildIsolationPreamble({ classes: { ...base, ORG_OWNED: ["a", "b"], GLOBAL: ["g"] }, runtimeRole: "jarvis_app", parentAllowlist: ["r"] });
    expect(ok).toContain("SET jarvis_restore.org_owned = 'a,b';");
    expect(ok).toContain("SET jarvis_restore.global = 'g';");
    expect(ok).toContain("SET jarvis_restore.parent_allowlist = 'r';");
    expect(ok).toContain("SET jarvis_restore.runtime_role = 'jarvis_app';");
  });
});

describe("SQL-skriptet kan ikke skrive", () => {
  const sql = readFileSync(ISOLATION_SQL_PATH, "utf8");
  const code = sql.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n"); // uten fullinjekommentarer

  it("ligger i én transaksjon som alltid rulles tilbake (aldri COMMIT)", () => {
    expect(code).toMatch(/^\s*BEGIN;/);
    expect(code.trimEnd()).toMatch(/ROLLBACK;$/);
    const noOnCommit = code.replace(/ON COMMIT DROP/g, ""); // `ON COMMIT DROP` på temp-tabellene er ikke en commit
    expect(noOnCommit).not.toMatch(/\bCOMMIT\b/i); // verken på toppnivå eller inni DO-blokken (ville avsluttet transaksjonen)
    expect(noOnCommit.replace(/DO \$iso\$[\s\S]*?\$iso\$;/g, "")).not.toMatch(/(^|;)\s*END\s*;/i); // `END;` på toppnivå er en commit; inni DO-blokken avslutter det en PL/pgSQL-blokk
    expect(code).not.toMatch(/\bSAVEPOINT\b|\bPREPARE\s+TRANSACTION\b|\bSET\s+SESSION\b|\bRESET\s+ALL\b/i);
  });

  it("endrer kun egne temp-tabeller: INSERT kun i iso_*, ingen UPDATE/DELETE/TRUNCATE/DROP/ALTER/GRANT/REVOKE, CREATE kun TEMP TABLE", () => {
    // unntaket er den KJØRTE skriveprøven (F6): én tabell `public.jarvis_iso_rollback_canary` som rulles tilbake sammen med resten (flyt 2 sjekker at den ikke finnes etterpå)
    for (const m of code.matchAll(/\bINSERT\s+INTO\s+([A-Za-z0-9_.]+)/gi)) expect(m[1], `INSERT INTO ${m[1]}`).toMatch(/^(iso_|public\.jarvis_iso_rollback_canary$)/);
    const creates = [...code.matchAll(/\bCREATE\s+(TEMP\s+TABLE|TABLE|\w+)\s+([A-Za-z0-9_.]+)/gi)].map((m) => [m[1].toUpperCase().replace(/\s+/g, " "), m[2]]);
    expect(creates.every(([kind]) => kind === "TEMP TABLE" || kind === "TABLE"), JSON.stringify(creates)).toBe(true);
    expect(creates.filter(([kind]) => kind === "TABLE")).toEqual([["TABLE", "public.jarvis_iso_rollback_canary"]]);
    const bare = code.replace(/ON COMMIT DROP/g, "").replace(/'(?:[^']|'')*'/g, "''"); // uten strenger (`'DELETE'` er en tekst, ikke en setning)
    for (const verb of ["UPDATE", "DELETE", "TRUNCATE", "DROP", "ALTER", "GRANT", "REVOKE", "COPY", "VACUUM", "REINDEX", "COMMENT"]) {
      expect(bare, verb).not.toMatch(new RegExp(`(^|[;\\s(])${verb}\\s`, "m"));
    }
    // dynamisk SQL (EXECUTE) er kun SELECT og `SET LOCAL ROLE`
    const dynamic = [...code.matchAll(/EXECUTE\s+(?:format\()?\s*'([^']*)'/gi)];
    expect(dynamic.length).toBeGreaterThanOrEqual(5);
    for (const m of dynamic) expect(m[1], m[1]).toMatch(/^(SELECT\b|SET LOCAL ROLE %I)/);
  });

  it("alle regelnavn som skriptet bruker finnes i MC8a-linten, eller er den ene MC8b-regelen (en skrivefeil kunne aldri matchet et baseline-unntak)", () => {
    const rules = new Set([...code.matchAll(/(?:SELECT|VALUES)\s+'([a-z_]+)'\s*,/g)].map((m) => m[1]).concat([...code.matchAll(/'rule',\s*'([a-z_]+)'/g)].map((m) => m[1])));
    expect(rules.size).toBeGreaterThanOrEqual(18);
    // regler som ikke finnes i MC8a-linten (atferd og kontroller lagt til av MC8b): `definer_function` (F3), `privileged_login_role` (F5), `probe_unreadable` (F6), `audit_guard_missing` (WP-MC13b)
    const mc8b = new Set(["cross_tenant_read", "definer_function", "privileged_login_role", "probe_unreadable", "audit_guard_missing"]);
    const lint = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "modules", "core", "src", "testing", "schema-classes", "rules.ts"), "utf8");
    const notRules = new Set(["rollback_canary"]); // en teller i `iso_counts` (`INSERT INTO iso_counts SELECT 'rollback_canary', ...`), ikke en regel
    for (const rule of rules) {
      if (mc8b.has(rule) || notRules.has(rule)) continue;
      expect(lint, `regel ${rule} finnes ikke i MC8a-linten`).toContain(`R("${rule}",`);
    }
  });
});

describe("fiksrunde 1 (F3 til F6): oppsett, rekkefølge og avbrudd", () => {
  const sql = readFileSync(ISOLATION_SQL_PATH, "utf8");
  const code = sql.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");

  it("definer-baselinen er MC8a sin liste (samme kilde, ikke en kopi) og når SQL-et som `;`-skilte signaturer", () => {
    const manifest = JSON.parse(readFileSync(SCHEMA_MANIFEST_PATH, "utf8"));
    const signatures = manifest.definer_allowlist.map((e) => e.signature).sort();
    expect(signatures.length).toBeGreaterThanOrEqual(6);
    const cfg = loadIsolationClasses();
    expect(cfg.definerAllowlist).toEqual(signatures);
    const preamble = buildIsolationPreamble({ classes: cfg.classes, definerAllowlist: cfg.definerAllowlist });
    expect(preamble).toContain(`SET jarvis_restore.definer_allowlist = '${signatures.join(";")}';`);
    expect(preamble).toContain("SET jarvis_restore.event_trigger_baseline = '';");
    expect(preamble).toContain("SET jarvis_restore.privileged_login_baseline = '';");
    expect(preamble).toContain("SET jarvis_restore.append_only_evidence = 'audit_chain_genesis,audit_checkpoints,audit_event_chain';");
    expect(EVENT_TRIGGER_BASELINE).toEqual([]);
    expect(PRIVILEGED_LOGIN_BASELINE).toEqual([]);
  });

  it("en ugyldig signatur når aldri SQL-et, og et manifest uten definer_allowlist er ubrukelig (fail-closed, ikke «ingen baseline»)", () => {
    const base = { ORG_OWNED: [], USER_OWNED: [], PLATFORM: [], GLOBAL: [] };
    for (const evil of ["x'); DROP TABLE tenants; --", "Fn(text)", "fn(text;int)", "fn", "fn(a b)", ""]) {
      expect(() => buildIsolationPreamble({ classes: base, definerAllowlist: [evil] }), evil).toThrow(IsolationConfigError);
    }
    const dir = tempDir("mc8b-iso-def-");
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(join(migrations, "001_x.sql"), "-- jarvis-class: b ORG_OWNED\n");
    writeFileSync(join(dir, "none.json"), JSON.stringify({ classes: base, exceptions: [] }));
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "none.json"), migrationsDir: migrations })).toThrow(/definer_allowlist/);
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ classes: base, exceptions: [], definer_allowlist: [{ signature: "x'; --", reason: "r" }] }));
    expect(() => loadIsolationClasses({ manifestPath: join(dir, "bad.json"), migrationsDir: migrations })).toThrow(IsolationConfigError);
  });

  it("F8 PINNET OG KJENT: signaturformen er smal med vilje: mellomrom (multiord-typer som `character varying`), punktum (skjemakvalifiserte brukertyper) og store bokstaver avvises (fail-closed), også fra et manifest; kun innebygde enkeltordstyper slipper gjennom", () => {
    // Dokumentert begrensning (runbook §12c): en DEFINER-funksjon med en brukerdefinert eller multiord-argumenttype kan ikke stå på den felles baselinen. MC8a (`regprocedure`) og skriptet (`oidvectortypes`) skriver slike
    // typer ulikt, og validatoren nekter heller enn å la en baseline-oppføring stille slutte å treffe. Å lempe på dette krever en egen, begrunnet endring av både skriptet og denne testen.
    const base = { ORG_OWNED: [], USER_OWNED: [], PLATFORM: [], GLOBAL: [] };
    for (const wide of ["fn(character varying)", "fn(timestamp with time zone)", "fn(double precision)", "fn(public.my_type)", "fn(text,public.my_type)", "fn(text, integer)"]) {
      expect(() => buildIsolationPreamble({ classes: base, definerAllowlist: [wide] }), wide).toThrow(IsolationConfigError);
      expect(() => buildIsolationPreamble({ classes: base, definerAllowlist: [wide] }), wide).toThrow(/ugyldig signatur/);
    }
    // Store bokstaver i typenavnet: Postgres skriver innebygde typer med små bokstaver (og siterer andre navn), så en slik oppføring ville aldri truffet en funksjon.
    for (const upper of ["fn(Text)", "fn(text,INTEGER)"]) {
      expect(() => buildIsolationPreamble({ classes: base, definerAllowlist: [upper] }), upper).toThrow(/ugyldig signatur/);
    }
    const narrow = ["fn()", "fn(text)", "fn(text,integer,text[])", "fn(bigint,uuid)"];
    expect(buildIsolationPreamble({ classes: base, definerAllowlist: narrow })).toContain(`SET jarvis_restore.definer_allowlist = '${narrow.join(";")}';`);
    const dir = tempDir("mc8b-iso-sigform-");
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(join(migrations, "001_x.sql"), "-- jarvis-class: b ORG_OWNED\n");
    ["fn(character varying)", "fn(public.my_type)"].forEach((wide, index) => {
      const manifestPath = join(dir, `wide${index}.json`);
      writeFileSync(manifestPath, JSON.stringify({ classes: base, exceptions: [], definer_allowlist: [{ signature: wide, reason: "r" }] }));
      expect(() => loadIsolationClasses({ manifestPath, migrationsDir: migrations }), wide).toThrow(IsolationConfigError);
      expect(() => loadIsolationClasses({ manifestPath, migrationsDir: migrations }), wide).toThrow(/ugyldig signatur/);
    });
  });

  it("hendelsestrigger-sjekken står FØR første temp-objekt (og før alt som leser), og avbryter med en stage", () => {
    const firstTemp = code.search(/CREATE\s+TEMP\s+TABLE/i);
    const check = code.search(/pg_event_trigger/i);
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(firstTemp);
    expect(code.slice(0, firstTemp)).toMatch(/JARVIS_RESTORE_ISOLATION_ABORT:event_trigger:/);
    expect(code.slice(0, firstTemp)).not.toMatch(/\bSELECT\b[^;]*\bFROM\s+public\./i);
  });

  it("alle relasjoner som leses som superuser kontrolleres for relkind r/p FØR lesingen (tenants og hver ORG_OWNED-tabell)", () => {
    const tenantsRead = code.indexOf("FROM public.tenants ORDER BY");
    expect(tenantsRead).toBeGreaterThan(0);
    expect(code.slice(0, tenantsRead)).toMatch(/c\.relkind FROM pg_class c WHERE c\.oid = to_regclass\('public\.tenants'\)\) IN \('r', 'p'\)/);
    const tableRead = code.indexOf("FROM public.%I', v_tbls[i]) INTO v_n");
    expect(tableRead).toBeGreaterThan(0);
    expect(code.slice(tableRead - 700, tableRead)).toMatch(/c\.relkind IN \('r', 'p'\)/);
  });

  it("et avbrudd fra skriptet gir en egen stage (`ok: false, stage`), aldri en rapport og aldri ok", async () => {
    const stderrRunner = (message, exit = 3) => ({
      mode: "direct",
      endpoint: "127.0.0.1:1",
      command: () => ({
        file: process.execPath,
        args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write(process.env.MSG); process.exit(Number(process.env.EXIT)); });"],
        env: { ...process.env, MSG: message, EXIT: String(exit) }
      })
    });
    const abort = await runPostRestoreIsolation(stderrRunner("psql:<stdin>:20: ERROR:  JARVIS_RESTORE_ISOLATION_ABORT:event_trigger: hendelsestrigger(e) evt\n"), "d");
    expect(abort).toMatchObject({ ok: false, stage: "event_trigger", error: expect.stringMatching(/hendelsestrigger/) });
    expect(abort.violations).toBeUndefined();
    const other = await runPostRestoreIsolation(stderrRunner("ERROR: noe annet\n"), "d");
    expect(other).toMatchObject({ ok: false, error: expect.stringMatching(/isolasjonsskriptet feilet/) });
    expect(other.stage).toBeUndefined();
  });

  it("rapporten har en kanari-telling og ulesbare prober er funn, ikke en teller (kilden i SQL-et)", () => {
    expect(code).toMatch(/'rollback_canary'/);
    expect(code).toMatch(/'probe_unreadable'/);
    expect(code).toMatch(/'definer_function'/);
    expect(code).toMatch(/'privileged_login_role'/);
  });
});

describe("fiksrunde 2 (F6): preamblen setter ALLE innstillingene skriptet leser", () => {
  const sql = readFileSync(ISOLATION_SQL_PATH, "utf8");
  const code = sql.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
  const base = { ORG_OWNED: ["a"], USER_OWNED: [], PLATFORM: [], GLOBAL: [] };

  it("hver `jarvis_restore.<navn>` skriptet leser står som en eksplisitt SET i preamblen: en omgivelsesinnstilling på databasen eller rollen kan aldri endre dommen (D5)", () => {
    const read = [...new Set([...code.matchAll(/current_setting\('jarvis_restore\.([a-z_]+)'/g)].map((m) => m[1]))].sort();
    expect(read.length).toBeGreaterThanOrEqual(10);
    const preamble = buildIsolationPreamble({ classes: base });
    const set = [...preamble.matchAll(/^SET jarvis_restore\.([a-z_]+) = /gm)].map((m) => m[1]).sort();
    expect(set).toEqual(read);
  });

  it("trusted_roles: standarden er jarvis_definer, listen valideres som alle andre navn, og en tom liste avvises (en tom verdi ville blitt standarden i SQL-et)", () => {
    expect(buildIsolationPreamble({ classes: base })).toContain("SET jarvis_restore.trusted_roles = 'jarvis_definer';");
    expect(buildIsolationPreamble({ classes: base, trustedRoles: ["jarvis_definer", "mc8b_other"] })).toContain("SET jarvis_restore.trusted_roles = 'jarvis_definer,mc8b_other';");
    for (const evil of ["x'; --", "Role", "a,b", ""]) expect(() => buildIsolationPreamble({ classes: base, trustedRoles: [evil] }), evil).toThrow(IsolationConfigError);
    expect(() => buildIsolationPreamble({ classes: base, trustedRoles: [] })).toThrow(IsolationConfigError);
  });
});

describe("tolkingen av rapporten (fail-closed)", () => {
  it("nøyaktig én rapportlinje med riktig form gir et objekt; alt annet gir null", () => {
    expect(parseIsolationReport(line(report()))).toMatchObject({ version: 1 });
    expect(parseIsolationReport(`støy før\n${line(report())}støy etter\n`)).toMatchObject({ version: 1 });
    expect(parseIsolationReport("")).toBeNull();
    expect(parseIsolationReport("bare støy\n")).toBeNull();
    expect(parseIsolationReport(line(report()) + line(report()))).toBeNull(); // to rapporter: tvetydig
    expect(parseIsolationReport(`${REPORT_MARKER}{ikke json}\n`)).toBeNull();
    expect(parseIsolationReport(line({ ...report(), version: 2 }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), violations: "ingen" }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), counts: null }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), violations_total: "0" }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), violations: [{ rule: 3, detail: "" }], violations_total: 1, by_rule: { x: 1 } }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), by_rule: undefined }))).toBeNull(); // uten telling per regel
    expect(parseIsolationReport(line({ ...report(), violations_total: 2, by_rule: { a: 1 } }))).toBeNull(); // tellingene henger ikke sammen
    expect(parseIsolationReport(line({ ...report(), violations_total: 1, by_rule: { a: -1, b: 2 } }))).toBeNull();
    expect(parseIsolationReport(line({ ...report(), violations_total: 1, by_rule: { a: 1.5 } }))).toBeNull();
  });
});

describe("runPostRestoreIsolation", () => {
  it("en psql som ikke svarer med en rapport er ALDRI ok (stille suksess er umulig)", async () => {
    const scratch = fakeScratchRunner(); // `psql -f -` ender med exit 0 og TOM stdout
    const res = await runPostRestoreIsolation(scratch.runner, "restore_verify_jarvis_20261201t000000z");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/ingen lesbar rapport/);
    const [call] = scratch.calls();
    expect(call.tool).toBe("psql");
    expect(call.database).toBe("restore_verify_jarvis_20261201t000000z");
    // preamble + hele skriptet ble mates inn på stdin
    expect(call.stdin).toContain("SET jarvis_restore.org_owned = '");
    expect(call.stdin).toContain("SET jarvis_restore.runtime_role = 'jarvis_app';");
    expect(call.stdin).toContain("CREATE TEMP TABLE iso_v");
    expect(call.stdin.trimEnd()).toMatch(/ROLLBACK;$/);
  });

  it("psql som feiler (exit ≠ 0), ugyldig rapport og et oppsett som ikke kan leses gir ok: false med forklaring", async () => {
    const failing = fakeScratchRunner({ fail: true });
    expect(await runPostRestoreIsolation(failing.runner, "d")).toMatchObject({ ok: false, error: expect.stringMatching(/isolasjonsskriptet feilet/) });
    expect(await runPostRestoreIsolation(cannedRunner("ERROR: x\n", 3), "d")).toMatchObject({ ok: false, error: expect.stringMatching(/isolasjonsskriptet feilet/) });
    expect(await runPostRestoreIsolation(cannedRunner(`${REPORT_MARKER}{}\n`), "d")).toMatchObject({ ok: false, error: expect.stringMatching(/ingen lesbar rapport/) });
    expect(await runPostRestoreIsolation(cannedRunner(line(report())), "d", { load: { manifestPath: "/finnes/ikke.json" } })).toMatchObject({ ok: false, error: expect.stringMatching(/kunne ikke settes opp/) });
    expect(await runPostRestoreIsolation(cannedRunner(line(report())), "d", { sqlPath: "/finnes/ikke.sql" })).toMatchObject({ ok: false, error: expect.stringMatching(/kunne ikke settes opp/) });
  });

  it("psql startes ALLTID med -X (ingen ~/.psqlrc), -q -A -t, ON_ERROR_STOP=1 og skriptet på stdin (-f -): uten ON_ERROR_STOP gir en feilet setning exit 0 og en delvis rapport", async () => {
    let seen;
    const runner = {
      mode: "direct",
      endpoint: "127.0.0.1:1",
      command: (tool, args, opts) => {
        seen = { tool, args, opts };
        return cannedRunner(line(report())).command();
      }
    };
    expect(await runPostRestoreIsolation(runner, "restore_verify_x")).toMatchObject({ ok: true });
    expect(seen).toEqual({ tool: "psql", args: ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"], opts: { database: "restore_verify_x" } });
  });

  it("en ren rapport er ok og bærer tellerne videre (uten radinnhold)", async () => {
    const res = await runPostRestoreIsolation(cannedRunner(line(report({ roles_checked: ["jarvis_app", "jarvis_x_app"] }))), "d");
    expect(res).toMatchObject({ ok: true, violations: [], violations_total: 0, known_exceptions: 0, runtime_role: "jarvis_app", roles_checked: ["jarvis_app", "jarvis_x_app"], tables_present: 216 });
    expect(res.counts).toEqual({ probes: 12, foreign_rows_hidden: 3 });
  });

  it("baseline-unntakene fra manifestet er kjente og fører ikke til brudd - men kun EKSAKT (regel, tabell, detalj)", async () => {
    const known = [
      { rule: "tenant_fk_missing", table: "audit_events", detail: "" },
      { rule: "policy_true", table: "people", detail: "people_via_membership:check" },
      { rule: "platform_app_access", table: "scheduler_state", detail: "SELECT,INSERT,UPDATE" }
    ];
    const ok = await runPostRestoreIsolation(cannedRunner(line(withViolations(known))), "d");
    expect(ok).toMatchObject({ ok: true, known_exceptions: 3, violations: [], violations_total: 0 });
    for (const near of [
      { rule: "policy_true", table: "people", detail: "people_via_membership:using" }, // samme tabell og regel, annen side av policyen
      { rule: "tenant_fk_missing", table: "memory_items", detail: "" }, // samme regel, annen tabell
      { rule: "platform_app_access", table: "scheduler_state", detail: "SELECT,INSERT,UPDATE,DELETE" } // bredere tilgang enn unntaket
    ]) {
      const res = await runPostRestoreIsolation(cannedRunner(line(withViolations([...known, near]))), "d");
      expect(res, JSON.stringify(near)).toMatchObject({ ok: false, known_exceptions: 3, violations_total: 1, violations: [near] });
    }
  });

  it("et ukjent brudd gir ok: false, vises med regel/tabell/detalj og er renset for tegn utenfor ASCII og for lange tekster", async () => {
    const res = await runPostRestoreIsolation(
      cannedRunner(line(withViolations([{ rule: "cross_tenant_read", table: "audit_events", detail: `jarvis_app:real_1=3\u0007\n${"x".repeat(500)}` }]))),
      "d"
    );
    expect(res.ok).toBe(false);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0]).toMatchObject({ rule: "cross_tenant_read", table: "audit_events" });
    expect(res.violations[0].detail.length).toBeLessThanOrEqual(120);
    expect(res.violations[0].detail).toMatch(/^jarvis_app:real_1=3\?\?x+$/);
  });

  it("en kuttet liste (skriptet viser kun de første per regel) kan ikke skjule ukjente brudd: funn som ikke er listet regnes som ukjente", async () => {
    const cut = await runPostRestoreIsolation(cannedRunner(line(report({ violations: [], violations_total: 7, by_rule: { rls_not_forced: 7 } }))), "d");
    expect(cut).toMatchObject({ ok: false, violations_total: 7, by_rule: { rls_not_forced: 7 }, violations: [] });
    // 3 av 8 listet, og de 3 er kjente unntak: de 5 som ikke er listet er likevel ukjente
    const known = [{ rule: "platform_app_access", table: "scheduler_state", detail: "SELECT,INSERT,UPDATE" }];
    const partial = await runPostRestoreIsolation(cannedRunner(line(report({ violations: known, violations_total: 6, by_rule: { platform_app_access: 6 } }))), "d");
    expect(partial).toMatchObject({ ok: false, violations_total: 5, known_exceptions: 1, by_rule: { platform_app_access: 5 } });
  });

  it("rapporten viser et utvalg (maks 5 per regel, maks 50), og en flom av én regel skjuler aldri en annen regel", async () => {
    const flood = Array.from({ length: 60 }, (_, i) => ({ rule: "owner_is_runtime", table: `t${String(i).padStart(2, "0")}`, detail: "jarvis_x_app" }));
    const single = { rule: "runtime_role_unsafe", table: null, detail: "parent:postgres:SUPERUSER" };
    const res = await runPostRestoreIsolation(cannedRunner(line(withViolations([...flood, single]))), "d");
    expect(res).toMatchObject({ ok: false, violations_total: 61, by_rule: { owner_is_runtime: 60, runtime_role_unsafe: 1 } });
    expect(res.violations.filter((v) => v.rule === "owner_is_runtime")).toHaveLength(5);
    expect(res.violations).toContainEqual(single);
    // mange regler: utvalget har et tak
    const rules = Array.from({ length: 14 }, (_, r) => Array.from({ length: 6 }, (_, i) => ({ rule: `regel_${String(r).padStart(2, "0")}`, table: `t${i}`, detail: "" }))).flat();
    const wide = await runPostRestoreIsolation(cannedRunner(line(withViolations(rules))), "d");
    expect(wide).toMatchObject({ ok: false, violations_total: 84 });
    expect(Object.keys(wide.by_rule)).toHaveLength(14);
    expect(wide.violations).toHaveLength(MAX_REPORTED_VIOLATIONS);
  });
});

describe("hvilken database som får beviset", () => {
  it("kun Jarvis-databasen: manifestet må forvente både schema_migrations og tenants (avgjøres av manifestet, ikke av det gjenopprettede)", () => {
    const entry = (...tables) => ({ tables: tables.map((table) => ({ table, rows: 1 })) });
    expect(isJarvisDatabase(entry("public.schema_migrations", "public.tenants", "public.people"))).toBe(true);
    expect(isJarvisDatabase(entry("public.tenants"))).toBe(false); // slik en fake-manifest ser ut
    expect(isJarvisDatabase(entry("public.schema_migrations"))).toBe(false);
    expect(isJarvisDatabase(entry())).toBe(false);
    expect(isJarvisDatabase(undefined)).toBe(false);
  });
});
