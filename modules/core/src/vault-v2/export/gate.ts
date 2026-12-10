import { createHash } from "node:crypto";
import type pg from "pg";
import {
  EXPORT_SOURCE_ENVIRONMENT, EXPORT_TARGET_ENVIRONMENT, SANITIZED_EXPORT_SCHEMA, isExportRefusalCode, parseVaultEnvironment,
  type ExportRefusalCode, type VaultSignalSink
} from "@jarvis/contracts";
import { withTenantTransaction } from "../../db/pool.ts";
import { writeAudit } from "../../services/audit-writer.ts";
import { scanForSecrets } from "../../services/secret-scan.ts";
import { scanStructuredForSecrets } from "../../services/secret-scan-structured.ts";
import { EXPORT_ALLOWLIST, EXPORT_ALLOWLIST_VERSION, allowlistDigest, type ExportColumn, type ExportTable } from "./allowlist.ts";
import { detectPii } from "./pii.ts";
import { PseudonymCollisionError, Pseudonymizer, isSyntheticPseudonym } from "./pseudonym.ts";

/**
 * WP-MC5b (K7, VT6, HF3 §6.2): SANITERT EKSPORT-GATE - den ENESTE veien en tenants data forlater produksjon mot staging. Biblioteket (denne filen) er rent og testbart; ops-kommandoen (`apps/api/src/sanitized-export-cli.ts`) er det tynne skallet.
 *
 *   1. MILJØVAKT: eksporten leser KUN fra `prod` og skriver KUN til `staging` (`assertExportEnvironments`); innlasting kjører KUN i `staging` (`assertImportEnvironment`). Alt annet er et avslag (`source_environment_not_prod`, `target_environment_invalid`, `import_environment_not_staging`).
 *   2. LUKKET ALLOWLIST (`allowlist.ts`): kun klassifiserte tabeller og kolonner; en kolonne har nøyaktig én behandling. Kun `business`-tenants kan eksporteres (en personlig tenant er aldri eksporterbar: `tenant_not_exportable`).
 *   3. PSEUDONYMISERING med et saltet, forkastet HMAC per eksport (`pseudonym.ts`); fritekst og pekere FJERNES; lukkede verdier utenfor settet feller eksporten.
 *   4. SKANNING av hele utdata (`scanStructuredForSecrets`/`scanForSecrets` + PII-detektorene) FØR noe skrives; ethvert treff feller eksporten (`secret_detected`/`pii_detected`, kun typer og kolonner i meldingen).
 *   5. REVISJON: `vault.export_run` (ALLOW) skrives FØR filen frigis; `vault.export_refused` (DENY) ved avslag (kun fast kode og kolonnenavn fra allowlisten; aldri en verdi).
 * Kilden åpnes i en READ ONLY-transaksjon med tenantens RLS-kontekst; innlasting skjer i ÉN transaksjon som bruker parameteriserte, faste INSERT-setninger bygget fra allowlisten (aldri fra filens innhold), og overskriver aldri (`target_conflict`).
 * En eksportfil er UBETRODD inndata: `validateSanitizedExport` sjekker skjema, miljøer, allowlist-avtrykk, kontrollsum, hver rad og hver verdi (pseudonymer MÅ ha det syntetiske formatet) og skanner på nytt.
 */
export class ExportRefusal extends Error {
  constructor(readonly code: ExportRefusalCode, readonly detail: readonly string[] = []) {
    super(`export_refused:${code}${detail.length > 0 ? `:${detail.join(",")}` : ""}`);
    this.name = "ExportRefusal";
  }
}

export type ExportRow = Record<string, unknown>;

export interface SanitizedExport {
  schema: typeof SANITIZED_EXPORT_SCHEMA;
  export_id: string;
  created_at: string;
  source_environment: typeof EXPORT_SOURCE_ENVIRONMENT;
  target_environment: typeof EXPORT_TARGET_ENVIRONMENT;
  allowlist_version: string;
  allowlist_digest: string;
  tables: Record<string, { rows: ExportRow[] }>;
  checksum: string;
}

export interface ExportSummary {
  export_id: string;
  tables: Record<string, number>;
  total_rows: number;
  checksum: string;
  /** Størrelsen på den serialiserte filen i byte (UTF-8). */
  bytes: number;
}

/** Tak per tabell og for hele filen: et eier-register er lite; overskridelsen er en FEIL (aldri en stille avkorting). */
export const EXPORT_MAX_ROWS_PER_TABLE = 20_000;
export const EXPORT_MAX_BYTES = 64 * 1024 * 1024;
const EXPORT_ID_RE = /^exp_[0-9a-f]{32}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ARTIFACT_KEYS = ["allowlist_digest", "allowlist_version", "checksum", "created_at", "export_id", "schema", "source_environment", "tables", "target_environment"];

// ---------------------------------------------------------------------------------------------------------------------------------------------------- miljøvakt

/** Eksport: prosessen MÅ kjøre i `prod` (kun prod-lesing) og målet MÅ være `staging` (kun staging-skriving). */
export function assertExportEnvironments(processEnvironment: unknown, target: unknown): void {
  if (parseVaultEnvironment(processEnvironment) !== EXPORT_SOURCE_ENVIRONMENT) throw new ExportRefusal("source_environment_not_prod");
  if (target !== EXPORT_TARGET_ENVIRONMENT) throw new ExportRefusal("target_environment_invalid");
}

/** Innlasting: prosessen MÅ kjøre i `staging`. En prod-, dev- eller recovery-prosess skriver aldri en eksportfil inn. */
export function assertImportEnvironment(processEnvironment: unknown): void {
  if (parseVaultEnvironment(processEnvironment) !== EXPORT_TARGET_ENVIRONMENT) throw new ExportRefusal("import_environment_not_staging");
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------- verdier

/** Kanonisk JSON (sorterte nøkler, ingen mellomrom): kontrollsummen avhenger ikke av nøkkelrekkefølge eller formatering i filen. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const violation = (table: ExportTable, column: ExportColumn): never => {
  throw new ExportRefusal("closed_value_violation", [`${table.table}.${column.name}`]);
};

/** Behandler en KILDEverdi (fra databasen) etter kolonnens behandling. Kaster `closed_value_violation` ved enhver verdi utenfor den lukkede formen. */
function treat(table: ExportTable, column: ExportColumn, raw: unknown, pz: Pseudonymizer): unknown {
  if (raw === null || raw === undefined) return column.nullable ? null : violation(table, column);
  const t = column.treatment;
  switch (t.t) {
    case "pseudonym": return typeof raw === "string" && raw !== "" ? pz.make(t.kind, raw) : violation(table, column);
    case "enum": return typeof raw === "string" && t.values.includes(raw) ? raw : violation(table, column);
    case "enum_array": return Array.isArray(raw) && raw.length <= t.max && raw.every((v) => typeof v === "string" && t.values.includes(v)) ? [...(raw as string[])] : violation(table, column);
    case "pattern": return typeof raw === "string" && raw.length <= t.max && t.re.test(raw) ? raw : violation(table, column);
    case "timestamp": {
      const ms = raw instanceof Date ? raw.getTime() : Number.NaN;
      return Number.isFinite(ms) ? new Date(ms).toISOString() : violation(table, column);
    }
    case "integer": {
      const n = typeof raw === "number" ? raw : typeof raw === "string" && /^-?\d{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
      return Number.isSafeInteger(n) && n >= t.min && n <= t.max ? n : violation(table, column);
    }
    case "remove": return typeof t.replacement === "object" && t.replacement !== null ? { ...t.replacement } : t.replacement;
  }
}

/** Kontrollerer en verdi i en UBETRODD fil mot kolonnens lukkede form (pseudonymer MÅ være syntetiske). */
function checkImported(table: ExportTable, column: ExportColumn, value: unknown): void {
  if (value === null) {
    if (!column.nullable) violation(table, column);
    return;
  }
  const t = column.treatment;
  const ok = ((): boolean => {
    switch (t.t) {
      case "pseudonym": return isSyntheticPseudonym(t.kind, value);
      case "enum": return typeof value === "string" && t.values.includes(value);
      case "enum_array": return Array.isArray(value) && value.length <= t.max && value.every((v) => typeof v === "string" && t.values.includes(v));
      case "pattern": return typeof value === "string" && value.length <= t.max && t.re.test(value);
      case "timestamp": return typeof value === "string" && ISO_RE.test(value) && Number.isFinite(Date.parse(value));
      case "integer": return typeof value === "number" && Number.isSafeInteger(value) && value >= t.min && value <= t.max;
      case "remove": return typeof t.replacement === "object" && t.replacement !== null ? typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0 : value === t.replacement;
    }
  })();
  if (!ok) violation(table, column);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------- skanning

/**
 * Siste sperre over HELE utdata: (1) hele strukturen (nøkler og verdier) mot den ENE hemmelighetsskanneren; (2) hver tekstverdi som IKKE er bevist syntetisk av sin lukkede form mot skanneren og PII-detektorene. Pseudonymer, tidsstempler og heltall er allerede bevist av formen
 * (en tilfeldig hex-rad i et pseudonym ville ellers kunne ligne et telefonnummer). Kaster `secret_detected`/`pii_detected` med KUN typer og `tabell.kolonne`.
 */
export function scanSanitizedExport(tables: Record<string, { rows: ExportRow[] }>): void {
  const structured = scanStructuredForSecrets(tables);
  if (structured.findings.length > 0) throw new ExportRefusal("secret_detected", structured.findings.map((f) => f.kind));
  for (const table of EXPORT_ALLOWLIST) {
    for (const row of tables[table.table]?.rows ?? []) {
      for (const column of table.columns) {
        const t = column.treatment;
        if (t.t === "timestamp" || t.t === "integer" || (t.t === "pseudonym" && isSyntheticPseudonym(t.kind, row[column.name]))) continue;
        const values = Array.isArray(row[column.name]) ? (row[column.name] as unknown[]) : [row[column.name]];
        for (const v of values) {
          const text = typeof v === "string" ? v : v !== null && typeof v === "object" ? JSON.stringify(v) : "";
          if (text === "") continue;
          if (scanForSecrets(text).findings.length > 0) throw new ExportRefusal("secret_detected", [`${table.table}.${column.name}`]);
          const pii = detectPii(text);
          if (pii.length > 0) throw new ExportRefusal("pii_detected", [`${table.table}.${column.name}`, ...pii.map((p) => p.kind)]);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------- eksport

export interface BuildExportInput {
  readonly tenant_id: string;
  /** Prosessens `JARVIS_ENV` (valideres: MÅ være `prod`). */
  readonly process_environment: unknown;
  /** Målmiljøet kallet erklærer (MÅ være `staging`). */
  readonly target_environment: unknown;
  /** 32+ tilfeldige byte; brukes KUN til HMAC og nullstilles av kallerens `finally` (biblioteket kopierer og nullstiller sin egen kopi). */
  readonly salt: Uint8Array;
  readonly export_id: string;
  readonly now: Date;
  readonly max_rows_per_table?: number;
  /** SØM FOR TESTER (tvinge en pseudonymkollisjon); produksjonskoden oppgir den aldri (en strukturell vakt sjekker det). */
  readonly digest?: (key: Buffer, kind: string, value: string) => string;
}

/** Leser kilden (prod) READ ONLY, behandler hver kolonne, skanner og gir en eksportfil + sammendrag. Skriver ingenting. */
export async function buildSanitizedExport(pool: pg.Pool, input: BuildExportInput): Promise<{ artifact: SanitizedExport; summary: ExportSummary }> {
  assertExportEnvironments(input.process_environment, input.target_environment);
  if (!EXPORT_ID_RE.test(input.export_id)) throw new ExportRefusal("artifact_invalid", ["export_id"]);
  const max = input.max_rows_per_table ?? EXPORT_MAX_ROWS_PER_TABLE;
  const raw = new Map<string, Record<string, unknown>[]>();
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [input.tenant_id]);
    const tenant = await client.query("SELECT kind FROM tenants WHERE tenant_id = $1", [input.tenant_id]);
    if ((tenant.rowCount ?? 0) === 0) throw new ExportRefusal("tenant_not_found");
    if ((tenant.rows[0] as { kind?: unknown }).kind !== "business") throw new ExportRefusal("tenant_not_exportable");
    for (const table of EXPORT_ALLOWLIST) {
      // identifikatorene kommer fra den lukkede allowlisten (aldri fra inndata); verdiene er parametere
      const res = await client.query(`SELECT ${table.columns.map((c) => c.name).join(", ")} FROM ${table.table} WHERE ${table.scope} ORDER BY ${table.order_by} LIMIT $2`, [input.tenant_id, max + 1]);
      if (res.rows.length > max) throw new ExportRefusal("row_limit_exceeded", [table.table]);
      raw.set(table.table, res.rows as Record<string, unknown>[]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  const pz = new Pseudonymizer(input.salt, input.digest !== undefined ? { digest: input.digest } : {});
  try {
    const tables: Record<string, { rows: ExportRow[] }> = {};
    const counts: Record<string, number> = {};
    for (const table of EXPORT_ALLOWLIST) {
      const rows: ExportRow[] = [];
      for (const source of raw.get(table.table) ?? []) {
        const out: ExportRow = {};
        for (const column of table.columns) out[column.name] = treat(table, column, source[column.name], pz);
        rows.push(out);
      }
      tables[table.table] = { rows };
      counts[table.table] = rows.length;
    }
    scanSanitizedExport(tables);
    const checksum = sha256(canonicalJson(tables));
    const artifact: SanitizedExport = {
      schema: SANITIZED_EXPORT_SCHEMA, export_id: input.export_id, created_at: input.now.toISOString(), source_environment: EXPORT_SOURCE_ENVIRONMENT, target_environment: EXPORT_TARGET_ENVIRONMENT,
      allowlist_version: EXPORT_ALLOWLIST_VERSION, allowlist_digest: allowlistDigest(), tables, checksum
    };
    const bytes = Buffer.byteLength(JSON.stringify(artifact), "utf8");
    if (bytes > EXPORT_MAX_BYTES) throw new ExportRefusal("row_limit_exceeded", ["bytes"]);
    return { artifact, summary: { export_id: input.export_id, tables: counts, total_rows: Object.values(counts).reduce((a, b) => a + b, 0), checksum, bytes } };
  } catch (err) {
    if (err instanceof PseudonymCollisionError) throw new ExportRefusal("pseudonym_collision", [err.kind]);
    throw err;
  } finally {
    pz.destroy();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------- innlasting (staging)

/** Streng validering av en UBETRODD eksportfil (parset JSON). Kaster `ExportRefusal`; returnerer filen som en `SanitizedExport` først når ALT stemmer. */
export function validateSanitizedExport(raw: unknown): SanitizedExport {
  const bad = (code: ExportRefusalCode, ...detail: string[]): never => {
    throw new ExportRefusal(code, detail);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("artifact_invalid", "root");
  const a = raw as Record<string, unknown>;
  if (JSON.stringify(Object.keys(a).sort()) !== JSON.stringify(ARTIFACT_KEYS)) return bad("artifact_invalid", "keys");
  if (a["schema"] !== SANITIZED_EXPORT_SCHEMA) return bad("artifact_invalid", "schema");
  if (typeof a["export_id"] !== "string" || !EXPORT_ID_RE.test(a["export_id"])) return bad("artifact_invalid", "export_id");
  if (typeof a["created_at"] !== "string" || !ISO_RE.test(a["created_at"]) || !Number.isFinite(Date.parse(a["created_at"]))) return bad("artifact_invalid", "created_at");
  if (a["source_environment"] !== EXPORT_SOURCE_ENVIRONMENT || a["target_environment"] !== EXPORT_TARGET_ENVIRONMENT) return bad("artifact_environment_mismatch");
  if (a["allowlist_version"] !== EXPORT_ALLOWLIST_VERSION || a["allowlist_digest"] !== allowlistDigest()) return bad("allowlist_stale");
  const tables = a["tables"];
  if (typeof tables !== "object" || tables === null || Array.isArray(tables)) return bad("artifact_invalid", "tables");
  const present = Object.keys(tables as Record<string, unknown>);
  for (const name of present) {
    if (!EXPORT_ALLOWLIST.some((t) => t.table === name)) return bad("table_not_allowlisted", name);
  }
  if (present.length !== EXPORT_ALLOWLIST.length || EXPORT_ALLOWLIST.some((t) => !present.includes(t.table))) return bad("artifact_invalid", "table_set");
  for (const table of EXPORT_ALLOWLIST) {
    const entry = (tables as Record<string, unknown>)[table.table] as Record<string, unknown> | null;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry) || JSON.stringify(Object.keys(entry)) !== JSON.stringify(["rows"]) || !Array.isArray(entry["rows"])) return bad("artifact_invalid", `${table.table}.rows`);
    const rows = entry["rows"] as unknown[];
    if (rows.length > EXPORT_MAX_ROWS_PER_TABLE) return bad("row_limit_exceeded", table.table);
    const expected = table.columns.map((c) => c.name).sort();
    for (const row of rows) {
      if (typeof row !== "object" || row === null || Array.isArray(row)) return bad("artifact_invalid", `${table.table}.row`);
      const keys = Object.keys(row);
      const extra = keys.find((k) => !table.columns.some((c) => c.name === k));
      if (extra !== undefined) return bad("column_not_allowlisted", `${table.table}.${extra.slice(0, 40).replace(/[^A-Za-z0-9_]/g, "?")}`);
      if (JSON.stringify([...keys].sort()) !== JSON.stringify(expected)) return bad("artifact_invalid", `${table.table}.columns`);
      for (const column of table.columns) checkImported(table, column, (row as Record<string, unknown>)[column.name]);
    }
  }
  if (typeof a["checksum"] !== "string" || a["checksum"] !== sha256(canonicalJson(tables))) return bad("artifact_invalid", "checksum");
  const typed = a as unknown as SanitizedExport;
  scanSanitizedExport(typed.tables);
  // nøyaktig én tenant-rad; alle rader peker på den (en blandet fil er aldri en eksport av ÉN tenant)
  const tenantRows = typed.tables["tenants"]?.rows ?? [];
  if (tenantRows.length !== 1) return bad("artifact_invalid", "tenant_rows");
  const tenantId = (tenantRows[0] as ExportRow)["tenant_id"];
  for (const name of ["person_tenants", "organizations", "business_units"]) {
    if ((typed.tables[name]?.rows ?? []).some((r) => r["tenant_id"] !== tenantId)) return bad("artifact_invalid", `${name}.tenant_id`);
  }
  return typed;
}

export interface LoadResult {
  readonly export_id: string;
  readonly tenant_id: string;
  readonly tables: Record<string, number>;
  readonly total_rows: number;
}

const CAST: Readonly<Record<ExportColumn["type"], string>> = Object.freeze({ text: "", timestamptz: "::timestamptz", integer: "::bigint", "text[]": "::text[]", jsonb: "::jsonb" });

/**
 * Skriver en VALIDERT eksportfil inn i staging i ÉN transaksjon (alt eller ingenting) og skriver revisjonen i samme transaksjon. `dry_run: true` utfører alt og RULLER TILBAKE (tallene er de faktiske). Eksisterende rader overskrives aldri (`target_conflict`).
 * Prosessen MÅ kjøre i `staging` (`import_environment_not_staging`).
 */
export async function loadSanitizedExport(pool: pg.Pool, artifact: SanitizedExport, options: { process_environment: unknown; dry_run?: boolean; actor?: string }): Promise<LoadResult> {
  assertImportEnvironment(options.process_environment);
  const validated = validateSanitizedExport(artifact);
  const tenantId = (validated.tables["tenants"]?.rows[0] as ExportRow)["tenant_id"] as string;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    const counts: Record<string, number> = {};
    for (const table of EXPORT_ALLOWLIST) {
      // fast setning per tabell, bygget fra den lukkede allowlisten (aldri fra filens innhold); verdiene er parametere
      const sql = `INSERT INTO ${table.table} (${table.columns.map((c) => c.name).join(", ")}) VALUES (${table.columns.map((c, i) => `$${i + 1}${CAST[c.type]}`).join(", ")})`;
      const rows = validated.tables[table.table]?.rows ?? [];
      for (const row of rows) {
        await client.query(sql, table.columns.map((c) => (c.type === "jsonb" && row[c.name] !== null ? JSON.stringify(row[c.name]) : row[c.name])));
      }
      counts[table.table] = rows.length;
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (options.dry_run !== true) {
      await writeAudit(client, { tenant_id: tenantId, person_id: options.actor ?? "system" }, {
        type: "vault.export_run", decision: "ALLOW", reason: "sanitized_export_loaded",
        payload: { phase: "import", export_id: validated.export_id, source_environment: validated.source_environment, target_environment: validated.target_environment, tables: counts, total_rows: total, checksum: validated.checksum }
      });
      await client.query("COMMIT");
    } else {
      await client.query("ROLLBACK");
    }
    return { export_id: validated.export_id, tenant_id: tenantId, tables: counts, total_rows: total };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    if ((err as { code?: unknown }).code === "23505") throw new ExportRefusal("target_conflict");
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------- revisjon og signal

/** `vault.export_run` (kilden): MÅ lykkes FØR filen frigis (en feil kastes videre: ingen fil uten revisjonsrad). Kun tellinger, kontrollsum og faste koder - aldri en verdi. */
export async function auditExportRun(pool: pg.Pool, tenantId: string, actor: string, summary: ExportSummary, environments: { source: string; target: string }): Promise<void> {
  await withTenantTransaction(pool, tenantId, async (client) => {
    await writeAudit(client, { tenant_id: tenantId, person_id: actor }, {
      type: "vault.export_run", decision: "ALLOW", reason: "sanitized_export_created",
      payload: { phase: "export", export_id: summary.export_id, source_environment: environments.source, target_environment: environments.target, tables: summary.tables, total_rows: summary.total_rows, checksum: summary.checksum }
    });
  });
}

/**
 * `vault.export_refused` (DENY) + signal. BEST EFFORT (aldri et kast): et avslag skal aldri bli en annen feil fordi revisjonen ikke lot seg skrive (tenanten finnes kanskje ikke i denne databasen). Kun den lukkede koden og kolonnenavn fra allowlisten (aldri en verdi).
 * Returnerer om revisjonsraden ble skrevet.
 */
export async function auditExportRefusal(
  pool: pg.Pool, tenantId: string, actor: string, refusal: ExportRefusal, context: { phase: "export" | "import"; source_environment: string | null; target_environment: string | null },
  signals?: VaultSignalSink, nowMs: number = Date.now()
): Promise<boolean> {
  let written = false;
  const detail = refusal.detail.filter((d) => /^[A-Za-z0-9_.]{1,80}$/.test(d)).slice(0, 8);
  try {
    await withTenantTransaction(pool, tenantId, async (client) => {
      await writeAudit(client, { tenant_id: tenantId, person_id: actor }, {
        type: "vault.export_refused", decision: "DENY", reason: refusal.code,
        payload: { phase: context.phase, source_environment: context.source_environment, target_environment: context.target_environment, detail }
      });
    });
    written = true;
  } catch {
    // best effort
  }
  if (signals !== undefined && isExportRefusalCode(refusal.code) && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(tenantId)) {
    try {
      await signals.emit({ kind: "export_refused", tenant_id: tenantId, at_ms: nowMs, code: refusal.code });
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }
  return written;
}
