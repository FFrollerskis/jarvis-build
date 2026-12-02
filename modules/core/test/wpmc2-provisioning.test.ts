import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExternalTenantInOwnerTenantsError } from "@jarvis/contracts";
import { BusinessTenantProvisioningError, OrgLifecycleService, createPool, listBusinessTenantIds, ownerActionsFor, previewBusinessTenant, provisionBusinessTenant, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC2 K8 (OS10/PC-2): provisjonering med EKSPLISITT eierperson og juridisk identitet, bak JARVIS_MC_MEMBERSHIP_V2.
 *  A. flagg AV er main: NØYAKTIG main sine SQL-setninger i main-rekkefølgen (opprettelse og gjentakelse), main-rapporten og main-eierhandlingene; MC-input avvises FØR databasen røres.
 *  B. flagg PÅ, standard (eieren er plattformeieren): medlemskap v2 + profil + opprettelseshendelse; idempotent; en eldre tenant uten profil får profil ved gjentakelse.
 *  C. flagg PÅ, EKSTERN eier: kun den eksterne eieren blir medlem (aldri plattformeieren), profilen er `external`, personen opprettes ved behov, alt-eller-ingenting, mismatch ved gjentakelse/konvertering,
 *     og vakten: en ekstern tenant kan aldri havne i owner_tenants (feiler lukket FØR noe skrives).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

const OWNER_TENANT = "tenant-mc2-prov-owner";
const OWNER_PERSON = "person-mc2-prov-owner";
const owner = { owner_person_id: OWNER_PERSON, owner_tenant_id: OWNER_TENANT };
const ON = { via: "cli" as const, membershipV2: true };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc2-prov-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_prov LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_prov");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_prov", password: "pw2" });
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${OWNER_TENANT}', 'Eier', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER_PERSON}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER_PERSON}', '${OWNER_TENANT}');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-mc2-prov-owner', '${OWNER_TENANT}', 'personal');
  `);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const slug = (): string => `mc2-prov-${(seq += 1)}`;
const tenantOf = (s: string): string => `tenant-${s}`;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => (await admin.query(sql, params)).rows as T[];

/** Pool som skriver ned HVER setning (klient- og pool-nivå) før den videresendes. */
function recording(pool: pg.Pool): { pool: pg.Pool; sql: string[]; connects: () => number } {
  const sql: string[] = [];
  let connects = 0;
  const text = (t: unknown): string => (typeof t === "string" ? t : (t as { text: string }).text);
  const proxy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === "connect") {
        return async () => {
          connects += 1;
          const client = await target.connect();
          return new Proxy(client, {
            get(c, p, r) {
              if (p === "query") return (t: unknown, ...rest: unknown[]) => { sql.push(text(t)); return (c.query as (...a: unknown[]) => unknown).call(c, t, ...rest); };
              return Reflect.get(c, p, r);
            }
          });
        };
      }
      if (prop === "query") return (t: unknown, ...rest: unknown[]) => { sql.push(`[pool] ${text(t)}`); return (target.query as (...a: unknown[]) => unknown).call(target, t, ...rest); };
      return Reflect.get(target, prop, receiver);
    }
  }) as unknown as pg.Pool;
  return { pool: proxy, sql, connects: () => connects };
}

const AUDIT = "INSERT INTO audit_events\n       (tenant_id, person_id, session_id, device_id, type, decision, reason, tool_id, action, capability_class, payload,\n        task_id, trace_id, actor_kind, process)\n     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)";
const TENANT_INSERT = "INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'business') ON CONFLICT (tenant_id) DO NOTHING RETURNING tenant_id";
const SPACE_INSERT = "INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, space) DO NOTHING RETURNING space";
const MEMBER_INSERT = "INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, $3) ON CONFLICT (person_id, tenant_id) DO NOTHING RETURNING person_id";
const SET_TENANT = "SELECT set_config('jarvis.tenant_id', $1, true)";
const COUNT = (table: string): string => `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`;
const POST_COMMIT = [
  "[pool] SELECT tenant_id FROM jarvis_list_business_tenant_ids($1)",
  "BEGIN", SET_TENANT, COUNT("tenants"), COUNT("memory_spaces"), COUNT("person_tenants"), "COMMIT",
  "BEGIN", SET_TENANT, "SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user", COUNT("tenants"), COUNT("memory_spaces"), COUNT("person_tenants"), "COMMIT"
];
/** Fra main (capture av `provisionBusinessTenant` på 257b06c0): opprettelse og gjentakelse. */
const MAIN_CREATE = ["BEGIN", SET_TENANT, TENANT_INSERT, SPACE_INSERT, SPACE_INSERT, MEMBER_INSERT, AUDIT, SET_TENANT, AUDIT, "COMMIT", ...POST_COMMIT];
const MAIN_REPLAY = ["BEGIN", SET_TENANT, TENANT_INSERT, "SELECT name, kind FROM tenants WHERE tenant_id = $1", SPACE_INSERT, SPACE_INSERT, MEMBER_INSERT, AUDIT, SET_TENANT, AUDIT, "COMMIT", ...POST_COMMIT];
const MAIN_OWNER_ACTIONS = (t: string): string[] => [
  `Eier-autoritet i den nye tenanten er IKKE gitt av dette steget. For at du som eier skal være suveren og kunne bruke eier-tilkoblede connectorer (Gmail, Kalender, GitHub …) i ${t}: sett JARVIS_OWNER_EXTRA_TENANTS=${t} i .env (api OG worker) og start dem på nytt. Uten den gjelder eier-autoriteten kun i JARVIS_TENANT_ID. Merk: planlagte jobber som kjører med din egen person-id (ukentlig forretningsbrief, situasjonssveip) blir også suverene i ${t} - som de allerede er i JARVIS_TENANT_ID.`,
  `Chat/dashbord i ${t} krever en innrullert enhet i tenanten: ops/nas/enroll-device.sh <https-adresse> dashboard ${t}. Enheter er per tenant.`,
  "Planlagte jobber (business-events-sync, conversation-graph-sync, support-inbox-sync) kaller Gmail/Kalender som «system» og avvises med credential_not_bound_to_identity inntil du velger A eller B i Q-48. De vises som feilet (D-442/D-443) - det er ærlig, ikke en feil i provisjoneringen.",
  `Produktbruk-kilden (webhook/import) er av: sett JARVIS_PRODUCT_USAGE_TENANT_ID=${t} og JARVIS_PRODUCT_USAGE_WEBHOOK_SECRET (eller bruk CSV/JSONL-importen) når du vil ta den i bruk.`,
  "Sveipene (open loops, scoring, brief, finans, vekst) finner tenanten ved neste kjøring; den starter tom - opprett selskaper/kontakter/leads via dashbordet eller chatten (bak bekreftelse)."
];

describe("A: flagg AV er main", () => {
  it("opprettelse og gjentakelse: NØYAKTIG main sine setninger i main-rekkefølgen (uten flagg, med membershipV2: false og undefined)", async () => {
    for (const options of [{ via: "cli" as const }, { via: "cli" as const, membershipV2: false }, { via: "cli" as const, membershipV2: undefined }]) {
      const s = slug();
      const rec = recording(app);
      const created = await provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: s }, options);
      expect(rec.sql, JSON.stringify(options)).toEqual(MAIN_CREATE);
      expect(created.idempotent_replay).toBe(false);
      const again = recording(app);
      const replay = await provisionBusinessTenant(again.pool, owner, { name: "Eksempel AS", slug: s }, options);
      expect(again.sql, JSON.stringify(options)).toEqual(MAIN_REPLAY);
      expect(replay.idempotent_replay).toBe(true);
      // ingen MC-skriving: ingen profil, ingen hendelse, ingen typet rolle
      expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [tenantOf(s)])).toEqual([]);
      expect(await rows("SELECT 1 FROM org_lifecycle_events WHERE tenant_id = $1", [tenantOf(s)])).toEqual([]);
      expect(await rows("SELECT role, org_roles, status FROM person_tenants WHERE tenant_id = $1", [tenantOf(s)])).toEqual([{ role: "owner", org_roles: [], status: "active" }]);
    }
  });

  it("rapportens nøkler og eierhandlingene er nøyaktig main sine, og plan/preview har ingen MC-felt", async () => {
    const s = slug();
    const report = await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, { via: "dashboard", session_id: "s-1", device_id: "d-1" });
    expect(Object.keys(report).sort()).toEqual(["already_present", "created", "idempotent_replay", "kind", "memory_spaces", "name", "owner_actions", "owner_role", "rls_probe", "slug", "tenant_id", "visible_to_business_sweeps"]);
    expect(report.owner_actions).toEqual(MAIN_OWNER_ACTIONS(tenantOf(s)));
    expect(ownerActionsFor("tenant-x")).toEqual(MAIN_OWNER_ACTIONS("tenant-x"));
    expect(ownerActionsFor("tenant-x", "owner_controlled")).toEqual(MAIN_OWNER_ACTIONS("tenant-x"));
    expect(previewBusinessTenant({ name: "Eksempel AS", slug: "abc" })).toEqual({ tenant_id: "tenant-abc", name: "Eksempel AS", slug: "abc", kind: "business", memory_spaces: ["business", "project"], owner_role: "owner" });
    expect(previewBusinessTenant({ name: "Eksempel AS", slug: "abc" }, OWNER_PERSON)).toEqual(previewBusinessTenant({ name: "Eksempel AS", slug: "abc" }));
    const audit = await rows<{ payload: Record<string, unknown> }>("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'tenant.business_provisioned'", [tenantOf(s)]);
    expect(Object.keys(audit[0]?.payload ?? {}).sort()).toEqual(["already_present", "created", "name", "scope", "slug", "spaces", "tenant_id", "via"]);
  });

  it("MC-input uten flagg avvises (mc_input_requires_flag) FØR databasen røres: ingen tilkobling, ingen rad", async () => {
    for (const input of [{ tenant_owner: { person_id: "person-x" } }, { legal: { legal_name: "X AS" } }, { tenant_owner: { person_id: OWNER_PERSON }, legal: {} }]) {
      const s = slug();
      const rec = recording(app);
      await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: s, ...input }, { via: "cli" })).rejects.toMatchObject({ code: "mc_input_requires_flag" });
      await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: s, ...input }, { via: "cli", membershipV2: false })).rejects.toMatchObject({ code: "mc_input_requires_flag" });
      expect(rec.connects()).toBe(0);
      expect(rec.sql).toEqual([]);
      expect(await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantOf(s)])).toEqual([]);
    }
  });
});

describe("B: flagg PÅ - standard (plattformeieren er eier)", () => {
  it("oppretter tenant + spaces + medlemskap v2 (typet eier, epoke 1) + profil (owner_controlled, eier, active) + opprettelseshendelse + to audit-rader med relasjon", async () => {
    const s = slug();
    const report = await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s, legal: { legal_name: "  Eksempel   AS ", registration_id: "999 888 777", jurisdiction: "NO" } }, { ...ON, session_id: "s-on", device_id: "d-on" });
    const t = tenantOf(s);
    expect(report).toMatchObject({ idempotent_replay: false, created: { tenant: true, membership: true }, org: { profile_created: true, relation: "owner_controlled", owner_person_id: OWNER_PERSON, lifecycle_state: "active" } });
    expect(await rows("SELECT person_id, role, org_roles, status, membership_epoch FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ person_id: OWNER_PERSON, role: "owner", org_roles: ["owner"], status: "active", membership_epoch: "1" }]);
    expect(await rows("SELECT org_id, ownership_relation, lifecycle_state, owner_person_id, legal_name, registration_id, jurisdiction, security_tier FROM organizations WHERE tenant_id = $1", [t])).toEqual([
      { org_id: `org-${t}`, ownership_relation: "owner_controlled", lifecycle_state: "active", owner_person_id: OWNER_PERSON, legal_name: "Eksempel AS", registration_id: "999 888 777", jurisdiction: "NO", security_tier: null }
    ]);
    expect(await rows("SELECT from_state, to_state, actor_kind, actor_person_id, reason FROM org_lifecycle_events WHERE tenant_id = $1", [t])).toEqual([
      { from_state: null, to_state: "active", actor_kind: "owner", actor_person_id: OWNER_PERSON, reason: "opprettet via provisjonering (cli)" }
    ]);
    const audit = await rows<{ tenant_id: string; person_id: string; session_id: string; payload: { relation: string; scope: string } }>("SELECT tenant_id, person_id, session_id, payload FROM audit_events WHERE type = 'tenant.business_provisioned' AND payload->>'tenant_id' = $1 ORDER BY tenant_id", [t]);
    expect(audit.map((a) => [a.tenant_id, a.payload.scope, a.payload.relation, a.person_id, a.session_id])).toEqual([[t, "new_tenant", "owner_controlled", OWNER_PERSON, "s-on"], [OWNER_TENANT, "owner_tenant", "owner_controlled", OWNER_PERSON, "s-on"]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
  });

  it("IDEMPOTENT: gjentakelse endrer ingenting (én profil, én hendelse, ett medlemskap, epoke 1) og rapporterer idempotent_replay", async () => {
    const s = slug();
    await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON);
    const t = tenantOf(s);
    const before = JSON.stringify(await rows("SELECT * FROM organizations WHERE tenant_id = $1", [t]));
    const again = await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON);
    expect(again).toMatchObject({ idempotent_replay: true, org: { profile_created: false, relation: "owner_controlled" } });
    // en ren gjentakelse revideres som gjentakelse (to rader), opprettelsen som opprettelse (to rader)
    expect(await rows("SELECT type, count(*)::int AS n FROM audit_events WHERE type LIKE 'tenant.business_provision%' AND payload->>'tenant_id' = $1 GROUP BY type ORDER BY type", [t])).toEqual([{ type: "tenant.business_provision_replayed", n: 2 }, { type: "tenant.business_provisioned", n: 2 }]);
    expect(JSON.stringify(await rows("SELECT * FROM organizations WHERE tenant_id = $1", [t]))).toBe(before);
    expect(await rows("SELECT count(*)::int AS n FROM org_lifecycle_events WHERE tenant_id = $1", [t])).toEqual([{ n: 1 }]);
    expect(await rows("SELECT count(*)::int AS n, max(membership_epoch)::text AS e FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ n: 1, e: "1" }]);
  });

  it("en tenant opprettet av eldre kode (ingen profil) får profil + hendelse ved gjentakelse med flagg PÅ; medlemskapet og epoken røres ikke", async () => {
    const s = slug();
    await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, { via: "cli" });
    const t = tenantOf(s);
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [t])).toEqual([]);
    const report = await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON);
    expect(report).toMatchObject({ idempotent_replay: false, org: { profile_created: true, relation: "owner_controlled" }, created: { tenant: false, membership: false } });
    // en NY profil er en endring, ikke en gjentakelse: begge kjøringene er `tenant.business_provisioned` (to rader hver, ny tenant + eierens tenant), ingen `_replayed`
    expect(await rows("SELECT type, count(*)::int AS n FROM audit_events WHERE type LIKE 'tenant.business_provision%' AND payload->>'tenant_id' = $1 GROUP BY type", [t])).toEqual([{ type: "tenant.business_provisioned", n: 4 }]);
    expect(await rows("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [t])).toEqual([{ owner_person_id: OWNER_PERSON }]);
    expect(await rows("SELECT org_roles, membership_epoch FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ org_roles: [], membership_epoch: "1" }]);
  });

  it("ugyldig juridisk identitet avvises FØR databasen røres; en oppgitt eier lik plattformeieren er fortsatt owner_controlled (initiator er medlem)", async () => {
    const s = slug();
    const rec = recording(app);
    await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: s, legal: { registration_id: "123" } }, ON)).rejects.toMatchObject({ code: "legal_identity_invalid" });
    await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: s, legal: { jurisdiction: "norge" } }, ON)).rejects.toMatchObject({ code: "legal_identity_invalid" });
    expect(rec.connects()).toBe(0);
    const same = await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s, tenant_owner: { person_id: OWNER_PERSON } }, ON);
    expect(same).toMatchObject({ org: { relation: "owner_controlled", owner_person_id: OWNER_PERSON } });
    expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = $1", [tenantOf(s)])).toEqual([{ person_id: OWNER_PERSON }]);
  });

  it("en eksisterende profil med annen eier eller ekstern relasjon gir org_profile_mismatch (409), uten endring", async () => {
    const s = slug();
    await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ('person-mc2-other', 'Annen') ON CONFLICT DO NOTHING");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('person-mc2-other', $1, 'member')", [tenantOf(s)]);
    await admin.query("UPDATE organizations SET owner_person_id = 'person-mc2-other' WHERE tenant_id = $1", [tenantOf(s)]);
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON)).rejects.toMatchObject({ code: "org_profile_mismatch" });
    expect(await rows("SELECT owner_person_id FROM organizations WHERE tenant_id = $1", [tenantOf(s)])).toEqual([{ owner_person_id: "person-mc2-other" }]);
  });

  it("gjentakelse mot en organisasjon som IKKE er aktiv gir org_not_active (409) og endrer ingenting: provisjonering gjenåpner aldri en suspendert organisasjon", async () => {
    const s = slug();
    const t = tenantOf(s);
    await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON);
    const moved = await new OrgLifecycleService(admin).transition({ tenant_id: t, to: "suspended", reason: "test", actor_person_id: OWNER_PERSON });
    expect(moved.ok).toBe(true);
    const spaces = await rows("SELECT count(*)::int AS n FROM memory_spaces WHERE tenant_id = $1", [t]);
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON)).rejects.toMatchObject({ code: "org_not_active" });
    expect(await rows("SELECT lifecycle_state FROM organizations WHERE tenant_id = $1", [t])).toEqual([{ lifecycle_state: "suspended" }]);
    expect(await rows("SELECT count(*)::int AS n FROM memory_spaces WHERE tenant_id = $1", [t])).toEqual(spaces);
    expect(await rows("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type IN ('tenant.business_provisioned', 'tenant.business_provision_replayed')", [t])).toEqual([{ n: 1 }]);
    // uten flagg (main) er provisjonering uendret og kjenner ikke livssyklusen: samme gjentakelse går gjennom som i main
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, { via: "cli" })).resolves.toMatchObject({ idempotent_replay: true });
  });
});

describe("C: flagg PÅ - EKSTERN eier", () => {
  // EXT finnes fra før (opprettet av admin); EXT_NEW finnes IKKE og opprettes av provisjoneringen (kun når visningsnavn er oppgitt).
  const EXT = "person-mc2-ext-owner";
  const EXT_NEW = "person-mc2-ext-created";
  beforeAll(async () => {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Ekstern eier') ON CONFLICT DO NOTHING", [EXT]);
  });

  it("kun den eksterne eieren blir medlem (typet eier); plattformeieren blir ALDRI medlem; profilen er external; personen opprettes ved behov; hendelsen har plattformeieren som aktør", async () => {
    const s = slug();
    const t = tenantOf(s);
    expect(await rows("SELECT 1 FROM people WHERE person_id = $1", [EXT_NEW])).toEqual([]);
    const report = await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT_NEW, display_name: "  Ekstern   Eier " } }, ON);
    expect(report).toMatchObject({ created: { tenant: true, membership: true }, org: { profile_created: true, relation: "external", owner_person_id: EXT_NEW } });
    expect(await rows("SELECT person_id, role, org_roles, status, membership_epoch FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ person_id: EXT_NEW, role: "owner", org_roles: ["owner"], status: "active", membership_epoch: "1" }]);
    expect(await rows("SELECT 1 FROM person_tenants WHERE tenant_id = $1 AND person_id = $2", [t, OWNER_PERSON])).toEqual([]);
    expect(await rows("SELECT person_id, display_name FROM people WHERE person_id = $1", [EXT_NEW])).toEqual([{ person_id: EXT_NEW, display_name: "Ekstern Eier" }]);
    expect(await rows("SELECT ownership_relation, owner_person_id, lifecycle_state FROM organizations WHERE tenant_id = $1", [t])).toEqual([{ ownership_relation: "external", owner_person_id: EXT_NEW, lifecycle_state: "active" }]);
    expect(await rows("SELECT actor_kind, actor_person_id FROM org_lifecycle_events WHERE tenant_id = $1", [t])).toEqual([{ actor_kind: "owner", actor_person_id: OWNER_PERSON }]);
    const audit = await rows<{ person_id: string; payload: { relation: string } }>("SELECT person_id, payload FROM audit_events WHERE type = 'tenant.business_provisioned' AND payload->>'tenant_id' = $1", [t]);
    expect(audit).toHaveLength(2);
    for (const a of audit) expect(a).toMatchObject({ person_id: OWNER_PERSON, payload: { relation: "external" } });
  });

  it("en eksisterende person uten visningsnavn virker; en ukjent person uten visningsnavn gir owner_person_not_found og HELE transaksjonen rulles tilbake (ingen halv tenant)", async () => {
    const s = slug();
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ('person-mc2-ext-known', 'Kjent') ON CONFLICT DO NOTHING");
    const ok = await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: "person-mc2-ext-known" } }, ON);
    expect(ok).toMatchObject({ org: { relation: "external", owner_person_id: "person-mc2-ext-known" } });
    const u = slug();
    await expect(provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: u, tenant_owner: { person_id: "person-mc2-finnes-ikke" } }, ON)).rejects.toMatchObject({ code: "owner_person_not_found" });
    expect(await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantOf(u)])).toEqual([]);
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [tenantOf(u)])).toEqual([]);
    expect(await rows("SELECT 1 FROM org_lifecycle_events WHERE tenant_id = $1", [tenantOf(u)])).toEqual([]);
  });

  it("IDEMPOTENT: samme eksterne eier igjen endrer ingenting; en ANNEN eier eller en eier-kontrollert forespørsel mot en ekstern profil gir org_profile_mismatch", async () => {
    const s = slug();
    const t = tenantOf(s);
    await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT, display_name: "E" } }, ON);
    const again = await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT } }, ON);
    expect(again).toMatchObject({ idempotent_replay: true, org: { profile_created: false, relation: "external", owner_person_id: EXT } });
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ('person-mc2-ext-2', 'To') ON CONFLICT DO NOTHING");
    await expect(provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: "person-mc2-ext-2" } }, ON)).rejects.toMatchObject({ code: "org_profile_mismatch" });
    await expect(provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s }, ON)).rejects.toMatchObject({ code: "org_profile_mismatch" });
    expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ person_id: EXT }]);
    expect(await rows("SELECT 1 FROM person_tenants WHERE tenant_id = $1 AND person_id IN ($2, 'person-mc2-ext-2')", [t, OWNER_PERSON])).toEqual([]);
  });

  it("en EKSISTERENDE tenant kan aldri gjøres ekstern ved provisjonering (org_profile_mismatch): verken plattformeierens medlemskap eller en ny ekstern eier legges til", async () => {
    const s = slug();
    const t = tenantOf(s);
    await provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, { via: "cli" }); // eldre kode: plattformeieren er eier, ingen profil
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s, tenant_owner: { person_id: EXT, display_name: "E" } }, ON)).rejects.toMatchObject({ code: "org_profile_mismatch" });
    expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = $1", [t])).toEqual([{ person_id: OWNER_PERSON }]);
    expect(await rows("SELECT 1 FROM organizations WHERE tenant_id = $1", [t])).toEqual([]);
  });

  it("VAKTEN: en ekstern tenant som allerede står i owner_tenants feiler lukket FØR noe skrives (ExternalTenantInOwnerTenantsError); en eier-kontrollert tenant i listen er lov", async () => {
    const s = slug();
    const t = tenantOf(s);
    const rec = recording(app);
    await expect(provisionBusinessTenant(rec.pool, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT } }, { ...ON, ownerTenants: [OWNER_TENANT, t] })).rejects.toBeInstanceOf(ExternalTenantInOwnerTenantsError);
    expect(rec.connects()).toBe(0);
    expect(await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [t])).toEqual([]);
    const own = slug();
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: own }, { ...ON, ownerTenants: [OWNER_TENANT, tenantOf(own)] })).resolves.toMatchObject({ org: { relation: "owner_controlled" } });
    const ext = slug();
    await expect(provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: ext, tenant_owner: { person_id: EXT } }, { ...ON, ownerTenants: [OWNER_TENANT] })).resolves.toMatchObject({ org: { relation: "external" } });
  });

  it("ugyldig eier-input avvises (tenant_owner_invalid): id-mønster, visningsnavn med kontrolltegn/<>, for langt", async () => {
    for (const tenant_owner of [{ person_id: "Stor" }, { person_id: "a" }, { person_id: "../x" }, { person_id: "" }, { person_id: EXT, display_name: "a<b" }, { person_id: EXT, display_name: "a\nb" }, { person_id: EXT, display_name: "x".repeat(81) }, { person_id: EXT, display_name: " " }]) {
      expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner }, OWNER_PERSON), JSON.stringify(tenant_owner)).toThrowError(BusinessTenantProvisioningError);
      expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner }, OWNER_PERSON), JSON.stringify(tenant_owner)).toThrow(/tenant_owner_invalid/);
    }
  });

  it("fritekst som ser ut som en hemmelighet avvises (WP-SEC2 K7e) i navn, visningsnavn, juridisk navn og registreringsnummer; feilen ekkoer aldri teksten; ordinære navn passerer; uten MC-input er forhåndsvisningen main sin", () => {
    const token = ["gh", "p_", "R".repeat(36)].join("");
    expect(() => previewBusinessTenant({ name: `Firma ${token}`, slug: "abc", tenant_owner: { person_id: EXT } }, OWNER_PERSON)).toThrow(/name_invalid/);
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: EXT, display_name: `E ${token}` } }, OWNER_PERSON)).toThrow(/tenant_owner_invalid/);
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", legal: { legal_name: `Juridisk ${token}` } }, OWNER_PERSON)).toThrow(/legal_identity_invalid/);
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", legal: { registration_id: token, jurisdiction: "NO" } }, OWNER_PERSON)).toThrow(/legal_identity_invalid/);
    let message = "";
    try { previewBusinessTenant({ name: `Firma ${token}`, slug: "abc", tenant_owner: { person_id: EXT } }, OWNER_PERSON); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("name_invalid");
    expect(message).not.toContain(token);
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: EXT, display_name: "Eksempel Eier" }, legal: { legal_name: "Eksempel Holding AS", registration_id: "999999999", jurisdiction: "NO" } }, OWNER_PERSON)).not.toThrow();
    expect(previewBusinessTenant({ name: "Eksempel AS", slug: "abc" })).not.toHaveProperty("org");
  });

  it("planen (preview) viser relasjon, eier og juridisk identitet FØR noe skrives, og relasjonen utledes av initiatoren", () => {
    const external = previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: EXT, display_name: "E" }, legal: { jurisdiction: "NO" } }, OWNER_PERSON);
    expect(external).toMatchObject({ tenant_id: "tenant-abc", org: { relation: "external", tenant_owner_person_id: EXT, tenant_owner_display_name: "E", legal: { jurisdiction: "NO" } } });
    expect(previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: OWNER_PERSON } }, OWNER_PERSON)).toMatchObject({ org: { relation: "owner_controlled", tenant_owner_person_id: OWNER_PERSON } });
    expect(previewBusinessTenant({ name: "Eksempel AS", slug: "abc", legal: { legal_name: "X" } }, OWNER_PERSON)).toMatchObject({ org: { relation: "owner_controlled", tenant_owner_person_id: OWNER_PERSON, legal: { legal_name: "X" } } });
    // en eier uten initiator kan ikke utledes: fail closed
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: EXT } })).toThrow(/owner_invalid/);
  });

  it("eierhandlingene for en EKSTERN tenant sier at plattformeieren IKKE er suveren, nevner aldri å sette tenanten i JARVIS_OWNER_EXTRA_TENANTS, og advarer om MC-9/DPA", () => {
    const actions = ownerActionsFor("tenant-xyz", "external").join("\n");
    expect(actions).toContain("EKSTERN");
    expect(actions).not.toContain("JARVIS_OWNER_EXTRA_TENANTS=tenant-xyz");
    expect(actions).toContain("JARVIS_OWNER_EXTRA_TENANTS");
    expect(actions).toMatch(/MC-9/);
    expect(actions).toMatch(/databehandleravtale/);
    expect(actions).toContain("tenant-xyz");
    expect(actions).not.toContain("Merk: planlagte jobber som kjører med din egen person-id");
  });

  it("KJENT BEGRENSNING (MC-9): en ekstern tenant er kind=business og finnes derfor i sveipenes katalog - sveipene er ikke per-org før MC-9 (dokumentert i rapport og runbook)", async () => {
    const s = slug();
    await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT } }, ON);
    const ids = await listBusinessTenantIds(app, 1000);
    expect(ids).toContain(tenantOf(s));
  });

  it("RLS-beviset i rapporten gjelder også den eksterne tenanten: en fremmed kontekst (plattformeierens) ser 0 rader, egen kontekst ser tenant 1 / medlemskap 1", async () => {
    const s = slug();
    const report = await provisionBusinessTenant(app, owner, { name: "Ekstern Kunde AS", slug: s, tenant_owner: { person_id: EXT } }, ON);
    expect(report.rls_probe).toEqual({ enforced: true, foreign_context_rows: { tenants: 0, memory_spaces: 0, person_tenants: 0 }, own_context_rows: { tenants: 1, memory_spaces: 2, person_tenants: 1 } });
  });
});

describe("D: fiks-runde 1 - testhull (P09), K7e i standardstien (F5), C1-kontrolltegn og TS/DB-drift (F4)", () => {
  const EXT_F1 = "person-mc2-f1-ext";
  beforeAll(async () => {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Ekstern eier') ON CONFLICT DO NOTHING", [EXT_F1]);
  });

  it("P09: en eksisterende EKSTERN profil uten eier, eller med initiatoren som eier, gir org_profile_mismatch mot en standard (eier-kontrollert) provisjonering - initiatoren blir aldri eier-medlem av en ekstern organisasjon", async () => {
    for (const variant of ["ekstern profil uten eier", "ekstern profil med initiatoren som eier"] as const) {
      const s = slug();
      const t = tenantOf(s);
      await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Eksempel AS', 'business')", [t]);
      if (variant === "ekstern profil med initiatoren som eier") {
        await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [OWNER_PERSON, t]);
        await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, owner_person_id) VALUES ($1, $2, 'Eksempel AS', 'external', $3)", [`org-${t}`, t, OWNER_PERSON]);
      } else {
        await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, 'Eksempel AS', 'external')", [`org-${t}`, t]);
      }
      const membersBefore = await rows("SELECT person_id FROM person_tenants WHERE tenant_id = $1 ORDER BY person_id", [t]);
      await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s }, ON), variant).rejects.toMatchObject({ code: "org_profile_mismatch" });
      expect(await rows("SELECT ownership_relation FROM organizations WHERE tenant_id = $1", [t]), `${variant}: relasjonen står`).toEqual([{ ownership_relation: "external" }]);
      expect(await rows("SELECT person_id FROM person_tenants WHERE tenant_id = $1 ORDER BY person_id", [t]), `${variant}: ingen nye medlemmer`).toEqual(membersBefore);
    }
  });

  it("F5: med flagg PÅ og UTEN MC-input avvises et hemmelighetslignende navn FØR databasen røres (servicens standardsti), og lagres aldri rått; meldingen ekkoer aldri teksten; flagg AV (main) skanner ikke navnet", async () => {
    const token = ["gh", "p_", "R".repeat(36)].join("");
    const s = slug();
    const rec = recording(app);
    await expect(provisionBusinessTenant(rec.pool, owner, { name: `Firma ${token}`, slug: s }, ON)).rejects.toMatchObject({ code: "name_invalid" });
    expect(rec.connects()).toBe(0);
    expect(await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantOf(s)])).toEqual([]);
    expect(await rows("SELECT 1 FROM organizations WHERE name LIKE $1", [`%${token}%`])).toEqual([]);
    const message = await provisionBusinessTenant(app, owner, { name: `Firma ${token}`, slug: slug() }, ON).then(() => "", (e: Error) => e.message);
    expect(message).toContain("name_invalid");
    expect(message).not.toContain(token);
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: slug() }, ON)).resolves.toMatchObject({ org: { profile_created: true, relation: "owner_controlled" } });
    // flagg AV er main: navnet er uskannet (K7e-vernet gjelder MC-grenen)
    await expect(provisionBusinessTenant(app, owner, { name: `Firma ${token}`, slug: slug() }, { via: "cli" })).resolves.toMatchObject({ created: { tenant: true } });
  });

  it("F4: C1-kontrolltegn (U+0080, U+0085, U+009F) avvises FØR databasen røres i juridisk navn, visningsnavn og navn (med og uten MC-input) med flagg PÅ; U+00A0 (NBSP) er fortsatt lov; flagg AV (main) godtar navnet som før", async () => {
    const rec = recording(app);
    for (const ch of ["\u0080", "\u0085", "\u009f"]) {
      const label = `U+${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
      await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: slug(), legal: { legal_name: `Eksempel${ch}AS` } }, ON), label).rejects.toMatchObject({ code: "legal_identity_invalid" });
      await expect(provisionBusinessTenant(rec.pool, owner, { name: "Eksempel AS", slug: slug(), tenant_owner: { person_id: EXT_F1, display_name: `Eier${ch}X` } }, ON), label).rejects.toMatchObject({ code: "tenant_owner_invalid" });
      await expect(provisionBusinessTenant(rec.pool, owner, { name: `Eksempel${ch}AS`, slug: slug() }, ON), label).rejects.toMatchObject({ code: "name_invalid" });
      await expect(provisionBusinessTenant(rec.pool, owner, { name: `Eksempel${ch}AS`, slug: slug(), tenant_owner: { person_id: EXT_F1 } }, ON), label).rejects.toMatchObject({ code: "name_invalid" });
      expect(() => previewBusinessTenant({ name: `Eksempel${ch}AS`, slug: "abc", tenant_owner: { person_id: EXT_F1 } }, OWNER_PERSON), label).toThrow(/name_invalid/);
    }
    expect(rec.connects()).toBe(0);
    // grensen over C1: U+00A0 er et vanlig mellomromstegn (normaliseres), ikke et kontrolltegn
    expect(() => previewBusinessTenant({ name: "Eksempel AS", slug: "abc", tenant_owner: { person_id: EXT_F1, display_name: "Eier X" }, legal: { legal_name: "Eksempel AS" } }, OWNER_PERSON)).not.toThrow();
    // flagg AV er main: `normalizeBusinessTenantName` er urørt og godtar C1-tegn som før
    await expect(provisionBusinessTenant(app, owner, { name: "Eksempel\u0085AS", slug: slug() }, { via: "cli" })).resolves.toMatchObject({ created: { tenant: true } });
  });

  it("F4: en CHECK på den juridiske identiteten som kontrakten ikke fanger (TS/DB-drift) gir legal_identity_invalid og en rullet-tilbake transaksjon - aldri en rå 23514", async () => {
    const original = (await rows<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'organizations_legal_name_ck'"))[0]?.def;
    expect(original).toMatch(/^CHECK/);
    await admin.query("ALTER TABLE organizations DROP CONSTRAINT organizations_legal_name_ck");
    await admin.query("ALTER TABLE organizations ADD CONSTRAINT organizations_legal_name_ck CHECK (legal_name IS NULL OR legal_name !~ 'zzz')");
    try {
      const s = slug();
      await expect(provisionBusinessTenant(app, owner, { name: "Eksempel AS", slug: s, legal: { legal_name: "Azzzb" } }, ON)).rejects.toMatchObject({ code: "legal_identity_invalid" });
      expect(await rows("SELECT 1 FROM tenants WHERE tenant_id = $1", [tenantOf(s)])).toEqual([]);
    } finally {
      await admin.query("ALTER TABLE organizations DROP CONSTRAINT organizations_legal_name_ck");
      await admin.query(`ALTER TABLE organizations ADD CONSTRAINT organizations_legal_name_ck ${original}`);
    }
  });
});
