import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { FamilyError, FamilyService, type FamilyActor, type SharedDataReaders } from "../src/index.ts";

/**
 * WP-SECFIX6 (R13 og R14) mot EKTE Postgres/RLS (NOSUPERUSER/NOBYPASSRLS-rolle).
 *  R13: en delegert identitet (en agent som handler på vegne av en person) er aldri sirkelens eier eller medlem på egen hånd. Tjenesten avviser den med `role_not_allowed` FØR noe leses eller skrives.
 *  R14: «dedikert sirkel» (kun rommet `shared`) gjelder løpende for ikke-eier-medlemmer, ikke bare ved invitasjon og aksept. Legges et rom til etter at medlemmer er tatt inn, avvises medlemmenes
 *       handlinger lukket med `circle_not_dedicated` (eieren og utmelding virker), og de virker igjen når rommet er borte.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let svc: FamilyService;
let svcWithReaders: FamilyService;
const clock = new Date("2026-11-18T10:00:00.000Z");
const readers: SharedDataReaders = {
  currentPlace: async () => ({ zone_name: "Hjemme", observed_at: "2026-11-18T09:55:00.000Z" }),
  healthSummary: async () => ({ steps_today: 4200, sleep_minutes_last_night: 431, observed_at: "2026-11-18T09:50:00.000Z" })
} as unknown as SharedDataReaders;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf6-family-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sf6_family LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sf6_family");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf6_family", password: "pw2" });
  svc = new FamilyService(app, { now: () => clock });
  svcWithReaders = new FamilyService(app, { now: () => clock, readers });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface Circle { tenant: string; owner: string; adult: string; child: string; guest: string }
let seq = 0;

/** Ny, dedikert sirkel-tenant (kun `shared`) med fire innrullerte personer. Medlemskapet i SIRKELEN (family_members) opprettes av tjenesten. */
async function mkCircle(): Promise<Circle> {
  const n = ++seq;
  const c: Circle = { tenant: `t-sf6-${n}`, owner: `p-sf6-owner-${n}`, adult: `p-sf6-adult-${n}`, child: `p-sf6-child-${n}`, guest: `p-sf6-guest-${n}` };
  await admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Circle', 'person')`, [c.tenant]);
  await admin.query(`INSERT INTO people (person_id, display_name) VALUES ($1, 'O'), ($2, 'A'), ($3, 'C'), ($4, 'G')`, [c.owner, c.adult, c.child, c.guest]);
  await admin.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $5), ($2, $5), ($3, $5), ($4, $5)`, [c.owner, c.adult, c.child, c.guest, c.tenant]);
  await admin.query(`INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'shared')`, [`ms-${c.tenant}-shared`, c.tenant]);
  return c;
}

const act = (c: Circle, person: string, overrides: Partial<FamilyActor> = {}): FamilyActor => ({
  tenant_id: c.tenant, person_id: person, memory_space_id: "shared", session_id: `sess-${person}`, device_id: `dev-${person}`, channel: "api", auth_strength: "signed", ...overrides
});

async function mkFull(): Promise<Circle> {
  const c = await mkCircle();
  await svc.bootstrapOwner(act(c, c.owner), c.owner);
  for (const [person, role] of [[c.adult, "adult"], [c.child, "child"], [c.guest, "guest"]] as const) {
    const inv = await svc.invite(act(c, c.owner), { invitee_person_id: person, role });
    await svc.acceptInvitation(act(c, person), inv.invitation_id);
  }
  return c;
}

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return "ok"; } catch (e) { return e instanceof FamilyError ? e.code : `other:${(e as Error).message}`; }
}

const rowCounts = async (c: Circle): Promise<{ members: number; audit: number; invitations: number }> => ({
  members: Number((await admin.query(`SELECT count(*) AS n FROM family_members WHERE tenant_id = $1`, [c.tenant])).rows[0].n),
  audit: Number((await admin.query(`SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1`, [c.tenant])).rows[0].n),
  invitations: Number((await admin.query(`SELECT count(*) AS n FROM family_invitations WHERE tenant_id = $1`, [c.tenant])).rows[0].n)
});

describe("R13: en delegert aktør avvises av tjenesten før noe skjer", () => {
  it("oppsett av eieren avvises for en delegert aktør med eierens person-id, og ingenting skrives", async () => {
    const c = await mkCircle();
    const before = await rowCounts(c);
    expect(await code(svc.bootstrapOwner(act(c, c.owner, { delegation_id: "deleg-sf6" }), c.owner))).toBe("owner_required");
    expect(await rowCounts(c)).toEqual(before);
    expect(await code(svc.bootstrapOwner(act(c, c.owner), c.owner))).toBe("ok");
  });

  it("medlemskap, deling og lesing avvises for en delegert aktør med eierens person-id, mens den samme aktøren uten delegasjon slipper gjennom", async () => {
    const c = await mkFull();
    const delegated = act(c, c.owner, { delegation_id: "deleg-sf6" });
    const before = await rowCounts(c);
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["topology", () => svc.topology(delegated)],
      ["getCircle", () => svc.getCircle(delegated)],
      ["invite", () => svc.invite(delegated, { invitee_person_id: c.child, role: "adult" })],
      ["removeMember", () => svc.removeMember(delegated, c.guest)],
      ["grantShare", () => svc.grantShare(delegated, { viewer_person_id: c.adult, category: "location" })],
      ["listShares", () => svc.listShares(delegated)],
      ["listLists", () => svc.listLists(delegated)],
      ["leave", () => svc.leave(delegated)]
    ];
    for (const [name, call] of calls) expect(await code(call()), name).toBe("role_not_allowed");
    expect(await rowCounts(c)).toEqual(before);
    expect(await code(svc.getCircle(act(c, c.owner)))).toBe("ok");
    expect(await code(svc.topology(act(c, c.owner)))).toBe("ok");
  });

  it("en delegert aktør med en ANNEN persons id (voksen) avvises også", async () => {
    const c = await mkFull();
    expect(await code(svc.listLists(act(c, c.adult)))).toBe("ok");
    expect(await code(svc.listLists(act(c, c.adult, { delegation_id: "deleg-sf6" })))).toBe("role_not_allowed");
  });
});

describe("R14: «dedikert sirkel» gjelder løpende for ikke-eier-medlemmer", () => {
  const addRoom = (c: Circle, space: string) => admin.query(`INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)`, [`ms-${c.tenant}-${space}`, c.tenant, space]);
  const dropRoom = (c: Circle, space: string) => admin.query(`DELETE FROM memory_spaces WHERE tenant_id = $1 AND space = $2`, [c.tenant, space]);

  it("et rom som legges til ETTER at medlemmer er tatt inn gir `circle_not_dedicated` for voksen, barn og gjest, ikke for eieren", async () => {
    const c = await mkFull();
    for (const person of [c.adult, c.child]) expect(await code(svc.getCircle(act(c, person))), `${person} før`).toBe("ok");
    await addRoom(c, "personal");
    for (const person of [c.adult, c.child, c.guest]) {
      expect(await code(svc.getCircle(act(c, person))), person).toBe("circle_not_dedicated");
      expect(await code(svc.listLists(act(c, person))), person).toBe("circle_not_dedicated");
      expect(await code(svc.listShares(act(c, person))), person).toBe("circle_not_dedicated");
    }
    expect(await code(svc.getCircle(act(c, c.owner)))).toBe("ok");
    expect(await code(svc.topology(act(c, c.owner)))).toBe("ok");
  });

  it("lesing av delt data avvises også (visningen avgjøres av den som leser)", async () => {
    const c = await mkFull();
    await svcWithReaders.grantShare(act(c, c.owner), { viewer_person_id: c.adult, category: "location" });
    expect(await code(svcWithReaders.readShared(act(c, c.adult), c.owner, "location"))).toBe("ok");
    await addRoom(c, "personal");
    expect(await code(svcWithReaders.readShared(act(c, c.adult), c.owner, "location"))).toBe("circle_not_dedicated");
  });

  it("utmelding virker fortsatt, og medlemmene virker igjen når rommet er borte", async () => {
    const c = await mkFull();
    await addRoom(c, "personal");
    expect(await code(svc.leave(act(c, c.child)))).toBe("ok");
    expect(await code(svc.getCircle(act(c, c.adult)))).toBe("circle_not_dedicated");
    await dropRoom(c, "personal");
    expect(await code(svc.getCircle(act(c, c.adult)))).toBe("ok");
  });

  it("nye invitasjoner stoppes som før (kontroll)", async () => {
    const c = await mkFull();
    await addRoom(c, "health");
    expect(await code(svc.invite(act(c, c.owner), { invitee_person_id: c.guest, role: "adult" }))).toBe("circle_not_dedicated");
  });
});
