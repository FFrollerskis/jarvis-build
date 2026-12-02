import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_ORG_COOLING_OFF_DAYS, ORG_LIFECYCLE_STATES } from "@jarvis/contracts";
import { createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 fiks-runde 1 (F2/F3/B-L2/B-L3/M31): databasevaktene i migrasjon 160 mot EKTE Postgres, som runtime-rolle (NOSUPERUSER, NOBYPASSRLS) og som superbruker.
 *  A. `organizations` BEFORE INSERT: runtime-rollen kan bare opprette en profil i tilstanden `active` (ikke `deleted`/`archived`/... uten hendelse); relasjonen `external` er fortsatt lov (provisjonering setter den); admin-banen er uberørt.
 *  B. `org_lifecycle_events` BEFORE INSERT: runtime-rollen kan ikke forfalske historikk - hendelsen må beskrive organisasjonens FAKTISKE tilstand og kjede seg på forrige hendelse; `occurred_at` og `txid` settes av databasen.
 *  C. karensen og `lifecycle_changed_at` håndheves i databasen: `delete_pending -> deleted` før karensen er utløpt avvises (også med hendelse og attester), og tidsstempelet kan ikke endres uten tilstandsendring.
 *  D. hendelsen som kreves for en tilstandsendring må gjelde NØYAKTIG overgangen (også fra-tilstanden).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-fix1s-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_f1s LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_f1s");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_f1s", password: "pw2" });
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const next = (prefix: string): string => `${prefix}-${(seq += 1)}`;
const errorOf = async (promise: Promise<unknown>): Promise<{ code?: string; message: string } | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return { ...((error as { code?: string }).code !== undefined ? { code: (error as { code: string }).code } : {}), message: (error as Error).message };
  }
};

async function tenantWithOwner(): Promise<{ tenant: string; person: string }> {
  const tenant = next("t-f1s");
  const person = next("p-f1s");
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [person, tenant]);
  return { tenant, person };
}

/** Org med profil i `active` OG opprettelseshendelsen (slik provisjonering skriver den), via admin. */
async function activeOrg(): Promise<{ tenant: string; person: string }> {
  const t = await tenantWithOwner();
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, $2, $3)", [next("org-f1s"), t.tenant, t.person]);
  await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, NULL, 'active', 'owner', $3, 'opprettet')", [next("ev-f1s"), t.tenant, t.person]);
  return t;
}

/** Legal overgang som admin (tilstand + hendelse i samme transaksjon), slik tjenesten gjør det. */
async function transition(t: { tenant: string; person: string }, from: string, to: string): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [t.tenant, to]);
    await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, $3, $4, 'owner', $5, 'test')", [next("ev-f1s"), t.tenant, from, to, t.person]);
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

/** Setter `lifecycle_changed_at` bakover i tid slik en test kan simulere at karensen er (u)utløpt: kun superbruker i `replica`-modus (vaktene er av), aldri mulig for runtime-rollen. */
async function backdate(tenant: string, interval: string): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");
    await c.query(`UPDATE organizations SET lifecycle_changed_at = now() - interval '${interval}' WHERE tenant_id = $1`, [tenant]);
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

async function toDeletePending(): Promise<{ tenant: string; person: string }> {
  const t = await activeOrg();
  for (const [from, to] of [["active", "suspended"], ["suspended", "offboarding"], ["offboarding", "archived"], ["archived", "delete_pending"]] as const) await transition(t, from, to);
  return t;
}

const stateOf = async (tenant: string): Promise<string> => ((await admin.query("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [tenant])).rows[0] as { lifecycle_state: string }).lifecycle_state;

describe("A: organizations BEFORE INSERT - runtime-rollen oppretter kun aktive profiler", () => {
  it("runtime kan IKKE sette inn en profil i deleted, archived, suspended, offboarding eller delete_pending (uten hendelse) - tilstanden forblir uten profil", async () => {
    for (const state of ["deleted", "archived", "suspended", "offboarding", "delete_pending"]) {
      const t = await tenantWithOwner();
      const error = await errorOf(withTenantTransaction(app, t.tenant, (c) => c.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', $3)", [next("org-f1s"), t.tenant, state])));
      expect(error, state).toMatchObject({ code: "23514", message: expect.stringMatching(/org_insert_not_active/) });
      expect((await admin.query("SELECT 1 FROM organizations WHERE tenant_id = $1", [t.tenant])).rowCount, `${state}: ingen profil`).toBe(0);
    }
  });

  it("runtime kan sette inn en aktiv profil (også EKSTERN relasjon: provisjonering setter den) - og standarden er active", async () => {
    for (const relation of ["owner_controlled", "external"]) {
      const t = await tenantWithOwner();
      await withTenantTransaction(app, t.tenant, (c) => c.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, 'x', $3, 'active')", [next("org-f1s"), t.tenant, relation]));
      expect((await admin.query("SELECT ownership_relation, lifecycle_state FROM organizations WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ ownership_relation: relation, lifecycle_state: "active" });
    }
    const t = await tenantWithOwner();
    await withTenantTransaction(app, t.tenant, (c) => c.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, 'x')", [next("org-f1s"), t.tenant]));
    expect(await stateOf(t.tenant)).toBe("active");
  });

  it("ON CONFLICT DO UPDATE kan ikke brukes til å sette tilstanden til deleted (runtime har ingen UPDATE-rettighet): tilstanden står", async () => {
    const t = await activeOrg();
    const error = await errorOf(withTenantTransaction(app, t.tenant, (c) => c.query("INSERT INTO organizations (org_id, tenant_id, name) VALUES ($1, $2, 'x') ON CONFLICT (tenant_id) DO UPDATE SET lifecycle_state = 'deleted'", [next("org-f1s"), t.tenant])));
    expect(error).not.toBeNull();
    expect(await stateOf(t.tenant)).toBe("active");
  });

  it("admin-banen er uberørt: en superbruker kan sette inn en profil i en hvilken som helst tilstand (fixtures, restore, bakfylling)", async () => {
    for (const state of ORG_LIFECYCLE_STATES) {
      const t = await tenantWithOwner();
      await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, 'x', $3)", [next("org-f1s"), t.tenant, state]);
      expect(await stateOf(t.tenant), state).toBe(state);
    }
  });
});

describe("B: org_lifecycle_events BEFORE INSERT - runtime-rollen kan ikke forfalske historikk", () => {
  const insertEvent = (tenant: string, person: string | null, from: string | null, to: string, extra = ""): Promise<unknown> =>
    withTenantTransaction(app, tenant, (c) =>
      c.query(
        `INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason${extra === "" ? "" : ", occurred_at, txid"}) VALUES ($1, $2, $3, $4, $5, $6, 'forfalsket'${extra})`,
        [next("ev-f1s"), tenant, from, to, person === null ? "system" : "owner", person]
      )
    );

  it("en hendelse som IKKE beskriver organisasjonens faktiske tilstand avvises: tilstanden er active, men hendelsen hevder suspended, deleted eller delete_pending", async () => {
    const t = await activeOrg();
    for (const [from, to] of [["active", "suspended"], ["archived", "delete_pending"], ["delete_pending", "deleted"], ["suspended", "active"]] as const) {
      expect(await errorOf(insertEvent(t.tenant, t.person, from, to)), `${from}>${to}`).toMatchObject({ code: "23514", message: expect.stringMatching(/org_event_(state_mismatch|chain_broken)/) });
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ n: 1 });
  });

  it("en hendelse som ikke kjeder seg på forrige hendelse avvises (fra-tilstanden må være forrige til-tilstand; en andre «historikk starter her» er forfalskning)", async () => {
    const t = await activeOrg();
    expect(await errorOf(insertEvent(t.tenant, null, null, "active")), "andre startrad").toMatchObject({ code: "23514", message: expect.stringMatching(/org_event_chain_broken/) });
    // org i suspended med hendelseskjede active -> suspended: en runtime-hendelse fra ET ANNET utgangspunkt avvises også
    await transition(t, "active", "suspended");
    expect(await errorOf(insertEvent(t.tenant, t.person, "offboarding", "suspended")), "feil fra-tilstand").toMatchObject({ code: "23514" });
    // en DUPLIKAT av en tidligere overgang (tilstanden er allerede suspended; fra-tilstanden finnes i historikken, men er ikke SISTE hendelses til-tilstand) avvises også
    expect(await errorOf(insertEvent(t.tenant, t.person, "active", "suspended")), "duplikat av active>suspended").toMatchObject({ code: "23514", message: expect.stringMatching(/org_event_chain_broken/) });
    expect((await admin.query("SELECT count(*)::int AS n FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows[0]).toEqual({ n: 2 });
  });

  it("en hendelse for en tenant UTEN profil avvises", async () => {
    const t = await tenantWithOwner();
    expect(await errorOf(insertEvent(t.tenant, t.person, null, "active"))).toMatchObject({ code: "23514", message: expect.stringMatching(/org_event_state_mismatch/) });
  });

  it("opprettelseshendelsen slik provisjonering skriver den (profil + første rad, samme transaksjon) er lov for runtime, og occurred_at og txid settes av DATABASEN selv om raden hevder noe annet", async () => {
    const t = await tenantWithOwner();
    const txids = await withTenantTransaction(app, t.tenant, async (c) => {
      await c.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id) VALUES ($1, $2, 'x', $3)", [next("org-f1s"), t.tenant, t.person]);
      await c.query(
        "INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason, occurred_at, txid) VALUES ($1, $2, NULL, 'active', 'owner', $3, 'opprettet', now() - interval '10 days', 1)",
        [next("ev-f1s"), t.tenant, t.person]
      );
      return (await c.query("SELECT txid_current()::text AS now_tx")).rows[0] as { now_tx: string };
    });
    const row = (await admin.query("SELECT txid::text AS txid, (occurred_at > now() - interval '5 minutes') AS recent FROM org_lifecycle_events WHERE tenant_id = $1", [t.tenant])).rows[0] as { txid: string; recent: boolean };
    expect(row.recent).toBe(true);
    expect(row.txid).toBe(txids.now_tx);
    expect(row.txid).not.toBe("1");
  });

  it("admin-banen er uberørt: en superbruker kan skrive fixtures og bakfyllingens rad (fra NULL, txid 0) uten å følge kjeden", async () => {
    const t = await activeOrg();
    await admin.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason, txid) VALUES ($1, $2, NULL, 'active', 'migration', 'bakfylt', 0)", [next("ev-f1s"), t.tenant]);
    expect((await admin.query("SELECT txid::text AS txid FROM org_lifecycle_events WHERE tenant_id = $1 AND actor_kind = 'migration'", [t.tenant])).rows[0]).toEqual({ txid: "0" });
  });
});

describe("C: karensen og lifecycle_changed_at er databasehåndhevet", () => {
  it("delete_pending -> deleted FØR karensen er utløpt avvises av databasen (også med hendelse), og tilstanden står; etter karensen går overgangen gjennom", async () => {
    const t = await toDeletePending();
    for (const interval of ["1 minute", "29 days", "29 days 23 hours"]) {
      await backdate(t.tenant, interval);
      expect(await errorOf(transition(t, "delete_pending", "deleted")), interval).toMatchObject({ code: "23514", message: expect.stringMatching(/org_cooling_off_not_elapsed/) });
      expect(await stateOf(t.tenant), interval).toBe("delete_pending");
    }
    await backdate(t.tenant, "31 days");
    await transition(t, "delete_pending", "deleted");
    expect(await stateOf(t.tenant)).toBe("deleted");
  });

  it("karensen gjelder KUN delete_pending -> deleted: delete_pending -> archived (avbryt) går alltid, uansett hvor nylig", async () => {
    const t = await toDeletePending();
    await backdate(t.tenant, "1 minute");
    await transition(t, "delete_pending", "archived");
    expect(await stateOf(t.tenant)).toBe("archived");
  });

  it("lifecycle_changed_at kan ikke endres uten tilstandsendring (heller ikke av en superbruker): karensen kan ikke nullstilles eller forkortes", async () => {
    const t = await toDeletePending();
    for (const value of ["now()", "now() - interval '40 days'", "now() + interval '1 day'"]) {
      expect(await errorOf(admin.query(`UPDATE organizations SET lifecycle_changed_at = ${value} WHERE tenant_id = $1`, [t.tenant])), value).toMatchObject({ code: "23514", message: expect.stringMatching(/org_lifecycle_changed_at_not_writable/) });
    }
    // en endring som ikke rører tidsstempelet (navn) er uberørt
    await admin.query("UPDATE organizations SET name = 'nytt navn' WHERE tenant_id = $1", [t.tenant]);
  });

  it("karens-grensen i databasen er nøyaktig kontraktens konstant (30 døgn = 720 timer), uttrykt i timer så sommertid ikke flytter grensen", () => {
    const sql = readFileSync(resolve(import.meta.dirname, "../src/db/migrations/160_org_profile_membership_v2.sql"), "utf8");
    expect(sql).toContain("org_cooling_off_not_elapsed");
    const interval = /OLD\.lifecycle_changed_at\s*>\s*now\(\)\s*-\s*interval\s*'(\d+) hours'/.exec(sql);
    expect(interval, "karens-uttrykket i triggeren").not.toBeNull();
    expect(Number(interval?.[1]) / 24).toBe(DEFAULT_ORG_COOLING_OFF_DAYS);
  });
});

describe("D: hendelsen som kreves for en tilstandsendring gjelder NØYAKTIG overgangen", () => {
  it("en lovlig men FEIL hendelse (offboarding>suspended) kan ikke dekke en faktisk active>suspended i samme transaksjon (feil fra-tilstand)", async () => {
    const t = await activeOrg();
    const c = await admin.connect();
    let code: string | undefined;
    try {
      await c.query("BEGIN");
      await c.query("UPDATE organizations SET lifecycle_state = 'suspended' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, 'offboarding', 'suspended', 'owner', $3, 'feil fra-tilstand')", [next("ev-f1s"), t.tenant, t.person]);
      try {
        await c.query("COMMIT");
      } catch (error) {
        code = (error as { code?: string }).code;
      }
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect(code).toBe("23514");
    expect(await stateOf(t.tenant)).toBe("active");
  });

  it("en hendelse med riktig fra-tilstand men feil til-tilstand dekker heller ikke overgangen", async () => {
    const t = await activeOrg();
    const c = await admin.connect();
    let code: string | undefined;
    try {
      await c.query("BEGIN");
      await c.query("UPDATE organizations SET lifecycle_state = 'suspended' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, 'active', 'offboarding', 'owner', $3, 'feil til-tilstand')", [next("ev-f1s"), t.tenant, t.person]);
      try {
        await c.query("COMMIT");
      } catch (error) {
        code = (error as { code?: string }).code;
      }
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
    expect(code).toBe("23514");
    expect(await stateOf(t.tenant)).toBe("active");
  });
});
