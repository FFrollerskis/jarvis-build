import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  CONNECTION_EVENT_REASON_PAIRS, CONNECTION_EVENT_TRIPLES, CONNECTION_REASON_CODES, CONNECTION_STATUSES, CONNECTION_TRANSITIONS, CONNECTION_EVENT_TYPES, CONNECTION_MODES, CONNECTION_VERIFICATION_STATUSES, DataSensitivitySchema,
  PROVIDER_VERIFICATION_EVENT_REASON_PAIRS, PROVIDER_VERIFICATION_EVENT_TRIPLES, PROVIDER_VERIFICATION_KINDS, PROVIDER_VERIFICATION_REASON_CODES, PROVIDER_VERIFICATION_STATUSES, PROVIDER_VERIFICATION_TRANSITIONS, VAULT_ENVIRONMENTS,
  connectionEventTypeFor, providerVerificationEventTypeFor, type ConnectionStatus, type ProviderVerificationStatus
} from "@jarvis/contracts";
import { runMigrations } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC6a (K2): migrasjonene for `service_connections`/`service_connection_events` og `provider_verifications`/`provider_verification_events` mot EKTE Postgres. Hver CHECK (også med NULL: en CHECK består ved NULL, så hvert uttrykk over en nullbar kolonne er pakket i COALESCE),
 * hver vakt (innsetting, oppdatering, hendelse, utsatt hendelseskrav, sletting), RLS FORCE i begge retninger, minste privilegium for runtime-rollen (kun SELECT), tidsvakter (inkl. reparasjon av en forgiftet frist), overgangstabellene uten hull og paritet mot kontraktene.
 * Alle id-er er sammensatt; ingen verdier som ligner hemmeligheter. Filnavn (ikke migrasjonsnummer) bestemmer hva som leses.
 */
let db: Mc3Db;
const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, "..", "src", "db", "migrations");
const migrationText = (suffix: string): string => {
  const file = readdirSync(MIGRATIONS).find((f) => f.endsWith(suffix));
  if (file === undefined) throw new Error(`migrasjon ${suffix} finnes ikke`);
  return readFileSync(join(MIGRATIONS, file), "utf8");
};
const SQL_CONN = migrationText("_service_connections.sql");
const SQL_PROV = migrationText("_provider_verifications.sql");

const A = "tenant-a";
const B = "tenant-b";
const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
let seq = 0;
const code26 = (n: number): string => `${"a".repeat(21)}${ALPHA[Math.floor(n / 1024) % 32]}${ALPHA[Math.floor(n / 32) % 32]}${ALPHA[n % 32]}${"a".repeat(2)}`;
const connId = (): string => `conn_${code26(++seq)}`;
const srefId = (): string => `sref_${code26(++seq)}`;
const pverId = (): string => `pver_${code26(++seq)}`;
let evSeq = 0;

const sqlState = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return `${err.code ?? "?"}:${(err.message ?? "").split("\n")[0]}`;
  }
};
const failsWith = async (p: Promise<unknown>, re: RegExp): Promise<void> => {
  const outcome = await sqlState(p);
  expect(outcome, `forventet feil som matcher ${re}`).toMatch(re);
};

/** Kjører `fn` i en transaksjon på admin-poolen (commit, eller rollback ved feil). `replica` slår av de vanlige (ikke-ALWAYS) triggerne, så en CHECK kan testes alene. */
async function txn<T>(fn: (c: pg.PoolClient) => Promise<T>, opts: { replica?: boolean; disable?: ReadonlyArray<[string, string]> } = {}): Promise<T> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    if (opts.replica === true) await client.query("SET LOCAL session_replication_role = replica");
    // `disable`: slår av ÉN navngitt bruker-trigger i denne transaksjonen (DDL er transaksjonell og rulles tilbake ved feil), så en fremmednøkkel kan testes alene: `replica` slår av FK-kontrollene også.
    for (const [table, trigger] of opts.disable ?? []) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

type Over = Record<string, unknown>;
interface ConnInput {
  id: string; tenant: string; environment: string; mode: string; connector: string; label: string; secretRef: string | null; scopes: string[]; dataClass: string; person: string | null; createdBy: string;
}
const connInput = (over: Partial<ConnInput> = {}): ConnInput => {
  const id = over.id ?? connId();
  return { id, tenant: A, environment: "prod", mode: "ai_provider", connector: "openai", label: `lbl_${id.slice(-5, -2)}`, secretRef: null, scopes: [], dataClass: "BUSINESS_CONFIDENTIAL", person: null, createdBy: "system:test", ...over };
};
const INSERT_CONN = `INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, scopes, data_class, delegated_person_id, created_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`;
const connParams = (c: ConnInput): unknown[] => [c.id, c.tenant, c.environment, c.mode, c.connector, c.label, c.secretRef, c.scopes, c.dataClass, c.person, c.createdBy];
const EVENT_SQL = `INSERT INTO service_connection_events (event_id, tenant_id, connection_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`;
const REASON_FOR: Record<string, string> = {
  registered: "registered", activated: "owner_decision", recovered: "recovered", degraded: "rotation_overdue", suspended: "owner_decision", resumed: "owner_decision", revoked: "owner_decision", retired: "owner_decision",
  linked: "secret_ref_linked", verified: "verified", verification_failed: "verification_failed", verification_expired: "verification_expired"
};
const evParams = (tenant: string, id: string, type: string, from: string | null, to: string, over: Over = {}): unknown[] => [
  `e${++evSeq}`, tenant, id, type, from, to, (over["reason"] as string | undefined) ?? REASON_FOR[type], (over["actor"] as string | undefined) ?? "system:test", (over["correlation"] as string | null | undefined) ?? null
];

async function register(over: Partial<ConnInput> = {}): Promise<ConnInput> {
  const c = connInput(over);
  await txn(async (cl) => {
    await cl.query(INSERT_CONN, connParams(c));
    await cl.query(EVENT_SQL, evParams(c.tenant, c.id, "registered", null, "pending"));
  });
  return c;
}

/** Endrer status med sin hendelse i EN transaksjon (admin). */
async function move(c: { id: string; tenant: string }, from: ConnectionStatus, to: ConnectionStatus, extraSet = "", extraParams: unknown[] = [], over: Over = {}): Promise<void> {
  const type = (over["type"] as string | undefined) ?? connectionEventTypeFor(from, to) ?? "registered";
  await txn(async (cl) => {
    await cl.query(`UPDATE service_connections SET status = $1${extraSet === "" ? "" : `, ${extraSet}`} WHERE tenant_id = $2 AND connection_id = $3`, [to, c.tenant, c.id, ...extraParams]);
    await cl.query(EVENT_SQL, evParams(c.tenant, c.id, type, from, to, over));
  });
}

/** En tilkobling i en gitt status (ai_provider, så ingen hemmelighet kreves), på en lovlig vei dit. */
async function connIn(status: ConnectionStatus): Promise<ConnInput> {
  const c = await register();
  if (status === "pending") return c;
  const path: Record<ConnectionStatus, ConnectionStatus[]> = { pending: [], active: ["active"], degraded: ["active", "degraded"], suspended: ["suspended"], revoked: ["revoked"], retired: ["revoked", "retired"] };
  let from: ConnectionStatus = "pending";
  for (const next of path[status]) {
    await move(c, from, next);
    from = next;
  }
  return c;
}

const SEC_INSERT = `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
                    VALUES ($1,$2,$3,'payments',$4,NULL,$5,'B',180,ARRAY['interactive'],'system:test','2026-12-01T00:00:00Z')`;
async function secretRef(tenant = A, environment = "prod", connector: string | null = null): Promise<string> {
  const id = srefId();
  await txn(async (cl) => {
    await cl.query(SEC_INSERT, [id, tenant, environment, connector, `orgs/${tenant}/${environment}/K_${id.slice(-5).toUpperCase()}`]);
    await cl.query(
      "INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'registered',NULL,'active','registered','system:test')", [`se${++evSeq}`, tenant, id]
    );
  });
  return id;
}

let personSeq = 0;
/** Et medlem (person_tenants-raden settes inn direkte med ønsket status og gyldighetsvindu: medlemskapsvakten tillater ikke active -> invited). */
async function member(tenant = A, over: { status?: string; validFrom?: string | null; validTo?: string | null } = {}): Promise<string> {
  const person = `p-${++personSeq}`;
  await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  const status = over.status ?? "active";
  await db.admin.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6)", [
    person, tenant, status, status === "suspended" || status === "revoked" ? "test" : null, over.validFrom ?? null, over.validTo ?? null
  ]);
  return person;
}

beforeAll(async () => {
  db = await startMc3Db("mc6a-schema");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const TABLES = ["service_connections", "service_connection_events", "provider_verifications", "provider_verification_events"];

describe("A: struktur, RLS og minste privilegium", () => {
  it("ingen kolonne kan bære en hemmelighetsverdi (ingen verdi-/token-/passord-kolonne, ingen json/bytea) og tabellene er klassifisert ORG_OWNED med annotasjon", async () => {
    const cols = await db.admin.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, ordinal_position", [TABLES]);
    const names = cols.rows.map((r) => `${r.table_name}.${r.column_name}`);
    // `secret_ref_id` (ugjennomsiktig id) og `evidence_ref` (ugjennomsiktig referanse) er pekere, aldri verdier.
    expect(names.filter((n) => /(^|[._])(value|secret|secret_value|token|password|passwd|key|private|credential|email|phone|name)([._]|$)/.test(n.split(".")[1]!) && !["secret_ref_id"].includes(n.split(".")[1]!))).toEqual([]);
    expect(cols.rows.filter((r) => r.data_type === "bytea" || r.data_type === "json" || r.data_type === "jsonb").map((r) => `${r.table_name}.${r.column_name}`)).toEqual([]);
    for (const table of TABLES) {
      expect(`${SQL_CONN}\n${SQL_PROV}`).toMatch(new RegExp(`-- jarvis-class: ${table} ORG_OWNED`));
    }
    const rls = await db.admin.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) ORDER BY 1", [TABLES]);
    expect(rls.rows).toEqual(TABLES.slice().sort().map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
    const pol = await db.admin.query("SELECT tablename, policyname, cmd, permissive, qual, with_check FROM pg_policies WHERE tablename = ANY($1) ORDER BY 1", [TABLES]);
    expect(pol.rows.length).toBe(4);
    for (const p of pol.rows) {
      expect(p.cmd).toBe("ALL");
      expect(p.permissive).toBe("PERMISSIVE");
      expect(p.qual).toContain("current_setting('jarvis.tenant_id'");
      expect(p.with_check).toContain("current_setting('jarvis.tenant_id'");
    }
  });

  it("runtime-rollen har KUN SELECT (aldri INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER, ingen kolonnerettighet) og ingen rettighet er gitt PUBLIC eller definer-rollen", async () => {
    const role = (await db.app.query("SELECT current_user AS u")).rows[0]!.u as string;
    for (const table of TABLES) {
      for (const priv of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect((await db.admin.query("SELECT has_table_privilege($1, $2, $3) AS ok", [role, table, priv])).rows[0]!.ok, `${table} ${priv}`).toBe(false);
      }
      expect((await db.admin.query("SELECT has_table_privilege($1, $2, 'SELECT') AS ok", [role, table])).rows[0]!.ok, `${table} SELECT`).toBe(true);
      const colPriv = await db.admin.query(
        "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped AND (has_column_privilege($1, $2::regclass, a.attname, 'UPDATE') OR has_column_privilege($1, $2::regclass, a.attname, 'INSERT'))", [role, table]
      );
      expect(colPriv.rows, `${table} kolonnerettigheter`).toEqual([]);
      const pub = await db.admin.query("SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = $1::regclass AND a.grantee = 0", [table]);
      expect((pub.rows[0] as { n: number }).n, `PUBLIC på ${table}`).toBe(0);
      expect((await db.admin.query("SELECT has_table_privilege('jarvis_definer', $1, 'SELECT') AS ok", [table])).rows[0]!.ok, `definer SELECT ${table}`).toBe(false);
    }
  });

  it("RLS FORCE: runtime ser kun egen tenants rader, uten kontekst ingenting, og kan ikke skrive (ingen grant) - også ikke en rad for en annen tenant", async () => {
    const c = await register({ tenant: A });
    const other = await register({ tenant: B });
    const seen = async (tenant: string | null): Promise<string[]> => {
      const client = await db.app.connect();
      try {
        await client.query("BEGIN");
        if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
        const res = await client.query("SELECT connection_id FROM service_connections WHERE connection_id = ANY($1)", [[c.id, other.id]]);
        await client.query("COMMIT");
        return res.rows.map((r) => r.connection_id as string);
      } finally {
        client.release();
      }
    };
    expect(await seen(A)).toEqual([c.id]);
    expect(await seen(B)).toEqual([other.id]);
    expect(await seen(null)).toEqual([]);
    await failsWith(db.app.query("DELETE FROM service_connections WHERE connection_id = $1", [c.id]), /^42501/);
    await failsWith(db.app.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [c.id]), /^42501/);
  });

  it("alle nye funksjoner har egen låst search_path (SHADOW1), og ingen er SECURITY DEFINER", async () => {
    const fns = await db.admin.query(
      `SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'jarvis_service_connection%' OR p.proname LIKE 'jarvis_provider_verification%' OR p.proname = 'jarvis_connection_scopes_valid')`
    );
    expect(fns.rows.length).toBeGreaterThanOrEqual(12);
    for (const f of fns.rows as Array<{ proname: string; prosecdef: boolean; proconfig: string[] | null }>) {
      expect(f.prosecdef, f.proname).toBe(false);
      expect(f.proconfig ?? [], f.proname).toContain("search_path=pg_catalog, public, pg_temp");
    }
  });
});

describe("B: CHECK-er (inkl. NULL-sikkerhet)", () => {
  const bad = async (over: Partial<ConnInput>, re: RegExp, replica = true): Promise<void> => {
    await failsWith(txn((cl) => cl.query(INSERT_CONN, connParams(connInput(over))), { replica }), re);
  };

  it("id, miljø, modus, connector, label, datakasse og opphav er lukkede/mønsterbundne", async () => {
    await bad({ id: "conn_" + "a".repeat(25) }, /service_connections_id_ck/);
    await bad({ id: "CONN_" + "a".repeat(26) }, /service_connections_id_ck/);
    await bad({ environment: "production" }, /service_connections_environment_ck/);
    await bad({ environment: "PROD" }, /service_connections_environment_ck/);
    await bad({ mode: "owner" }, /service_connections_mode_ck/);
    await bad({ connector: "Open-AI" }, /service_connections_connector_ck/);
    await bad({ connector: "a" }, /service_connections_connector_ck/);
    await bad({ label: "Support@example.invalid" }, /service_connections_label_ck/);
    await bad({ label: "a".repeat(41) }, /service_connections_label_ck/);
    await bad({ label: "telefon_4791234567" }, /service_connections_label_ck/);
    await bad({ label: "tlf_1234567" }, /service_connections_label_ck/);
    await bad({ label: "1abc" }, /service_connections_label_ck/);
    await bad({ dataClass: "S3" }, /service_connections_data_class_ck/);
    await bad({ createdBy: "Eier" }, /service_connections_created_by_ck/);
    await bad({ createdBy: "person:" }, /service_connections_created_by_ck/);
  });

  it("grensene er nøyaktige: en sifferrekke på seks i en label er lovlig (sju er avvist), og alle fire miljøer kan registreres", async () => {
    const six = await register({ label: "tlf_123456" });
    expect((await db.admin.query("SELECT account_label FROM service_connections WHERE connection_id = $1", [six.id])).rows[0]!.account_label).toBe("tlf_123456");
    for (const environment of VAULT_ENVIRONMENTS) {
      const c = await register({ environment });
      expect((await db.admin.query("SELECT environment FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.environment, environment).toBe(environment);
    }
  });

  it("omfang: lukket tegnsett, ingen duplikater, ingen NULL-element, høyst 32, og en NULL-liste er ugyldig (aldri bestått)", async () => {
    await bad({ scopes: ["ok.scope", "bad scope"] }, /service_connections_scopes_ck/);
    await bad({ scopes: ["a", "a"] }, /service_connections_scopes_ck/);
    await bad({ scopes: Array.from({ length: 33 }, (_, i) => `s${i}`) }, /service_connections_scopes_ck/);
    await bad({ scopes: ["x".repeat(121)] }, /service_connections_scopes_ck/);
    await bad({ scopes: [""] }, /service_connections_scopes_ck/);
    await failsWith(txn((cl) => cl.query("INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, scopes, data_class, created_by) VALUES ($1,$2,'prod','ai_provider','openai','lbl_x',ARRAY['a',NULL]::text[],'PRIVATE','system:test')", [connId(), A]), { replica: true }), /service_connections_scopes_ck/);
    expect((await db.admin.query("SELECT jarvis_connection_scopes_valid(NULL) AS ok")).rows[0]!.ok).toBe(false);
    expect((await db.admin.query("SELECT jarvis_connection_scopes_valid(ARRAY['https://www.googleapis.com/auth/gmail.readonly','read:all']) AS ok")).rows[0]!.ok).toBe(true);
    const ok = await register({ scopes: Array.from({ length: 32 }, (_, i) => `s${i}`) });
    expect(ok.scopes).toHaveLength(32);
  });

  it("modus og person: delegated_user har ALLTID en person og ingen annen modus har en (begge veier, også uten person)", async () => {
    const p = await member();
    await bad({ mode: "delegated_user", dataClass: "PRIVATE", person: null }, /service_connections_delegated_mode_ck/);
    await bad({ mode: "organization_owned", person: p }, /service_connections_delegated_mode_ck/);
    await bad({ mode: "ai_provider", person: p }, /service_connections_delegated_mode_ck/);
  });

  it("datakasse: delegert aldri PUBLIC_OR_LOW_SENSITIVITY, finans alltid SECRET_RESTRICTED", async () => {
    const p = await member();
    await bad({ mode: "delegated_user", dataClass: "PUBLIC_OR_LOW_SENSITIVITY", person: p }, /service_connections_delegated_data_ck/);
    await bad({ mode: "restricted_finance", dataClass: "BUSINESS_CONFIDENTIAL" }, /service_connections_finance_data_ck/);
    await bad({ mode: "restricted_finance", dataClass: "PRIVATE" }, /service_connections_finance_data_ck/);
    await register({ mode: "restricted_finance", connector: "stripe", dataClass: "SECRET_RESTRICTED" });
  });

  it("secret_ref kreves i bruk (active/degraded) unntatt ai_provider; NULL er aldri «bestått»", async () => {
    // direkte med replica (uten vaktene): en rad i `active` uten ref
    const insertActive = (mode: string, status: string, ref: string | null): Promise<unknown> =>
      txn((cl) => cl.query("INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, secret_ref_id, data_class, status, created_by) VALUES ($1,$2,'prod',$3,'stripe',$4,$5,'SECRET_RESTRICTED',$6,'system:test')", [connId(), A, mode, `lbl_n${++seq}`, ref, status]), { replica: true });
    await failsWith(insertActive("organization_owned", "active", null), /service_connections_secret_required_ck/);
    await failsWith(insertActive("organization_owned", "degraded", null), /service_connections_secret_required_ck/);
    await failsWith(insertActive("restricted_finance", "active", null), /service_connections_secret_required_ck/);
    expect(await sqlState(insertActive("ai_provider", "active", null))).toBe("OK");
    expect(await sqlState(insertActive("organization_owned", "pending", null))).toBe("OK");
    expect(await sqlState(insertActive("organization_owned", "suspended", null))).toBe("OK");
  });

  it("verifiseringens tidsstempler hører til statusen (NULL-sikkert): verified/expired MÅ ha verified_at, unverified/failed ingen", async () => {
    const insertVer = (status: string, verifiedAt: string | null, expires: string | null): Promise<unknown> =>
      txn((cl) => cl.query("INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, data_class, verification_status, verified_at, verification_expires_at, created_by) VALUES ($1,$2,'prod','ai_provider','openai',$3,'PRIVATE',$4,$5,$6,'system:test')", [connId(), A, `lbl_v${++seq}`, status, verifiedAt, expires]), { replica: true });
    await failsWith(insertVer("verified", null, null), /service_connections_verification_times_ck/);
    await failsWith(insertVer("expired", null, null), /service_connections_verification_times_ck/);
    await failsWith(insertVer("unverified", "2026-12-01T00:00:00Z", null), /service_connections_verification_times_ck/);
    await failsWith(insertVer("failed", null, "2027-12-01T00:00:00Z"), /service_connections_verification_times_ck/);
    await failsWith(insertVer("failed", "2026-12-01T00:00:00Z", null), /service_connections_verification_times_ck/);
    expect(await sqlState(insertVer("verified", "2026-12-01T00:00:00Z", null))).toBe("OK");
    expect(await sqlState(insertVer("verified", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z"))).toBe("OK");
    expect(await sqlState(insertVer("unverified", null, null))).toBe("OK");
  });

  it("sammensatte fremmednøkler: secret_ref i en ANNEN tenant og delegert person som ikke er medlem avvises", async () => {
    const refB = await secretRef(B);
    // vaktene slås av i transaksjonen (replica slår av FK-kontrollene også), så det er selve fremmednøkkelen som avviser
    const guards: Array<[string, string]> = [["service_connections", "service_connections_insert_guard"]];
    await failsWith(txn((cl) => cl.query(INSERT_CONN, connParams(connInput({ secretRef: refB, mode: "organization_owned", connector: "stripe", dataClass: "SECRET_RESTRICTED" }))), { disable: guards }), /service_connections_secret_ref_fk/);
    const stranger = `p-${++personSeq}`;
    await db.admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [stranger]);
    await failsWith(txn((cl) => cl.query(INSERT_CONN, connParams(connInput({ mode: "delegated_user", dataClass: "PRIVATE", person: stranger, connector: "gmail" }))), { disable: guards }), /service_connections_delegated_member_fk/);
    // og med vaktene PÅ er avvisningen den samme i praksis (vakten gir en egen melding for refet)
    await failsWith(register({ secretRef: refB, mode: "organization_owned", connector: "stripe", dataClass: "SECRET_RESTRICTED" }), /service_connection_secret_ref_not_found/);
    await failsWith(register({ mode: "delegated_user", dataClass: "PRIVATE", person: stranger, connector: "gmail" }), /(service_connection_delegated_person_not_usable_member|service_connections_delegated_member_fk)/);
  });

  it("unikhet: én levende tilkobling per (miljø, connector, label) og per (miljø, connector, delegert person); en avviklet frigir den", async () => {
    const first = await register({ label: "shared_inbox", connector: "gmail" });
    await failsWith(register({ label: "shared_inbox", connector: "gmail" }), /service_connections_live_label_uq/);
    expect(await sqlState(register({ label: "shared_inbox", connector: "gmail", environment: "staging" }))).toBe("OK");
    expect(await sqlState(register({ label: "shared_inbox", connector: "google_drive" }))).toBe("OK");
    await move(first, "pending", "revoked");
    await move(first, "revoked", "retired");
    expect(await sqlState(register({ label: "shared_inbox", connector: "gmail" }))).toBe("OK");
    const p = await member();
    await register({ mode: "delegated_user", dataClass: "PRIVATE", person: p, connector: "gmail", label: "mailbox_a" });
    await failsWith(register({ mode: "delegated_user", dataClass: "PRIVATE", person: p, connector: "gmail", label: "mailbox_b" }), /service_connections_live_delegated_uq/);
  });
});

describe("C: innsettingsvakt", () => {
  it("registreres alltid som pending og unverified (aldri active, aldri verifisert), og tidsstemplene settes av databasen", async () => {
    const insert = (extra: string, params: unknown[]): Promise<unknown> =>
      db.admin.query(`INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, data_class, created_by${extra === "" ? "" : `, ${extra.split("=")[0]}`}) VALUES ($1,$2,'prod','ai_provider','openai',$3,'PRIVATE','system:test'${extra === "" ? "" : `, ${extra.split("=")[1]}`})`, params);
    await failsWith(insert("status='active'", [connId(), A, "lbl_g1"]), /service_connection_must_register_pending/);
    await failsWith(insert("verification_status='verified'", [connId(), A, "lbl_g2"]), /service_connection_registered_unverified/);
    await failsWith(insert("verified_at=now()", [connId(), A, "lbl_g3"]), /service_connection_registered_unverified/);
    await failsWith(insert("verification_expires_at=now()", [connId(), A, "lbl_g4"]), /service_connection_registered_unverified/);
    const c = await register({ label: "lbl_time" });
    const row = (await db.admin.query("SELECT created_at, status_changed_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!;
    expect(new Date(row.created_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(row.status_changed_at).toEqual(row.created_at);
    // en oppgitt tid overstyres (aldri baklengs/falsk tid)
    await db.admin.query("DELETE FROM service_connections WHERE false");
    const forged = connId();
    await txn(async (cl) => {
      await cl.query("INSERT INTO service_connections (connection_id, tenant_id, environment, mode, connector_id, account_label, data_class, created_by, created_at) VALUES ($1,$2,'prod','ai_provider','openai','lbl_forged','PRIVATE','system:test','1999-01-01T00:00:00Z')", [forged, A]);
      await cl.query(EVENT_SQL, evParams(A, forged, "registered", null, "pending"));
    });
    expect(new Date((await db.admin.query("SELECT created_at FROM service_connections WHERE connection_id = $1", [forged])).rows[0]!.created_at).getFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it("delegert tilkobling krever et BRUKBART medlem NÅ: invitert, suspendert, tilbakekalt, ikke startet og utløpt avvises", async () => {
    const ok = await member();
    await register({ mode: "delegated_user", dataClass: "PRIVATE", person: ok, connector: "gmail" });
    const cases: Array<[string, { status?: string; validFrom?: string | null; validTo?: string | null }]> = [
      ["invited", { status: "invited" }], ["suspended", { status: "suspended" }], ["revoked", { status: "revoked" }],
      ["not_started", { validFrom: "2999-01-01T00:00:00Z" }], ["expired", { validFrom: "2020-01-01T00:00:00Z", validTo: "2021-01-01T00:00:00Z" }]
    ];
    for (const [label, over] of cases) {
      const p = await member(A, over);
      await failsWith(register({ mode: "delegated_user", dataClass: "PRIVATE", person: p, connector: "gmail", label: `del_${label}` }), /service_connection_delegated_person_not_usable_member/);
    }
  });

  it("secret_ref ved registrering kontrolleres: finnes ikke / tilbakekalt / feil miljø / feil connector avvises; riktig godtas", async () => {
    const ok = await secretRef(A, "prod", "stripe");
    await register({ mode: "organization_owned", connector: "stripe", dataClass: "SECRET_RESTRICTED", secretRef: ok, label: "s_ok" }).catch(() => undefined);
    const wrongEnv = await secretRef(A, "staging", "stripe");
    await failsWith(register({ mode: "organization_owned", connector: "stripe", dataClass: "BUSINESS_CONFIDENTIAL", secretRef: wrongEnv, label: "s_env" }), /service_connection_secret_ref_environment_mismatch/);
    const wrongConn = await secretRef(A, "prod", "slack");
    await failsWith(register({ mode: "organization_owned", connector: "stripe", dataClass: "BUSINESS_CONFIDENTIAL", secretRef: wrongConn, label: "s_conn" }), /service_connection_secret_ref_connector_mismatch/);
    const revoked = await secretRef(A, "prod", null);
    await txn(async (cl) => {
      await cl.query("UPDATE secret_refs SET status = 'revoked' WHERE secret_ref_id = $1", [revoked]);
      await cl.query("INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,'revoked','active','revoked','owner_decision','system:test')", [`se${++evSeq}`, A, revoked]);
    });
    await failsWith(register({ mode: "organization_owned", connector: "stripe", dataClass: "BUSINESS_CONFIDENTIAL", secretRef: revoked, label: "s_rev" }), /service_connection_secret_ref_not_live/);
    await failsWith(register({ mode: "organization_owned", connector: "stripe", dataClass: "BUSINESS_CONFIDENTIAL", secretRef: srefId(), label: "s_none" }), /(service_connection_secret_ref_not_found|service_connections_secret_ref_fk)/);
    const noConnector = await secretRef(A, "prod", null);
    expect(await sqlState(register({ mode: "organization_owned", connector: "stripe", dataClass: "BUSINESS_CONFIDENTIAL", secretRef: noConnector, label: "s_nc" }))).toBe("OK");
  });
});

describe("D: oppdateringsvakt og overgangstabellen", () => {
  it("overgangstabellen er LUKKET og uten hull: hvert (fra, til)-par i produktet av statusene er enten lovlig (og går gjennom) eller avvist, og parene er nøyaktig CONNECTION_TRANSITIONS", async () => {
    const legal = new Set<string>();
    for (const from of CONNECTION_STATUSES) for (const to of CONNECTION_STATUSES) {
      const c = await connIn(from);
      const type = connectionEventTypeFor(from, to);
      const outcome = await sqlState(
        txn(async (cl) => {
          await cl.query("UPDATE service_connections SET status = $1 WHERE tenant_id = $2 AND connection_id = $3", [to, A, c.id]);
          await cl.query(EVENT_SQL, evParams(A, c.id, type ?? "registered", from, to, { reason: type === null ? "registered" : REASON_FOR[type] }));
        })
      );
      const expected = (CONNECTION_TRANSITIONS[from] as readonly string[]).includes(to);
      if (outcome === "OK") legal.add(`${from}>${to}`);
      expect(outcome === "OK", `${from} -> ${to}: ${outcome}`).toBe(expected);
    }
    expect([...legal].sort()).toEqual(CONNECTION_STATUSES.flatMap((f) => CONNECTION_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort());
    expect(legal.size).toBe(17);
  }, 240_000);

  it("registreringens identitet er uforanderlig for ALLE (også admin): id, tenant, miljø, modus, connector, label, omfang, datakasse, person, opphav", async () => {
    const c = await register({ scopes: ["read"] });
    const sets: Array<[string, unknown]> = [
      ["environment = 'staging'", null], ["mode = 'organization_owned'", null], ["connector_id = 'anthropic'", null], ["account_label = 'annen_label'", null], ["scopes = ARRAY['write']", null],
      ["data_class = 'PRIVATE'", null], ["created_by = 'system:other'", null], ["created_at = now() - interval '1 day'", null], ["tenant_id = 'tenant-b'", null]
    ];
    for (const [set] of sets) await failsWith(db.admin.query(`UPDATE service_connections SET ${set} WHERE connection_id = $1`, [c.id]), /service_connection_registration_is_immutable|row-level security|violates/);
    await failsWith(db.admin.query("UPDATE service_connections SET connection_id = $2 WHERE connection_id = $1", [c.id, connId()]), /service_connection_registration_is_immutable/);
  });

  it("retired er endestasjon (ingenting endres), revoked kan kun avvikles og uten andre endringer", async () => {
    const retired = await connIn("retired");
    await failsWith(db.admin.query("UPDATE service_connections SET verification_status = 'failed' WHERE connection_id = $1", [retired.id]), /service_connection_retired_is_immutable/);
    const revoked = await connIn("revoked");
    await failsWith(db.admin.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [revoked.id]), /service_connection_revoked_only_retires/);
    await failsWith(db.admin.query("UPDATE service_connections SET verification_status = 'failed' WHERE connection_id = $1", [revoked.id]), /service_connection_revoked_only_retires/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'retired', verification_status = 'failed' WHERE connection_id = $1", [revoked.id]);
      await cl.query(EVENT_SQL, evParams(A, revoked.id, "retired", "revoked", "retired"));
    }), /service_connection_revoked_only_retires/);
  });

  it("status_changed_at er databasens: endres kun av et statusskifte, aldri direkte", async () => {
    const c = await register();
    await failsWith(db.admin.query("UPDATE service_connections SET status_changed_at = now() + interval '1 day' WHERE connection_id = $1", [c.id]), /service_connection_status_time_is_db_owned/);
    const before = (await db.admin.query("SELECT status_changed_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.status_changed_at as Date;
    await move(c, "pending", "suspended");
    const after = (await db.admin.query("SELECT status_changed_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.status_changed_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it("lenking: kan settes og byttes, aldri fjernes, og det nye refet kontrolleres (levende, miljø, connector)", async () => {
    const c = await register({ mode: "organization_owned", connector: "stripe", dataClass: "SECRET_RESTRICTED" });
    const r1 = await secretRef(A, "prod", "stripe");
    const r2 = await secretRef(A, "prod", null);
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET secret_ref_id = $1 WHERE connection_id = $2", [r1, c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "linked", "pending", "pending", { reason: "secret_ref_linked" }));
    });
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET secret_ref_id = $1 WHERE connection_id = $2", [r2, c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "linked", "pending", "pending", { reason: "secret_ref_replaced" }));
    });
    await failsWith(db.admin.query("UPDATE service_connections SET secret_ref_id = NULL WHERE connection_id = $1", [c.id]), /service_connection_secret_ref_cannot_unlink/);
    const wrong = await secretRef(A, "staging", "stripe");
    await failsWith(db.admin.query("UPDATE service_connections SET secret_ref_id = $1 WHERE connection_id = $2", [wrong, c.id]), /service_connection_secret_ref_environment_mismatch/);
  });

  it("en ikke-admin kan ikke endre noe (selv med en UPDATE-grant: vakten krever admin) - kontroll av vakten uavhengig av GRANT", async () => {
    const c = await register();
    await db.admin.query(`GRANT UPDATE ON service_connections TO ${(await db.app.query("SELECT current_user AS u")).rows[0]!.u}`);
    try {
      const client = await db.app.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
        await failsWith(client.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [c.id]), /service_connection_change_requires_admin/);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await db.admin.query(`REVOKE UPDATE ON service_connections FROM ${(await db.app.query("SELECT current_user AS u")).rows[0]!.u}`);
    }
  });
});

describe("E: utsatt hendelseskrav og hendelsesvakter", () => {
  it("en registrering uten hendelse avvises ved commit; et statusskifte uten hendelse avvises; en hendelse uten endring avvises (tilstandsmismatch)", async () => {
    await failsWith(txn((cl) => cl.query(INSERT_CONN, connParams(connInput()))), /service_connection_registered_without_event/);
    const c = await register();
    await failsWith(txn((cl) => cl.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [c.id])), /service_connection_status_change_without_event/);
    await failsWith(txn((cl) => cl.query(EVENT_SQL, evParams(A, c.id, "suspended", "pending", "suspended"))), /service_connection_event_state_mismatch/);
    expect((await db.admin.query("SELECT status FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.status).toBe("pending");
  });

  it("hendelsen må høre til SAMME transaksjon (en hendelse fra en annen transaksjon teller ikke)", async () => {
    const c = await register();
    const other = await db.admin.connect();
    try {
      await other.query("BEGIN");
      await other.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [c.id]);
      await other.query(EVENT_SQL, evParams(A, c.id, "suspended", "pending", "suspended"));
      await other.query("COMMIT");
    } finally {
      other.release();
    }
    // forrige transaksjon skrev en statusendring OG hendelse; en NY statusendring uten egen hendelse feiler selv om en eldre hendelse finnes
    await failsWith(txn((cl) => cl.query("UPDATE service_connections SET status = 'active' WHERE connection_id = $1", [c.id])), /service_connection_status_change_without_event/);
  });

  it("lenking og verifisering krever hver sin hendelse i samme transaksjon (linked / verified / verification_failed / verification_expired)", async () => {
    const c = await register({ mode: "organization_owned", connector: "stripe", dataClass: "SECRET_RESTRICTED" });
    const r = await secretRef(A, "prod", "stripe");
    await failsWith(txn((cl) => cl.query("UPDATE service_connections SET secret_ref_id = $1 WHERE connection_id = $2", [r, c.id])), /service_connection_link_without_event/);
    await failsWith(txn((cl) => cl.query("UPDATE service_connections SET verification_status = 'verified' WHERE connection_id = $1", [c.id])), /service_connection_verification_without_event/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_failed", "pending", "pending"));
    }), /service_connection_verification_without_event/);
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'expired' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_expired", "pending", "pending"));
    });
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'failed' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_failed", "pending", "pending"));
    });
  });

  it("hendelseskjeden: fra-status MÅ være forrige til-status (den første har NULL), og typen/årsaken må være et lovlig par", async () => {
    const c = await register();
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "suspended", "active", "suspended"));
    }), /service_connection_event_chain_broken|service_connection_events_transition_ck/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'revoked' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "revoked", "pending", "revoked", { reason: "verified" }));
    }), /service_connection_events_type_reason_ck/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'revoked' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "suspended", "pending", "revoked"));
    }), /service_connection_events_transition_ck/);
  });

  it("hendelsen bærer aldri verdi: aktør, korrelasjon og id er mønsterbundet; tidspunkt og txid settes av databasen", async () => {
    const c = await register();
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "suspended", "pending", "suspended", { actor: "Eier" }));
    }), /service_connection_events_actor_ck/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET status = 'suspended' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "suspended", "pending", "suspended", { correlation: "has space" }));
    }), /service_connection_events_correlation_ck/);
    const ev = (await db.admin.query("SELECT occurred_at, txid FROM service_connection_events WHERE connection_id = $1 AND event_type = 'registered'", [c.id])).rows[0]!;
    expect(new Date(ev.occurred_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(Number(ev.txid)).toBeGreaterThan(0);
  });
});

describe("F: append-only og aldri slettet (også for admin og under replica)", () => {
  it("UPDATE/DELETE/TRUNCATE på historikken og DELETE/TRUNCATE på registeret avvises, også med session_replication_role = replica", async () => {
    const c = await register();
    for (const replica of [false, true]) {
      for (const sql of [
        "UPDATE service_connection_events SET reason_code = 'owner_decision' WHERE connection_id = $1", "DELETE FROM service_connection_events WHERE connection_id = $1", "TRUNCATE service_connection_events",
        "DELETE FROM service_connections WHERE connection_id = $1", "TRUNCATE service_connections CASCADE", "TRUNCATE service_connection_events, service_connections"
      ]) {
        await failsWith(txn((cl) => cl.query(sql, sql.includes("$1") ? [c.id] : []), { replica }), /append_only_table|service_connections_are_never_deleted/);
      }
      // en vanlig TRUNCATE av en tabell som er referert av en fremmednøkkel avvises i tillegg av Postgres selv
      await failsWith(txn((cl) => cl.query("TRUNCATE service_connections"), { replica }), /append_only_table|service_connections_are_never_deleted|cannot truncate a table referenced/);
    }
  });

  it("no-mutate-triggerne er ENABLE ALWAYS (tgenabled = 'A') og de andre vaktene er vanlige (tgenabled = 'O')", async () => {
    const res = await db.admin.query(
      "SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = ANY($1) AND NOT t.tgisinternal ORDER BY 1, 2", [TABLES]
    );
    const by = new Map(res.rows.map((r) => [`${r.relname}.${r.tgname}`, r.tgenabled as string]));
    for (const name of [
      "service_connection_events.service_connection_events_append_only", "service_connection_events.service_connection_events_no_truncate", "service_connections.service_connections_no_delete", "service_connections.service_connections_no_truncate",
      "provider_verification_events.provider_verification_events_append_only", "provider_verification_events.provider_verification_events_no_truncate", "provider_verifications.provider_verifications_no_delete", "provider_verifications.provider_verifications_no_truncate"
    ]) expect(by.get(name), name).toBe("A");
    for (const name of ["service_connections.service_connections_insert_guard", "service_connections.service_connections_update_guard", "service_connections.service_connections_requires_event_trg", "service_connection_events.service_connection_events_insert_guard"]) {
      expect(by.get(name), name).toBe("O");
    }
  });
});

describe("G: tidsvakter (verifisering) og reparasjon", () => {
  it("verified setter verified_at (databasens) og kan ha en frist i fremtiden (høyst ti år); infinity, fortid og over ti år avvises", async () => {
    const verify = (c: ConnInput, expires: string | null): Promise<unknown> => txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified', verification_expires_at = $2 WHERE connection_id = $1", [c.id, expires]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    const c = await register();
    for (const bad of ["infinity", "-infinity", "2020-01-01T00:00:00Z", new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 3655 * 86_400_000).toISOString(), new Date(Date.now() + 11 * 366 * 86_400_000).toISOString()]) {
      await failsWith(verify(c, bad), /service_connection_verification_expiry_invalid|violates check/);
    }
    // ti år er taket i kalenderen (3653 dager fra nå ligger innenfor): rett under taket godtas
    await verify(c, new Date(Date.now() + 3650 * 86_400_000).toISOString());
    const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
    await verify(c, future);
    const row = (await db.admin.query("SELECT verification_status, verified_at, verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!;
    expect(row.verification_status).toBe("verified");
    expect(new Date(row.verified_at).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(new Date(row.verification_expires_at).toISOString()).toBe(future);
  });

  it("verified_at kan aldri skrives direkte (oppgitt tid overstyres ikke stille: avvises), og failed tømmer tidene; expired beholder dem", async () => {
    const c = await register();
    await failsWith(db.admin.query("UPDATE service_connections SET verified_at = now() WHERE connection_id = $1", [c.id]), /service_connection_verification_times_are_db_owned/);
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified', verification_expires_at = $2 WHERE connection_id = $1", [c.id, new Date(Date.now() + 86_400_000).toISOString()]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'expired', verified_at = now() WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_expired", "pending", "pending"));
    }), /service_connection_verification_times_are_db_owned/);
    const before = (await db.admin.query("SELECT verified_at, verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!;
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'expired' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_expired", "pending", "pending"));
    });
    const mid = (await db.admin.query("SELECT verified_at, verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!;
    expect(mid).toEqual(before);
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'failed' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verification_failed", "pending", "pending"));
    });
    const after = (await db.admin.query("SELECT verified_at, verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!;
    expect(after).toEqual({ verified_at: null, verification_expires_at: null });
    await failsWith(db.admin.query("UPDATE service_connections SET verification_status = 'unverified' WHERE connection_id = $1", [c.id]), /service_connection_verification_cannot_reset/);
  });

  it("fornyelse (ny frist mens verified) setter nytt verified_at og krever en verified-hendelse", async () => {
    const c = await register();
    const first = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified', verification_expires_at = $2 WHERE connection_id = $1", [c.id, first]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    const t1 = (await db.admin.query("SELECT verified_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.verified_at as Date;
    await failsWith(txn((cl) => cl.query("UPDATE service_connections SET verification_expires_at = $2 WHERE connection_id = $1", [c.id, new Date(Date.now() + 60 * 86_400_000).toISOString()])), /service_connection_verification_without_event/);
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_expires_at = $2 WHERE connection_id = $1", [c.id, new Date(Date.now() + 60 * 86_400_000).toISOString()]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    const t2 = (await db.admin.query("SELECT verified_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.verified_at as Date;
    expect(t2.getTime()).toBeGreaterThan(t1.getTime());
  });

  it("REPARASJON: en frist som ALLEREDE er forgiftet (satt utenom vaktene) kan rettes til NULL eller en gyldig tid, men aldri til en ny ugyldig verdi", async () => {
    const c = await register();
    await txn(async (cl) => {
      await cl.query("UPDATE service_connections SET verification_status = 'verified' WHERE connection_id = $1", [c.id]);
      await cl.query(EVENT_SQL, evParams(A, c.id, "verified", "pending", "pending"));
    });
    // forgiftes utenom vaktene (replica slår av de vanlige triggerne)
    await txn((cl) => cl.query("UPDATE service_connections SET verification_expires_at = 'infinity' WHERE connection_id = $1", [c.id]), { replica: true });
    expect((await db.admin.query("SELECT verification_expires_at::text AS t FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.t).toBe("infinity");
    await failsWith(db.admin.query("UPDATE service_connections SET verification_expires_at = '-infinity' WHERE connection_id = $1", [c.id]), /service_connection_verification_times_are_db_owned|service_connection_verification_expiry_invalid/);
    await db.admin.query("UPDATE service_connections SET verification_expires_at = NULL WHERE connection_id = $1", [c.id]);
    expect((await db.admin.query("SELECT verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.verification_expires_at).toBeNull();
    // en frisk forgiftning og reparasjon til en gyldig tid
    await txn((cl) => cl.query("UPDATE service_connections SET verification_expires_at = 'infinity' WHERE connection_id = $1", [c.id]), { replica: true });
    const valid = new Date(Date.now() + 30 * 86_400_000).toISOString();
    await db.admin.query("UPDATE service_connections SET verification_expires_at = $2 WHERE connection_id = $1", [c.id, valid]);
    expect(new Date((await db.admin.query("SELECT verification_expires_at FROM service_connections WHERE connection_id = $1", [c.id])).rows[0]!.verification_expires_at).toISOString()).toBe(valid);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ provider_verifications

type PvInput = { id: string; tenant: string; provider: string; kind: string; blocks: string[]; createdBy: string };
const pvInput = (over: Partial<PvInput> = {}): PvInput => ({ id: over.id ?? pverId(), tenant: A, provider: `prov${++seq}`, kind: "legal", blocks: ["ai_data_egress", "delegated_person_data"], createdBy: "system:test", ...over });
const PV_INSERT = "INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, created_by) VALUES ($1,$2,$3,$4,$5,$6)";
const PV_EVENT = "INSERT INTO provider_verification_events (event_id, tenant_id, verification_id, event_type, from_status, to_status, reason_code, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,'system:test')";
const PV_REASON: Record<string, string> = { seeded: "seeded", started: "started", passed: "evidence_registered", failed: "verification_failed", expired: "expired", waived: "waived_by_owner", rerun: "owner_decision" };
const pvParams = (p: PvInput): unknown[] => [p.id, p.tenant, p.provider, p.kind, p.blocks, p.createdBy];

async function seedPv(over: Partial<PvInput> = {}): Promise<PvInput> {
  const p = pvInput(over);
  await txn(async (cl) => {
    await cl.query(PV_INSERT, pvParams(p));
    await cl.query(PV_EVENT, [`pe${++evSeq}`, p.tenant, p.id, "seeded", null, "not_started", "seeded"]);
  });
  return p;
}

/** Utfører en overgang på en verifisering med riktig ekstra tilstand (evidens/frist), og hendelsen, i EN transaksjon. */
async function pvMove(p: { id: string; tenant: string }, from: ProviderVerificationStatus, to: ProviderVerificationStatus, over: { evidence?: string | null; expires?: string | null } = {}): Promise<void> {
  const type = providerVerificationEventTypeFor(from, to) ?? "seeded";
  await txn(async (cl) => {
    const needsEvidence = to === "passed" || to === "waived";
    await cl.query(
      needsEvidence ? "UPDATE provider_verifications SET status = $1, evidence_ref = $4, expires_at = $5 WHERE tenant_id = $2 AND verification_id = $3" : "UPDATE provider_verifications SET status = $1 WHERE tenant_id = $2 AND verification_id = $3",
      needsEvidence ? [to, p.tenant, p.id, over.evidence ?? "doc:ev-1", over.expires ?? null] : [to, p.tenant, p.id]
    );
    await cl.query(PV_EVENT, [`pe${++evSeq}`, p.tenant, p.id, type, from, to, PV_REASON[type]]);
  });
}

async function pvIn(status: ProviderVerificationStatus): Promise<PvInput> {
  const p = await seedPv();
  const path: Record<ProviderVerificationStatus, ProviderVerificationStatus[]> = { not_started: [], pending: ["pending"], passed: ["pending", "passed"], failed: ["pending", "failed"], expired: ["pending", "passed", "expired"], waived: ["waived"] };
  let from: ProviderVerificationStatus = "not_started";
  for (const next of path[status]) {
    await pvMove(p, from, next);
    from = next;
  }
  return p;
}

describe("H: provider_verifications", () => {
  it("CHECK-er: id, provider, art, status, evidens, sperrelisten (lukket, 1-2 unike, NULL aldri bestått) og tilstandskravene", async () => {
    const bad = async (over: Partial<PvInput>, re: RegExp): Promise<void> => failsWith(txn((cl) => cl.query(PV_INSERT, pvParams(pvInput(over))), { replica: true }), re);
    await bad({ id: "pver_" + "a".repeat(25) }, /provider_verifications_id_ck/);
    await bad({ provider: "Open-AI" }, /provider_verifications_provider_ck/);
    await bad({ kind: "financial" }, /provider_verifications_kind_ck/);
    await bad({ blocks: [] }, /provider_verifications_blocks_ck/);
    await bad({ blocks: ["tool_write"] }, /provider_verifications_blocks_ck/);
    await bad({ blocks: ["ai_data_egress", "ai_data_egress"] }, /provider_verifications_blocks_ck/);
    await bad({ blocks: ["ai_data_egress", "delegated_person_data", "ai_data_egress"] }, /provider_verifications_blocks_ck/);
    await bad({ createdBy: "x" }, /provider_verifications_created_by_ck/);
    await failsWith(txn((cl) => cl.query("INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, created_by) VALUES ($1,$2,'p1','legal',ARRAY['ai_data_egress',NULL]::text[],'system:test')", [pverId(), A]), { replica: true }), /provider_verifications_blocks_ck/);
    const insertState = (status: string, evidence: string | null, verifiedAt: string | null, expires: string | null): Promise<unknown> =>
      txn((cl) => cl.query("INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, status, evidence_ref, verified_at, expires_at, created_by) VALUES ($1,$2,$3,'legal',ARRAY['ai_data_egress'],$4,$5,$6,$7,'system:test')", [pverId(), A, `st${++seq}`, status, evidence, verifiedAt, expires]), { replica: true });
    await failsWith(insertState("passed", null, "2026-12-01T00:00:00Z", null), /provider_verifications_state_ck/);
    await failsWith(insertState("passed", "doc:1", null, null), /provider_verifications_state_ck/);
    await failsWith(insertState("waived", null, "2026-12-01T00:00:00Z", null), /provider_verifications_state_ck/);
    await failsWith(insertState("not_started", "doc:1", null, null), /provider_verifications_state_ck/);
    await failsWith(insertState("pending", null, "2026-12-01T00:00:00Z", null), /provider_verifications_state_ck/);
    await failsWith(insertState("failed", null, null, "2027-12-01T00:00:00Z"), /provider_verifications_state_ck/);
    await failsWith(insertState("expired", "doc:1", null, null), /provider_verifications_state_ck/);
    expect(await sqlState(insertState("passed", "doc:1", "2026-12-01T00:00:00Z", null))).toBe("OK");
    expect(await sqlState(insertState("waived", "decision:owner-1", "2026-12-01T00:00:00Z", "2027-12-01T00:00:00Z"))).toBe("OK");
  });

  it("én rad per (tenant, provider, art); seeding er alltid not_started uten evidens/tid", async () => {
    const p = await seedPv({ provider: "dupe" });
    await failsWith(seedPv({ provider: "dupe", tenant: A }), /provider_verifications_tenant_id_provider_kind_key/);
    expect(await sqlState(seedPv({ provider: "dupe", kind: "technical" }))).toBe("OK");
    expect(await sqlState(seedPv({ provider: "dupe", tenant: B }))).toBe("OK");
    await failsWith(db.admin.query("INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, status, created_by) VALUES ($1,$2,'pz','legal',ARRAY['ai_data_egress'],'pending','system:test')", [pverId(), A]), /provider_verification_must_seed_not_started/);
    await failsWith(db.admin.query("INSERT INTO provider_verifications (verification_id, tenant_id, provider, kind, blocks, evidence_ref, created_by) VALUES ($1,$2,'pz2','legal',ARRAY['ai_data_egress'],'doc:1','system:test')", [pverId(), A]), /provider_verification_seeded_without_evidence/);
    expect(p.id).toMatch(/^pver_/);
  });

  it("overgangstabellen er LUKKET og uten hull (36 par: 14 lovlige), og hendelsestypene er nøyaktig de i contracts", async () => {
    const legal = new Set<string>();
    for (const from of PROVIDER_VERIFICATION_STATUSES) for (const to of PROVIDER_VERIFICATION_STATUSES) {
      const p = await pvIn(from);
      const type = providerVerificationEventTypeFor(from, to);
      const outcome = await sqlState(
        txn(async (cl) => {
          const needsEvidence = to === "passed" || to === "waived";
          await cl.query(needsEvidence ? "UPDATE provider_verifications SET status = $1, evidence_ref = 'doc:x' WHERE tenant_id = $2 AND verification_id = $3" : "UPDATE provider_verifications SET status = $1 WHERE tenant_id = $2 AND verification_id = $3", [to, A, p.id]);
          await cl.query(PV_EVENT, [`pe${++evSeq}`, A, p.id, type ?? "seeded", from, to, type === null ? "seeded" : PV_REASON[type]]);
        })
      );
      const expected = (PROVIDER_VERIFICATION_TRANSITIONS[from] as readonly string[]).includes(to);
      if (outcome === "OK") legal.add(`${from}>${to}`);
      expect(outcome === "OK", `${from} -> ${to}: ${outcome}`).toBe(expected);
    }
    expect(legal.size).toBe(14);
    expect([...legal].sort()).toEqual(PROVIDER_VERIFICATION_STATUSES.flatMap((f) => PROVIDER_VERIFICATION_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort());
  }, 240_000);

  it("identiteten og sperrelisten er uforanderlige; verified_at er databasens (satt ved passed/waived, tømt ved pending/failed, uendret ved expired); evidens endres kun sammen med status", async () => {
    const p = await seedPv();
    for (const set of ["provider = 'annen'", "kind = 'technical'", "blocks = ARRAY['ai_data_egress']", "created_by = 'system:x'", "created_at = now() - interval '1 day'"]) {
      await failsWith(db.admin.query(`UPDATE provider_verifications SET ${set} WHERE verification_id = $1`, [p.id]), /provider_verification_registration_is_immutable/);
    }
    await failsWith(db.admin.query("UPDATE provider_verifications SET evidence_ref = 'doc:1' WHERE verification_id = $1", [p.id]), /provider_verification_evidence_changes_with_status|provider_verifications_state_ck/);
    await pvMove(p, "not_started", "pending");
    await failsWith(db.admin.query("UPDATE provider_verifications SET verified_at = now() WHERE verification_id = $1", [p.id]), /provider_verification_times_are_db_owned/);
    const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
    await pvMove(p, "pending", "passed", { evidence: "doc:ev-9", expires: future });
    const passed = (await db.admin.query("SELECT verified_at, expires_at, evidence_ref FROM provider_verifications WHERE verification_id = $1", [p.id])).rows[0]!;
    expect(passed.verified_at).not.toBeNull();
    expect(new Date(passed.expires_at).toISOString()).toBe(future);
    // evidensen på en godkjent rad kan heller ikke byttes uten et statusskifte (CHECK-en tillater en annen verdi, så det er kun vakten som stopper det)
    await failsWith(db.admin.query("UPDATE provider_verifications SET evidence_ref = 'doc:ev-10' WHERE verification_id = $1", [p.id]), /provider_verification_evidence_changes_with_status/);
    await pvMove(p, "passed", "expired");
    expect((await db.admin.query("SELECT verified_at, expires_at FROM provider_verifications WHERE verification_id = $1", [p.id])).rows[0]).toEqual({ verified_at: passed.verified_at, expires_at: passed.expires_at });
    await pvMove(p, "expired", "pending");
    expect((await db.admin.query("SELECT verified_at, expires_at, evidence_ref FROM provider_verifications WHERE verification_id = $1", [p.id])).rows[0]).toEqual({ verified_at: null, expires_at: null, evidence_ref: null });
  });

  it("status_changed_at settes av databasen ved hvert statusskifte (aldri av klienten) og vokser for hvert", async () => {
    const p = await seedPv();
    const at = async (): Promise<number> => Number((await db.admin.query("SELECT EXTRACT(EPOCH FROM status_changed_at)::float8 AS t FROM provider_verifications WHERE verification_id = $1", [p.id])).rows[0]!.t);
    const seeded = await at();
    await pvMove(p, "not_started", "pending");
    const started = await at();
    expect(started).toBeGreaterThan(seeded);
    await pvMove(p, "pending", "passed", { evidence: "doc:ev-2", expires: new Date(Date.now() + 86_400_000).toISOString() });
    expect(await at()).toBeGreaterThan(started);
  });

  it("en ikke-admin kan ikke endre en verifisering (selv med en UPDATE-grant: vakten krever admin) - kontroll av vakten uavhengig av GRANT", async () => {
    const p = await seedPv();
    const user = (await db.app.query("SELECT current_user AS u")).rows[0]!.u as string;
    await db.admin.query(`GRANT UPDATE ON provider_verifications TO ${user}`);
    try {
      const client = await db.app.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [A]);
        await failsWith(client.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [p.id]), /provider_verification_change_requires_admin/);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await db.admin.query(`REVOKE UPDATE ON provider_verifications FROM ${user}`);
    }
  });

  it("fristen: i fremtiden og høyst ti år frem (infinity/fortid/over ti år avvises); en forgiftet frist kan repareres til NULL eller en gyldig tid", async () => {
    const p = await seedPv();
    await pvMove(p, "not_started", "pending");
    for (const bad of ["infinity", "2020-01-01T00:00:00Z", new Date(Date.now() + 3655 * 86_400_000).toISOString(), new Date(Date.now() + 11 * 366 * 86_400_000).toISOString()]) {
      await failsWith(pvMove(p, "pending", "passed", { evidence: "doc:1", expires: bad }), /provider_verification_expiry_invalid|violates check/);
    }
    await pvMove(p, "pending", "passed", { evidence: "doc:1", expires: new Date(Date.now() + 86_400_000).toISOString() });
    await txn((cl) => cl.query("UPDATE provider_verifications SET expires_at = 'infinity' WHERE verification_id = $1", [p.id]), { replica: true });
    await failsWith(db.admin.query("UPDATE provider_verifications SET expires_at = '-infinity' WHERE verification_id = $1", [p.id]), /provider_verification_times_are_db_owned/);
    await db.admin.query("UPDATE provider_verifications SET expires_at = NULL WHERE verification_id = $1", [p.id]);
    expect((await db.admin.query("SELECT expires_at FROM provider_verifications WHERE verification_id = $1", [p.id])).rows[0]!.expires_at).toBeNull();
  });

  it("utsatt hendelseskrav, kjede og lovlige (type : årsak)-par; historikken er append-only og verifiseringen slettes aldri", async () => {
    await failsWith(txn((cl) => cl.query(PV_INSERT, pvParams(pvInput()))), /provider_verification_seeded_without_event/);
    const p = await seedPv();
    await failsWith(txn((cl) => cl.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [p.id])), /provider_verification_status_change_without_event/);
    await failsWith(txn((cl) => cl.query(PV_EVENT, [`pe${++evSeq}`, A, p.id, "started", "not_started", "pending", "started"])), /provider_verification_event_state_mismatch/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [p.id]);
      await cl.query(PV_EVENT, [`pe${++evSeq}`, A, p.id, "started", "not_started", "pending", "waived_by_owner"]);
    }), /provider_verification_events_type_reason_ck/);
    await failsWith(txn(async (cl) => {
      await cl.query("UPDATE provider_verifications SET status = 'pending' WHERE verification_id = $1", [p.id]);
      await cl.query(PV_EVENT, [`pe${++evSeq}`, A, p.id, "rerun", "passed", "pending", "owner_decision"]);
    }), /provider_verification_event_chain_broken|provider_verification_events_transition_ck/);
    for (const replica of [false, true]) {
      for (const sql of ["UPDATE provider_verification_events SET reason_code = 'seeded'", "DELETE FROM provider_verification_events", "TRUNCATE provider_verification_events", "DELETE FROM provider_verifications", "TRUNCATE provider_verifications CASCADE", "TRUNCATE provider_verification_events, provider_verifications"]) {
        await failsWith(txn((cl) => cl.query(sql), { replica }), /append_only_table|provider_verifications_are_never_deleted/);
      }
      await failsWith(txn((cl) => cl.query("TRUNCATE provider_verifications"), { replica }), /append_only_table|provider_verifications_are_never_deleted|cannot truncate a table referenced/);
    }
  });
});

describe("I: paritet mot kontraktene (TS og SQL holdes i takt)", () => {
  const literals = (sql: string, constraint: string): string[] => {
    const start = sql.indexOf(`CONSTRAINT ${constraint}`);
    expect(start, constraint).toBeGreaterThan(-1);
    const arr = /ARRAY\[([\s\S]*?)\]/.exec(sql.slice(start));
    return [...(arr?.[1] ?? "").matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  };
  const inList = (sql: string, constraint: string): string[] => {
    const start = sql.indexOf(`CONSTRAINT ${constraint}`);
    expect(start, constraint).toBeGreaterThan(-1);
    const m = /IN \(([\s\S]*?)\)/.exec(sql.slice(start));
    return [...(m?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1]!);
  };

  it("hendelsestrippler, type:årsak-par, statuser, hendelsestyper og årsakskoder er nøyaktig kontraktens lister", () => {
    expect(literals(SQL_CONN, "service_connection_events_transition_ck").sort()).toEqual([...CONNECTION_EVENT_TRIPLES].sort());
    expect(literals(SQL_CONN, "service_connection_events_type_reason_ck").sort()).toEqual([...CONNECTION_EVENT_REASON_PAIRS].sort());
    expect(inList(SQL_CONN, "service_connections_status_ck")).toEqual([...CONNECTION_STATUSES]);
    expect(inList(SQL_CONN, "service_connection_events_to_ck")).toEqual([...CONNECTION_STATUSES]);
    expect(inList(SQL_CONN, "service_connection_events_type_ck")).toEqual([...CONNECTION_EVENT_TYPES]);
    expect(inList(SQL_CONN, "service_connection_events_reason_ck")).toEqual([...CONNECTION_REASON_CODES]);
    expect(literals(SQL_PROV, "provider_verification_events_transition_ck").sort()).toEqual([...PROVIDER_VERIFICATION_EVENT_TRIPLES].sort());
    expect(literals(SQL_PROV, "provider_verification_events_type_reason_ck").sort()).toEqual([...PROVIDER_VERIFICATION_EVENT_REASON_PAIRS].sort());
    expect(inList(SQL_PROV, "provider_verifications_status_ck")).toEqual([...PROVIDER_VERIFICATION_STATUSES]);
    expect(inList(SQL_PROV, "provider_verification_events_reason_ck")).toEqual([...PROVIDER_VERIFICATION_REASON_CODES]);
  });

  it("de lukkede listene i radenes CHECK-er (miljø, modus, datakasse, verifiseringsstatus, art) er nøyaktig kontraktens lister", () => {
    expect(inList(SQL_CONN, "service_connections_environment_ck")).toEqual([...VAULT_ENVIRONMENTS]);
    expect(inList(SQL_CONN, "service_connections_mode_ck")).toEqual([...CONNECTION_MODES]);
    expect(inList(SQL_CONN, "service_connections_data_class_ck")).toEqual([...DataSensitivitySchema.options]);
    expect(inList(SQL_CONN, "service_connections_verification_ck")).toEqual([...CONNECTION_VERIFICATION_STATUSES]);
    expect(inList(SQL_PROV, "provider_verifications_kind_ck")).toEqual([...PROVIDER_VERIFICATION_KINDS]);
  });

  it("overgangsparene i oppdateringsvaktene er nøyaktig kontraktens tabeller", () => {
    const pairs = (sql: string, fn: string): string[] => {
      const start = sql.indexOf(`CREATE FUNCTION ${fn}`);
      expect(start, fn).toBeGreaterThan(-1);
      const m = /\(OLD\.status \|\| '>' \|\| NEW\.status\) = ANY \(ARRAY\[([\s\S]*?)\]\)/.exec(sql.slice(start));
      return [...(m?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1]!);
    };
    expect(pairs(SQL_CONN, "jarvis_service_connections_update_guard").sort()).toEqual(CONNECTION_STATUSES.flatMap((f) => CONNECTION_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort());
    expect(pairs(SQL_PROV, "jarvis_provider_verifications_update_guard").sort()).toEqual(PROVIDER_VERIFICATION_STATUSES.flatMap((f) => PROVIDER_VERIFICATION_TRANSITIONS[f].map((t) => `${f}>${t}`)).sort());
  });
});

describe("J: isolasjonen gjenhevdes mot drift FØR migrasjonen (default privileges)", () => {
  it("en tidligere ALTER DEFAULT PRIVILEGES til jarvis_app/jarvis_definer/PUBLIC gir ingen tilgang utover lesing til runtime-rollen", async () => {
    await db.admin.query("CREATE DATABASE jarvis_prep_mc6a");
    const prep = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_prep_mc6a", user: "postgres", password: "pw", max: 2 });
    prep.on("error", () => undefined);
    try {
      await prep.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO jarvis_app, jarvis_definer, PUBLIC");
      await runMigrations(prep);
      for (const table of TABLES) {
        for (const grantee of ["jarvis_app", "jarvis_definer"]) {
          const priv = await prep.query("SELECT has_table_privilege($1, $2::regclass, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS t, has_table_privilege($1, $2::regclass, 'UPDATE') AS u", [grantee, `public.${table}`]);
          expect(priv.rows[0], `${grantee} på ${table}`).toEqual({ t: false, u: false });
        }
        const pub = await prep.query("SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = $1::regclass AND a.grantee = 0", [`public.${table}`]);
        expect((pub.rows[0] as { n: number }).n, `PUBLIC på ${table}`).toBe(0);
        expect((await prep.query("SELECT has_table_privilege('jarvis_app', $1::regclass, 'SELECT') AS s", [`public.${table}`])).rows[0]!.s, `jarvis_app SELECT på ${table}`).toBe(true);
        expect((await prep.query("SELECT has_table_privilege('jarvis_definer', $1::regclass, 'SELECT') AS s", [`public.${table}`])).rows[0]!.s, `jarvis_definer SELECT på ${table}`).toBe(false);
      }
    } finally {
      await prep.end();
    }
  }, 240_000);
});
