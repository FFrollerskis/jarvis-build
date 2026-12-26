import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { psqlScript } from "./psql-session.mjs";

/**
 * WP-MC8b DA6: isolasjonsbevis ETTER restore. Limer MC8a-klassifiseringen (manifest + `-- jarvis-class:`-annotasjonene i nyere migrasjoner) til SQL-skriptet
 * `post-restore-isolation.sql`, kjører det mot den gjenopprettede scratch-databasen og tolker rapporten. Fail-closed: manglende/ugyldig klassifisering, psql-feil,
 * manglende eller ulesbar rapport og ethvert brudd gir `ok: false` - aldri «ingen rapport = greit» (jf. D-372: en stille exit 0 uten rapport er verre enn en feil).
 */
export class IsolationConfigError extends Error {}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
export const SCHEMA_MANIFEST_PATH = join(REPO_ROOT, "modules", "core", "src", "db", "schema-classes.baseline.json");
export const MIGRATIONS_DIR = join(REPO_ROOT, "modules", "core", "src", "db", "migrations");
export const ISOLATION_SQL_PATH = join(HERE, "post-restore-isolation.sql");
export const REPORT_MARKER = "JARVIS_RESTORE_ISOLATION_REPORT ";
/** Tabellene som gjør en database til Jarvis-databasen (kun den skal ha isolasjonsbevis; infisical/langfuse har et annet skjema). Avgjøres av MANIFESTET (forventet innhold), aldri av det gjenopprettede. */
export const JARVIS_MARKER_TABLES = ["public.schema_migrations", "public.tenants"];
/** Hvor mange ukjente brudd rapporten viser (resten telles i `violations_total`). */
export const MAX_REPORTED_VIOLATIONS = 50;

const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
/** `navn(type,type)` slik MC8a skriver signaturene (ingen mellomrom, `[]` for tabelltyper). `;` skiller oppføringene i SET-verdien, så den kan aldri inngå i en signatur. */
const SIGNATURE = /^[a-z_][a-z0-9_]{0,62}\([a-z0-9_[\],]*\)$/;
/** Hendelsestriggere som er lov i den gjenopprettede databasen (fiksrunde 1, F4). Pinnet og TOM: ingen er kjent eller ønsket; en ny oppføring krever en endring her og en begrunnelse. */
export const EVENT_TRIGGER_BASELINE = Object.freeze([]);
/** Innloggingsroller med BYPASSRLS/superuser utenom oppstartsbrukeren som er lov (fiksrunde 1, F5; gjelder også medlemmer av slike roller, fiksrunde 2 F6 b). Pinnet og TOM. */
export const PRIVILEGED_LOGIN_BASELINE = Object.freeze([]);
/**
 * Rollene beviset stoler på (fiksrunde 2, F6 a): en `true`-policy rettet kun mot dem er ikke et funn, og en SECURITY DEFINER-funksjon utenfor baselinen som de (eller et medlem) eier flagges likevel. SAMME liste som MC8a
 * `trustedPolicyRoles` (en drift-test i modules/core/test/mc8b-restore-isolation-drift.test.ts feller en avvikende liste). Settes ALLTID eksplisitt i preamblen, aldri overlatt til en omgivelsesinnstilling i databasen.
 */
export const TRUSTED_ROLES = Object.freeze(["jarvis_definer"]);
/**
 * Append-only bevistabeller uten FK til `tenants` (WP-MC13b: revisjonsrader kan ha en tenant uten rad, D-537). Unntaket fra `tenant_fk_missing` gjelder KUN så lenge ingen runtime-rolle kan endre, slette eller tømme tabellen.
 * SAMME liste som MC8a `appendOnlyEvidenceTables` (drift-testen feller en avvikende liste). Settes ALLTID eksplisitt i preamblen.
 */
export const APPEND_ONLY_EVIDENCE_TABLES = Object.freeze(["audit_chain_genesis", "audit_checkpoints", "audit_event_chain"]);
/** Skriptet avbryter med `JARVIS_RESTORE_ISOLATION_ABORT:<stage>:` før det har lest noe; stagen blir en egen rød dom. */
const ABORT_STAGE = /JARVIS_RESTORE_ISOLATION_ABORT:([a-z_]{1,40}):/;
const CLASSES = ["ORG_OWNED", "USER_OWNED", "PLATFORM", "GLOBAL"];
// Samme grammatikk som MC8a (`directives.ts` CLASS_LINE), kun fullinjekommentarer (slik alle annotasjonene i repoet står).
const CLASS_LINE = /^\s*--\s*jarvis-class:\s+(?:public\.)?([a-z_][a-z0-9_]*)\s+([A-Z_]+)(?:\s+tenant-payload="[^"]*")?\s*$/;

const printable = (value, max = 120) => String(value ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, max);

/** Er databasen Jarvis-databasen? Avgjøres av hva manifestet FORVENTER (en hostil dump kan ikke skjule markørtabellene: `missing_tables` ville felt det). */
export function isJarvisDatabase(entry) {
  const tables = new Set((entry?.tables ?? []).map((t) => t.table));
  return JARVIS_MARKER_TABLES.every((t) => tables.has(t));
}

/**
 * Leser klassene (tabell -> ORG_OWNED/USER_OWNED/PLATFORM/GLOBAL) fra MC8a-manifestet (frosne migrasjoner ≤ 148) + annotasjonene i nyere migrasjoner, og baseline-unntakene.
 * @returns {{ classes: Record<string, string[]>, exceptions: Set<string>, parentAllowlist: string[], tables: number }}
 */
export function loadIsolationClasses({ manifestPath = SCHEMA_MANIFEST_PATH, migrationsDir = MIGRATIONS_DIR } = {}) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new IsolationConfigError("MC8a-manifestet (schema-classes.baseline.json) mangler eller er ikke gyldig JSON");
  }
  if (manifest === null || typeof manifest !== "object" || manifest.classes === null || typeof manifest.classes !== "object") throw new IsolationConfigError("MC8a-manifestet har ingen `classes`");
  const byTable = new Map();
  const put = (table, cls) => {
    if (typeof table !== "string" || !NAME.test(table) || !CLASSES.includes(cls)) throw new IsolationConfigError("klassifiseringen har et ugyldig tabell- eller klassenavn");
    const previous = byTable.get(table);
    if (previous !== undefined && previous !== cls) throw new IsolationConfigError(`en tabell har to klasser (${printable(table, 63)}: ${previous}/${cls})`);
    byTable.set(table, cls);
  };
  for (const cls of CLASSES) {
    const list = manifest.classes[cls];
    if (!Array.isArray(list)) throw new IsolationConfigError(`MC8a-manifestet mangler klassen ${cls}`);
    for (const table of list) put(table, cls);
  }
  let files;
  try {
    files = readdirSync(migrationsDir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  } catch {
    throw new IsolationConfigError("migrasjonsmappen mangler (nyere tabeller klassifiseres av `-- jarvis-class:`-annotasjonene)");
  }
  if (files.length === 0) throw new IsolationConfigError("migrasjonsmappen er tom");
  for (const file of files) {
    for (const line of readFileSync(join(migrationsDir, file), "utf8").split("\n")) {
      const m = CLASS_LINE.exec(line);
      if (m !== null) put(m[1], m[2]);
    }
  }
  const classes = Object.fromEntries(CLASSES.map((cls) => [cls, [...byTable.entries()].filter(([, c]) => c === cls).map(([t]) => t).sort()]));
  const exceptions = new Set();
  for (const e of Array.isArray(manifest.exceptions) ? manifest.exceptions : []) {
    if (typeof e?.rule === "string" && typeof e?.table === "string") exceptions.add(`${e.rule}|${e.table}|${typeof e.detail === "string" ? e.detail : ""}`);
  }
  // manifestets oppføringer er `{ role, reason }` (strenger godtas også); ugyldige navn droppes IKKE stille - en ugyldig oppføring gjør klassifiseringen ubrukelig
  const parentAllowlist = [];
  for (const entry of Array.isArray(manifest.runtime_parent_allowlist) ? manifest.runtime_parent_allowlist : []) {
    const role = typeof entry === "string" ? entry : entry?.role;
    if (typeof role !== "string" || !NAME.test(role)) throw new IsolationConfigError("runtime_parent_allowlist har en ugyldig rolle");
    parentAllowlist.push(role);
  }
  parentAllowlist.sort();
  // SAMME liste som MC8a-reglene `definer_*` bruker (`definer_allowlist`): ikke en kopi. Manglende liste = ukjent oppsett (fail-closed), ikke «ingen baseline».
  if (!Array.isArray(manifest.definer_allowlist)) throw new IsolationConfigError("MC8a-manifestet mangler `definer_allowlist`");
  const definerAllowlist = [];
  for (const entry of manifest.definer_allowlist) {
    const signature = typeof entry === "string" ? entry : entry?.signature;
    if (typeof signature !== "string" || !SIGNATURE.test(signature)) throw new IsolationConfigError("definer_allowlist har en ugyldig signatur");
    definerAllowlist.push(signature);
  }
  definerAllowlist.sort();
  return { classes, exceptions, parentAllowlist, definerAllowlist, tables: byTable.size };
}

/**
 * `SET jarvis_restore.<navn> = '...'`-linjene som mater SQL-skriptet. Alle verdier er validerte identifikatorer (ingen sitering å lure). ALLE innstillingene skriptet leser settes her (en test sammenligner listene):
 * en omgivelsesinnstilling (`ALTER DATABASE .. SET jarvis_restore.<navn>`) i den gjenopprettede databasen kan dermed aldri endre dommen. En tom `trustedRoles` avvises: en tom verdi ville blitt standarden i SQL-et.
 */
export function buildIsolationPreamble({ classes, runtimeRole = "jarvis_app", parentAllowlist = [], definerAllowlist = [], eventTriggerBaseline = EVENT_TRIGGER_BASELINE, privilegedLoginBaseline = PRIVILEGED_LOGIN_BASELINE, trustedRoles = TRUSTED_ROLES, appendOnlyEvidence = APPEND_ONLY_EVIDENCE_TABLES }) {
  if (!NAME.test(runtimeRole)) throw new IsolationConfigError("ugyldig runtime-rolle");
  if (!Array.isArray(trustedRoles) || trustedRoles.length === 0) throw new IsolationConfigError("trusted_roles må ha minst én rolle");
  const list = (values) => {
    for (const v of values) if (!NAME.test(v)) throw new IsolationConfigError("ugyldig navn i klassifiseringen");
    return values.join(",");
  };
  const signatures = (values) => {
    for (const v of values) if (typeof v !== "string" || !SIGNATURE.test(v)) throw new IsolationConfigError("ugyldig signatur i definer_allowlist");
    return values.join(";");
  };
  return [
    `SET jarvis_restore.runtime_role = '${runtimeRole}';`,
    `SET jarvis_restore.org_owned = '${list(classes.ORG_OWNED)}';`,
    `SET jarvis_restore.user_owned = '${list(classes.USER_OWNED)}';`,
    `SET jarvis_restore.platform = '${list(classes.PLATFORM)}';`,
    `SET jarvis_restore.global = '${list(classes.GLOBAL)}';`,
    `SET jarvis_restore.parent_allowlist = '${list(parentAllowlist)}';`,
    `SET jarvis_restore.trusted_roles = '${list(trustedRoles)}';`,
    `SET jarvis_restore.definer_allowlist = '${signatures(definerAllowlist)}';`,
    `SET jarvis_restore.event_trigger_baseline = '${list(eventTriggerBaseline)}';`,
    `SET jarvis_restore.privileged_login_baseline = '${list(privilegedLoginBaseline)}';`,
    `SET jarvis_restore.append_only_evidence = '${list(appendOnlyEvidence)}';`,
    ""
  ].join("\n");
}

/** Tolker stdout fra skriptet: nøyaktig én rapportlinje med riktig form, ellers `null` (ulesbart = brudd, aldri «ok»). */
export function parseIsolationReport(stdout) {
  const lines = String(stdout).split("\n").filter((l) => l.startsWith(REPORT_MARKER));
  if (lines.length !== 1) return null;
  let report;
  try {
    report = JSON.parse(lines[0].slice(REPORT_MARKER.length));
  } catch {
    return null;
  }
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(report) || report.version !== 1 || !Array.isArray(report.violations) || !Array.isArray(report.roles_checked) || !isObj(report.counts) || !isObj(report.by_rule) || !Number.isSafeInteger(report.violations_total)) return null;
  for (const v of report.violations) if (!isObj(v) || typeof v.rule !== "string" || typeof v.detail !== "string") return null;
  let sum = 0;
  for (const n of Object.values(report.by_rule)) {
    if (!Number.isSafeInteger(n) || n < 0) return null;
    sum += n;
  }
  if (sum !== report.violations_total) return null; // tellingene må henge sammen, ellers er rapporten ikke til å stole på
  return report;
}

/**
 * Kjører isolasjonsbeviset mot `database` (den gjenopprettede scratch-databasen) og klassifiserer funnene mot manifestets baseline-unntak.
 * `ok: true` KUN når skriptet kjørte, rapporten er lesbar og ingen funn står igjen utenfor unntakene. Rapporten har kun navn og antall.
 * `violations` er et UTVALG (maks 5 per regel, maks 50) av de ukjente; `by_rule`/`violations_total` teller ALLE ukjente.
 * @returns {Promise<{ ok: boolean, error?: string, runtime_role?: string, roles_checked?: string[], tables_present?: number, violations?: Array<{ rule: string, table: string | null, detail: string }>, violations_total?: number, by_rule?: Record<string, number>, known_exceptions?: number, counts?: Record<string, number> }>}
 */
export async function runPostRestoreIsolation(scratchRunner, database, { runtimeRole = "jarvis_app", config, sqlPath = ISOLATION_SQL_PATH, load } = {}) {
  let preamble;
  let exceptions;
  let sql;
  try {
    const loaded = config ?? loadIsolationClasses(load);
    preamble = buildIsolationPreamble({ classes: loaded.classes, runtimeRole, parentAllowlist: loaded.parentAllowlist, definerAllowlist: loaded.definerAllowlist ?? [] });
    exceptions = loaded.exceptions;
    sql = readFileSync(sqlPath, "utf8");
  } catch (err) {
    return { ok: false, error: `isolasjonsbeviset kunne ikke settes opp: ${printable(err?.message, 200)}` };
  }
  let stdout;
  try {
    stdout = await psqlScript(scratchRunner, database, `${preamble}${sql}`);
  } catch (err) {
    const aborted = ABORT_STAGE.exec(String(err?.message ?? ""));
    if (aborted !== null) return { ok: false, stage: aborted[1], error: `isolasjonsbeviset avbrutt (${aborted[1]}): ${printable(err?.message, 300)}` };
    return { ok: false, error: `isolasjonsskriptet feilet: ${printable(err?.message, 240)}` };
  }
  const report = parseIsolationReport(stdout);
  if (report === null) return { ok: false, error: "isolasjonsskriptet ga ingen lesbar rapport (ingen rapport er aldri det samme som «ingen brudd»)" };
  const unknown = [];
  const listedByRule = {};
  const unknownByRule = {};
  let known = 0;
  for (const v of report.violations) {
    listedByRule[v.rule] = (listedByRule[v.rule] ?? 0) + 1;
    const key = `${v.rule}|${typeof v.table === "string" ? v.table : ""}|${v.detail}`;
    if (exceptions.has(key)) known += 1;
    else {
      unknown.push({ rule: printable(v.rule, 60), table: typeof v.table === "string" ? printable(v.table, 80) : null, detail: printable(v.detail) });
      unknownByRule[v.rule] = (unknownByRule[v.rule] ?? 0) + 1;
    }
  }
  // Skriptet lister kun de første funnene per regel. Funn som ikke er listet kan ikke sammenlignes med unntakene og regnes derfor som UKJENTE (baseline-unntakene er få per regel, langt under taket).
  for (const [rule, n] of Object.entries(report.by_rule)) {
    const cut = n - (listedByRule[rule] ?? 0);
    if (cut > 0) unknownByRule[rule] = (unknownByRule[rule] ?? 0) + cut;
  }
  const total = Object.values(unknownByRule).reduce((a, n) => a + n, 0);
  // vis noen få per regel først (en flom av én regel skal ikke skjule en annen), opp til taket
  const perRule = {};
  const shown = unknown.filter((v) => (perRule[v.rule] = (perRule[v.rule] ?? 0) + 1) <= 5).slice(0, MAX_REPORTED_VIOLATIONS);
  const counts = {};
  for (const [k, n] of Object.entries(report.counts)) if (Number.isSafeInteger(n)) counts[printable(k, 40)] = n;
  return {
    ok: total === 0,
    runtime_role: printable(report.runtime_role, 63),
    roles_checked: report.roles_checked.slice(0, 20).map((r) => printable(r, 63)),
    tables_present: Number.isSafeInteger(report.tables_present) ? report.tables_present : 0,
    violations: shown,
    violations_total: total,
    by_rule: Object.fromEntries(Object.entries(unknownByRule).map(([rule, n]) => [printable(rule, 60), n])),
    known_exceptions: known,
    counts
  };
}
