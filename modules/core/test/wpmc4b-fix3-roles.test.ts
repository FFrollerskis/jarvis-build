import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOVERY_AUDIT_TYPES, recoveryContactSecretKey } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, PgRecoveryContactSource } from "@jarvis/core";
import { FakeRecoveryContactSource } from "@jarvis/core/testing";
import { startMc3Db, mc3Fixtures, type Fixtures, type Mc3Db } from "./support/wpmc3-fix1-db.ts";
import { mc4aHelpers, type Mc4aHelpers } from "./support/wpmc4a-db.ts";
import { addActiveContact, auditOf } from "./support/wpmc4b-db.ts";
import { addCustodianRow, addMember } from "./support/wpmc4b-fix3.ts";
import { ROLE_SQL } from "../src/services/recovery-approver-facts.ts";
import {
  CONTACT_PATH, CO_OWNER_CHAT, OWNER_CHAT, PLATFORM_CHAT, SUBJECT_CHAT, addCoOwner, addCustodianPerson, custodianApproval, ownerApproval, recoveryWorldFactory, successionToAwaitingApproval, successionWorldFactory, toAwaitingApproval, type RecoveryWorld,
  type RecoveryWorldOptions, type SuccessionWorld
} from "./support/wpmc4b-recovery-world.ts";

/**
 * WP-MC4b FIKSRUNDE 3 (delta-review B2/A2): rollene som godkjenner og varsles, mot EKTE Postgres som admin-/runtime-rolle. Permanente tester for mutantene som overlevde fiksrunde 2.
 *  A. (N07) en BRUKBAR ikke-eier er aldri eier, selv om organisasjonen HAR en eierpeker (ved godkjenning OG ved fullføring)
 *  B. (N52/N53) rolle-SQL-en (`ROLE_SQL`) rad for rad: tenant-avgrensningen for eier og custodian, custodianens status og successionflagget, brukbarhetsvinduet
 *  C. (N52/N53) TVERR-TENANT på tjenestenivå: en eier eller custodian i en ANNEN tenant kan ikke godkjenne her
 *  D. (N55) ALLE org-eiere varsles (taket er 20 og gjelder kun denne tenantens brukbare eiere; subjektet er aldri sin egen org-eier)
 *  D2. (egne mutanter O3, O4, O5) eier-oppslagets SQL har sin EGEN tenant-avgrensning: kilden prøves over admin-poolen (uten RLS), så et manglende tenant-vilkår ikke maskeres av radnivå-sikkerheten
 *  E. (A2-I1) varsler om utfall: revisjonsraden `recovery.notified` (feilet leveranse = DENY, ingen mottaker = ALLOW med `sent: 0`), og bakgrunnsstien er best effort
 * Tidene er databasens; ingen test venter en gjettet tid.
 */
let db: Mc3Db;
let app: pg.Pool;
let admin: pg.Pool;
let fx: Fixtures;
let h: Mc4aHelpers;
let world: (opts?: RecoveryWorldOptions) => Promise<RecoveryWorld>;
let successionWorld: ReturnType<typeof successionWorldFactory>;

beforeAll(async () => {
  db = await startMc3Db("mc4bfx3r");
  app = db.app;
  admin = db.admin;
  fx = mc3Fixtures(db, "mc4bfx3r");
  h = mc4aHelpers(db, "mc4bfx3r");
  world = recoveryWorldFactory(db, fx, h, admin, app);
  successionWorld = successionWorldFactory(db, fx, h, admin, app);
}, 300_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

interface Roles {
  is_owner: boolean;
  is_custodian: boolean;
}
const roles = async (tenant: string, person: string): Promise<Roles> => (await admin.query(ROLE_SQL, [tenant, person])).rows[0] as Roles;
const approvalRows = async (tenant: string, id: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM recovery_approvals WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0].n as number;
const stateOf = async (tenant: string, id: string): Promise<string> => (await admin.query("SELECT state FROM recovery_requests WHERE tenant_id = $1 AND recovery_id = $2", [tenant, id])).rows[0].state as string;
const tickets = async (tenant: string): Promise<number> => (await admin.query("SELECT count(*)::int AS n FROM device_enrollment_tickets WHERE tenant_id = $1", [tenant])).rows[0].n as number;
const NOBODY: Roles = { is_owner: false, is_custodian: false };

/** En recovery i `approved` (eierens signerte godkjenning er registrert) i en ny verden. */
async function approvedWorld(): Promise<{ w: RecoveryWorld; id: string }> {
  const w = await world();
  const id = await toAwaitingApproval(db, w, "lost_device");
  const rec = await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) });
  if (!rec.ok || rec.state !== "approved") throw new Error(`forventet approved: ${JSON.stringify(rec)}`);
  return { w, id };
}

describe("A: en BRUKBAR ikke-eier er aldri eier, selv om organisasjonen HAR en eierpeker (N07)", () => {
  it("(N07) et brukbart medlem uten eierrolle, med en gyldig enhet og nøkkel, kan IKKE godkjenne (`approver_role_invalid`, ingen godkjenningsrad); den ekte eieren kan", async () => {
    const w = await world();
    const id = await toAwaitingApproval(db, w, "lost_device");
    // organisasjonen HAR en eierpeker (til den ekte eieren): en annens brukbare rad skal aldri bli eier av den grunn
    expect((await admin.query("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [w.org.tenant])).rows[0].owner_person_id).toBe(w.owner.person);
    const plain = await addCustodianPerson(db, h, w, null, { register: false });
    expect(await roles(w.org.tenant, plain.cast.person)).toEqual(NOBODY);
    const attempt = ownerApproval(w, id, { approver_person_id: plain.cast.person, approving_device_id: plain.device }, plain.cast.privateKey);
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: attempt })).toEqual({ ok: false, code: "approver_role_invalid" });
    expect(await approvalRows(w.org.tenant, id)).toBe(0);
    expect(await stateOf(w.org.tenant, id)).toBe("awaiting_approval");
    expect(await w.admin.recordApproval({ tenant_id: w.org.tenant, recovery_id: id, approval: ownerApproval(w, id) })).toMatchObject({ ok: true, state: "approved" });
  });

  it("(N07) ved FULLFØRING teller en godkjenner som har mistet eierrollen (typede roller tomme, pekeren flyttet til en annen) men fortsatt er et brukbart medlem, ikke: `approver_role_lost`, ingen billett", async () => {
    const { w, id } = await approvedWorld();
    const other = await addCustodianPerson(db, h, w, null, { register: false });
    await admin.query("UPDATE person_tenants SET org_roles = '{}'::text[], role = 'member' WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.owner.person]);
    await admin.query("UPDATE organizations SET owner_person_id = $2 WHERE tenant_id = $1", [w.org.tenant, other.cast.person]);
    // den tidligere eieren er fortsatt et BRUKBART medlem, og organisasjonen har fortsatt en peker (til en annen)
    expect((await admin.query("SELECT status FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [w.org.tenant, w.owner.person])).rows[0].status).toBe("active");
    expect(await roles(w.org.tenant, w.owner.person)).toEqual(NOBODY);
    expect(await w.admin.complete({ tenant_id: w.org.tenant, recovery_id: id, device_kind: "iphone" })).toEqual({ ok: false, code: "approver_role_lost" });
    expect(await tickets(w.org.tenant)).toBe(0);
    expect(await stateOf(w.org.tenant, id)).toBe("approved");
  });
});

describe("B: rolle-SQL-en (`ROLE_SQL`) rad for rad mot ekte skjema (N52, N53): tenant-avgrensning, status, flagg og brukbarhetsvindu", () => {
  let A: SuccessionWorld;
  let B: SuccessionWorld;
  let C: RecoveryWorld;
  let E: SuccessionWorld;

  beforeAll(async () => {
    A = await successionWorld();
    B = await successionWorld();
    C = await world();
    E = await successionWorld();
    // E: succession er slått AV for tenanten (custodian-radene står igjen), mens A og B har den PÅ
    await admin.query("UPDATE succession_tenants SET enabled = false, enabled_at = NULL WHERE tenant_id = $1", [E.org.tenant]);
  }, 120_000);

  type Case = [name: string, expected: Roles, build: () => Promise<[tenant: string, person: string]>];
  const custodianIn = async (tenant: string, opts: Parameters<typeof addMember>[2] = {}, status: "active" | "removed" = "active"): Promise<string> => {
    const person = await addMember(db, tenant, opts);
    await addCustodianRow(db, tenant, person, status);
    return person;
  };
  const cases: Case[] = [
    // ---- eier ----
    ["eier kun etter typede roller (`org_roles`); pekeren peker på en annen", { is_owner: true, is_custodian: false }, async () => [A.org.tenant, await addMember(db, A.org.tenant, { roles: ["owner"] })]],
    ["eier kun etter eierpekeren (typede roller tomme)", { is_owner: true, is_custodian: false }, async () => {
      await admin.query("UPDATE person_tenants SET org_roles = '{}'::text[], role = 'member' WHERE tenant_id = $1 AND person_id = $2", [C.org.tenant, C.owner.person]);
      return [C.org.tenant, C.owner.person];
    }],
    ["(N07) et brukbart medlem uten eierrolle mens organisasjonen HAR en eierpeker og andre eiere", NOBODY, async () => [A.org.tenant, await addMember(db, A.org.tenant)]],
    ["(N52) eier i en ANNEN tenant (rolle og peker), vanlig medlem her", NOBODY, async () => {
      await addMember(db, A.org.tenant, {}, B.owner.person);
      return [A.org.tenant, B.owner.person];
    }],
    ["(N52) eier i en ANNEN tenant (kun rolle), ikke medlem her", NOBODY, async () => [A.org.tenant, await addMember(db, B.org.tenant, { roles: ["owner"] })]],
    ["eier (rolle) som er SUSPENDERT", NOBODY, async () => [A.org.tenant, await addMember(db, A.org.tenant, { roles: ["owner"], status: "suspended" })]],
    ["eier (rolle) hvis medlemskap er UTLØPT (`valid_to` passert)", NOBODY, async () => [A.org.tenant, await addMember(db, A.org.tenant, { roles: ["owner"], window: "expired" })]],
    ["eier (rolle) hvis medlemskap IKKE ER STARTET (`valid_from` frem i tid)", NOBODY, async () => [A.org.tenant, await addMember(db, A.org.tenant, { roles: ["owner"], window: "not_started" })]],
    // ---- custodian ----
    ["custodian (aktiv) i en tenant med succession PÅ", { is_owner: false, is_custodian: true }, async () => [A.org.tenant, await custodianIn(A.org.tenant)]],
    ["eier OG custodian samtidig: begge flaggene er uavhengige", { is_owner: true, is_custodian: true }, async () => [A.org.tenant, await custodianIn(A.org.tenant, { roles: ["owner"] })]],
    ["(N53) custodian i en ANNEN tenant, vanlig medlem her (succession PÅ her)", NOBODY, async () => {
      const person = await custodianIn(B.org.tenant);
      await addMember(db, A.org.tenant, {}, person);
      return [A.org.tenant, person];
    }],
    ["(N53) custodian i en ANNEN tenant, ikke medlem her", NOBODY, async () => [A.org.tenant, await custodianIn(B.org.tenant)]],
    ["(N53) custodian her, men succession er AV her og PÅ i en annen tenant", NOBODY, async () => {
      const custodian = E.custodians[0];
      if (custodian === undefined) throw new Error("en custodian forventet");
      return [E.org.tenant, custodian.cast.person];
    }],
    ["custodian hvis rad er FJERNET (`status = removed`)", NOBODY, async () => [A.org.tenant, await custodianIn(A.org.tenant, {}, "removed")]],
    ["custodian som er SUSPENDERT som medlem", NOBODY, async () => [A.org.tenant, await custodianIn(A.org.tenant, { status: "suspended" })]],
    ["custodian hvis medlemskap er UTLØPT", NOBODY, async () => [A.org.tenant, await custodianIn(A.org.tenant, { window: "expired" })]],
    ["custodian hvis medlemskap IKKE ER STARTET", NOBODY, async () => [A.org.tenant, await custodianIn(A.org.tenant, { window: "not_started" })]]
  ];

  it.each(cases)("%s", async (_name, expected, build) => {
    const [tenant, person] = await build();
    expect(await roles(tenant, person)).toEqual(expected);
  });

  it("kontroll: de ekte rollene i verdenene (eier og custodians) er `ROLE_SQL`-sanne i SIN tenant og usanne i den andres", async () => {
    expect(await roles(A.org.tenant, A.owner.person)).toEqual({ is_owner: true, is_custodian: false });
    expect(await roles(B.org.tenant, A.owner.person)).toEqual(NOBODY);
    for (const custodian of A.custodians) {
      expect(await roles(A.org.tenant, custodian.cast.person)).toEqual({ is_owner: false, is_custodian: true });
      expect(await roles(B.org.tenant, custodian.cast.person)).toEqual(NOBODY);
    }
    for (const custodian of E.custodians) expect((await roles(E.org.tenant, custodian.cast.person)).is_custodian).toBe(false);
  });
});

describe("C: TVERR-TENANT på tjenestenivå (N52 eier, N53 custodian): en rolle i en ANNEN tenant godkjenner ikke her", () => {
  it("(N52) en eier (rolle og peker) i tenant B som kun er et vanlig medlem i tenant A, med en gyldig enhet og nøkkel her, kan ikke godkjenne i A (`approver_role_invalid`); A sin egen eier kan", async () => {
    const a = await world();
    const b = await world();
    const id = await toAwaitingApproval(db, a, "lost_device");
    await addMember(db, a.org.tenant, {}, b.owner.person);
    const deviceInA = await h.addDevice(b.owner, a.org, { pem: b.owner.pem, deviceKind: "iphone" });
    expect(await roles(b.org.tenant, b.owner.person)).toEqual({ is_owner: true, is_custodian: false });
    expect(await roles(a.org.tenant, b.owner.person)).toEqual(NOBODY);
    const attempt = ownerApproval(a, id, { approver_person_id: b.owner.person, approving_device_id: deviceInA }, b.owner.privateKey);
    expect(await a.admin.recordApproval({ tenant_id: a.org.tenant, recovery_id: id, approval: attempt })).toEqual({ ok: false, code: "approver_role_invalid" });
    expect(await approvalRows(a.org.tenant, id)).toBe(0);
    expect(await stateOf(a.org.tenant, id)).toBe("awaiting_approval");
    expect(await a.admin.recordApproval({ tenant_id: a.org.tenant, recovery_id: id, approval: ownerApproval(a, id) })).toMatchObject({ ok: true, state: "approved" });
  });

  it("(N53) en custodian i tenant B som kun er et vanlig medlem i tenant A (succession PÅ i begge), med en gyldig enhet og nøkkel her, kan ikke godkjenne en succession i A (`approver_role_invalid`); A sine egne custodians kan", async () => {
    const a: SuccessionWorld = await successionWorld();
    const b: SuccessionWorld = await successionWorld();
    const foreign = b.custodians[0];
    const own = a.custodians[0];
    if (foreign === undefined || own === undefined) throw new Error("custodians forventet");
    const id = await successionToAwaitingApproval(db, a);
    await addMember(db, a.org.tenant, {}, foreign.cast.person);
    const deviceInA = await h.addDevice(foreign.cast, a.org, { pem: foreign.cast.pem, deviceKind: "iphone" });
    expect(await roles(b.org.tenant, foreign.cast.person)).toEqual({ is_owner: false, is_custodian: true });
    expect(await roles(a.org.tenant, foreign.cast.person)).toEqual(NOBODY);
    const attempt = custodianApproval(a, { cast: foreign.cast, device: deviceInA }, id);
    expect(await a.admin.recordApproval({ tenant_id: a.org.tenant, recovery_id: id, approval: attempt })).toEqual({ ok: false, code: "approver_role_invalid" });
    expect(await approvalRows(a.org.tenant, id)).toBe(0);
    expect(await a.admin.recordApproval({ tenant_id: a.org.tenant, recovery_id: id, approval: custodianApproval(a, own, id) })).toMatchObject({ ok: true });
  });
});

describe("D: ALLE org-eiere varsles om en recovery (N55), og kun denne tenantens brukbare eiere", () => {
  const CHAT_ONE = "951000111";
  const CHAT_TWO = "952000222";

  /** En medeier (eierrolle, enhet) med en aktiv kontakt som har en EGEN chat-id (verdien ligger hos hemmelighetsleseren under det avledede navnet). */
  async function coOwnerWithChat(w: RecoveryWorld, chat: string): Promise<{ cast: { person: string } }> {
    const co = await addCoOwner(db, h, w, { contact: false });
    await addActiveContact(db, w.org.tenant, co.cast.person, "telegram", CONTACT_PATH);
    w.secrets.set(CONTACT_PATH, recoveryContactSecretKey(w.org.tenant, co.cast.person), chat);
    return co;
  }
  const start = (w: RecoveryWorld, person = w.cast.person) => w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: person, kind: "lost_device", via: "authenticated_session", source: `sess-${w.org.session}` });

  it("(N55) tre eiere (første eier og to medeiere) med hver sin kontakt: `plan` har tre funnet eiere, og HVER får ÉN melding om starten (i tillegg til plattformen og subjektet)", async () => {
    const w = await world();
    await coOwnerWithChat(w, CHAT_ONE);
    await coOwnerWithChat(w, CHAT_TWO);
    expect((await w.service.plan(w.org.tenant, w.cast.person)).owners.map((o) => o.status)).toEqual(["found", "found", "found"]);
    const out = await start(w);
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    if (!out.ok) return;
    for (const chat of [OWNER_CHAT, CHAT_ONE, CHAT_TWO, SUBJECT_CHAT, PLATFORM_CHAT]) expect(w.transport.textsTo(chat), chat).toHaveLength(1);
    const perRole = (await admin.query("SELECT target_role, count(*)::int AS n FROM recovery_notifications WHERE tenant_id = $1 AND recovery_id = $2 GROUP BY target_role ORDER BY target_role", [w.org.tenant, out.recovery_id])).rows;
    expect(perRole).toEqual([{ target_role: "org_owner", n: 3 }, { target_role: "platform", n: 1 }, { target_role: "subject", n: 1 }]);
  });

  it("taket er 20 eiere (`LIMIT 20`): 22 eiere gir nøyaktig 20 mottakere i planen", async () => {
    const w = await world();
    await admin.query("INSERT INTO people (person_id, display_name) SELECT 'p-mc4bfx3-cap-' || lpad(g::text, 3, '0'), 'x' FROM generate_series(1, 22) g");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, org_roles) SELECT 'p-mc4bfx3-cap-' || lpad(g::text, 3, '0'), $1, 'owner', 'active', ARRAY['owner']::text[] FROM generate_series(1, 22) g", [w.org.tenant]);
    expect((await w.service.plan(w.org.tenant, w.cast.person)).owners).toHaveLength(20);
  });

  it("subjektet er aldri sin egen org-eier: når en eier er subjektet, varsles den andre eieren, og subjektets egen kontakt får ÉN melding (ikke to)", async () => {
    const w = await world();
    await addCoOwner(db, h, w);
    expect((await w.service.plan(w.org.tenant, w.owner.person)).owners).toHaveLength(1);
    const out = await start(w, w.owner.person);
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    expect(w.transport.textsTo(OWNER_CHAT)).toHaveLength(1);
    expect(w.transport.textsTo(CO_OWNER_CHAT)).toHaveLength(1);
  });

  it("kun DENNE tenantens brukbare eiere: en eier i en annen tenant (rolle og peker), også som vanlig medlem med egen kontakt her, får ingen melding; en eier som er suspendert her men brukbar i en annen tenant teller ikke", async () => {
    const a = await world();
    const b = await world();
    const foreignChat = "953000333";
    // b.owner er eier (rolle og peker) i b, og et vanlig medlem med en AKTIV kontakt i a
    await addMember(db, a.org.tenant, {}, b.owner.person);
    await addActiveContact(db, a.org.tenant, b.owner.person, "telegram", CONTACT_PATH);
    a.secrets.set(CONTACT_PATH, recoveryContactSecretKey(a.org.tenant, b.owner.person), foreignChat);
    expect((await a.service.plan(a.org.tenant, a.cast.person)).owners.map((o) => o.status)).toEqual(["found"]);
    const out = await start(a);
    expect(out).toMatchObject({ ok: true, state: "cooling_off" });
    expect(a.transport.textsTo(foreignChat)).toEqual([]);
    expect(a.transport.textsTo(OWNER_CHAT)).toHaveLength(1);
    // a.owner er eier (rolle og peker) i a, men SUSPENDERT der; personen er et BRUKBART medlem av b: da er a uten brukbar eier
    const c = await world();
    await addMember(db, b.org.tenant, {}, c.owner.person);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'zz' WHERE tenant_id = $1 AND person_id = $2", [c.org.tenant, c.owner.person]);
    expect((await c.service.plan(c.org.tenant, c.cast.person)).owners).toEqual([]);
  });
});

describe("D2: eier-oppslaget (`ORG_OWNERS_SQL`) har sin EGEN tenant-avgrensning, uavhengig av radnivå-sikkerheten (egne mutanter O3, O4, O5)", () => {
  // Runtime-rollen er avgrenset av RLS: en test gjennom tjenesten (app-poolen) ser aldri en rad i en annen tenant, selv om et tenant-vilkår manglet i SQL-en. Kilden prøves derfor over ADMIN-poolen (RLS gjelder ikke): da er det kun SQL-ens egne vilkår som avgrenser (forsvar i dybden).
  const sourceFor = (w: RecoveryWorld): PgRecoveryContactSource => new PgRecoveryContactSource({ pool: admin, channel: new EnvAlertChannelConfigSource({}), secrets: w.secrets });
  const contactOf = async (tenant: string, person: string): Promise<string> => (await admin.query("SELECT contact_id FROM recovery_contacts WHERE tenant_id = $1 AND person_id = $2 AND state = 'active'", [tenant, person])).rows[0].contact_id as string;

  it("(O3, O4) kun DENNE tenantens eiere: en annen tenant med egen eier (rolle og peker) gir ingen ekstra mottaker; med en medeier her er det nøyaktig to, og subjektet er aldri med", async () => {
    const a = await world();
    const b = await world();
    expect(b.owner.person).not.toBe(a.owner.person);
    const only = await sourceFor(a).orgOwners(a.org.tenant, a.cast.person);
    expect(only.map((r) => (r.status === "found" ? r.recipient.contact_id : r.status))).toEqual([await contactOf(a.org.tenant, a.owner.person)]);
    const co = await addCoOwner(db, h, a);
    const both = await sourceFor(a).orgOwners(a.org.tenant, a.cast.person);
    expect(both.map((r) => (r.status === "found" ? r.recipient.contact_id : r.status)).sort()).toEqual([await contactOf(a.org.tenant, a.owner.person), await contactOf(a.org.tenant, co.cast.person)].sort());
    expect(await sourceFor(b).orgOwners(b.org.tenant, b.owner.person)).toEqual([]);
  });

  it("(O5) en eierpeker som er SUSPENDERT her teller ikke selv om personen er et BRUKBART medlem av en annen tenant (pekeren joines mot medlemsraden i SAMME tenant)", async () => {
    const b = await world();
    const c = await world();
    await addMember(db, b.org.tenant, {}, c.owner.person);
    await admin.query("UPDATE person_tenants SET status = 'suspended', status_reason = 'zz' WHERE tenant_id = $1 AND person_id = $2", [c.org.tenant, c.owner.person]);
    expect((await admin.query("SELECT status FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [b.org.tenant, c.owner.person])).rows[0].status).toBe("active");
    expect(await sourceFor(c).orgOwners(c.org.tenant, c.cast.person)).toEqual([]);
  });
});

describe("E: varsler om utfall (A2-I1): revisjonsraden `recovery.notified` og bakgrunnsstien", () => {
  const ask = (w: RecoveryWorld) => w.service.requestAndAdvance({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: `sess-${w.org.session}` });
  const cancelTokenIn = (text: string): string => /avbryt-kode: (rct_[0-9a-f]{48})/.exec(text)?.[1] ?? "";
  const notified = (w: RecoveryWorld) => auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.notified);

  it("en transport som KASTER for en mottaker gir revisjonsraden DENY/`notification_failed` med antall leverte og feilede; resten er levert", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const before = (await notified(w)).length;
    w.transport.sent.length = 0;
    w.transport.throwing.add(OWNER_CHAT);
    await w.service.notifyEvent(w.org.tenant, out.recovery_id, w.cast.person, "lost_device", "cancelled");
    const rows = await notified(w);
    expect(rows).toHaveLength(before + 1);
    const last = rows.at(-1);
    expect(last).toMatchObject({ decision: "DENY", reason: "notification_failed" });
    expect(last?.payload).toMatchObject({ purpose: "cancelled", sent: 2, failed: 1 });
    expect(w.transport.textsTo(PLATFORM_CHAT)).toHaveLength(1);
    expect(w.transport.textsTo(SUBJECT_CHAT)).toHaveLength(1);
    expect(w.transport.textsTo(OWNER_CHAT)).toEqual([]);
  });

  it("(A2-I1) uten NOEN mottaker (ingen plattformkanal, ingen kontakter) er revisjonen ALLE `notifications_delivered` med `sent: 0, failed: 0`: sporet ligger i nyttelasten, aldri som en feil", async () => {
    const w = await world({ service: { contacts: new FakeRecoveryContactSource() } });
    // en åpen recovery for subjektet, uten at startvarslingen kjøres (kontaktkilden er tom: det finnes ingen mottaker å varsle)
    const started = await w.service.request({ tenant_id: w.org.tenant, person_id: w.cast.person, kind: "lost_device", via: "authenticated_session", source: `sess-${w.org.session}` });
    if (!started.ok) throw new Error("forventet ok");
    const before = (await notified(w)).length;
    await w.service.notifyEvent(w.org.tenant, started.recovery_id, w.cast.person, "lost_device", "cancelled");
    const rows = await notified(w);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ decision: "ALLOW", reason: "notifications_delivered" });
    expect(rows.at(-1)?.payload).toMatchObject({ purpose: "cancelled", sent: 0, failed: 0 });
    expect(w.transport.sent).toEqual([]);
  });

  it("(A2-I1) varselet om et AVBRUDD med token går i bakgrunnen og er best effort: `recovery.cancelled` finnes straks, `recovery.notified` først når den utsatte oppgaven kjøres (en prosess som dør før det mister varselet uten gjentakelse), og en kastende transport gir DENY", async () => {
    const w = await world();
    const out = await ask(w);
    if (!out.ok) throw new Error("forventet ok");
    const token = cancelTokenIn(w.transport.textsTo(SUBJECT_CHAT)[0] ?? "");
    expect(token).toMatch(/^rct_[0-9a-f]{48}$/);
    const before = (await notified(w)).length;
    w.transport.sent.length = 0;
    w.transport.throwing.add(OWNER_CHAT);
    const deferred: Array<() => Promise<unknown>> = [];
    expect(await w.service.cancelWithToken({ tenant_id: w.org.tenant, recovery_id: out.recovery_id, token, defer: (task) => { deferred.push(task); } })).toEqual({ ok: true });
    // utfallet er skrevet og revidert, men INGEN melding er sendt og ingen varsel-rad er skrevet før den utsatte oppgaven kjøres
    expect(await auditOf(db, w.org.tenant, RECOVERY_AUDIT_TYPES.cancelled)).toHaveLength(1);
    expect(deferred).toHaveLength(1);
    expect(w.transport.sent).toEqual([]);
    expect(await notified(w)).toHaveLength(before);
    await deferred[0]?.();
    const rows = await notified(w);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ decision: "DENY", reason: "notification_failed" });
    expect(rows.at(-1)?.payload).toMatchObject({ purpose: "cancelled", failed: 1 });
  });
});
