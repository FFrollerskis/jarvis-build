import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataSensitivitySchema, MemorySpaceSchema } from "@jarvis/contracts";
import { runMigrations } from "@jarvis/core";
import { assertTenantIsolation, createRuntimeLogin, DEFAULT_ISOLATION_CONTEXT, extractCatalog, markIsolationFixtureDatabase, poolRunner, stripForIsolation, type IsolationEnv } from "@jarvis/core/testing";
import {
  COMMITMENT_ACTOR_KINDS,
  COMMITMENT_CHANNELS,
  COMMITMENT_CLOSED_REASONS,
  COMMITMENT_EVENT_TYPES,
  COMMITMENT_KINDS,
  COMMITMENT_PRIORITIES,
  COMMITMENT_PROJECTION_STATES,
  COMMITMENT_PROVENANCES,
  COMMITMENT_REASON_CODES,
  COMMITMENT_SOURCE_KINDS,
  COMMITMENT_SOURCE_ROLES,
  COMMITMENT_STATES,
  COMMITMENT_SUBJECT_KINDS,
  isAllowedTransition,
  SYSTEM_COMMITMENT_IDS,
  transitionTriples,
  type CommitmentEventType,
  type CommitmentState
} from "@jarvis/commitments";
import { failureOf, inContext, seedTenants, startCommitmentsDb, type CommitmentsDb } from "./support/db.ts";

/**
 * WP-JX3a a1: migration 220 against real Postgres. The DB CHECKs equal the TS vocabulary (also over the whole from x to x type cross product), and the database itself (run by the non-superuser runtime role)
 * refuses illegal states, illegal transitions, state changes without history, edited history and cross-tenant or cross-space access.
 */
const MIGRATION = readFileSync(fileURLToPath(new URL("../../core/src/db/migrations/220_commitment_core.sql", import.meta.url)), "utf8");
const A = "jx3a-a";
const B = "jx3a-b";
const TABLES = ["commitment_items", "commitment_events", "commitment_source_links", "commitment_command_keys"] as const;

let db: CommitmentsDb;
let app: pg.Client;
let admin: pg.Client;

beforeAll(async () => {
  db = await startCommitmentsDb("jx3a-schema");
  await seedTenants(db.adminPool, [{ tenant_id: A, person_id: "p-a" }, { tenant_id: B, person_id: "p-b" }]);
  app = await db.connect("app");
  admin = await db.connect("admin");
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await db?.stop();
}, 60_000);

const constraintDef = async (name: string): Promise<string> => {
  const { rows } = await db.adminPool.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name]);
  expect(rows, name).toHaveLength(1);
  return rows[0]!.def;
};
const literalsOf = async (name: string): Promise<string[]> => [...(await constraintDef(name)).matchAll(/'([^']*)'::text/g)].map((m) => m[1] as string);
const sorted = (values: readonly string[]): string[] => [...values].sort();

const newId = (): string => SYSTEM_COMMITMENT_IDS.commitmentId();
let keys = 0;
const newKey = (): string => `k-${(keys += 1)}`;
const DIGEST = "0".repeat(64);

interface ItemOptions {
  tenant?: string;
  space?: string;
  id: string;
  title?: string;
  provenance?: string;
  confidence?: number | null;
  subjectKind?: string | null;
  subjectId?: string | null;
  state?: string;
  kind?: string;
  sensitivity?: string;
}
const insertItem = (client: pg.ClientBase, o: ItemOptions): Promise<pg.QueryResult> =>
  client.query(
    `INSERT INTO commitment_items (commitment_id, tenant_id, memory_space_id, kind, owner_person_id, subject_kind, subject_id, title, state, provenance, confidence, sensitivity, created_by_person_id)
     VALUES ($1, $2, $3, $4, 'p-a', $5, $6, $7, $8, $9, $10, $11, 'p-a')`,
    [o.id, o.tenant ?? A, o.space ?? "business", o.kind ?? "commitment", o.subjectKind ?? null, o.subjectId ?? null, o.title ?? "Oppgave", o.state ?? "pending", o.provenance ?? "explicit", o.confidence ?? null, o.sensitivity ?? "PRIVATE"]
  );

interface EventOptions {
  tenant?: string;
  space?: string;
  id: string;
  from: string | null;
  to: string;
  type: string;
  key?: string;
  actor?: string;
  person?: string | null;
  reason?: string;
}
const insertEvent = (client: pg.ClientBase, o: EventOptions): Promise<pg.QueryResult> =>
  client.query(
    `INSERT INTO commitment_events (event_id, tenant_id, commitment_id, memory_space_id, from_state, to_state, event_type, actor_kind, actor_person_id, channel, reason_code, idempotency_key, request_digest)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'system', $10, $11, $12)`,
    [SYSTEM_COMMITMENT_IDS.eventId(), o.tenant ?? A, o.id, o.space ?? "business", o.from, o.to, o.type, o.actor ?? "system", o.person ?? null, o.reason ?? "system_action", o.key ?? newKey(), DIGEST]
  );

const insertKey = (client: pg.ClientBase, id: string, key: string = newKey(), tenant = A, space = "business"): Promise<pg.QueryResult> =>
  client.query(
    `INSERT INTO commitment_command_keys (tenant_id, idempotency_key, commitment_id, memory_space_id, request_digest, outcome, state, version, actor_kind, channel)
     VALUES ($1, $2, $3, $4, $5, 'applied', 'pending', 1, 'system', 'system')`,
    [tenant, key, id, space, DIGEST]
  );

/** A committed `pending` commitment with its `created` event. */
async function create(id: string, tenant = A, space = "business"): Promise<void> {
  await inContext(app, tenant, [space], async () => {
    await insertItem(app, { id, tenant, space });
    await insertEvent(app, { id, tenant, space, from: null, to: "pending", type: "created" });
  });
}
/** A committed lawful step: the row moves and its event is written in the same transaction. */
async function move(id: string, from: CommitmentState, to: CommitmentState, type: CommitmentEventType, version: number, extra = ""): Promise<void> {
  await inContext(app, A, ["business"], async () => {
    await app.query(`UPDATE commitment_items SET state = $1, version = $2${extra} WHERE commitment_id = $3`, [to, version, id]);
    await insertEvent(app, { id, from, to, type });
  });
}
const inA = <T>(fn: () => Promise<T>): Promise<T> => inContext(app, A, ["business"], fn);

describe("migrasjonen går oppå en eksisterende base (fersk base er dekket av oppsettet)", () => {
  it("en base med alle andre migrasjoner får kun 220 når den kjøres på nytt", async () => {
    const source = fileURLToPath(new URL("../../core/src/db/migrations/", import.meta.url));
    const without = await mkdtemp(join(tmpdir(), "jx3a-migrations-"));
    for (const name of await readdir(source)) if (name !== "220_commitment_core.sql") await copyFile(join(source, name), join(without, name));
    await db.adminPool.query("CREATE DATABASE jx3a_upgrade");
    const pool = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jx3a_upgrade", user: "postgres", password: "pw" });
    pool.on("error", () => undefined);
    try {
      const first = await runMigrations(pool, without);
      expect(first.length).toBeGreaterThan(100);
      expect(first).not.toContain("220_commitment_core.sql");
      expect(await runMigrations(pool)).toEqual(["220_commitment_core.sql"]);
      const { rows } = await pool.query<{ present: boolean }>("SELECT to_regclass('commitment_items') IS NOT NULL AS present");
      expect(rows[0]?.present).toBe(true);
    } finally {
      await pool.end();
    }
  }, 240_000);
});

describe("CHECK-ene i databasen er lik TypeScript-vokabularet", () => {
  it("overgangslisten i migrasjonen er generert av tabellen (samme liste, samme rekkefølge)", () => {
    const block = /CONSTRAINT commitment_events_transition_ck CHECK \(([\s\S]*?)\]::text\[\]\)/.exec(MIGRATION)?.[1];
    expect(block).toBeDefined();
    const sql = (block as string).replace(/^\s*--.*$/gm, "");
    const list = [...sql.matchAll(/'([a-z_]*>[a-z_]+:[a-z_]+)'/g)].map((m) => m[1]);
    expect(list).toEqual(transitionTriples());
  });

  it("constraintdefinisjonen i databasen har nøyaktig de samme tripler, og hver annen lukket liste er lik TS-listen", async () => {
    const triples = (await literalsOf("commitment_events_transition_ck")).filter((v) => /^[a-z_]*>[a-z_]+:[a-z_]+$/.test(v));
    expect(sorted(triples)).toEqual(sorted(transitionTriples()));
    const lists: Array<[string, readonly string[]]> = [
      ["commitment_items_state_ck", COMMITMENT_STATES],
      ["commitment_events_from_ck", COMMITMENT_STATES],
      ["commitment_events_to_ck", COMMITMENT_STATES],
      ["commitment_events_type_ck", COMMITMENT_EVENT_TYPES],
      ["commitment_events_actor_ck", COMMITMENT_ACTOR_KINDS],
      ["commitment_events_channel_ck", COMMITMENT_CHANNELS],
      ["commitment_events_reason_ck", COMMITMENT_REASON_CODES],
      ["commitment_items_kind_ck", COMMITMENT_KINDS],
      ["commitment_items_priority_ck", COMMITMENT_PRIORITIES],
      ["commitment_items_provenance_ck", COMMITMENT_PROVENANCES],
      ["commitment_items_sensitivity_ck", DataSensitivitySchema.options],
      ["commitment_items_space_ck", MemorySpaceSchema.options],
      ["commitment_source_links_kind_ck", COMMITMENT_SOURCE_KINDS],
      ["commitment_source_links_role_ck", COMMITMENT_SOURCE_ROLES],
      ["commitment_source_links_projection_ck", COMMITMENT_PROJECTION_STATES],
      ["commitment_command_keys_state_ck", COMMITMENT_STATES],
      ["commitment_command_keys_actor_ck", COMMITMENT_ACTOR_KINDS],
      ["commitment_command_keys_channel_ck", COMMITMENT_CHANNELS],
      ["commitment_command_keys_outcome_ck", ["applied", "already_done"]]
    ];
    for (const [name, values] of lists) expect(sorted([...new Set(await literalsOf(name))]), name).toEqual(sorted(values));
    const subject = (await literalsOf("commitment_items_subject_ck")).filter((v) => /^[a-z_]+$/.test(v));
    expect(sorted(subject)).toEqual(sorted(COMMITMENT_SUBJECT_KINDS));
    const closed = [...new Set(await literalsOf("commitment_items_closed_ck"))].filter((v) => !(COMMITMENT_STATES as readonly string[]).includes(v));
    expect(sorted(closed)).toEqual(sorted([...COMMITMENT_CLOSED_REASONS.completed, ...COMMITMENT_CLOSED_REASONS.cancelled]));
  });

  it("hele kryssproduktet (tom/ni fra x ni til x tjue typer): databasen godtar nøyaktig de tripler TS godtar", async () => {
    const { rows: expr } = await db.adminPool.query<{ expr: string }>("SELECT pg_get_expr(conbin, conrelid) AS expr FROM pg_constraint WHERE conname = 'commitment_events_transition_ck'");
    const from = [null, ...COMMITMENT_STATES];
    const { rows } = await db.adminPool.query<{ key: string }>(
      `SELECT COALESCE(from_state, '') || '>' || to_state || ':' || event_type AS key
         FROM (SELECT f AS from_state, t AS to_state, e AS event_type FROM unnest($1::text[]) f, unnest($2::text[]) t, unnest($3::text[]) e) q
        WHERE ${expr[0]!.expr}`,
      [from, [...COMMITMENT_STATES], [...COMMITMENT_EVENT_TYPES]]
    );
    const byTs: string[] = [];
    for (const f of from) for (const t of COMMITMENT_STATES) for (const e of COMMITMENT_EVENT_TYPES) if (isAllowedTransition(f, t, e)) byTs.push(`${f ?? ""}>${t}:${e}`);
    expect(sorted(rows.map((r) => r.key))).toEqual(sorted(byTs));
    expect(byTs.length).toBe(transitionTriples().length);
    expect(from.length * COMMITMENT_STATES.length * COMMITMENT_EVENT_TYPES.length).toBe(1800);
  });
});

describe("databasen håndhever historikken (runtime-rollen)", () => {
  it("opprettelse uten hendelse avvises ved commit; med hendelse går den", async () => {
    const without = newId();
    expect(await failureOf(() => inA(() => insertItem(app, { id: without })))).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_created_without_event") });
    const id = newId();
    expect(await failureOf(() => create(id))).toBeNull();
    const { rows } = await db.adminPool.query("SELECT state, version FROM commitment_items WHERE commitment_id = $1", [id]);
    expect(rows).toEqual([{ state: "pending", version: 1 }]);
  });

  it("tilstandsskifte uten hendelse, og versjonsøkning uten hendelse, avvises ved commit", async () => {
    const id = newId();
    await create(id);
    const silent = await failureOf(() => inA(() => app.query("UPDATE commitment_items SET state = 'scheduled', version = 2 WHERE commitment_id = $1", [id])));
    expect(silent).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_state_change_without_event") });
    const bump = await failureOf(() => inA(() => app.query("UPDATE commitment_items SET version = 2 WHERE commitment_id = $1", [id])));
    expect(bump).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_history_out_of_step") });
    await move(id, "pending", "scheduled", "scheduled", 2);
  });

  it("en hendelse uten versjonsøkning avvises (historikk og tilstand kan ikke skille lag)", async () => {
    const id = newId();
    await create(id);
    const extra = await failureOf(() => inA(() => insertEvent(app, { id, from: "pending", to: "pending", type: "conflict_recorded" })));
    expect(extra).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_history_out_of_step") });
  });

  it("endring av forfall eller utsettelse krever ny versjon; versjonen øker bare med 1", async () => {
    const id = newId();
    await create(id);
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_items SET due_at = now() WHERE commitment_id = $1", [id])))).toMatchObject({ message: expect.stringContaining("commitment_change_requires_new_version") });
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_items SET version = 3 WHERE commitment_id = $1", [id])))).toMatchObject({ message: expect.stringContaining("commitment_version_must_advance_by_one") });
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_items SET version = 0 WHERE commitment_id = $1", [id])))).toMatchObject({ code: "23514" });
  });

  it("hendelsen må beskrive den faktiske tilstanden og kjede seg på forrige", async () => {
    const id = newId();
    await create(id);
    const mismatch = await failureOf(() => inA(() => insertEvent(app, { id, from: "pending", to: "scheduled", type: "scheduled" })));
    expect(mismatch).toMatchObject({ message: expect.stringContaining("commitment_event_state_mismatch") });
    const broken = await failureOf(() => inA(async () => {
      await app.query("UPDATE commitment_items SET state = 'scheduled', version = 2 WHERE commitment_id = $1", [id]);
      await insertEvent(app, { id, from: "triggered", to: "scheduled", type: "rescheduled" });
    }));
    expect(broken).toMatchObject({ message: expect.stringContaining("commitment_event_chain_broken") });
  });

  it("en ulovlig overgang avvises av CHECK-en selv om rad og kjede stemmer; en lovlig går", async () => {
    const id = newId();
    await create(id);
    const illegal = await failureOf(() => inA(async () => {
      await app.query("UPDATE commitment_items SET state = 'triggered', version = 2 WHERE commitment_id = $1", [id]);
      await insertEvent(app, { id, from: "pending", to: "triggered", type: "triggered" });
    }));
    expect(illegal).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_events_transition_ck") });
    await move(id, "pending", "scheduled", "scheduled", 2);
    await move(id, "scheduled", "triggered", "triggered", 3);
    await move(id, "triggered", "delivered", "delivered", 4);
    await move(id, "delivered", "acknowledged", "acknowledged", 5);
  });

  it("identiteten er uforanderlig, også eieren (den styrer hvem en personsletting treffer): runtime-rollen mangler rettigheten, og triggeren nekter også en forbindelse som har den", async () => {
    const id = newId();
    await create(id);
    for (const change of ["memory_space_id = 'personal'", "kind = 'standalone_reminder'", "owner_person_id = 'p-b'", "created_by_person_id = 'p-b'", "created_at = now() - interval '1 day'", "task_id = 't-9'", "session_id = 's-9'"]) {
      const denied = await failureOf(() => inContext(app, A, ["business", "personal"], () => app.query(`UPDATE commitment_items SET ${change} WHERE commitment_id = $1`, [id])));
      expect(denied?.code, change).toBe("42501");
      const failed = await failureOf(() => admin.query(`UPDATE commitment_items SET ${change} WHERE commitment_id = $1`, [id]));
      expect(failed?.message, change).toContain("commitment_identity_is_immutable");
    }
  });

  it("runtime-rollen kan bare oppdatere forløpsfeltene: tittel, sensitivitet og annet innhold har ingen hendelse og kan derfor ikke endres uten historikk (kolonnegrant)", async () => {
    const id = newId();
    await create(id);
    for (const change of ["title = 'Omskrevet'", "sensitivity = 'PUBLIC_OR_LOW_SENSITIVITY'", "priority = 'high'", "subject_kind = 'project', subject_id = 'x-1'", "provenance = 'ai_assisted', confidence = 0.1", "updated_at = now()"]) {
      const failed = await failureOf(() => inA(() => app.query(`UPDATE commitment_items SET ${change} WHERE commitment_id = $1`, [id])));
      expect(failed?.code, change).toBe("42501");
    }
    const { rows } = await db.adminPool.query<{ attname: string }>(
      "SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'commitment_items'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('jarvis_app', a.attrelid, a.attnum, 'UPDATE') ORDER BY 1"
    );
    expect(rows.map((r) => r.attname)).toEqual(["closed_reason", "due_at", "snoozed_until", "state", "version"]);
  });

  it("terminal forpliktelse: closed_at settes av databasen, ingenting annet enn historikk kan endres, ingen gjenåpning", async () => {
    const id = newId();
    await create(id);
    await move(id, "pending", "completed", "completed", 2, ", closed_reason = 'owner_completed'");
    const { rows } = await db.adminPool.query<{ closed_at: Date | null }>("SELECT closed_at FROM commitment_items WHERE commitment_id = $1", [id]);
    expect(rows[0]?.closed_at).toBeInstanceOf(Date);
    // The trigger refuses every change, also for a connection that holds the privilege; the runtime role meets it on the columns it may write at all.
    for (const change of ["title = 'Endret'", "state = 'pending', closed_reason = NULL, closed_at = NULL", "priority = 'high'", "closed_reason = 'source_completed'", "due_at = now()", "subject_kind = 'project', subject_id = 'x-1'"]) {
      const failed = await failureOf(() => admin.query(`UPDATE commitment_items SET ${change}, version = 3 WHERE commitment_id = $1`, [id]));
      expect(failed?.message, change).toContain("commitment_is_terminal");
    }
    for (const change of ["state = 'pending', closed_reason = NULL", "closed_reason = 'source_completed'", "due_at = now()"]) {
      const failed = await failureOf(() => inA(() => app.query(`UPDATE commitment_items SET ${change}, version = 3 WHERE commitment_id = $1`, [id])));
      expect(failed?.message, change).toContain("commitment_is_terminal");
    }
    // History may still be added to a closed commitment.
    await inA(async () => {
      await app.query("UPDATE commitment_items SET version = 3 WHERE commitment_id = $1", [id]);
      await insertEvent(app, { id, from: "completed", to: "completed", type: "source_linked" });
    });
    const open = newId();
    await create(open);
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_items SET closed_at = now() WHERE commitment_id = $1", [open])))).toMatchObject({ code: "42501" });
    expect(await failureOf(() => admin.query("UPDATE commitment_items SET closed_at = now() WHERE commitment_id = $1", [open]))).toMatchObject({ message: expect.stringContaining("commitment_closed_at_is_db_owned") });
  });

  it("opprettes alltid som pending med versjon 1", async () => {
    const failed = await failureOf(() => inA(() => insertItem(app, { id: newId(), state: "scheduled" })));
    expect(failed).toMatchObject({ message: expect.stringContaining("commitment_must_be_created_pending") });
  });

  it("hendelser og nøkler er append-only: UPDATE nektes (grant og trigger), DELETE og TRUNCATE også utenfor erasure", async () => {
    const id = newId();
    await create(id);
    await inA(() => insertKey(app, id));
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_command_keys SET outcome = 'already_done' WHERE commitment_id = $1", [id])))).toMatchObject({ code: "42501" });
    expect(await failureOf(() => admin.query("UPDATE commitment_command_keys SET outcome = 'already_done' WHERE commitment_id = $1", [id]))).toMatchObject({ message: expect.stringContaining("commitment_change_forbidden") });
    expect(await failureOf(() => inA(() => app.query("UPDATE commitment_events SET reason_code = 'owner_request' WHERE commitment_id = $1", [id])))).toMatchObject({ code: "42501" });
    expect(await failureOf(() => admin.query("UPDATE commitment_events SET reason_code = 'owner_request' WHERE commitment_id = $1", [id]))).toMatchObject({ message: expect.stringContaining("commitment_change_forbidden") });
    for (const table of TABLES) {
      expect(await failureOf(() => admin.query(`TRUNCATE ${table} CASCADE`)), table).toMatchObject({ message: expect.stringContaining("commitment_change_forbidden") });
      expect(await failureOf(() => inA(() => app.query(`TRUNCATE ${table}`))), table).toMatchObject({ code: "42501" });
    }
    for (const table of ["commitment_command_keys", "commitment_events", "commitment_items"]) {
      expect(await failureOf(() => inA(() => app.query(`DELETE FROM ${table} WHERE commitment_id = $1`, [id]))), table).toMatchObject({ message: expect.stringContaining("commitment_delete_forbidden") });
      expect(await failureOf(() => admin.query(`DELETE FROM ${table} WHERE commitment_id = $1`, [id])), table).toMatchObject({ message: expect.stringContaining("commitment_delete_forbidden") });
    }
  });

  it("erasure-transaksjonen kan slette lenker, nøkler, hendelser og forpliktelsen (barn først)", async () => {
    const id = newId();
    await create(id);
    await inA(() => insertKey(app, id));
    await inA(async () => {
      await app.query("INSERT INTO commitment_source_links (link_id, tenant_id, commitment_id, memory_space_id, source_kind, source_id, role) VALUES ($1, $2, $3, 'business', 'business_followup', 'biz-fu-erasure', 'state_source')", [
        SYSTEM_COMMITMENT_IDS.eventId().replace("cme_", "cml_"), A, id
      ]);
    });
    expect(await failureOf(() => inA(() => app.query("DELETE FROM commitment_source_links WHERE commitment_id = $1", [id])))).toMatchObject({ message: expect.stringContaining("commitment_delete_forbidden") });
    await inA(async () => {
      await app.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      for (const table of ["commitment_source_links", "commitment_command_keys", "commitment_events", "commitment_items"]) {
        const r = await app.query(`DELETE FROM ${table} WHERE commitment_id = $1`, [id]);
        expect(r.rowCount, table).toBe(1);
      }
    });
  });

  it("kildelenker: bare projeksjonsfeltene kan oppdateres; en lenke kan aldri pekes om (kolonnegrant)", async () => {
    const id = newId();
    const other = newId();
    await create(id);
    await create(other);
    const linkId = SYSTEM_COMMITMENT_IDS.eventId().replace("cme_", "cml_");
    await inA(() => app.query("INSERT INTO commitment_source_links (link_id, tenant_id, commitment_id, memory_space_id, source_kind, source_id, role) VALUES ($1, $2, $3, 'business', 'business_followup', 'fu-repoint', 'state_source')", [linkId, A, id]));
    for (const change of [`commitment_id = '${other}'`, "source_id = 'fu-andre'", "source_kind = 'manual'", "role = 'provenance'", "memory_space_id = 'personal'", `tenant_id = '${B}'`, "link_id = link_id", "created_at = now()"]) {
      const failed = await failureOf(() => inContext(app, A, ["business", "personal"], () => app.query(`UPDATE commitment_source_links SET ${change} WHERE link_id = $1`, [linkId])));
      expect(failed?.code, change).toBe("42501");
    }
    await inA(() => app.query("UPDATE commitment_source_links SET projection_state = 'writeback_pending', last_seen_status = 'open', last_seen_at = now(), updated_at = now() WHERE link_id = $1", [linkId]));
    const { rows } = await db.adminPool.query("SELECT commitment_id, source_id, role, projection_state, last_seen_status FROM commitment_source_links WHERE link_id = $1", [linkId]);
    expect(rows).toEqual([{ commitment_id: id, source_id: "fu-repoint", role: "state_source", projection_state: "writeback_pending", last_seen_status: "open" }]);
  });

  it("en endring kan ikke smyges forbi konsistenskontrollen ved å bytte rom eller tenant før commit", async () => {
    const id = newId();
    await create(id);
    for (const [setting, value] of [["jarvis.memory_spaces", "personal"], ["jarvis.tenant_id", B]] as const) {
      const hidden = async (change: () => Promise<unknown>): Promise<void> => {
        const failed = await failureOf(() => inA(async () => {
          await change();
          await app.query("SELECT set_config($1, $2, true)", [setting, value]);
        }));
        expect(failed, setting).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_not_visible_at_commit") });
      };
      // A due date without a history row (items trigger), and a history row without a version step (events trigger).
      await hidden(() => app.query("UPDATE commitment_items SET due_at = now(), version = 2 WHERE commitment_id = $1", [id]));
      await hidden(() => insertEvent(app, { id, from: "pending", to: "pending", type: "conflict_recorded" }));
    }
    const { rows } = await db.adminPool.query("SELECT version, due_at, (SELECT count(*)::int FROM commitment_events e WHERE e.commitment_id = i.commitment_id) AS events FROM commitment_items i WHERE commitment_id = $1", [id]);
    expect(rows).toEqual([{ version: 1, due_at: null, events: 1 }]);
  });

  it("en slettetransaksjon kan endre og så slette samme forpliktelse (raden er borte ved commit, og det er ventet)", async () => {
    const id = newId();
    await create(id);
    await inA(async () => {
      await app.query("UPDATE commitment_items SET due_at = now(), version = 2 WHERE commitment_id = $1", [id]);
      await insertEvent(app, { id, from: "pending", to: "pending", type: "source_rescheduled" });
      await app.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      await app.query("DELETE FROM commitment_events WHERE commitment_id = $1", [id]);
      await app.query("DELETE FROM commitment_items WHERE commitment_id = $1", [id]);
    });
    const { rows } = await db.adminPool.query("SELECT count(*)::int AS n FROM commitment_items WHERE commitment_id = $1", [id]);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

describe("feltregler (CHECK)", () => {
  const rejected = async (o: Partial<ItemOptions>, constraint: string): Promise<void> => {
    const failed = await failureOf(() => inA(() => insertItem(app, { id: newId(), ...o })));
    expect(failed, JSON.stringify(o).slice(0, 80)).toMatchObject({ code: "23514", message: expect.stringContaining(constraint) });
  };

  it("tittel 1..300 og ikke blank; konfidens 0..1 og påkrevd for ikke-eksplisitt; subjekt komplett; kjente verdier", async () => {
    await rejected({ title: "" }, "commitment_items_title_ck");
    await rejected({ title: " \t\n " }, "commitment_items_title_ck");
    await rejected({ title: "x".repeat(301) }, "commitment_items_title_ck");
    await rejected({ confidence: 1.5 }, "commitment_items_confidence_ck");
    await rejected({ confidence: -0.1 }, "commitment_items_confidence_ck");
    await rejected({ confidence: Number.NaN }, "commitment_items_confidence_ck");
    await rejected({ provenance: "ai_assisted" }, "commitment_items_confidence_ck");
    await rejected({ provenance: "deterministic" }, "commitment_items_confidence_ck");
    await rejected({ subjectKind: "project" }, "commitment_items_subject_ck");
    await rejected({ subjectId: "x-1" }, "commitment_items_subject_ck");
    await rejected({ subjectKind: "robot", subjectId: "x-1" }, "commitment_items_subject_ck");
    await rejected({ kind: "todo" }, "commitment_items_kind_ck");
    await rejected({ sensitivity: "normal" }, "commitment_items_sensitivity_ck");
    await rejected({ id: "cmt_UPPERCASE" }, "commitment_items_id_ck");
    const ok = newId();
    await inA(async () => {
      await insertItem(app, { id: ok, title: "x".repeat(300), provenance: "ai_assisted", confidence: 0, subjectKind: "project", subjectId: "x-1" });
      await insertEvent(app, { id: ok, from: null, to: "pending", type: "created" });
    });
  });

  it("utsettelse og lukking: snoozed krever tidspunkt, terminal krever grunn av riktig slag", async () => {
    const id = newId();
    await create(id);
    await move(id, "pending", "scheduled", "scheduled", 2);
    const noUntil = await failureOf(() => move(id, "scheduled", "snoozed", "snoozed", 3));
    expect(noUntil).toMatchObject({ message: expect.stringContaining("commitment_items_snooze_ck") });
    const untilWithoutSnooze = await failureOf(() => inA(() => app.query("UPDATE commitment_items SET snoozed_until = now(), version = 3 WHERE commitment_id = $1", [id])));
    expect(untilWithoutSnooze).toMatchObject({ message: expect.stringContaining("commitment_items_snooze_ck") });
    const noReason = await failureOf(() => move(id, "scheduled", "completed", "completed", 3));
    expect(noReason).toMatchObject({ message: expect.stringContaining("commitment_items_closed_ck") });
    const wrongKind = await failureOf(() => move(id, "scheduled", "completed", "completed", 3, ", closed_reason = 'owner_cancelled'"));
    expect(wrongKind).toMatchObject({ message: expect.stringContaining("commitment_items_closed_ck") });
    const openWithReason = await failureOf(() => inA(() => app.query("UPDATE commitment_items SET closed_reason = 'duplicate' WHERE commitment_id = $1", [id])));
    expect(openWithReason).toMatchObject({ message: expect.stringContaining("commitment_items_closed_ck") });
    await move(id, "scheduled", "snoozed", "snoozed", 3, ", snoozed_until = now() + interval '1 hour'");
  });

  it("lenker: minne er aldri tilstandskilde, høyst en tilstandskilde per forpliktelse, en kilde høyst en gang", async () => {
    const first = newId();
    const second = newId();
    await create(first);
    await create(second);
    const link = (commitmentId: string, kind: string, sourceId: string, role: string): Promise<pg.QueryResult> =>
      app.query("INSERT INTO commitment_source_links (link_id, tenant_id, commitment_id, memory_space_id, source_kind, source_id, role) VALUES ($1, $2, $3, 'business', $4, $5, $6)", [
        SYSTEM_COMMITMENT_IDS.eventId().replace("cme_", "cml_"), A, commitmentId, kind, sourceId, role
      ]);
    expect(await failureOf(() => inA(() => link(first, "memory_item", "m-1", "state_source")))).toMatchObject({ message: expect.stringContaining("commitment_source_links_memory_ck") });
    await inA(() => link(first, "business_open_loop", "loop-1", "state_source"));
    expect(await failureOf(() => inA(() => link(first, "business_followup", "fu-2", "state_source")))).toMatchObject({ code: "23505", message: expect.stringContaining("commitment_source_links_one_state_source") });
    await inA(() => link(first, "memory_item", "m-1", "provenance"));
    expect(await failureOf(() => inA(() => link(second, "business_open_loop", "loop-1", "provenance")))).toMatchObject({ code: "23505", message: expect.stringContaining("commitment_source_links_source_key") });
  });

  it("idempotensnøkkelen er unik per tenant (ikke globalt)", async () => {
    const id = newId();
    await create(id);
    const other = newId();
    await create(other, B);
    const step = (tenant: string, commitmentId: string): Promise<void> =>
      inContext(app, tenant, ["business"], async () => {
        await app.query("UPDATE commitment_items SET version = 2 WHERE commitment_id = $1", [commitmentId]);
        await insertEvent(app, { id: commitmentId, tenant, from: "pending", to: "pending", type: "conflict_recorded", key: "samme-nokkel" });
      });
    await step(A, id);
    await step(B, other);
    const again = newId();
    await create(again);
    expect(await failureOf(() => step(A, again))).toMatchObject({ code: "23505", message: expect.stringContaining("commitment_events_idempotency_key") });
  });
});

describe("RLS: tenant og memory space", () => {
  it("B ser ingenting av A, ingen kontekst ser ingenting, og romregelen er restriktiv", async () => {
    const id = newId();
    await create(id);
    await inA(() => insertKey(app, id));
    const count = async (tenant: string | null, spaces: string[] | null, table: string): Promise<number> =>
      inContext(app, tenant, spaces, async () => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE commitment_id = $1`, [id])).rows[0]!.n);
    for (const table of ["commitment_items", "commitment_events", "commitment_command_keys"]) {
      expect(await count(A, ["business"], table), table).toBe(1);
      expect(await count(B, ["business"], table), table).toBe(0);
      expect(await count(A, ["personal"], table), table).toBe(0);
      expect(await count(A, null, table), table).toBe(0);
      expect(await count(null, ["business"], table), table).toBe(0);
    }
    await inContext(app, B, ["business"], async () => {
      expect((await app.query("UPDATE commitment_items SET due_at = now(), version = 2 WHERE commitment_id = $1", [id])).rowCount).toBe(0);
    });
  });

  it("WITH CHECK: ingen innsetting i en annen tenant eller et uautorisert rom", async () => {
    expect(await failureOf(() => inA(() => insertItem(app, { id: newId(), tenant: B })))).toMatchObject({ code: "42501" });
    expect(await failureOf(() => inA(() => insertItem(app, { id: newId(), space: "personal" })))).toMatchObject({ code: "42501" });
    const id = newId();
    await create(id);
    // A `created` shaped row reaches RLS (nothing of B is visible to the guard trigger); any other shape is already refused by the chain guard, with the same answer whether or not the id exists.
    expect(await failureOf(() => inA(() => insertEvent(app, { id, tenant: B, from: null, to: "pending", type: "created" })))).toMatchObject({ code: "42501" });
    for (const commitmentId of [id, newId()]) {
      const forged = await failureOf(() => inA(() => insertEvent(app, { id: commitmentId, tenant: B, from: "pending", to: "pending", type: "conflict_recorded" })));
      expect(forged).toMatchObject({ code: "23514", message: expect.stringContaining("commitment_event_chain_broken") });
    }
    expect(
      await failureOf(() => inA(() => app.query("INSERT INTO commitment_source_links (link_id, tenant_id, commitment_id, memory_space_id, source_kind, source_id, role) VALUES ($1, $2, $3, 'personal', 'manual', 'm-9', 'provenance')", [
        SYSTEM_COMMITMENT_IDS.eventId().replace("cme_", "cml_"), A, id
      ])))
    ).toMatchObject({ code: "42501" });
    expect(await failureOf(() => inA(() => insertKey(app, id, newKey(), B)))).toMatchObject({ code: "42501" });
    expect(await failureOf(() => inA(() => insertKey(app, id, newKey(), A, "personal")))).toMatchObject({ code: "42501" });
  });

  it("assertTenantIsolation (MC8a-harnisken) beviser A/B for alle fire tabellene", async () => {
    await admin.query("CREATE DATABASE jx3a_iso");
    const isoAdmin = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jx3a_iso", user: "postgres", password: "pw" });
    isoAdmin.on("error", () => undefined);
    await runMigrations(isoAdmin);
    await createRuntimeLogin(isoAdmin, "jx3a_iso_app", "iso-pw");
    await markIsolationFixtureDatabase(isoAdmin);
    await stripForIsolation(isoAdmin);
    const isoApp = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jx3a_iso", user: "jx3a_iso_app", password: "iso-pw" });
    isoApp.on("error", () => undefined);
    try {
      const env: IsolationEnv = { admin: isoAdmin, asRuntime: poolRunner(isoApp, DEFAULT_ISOLATION_CONTEXT.space), catalog: await extractCatalog(isoAdmin), ctx: DEFAULT_ISOLATION_CONTEXT };
      for (const table of TABLES) {
        const report = await assertTenantIsolation(env, table);
        expect(report.read, table).toBe("proven");
      }
    } finally {
      await isoApp.end();
      await isoAdmin.end();
    }
  });
});
