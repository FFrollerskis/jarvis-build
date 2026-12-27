import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import pgRuntime from "pg";
import { computeErasureFingerprint, writeAudit } from "@jarvis/core";

/**
 * Logisk backup/restore v1 (Tier 1, DEPLOYMENT §4): app-nivå NDJSON per
 * tabell, deterministisk restore i FK-trygg rekkefølge, med MÅLT tid.
 * I drift suppleres dette med pg_dump/WAL-arkivering (runbook); kryptering
 * (age) skjer før filene forlater maskinen. En backup som aldri er
 * gjenopprettet regnes ikke som verifisert - derfor er restore en test.
 *
 * Q-20 (docs/DATA_ERASURE.md §8): `knowledge_documents`/`knowledge_embeddings`
 * manglet fra denne listen siden UA-2 P0 (reell pre-eksisterende gap - backup
 * dekket aldri knowledge-innhold i det hele tatt). `erasure_requests`/
 * `erasure_fingerprints` MÅ overleve en restore for at resurrection-
 * suppresjonen (§5) fortsatt skal virke etterpå - se `reapplyErasuresAfterRestore`.
 */
const TIER1_TABLES = [
  // WP-MC2 (HF3 MC-2, migrasjon 160): organisasjonens varige livssyklushistorikk (append-only bevis) og den tomme, dormante forretningsenhet-strukturen følger med i backup/restore.
  // WP-MC7 fiks-runde 1 (A-F6, migrasjon 165): `authority_policies` (versjonerte, uforanderlige authority-policyer = BEVISET for hvilken autoritet en organisasjon hadde) står rett etter `tenants` (fremmednøkkel). Uten den mistet en logisk restore policyhistorikken (fail closed: en ekstern tenant
  // uten policy nektes, men historikken er bevis). `device_trust_events` (MC-4a) er IKKE med her: det er et åpent gap i MC-4a, ikke MC-7s.
  // WP-MC5b (HF3 MC-5 del b, migrasjon 174): `secret_refs` (tenantens register over PEKERE til hvelvet; aldri en verdi) og `secret_ref_events` (append-only historikk) følger med. Uten dem mistet en restore hvilke refs som er registrert og deres rotasjonsbaseline
  // (`last_rotated_at`); `secret_refs` står før hendelsene (fremmednøkkel). Verdiene ligger i hvelvet og er et eget backup-ansvar (Infisical-DB + nøkkeldepot).
  // WP-MC6a (HF3 MC-6 del a, migrasjon 175/176): tilkoblingsregisteret (`service_connections`: peker til secret_ref og delegert person, aldri en verdi) med append-only historikk, og provider-verifiseringene (`provider_verifications`) med historikk følger med. Uten dem mistet en restore hvilke tilkoblinger
  // organisasjonen har og deres status/verifisering (en restore uten registeret er stille «uregistrert» = den eldre stien). `service_connections` står etter `secret_refs` og `person_tenants` (fremmednøkler) og før sine hendelser. Verdiene ligger i hvelvet.
  "tenants", "authority_policies", "people", "person_tenants", "organizations", "org_lifecycle_events", "business_units", "secret_refs", "secret_ref_events", "projects", "sites", "rooms",
  "service_connections", "service_connection_events", "provider_verifications", "provider_verification_events",
  "devices", "memory_spaces", "sessions", "messages", "events", "tasks", "capabilities",
  // WP-MC13b (migrasjon 180): revisjonskjeden, sjekkpunktene og genesis følger revisjonsradene (hentes i samme øyeblikksbilde, se `readAuditTables`); uten dem ville en restore gjøre hele loggen til «rader uten kjede».
  "approvals", "audit_events", "audit_chain_genesis", "audit_event_chain", "audit_checkpoints", "cost_events", "memory_sources", "memory_items",
  "memory_versions", "entities", "relations", "memory_item_entities", "summaries",
  "embeddings", "decisions", "commitments", "deadlines", "tool_executions", "artifacts",
  "knowledge_documents", "knowledge_embeddings", "erasure_requests", "erasure_fingerprints",
  // WP-MC4b (HF3 MC-4 del b, migrasjon 167/168): KONFIGURASJONEN som strammer sikkerheten følger med i backup/restore, ellers ville en restore stille løse den: de versjonerte lock-tersklene (`org_lock_policies`; uten dem faller en skjerpet organisasjon tilbake til kode-standarden),
  // gjenopprettingskontaktene (pekere, aldri verdier) og succession-oppsettet (aktivering og custodians). Selve forløpene (`recovery_requests`, godkjenninger, varsler, `succession_capabilities`, `approval_prompt_events`) er flyktig bevis med revisjonsloggen (`audit_events`) som varig spor: en restore starter uten åpne forløp (fail closed).
  "org_lock_policies", "recovery_contacts", "succession_tenants", "succession_custodians",
  // WP-MC6b (HF3 §7, migrasjon 181/182): AI-grensen følger med, ellers ville en restore stille åpne igjen det eieren har nektet (`org_model_policies`, append-only) og miste registerets godkjenninger og underdatabehandlerne (se `isSeededStartRow`).
  "org_model_policies", "model_provider_registry", "subprocessors"
];

/**
 * WP-MC6b: startradene (versjon 1, `changed_by` = `system:seed`) legges av migrasjon 183 også i en fersk database og kan ikke slettes (append-only): restoren hopper over akkurat dem når de alt finnes. Alt annet som
 * kolliderer (en nyere versjon, en rad eieren selv har lagt) stopper restoren høyt, ellers kunne en tilbakekalling forsvinne stille. En senere migrasjon som legger versjon 2 eller høyere må oppdatere regelen.
 */
const SEEDED_VERSION_COLUMNS: ReadonlyMap<string, string> = new Map([["model_provider_registry", "registry_version"], ["subprocessors", "version"]]);

function isSeededStartRow(table: string, row: Record<string, unknown>): boolean {
  const column = SEEDED_VERSION_COLUMNS.get(table);
  return column !== undefined && row[column] === 1 && row["changed_by"] === "system:seed";
}

/** Navn fra katalogen/den faste tabelllisten: kun enkle identifikatorer interpoleres i SQL (aldri data fra backupfilene). */
const SIMPLE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/**
 * WP-MC6a fiksrunde 1 (A-M1, restore -> `revoke`): node-pg gjør `timestamptz`/`timestamp` om til `Date` (millisekunder), så en backup via `Date` mistet mikrosekundene. Rader skrevet i SAMME transaksjon (hendelser med `clock_timestamp()` mikrosekunder fra hverandre,
 * f.eks. `verification_failed` + `degraded`) fikk dermed LIK tid etter en restore, og databasevaktene velger «siste hendelse» med `ORDER BY occurred_at DESC, event_id DESC` der `event_id` er tilfeldig: en `revoke` kunne etter en restore nektes tilfeldig
 * (`service_connection_event_chain_broken`). Backupen leser derfor tidsstempler som RÅ tekst (full presisjon, også `infinity`), og restore skriver teksten tilbake uendret (Postgres tolker den mot kolonnetypen). Alle andre typer er uendret (node-pgs standardparsere).
 */
const TIMESTAMP_TYPE_OIDS: ReadonlySet<number> = new Set([1114, 1184]);
const EXACT_TIMESTAMP_TYPES = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    TIMESTAMP_TYPE_OIDS.has(oid) && format !== "binary" ? (value: string): string => value : pgRuntime.types.getTypeParser(oid, format as "text")) as typeof pgRuntime.types.getTypeParser
};

const EXACT_POOLS = new WeakSet<object>();
/**
 * Samme pool, men en ren tekst-spørring (uten verdier) leses med `EXACT_TIMESTAMP_TYPES`; alt annet går uendret til den underliggende poolen. Brukes av `backup` som delegerer til en tjeneste på denne poolen: differensialvakten mot main (`wpmc6a-main-diff`)
 * tillater kun tilføyde linjer i eksisterende kildefiler, så løkken under er uendret og får eksakte tidsstempler ved at poolen den leser fra er byttet, ikke ved at spørringslinjen er endret.
 */
function withExactTimestamps(pool: pg.Pool): pg.Pool {
  const wrapped = new Proxy(pool, {
    get(target, prop) {
      if (prop === "query") {
        return (...args: unknown[]): unknown =>
          typeof args[0] === "string" && args.length === 1 ? target.query({ text: args[0], types: EXACT_TIMESTAMP_TYPES }) : (target as unknown as { query: (...a: unknown[]) => unknown }).query(...args);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
  EXACT_POOLS.add(wrapped);
  return wrapped;
}

/**
 * WP-MC6a fiksrunde 1 (A-M1): `INSERT ... OVERRIDING SYSTEM VALUE` skriver de gjenopprettede identitetsverdiene (f.eks. `audit_events.audit_id`) uten å røre sekvensen, så sekvensen står på 1 etter en restore og den NESTE vanlige INSERT-en (revisjonsraden til en
 * `revoke`) kolliderer med en gjenopprettet rad (`audit_events_pkey`). Etter lasting settes derfor hver sekvens som hører til en gjenopprettet identitets-/serial-kolonne til den STØRSTE verdien i kolonnen (en tom tabell: neste verdi er 1).
 * Kjøres i samme transaksjon, KUN for tabeller som faktisk ble gjenopprettet, og etter at alle rader er lastet (en feil før dette rører ingen sekvens: `setval` rulles ikke tilbake). Kolonnenavnene kommer fra katalogen, aldri fra dataene.
 */
export async function resetRestoredSequences(client: pg.PoolClient, restoredTables: readonly string[]): Promise<void> {
  if (restoredTables.length === 0) return;
  const owned = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[]) AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')
      ORDER BY table_name, column_name`,
    [restoredTables]
  );
  for (const { table_name: table, column_name: column } of owned.rows as Array<{ table_name: string; column_name: string }>) {
    if (!SIMPLE_IDENTIFIER.test(table) || !SIMPLE_IDENTIFIER.test(column)) throw new Error("backup_restore_identifier_invalid");
    await client.query(
      `SELECT setval(pg_get_serial_sequence($1, $2), GREATEST(COALESCE(m.v, 1), 1), m.v IS NOT NULL) FROM (SELECT max(${column}) AS v FROM ${table}) m`,
      [`public.${table}`, column]
    );
  }
}

export class BackupService {
  constructor(private readonly adminPool: pg.Pool) {}

  /**
   * WP-MC13b: revisjonsradene og kjeden leses i ÉTT øyeblikksbilde (en skriving midt i backupen skal ikke gi falske brudd etter restore), og `payload` leses som tekst: hashene dekker `payload::text`, og en
   * rundtur via JS-verdier mister f.eks. presisjonen i store tall (samme verdi gir samme tekst etter restore).
   */
  private async readAuditTables(): Promise<Array<{ table: string; rows: Record<string, unknown>[] }>> {
    const client = await this.adminPool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const read = async (table: string, text: string): Promise<{ table: string; rows: Record<string, unknown>[] }> =>
        ({ table, rows: (await client.query({ text, types: EXACT_TIMESTAMP_TYPES })).rows as Record<string, unknown>[] });
      const tables = [
        await read("audit_events", "SELECT *, payload::text AS payload FROM audit_events"),
        await read("audit_chain_genesis", "SELECT * FROM audit_chain_genesis"),
        await read("audit_event_chain", "SELECT * FROM audit_event_chain"),
        await read("audit_checkpoints", "SELECT * FROM audit_checkpoints")
      ];
      await client.query("COMMIT");
      return tables;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async backup(targetDir: string): Promise<{ tables: number; rows: number; duration_ms: number }> {
    // A-M1: les tidsstempler med full presisjon (se `EXACT_TIMESTAMP_TYPES`): samme løkke, men på en pool som gir rå tekst for `timestamp`/`timestamptz`.
    if (!EXACT_POOLS.has(this.adminPool)) return new BackupService(withExactTimestamps(this.adminPool)).backup(targetDir);
    const started = performance.now();
    await mkdir(targetDir, { recursive: true });
    let rows = 0;
    const audit = await this.readAuditTables();
    for (const table of TIER1_TABLES) {
      const result = audit.find((entry) => entry.table === table) ?? (await this.adminPool.query(`SELECT * FROM ${table}`));
      rows += result.rows.length;
      await writeFile(join(targetDir, `${table}.ndjson`),
        result.rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");
    }
    return { tables: TIER1_TABLES.length, rows, duration_ms: performance.now() - started };
  }

  /** Restore inn i en FERSK database (migrasjoner kjørt). Returnerer målt tid. */
  async restore(sourceDir: string, targetPool: pg.Pool): Promise<{ rows: number; duration_ms: number }> {
    const started = performance.now();
    let rows = 0;
    const files = await readdir(sourceDir);
    // WP-MC13b: kjedefilene hører sammen (backupen skriver alle tre). Mangler noen av dem, er backupen ufullstendig: ingenting gjenopprettes.
    const chainFiles = ["audit_chain_genesis", "audit_event_chain", "audit_checkpoints"].filter((table) => files.includes(`${table}.ndjson`)).length;
    if (chainFiles !== 0 && chainFiles !== 3) throw new Error("restore_audit_chain_files_incomplete");
    const client = await targetPool.connect();
    try {
      await client.query("BEGIN");
      // FK/trigger-trygg restore som superuser. WP-MC2: `SET LOCAL` (kun denne transaksjonen) - et vanlig `SET` lekket «replica» til den delte pool-forbindelsen etter restoren, så ALLE senere spørringer på den (også vaktene som
      // `person_tenants`-epoken og append-only-historikken) kjørte uten triggere.
      await client.query("SET LOCAL session_replication_role = replica");
      for (const table of TIER1_TABLES) {
        if (!files.includes(`${table}.ndjson`)) continue;
        const content = await readFile(join(sourceDir, `${table}.ndjson`), "utf8");
        // WP-MC2: kolonner av array-type (f.eks. `person_tenants.org_roles text[]`) må sendes som JS-arrayer (node-pg lager en Postgres-array-literal); JSON-tekst («[]») gir «malformed array literal» og stopper hele restoren.
        // jsonb-kolonner (objekter OG arrayer) trenger fortsatt JSON-tekst.
        const arrayColumns = new Set(
          ((await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND data_type = 'ARRAY'", [table])).rows as Array<{ column_name: string }>)
            .map((r) => r.column_name)
        );
        for (const line of content.split("\n").filter(Boolean)) {
          const row = JSON.parse(line) as Record<string, unknown>;
          const cols = Object.keys(row);
          await client.query(
            `INSERT INTO ${table} (${cols.join(",")}) OVERRIDING SYSTEM VALUE
             VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})${isSeededStartRow(table, row) ? " ON CONFLICT DO NOTHING" : ""}`,
            cols.map((c) => {
              const v = row[c];
              if (Array.isArray(v) && arrayColumns.has(c)) return v;
              return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
            })
          );
          rows += 1;
        }
      }
      await resetRestoredSequences(client, TIER1_TABLES.filter((table) => files.includes(`${table}.ndjson`)));
      // WP-MC13b: en backup uten kjedefiler (fra før kjeden) har revisjonsrader uten kjede: de merkes som eldre enn kjeden (genesis), ellers ville verifiseringen melde dem som brudd. Det skal etterlate et SPOR i loggen:
      // en restore der kjedefilene mangler (også fordi noen har fjernet dem) skal aldri se ut som en urørt historikk.
      if (files.includes("audit_events.ndjson") && chainFiles === 0) await recordRebaseline(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return { rows, duration_ms: performance.now() - started };
  }
}

/** Setter genesis for gjenopprettede rader uten kjede og skriver en kjedet sikkerhetsrevisjonsrad pr. tenant (triggerne slås på igjen for den raden). */
async function recordRebaseline(client: pg.PoolClient): Promise<void> {
  await client.query("SELECT jarvis_audit_chain_rebaseline()");
  await client.query("SET LOCAL session_replication_role = origin");
  const rebased = await client.query<{ tenant_id: string; legacy_count: string }>("SELECT tenant_id, legacy_count::text AS legacy_count FROM audit_chain_genesis WHERE source = 'restore' ORDER BY tenant_id");
  for (const row of rebased.rows) {
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [row.tenant_id]);
    await writeAudit(client, { tenant_id: row.tenant_id, person_id: "system-restore" }, {
      type: "security.audit_chain_rebaselined",
      reason: "restore_without_chain_files",
      payload: { legacy_rows: Number(row.legacy_count) }
    });
  }
}

/**
 * Q-20 restore-erasure-kontrakt (docs/DATA_ERASURE.md §8): en backup tatt FØR
 * en purge inneholder fortsatt det opprinnelig slettede innholdet - ren
 * restore ville gjenopplivet det. Kjøres FØR systemet regnes som klart til
 * bruk etter en restore: leser HELE `erasure_fingerprints`-ledgeren (som
 * ALDRI inneholder selve innholdet, kun fingerprints - se
 * `computeErasureFingerprint`), regner ut samme fingerprint for hvert
 * RESTORERTE knowledge-dokument, og fjerner treff på nytt. Idempotent -
 * ingen feil om raden allerede mangler. Kjøres mot admin-pool (kryssgår
 * flere tenants med vilje - dette er en administrativ vedlikeholdsoperasjon,
 * ikke en normal app-runtime-sti).
 */
export async function reapplyErasuresAfterRestore(adminPool: pg.Pool): Promise<{ removed: number }> {
  const { rows: fingerprints } = await adminPool.query<{ tenant_id: string; fingerprint: string }>(
    "SELECT tenant_id, fingerprint FROM erasure_fingerprints"
  );
  if (fingerprints.length === 0) {
    return { removed: 0 };
  }
  const erased = new Set(fingerprints.map((f) => `${f.tenant_id}:${f.fingerprint}`));

  const { rows: docs } = await adminPool.query<{
    knowledge_document_id: string;
    tenant_id: string;
    source_type: string;
    source_instance_id: string;
    external_id: string;
  }>("SELECT knowledge_document_id, tenant_id, source_type, source_instance_id, external_id FROM knowledge_documents");

  let removed = 0;
  for (const doc of docs) {
    const fingerprint = computeErasureFingerprint(doc.tenant_id, doc.source_type, doc.source_instance_id, doc.external_id);
    if (!erased.has(`${doc.tenant_id}:${fingerprint}`)) continue;
    await adminPool.query("DELETE FROM knowledge_embeddings WHERE knowledge_document_id = $1", [doc.knowledge_document_id]);
    await adminPool.query("DELETE FROM knowledge_documents WHERE knowledge_document_id = $1", [doc.knowledge_document_id]);
    removed += 1;
  }
  return { removed };
}

/** Kostnadsrapport (akseptanse: synlig per modell/agent/tenant/oppgave). */
export async function costReport(pool: pg.Pool): Promise<{
  by_kind: Array<{ kind: string; ore: number }>;
  by_tenant: Array<{ tenant_id: string; ore: number }>;
  by_task: Array<{ task_id: string | null; ore: number }>;
}> {
  const [kind, tenant, task] = await Promise.all([
    pool.query(`SELECT kind, sum(amount_ore)::int AS ore FROM cost_events GROUP BY kind ORDER BY ore DESC`),
    pool.query(`SELECT tenant_id, sum(amount_ore)::int AS ore FROM cost_events GROUP BY tenant_id ORDER BY ore DESC`),
    pool.query(`SELECT task_id, sum(amount_ore)::int AS ore FROM cost_events GROUP BY task_id ORDER BY ore DESC`)
  ]);
  return {
    by_kind: kind.rows as Array<{ kind: string; ore: number }>,
    by_tenant: tenant.rows as Array<{ tenant_id: string; ore: number }>,
    by_task: task.rows as Array<{ task_id: string | null; ore: number }>
  };
}
