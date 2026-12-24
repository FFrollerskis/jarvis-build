import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * WP-MC5b (K7, VT6): STRUKTURVAKT mot en RÅ tabellkopi prod -> dev utenom det sanitert eksport-gatet. Hele repoets kode og konfigurasjon (ops, infra, CI, apps, modules, packages; ikke docs og ikke test) skannes etter databasekopi-verktøy og -setninger:
 * `pg_dump`/`pg_dumpall`/`pg_restore`/`pg_basebackup`, `COPY ... TO` (STDOUT/PROGRAM/fil), `COPY (SELECT ...)`, psql `\copy` og `postgres_fdw`/`dblink`. HVER fil med et treff står i `ALLOWED` med en BEGRUNNELSE (hva den faktisk gjør, og hvorfor det ikke er en kopi prod -> dev);
 * en NY fil med et treff feller testen (bruk `ops/nas/sanitized-export.sh`, eller legg filen hit med en begrunnelse som må forklares i review), og en oppføring uten treff feller den også (ingen råtnende unntak). Selve eksport-gatet har ingen treff.
 * Merk: dette er en vakt mot FEIL KODEVEI i repoet, ikke mot en eier som kjører `pg_dump` for hånd på sin egen maskin (det kan ingen repo-test hindre).
 */
const ROOT = resolve(import.meta.dirname, "../../..");
const SKIP = new Set(["node_modules", ".git", "dist", "docs", "test", "tests", "fixtures", "coverage", ".claude", ".vite-temp"]);
const EXT = /\.(sh|mjs|cjs|js|ts|tsx|sql|yml|yaml|json|ps1|py|toml)$|(^|\/)(Dockerfile[^/]*|Makefile)$/;

/**
 * Fiksrunde 1 (A-L4): `i`-flagg (`copy t to stdout` i små bokstaver er like ekte), `[^;]{0,200}?` mellom `COPY` og `TO` (et sitert eller skjema-kvalifisert navn, `COPY "min tabell" TO STDOUT`, `COPY public.t (a) TO PROGRAM '...'`, ble tidligere hoppet
 * over fordi gapet ikke kunne inneholde anførselstegn), og flere kopivei-verktøy: `pgcopydb`, `pgloader`, `CREATE SUBSCRIPTION` (logisk replikering kopierer hele tabeller) og `pg_export_snapshot`. Hver omgått form har en positiv kontroll i selvtesten under.
 */
export const COPY_PATTERNS: Readonly<Record<string, RegExp>> = Object.freeze({
  pg_tools: /\b(?:pg_(?:dump|dumpall|restore|basebackup|export_snapshot)|pgcopydb|pgloader)\b/i,
  copy_to: /\bCOPY\b[^;]{0,200}?\bTO\b\s*(?:STDOUT|PROGRAM|'|")/i,
  copy_paren: /\bCOPY\s*\(/i,
  backslash_copy: /\\copy\b/i,
  fdw: /\b(?:postgres_fdw|dblink)\b/i,
  subscription: /\bCREATE\s+SUBSCRIPTION\b/i
});

export function copyHitsIn(text: string): string[] {
  return Object.entries(COPY_PATTERNS).filter(([, re]) => re.test(text)).map(([name]) => name);
}

const ALLOWED: Readonly<Record<string, string>> = Object.freeze({
  ".github/workflows/ci.yml": "KOMMENTAR: sikkerhetskopitestene (ops/backup) kjøres i CI mot to ekte Postgres-klynger (pg_dump/pg_restore/psql + age); ingen kopi mot dev eller staging",
  "config/ci/gates.json": "OPS2b: navngir verktøyene (pg_dump/pg_restore/pg_dumpall/psql/age) som porten backup-tooling-present KUN sjekker finnes på PATH og som test-porten krever; kjører ingenting og kopierer ingen data",
  "modules/core/src/db/migrations/164_security_event_plane.sql": "KOMMENTAR i en migrasjon: en `pg_restore --disable-triggers` setter triggere tilbake til origin (se runbooken); migrasjonen kopierer ingenting",
  "modules/core/src/db/migrations/250_event_envelope_outbox.sql": "KOMMENTAR i en migrasjon: restore-fare for xid-telleren ved en FULL restore (ops/backup) i en ny klynge; migrasjonen kopierer ingenting",
  "modules/core/src/services/event-outbox.ts": "KOMMENTAR: samme restore-fare for xid-telleren; ingen kopi",
  "modules/owner-controls/scripts/infisical-live.ts": "Live-test av Infisical-hvelvets EGEN database (ikke Jarvis-appens): `pg_dump -Fc` av «infisical»-databasen og `pg_restore` inn i en KASTBAR scratch-database som slettes; ingen tenant-tabeller, aldri dev/staging",
  "modules/watchdog/src/backup.ts": "KOMMENTAR i vaktmodulen: i drift suppleres den med `pg_dump`/WAL-arkivering (runbooken); koden kopierer ingenting",
  "ops/backup/lib/backup.mjs": "BO-06: kryptert FULL backup (`pg_dump -Fc` av HELE databasen mot et eksportert snapshot, rett inn i `age`); aldri en tabellvis kopi, aldri i klartekst, aldri et mål i dev/staging",
  "ops/backup/lib/globals-filter.mjs": "Filter som SLIPPER GJENNOM kun kjente `pg_dumpall --globals-only`-former ved restore-verifisering og NEKTER psql-metakommandoer (`\\copy`, `\\!`, `\\i` ...) i dumpen; en vakt, ikke en kopi",
  "ops/backup/lib/proc.mjs": "Prosesshåndtering for backup-verktøyene (drepe prosessgruppen ved tidsavbrudd, inkl. pg_dump/age); kopierer ingenting selv",
  "ops/backup/lib/psql-session.mjs": "Én vedvarende psql-økt som holder det eksporterte snapshotet åpent mens `pg_dump` kjører (backup); kopierer ingenting selv",
  "ops/backup/lib/redact.mjs": "Redigerer verktøyutdata (pg_dump/rclone/rsync/ssh) før den havner i backup-loggen; kopierer ingenting",
  "ops/backup/lib/restore-verify.mjs": "Restore-VERIFISERING: dekrypterer siste backup og kjører `pg_restore` inn i en KASTBAR scratch-klynge som kastes etterpå (aldri en tenant-database, aldri dev/staging)",
  "ops/backup/lib/schedule.mjs": "Feilhåndtering i backup-planleggeren (verktøyfeil fra pg_restore/psql redigeres); kopierer ingenting selv",
  "ops/backup/lib/tools.mjs": "Beskrivelse av backup-verktøyene: `pg_dump`-utdata pipes rett inn i `age` (aldri til disk i klartekst)",
  "ops/backup/nas-restore-verify.sh": "Nattlig restore-verifisering i en herdet engangs-container (scratch); settet er ubetrodd; aldri en kopi mot dev/staging"
});

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else if (EXT.test(path) && st.size < 2_000_000 && !/\.test\.(ts|mjs)$/.test(name)) out.push(path);
  }
}

const files: string[] = [];
walk(ROOT, files);
const hits = new Map<string, string[]>();
for (const f of files) {
  const found = copyHitsIn(readFileSync(f, "utf8"));
  if (found.length > 0) hits.set(relative(ROOT, f), found);
}

describe("ingen rå tabellkopi prod -> dev utenom eksport-gatet (strukturvakt)", () => {
  it("skanneren ser hele repoet (sanity) og de kjente backup-filene", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(hits.has("ops/backup/lib/backup.mjs")).toBe(true);
  });

  it("HVER fil med et databasekopi-verktøy eller -uttrykk er begrunnet i ALLOWED; en ny fil feller testen (bruk ops/nas/sanitized-export.sh)", () => {
    const unexpected = [...hits.entries()].filter(([file]) => !(file in ALLOWED)).map(([file, kinds]) => `${file}: ${kinds.join(",")}`);
    expect(unexpected, "en ny kode- eller konfigfil kopierer databasedata: gå via det sanitert eksport-gatet, eller begrunn unntaket i ALLOWED").toEqual([]);
  });

  it("ingen oppføring i ALLOWED er foreldet (alle har fortsatt et treff) og hver begrunnelse er en ekte setning", () => {
    const stale = Object.keys(ALLOWED).filter((file) => !hits.has(file));
    expect(stale, "fjern oppføringer uten treff").toEqual([]);
    for (const [file, reason] of Object.entries(ALLOWED)) expect(reason.length, file).toBeGreaterThanOrEqual(40);
  });

  it("backupens pg_dump er en FULL, kryptert databasedump (aldri en tabellvis kopi): ingen tabell-/skjemautvalg og utdata pipes rett inn i age", () => {
    const backup = readFileSync(join(ROOT, "ops/backup/lib/backup.mjs"), "utf8");
    const calls = backup.split("\n").filter((l) => /command\("pg_dump"/.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call, call).not.toMatch(/["'`](?:-t|--table|-n|--schema|--exclude-table|--exclude-schema|--include-table)\b/);
      expect(call, call).toContain("-Fc");
    }
    expect(backup).toContain("pipeEncrypted(");
  });

  it("selve eksport-gatet og kommandoene rundt det inneholder INGEN kopiverktøy (det bygger pa SELECT og parameteriserte INSERT, aldri COPY/pg_dump)", () => {
    const gate = [...hits.keys()].filter((f) => f.startsWith("modules/core/src/vault-v2/export/") || /^apps\/api\/src\/sanitized-export-/.test(f) || f === "ops/nas/sanitized-export.sh");
    expect(gate).toEqual([]);
    for (const f of ["modules/core/src/vault-v2/export/gate.ts", "apps/api/src/sanitized-export-cli.ts", "apps/api/src/sanitized-export-main.ts", "ops/nas/sanitized-export.sh"]) {
      expect(copyHitsIn(readFileSync(join(ROOT, f), "utf8")), f).toEqual([]);
    }
  });

  describe("selvtest: skanneren ser hver kopiform og ignorerer vanlig kode", () => {
    const cases: Array<[string, string, string[]]> = [
      ["pg_dump", "pg_dump -Fc -t tenants jarvis > x.dump", ["pg_tools"]], ["pg_dumpall", "pg_dumpall --globals-only", ["pg_tools"]], ["pg_restore", "pg_restore -d dev x.dump", ["pg_tools"]],
      ["pg_basebackup", "pg_basebackup -D /data", ["pg_tools"]], ["COPY TO STDOUT", "COPY tenants TO STDOUT WITH CSV", ["copy_to"]], ["COPY TO fil", "COPY people (person_id) TO '/tmp/p.csv'", ["copy_to"]],
      ["COPY TO PROGRAM", "COPY t TO PROGRAM 'cat'", ["copy_to"]], ["COPY (SELECT", "COPY (SELECT * FROM people) TO STDOUT", ["copy_to", "copy_paren"]], ["psql \\copy", "\\copy people to 'p.csv'", ["backslash_copy", "copy_to"]],
      ["postgres_fdw", "CREATE EXTENSION postgres_fdw;", ["fdw"]], ["dblink", "SELECT * FROM dblink('host=prod', 'select 1')", ["fdw"]],
      // A-L4: hver omgått form (store/små bokstaver, sitert og skjema-kvalifisert navn, flere verktøy) har en positiv kontroll
      ["små bokstaver (copy ... to stdout)", "copy tenants to stdout with csv", ["copy_to"]], ["blandede bokstaver", "Copy Tenants To Stdout", ["copy_to"]], ["små bokstaver (pg_dump i stor skrift)", "PG_DUMP -Fc jarvis", ["pg_tools"]],
      ["sitert identifikator", "COPY \"min tabell\" TO STDOUT", ["copy_to"]], ["sitert identifikator til fil", "COPY \"people\" (\"person_id\") TO '/tmp/p.csv'", ["copy_to"]], ["skjema-kvalifisert navn", "COPY public.people TO STDOUT", ["copy_to"]],
      ["skjema-kvalifisert og sitert", "COPY \"public\".\"people\" TO PROGRAM 'cat > /tmp/p'", ["copy_to"]], ["flere linjer mellom COPY og TO", "COPY people (\n  person_id,\n  display_name\n)\nTO STDOUT", ["copy_to"]],
      ["COPY (SELECT i små bokstaver", "copy (select * from people) to stdout", ["copy_to", "copy_paren"]], ["\\COPY i store bokstaver", "\\COPY people TO 'p.csv'", ["backslash_copy", "copy_to"]],
      ["pgcopydb", "pgcopydb clone --source $PROD --target $DEV", ["pg_tools"]], ["pgloader", "pgloader postgresql://prod/db postgresql://dev/db", ["pg_tools"]],
      ["CREATE SUBSCRIPTION", "CREATE SUBSCRIPTION s CONNECTION 'host=prod' PUBLICATION p;", ["subscription"]], ["create subscription i små bokstaver", "create   subscription s connection 'x' publication p", ["subscription"]],
      ["pg_export_snapshot", "SELECT pg_export_snapshot();", ["pg_tools"]]
    ];
    for (const [name, text, kinds] of cases) it(`ser ${name}`, () => expect(copyHitsIn(text).sort()).toEqual([...kinds].sort()));
    it("ignorerer vanlig kode og tekst", () => {
      for (const text of [
        "SELECT * FROM people WHERE person_id = $1", "INSERT INTO tenants (tenant_id) VALUES ($1)", "const copy = structuredClone(x); // copy to clipboard", "Copy config.example.json to config.json", "COPY is a keyword", "copy to dev",
        // Dockerfile-/skall-ord og vanlig tekst med nesten-treff
        "COPY --from=build /app /app", "COPY package.json ./", "cp -r config/ backup/ # copy to the backup folder", "subscription CREATE_TOKEN", "create a subscription plan", "the pg_ prefix", "snapshot export"
      ]) {
        expect(copyHitsIn(text), text).toEqual([]);
      }
    });
  });
});
