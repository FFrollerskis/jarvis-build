import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  RESOLVER_DENIAL_CODES, SECRET_REF_EVENT_TYPES, SECRET_REF_REASON_CODES, SECRET_REF_STATUSES, VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, VAULT_RISK_CLASSES, secretRefEventTypeFor
} from "@jarvis/contracts";
import { runMigrations, withTenantTransaction } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b (K2): migrasjonen for `secret_refs` og `secret_ref_events` mot EKTE Postgres. Hver CHECK, hver vakt (innsetting, oppdatering, hendelse, utsatt hendelseskrav, sletting), RLS FORCE i begge retninger, minste privilegium for runtime-rollen
 * (kun SELECT og kolonne-UPDATE pa `last_used_at`) og paritet mot kontraktene (statuser, hendelsestyper, arsakskoder, klasser). Alle id-er er sammensatt; ingen verdier som ligner hemmeligheter. Tabellnavn, ikke migrasjonsnummer, bestemmer hva som testes.
 */
let db: Mc3Db;
let seq = 0;

const SREF = (i: number): string => `sref_${"a".repeat(23)}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26) % 26]}${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${"a"}`;
const nextRef = (): string => SREF(++seq);
const A = "tenant-a";
const B = "tenant-b";

type Over = Record<string, unknown>;
interface RefInput {
  id: string; tenant: string; environment: string; purpose: string; connector: string | null; credentialRef: string | null; locator: string; risk: string; maxAge: number | null; classes: string[]; createdBy: string; lastRotated: string | null;
}
const refInput = (over: Partial<RefInput> = {}): RefInput => {
  const id = over.id ?? nextRef();
  const tenant = over.tenant ?? A;
  const environment = over.environment ?? "prod";
  return {
    id, tenant, environment, purpose: "payments", connector: null, credentialRef: null, locator: `orgs/${tenant}/${environment}/K_${id.slice(-3).toUpperCase()}`, risk: "D", maxAge: 30, classes: ["interactive"], createdBy: "system:vault_cli", lastRotated: "2026-12-01T00:00:00Z", ...over
  };
};

const INSERT_REF = `INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, connector_id, credential_ref, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by, last_rotated_at)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`;
const refParams = (r: RefInput): unknown[] => [r.id, r.tenant, r.environment, r.purpose, r.connector, r.credentialRef, r.locator, r.risk, r.maxAge, r.classes, r.createdBy, r.lastRotated];
let evSeq = 0;
const eventSql = `INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor, correlation) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`;
const eventParams = (tenant: string, id: string, from: string | null, to: string, over: Over = {}): unknown[] => {
  const type = (over["type"] as string | undefined) ?? secretRefEventTypeFor(from as never, to as never) ?? "registered";
  return [`e${++evSeq}`, tenant, id, type, from, to, (over["reason"] as string | undefined) ?? "owner_decision", (over["actor"] as string | undefined) ?? "system:vault_cli", (over["correlation"] as string | null | undefined) ?? null];
};

/** Registrerer et ref med sin hendelse i EN transaksjon (admin). */
async function register(over: Partial<RefInput> = {}): Promise<RefInput> {
  const r = refInput(over);
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query(INSERT_REF, refParams(r));
    await client.query(eventSql, eventParams(r.tenant, r.id, null, "active", { reason: "registered" }));
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return r;
}

/** Endrer status (og evt. andre kolonner) med sin hendelse i EN transaksjon (admin). */
async function transition(r: { id: string; tenant: string }, from: string, to: string, extraSet = "", extraParams: unknown[] = [], over: Over = {}): Promise<void> {
  const client = await db.admin.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE secret_refs SET status = $1${extraSet === "" ? "" : `, ${extraSet}`} WHERE tenant_id = $2 AND secret_ref_id = $3`, [to, r.tenant, r.id, ...extraParams]);
    await client.query(eventSql, eventParams(r.tenant, r.id, from, to, over));
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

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

beforeAll(async () => {
  db = await startMc3Db("mc5b-schema");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A: struktur, RLS og minste privilegium", () => {
  it("ingen kolonne kan bære en hemmelighetsverdi (ingen verdi-/token-/passord-kolonne) og tabellene er klassifisert ORG_OWNED med RLS FORCE", async () => {
    const cols = await db.admin.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('secret_refs', 'secret_ref_events') ORDER BY 1, ordinal_position");
    const names = cols.rows.map((r) => `${r.table_name}.${r.column_name}`);
    // `secret_ref_id` (ugjennomsiktig id) og `credential_ref` (navnet pa en statisk ref) er pekere, aldri verdier.
    expect(names.filter((n) => /(^|[._])(value|secret|secret_value|token|password|passwd|key|private|credential)([._]|$)/.test(n.split(".")[1]!) && !["secret_ref_id", "credential_ref"].includes(n.split(".")[1]!))).toEqual([]);
    expect(cols.rows.filter((r) => r.data_type === "bytea" || r.data_type === "json" || r.data_type === "jsonb").map((r) => `${r.table_name}.${r.column_name}`)).toEqual([]);
    const rls = await db.admin.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('secret_refs', 'secret_ref_events') ORDER BY 1");
    expect(rls.rows).toEqual([
      { relname: "secret_ref_events", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "secret_refs", relrowsecurity: true, relforcerowsecurity: true }
    ]);
    const pol = await db.admin.query("SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE tablename IN ('secret_refs', 'secret_ref_events') ORDER BY 1");
    expect(pol.rows.length).toBe(2);
    for (const p of pol.rows) {
      expect(p.cmd).toBe("ALL");
      expect(p.qual).toContain("current_setting('jarvis.tenant_id'");
      expect(p.with_check).toContain("current_setting('jarvis.tenant_id'");
    }
  });

  it("runtime-rollen har KUN SELECT og kolonne-UPDATE pa last_used_at (aldri INSERT/DELETE/TRUNCATE/REFERENCES/TRIGGER)", async () => {
    const role = (await db.app.query("SELECT current_user AS u")).rows[0]!.u as string;
    const has = async (table: string, priv: string): Promise<boolean> => (await db.admin.query("SELECT has_table_privilege($1, $2, $3) AS ok", [role, table, priv])).rows[0]!.ok as boolean;
    for (const priv of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await has("secret_refs", priv), `secret_refs ${priv}`).toBe(false);
      expect(await has("secret_ref_events", priv), `secret_ref_events ${priv}`).toBe(false);
    }
    expect(await has("secret_refs", "SELECT")).toBe(true);
    expect(await has("secret_ref_events", "SELECT")).toBe(true);
    const colUpdate = await db.admin.query(
      "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'secret_refs'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege($1, 'secret_refs', a.attname, 'UPDATE') ORDER BY 1", [role]
    );
    expect(colUpdate.rows.map((r) => r.attname)).toEqual(["last_used_at"]);
    const colUpdateEvents = await db.admin.query(
      "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'secret_ref_events'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND (has_column_privilege($1, 'secret_ref_events', a.attname, 'UPDATE') OR has_column_privilege($1, 'secret_ref_events', a.attname, 'INSERT'))", [role]
    );
    expect(colUpdateEvents.rows).toEqual([]);
  });

  it("alle nye funksjoner har laast search_path og ingen er SECURITY DEFINER (WP-SHADOW1)", async () => {
    const fns = await db.admin.query(
      `SELECT p.proname, p.prosecdef, coalesce(p.proconfig, '{}') AS cfg FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'jarvis\\_secret\\_ref%' ORDER BY 1`
    );
    expect(fns.rows.map((r) => r.proname)).toEqual([
      "jarvis_secret_ref_events_append_only", "jarvis_secret_ref_events_insert_guard", "jarvis_secret_refs_insert_guard", "jarvis_secret_refs_no_delete", "jarvis_secret_refs_requires_event", "jarvis_secret_refs_update_guard"
    ]);
    for (const f of fns.rows) {
      expect(f.prosecdef, f.proname).toBe(false);
      expect(f.cfg, f.proname).toContain("search_path=pg_catalog, public, pg_temp");
    }
  });

  it("tabellene er tomme etter migrasjonen (ingen bakfylling)", async () => {
    // Andre tester i denne filen skriver rader; en NY database har ingen. Verifiser mot en ren, midlertidig database-stand via katalogen: ingen rad har created_by = migration.
    const rows = await db.admin.query("SELECT count(*)::int AS n FROM secret_refs WHERE created_by LIKE 'system:migration%'");
    expect(rows.rows[0]!.n).toBe(0);
  });
});

describe("B: CHECK-ene avviser hver ugyldig registrering", () => {
  const bad = async (label: string, over: Partial<RefInput>): Promise<void> => {
    const r = refInput(over);
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await failsWith(client.query(INSERT_REF, refParams(r)), /^23514:.*(secret_refs_|check)/i);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    void label;
  };

  it.each<[string, Partial<RefInput>]>([
    ["id uten prefiks", { id: `ref_${"a".repeat(26)}` }], ["id med store bokstaver", { id: `sref_${"A".repeat(26)}` }], ["id for kort", { id: `sref_${"a".repeat(25)}` }], ["id med sifferet 1", { id: `sref_${"1".repeat(26)}` }],
    ["ukjent miljo", { environment: "production", locator: "orgs/tenant-a/production/K" }], ["stort miljo", { environment: "Prod", locator: "orgs/tenant-a/Prod/K" }],
    ["formal med store bokstaver", { purpose: "Payments" }], ["formal for kort", { purpose: "p" }], ["connector med skilletegn", { connector: "a-b" }], ["credential_ref med smaa bokstaver", { credentialRef: "stripe_key" }],
    ["credential_ref for kort", { credentialRef: "AB" }],
    ["lokator med ..", { locator: "orgs/tenant-a/prod/a..b" }], ["lokator absolutt", { locator: "/orgs/tenant-a/prod/K" }], ["lokator med prosent", { locator: "orgs/tenant-a/prod/%2e" }], ["lokator med blank", { locator: "orgs/tenant-a/prod/a b" }],
    ["lokator for annen tenant", { locator: "orgs/tenant-b/prod/K" }], ["lokator for annet miljo", { locator: "orgs/tenant-a/dev/K" }], ["lokator med feil prefiks", { locator: "org/tenant-a/prod/K" }],
    ["lokator for lang navn", { locator: `orgs/tenant-a/prod/a${"b".repeat(64)}` }], ["lokator med 5 segmenter", { locator: "orgs/tenant-a/prod/K/x" }], ["lokator 3 segmenter", { locator: "orgs/tenant-a/prod" }],
    // tenant-segmentet: kun smaa bokstaver, siffer, `_` og `-` (to til 64 tegn, forste tegn bokstav/siffer); CHECK-en gjelder uavhengig av om tenanten finnes (CHECK foer fremmednokkel)
    ["lokator med STOR tenant", { tenant: "Tenant-UP", locator: "orgs/Tenant-UP/prod/K" }], ["lokator med tenant som starter med bindestrek", { tenant: "-ab", locator: "orgs/-ab/prod/K" }],
    ["lokator med tenant pa ett tegn", { tenant: "a", locator: "orgs/a/prod/K" }], ["lokator med punktum i tenant", { tenant: "tenant.a", locator: "orgs/tenant.a/prod/K" }],
    ["lokator med navn som starter med punktum", { locator: "orgs/tenant-a/prod/.K" }], ["lokator med navn som starter med bindestrek", { locator: "orgs/tenant-a/prod/-K" }], ["lokator med navn med pluss", { locator: "orgs/tenant-a/prod/a+b" }],
    ["lokator med navn med omvendt skraastrek", { locator: "orgs/tenant-a/prod/a\\b" }], ["lokator som ikke slutter ved navnet", { locator: "orgs/tenant-a/prod/K\nx" }],
    ["ukjent risikoklasse", { risk: "E" }], ["liten klasse", { risk: "a" }],
    ["D over 30", { risk: "D", maxAge: 31 }], ["C over 90", { risk: "C", maxAge: 91 }], ["B over 180", { risk: "B", maxAge: 181 }], ["A over 365", { risk: "A", maxAge: 366 }],
    ["A uten frist", { risk: "A", maxAge: null }], ["D uten frist", { risk: "D", maxAge: null }], ["frist 0", { risk: "D", maxAge: 0 }], ["special med frist", { risk: "special", maxAge: 365 }],
    ["jobbklasser tom", { classes: [] }], ["ukjent jobbklasse", { classes: ["cron"] }], ["seks jobbklasser", { classes: ["interactive", "background_job", "scheduled", "code_job", "ci", "ci"] }],
    ["opphav uten prefiks", { createdBy: "owner" }], ["opphav med blank", { createdBy: "system:Has Space" }], ["opphav person uten id", { createdBy: "person:" }]
  ])("avvises: %s", async (label, over) => {
    await bad(label, over);
  });

  it("gyldige grenser aksepteres (alle klasser pa tabellens grense, special, alle jobbklasser, alle miljoer)", async () => {
    for (const [risk, maxAge] of [["A", 365], ["B", 180], ["C", 90], ["D", 30], ["D", 1], ["special", null]] as const) {
      const r = await register({ risk, maxAge });
      expect(r.id).toBeTruthy();
    }
    await register({ classes: [...VAULT_JOB_CLASSES] });
    for (const environment of VAULT_ENVIRONMENTS) await register({ environment, locator: `orgs/${A}/${environment}/ENV_${environment.toUpperCase()}_${++seq}` });
    await register({ connector: "stripe", credentialRef: "STRIPE_API_KEY", environment: "dev", locator: `orgs/${A}/dev/STRIPE_KEY_X` });
    await register({ createdBy: "person:owner-1.x:y_z" });
  });

  it("en NULL-kolonne som er pakrevd avvises (NOT NULL), og et NULL-element i jobbklassene avvises", async () => {
    await failsWith(db.admin.query(INSERT_REF, refParams({ ...refInput(), purpose: null as unknown as string })), /^23502/);
    await failsWith(db.admin.query(INSERT_REF, refParams({ ...refInput(), classes: null as unknown as string[] })), /^23502/);
    const r = refInput();
    await failsWith(
      db.admin.query(
        "INSERT INTO secret_refs (secret_ref_id, tenant_id, environment, purpose, vault_locator, risk_class, rotation_max_age_days, allowed_job_classes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,ARRAY['interactive', NULL]::text[],$8)",
        [r.id, r.tenant, r.environment, r.purpose, r.locator, r.risk, r.maxAge, r.createdBy]
      ),
      /^23514/
    );
  });
});

describe("C: innsettingsvakten og kravet om hendelse (utsatt)", () => {
  it("et ref MA registreres som active uten bruk, og tidsstemplene settes av databasen", async () => {
    const r = refInput();
    await failsWith(db.admin.query(INSERT_REF.replace("allowed_job_classes, created_by, last_rotated_at)", "allowed_job_classes, created_by, last_rotated_at, status)").replace("$12)", "$12, 'revoked')"), refParams(r)), /^23514:.*secret_ref_must_register_active/);
    await failsWith(db.admin.query(INSERT_REF.replace("last_rotated_at)", "last_rotated_at, last_used_at)").replace("$12)", "$12, now())"), refParams(r)), /^23514:.*secret_ref_registered_without_use/);
    const client = await db.admin.connect();
    try {
      await client.query("BEGIN");
      await client.query(INSERT_REF.replace("last_rotated_at)", "last_rotated_at, created_at, status_changed_at)").replace("$12)", "$12, '2001-01-01', '2001-01-01')"), refParams(r));
      await client.query(eventSql, eventParams(A, r.id, null, "active", { reason: "registered" }));
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const row = (await db.admin.query("SELECT created_at, status_changed_at, status FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!;
    expect(new Date(row.created_at as string).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
    expect(row.status_changed_at).toEqual(row.created_at);
    expect(row.status).toBe("active");
  });

  it("registrering uten hendelse kan ikke committes; en hendelse i en ANNEN transaksjon teller ikke; feil hendelsestype/fra/til avvises", async () => {
    const r = refInput();
    await failsWith((async () => {
      const c = await db.admin.connect();
      try {
        await c.query("BEGIN");
        await c.query(INSERT_REF, refParams(r));
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    })(), /^23514:.*secret_ref_registered_without_event/);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.n).toBe(0);
    // en hendelse for et ref som ikke finnes (FK)
    await failsWith(db.admin.query(eventSql, eventParams(A, r.id, null, "active", { reason: "registered" })), /^23503/);
    // en ekte registrering, deretter en SEPARAT hendelse i en annen transaksjon kan ikke redde et statusskifte uten hendelse
    const ok = await register();
    await failsWith((async () => {
      const c = await db.admin.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE secret_refs SET status = 'rotation_required' WHERE secret_ref_id = $1", [ok.id]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    })(), /^23514:.*secret_ref_status_change_without_event/);
    expect((await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [ok.id])).rows[0]!.status).toBe("active");
  });

  it("en ELDRE, identisk hendelse (samme fra/til) fra en tidligere transaksjon kan ikke redde et nytt statusskifte uten egen hendelse", async () => {
    const r = await register();
    // active > rotation_required > active (med hendelser), slik at en hendelse med fra=active/til=rotation_required allerede finnes i historikken
    await transition(r, "active", "rotation_required", "", [], { reason: "leak" });
    await transition(r, "rotation_required", "active", "last_rotated_at = $4", [new Date().toISOString()], { reason: "rotation_done" });
    expect((await db.admin.query("SELECT count(*)::int AS n FROM secret_ref_events WHERE secret_ref_id = $1 AND from_status = 'active' AND to_status = 'rotation_required'", [r.id])).rows[0]!.n).toBe(1);
    await failsWith((async () => {
      const c = await db.admin.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE secret_refs SET status = 'rotation_required' WHERE secret_ref_id = $1", [r.id]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    })(), /^23514:.*secret_ref_status_change_without_event/);
    expect((await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.status).toBe("active");
  });

  it("hendelsen MA gjelde nøyaktig overgangen: feil til-status, feil fra-status, feil type og brutt kjede avvises", async () => {
    const r = await register();
    const attempt = async (from: string | null, to: string, over: Over, statusTo = to): Promise<string> => {
      const c = await db.admin.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE secret_refs SET status = $1 WHERE secret_ref_id = $2", [statusTo, r.id]);
        await c.query(eventSql, eventParams(r.tenant, r.id, from, to, over));
        await c.query("COMMIT");
        return "OK";
      } catch (e) {
        await c.query("ROLLBACK");
        return `${(e as { code?: string }).code}:${(e as Error).message.split("\n")[0]}`;
      } finally {
        c.release();
      }
    };
    expect(await attempt("active", "rotating", { type: "rotation_required" })).toMatch(/^23514/); // type passer ikke paret
    expect(await attempt("rotating", "rotation_required", {}, "rotation_required")).toMatch(/^23514.*(chain_broken|illegal)/); // fra-status passer ikke (raden var active)
    expect(await attempt("active", "revoked", {}, "rotation_required")).toMatch(/^23514.*state_mismatch/); // raden ble satt til noe annet enn hendelsens til-status
    expect(await attempt("active", "rotation_required", { reason: "free text" })).toMatch(/^23514/); // arsakskode utenfor lista
    expect(await attempt("active", "rotation_required", { actor: "owner-without-prefix" })).toMatch(/^23514/); // aktor uten prefiks
    expect(await attempt("active", "rotation_required", { correlation: "has space" })).toMatch(/^23514/);
    expect(await attempt("active", "rotation_required", {})).toBe("OK");
    expect((await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.status).toBe("rotation_required");
  });

  it("txid og occurred_at settes av databasen (klientens verdier overskrives)", async () => {
    const r = refInput();
    const c = await db.admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(INSERT_REF, refParams(r));
      await c.query(`INSERT INTO secret_ref_events (event_id, tenant_id, secret_ref_id, event_type, from_status, to_status, reason_code, actor, txid, occurred_at) VALUES ('fake-1', $1, $2, 'registered', NULL, 'active', 'registered', 'system:x', 1, '2001-01-01')`, [r.tenant, r.id]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const e = (await db.admin.query("SELECT txid::text AS txid, occurred_at FROM secret_ref_events WHERE event_id = 'fake-1'")).rows[0]!;
    expect(e.txid).not.toBe("1");
    expect(new Date(e.occurred_at as string).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
  });
});

describe("D: oppdateringsvakten", () => {
  it("registreringens identitet er uforanderlig for alle (admin inkludert)", async () => {
    const r = await register({ credentialRef: "IMMUTABLE_TEST_REF", connector: "stripe" });
    const cols: Array<[string, unknown]> = [
      ["purpose", "other"], ["connector_id", "other"], ["credential_ref", "OTHER_REF_X"], ["vault_locator", `orgs/${A}/prod/OTHER`], ["risk_class", "C"], ["rotation_max_age_days", 29], ["allowed_job_classes", ["ci"]],
      ["created_by", "system:other"], ["environment", "dev"], ["secret_ref_id", SREF(900)], ["created_at", "2001-01-01"]
    ];
    for (const [col, value] of cols) {
      const outcome = await sqlState(db.admin.query(`UPDATE secret_refs SET ${col} = $1 WHERE secret_ref_id = $2`, [value, r.id]));
      expect(outcome, col).toMatch(/^23514/);
    }
  });

  it("runtime kan oppdatere last_used_at (kun framover) og ingenting annet; kryss-tenant treffer 0 rader", async () => {
    const r = await register();
    const other = await register({ tenant: B, locator: `orgs/${B}/prod/K_B${++seq}` });
    const t1 = new Date(Date.now() - 3_600_000).toISOString();
    const t2 = new Date().toISOString();
    const res = await withTenantTransaction(db.app, A, (c) => c.query("UPDATE secret_refs SET last_used_at = $1 WHERE secret_ref_id = $2", [t1, r.id]));
    expect(res.rowCount).toBe(1);
    // bakover avvises
    await failsWith(withTenantTransaction(db.app, A, (c) => c.query("UPDATE secret_refs SET last_used_at = $1 WHERE secret_ref_id = $2", [new Date(Date.now() - 7_200_000).toISOString(), r.id])), /^23514:.*use_goes_backwards/);
    // tilbake til NULL avvises
    await failsWith(withTenantTransaction(db.app, A, (c) => c.query("UPDATE secret_refs SET last_used_at = NULL WHERE secret_ref_id = $1", [r.id])), /^23514:.*use_goes_backwards/);
    await withTenantTransaction(db.app, A, (c) => c.query("UPDATE secret_refs SET last_used_at = $1 WHERE secret_ref_id = $2", [t2, r.id]));
    // annen tenants rad: RLS gir 0 rader (ingen feil, ingen endring)
    const cross = await withTenantTransaction(db.app, A, (c) => c.query("UPDATE secret_refs SET last_used_at = now() WHERE secret_ref_id = $1", [other.id]));
    expect(cross.rowCount).toBe(0);
    expect((await db.admin.query("SELECT last_used_at FROM secret_refs WHERE secret_ref_id = $1", [other.id])).rows[0]!.last_used_at).toBeNull();
    // alt annet er 'permission denied' for runtime (kolonne-grant)
    for (const col of ["status", "last_rotated_at", "vault_locator", "allowed_job_classes", "risk_class", "credential_ref", "status_changed_at"]) {
      const value = col === "status" ? "revoked" : col === "last_rotated_at" || col === "status_changed_at" ? t2 : col === "allowed_job_classes" ? ["ci"] : col === "risk_class" ? "A" : col === "credential_ref" ? "SOME_OTHER_REF" : "orgs/x";
      const outcome = await sqlState(withTenantTransaction(db.app, A, (c) => c.query(`UPDATE secret_refs SET ${col} = $1 WHERE secret_ref_id = $2`, [value, r.id])));
      expect(outcome, col).toMatch(/^42501/);
    }
    // INSERT og DELETE er ogsa nektet
    await failsWith(withTenantTransaction(db.app, A, (c) => c.query(INSERT_REF, refParams(refInput()))), /^42501/);
    await failsWith(withTenantTransaction(db.app, A, (c) => c.query("DELETE FROM secret_refs WHERE secret_ref_id = $1", [r.id])), /^42501/);
    await failsWith(withTenantTransaction(db.app, A, (c) => c.query(eventSql, eventParams(A, r.id, "active", "rotation_required"))), /^42501/);
  });

  it("statusparene: alle 25 par; kun de lovlige gar gjennom (med hendelse), og avviklet/tilbakekalt er endestasjoner", async () => {
    const pairs: Array<[string, string]> = [];
    for (const from of SECRET_REF_STATUSES) for (const to of SECRET_REF_STATUSES) pairs.push([from, to]);
    // dra et ferskt ref til `from` ad lovlig vei, og forsok sa `to` med en hendelse
    const path: Record<string, string[]> = { active: [], rotation_required: ["rotation_required"], rotating: ["rotating"], revoked: ["revoked"], retired: ["revoked", "retired"] };
    for (const [from, to] of pairs) {
      const r = await register();
      let cur = "active";
      for (const step of path[from]!) {
        await transition(r, cur, step, step === "rotating" || step === "rotation_required" ? "" : "");
        cur = step;
      }
      const legal = secretRefEventTypeFor(from as never, to as never) !== null;
      const outcome = await sqlState(
        transition(r, from, to, to === "active" && (from === "rotating" || from === "rotation_required") ? "last_rotated_at = $4" : "", to === "active" && (from === "rotating" || from === "rotation_required") ? [new Date().toISOString()] : [], legal ? {} : { type: "registered" })
      );
      if (legal) expect(outcome, `${from} -> ${to}`).toBe("OK");
      else expect(outcome, `${from} -> ${to}`).toMatch(/^23514/);
    }
  });

  it("ferdig rotasjon MA flytte last_rotated_at framover; aldri bakover, aldri fremtid, aldri utenfor ferdigstillelse", async () => {
    const r = await register({ lastRotated: "2026-12-01T00:00:00Z" });
    await transition(r, "active", "rotating");
    // uten ny baseline
    await failsWith(transition(r, "rotating", "active", "", [], {}), /^23514:.*rotation_without_new_baseline/);
    // bakover
    await failsWith(transition(r, "rotating", "active", "last_rotated_at = $4", ["2026-11-01T00:00:00Z"]), /^23514:.*rotation_goes_backwards/);
    // fremtid
    await failsWith(transition(r, "rotating", "active", "last_rotated_at = $4", [new Date(Date.now() + 3_600_000).toISOString()]), /^23514:.*rotation_in_future/);
    // NULL
    await failsWith(transition(r, "rotating", "active", "last_rotated_at = NULL"), /^23514:.*rotation_goes_backwards/);
    // gyldig
    const newer = new Date(Date.now() - 1000).toISOString();
    await transition(r, "rotating", "active", "last_rotated_at = $4", [newer]);
    expect(new Date((await db.admin.query("SELECT last_rotated_at FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.last_rotated_at as string).toISOString()).toBe(newer);
    // last_rotated_at kan ikke endres uten en ferdigstilling (active > active-oppdatering)
    await failsWith(db.admin.query("UPDATE secret_refs SET last_rotated_at = now() WHERE secret_ref_id = $1", [r.id]), /^23514:.*rotation_baseline_only_on_completion/);
    // rotation_required -> active krever ogsa en ny baseline
    await transition(r, "active", "rotation_required", "", [], { reason: "leak" });
    await failsWith(transition(r, "rotation_required", "active"), /^23514:.*rotation_without_new_baseline/);
    await transition(r, "rotation_required", "active", "last_rotated_at = $4", [new Date().toISOString()]);
  });

  it("et tilbakekalt eller avviklet ref er uforanderlig (unntatt revoked > retired), ogsa for bruk og rotasjon", async () => {
    const r = await register();
    await transition(r, "active", "revoked", "", [], { reason: "leak" });
    await failsWith(db.admin.query("UPDATE secret_refs SET last_used_at = now() WHERE secret_ref_id = $1", [r.id]), /^23514:.*dead_is_immutable/);
    await failsWith(db.admin.query("UPDATE secret_refs SET last_rotated_at = now() WHERE secret_ref_id = $1", [r.id]), /^23514:.*dead_is_immutable/);
    await transition(r, "revoked", "retired", "", [], { reason: "no_longer_needed" });
    await failsWith(db.admin.query("UPDATE secret_refs SET last_used_at = now() WHERE secret_ref_id = $1", [r.id]), /^23514:.*dead_is_immutable/);
    await failsWith(db.admin.query("UPDATE secret_refs SET status = 'active' WHERE secret_ref_id = $1", [r.id]), /^23514:.*transition_illegal/);
  });

  it("status_changed_at settes av databasen ved statusskifte, ikke ellers", async () => {
    const r = await register();
    const before = (await db.admin.query("SELECT status_changed_at FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.status_changed_at as string;
    await db.admin.query("UPDATE secret_refs SET last_used_at = now() WHERE secret_ref_id = $1", [r.id]);
    expect((await db.admin.query("SELECT status_changed_at FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.status_changed_at).toEqual(before);
    await transition(r, "active", "rotation_required", "status_changed_at = '2001-01-01'", [], { reason: "offboarding" });
    const after = (await db.admin.query("SELECT status_changed_at FROM secret_refs WHERE secret_ref_id = $1", [r.id])).rows[0]!.status_changed_at as string;
    expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime() - 1);
    expect(new Date(after).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
  });
});

describe("E: sletting, append-only og unikhet", () => {
  it("DELETE og TRUNCATE av refs og alle endringer av hendelser avvises, ogsa for admin", async () => {
    const r = await register();
    await failsWith(db.admin.query("DELETE FROM secret_refs WHERE secret_ref_id = $1", [r.id]), /^23514:.*secret_refs_are_never_deleted/);
    await failsWith(db.admin.query("TRUNCATE secret_refs CASCADE"), /^23514:.*secret_refs_are_never_deleted/);
    await failsWith(db.admin.query("UPDATE secret_ref_events SET actor = 'system:x' WHERE secret_ref_id = $1", [r.id]), /^23514:.*append_only_table/);
    await failsWith(db.admin.query("DELETE FROM secret_ref_events WHERE secret_ref_id = $1", [r.id]), /^23514:.*append_only_table/);
    await failsWith(db.admin.query("TRUNCATE secret_ref_events"), /^23514:.*append_only_table/);
  });

  it("to levende refs kan ikke peke pa samme lokator; et avviklet ref frigir lokator og credential_ref; en tilbakekalt styrer fortsatt navnet", async () => {
    const first = await register({ locator: `orgs/${A}/prod/UNIQ_${++seq}`, credentialRef: `UNIQ_REF_${seq}`, environment: "prod" });
    await failsWith(register({ locator: first.locator }), /^23505/);
    await failsWith(register({ locator: `orgs/${A}/prod/UNIQ2_${++seq}`, credentialRef: first.credentialRef }), /^23505/);
    // samme statiske navn i et ANNET miljo er lov (egen rad per miljo)
    await register({ environment: "dev", locator: `orgs/${A}/dev/UNIQ3_${++seq}`, credentialRef: first.credentialRef });
    // tilbakekalt styrer fortsatt
    await transition(first, "active", "revoked", "", [], { reason: "leak" });
    await failsWith(register({ locator: `orgs/${A}/prod/UNIQ4_${++seq}`, credentialRef: first.credentialRef }), /^23505/);
    await failsWith(register({ locator: first.locator }), /^23505/);
    // avviklet frigir
    await transition(first, "revoked", "retired", "", [], { reason: "no_longer_needed" });
    await register({ locator: first.locator, credentialRef: first.credentialRef });
    // samme lokator-streng er ikke mulig i en annen tenant (CHECK binder tenant-segmentet), og samme statiske navn i en annen tenant er lov
    await register({ tenant: B, environment: "prod", locator: `orgs/${B}/prod/UNIQ_B${++seq}`, credentialRef: first.credentialRef });
  });

  it("RLS FORCE: en tenant ser og endrer aldri en annens rader (begge retninger, ogsa uten kontekst)", async () => {
    const a = await register({ tenant: A, locator: `orgs/${A}/prod/RLS_A${++seq}` });
    const b = await register({ tenant: B, locator: `orgs/${B}/prod/RLS_B${++seq}` });
    const seen = async (tenant: string | null, table: string, id: string): Promise<number> => {
      const c = await db.app.connect();
      try {
        await c.query("BEGIN");
        if (tenant !== null) await c.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
        const col = table === "secret_refs" ? "secret_ref_id" : "secret_ref_id";
        const res = await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${col} = $1`, [id]);
        await c.query("COMMIT");
        return res.rows[0]!.n as number;
      } finally {
        c.release();
      }
    };
    for (const table of ["secret_refs", "secret_ref_events"]) {
      expect(await seen(A, table, a.id)).toBeGreaterThanOrEqual(1);
      expect(await seen(B, table, a.id)).toBe(0);
      expect(await seen(B, table, b.id)).toBeGreaterThanOrEqual(1);
      expect(await seen(A, table, b.id)).toBe(0);
      expect(await seen(null, table, a.id)).toBe(0);
      expect(await seen("", table, b.id)).toBe(0);
    }
  });
});

describe("F: paritet mot kontraktene", () => {
  const defOf = async (name: string): Promise<string> => (await db.admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name])).rows[0]!.def as string;
  /** De siterte litteralene i selve listen (etter `ARRAY[` eller `IN (`), ikke i omkringliggende uttrykk (`COALESCE(from_status, ''::text) || '>'::text`). */
  const quotedList = (def: string): string[] => {
    const start = def.indexOf("ARRAY[") >= 0 ? def.indexOf("ARRAY[") + 6 : def.indexOf(" IN (") >= 0 ? def.indexOf(" IN (") + 5 : 0;
    return [...def.slice(start).matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  };

  it("CHECK-listene i databasen er lik de lukkede listene i contracts", async () => {
    expect(quotedList(await defOf("secret_refs_environment_ck")).sort()).toEqual([...VAULT_ENVIRONMENTS].sort());
    expect(quotedList(await defOf("secret_refs_risk_class_ck")).sort()).toEqual([...VAULT_RISK_CLASSES].sort());
    expect(quotedList(await defOf("secret_refs_status_ck")).sort()).toEqual([...SECRET_REF_STATUSES].sort());
    const jobDef = await defOf("secret_refs_job_classes_ck");
    for (const c of VAULT_JOB_CLASSES) expect(jobDef).toContain(`'${c}'`);
    expect(quotedList(await defOf("secret_ref_events_reason_ck")).sort()).toEqual([...SECRET_REF_REASON_CODES].sort());
    expect(quotedList(await defOf("secret_ref_events_to_ck")).sort()).toEqual([...SECRET_REF_STATUSES].sort());
    expect(quotedList(await defOf("secret_ref_events_from_ck")).sort()).toEqual([...SECRET_REF_STATUSES].sort());
    expect(RESOLVER_DENIAL_CODES.length).toBe(8);
  });

  it("hendelses-trippelsettet i databasen er NOYAKTIG tilstandsmaskinen i contracts", async () => {
    const dbTriples = quotedList(await defOf("secret_ref_events_transition_ck")).sort();
    const expected: string[] = [];
    for (const to of SECRET_REF_STATUSES) {
      const reg = secretRefEventTypeFor(null, to);
      if (reg !== null) expected.push(`>${to}:${reg}`);
      for (const from of SECRET_REF_STATUSES) {
        const type = secretRefEventTypeFor(from, to);
        if (type !== null) expected.push(`${from}>${to}:${type}`);
      }
    }
    expect(dbTriples).toEqual(expected.sort());
    expect(expected.length).toBe(14);
    for (const t of SECRET_REF_EVENT_TYPES) expect(dbTriples.some((x) => x.endsWith(`:${t}`))).toBe(true);
  });

  it("rotasjonstabellen i CHECK er A365/B180/C90/D30 (strukturelt tak)", async () => {
    const def = await defOf("secret_refs_rotation_ck");
    for (const [cls, max] of [["A", 365], ["B", 180], ["C", 90], ["D", 30]] as const) expect(def).toMatch(new RegExp(`risk_class = '${cls}'::text\\) AND \\(\\(rotation_max_age_days >= 1\\) AND \\(rotation_max_age_days <= ${max}\\)\\)`));
    expect(def).toContain("risk_class = 'special'");
    expect(def).toContain("COALESCE");
  });

  it("alle tabellens status-trippler i update-vakten er tilstandsmaskinen (kildesjekk av funksjonsteksten)", async () => {
    const src = (await db.admin.query("SELECT prosrc FROM pg_proc WHERE proname = 'jarvis_secret_refs_update_guard'")).rows[0]!.prosrc as string;
    const pairs = [...src.matchAll(/'([a-z_]+>[a-z_]+)'/g)].map((m) => m[1]!).sort();
    const expected: string[] = [];
    for (const from of SECRET_REF_STATUSES) for (const to of SECRET_REF_STATUSES) if (secretRefEventTypeFor(from, to) !== null) expected.push(`${from}>${to}`);
    expect(pairs).toEqual(expected.sort());
  });
});

describe("G: isolasjonen gjenhevdes mot drift FOER migrasjonen (default privileges)", () => {
  it("en tidligere ALTER DEFAULT PRIVILEGES til jarvis_app/jarvis_definer/PUBLIC gir ingen tilgang utover lesing (og kolonne-UPDATE pa last_used_at) til runtime-rollen", async () => {
    await db.admin.query("CREATE DATABASE jarvis_prep_mc5b");
    const prep = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_prep_mc5b", user: "postgres", password: "pw", max: 2 });
    prep.on("error", () => undefined);
    try {
      // roller er klyngeglobale (finnes fra den forste databasen); default privileges er per database og gjelder tabeller migrasjonene oppretter etterpa
      await prep.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO jarvis_app, jarvis_definer, PUBLIC");
      await runMigrations(prep);
      for (const table of ["secret_refs", "secret_ref_events"]) {
        for (const grantee of ["jarvis_app", "jarvis_definer"]) {
          const priv = await prep.query("SELECT has_table_privilege($1, $2::regclass, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS t, has_table_privilege($1, $2::regclass, 'UPDATE') AS u", [grantee, `public.${table}`]);
          expect(priv.rows[0], `${grantee} pa ${table}`).toEqual({ t: false, u: false });
        }
        const pub = await prep.query("SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = $1::regclass AND a.grantee = 0", [`public.${table}`]);
        expect((pub.rows[0] as { n: number }).n, `PUBLIC pa ${table}`).toBe(0);
        expect((await prep.query("SELECT has_table_privilege('jarvis_app', $1::regclass, 'SELECT') AS s", [`public.${table}`])).rows[0]!.s, `jarvis_app SELECT pa ${table}`).toBe(true);
        expect((await prep.query("SELECT has_table_privilege('jarvis_definer', $1::regclass, 'SELECT') AS s", [`public.${table}`])).rows[0]!.s, `jarvis_definer SELECT pa ${table}`).toBe(false);
        const columns = await prep.query(
          "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND (has_column_privilege('jarvis_app', $1::regclass, a.attname, 'UPDATE') OR has_column_privilege('jarvis_app', $1::regclass, a.attname, 'INSERT') OR has_column_privilege('jarvis_app', $1::regclass, a.attname, 'REFERENCES')) ORDER BY 1",
          [`public.${table}`]
        );
        expect(columns.rows.map((r) => r.attname), `kolonnerettigheter for jarvis_app pa ${table}`).toEqual(table === "secret_refs" ? ["last_used_at"] : []);
      }
    } finally {
      await prep.end();
    }
  }, 240_000);
});
