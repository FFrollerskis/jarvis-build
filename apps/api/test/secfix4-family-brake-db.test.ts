import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FamilyService } from "@jarvis/context";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch } from "@jarvis/policy";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F1): rutene som UTVIDER tilgang, eksponering eller fullmakt i familiekretsen er klassen `effect` og avvises med 503 mens nødbremsen er PÅ - FØR noe skrives. Testen kjører den EKTE `createApiServer` mot en
 * EKTE Postgres (app-rolle, RLS), den EKTE `FamilyService` og den EKTE durable `KillSwitch` (bremsen slås på/av som en annen prosess ville gjort det: en rad i `owner_control_state`).
 * Rød-først: mot koden før fiksen var de seks rutene `config` og virket (200 + rad) med bremsen på. Risikoreduserende ruter (trekke tilbake, avslå, fjerne, forlate) og lesing virker fortsatt, og konfig-rutene bærer markøren.
 * Alle identiteter er syntetiske.
 */
const CIRCLE = "t-sfx4f-circle";
const DATA_OWNER = "t-sfx4f-data-owner";
const DATA_ADULT = "t-sfx4f-data-adult";
const OWNER = "p-sfx4f-owner";
const ADULT = "p-sfx4f-adult";
const AGENT = "p-sfx4f-agent";
const GUEST = "p-sfx4f-guest";
const GUEST2 = "p-sfx4f-guest2";
const GUEST3 = "p-sfx4f-guest3";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let url = "";
let urlNoBrake = "";
let urlUnreadable = "";
const closers: Array<() => Promise<void>> = [];
type Grant = { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string; memory_space: string; device_id: string };
const grants = new Map<string, Grant>();
const grant = (person: string, over: Partial<Grant> = {}): Grant => ({ person_id: person, tenant_id: CIRCLE, channel: "web", auth_strength: "signed", session_id: `s-${person}`, memory_space: "shared", device_id: `d-${person}`, ...over });

async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await admin.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
  } else {
    await admin.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}
const scalar = async (sql: string, params: unknown[] = []): Promise<number> => Number(((await admin.query(sql, params)).rows[0] as { n: string | number }).n);
const rows = async (): Promise<Record<string, number>> => ({
  members: await scalar(`SELECT count(*) AS n FROM family_members`),
  invitations: await scalar(`SELECT count(*) AS n FROM family_invitations`),
  shares: await scalar(`SELECT count(*) AS n FROM family_shares`),
  delegations: await scalar(`SELECT count(*) AS n FROM family_delegations`)
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = Record<string, any>;
async function post(path: string, token: string | null, body: Record<string, unknown> = {}, base: string = url): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(token !== null ? { grant_token: token } : {}), ...body }) });
  const text = await res.text();
  let parsed: Json = {};
  try { parsed = text.length > 0 ? (JSON.parse(text) as Json) : {}; } catch { parsed = { __raw: text }; }
  return { status: res.status, body: parsed };
}

async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sfx4f-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sfx4f_app LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sfx4f_app");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${CIRCLE}','Circle','person'), ('${DATA_OWNER}','Owner data','person'), ('${DATA_ADULT}','Adult data','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner'), ('${ADULT}','Adult'), ('${AGENT}','Agent'), ('${GUEST}','Guest'), ('${GUEST2}','Guest two'), ('${GUEST3}','Guest three');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${CIRCLE}'), ('${ADULT}','${CIRCLE}'), ('${AGENT}','${CIRCLE}'), ('${GUEST}','${CIRCLE}'), ('${GUEST2}','${CIRCLE}'), ('${GUEST3}','${CIRCLE}'), ('${OWNER}','${DATA_OWNER}'), ('${ADULT}','${DATA_ADULT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-sfx4f-shared','${CIRCLE}','shared'), ('ms-sfx4f-p1','${DATA_OWNER}','personal'), ('ms-sfx4f-p2','${DATA_ADULT}','personal');
  `);
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sfx4f_app", password: "pw2" });
  const family = new FamilyService(app);
  grants.set("owner", grant(OWNER));
  grants.set("owner-active", grant(OWNER, { auth_strength: "active", session_id: "s-owner-active", device_id: "d-owner-active" }));
  grants.set("adult", grant(ADULT));
  grants.set("agent", grant(AGENT));
  grants.set("guest", grant(GUEST));
  grants.set("guest2", grant(GUEST2));
  const baseDeps = {
    grants: { verify: async (token: string) => (grants.has(token) ? { ok: true, grant: grants.get(token) } : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: CIRCLE, person_id: OWNER },
    ownerGate: (identity: { person_id: string; delegation_id?: string }) => identity.person_id === OWNER && identity.delegation_id === undefined,
    rateLimits: { perIpPerMinute: 100000, authPerIpPerMinute: 100000, perDevicePerMinute: 100000 },
    personal: { family: { service: family, ownerPersonId: OWNER } }
  };
  url = await listen({ ...baseDeps, emergencyBrake: { killSwitch: new KillSwitch(app, { owner_person_id: OWNER }), pool: app } } as unknown as ApiDeps);
  urlNoBrake = await listen(baseDeps as unknown as ApiDeps);
  urlUnreadable = await listen({ ...baseDeps, emergencyBrake: { killSwitch: { isActiveDurable: async () => { throw new Error("db_down"); } }, pool: app } } as unknown as ApiDeps);
  await setBrake(false);
}, 240_000);

afterAll(async () => {
  for (const c of closers) await c();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const REFUSED = { error: "effect_blocked", reason: "kill_switch_active" };
const PREPARED: { pendingGuest: string; pendingGuest2: string; shareId: string; delegationId: string; adultInvitation: string } = { pendingGuest: "", pendingGuest2: "", shareId: "", delegationId: "", adultInvitation: "" };

describe("SECFIX4 F1 A: bremsen PÅ før noen krets finnes - oppsettet avvises og ingenting skrives", () => {
  it("bootstrap: 503 effect_blocked/kill_switch_active med kun error/reason/request_id, og ingen medlemsrad", async () => {
    await setBrake(true);
    const before = await rows();
    const res = await post("/personal/family/bootstrap", "owner");
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject(REFUSED);
    expect(Object.keys(res.body).sort()).toEqual(["error", "reason", "request_id"]);
    expect(await rows()).toEqual(before);
    expect(before["members"]).toBe(0);
    const denied = await admin.query(`SELECT decision, reason, action FROM audit_events WHERE type = 'tool.denied' AND action = 'POST /personal/family/bootstrap' ORDER BY audit_id DESC LIMIT 1`);
    expect(denied.rows[0]).toMatchObject({ decision: "DENY", reason: "kill_switch_active", action: "POST /personal/family/bootstrap" });
  });
});

describe("SECFIX4 F1 B: bremsen AV - kretsen settes opp som før (grunnlinje, svarene er uendret og uten kill_switch)", () => {
  it("bootstrap, invitasjon, aksept med datatenant, deling og delegering gir 200 og rader", async () => {
    await setBrake(false);
    const boot = await post("/personal/family/bootstrap", "owner");
    expect(boot.status, JSON.stringify(boot.body)).toBe(200);
    expect(Object.keys(boot.body)).toEqual(["member"]);
    const inv = await post("/personal/family/invite", "owner", { invitee_person_id: ADULT, role: "adult" });
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect(Object.keys(inv.body)).toEqual(["invitation"]);
    PREPARED.adultInvitation = inv.body["invitation"]["invitation_id"] as string;
    const acc = await post("/personal/family/invitation/accept", "adult", { invitation_id: PREPARED.adultInvitation, data_tenant_id: DATA_ADULT });
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(Object.keys(acc.body)).toEqual(["member"]);
    const invAgent = await post("/personal/family/invite", "owner", { invitee_person_id: AGENT, role: "adult" });
    expect((await post("/personal/family/invitation/accept", "agent", { invitation_id: invAgent.body["invitation"]["invitation_id"] as string })).status).toBe(200);
    const dataTenant = await post("/personal/family/data-tenant", "owner", { data_tenant_id: DATA_OWNER });
    expect(dataTenant.status, JSON.stringify(dataTenant.body)).toBe(200);
    expect(Object.keys(dataTenant.body)).toEqual(["member"]);
    const share = await post("/personal/family/share/grant", "adult", { viewer_person_id: OWNER, category: "location", ttl_days: 7 });
    expect(share.status, JSON.stringify(share.body)).toBe(200);
    expect(Object.keys(share.body)).toEqual(["share"]);
    PREPARED.shareId = share.body["share"]["share_id"] as string;
    const deleg = await post("/personal/family/delegation/grant", "owner", { agent_person_id: AGENT, scope: "shared_lists", ttl_days: 30 });
    expect(deleg.status, JSON.stringify(deleg.body)).toBe(200);
    expect(Object.keys(deleg.body)).toEqual(["delegation"]);
    PREPARED.delegationId = deleg.body["delegation"]["delegation_id"] as string;
    // to ventende invitasjoner til bruk under bremsen (aksept skal avvises, avslag skal virke)
    PREPARED.pendingGuest = (await post("/personal/family/invite", "owner", { invitee_person_id: GUEST, role: "child" })).body["invitation"]["invitation_id"] as string;
    PREPARED.pendingGuest2 = (await post("/personal/family/invite", "owner", { invitee_person_id: GUEST2, role: "child" })).body["invitation"]["invitation_id"] as string;
    expect(PREPARED.shareId.length).toBeGreaterThan(0);
    expect(PREPARED.delegationId.length).toBeGreaterThan(0);
  });
});

describe("SECFIX4 F1 C: bremsen PÅ - de seks rutene som utvider tilgang avvises FØR noe skrives", () => {
  const ATTEMPTS: Array<{ name: string; path: string; token: string; body: () => Record<string, unknown> }> = [
    { name: "invite", path: "/personal/family/invite", token: "owner", body: () => ({ invitee_person_id: AGENT, role: "adult" }) },
    { name: "invitation/accept", path: "/personal/family/invitation/accept", token: "guest", body: () => ({ invitation_id: PREPARED.pendingGuest }) },
    { name: "data-tenant", path: "/personal/family/data-tenant", token: "adult", body: () => ({ data_tenant_id: DATA_ADULT }) },
    { name: "share/grant", path: "/personal/family/share/grant", token: "adult", body: () => ({ viewer_person_id: AGENT, category: "location", ttl_days: 7 }) },
    { name: "delegation/grant", path: "/personal/family/delegation/grant", token: "owner", body: () => ({ agent_person_id: ADULT, scope: "shared_lists", ttl_days: 30 }) },
    { name: "bootstrap (igjen)", path: "/personal/family/bootstrap", token: "owner", body: () => ({}) }
  ];

  it.each(ATTEMPTS)("$name: 503 effect_blocked/kill_switch_active, nøyaktig error/reason/request_id, ingen rad skrevet og ingen tilstand endret", async ({ path, token, body }) => {
    await setBrake(true);
    const before = await rows();
    const memberState = (await admin.query(`SELECT person_id, role, status, data_tenant_id FROM family_members ORDER BY person_id`)).rows;
    const res = await post(path, token, body());
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject(REFUSED);
    expect(Object.keys(res.body).sort()).toEqual(["error", "reason", "request_id"]);
    expect(await rows()).toEqual(before);
    expect((await admin.query(`SELECT person_id, role, status, data_tenant_id FROM family_members ORDER BY person_id`)).rows).toEqual(memberState);
    expect(((await admin.query(`SELECT status FROM family_invitations WHERE invitation_id = $1`, [PREPARED.pendingGuest])).rows[0] as { status: string }).status).toBe("pending");
  });

  it("avslaget kommer FØR domenevalidering og FØR trinn-opp-kravet: ugyldig innhold gir også 503, og en `active`-sesjon (ikke signert) får 503 med bremsen PÅ men 403 step_up_required med bremsen AV (dokumentert avveining: effekt-ruter avvises før dybden i håndtereren)", async () => {
    await setBrake(true);
    expect((await post("/personal/family/share/grant", "adult", { viewer_person_id: AGENT, category: "finnes-ikke" })).status).toBe(503);
    const on = await post("/personal/family/delegation/grant", "owner-active", { agent_person_id: AGENT, scope: "shared_lists", ttl_days: 5 });
    await setBrake(false);
    const off = await post("/personal/family/delegation/grant", "owner-active", { agent_person_id: AGENT, scope: "shared_lists", ttl_days: 5 });
    expect(on.status).toBe(503);
    expect(off.status).toBe(403);
    expect(off.body["error"]).toBe("step_up_required");
  });

  it("autentisering kommer FØRST: uten grant 401 og ugyldig grant 403 også med bremsen PÅ", async () => {
    await setBrake(true);
    expect((await post("/personal/family/invite", null, { invitee_person_id: AGENT, role: "adult" })).status).toBe(401);
    expect((await post("/personal/family/invite", "bogus", { invitee_person_id: AGENT, role: "adult" })).status).toBe(403);
  });

  it("bremsen kan ikke leses ELLER er ikke koblet inn: 503 kill_switch_unreadable og ingen rad (fail closed)", async () => {
    await setBrake(false);
    const before = await rows();
    for (const base of [urlUnreadable, urlNoBrake]) {
      const res = await post("/personal/family/share/grant", "adult", { viewer_person_id: AGENT, category: "location", ttl_days: 7 }, base);
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(res.body).toMatchObject({ error: "effect_blocked", reason: "kill_switch_unreadable" });
    }
    expect(await rows()).toEqual(before);
  });

  it("frigjøring: bremsen AV gjør at den samme invitasjonen kan aksepteres og delingen gis (ingenting ble tapt eller halvveis skrevet)", async () => {
    await setBrake(true);
    expect((await post("/personal/family/invitation/accept", "guest", { invitation_id: PREPARED.pendingGuest })).status).toBe(503);
    await setBrake(false);
    expect((await post("/personal/family/invitation/accept", "guest", { invitation_id: PREPARED.pendingGuest })).status).toBe(200);
    expect((await post("/personal/family/share/grant", "adult", { viewer_person_id: AGENT, category: "location", ttl_days: 7 })).status).toBe(200);
  });
});

describe("SECFIX4 F1 D: bremsen PÅ - risikoreduserende ruter og lesing virker uendret (stop/read: ingen markør)", () => {
  it("trekke tilbake deling og delegering, avslå invitasjon, fjerne medlem og forlate kretsen gir 200 uten kill_switch", async () => {
    await setBrake(true);
    const revokeShare = await post("/personal/family/share/revoke", "adult", { share_id: PREPARED.shareId });
    expect(revokeShare.status, JSON.stringify(revokeShare.body)).toBe(200);
    const revokeDeleg = await post("/personal/family/delegation/revoke", "owner", { family_delegation_id: PREPARED.delegationId });
    expect(revokeDeleg.status, JSON.stringify(revokeDeleg.body)).toBe(200);
    const decline = await post("/personal/family/invitation/decline", "guest2", { invitation_id: PREPARED.pendingGuest2 });
    expect(decline.status, JSON.stringify(decline.body)).toBe(200);
    const remove = await post("/personal/family/member/remove", "owner", { member_person_id: AGENT });
    expect(remove.status, JSON.stringify(remove.body)).toBe(200);
    const leave = await post("/personal/family/leave", "guest");
    expect(leave.status, JSON.stringify(leave.body)).toBe(200);
    for (const r of [revokeShare, revokeDeleg, decline, remove, leave]) expect(Object.keys(r.body)).not.toContain("kill_switch");
  });

  it("lesing (krets, delinger, delegeringer, invitasjoner) virker og har ingen markør; invitasjon kan trekkes tilbake", async () => {
    await setBrake(true);
    for (const path of ["/personal/family/circle", "/personal/family/shares", "/personal/family/delegations", "/personal/family/invitations"]) {
      const res = await post(path, "owner");
      expect(res.status, path).toBe(200);
      expect(Object.keys(res.body), path).not.toContain("kill_switch");
    }
    const extra = await post("/personal/family/invite", "owner", { invitee_person_id: GUEST3, role: "child" });
    expect(extra.status).toBe(503);
    await setBrake(false);
    const inv = await post("/personal/family/invite", "owner", { invitee_person_id: GUEST3, role: "child" });
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    await setBrake(true);
    const revoke = await post("/personal/family/invitation/revoke", "owner", { invitation_id: inv.body["invitation"]["invitation_id"] as string });
    expect(revoke.status, JSON.stringify(revoke.body)).toBe(200);
    expect(Object.keys(revoke.body)).not.toContain("kill_switch");
  });
});

describe("SECFIX4 F1 E: bremsen PÅ - rene konfig-ruter i familien (lister, hendelser) virker og bærer kill_switch til eieren", () => {
  it("opprett liste, legg til punkt og opprett hendelse gir 200 med kill_switch: active; bremsen AV gir svaret uten feltet", async () => {
    await setBrake(true);
    const list = await post("/personal/family/list/create", "owner", { name: "Handleliste" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body["kill_switch"]).toBe("active");
    const item = await post("/personal/family/list/item/add", "owner", { list_id: list.body["list"]["list_id"] as string, body: "melk" });
    expect(item.status, JSON.stringify(item.body)).toBe(200);
    expect(item.body["kill_switch"]).toBe("active");
    const event = await post("/personal/family/event/create", "owner", { title: "Middag", starts_at: "2026-12-20T17:00:00.000Z", ends_at: "2026-12-20T19:00:00.000Z" });
    expect(event.status, JSON.stringify(event.body)).toBe(200);
    expect(event.body["kill_switch"]).toBe("active");
    await setBrake(false);
    const again = await post("/personal/family/list/create", "owner", { name: "Annen liste" });
    expect(again.status).toBe(200);
    expect(Object.keys(again.body)).not.toContain("kill_switch");
  });

  it("F7: et medlem som ikke er eieren får de samme rutene til å virke med bremsen PÅ, men svaret har INGEN kill_switch-nøkkel (markøren er kun for eieren); ulesbar bryter gir heller ingen markør", async () => {
    await setBrake(true);
    const list = await post("/personal/family/list/create", "adult", { name: "Voksenliste" });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(Object.keys(list.body)).not.toContain("kill_switch");
    const event = await post("/personal/family/event/create", "adult", { title: "Frokost", starts_at: "2026-12-21T08:00:00.000Z", ends_at: "2026-12-21T09:00:00.000Z" });
    expect(event.status, JSON.stringify(event.body)).toBe(200);
    expect(Object.keys(event.body)).not.toContain("kill_switch");
    const viaUnreadable = await post("/personal/family/list/create", "adult", { name: "Voksenliste to" }, urlUnreadable);
    expect(viaUnreadable.status, JSON.stringify(viaUnreadable.body)).toBe(200);
    expect(Object.keys(viaUnreadable.body)).not.toContain("kill_switch");
    // samme rute, samme bremse, eieren: markøren er der
    const owner = await post("/personal/family/list/create", "owner", { name: "Eierliste" });
    expect(owner.body["kill_switch"]).toBe("active");
    await setBrake(false);
  });
});
