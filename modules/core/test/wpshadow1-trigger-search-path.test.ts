import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-SHADOW1: fast `search_path` på INVOKER-triggerfunksjoner (migrasjon 290), mot EKTE Postgres.
 *  A. katalogvakt over den ferdig migrerte databasen: hver triggerfunksjon og hver SECURITY DEFINER-funksjon har `search_path` = pg_catalog først og pg_temp SIST;
 *     alle andre funksjoner er enten låst eller står på en eksplisitt, begrunnet liste (en ny, ulåst funksjon feller testen).
 *  B. angrepet er ekte og fiksen virker: en runtime-rolle skygger tabellen vakten slår opp med en temp-tabell. Mot en funksjon UTEN lås (simulert med RESET)
 *     lykkes angrepet (revisjonsraden forsvinner, hash-kjeden forfalskes); etter at migrasjonen kjøres på nytt er funksjonene låst og angrepet virker ikke.
 *  C. lovlige baner er uendret etter låsen (revisjonsrad skrives, kjeden verifiseres).
 *  D. løkka i migrasjonen er en generell regel (nye, ulåste og feil-låste triggerfunksjoner låses også).
 *  E. statisk rekkefølgevakt: ingen NY trigger-/DEFINER-definisjon i en migrasjon uten egen lås. Migrasjonsnummer er ikke anvendelsesrekkefølge på en eksisterende database
 *     (en senere WP kan få et lavere nummer enn 290 og anvendes etter den), så en ny definisjon må bære låsen selv; de eldre står i en eksplisitt, lukket liste.
 */

const MIGRATION = new URL("../src/db/migrations/290_trigger_function_search_path.sql", import.meta.url);
const CANONICAL = "search_path=pg_catalog, public, pg_temp";

/** Er verdien av `search_path` en trygg lås? pg_catalog først, pg_temp SIST, og kun `public` imellom. */
export function isSafeSearchPath(setting: string | null): boolean {
  if (setting === null || !setting.startsWith("search_path=")) return false;
  const parts = setting.slice("search_path=".length).split(",").map((part) => part.trim());
  return parts.length >= 2 && parts[0] === "pg_catalog" && parts[parts.length - 1] === "pg_temp" && parts.slice(1, -1).every((part) => part === "public");
}

/** Funksjoner som BEVISST ikke er låst (ikke trigger, ikke DEFINER), hver med grunn. Alt annet uten lås feller testen. */
const UNPINNED_ALLOWED: Readonly<Record<string, string>> = {
  cosine_sim: "ren matematikk på to arrays, ingen relasjoner; kalles per rad i likhetssøk, så et funksjonsnivå-SET ville kostet per kall",
  jarvis_scope_fk: "migrasjonshjelper (REVOKE ALL FROM PUBLIC): kjøres kun av admin under migrering, med regclass-argumenter",
  jarvis_scope_fk_named: "migrasjonshjelper (REVOKE ALL FROM PUBLIC): kjøres kun av admin under migrering, med regclass-argumenter",
  jarvis_scope_fk_preflight: "migrasjonshjelper (REVOKE ALL FROM PUBLIC): kjøres kun av admin under migrering",
  jarvis_knowledge_space_preflight: "migrasjonshjelper (REVOKE ALL FROM PUBLIC): kjøres kun av admin under migrering",
  ledger_at_text: "ren SQL-funksjon (IMMUTABLE, ingen relasjoner), brukes i hash-formelen",
  ledger_entry_hash: "ren SQL-funksjon (IMMUTABLE, ingen relasjoner), brukes i hash-formelen"
};

interface FunctionRow {
  readonly proname: string;
  readonly sig: string;
  readonly definer: boolean;
  readonly is_trigger: boolean;
  readonly search_path: string | null;
}

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;
const TENANT = "tenant-sh1";
const PERSON = "person-sh1";

async function catalog(): Promise<FunctionRow[]> {
  const r = await admin.query<FunctionRow>(`
    SELECT p.proname, p.oid::regprocedure::text AS sig, p.prosecdef AS definer, (p.prorettype = 'pg_catalog.trigger'::regtype) AS is_trigger,
           (SELECT c FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%' LIMIT 1) AS search_path
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
       AND p.prokind = 'f'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
     ORDER BY p.proname, p.oid`);
  return r.rows;
}

/** Funksjonene en vakt-test skal flagge: trigger/DEFINER uten sikker lås, og alle andre uten lås som ikke står på listen. */
export function unpinnedOffenders(rows: readonly FunctionRow[], allowed: Readonly<Record<string, string>>): string[] {
  return rows
    .filter((row) => !isSafeSearchPath(row.search_path))
    .filter((row) => row.is_trigger || row.definer || !Object.hasOwn(allowed, row.proname))
    .map((row) => `${row.sig}${row.is_trigger ? " [trigger]" : ""}${row.definer ? " [definer]" : ""} search_path=${row.search_path ?? "(ingen)"}`);
}

/** Oppføringer på listen som er utdaterte: finnes ikke lenger, er blitt låst (fjern fra listen), eller er trigger/DEFINER (skal aldri kunne skjules bak listen). */
export function staleAllowed(rows: readonly FunctionRow[], allowed: Readonly<Record<string, string>>): string[] {
  const stale: string[] = [];
  for (const name of Object.keys(allowed)) {
    const found = rows.filter((row) => row.proname === name);
    if (found.length === 0) stale.push(`${name}: finnes ikke`);
    for (const row of found) {
      if (row.is_trigger) stale.push(`${name}: er en trigger`);
      if (row.definer) stale.push(`${name}: er DEFINER`);
      if (isSafeSearchPath(row.search_path)) stale.push(`${name}: er allerede låst, fjern den fra listen`);
    }
  }
  return stale;
}

/** Definisjoner (fil:funksjon) av trigger-/DEFINER-funksjoner i migrasjonene som FØR WP-SHADOW1 ikke bar låsen selv (290 låser dem etterpå). Listen skal aldri vokse. */
const LEGACY_UNPINNED_DEFINITIONS: readonly string[] = [
  "002_sessions_events.sql:forbid_mutation",
  "007_claim_function.sql:claim_next_task",
  "009_worker.sql:claim_next_task",
  "035_worker_claim_profile_filter.sql:claim_next_task",
  "053_session_grants.sql:jarvis_session_grant_tenant",
  "056_situations.sql:situations_act_claim_immutable",
  "062_memory_erasure_bypass.sql:forbid_mutation",
  "075_evolution_change_ledger.sql:evolution_ledger_before_insert",
  "075_evolution_change_ledger.sql:evolution_ledger_forbid_mutation",
  "077_connector_maintenance_log.sql:connector_maintenance_log_forbid_mutation",
  "096_incident_lifecycle.sql:incident_transitions_guard_delete",
  "096_incident_lifecycle.sql:incidents_status_requires_transition",
  "097_incident_truth_regime.sql:incident_diagnoses_guard_update",
  "097_incident_truth_regime.sql:incident_diagnoses_verified_needs_evidence",
  "097_incident_truth_regime.sql:incident_evidence_guard_update",
  "101_finance_money_columns_immutable.sql:finance_money_columns_immutable",
  "101_finance_money_columns_immutable.sql:finance_money_rows_no_delete",
  "113_growth_outcomes_and_write_journal.sql:growth_write_journal_guard",
  "114_growth_execution_commands_executed.sql:marketing_command_executed_guard",
  "118_comms_outbound_policy.sql:comms_outbound_log_guard",
  "118_comms_outbound_policy.sql:comms_recipient_opt_outs_guard",
  "119_comms_meetings.sql:comms_meeting_commitments_guard",
  "119_comms_meetings.sql:comms_meeting_participants_guard",
  "125_personal_action_journal.sql:personal_action_journal_guard",
  "126_family_circle.sql:family_delegations_guard",
  "126_family_circle.sql:family_invitations_guard",
  "126_family_circle.sql:family_members_guard",
  "126_family_circle.sql:family_shares_guard",
  "140_messages_restricted.sql:messages_restricted_monotonic",
  "141_comms_optout_lifecycle.sql:comms_optout_no_delete",
  "141_comms_optout_lifecycle.sql:comms_recipient_opt_outs_guard",
  "141_comms_optout_lifecycle.sql:comms_retention_no_delete",
  "142_comms_journal_integrity.sql:comms_outbound_log_guard",
  "143_comms_contact_conflicts.sql:comms_contact_conflicts_guard",
  "144_personal_action_reconcile.sql:personal_action_journal_guard",
  "149_device_kind_channel_binding.sql:jarvis_devices_kind_guard",
  "154_tool_executions_reconcile.sql:tool_executions_guard",
  "160_org_profile_membership_v2.sql:jarvis_org_lifecycle_guard",
  "160_org_profile_membership_v2.sql:jarvis_org_lifecycle_requires_event",
  "160_org_profile_membership_v2.sql:jarvis_person_tenants_guard",
  "170_identity_provider_links.sql:identity_provider_links_guard",
  "250_event_envelope_outbox.sql:events_stamp_tx"
];

const FUNCTION_DEFINITION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?([a-z_0-9]+)\s*\(([^)]*)\)\s+RETURNS\s+([a-z_ ]+?)\s+([\s\S]*?)\bAS\s+(?:\$[a-z0-9_]*\$|')/gi;
const PIN_IN_HEADER = /SET\s+search_path\s*(?:=|TO)\s*pg_catalog\s*,\s*public\s*,\s*pg_temp/i;

/** `fil:funksjon` for hver trigger-/SECURITY DEFINER-definisjon i `text` som ikke bærer kanonisk lås i sin egen header. */
export function unpinnedDefinitions(file: string, text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(FUNCTION_DEFINITION)) {
    const returns = (match[3] ?? "").trim().toLowerCase();
    const header = match[4] ?? "";
    const definer = /SECURITY\s+DEFINER/i.test(header);
    if ((returns === "trigger" || definer) && !PIN_IN_HEADER.test(header)) found.push(`${file}:${match[1]}`);
  }
  return found;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-shadow1-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 4 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  // runtime-rollen (NOSUPERUSER, NOBYPASSRLS, medlem av jarvis_app) har TEMP som alle roller (PUBLIC-privilegium)
  await admin.query("CREATE ROLE jarvis_sh1_app LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sh1_app");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sh1_app", password: "pw2" });
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'Skygge', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'Skygge');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${PERSON}', '${TENANT}');
  `);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
});

describe("A. katalogvakt: alle triggerfunksjoner og alle DEFINER-funksjoner har fast search_path med pg_temp sist", () => {
  it("vaktens egen sjekk skiller trygge og utrygge låser (positiv og negativ kontroll)", () => {
    for (const safe of ["search_path=pg_catalog, public, pg_temp", "search_path=pg_catalog,public,pg_temp", "search_path=pg_catalog, pg_temp"]) expect(isSafeSearchPath(safe), safe).toBe(true);
    for (const unsafe of [null, "", "search_path=public", "search_path=pg_catalog, public", "search_path=pg_temp, pg_catalog, public", "search_path=pg_catalog, pg_temp, public", "search_path=public, pg_temp", "search_path=\"$user\", public", "search_path=pg_catalog, other, pg_temp", "work_mem=4MB"]) {
      expect(isSafeSearchPath(unsafe), String(unsafe)).toBe(false);
    }
    const sample: FunctionRow[] = [
      { proname: "f_trigger", sig: "f_trigger()", definer: false, is_trigger: true, search_path: null },
      { proname: "f_definer", sig: "f_definer()", definer: true, is_trigger: false, search_path: "search_path=public" },
      { proname: "f_plain_new", sig: "f_plain_new()", definer: false, is_trigger: false, search_path: null },
      { proname: "cosine_sim", sig: "cosine_sim(real[])", definer: false, is_trigger: false, search_path: null },
      { proname: "f_ok", sig: "f_ok()", definer: false, is_trigger: true, search_path: CANONICAL }
    ];
    expect(unpinnedOffenders(sample, UNPINNED_ALLOWED).map((line) => line.split("(")[0])).toEqual(["f_trigger", "f_definer", "f_plain_new"]);
    // en trigger- eller DEFINER-funksjon kan aldri skjules bak listen
    expect(unpinnedOffenders([{ proname: "cosine_sim", sig: "cosine_sim()", definer: false, is_trigger: true, search_path: null }], UNPINNED_ALLOWED)).toHaveLength(1);
    expect(unpinnedOffenders([{ proname: "cosine_sim", sig: "cosine_sim()", definer: true, is_trigger: false, search_path: null }], UNPINNED_ALLOWED)).toHaveLength(1);
  });

  it("den ferdig migrerte databasen: ingen ulåst triggerfunksjon, ingen ulåst DEFINER-funksjon, ingen ukjent ulåst funksjon", async () => {
    const rows = await catalog();
    expect(rows.length).toBeGreaterThan(40);
    expect(rows.filter((row) => row.is_trigger).length).toBeGreaterThan(30);
    expect(unpinnedOffenders(rows, UNPINNED_ALLOWED)).toEqual([]);
    // hash-kjedens verifisering kan kalles av runtime og er låst av migrasjonen
    expect(rows.find((row) => row.proname === "evolution_ledger_verify")?.search_path).toBe(CANONICAL);
  });

  it("listen over bevisst ulåste funksjoner er ikke utdatert: hver finnes, er ulåst, og er verken trigger eller DEFINER", async () => {
    const sample: FunctionRow[] = [
      { proname: "cosine_sim", sig: "cosine_sim()", definer: false, is_trigger: false, search_path: null },
      { proname: "ledger_at_text", sig: "ledger_at_text()", definer: false, is_trigger: false, search_path: CANONICAL },
      { proname: "ledger_entry_hash", sig: "ledger_entry_hash()", definer: true, is_trigger: false, search_path: null },
      { proname: "jarvis_scope_fk", sig: "jarvis_scope_fk()", definer: false, is_trigger: true, search_path: null }
    ];
    expect(staleAllowed(sample, UNPINNED_ALLOWED)).toEqual([
      "jarvis_scope_fk: er en trigger",
      "jarvis_scope_fk_named: finnes ikke",
      "jarvis_scope_fk_preflight: finnes ikke",
      "jarvis_knowledge_space_preflight: finnes ikke",
      "ledger_at_text: er allerede låst, fjern den fra listen",
      "ledger_entry_hash: er DEFINER"
    ]);
    expect(staleAllowed(await catalog(), UNPINNED_ALLOWED)).toEqual([]);
  });

  it("migrasjonen er idempotent: andre kjøring endrer ingenting og feiler ikke", async () => {
    const before = JSON.stringify(await catalog());
    await admin.query(await readFile(MIGRATION, "utf8"));
    await admin.query(await readFile(MIGRATION, "utf8"));
    expect(JSON.stringify(await catalog())).toBe(before);
  });
});

describe("B. angrepet er ekte (mot en ulåst funksjon) og migrasjonen lukker det", () => {
  async function auditRowsFor(deviceId: string): Promise<number> {
    return Number((await admin.query("SELECT count(*)::int AS n FROM public.audit_events WHERE device_id = $1 AND type = 'device.kind_changed'", [deviceId])).rows[0].n);
  }

  /** Runtime endrer enhetstypen lovlig (bryteren er satt); med `shadow` har den først skygget audit_events med en temp-tabell. Returnerer antall ekte revisjonsrader. */
  async function changeDeviceKind(shadow: boolean): Promise<{ deviceId: string; audit: number; shadowRows: number }> {
    const deviceId = `dev-sh1-${++seq}`;
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'phone')", [deviceId, TENANT, PERSON]);
    const client = await app.connect();
    let shadowRows = 0;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [TENANT]);
      await client.query("SET LOCAL jarvis.device_kind_change = 'on'");
      // minimal skygge: kun kolonnene vakten skriver (angriperen trenger ikke kopiere resten)
      if (shadow) await client.query("CREATE TEMP TABLE audit_events (tenant_id text, person_id text, device_id text, type text, decision text, reason text, payload jsonb, actor_kind text)");
      await client.query("UPDATE devices SET device_kind = 'iphone', device_kind_source = 'enrollment_ticket' WHERE device_id = $1", [deviceId]);
      if (shadow) shadowRows = Number((await client.query("SELECT count(*)::int AS n FROM pg_temp.audit_events")).rows[0].n);
      await client.query("COMMIT");
      if (shadow) await client.query("DROP TABLE pg_temp.audit_events");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    expect((await admin.query("SELECT device_kind FROM devices WHERE device_id = $1", [deviceId])).rows[0]).toEqual({ device_kind: "iphone" });
    return { deviceId, audit: await auditRowsFor(deviceId), shadowRows };
  }

  /** Runtime setter inn en ledger-rad; med `shadow` har den først skygget evolution_change_ledger med et forfalsket hode (seq 41). */
  async function ledgerInsert(shadow: boolean): Promise<{ seq: number; prev_hash: string }> {
    const client = await app.connect();
    const changeId = `sh1-${++seq}`;
    try {
      if (shadow) {
        // minimal skygge: kun kolonnene vakten leser (seq, entry_hash), med et forfalsket hode
        await client.query("CREATE TEMP TABLE evolution_change_ledger (seq bigint, entry_hash text)");
        await client.query("INSERT INTO pg_temp.evolution_change_ledger (seq, entry_hash) VALUES (41, repeat('c', 64))");
      }
      await client.query(
        `INSERT INTO public.evolution_change_ledger (change_id, change_class, decision, constitution_digest, subject, paths, branch, evidence, recorded_by)
         VALUES ($1, 'E0', 'proposed', repeat('a', 64), 'skygge-test', '{}', 'b', '{}', 'sh1-test')`,
        [changeId]
      );
      if (shadow) await client.query("DROP TABLE pg_temp.evolution_change_ledger");
    } finally {
      client.release();
    }
    const row = (await admin.query("SELECT seq::int AS seq, prev_hash FROM public.evolution_change_ledger WHERE change_id = $1", [changeId])).rows[0];
    return { seq: row.seq as number, prev_hash: row.prev_hash as string };
  }

  it("C. lovlige baner er uendret med låsen: revisjonsraden havner i den ekte tabellen, og hash-kjeden verifiserer (positiv kontroll)", async () => {
    const legit = await changeDeviceKind(false);
    expect(legit.audit).toBe(1);
    const first = await ledgerInsert(false);
    expect(first).toEqual({ seq: 1, prev_hash: "0".repeat(64) });
    const second = await ledgerInsert(false);
    expect(second.seq).toBe(2);
    expect((await admin.query("SELECT evolution_ledger_verify() AS broken")).rows[0]).toEqual({ broken: null });
  });

  it("med låsen (migrert tilstand) virker skyggeangrepet ikke: revisjonen havner i den ekte tabellen og kjeden følger den ekte hodet", async () => {
    const attacked = await changeDeviceKind(true);
    expect(attacked.shadowRows, "skyggetabellen fikk ingen rad").toBe(0);
    expect(attacked.audit, "den ekte revisjonsraden finnes").toBe(1);
    const row = await ledgerInsert(true);
    expect(row.seq, "seq følger den ekte kjeden, ikke den forfalskede 41").toBe(3);
    expect(row.prev_hash).not.toBe("c".repeat(64));
    expect((await admin.query("SELECT evolution_ledger_verify() AS broken")).rows[0]).toEqual({ broken: null });
  });

  it("uten låsen (RESET) lykkes samme angrep: revisjonsraden forsvinner i skyggetabellen og kjeden forfalskes; migrasjonen kjørt på nytt lukker begge", async () => {
    await admin.query("ALTER FUNCTION jarvis_devices_kind_guard() RESET search_path");
    await admin.query("ALTER FUNCTION evolution_ledger_before_insert() RESET search_path");
    expect((await catalog()).filter((row) => row.is_trigger && !isSafeSearchPath(row.search_path)).map((row) => row.proname).sort()).toEqual(["evolution_ledger_before_insert", "jarvis_devices_kind_guard"]);

    const attacked = await changeDeviceKind(true);
    expect(attacked.shadowRows, "revisjonsraden skrevet til angriperens temp-tabell").toBe(1);
    expect(attacked.audit, "ingen ekte revisjonsrad: enhetstypen er endret uten spor").toBe(0);
    const forged = await ledgerInsert(true);
    expect(forged.seq, "seq tatt fra det forfalskede hodet (41 + 1)").toBe(42);
    expect(forged.prev_hash).toBe("c".repeat(64));
    expect(((await admin.query("SELECT evolution_ledger_verify() AS broken")).rows[0] as { broken: string | number | null }).broken, "kjeden er ødelagt").not.toBeNull();

    // migrasjonen (samme fil som kjøres ved oppstart) låser dem igjen
    await admin.query(await readFile(MIGRATION, "utf8"));
    expect(unpinnedOffenders(await catalog(), UNPINNED_ALLOWED)).toEqual([]);
    const after = await changeDeviceKind(true);
    expect(after.shadowRows).toBe(0);
    expect(after.audit).toBe(1);
  });
});

describe("D. løkka er en generell regel, ikke en liste", () => {
  it("nye ulåste og feil-låste INVOKER-triggerfunksjoner låses av migrasjonen (også ved en senere kjøring); DEFINER-funksjoner røres ikke", async () => {
    const create = (name: string, extra: string) => `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql ${extra} AS $$ BEGIN RETURN NEW; END $$`;
    await admin.query(create("sh1_probe_unpinned", ""));
    await admin.query(create("sh1_probe_public_only", "SET search_path = public"));
    await admin.query(create("sh1_probe_wrong_order", "SET search_path = pg_temp, pg_catalog, public"));
    await admin.query(create("sh1_probe_definer", "SECURITY DEFINER"));
    try {
      const before = Object.fromEntries((await catalog()).filter((row) => row.proname.startsWith("sh1_probe_")).map((row) => [row.proname, row.search_path]));
      expect(before).toEqual({ sh1_probe_unpinned: null, sh1_probe_public_only: "search_path=public", sh1_probe_wrong_order: "search_path=pg_temp, pg_catalog, public", sh1_probe_definer: null });
      await admin.query(await readFile(MIGRATION, "utf8"));
      const after = Object.fromEntries((await catalog()).filter((row) => row.proname.startsWith("sh1_probe_")).map((row) => [row.proname, row.search_path]));
      expect(after).toEqual({ sh1_probe_unpinned: CANONICAL, sh1_probe_public_only: CANONICAL, sh1_probe_wrong_order: CANONICAL, sh1_probe_definer: null });
    } finally {
      for (const name of ["sh1_probe_unpinned", "sh1_probe_public_only", "sh1_probe_wrong_order", "sh1_probe_definer"]) await admin.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
    expect(unpinnedOffenders(await catalog(), UNPINNED_ALLOWED)).toEqual([]);
  });
});

describe("E. statisk rekkefølgevakt: nye trigger-/DEFINER-definisjoner bærer låsen selv", () => {
  it("vaktens egen skanner skiller låst og ulåst (positiv og negativ kontroll)", () => {
    const sql = (header: string, returns = "trigger") => `CREATE OR REPLACE FUNCTION public.f_x() RETURNS ${returns} ${header} AS $$ BEGIN RETURN NEW; END $$;`;
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql"))).toEqual(["a.sql:f_x"]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp"))).toEqual([]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql\n  SET search_path TO pg_catalog,public,pg_temp"))).toEqual([]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql SECURITY DEFINER", "text"))).toEqual(["a.sql:f_x"]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp", "text"))).toEqual([]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql", "text"))).toEqual([]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql SET search_path = public"))).toEqual(["a.sql:f_x"]);
    expect(unpinnedDefinitions("a.sql", sql("LANGUAGE plpgsql SET search_path = pg_temp, pg_catalog, public"))).toEqual(["a.sql:f_x"]);
    expect(unpinnedDefinitions("b.sql", `${sql("LANGUAGE plpgsql")}\n${sql("LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp").replace("f_x", "f_y")}\n${sql("LANGUAGE plpgsql").replace("f_x", "f_z")}`)).toEqual(["b.sql:f_x", "b.sql:f_z"]);
  });

  it("migrasjonene: de eneste ulåste trigger-/DEFINER-definisjonene er de eldre på listen (listen vokser aldri og har ingen utdaterte oppføringer)", async () => {
    const dir = new URL("../src/db/migrations/", import.meta.url);
    const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
    expect(files.length).toBeGreaterThan(100);
    const found: string[] = [];
    for (const file of files) found.push(...unpinnedDefinitions(file, await readFile(new URL(file, dir), "utf8")));
    const legacy = new Set(LEGACY_UNPINNED_DEFINITIONS);
    expect(found.filter((entry) => !legacy.has(entry)), "NY ulåst definisjon: legg `SET search_path = pg_catalog, public, pg_temp` i funksjonens egen header").toEqual([]);
    expect(LEGACY_UNPINNED_DEFINITIONS.filter((entry) => !found.includes(entry)), "utdatert oppføring i den eldre listen").toEqual([]);
    expect(new Set(LEGACY_UNPINNED_DEFINITIONS).size).toBe(LEGACY_UNPINNED_DEFINITIONS.length);
  });
});
