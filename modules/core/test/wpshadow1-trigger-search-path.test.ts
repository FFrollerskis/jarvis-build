import { mkdtemp, readFile } from "node:fs/promises";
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
 *  E. rekkefølgevakt (dynamisk): migrasjonsnummer er ikke anvendelsesrekkefølge på en eksisterende database (en senere WP kan få et lavere nummer enn 290 og anvendes etter den,
 *     og `CREATE OR REPLACE` uten `SET` mister låsen), så hver NY trigger-/DEFINER-funksjon må bære låsen selv ved opprettelsen. Alle migrasjonene spilles av med en event-trigger
 *     som logger `proconfig` ved hver CREATE FUNCTION (uavhengig av syntaks: sitert navn, `RETURNS pg_catalog.trigger`, `RETURNS TABLE`, klausuler etter kroppen, DO/EXECUTE);
 *     de eldre ulåste opprettelsene står i en lukket liste (`navn#nr`) som aldri skal vokse.
 */

const MIGRATION = new URL("../src/db/migrations/290_trigger_function_search_path.sql", import.meta.url);
const CANONICAL = "search_path=pg_catalog, public, pg_temp";

/** Er verdien av `search_path` en trygg lås? pg_catalog først, pg_temp SIST, og kun `public` imellom. */
export function isSafeSearchPath(setting: string | null): boolean {
  if (setting === null || !setting.startsWith("search_path=")) return false;
  const parts = setting.slice("search_path=".length).split(",").map((part) => part.trim());
  return parts.length >= 2 && parts[0] === "pg_catalog" && parts[parts.length - 1] === "pg_temp" && parts.slice(1, -1).every((part) => part === "public");
}

/** Funksjoner som BEVISST ikke er låst (ikke trigger, ikke DEFINER), nøklet på hele signaturen (`regprocedure`), hver med grunn. Alt annet uten lås feller testen. */
const ADMIN_ONLY_HELPERS = [
  "jarvis_scope_fk(regclass,name,regclass,name)",
  "jarvis_scope_fk_named(regclass,name)",
  "jarvis_scope_fk_preflight()",
  "jarvis_knowledge_space_preflight()"
] as const;
const UNPINNED_ALLOWED: Readonly<Record<string, string>> = {
  "cosine_sim(real[],real[])": "ren matematikk på to arrays, ingen relasjoner; kalles per rad i likhetssøk, så et funksjonsnivå-SET ville kostet per kall",
  [ADMIN_ONLY_HELPERS[0]]: "migrasjonshjelper (REVOKE ALL FROM PUBLIC, ikke kjørbar for runtime: assertert under): kjøres kun av admin under migrering, med regclass-argumenter",
  [ADMIN_ONLY_HELPERS[1]]: "migrasjonshjelper (REVOKE ALL FROM PUBLIC, ikke kjørbar for runtime: assertert under): kjøres kun av admin under migrering, med regclass-argumenter",
  [ADMIN_ONLY_HELPERS[2]]: "migrasjonshjelper (REVOKE ALL FROM PUBLIC, ikke kjørbar for runtime: assertert under): kjøres kun av admin under migrering",
  [ADMIN_ONLY_HELPERS[3]]: "migrasjonshjelper (REVOKE ALL FROM PUBLIC, ikke kjørbar for runtime: assertert under): kjøres kun av admin under migrering",
  "ledger_at_text(timestamp with time zone)": "ren SQL-funksjon (IMMUTABLE, ingen relasjoner), brukes i hash-formelen",
  "ledger_entry_hash(text,bigint,text,text,text,text,text,text[],text,text,text,text,text)": "ren SQL-funksjon (IMMUTABLE, ingen relasjoner), brukes i hash-formelen",
  "jarvis_audit_domain(text)": "ren SQL-funksjon (WP-MC13b, 180): skjemakvalifiserte navn og ingen relasjoner; uten SET kan den innlines, og den kalles for hver revisjonsrad",
  "jarvis_audit_chain_field(text)": "ren SQL-funksjon (WP-MC13b, 180): skjemakvalifiserte navn og ingen relasjoner; uten SET kan den innlines, og den kalles for hvert hashet felt",
  "jarvis_audit_at_text(timestamp with time zone)": "ren SQL-funksjon (WP-MC13b, 180): skjemakvalifiserte navn og ingen relasjoner; uten SET kan den innlines, og den kalles for hver revisjonsrad",
  "jarvis_audit_event_hash(text,bigint,text,audit_events)": "ren SQL-funksjon (WP-MC13b, 180): skjemakvalifiserte navn og kun rad-argumentet; uten SET kan den innlines, og den kalles for hver revisjonsrad"
};

interface FunctionRow {
  readonly proname: string;
  readonly sig: string;
  readonly definer: boolean;
  readonly is_trigger: boolean;
  readonly search_path: string | null;
  readonly app_exec: boolean;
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
           (SELECT c FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c WHERE c LIKE 'search_path=%' LIMIT 1) AS search_path,
           has_function_privilege('jarvis_app', p.oid, 'EXECUTE') AS app_exec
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
    .filter((row) => row.is_trigger || row.definer || !Object.hasOwn(allowed, row.sig))
    .map((row) => `${row.sig}${row.is_trigger ? " [trigger]" : ""}${row.definer ? " [definer]" : ""} search_path=${row.search_path ?? "(ingen)"}`);
}

/** Oppføringer på listen som er utdaterte: finnes ikke lenger, er blitt låst (fjern fra listen), eller er trigger/DEFINER (skal aldri kunne skjules bak listen). */
export function staleAllowed(rows: readonly FunctionRow[], allowed: Readonly<Record<string, string>>): string[] {
  const stale: string[] = [];
  for (const sig of Object.keys(allowed)) {
    const found = rows.filter((row) => row.sig === sig);
    if (found.length === 0) stale.push(`${sig}: finnes ikke`);
    for (const row of found) {
      if (row.is_trigger) stale.push(`${sig}: er en trigger`);
      if (row.definer) stale.push(`${sig}: er DEFINER`);
      if (isSafeSearchPath(row.search_path)) stale.push(`${sig}: er allerede låst, fjern den fra listen`);
    }
  }
  return stale;
}

/**
 * Trigger-/DEFINER-funksjoner som ble OPPRETTET uten lås i migrasjonene før WP-SHADOW1 (290 låser dem etterpå), som `navn#nr` (nr = hvilken opprettelse av navnet, i anvendelsesrekkefølge).
 * Listen skal aldri vokse: en ny funksjon, eller en ny `CREATE OR REPLACE` av en gammel, må bære `SET search_path = pg_catalog, public, pg_temp` i sin egen definisjon.
 */
const LEGACY_UNPINNED_AT_CREATION: readonly string[] = [
  "forbid_mutation#1",
  "claim_next_task#1",
  "claim_next_task#2",
  "jarvis_list_business_tenant_ids#1",
  "claim_next_task#3",
  "jarvis_list_all_tenant_ids#1",
  "jarvis_session_grant_tenant#1",
  "situations_act_claim_immutable#1",
  "forbid_mutation#2",
  "evolution_ledger_before_insert#1",
  "evolution_ledger_forbid_mutation#1",
  "connector_maintenance_log_forbid_mutation#1",
  "incidents_status_requires_transition#1",
  "incident_transitions_guard_delete#1",
  "incident_evidence_guard_update#1",
  "incident_diagnoses_guard_update#1",
  "incident_diagnoses_verified_needs_evidence#1",
  "finance_money_columns_immutable#1",
  "finance_money_rows_no_delete#1",
  "growth_write_journal_guard#1",
  "marketing_command_executed_guard#1",
  "comms_outbound_log_guard#1",
  "comms_recipient_opt_outs_guard#1",
  "comms_meeting_commitments_guard#1",
  "comms_meeting_participants_guard#1",
  "personal_action_journal_guard#1",
  "family_members_guard#1",
  "family_invitations_guard#1",
  "family_shares_guard#1",
  "family_delegations_guard#1",
  "messages_restricted_monotonic#1",
  "comms_recipient_opt_outs_guard#2",
  "comms_optout_no_delete#1",
  "comms_retention_no_delete#1",
  "comms_outbound_log_guard#2",
  "comms_contact_conflicts_guard#1",
  "personal_action_journal_guard#2",
  "jarvis_devices_kind_guard#1",
  "tool_executions_guard#1",
  "jarvis_org_lifecycle_guard#1",
  "jarvis_org_lifecycle_requires_event#1",
  "jarvis_person_tenants_guard#1",
  "identity_provider_links_guard#1",
  "events_stamp_tx#1"
];

interface CreationEvent {
  readonly proname: string;
  readonly ord: number;
  readonly is_trigger: boolean;
  readonly definer: boolean;
  readonly pinned: boolean;
}

/** Opprettelser (CREATE [OR REPLACE] FUNCTION) fra event-triggeren, med id i (afterId, uptoId]; `ord` teller alle opprettelser av samme navn. */
async function creationEvents(afterId: number, uptoId: number): Promise<CreationEvent[]> {
  const r = await admin.query<CreationEvent>(
    `SELECT proname::text AS proname, ord::int AS ord, is_trigger, definer, pinned FROM (
       SELECT id, proname, is_trigger, definer, pinned, row_number() OVER (PARTITION BY proname ORDER BY id) AS ord FROM shadow1_probe.fn_log
     ) t WHERE id > $1 AND id <= $2 ORDER BY id`,
    [afterId, uptoId]
  );
  return r.rows;
}

/** `navn#nr` for hver trigger-/DEFINER-opprettelse som ikke bar kanonisk lås ved opprettelsen. */
export function unpinnedCreations(events: readonly CreationEvent[]): string[] {
  return events.filter((event) => (event.is_trigger || event.definer) && !event.pinned).map((event) => `${event.proname}#${event.ord}`);
}

/** Forskjellen mot den lukkede eldre listen: `added` = ulåste opprettelser som ikke står på listen (NYE), `stale` = oppføringer på listen som ikke lenger er opprettet ulåst. */
export function legacyDiff(created: readonly string[], legacy: readonly string[]): { added: string[]; stale: string[] } {
  const known = new Set(legacy);
  const seen = new Set(created);
  return { added: created.filter((entry) => !known.has(entry)), stale: legacy.filter((entry) => !seen.has(entry)) };
}

/** Hele kjeden for et id-intervall: opprettelser -> ulåste trigger-/DEFINER -> forskjell mot den eldre listen. Brukes både på avspillingen og på probene i kontrollen. */
async function legacyViolations(afterId: number, uptoId: number): Promise<{ added: string[]; stale: string[] }> {
  return legacyDiff(unpinnedCreations(await creationEvents(afterId, uptoId)), LEGACY_UNPINNED_AT_CREATION);
}

let replayMaxId = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-shadow1-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 4 });
  admin.on("error", () => undefined);
  // opprettelseslogg FØR migrasjonene: en event-trigger registrerer `proconfig` ved hver CREATE FUNCTION (også inne i DO/EXECUTE), uavhengig av syntaks (vakt E)
  await admin.query(`
    CREATE SCHEMA shadow1_probe;
    CREATE TABLE shadow1_probe.fn_log (id bigserial PRIMARY KEY, proname name NOT NULL, is_trigger boolean NOT NULL, definer boolean NOT NULL, pinned boolean NOT NULL);
    CREATE FUNCTION shadow1_probe.log_fn() RETURNS event_trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $f$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT objid FROM pg_event_trigger_ddl_commands() WHERE command_tag = 'CREATE FUNCTION' LOOP
        INSERT INTO shadow1_probe.fn_log (proname, is_trigger, definer, pinned)
        SELECT p.proname, p.prorettype = 'pg_catalog.trigger'::regtype, p.prosecdef, coalesce(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, public, pg_temp']
          FROM pg_proc p WHERE p.oid = r.objid;
      END LOOP;
    END
    $f$;
    CREATE EVENT TRIGGER shadow1_probe_fn ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION') EXECUTE FUNCTION shadow1_probe.log_fn();
  `);
  await runMigrations(admin);
  replayMaxId = Number((await admin.query("SELECT coalesce(max(id), 0) AS m FROM shadow1_probe.fn_log")).rows[0].m);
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
      { proname: "f_trigger", sig: "f_trigger()", definer: false, is_trigger: true, search_path: null, app_exec: true },
      { proname: "f_definer", sig: "f_definer()", definer: true, is_trigger: false, search_path: "search_path=public", app_exec: true },
      { proname: "f_plain_new", sig: "f_plain_new()", definer: false, is_trigger: false, search_path: null, app_exec: true },
      { proname: "cosine_sim", sig: "cosine_sim(real[],real[])", definer: false, is_trigger: false, search_path: null, app_exec: true },
      // samme navn, annen signatur (en overload) skjules ikke av listen
      { proname: "cosine_sim", sig: "cosine_sim(text)", definer: false, is_trigger: false, search_path: null, app_exec: true },
      { proname: "f_ok", sig: "f_ok()", definer: false, is_trigger: true, search_path: CANONICAL, app_exec: true }
    ];
    expect(unpinnedOffenders(sample, UNPINNED_ALLOWED).map((line) => line.split("(")[0])).toEqual(["f_trigger", "f_definer", "f_plain_new", "cosine_sim"]);
    // en trigger- eller DEFINER-funksjon kan aldri skjules bak listen
    const listed = { proname: "cosine_sim", sig: "cosine_sim(real[],real[])", search_path: null, app_exec: true } as const;
    expect(unpinnedOffenders([{ ...listed, definer: false, is_trigger: true }], UNPINNED_ALLOWED)).toHaveLength(1);
    expect(unpinnedOffenders([{ ...listed, definer: true, is_trigger: false }], UNPINNED_ALLOWED)).toHaveLength(1);
    expect(unpinnedOffenders([{ ...listed, definer: false, is_trigger: false }], UNPINNED_ALLOWED)).toHaveLength(0);
  });

  it("den ferdig migrerte databasen: ingen ulåst triggerfunksjon, ingen ulåst DEFINER-funksjon, ingen ukjent ulåst funksjon", async () => {
    const rows = await catalog();
    expect(rows.length).toBeGreaterThan(40);
    expect(rows.filter((row) => row.is_trigger).length).toBeGreaterThan(30);
    expect(unpinnedOffenders(rows, UNPINNED_ALLOWED)).toEqual([]);
    // hash-kjedens verifisering kan kalles av runtime og er låst av migrasjonen
    expect(rows.find((row) => row.proname === "evolution_ledger_verify")?.search_path).toBe(CANONICAL);
  });

  it("migrasjonshjelperne på listen kan ikke kjøres av runtime-rollen (grunnen for at de ikke er låst)", async () => {
    const rows = await catalog();
    for (const sig of ADMIN_ONLY_HELPERS) {
      const row = rows.find((candidate) => candidate.sig === sig);
      expect(row, sig).toBeDefined();
      expect(row?.app_exec, `${sig} er kjørbar for jarvis_app`).toBe(false);
    }
  });

  it("listen over bevisst ulåste funksjoner er ikke utdatert: hver finnes, er ulåst, og er verken trigger eller DEFINER", async () => {
    const row = (sig: string, over: Partial<FunctionRow>): FunctionRow => ({ proname: sig.split("(")[0] ?? sig, sig, definer: false, is_trigger: false, search_path: null, app_exec: false, ...over });
    const sample: FunctionRow[] = [
      row("cosine_sim(real[],real[])", {}),
      row("ledger_at_text(timestamp with time zone)", { search_path: CANONICAL }),
      row("ledger_entry_hash(text,bigint,text,text,text,text,text,text[],text,text,text,text,text)", { definer: true }),
      row("jarvis_scope_fk(regclass,name,regclass,name)", { is_trigger: true }),
      // samme navn med en annen signatur gjør ikke oppføringen «funnet»
      row("jarvis_scope_fk_named(text)", {})
    ];
    expect(staleAllowed(sample, UNPINNED_ALLOWED)).toEqual([
      "jarvis_scope_fk(regclass,name,regclass,name): er en trigger",
      "jarvis_scope_fk_named(regclass,name): finnes ikke",
      "jarvis_scope_fk_preflight(): finnes ikke",
      "jarvis_knowledge_space_preflight(): finnes ikke",
      "ledger_at_text(timestamp with time zone): er allerede låst, fjern den fra listen",
      "ledger_entry_hash(text,bigint,text,text,text,text,text,text[],text,text,text,text,text): er DEFINER",
      "jarvis_audit_domain(text): finnes ikke",
      "jarvis_audit_chain_field(text): finnes ikke",
      "jarvis_audit_at_text(timestamp with time zone): finnes ikke",
      "jarvis_audit_event_hash(text,bigint,text,audit_events): finnes ikke"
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

describe("E. rekkefølgevakt: nye trigger-/DEFINER-funksjoner bærer låsen selv ved opprettelsen (uavhengig av syntaks)", () => {
  it("event-triggeren ser alle syntakser og skiller låst fra ulåst (positiv og negativ kontroll)", async () => {
    const before = Number((await admin.query("SELECT coalesce(max(id), 0) AS m FROM shadow1_probe.fn_log")).rows[0].m);
    const body = "AS $$ BEGIN RETURN NEW; END $$";
    const probes: Record<string, string> = {
      // ulåste trigger-/DEFINER-opprettelser i ulike syntakser: ALLE skal flagges
      Sh1Probe_Mixed: `CREATE FUNCTION public."Sh1Probe_Mixed"() RETURNS trigger LANGUAGE plpgsql ${body}`,
      sh1_probe_qualified_ret: `CREATE FUNCTION public.sh1_probe_qualified_ret() RETURNS pg_catalog.trigger LANGUAGE plpgsql ${body}`,
      sh1_probe_tail: `CREATE FUNCTION sh1_probe_tail() RETURNS trigger ${body} LANGUAGE plpgsql`,
      sh1_probe_definer_table: "CREATE FUNCTION sh1_probe_definer_table() RETURNS TABLE (x int) LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN QUERY SELECT 1; END $$",
      sh1_probe_no_temp: `CREATE FUNCTION sh1_probe_no_temp() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public ${body}`,
      sh1e_probe_order_bad: `CREATE FUNCTION sh1e_probe_order_bad() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_temp, pg_catalog, public ${body}`,
      // låste eller ikke-aktuelle: skal IKKE flagges
      sh1_probe_tail_pinned: `CREATE FUNCTION sh1_probe_tail_pinned() RETURNS trigger ${body} LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp`,
      sh1_probe_ok: `CREATE FUNCTION sh1_probe_ok() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp ${body}`,
      sh1_probe_definer_ok: `CREATE FUNCTION sh1_probe_definer_ok() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp ${body}`,
      sh1_probe_plain: "CREATE FUNCTION sh1_probe_plain() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$"
    };
    // en DO-blokk med EXECUTE (ingen statisk skanner ser denne) og en CREATE OR REPLACE av en eksisterende probe
    await admin.query("DO $d$ BEGIN EXECUTE 'CREATE FUNCTION sh1_probe_dynamic() RETURNS trigger LANGUAGE plpgsql AS $x$ BEGIN RETURN NEW; END $x$'; END $d$");
    for (const sql of Object.values(probes)) await admin.query(sql);
    await admin.query(probes["sh1_probe_ok"]!.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").replace("SET search_path = pg_catalog, public, pg_temp", ""));
    try {
      const diff = await legacyViolations(before, Number.MAX_SAFE_INTEGER);
      expect(diff.added.sort()).toEqual(
        ["Sh1Probe_Mixed#1", "sh1_probe_definer_table#1", "sh1_probe_dynamic#1", "sh1_probe_no_temp#1", "sh1_probe_ok#2", "sh1_probe_qualified_ret#1", "sh1_probe_tail#1", "sh1e_probe_order_bad#1"].sort()
      );
    } finally {
      for (const name of ["\"Sh1Probe_Mixed\"", "sh1_probe_qualified_ret", "sh1_probe_tail", "sh1_probe_no_temp", "sh1e_probe_order_bad", "sh1_probe_tail_pinned", "sh1_probe_ok", "sh1_probe_dynamic"]) await admin.query(`DROP FUNCTION IF EXISTS ${name}()`);
      await admin.query("DROP FUNCTION IF EXISTS sh1_probe_definer_table()");
      await admin.query("DROP FUNCTION IF EXISTS sh1_probe_definer_ok()");
      await admin.query("DROP FUNCTION IF EXISTS sh1_probe_plain()");
    }
  });

  it("sammenligningen mot den eldre listen skiller nye og utdaterte oppføringer (positiv og negativ kontroll)", () => {
    expect(legacyDiff(["a#1", "b#1", "c#2"], ["a#1", "c#2"])).toEqual({ added: ["b#1"], stale: [] });
    expect(legacyDiff(["a#1"], ["a#1", "c#2"])).toEqual({ added: [], stale: ["c#2"] });
    expect(legacyDiff(["a#1", "c#2"], ["a#1", "c#2"])).toEqual({ added: [], stale: [] });
    // en ny `CREATE OR REPLACE` av en gammel funksjon er en NY oppføring (nytt løpenummer)
    expect(legacyDiff(["forbid_mutation#1", "forbid_mutation#2", "forbid_mutation#3"], ["forbid_mutation#1", "forbid_mutation#2"])).toEqual({ added: ["forbid_mutation#3"], stale: [] });
  });

  it("migrasjonene spilt av i rekkefølge: de eneste ulåste trigger-/DEFINER-opprettelsene er de eldre på listen (listen vokser aldri og har ingen utdaterte oppføringer)", async () => {
    const events = await creationEvents(0, replayMaxId);
    expect(events.length).toBeGreaterThan(40);
    const diff = await legacyViolations(0, replayMaxId);
    expect(diff.added, "NY ulåst opprettelse: legg `SET search_path = pg_catalog, public, pg_temp` i funksjonens egen header").toEqual([]);
    expect(diff.stale, "utdatert oppføring i den eldre listen").toEqual([]);
    expect(new Set(LEGACY_UNPINNED_AT_CREATION).size).toBe(LEGACY_UNPINNED_AT_CREATION.length);
  });
});
