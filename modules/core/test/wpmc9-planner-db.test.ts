import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_LIFECYCLE_STATES, type ConnectionRow, type SweepFanoutSpec } from "@jarvis/contracts";
import {
  PgOrgFactsReader, PgOrgRuntimeAuditSink, SWEEP_REGISTRY, createOrgRuntime, listAllTenantIds, listBusinessTenantIds, withTenantTransaction,
  type OrgRuntime, type OrgRuntimeDeps, type OrgRuntimeSignal
} from "../src/index.ts";
import { ACTOR, ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC9 del a (A2, A6, A7): PLANLEGGEREN mot ekte Postgres som RUNTIME-ROLLEN (NOSUPERUSER, NOBYPASSRLS): faktalesing per tenant under RLS, alle livssyklustilstander, eierskap (eierkontrollert/ekstern/uten profil/personlig tenant), tilkoblinger og miljø, A6-revalideringen,
 * cache som utløper, revisjon i ORGENS egen tenant (og kun der), dedupe, negativ isolasjon og plan ⊆ den gamle katalogen. Hele sammensetningen (ekte sveipfunksjoner) ligger i `apps/api/test/wpmc9-fanout.test.ts`.
 * Tester som teller revisjonsrader bruker ferske tenanter (fixturene deles mellom testene, så en delt tenant ville gjort tellingene avhengige av rekkefølgen).
 */
let kit: ConnectionsKit;
let admin: pg.Pool;
let app: pg.Pool;
let seq = 0;

const OWNED = "t-owned-a";
const OWNED_2 = "t-owned-b";
const EXTERNAL = "t-ext-b";
const NO_PROFILE = "t-nopro-c";
const PERSONAL = "t-person-p";
const CONN_OK = "t-conn-ok";
const CONN_NONE = "t-conn-none";
const CONN_STAGE = "t-conn-stage";
const CONN_DEAD = "t-conn-dead";
const EXT_CONN = "t-ext-conn";
const EXT_STAGE = "t-ext-stage";
const EXT_DEAD = "t-ext-dead";
const lifecycleOwned = (state: string): string => `t-lo-${state}`;
const lifecycleExternal = (state: string): string => `t-le-${state}`;
const fresh = (prefix: string): string => {
  seq += 1;
  return `t-${prefix}-${seq}`;
};

async function business(tenant: string, relation: "owner_controlled" | "external" | null, lifecycle = "active"): Promise<string> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  if (relation !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, relation, lifecycle]);
  return tenant;
}

async function personTenant(tenant: string): Promise<string> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  return tenant;
}

/** Endrer eierskapet direkte forbi vaktene (replika-rolle): testen styrer faktum, slik MC2-testene gjør. */
async function setRelation(tenant: string, relation: "owner_controlled" | "external"): Promise<void> {
  await kit.txn((c) => c.query("UPDATE organizations SET ownership_relation = $2 WHERE tenant_id = $1", [tenant, relation]), true);
}

/** En aktiv MC6a-tilkobling for sveipets connector (Stripe er en finansconnector: modusen er `restricted_finance`). */
const stripeConnection = (tenant: string, environment: string): Promise<ConnectionRow> =>
  kit.active({ tenant_id: tenant, connector_id: "stripe", environment, mode: "restricted_finance", data_class: "SECRET_RESTRICTED" });

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc9plan", []);
  admin = kit.db.admin;
  app = kit.db.app;
  for (const tenant of [OWNED, OWNED_2, CONN_OK, CONN_NONE, CONN_STAGE, CONN_DEAD]) await business(tenant, "owner_controlled");
  for (const tenant of [EXTERNAL, EXT_CONN, EXT_STAGE, EXT_DEAD]) await business(tenant, "external");
  await business(NO_PROFILE, null);
  await personTenant(PERSONAL);
  for (const state of ORG_LIFECYCLE_STATES) {
    await business(lifecycleOwned(state), "owner_controlled", state);
    await business(lifecycleExternal(state), "external", state);
  }
  await stripeConnection(CONN_OK, "prod");
  await stripeConnection(CONN_STAGE, "staging");
  const dead = await stripeConnection(CONN_DEAD, "prod");
  await kit.registry.revoke(CONN_DEAD, dead.connection_id, "owner_decision", ACTOR);
  await stripeConnection(EXT_CONN, "prod");
  await stripeConnection(EXT_STAGE, "staging");
  const extDead = await stripeConnection(EXT_DEAD, "prod");
  await kit.registry.revoke(EXT_DEAD, extDead.connection_id, "owner_decision", ACTOR);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
});

interface Built {
  rt: OrgRuntime;
  signals: OrgRuntimeSignal[];
  clock: { ms: number };
}

function build(over: Partial<OrgRuntimeDeps> = {}): Built {
  const signals: OrgRuntimeSignal[] = [];
  const clock = { ms: Date.now() };
  const rt = createOrgRuntime({
    pool: app, mode: "enforce", environment: "prod", ownerTenants: [], connectionsMode: "off", signals: { emit: (s) => signals.push(s) }, now: () => new Date(clock.ms), log: () => undefined, ...over
  });
  return { rt, signals, clock };
}

/** En pool som aldri kan brukes (avsluttet før bruk): alle spørringer feiler, slik et databasebrudd gjør. */
async function deadPool(): Promise<pg.Pool> {
  const pool = new pg.Pool({ host: "127.0.0.1", port: kit.db.port, database: "jarvis_test", user: "nobody", password: "x", max: 1 });
  pool.on("error", () => undefined);
  await pool.end();
  return pool;
}

const perOrgRow: SweepFanoutSpec = {
  job_name: "test-per-org-sweep", fn: "runTestPerOrgForAllTenants", catalog: "business", identity: "none", credentials: "per_org", connector_ids: ["stripe"], uses_model: false, audience: "org_internal", retention: false, scheduler_link: "direct",
  reason: "Syntetisk per_org-rad kun for testen: ingen ekte sveip er per_org i dag."
};
const registryWithPerOrg = (): ReadonlyMap<string, SweepFanoutSpec> => new Map<string, SweepFanoutSpec>([...SWEEP_REGISTRY, [perOrgRow.job_name, perOrgRow]]);

interface AuditRow { type: string; decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; actor_kind: string | null }
const orgAuditRows = async (tenant: string): Promise<AuditRow[]> =>
  (await admin.query("SELECT type, decision, reason, payload, person_id, actor_kind FROM audit_events WHERE tenant_id = $1 AND type LIKE 'org_runtime.%' ORDER BY audit_id", [tenant])).rows;

/**
 * Sveipene en ekstern org (uten modellegress, identitet, mottaker og credentials) får: de tretten rene org-interne vedlikeholdssveipene. Fiksrunde 1 (F3): `memory-reembed-sweep` og `vision-maintenance-sweep` er omklassifisert til
 * `uses_model: false` (en lokal-kun embedding er ikke modellegress), så de to er med her; `memory-retention-sweep` (LLM-konsolidering) er ikke. WP-MC9a: EV11-utfallslagersveipet er det trettende.
 */
const INTERNAL_SWEEPS = [
  "finance-spend-integrity-sweep", "business-open-loop-sweep", "business-scoring-recalc", "growth-action-recommendation-sweep", "location-retention-sweep", "health-retention-sweep", "vision-retention-sweep",
  "vision-maintenance-sweep", "memory-resensitize-sweep", "memory-profile-sweep", "memory-reembed-sweep", "tool-ledger-reconcile", "evolution-outcome-ledger-sweep"
].sort();

describe("WP-MC9 planlegger mot DB: testen kjører som runtime-rollen", () => {
  it("rollen er verken superbruker eller omgår RLS", async () => {
    const role = (await app.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows[0];
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});

describe("WP-MC9 planlegger mot DB: faktalesing per tenant under RLS", () => {
  const reader = (): PgOrgFactsReader => new PgOrgFactsReader(app);

  it("leser art og profil for eierkontrollert, ekstern, uten profil og personlig tenant", async () => {
    expect(await reader().readOrg(OWNED)).toEqual({ tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } });
    expect(await reader().readOrg(EXTERNAL)).toEqual({ tenant_kind: "business", profile: { ownership_relation: "external", lifecycle_state: "active" } });
    expect(await reader().readOrg(NO_PROFILE)).toEqual({ tenant_kind: "business", profile: null });
    expect(await reader().readOrg(PERSONAL)).toEqual({ tenant_kind: "other", profile: null });
  });

  it("leser alle seks livssyklustilstander for både eierkontrollert og ekstern org", async () => {
    for (const state of ORG_LIFECYCLE_STATES) {
      expect((await reader().readOrg(lifecycleOwned(state))).profile, state).toEqual({ ownership_relation: "owner_controlled", lifecycle_state: state });
      expect((await reader().readOrg(lifecycleExternal(state))).profile, state).toEqual({ ownership_relation: "external", lifecycle_state: state });
    }
  });

  it("en tenant som ikke finnes (eller ikke er synlig) KASTES, den tolkes aldri som personlig tenant eller som «ingen funn»", async () => {
    await expect(reader().readOrg("t-finnes-ikke")).rejects.toThrow("org_facts_tenant_unreadable");
  });

  it("negativ isolasjon: i en orgs egen kontekst er kun orgens egen rad synlig, aldri en annen orgs (organizations og tenants)", async () => {
    const seen = await withTenantTransaction(app, OWNED, async (client) => ({
      orgs: (await client.query("SELECT tenant_id FROM organizations")).rows,
      tenants: (await client.query("SELECT tenant_id FROM tenants")).rows
    }));
    expect(seen.orgs).toEqual([{ tenant_id: OWNED }]);
    expect(seen.tenants).toEqual([{ tenant_id: OWNED }]);
  });

  it("findExternalOwnerTenants-veien: gir kun de eksterne av de oppgitte, og en databasefeil kastes (aldri «ingen eksterne»)", async () => {
    expect([...(await reader().readExternalOwnerTenants([OWNED, EXTERNAL, EXT_CONN, "t-finnes-ikke"]))].sort()).toEqual([EXTERNAL, EXT_CONN].sort());
    expect(await reader().readExternalOwnerTenants([])).toEqual([]);
    await expect(new PgOrgFactsReader(await deadPool()).readExternalOwnerTenants([OWNED])).rejects.toThrow();
  });
});

describe("WP-MC9 planlegger mot DB: eierskap og livssyklus i beslutningen", () => {
  it("delt eier-credential-sveip (Stripe): eierkontrollert og personlig tas med, ekstern og uten profil ekskluderes med riktig kode", async () => {
    const { rt } = build();
    const plan = await rt.plan("stripe-payment-sync", [OWNED, EXTERNAL, NO_PROFILE, PERSONAL]);
    expect(plan.targets).toEqual([OWNED, PERSONAL]);
    expect(plan.excluded).toEqual([{ tenant_id: EXTERNAL, code: "external_org_shared_credential" }, { tenant_id: NO_PROFILE, code: "org_profile_missing" }]);
    expect(plan.unavailable).toEqual([]);
  });

  it("alle livssyklustilstander: eierkontrollert tas alltid med, ekstern ekskluderes alltid for credential-sveip og tas alltid med for rent org-internt vedlikehold (livssyklus er ikke en del av avgjørelsen)", async () => {
    const { rt } = build();
    for (const state of ORG_LIFECYCLE_STATES) {
      const owned = lifecycleOwned(state);
      const ext = lifecycleExternal(state);
      expect((await rt.plan("stripe-payment-sync", [owned, ext])).targets, state).toEqual([owned]);
      expect((await rt.plan("business-scoring-recalc", [owned, ext])).targets, state).toEqual([owned, ext]);
    }
  });

  it("alle 24 sveip for alle fire arter: personlig tenant er alltid med; eierkontrollert alltid med (MC6a av); ekstern og uten profil kun for de tretten rene org-interne", async () => {
    const { rt } = build();
    const internal: string[] = [];
    for (const [name, row] of SWEEP_REGISTRY) {
      const plan = await rt.plan(name, [OWNED, EXTERNAL, NO_PROFILE, PERSONAL]);
      const isInternal = row.identity !== "owner" && row.audience !== "owner" && !row.uses_model && row.credentials === "none";
      if (isInternal) internal.push(name);
      expect(plan.targets, name).toEqual(isInternal ? [OWNED, EXTERNAL, NO_PROFILE, PERSONAL] : [OWNED, PERSONAL]);
      expect(plan.excluded.map((e) => e.tenant_id), name).toEqual(isInternal ? [] : [EXTERNAL, NO_PROFILE]);
    }
    expect(internal.sort()).toEqual(INTERNAL_SWEEPS);
    expect(INTERNAL_SWEEPS).toHaveLength(13);
  });

  it("de to omklassifiserte sveipene (F3): en ekstern org og en org uten profil tas med i memory-reembed-sweep og vision-maintenance-sweep mot den ekte radlesingen, og ingen revisjonsrad skrives; memory-retention-sweep ekskluderes fortsatt", async () => {
    const ext = await business(fresh("f3-ext"), "external");
    const noProfile = await business(fresh("f3-nop"), null);
    const { rt } = build();
    for (const name of ["memory-reembed-sweep", "vision-maintenance-sweep"]) {
      const plan = await rt.plan(name, [OWNED, ext, noProfile, PERSONAL]);
      expect(plan.targets, name).toEqual([OWNED, ext, noProfile, PERSONAL]);
      expect(plan.excluded, name).toEqual([]);
    }
    expect(await orgAuditRows(ext)).toEqual([]);
    expect(await orgAuditRows(noProfile)).toEqual([]);
    const retention = await rt.plan("memory-retention-sweep", [OWNED, ext, noProfile, PERSONAL]);
    expect(retention.targets).toEqual([OWNED, PERSONAL]);
    expect(retention.excluded).toEqual([{ tenant_id: ext, code: "external_org_model_egress_unsettled" }, { tenant_id: noProfile, code: "org_profile_missing" }]);
  });

  it("ukjent tenant (ingen rad) er unavailable og blir stående i listen, aldri ekskludert og aldri stille tatt med som personlig", async () => {
    const { rt } = build();
    const plan = await rt.plan("stripe-payment-sync", [OWNED, "t-finnes-ikke"]);
    expect(plan.targets).toEqual([OWNED, "t-finnes-ikke"]);
    expect(plan.unavailable).toEqual(["t-finnes-ikke"]);
    expect(plan.excluded).toEqual([]);
    expect(await rt.admit("stripe-payment-sync", "t-finnes-ikke")).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
  });

  it("en databasefeil (pool som ikke kan brukes) gir unavailable for ALLE tenanter (fail closed), uten å kaste og uten å ekskludere noen", async () => {
    const { rt } = build({ pool: await deadPool() });
    const plan = await rt.plan("stripe-payment-sync", [OWNED, EXTERNAL, PERSONAL]);
    expect(plan.unavailable).toEqual([OWNED, EXTERNAL, PERSONAL]);
    expect(plan.excluded).toEqual([]);
    expect(plan.targets).toEqual([OWNED, EXTERNAL, PERSONAL]);
    expect(await rt.admit("business-scoring-recalc", OWNED)).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
  });

  it("plan ⊆ den gamle katalogen for ALLE 24 sveip, mot de ekte katalogfunksjonene: samme rekkefølge, aldri utvidet, hver tenant enten med eller ekskludert", async () => {
    const business200 = await listBusinessTenantIds(app, 200);
    const all200 = await listAllTenantIds(app, 200);
    expect(business200.length).toBeGreaterThan(10);
    expect(all200.length).toBeGreaterThan(business200.length);
    const { rt } = build();
    for (const [name, row] of SWEEP_REGISTRY) {
      const legacy = row.catalog === "business" ? business200 : all200;
      const plan = await rt.plan(name, legacy);
      expect(plan.targets.every((t) => legacy.includes(t)), name).toBe(true);
      expect(plan.targets, name).toEqual(legacy.filter((t) => !plan.excluded.some((e) => e.tenant_id === t)));
      expect(plan.targets.length + plan.excluded.length, name).toBe(legacy.length);
      expect(plan.unavailable, name).toEqual([]);
    }
  });

  it("personlige tenanter er kun i alle-katalogen, og de berøres aldri av noe sveip", async () => {
    expect(await listBusinessTenantIds(app, 200)).not.toContain(PERSONAL);
    expect(await listAllTenantIds(app, 200)).toContain(PERSONAL);
    const { rt } = build();
    for (const [name] of SWEEP_REGISTRY) expect((await rt.admit(name, PERSONAL)).kind, name).toBe("include");
  });
});

describe("WP-MC9 planlegger mot DB: personlig tenant MED en profilrad (F2, fiksrunde 1: inkonsistente data feiler lukket)", () => {
  /** En `person`-tenant med en `organizations`-rad: ingen app-vei lager den, men databasen hindrer den ikke (replika-rolle som i resten av filen). */
  const personWithRow = async (relation: "owner_controlled" | "external"): Promise<string> => {
    const tenant = await personTenant(fresh(`pr-${relation}`));
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, relation]);
    return tenant;
  };
  const isInternal = (row: SweepFanoutSpec): boolean => row.identity !== "owner" && row.audience !== "owner" && !row.uses_model && row.credentials === "none";

  it("profilen leses også for en personlig tenant (ingen ny lesing): art `other` med profilen, og uten rad som før", async () => {
    const ext = await personWithRow("external");
    expect(await new PgOrgFactsReader(app).readOrg(ext)).toEqual({ tenant_kind: "other", profile: { ownership_relation: "external", lifecycle_state: "active" } });
    expect(await new PgOrgFactsReader(app).readOrg(PERSONAL)).toEqual({ tenant_kind: "other", profile: null });
  });

  it("en `person`-tenant med en `external` organizations-rad ekskluderes fra memory-retention-sweep (modell) men beholder location-retention-sweep (org-internt), og revisjonen står i dens egen tenant", async () => {
    const ext = await personWithRow("external");
    const { rt } = build();
    expect(await rt.admit("memory-retention-sweep", ext)).toEqual({ kind: "exclude", code: "external_org_model_egress_unsettled" });
    expect(await rt.admit("location-retention-sweep", ext)).toEqual({ kind: "include" });
    const rows = await orgAuditRows(ext);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "org_runtime.fanout_excluded", decision: "DENY", reason: "external_org_model_egress_unsettled", person_id: "system" });
    expect(rows[0]?.payload).toMatchObject({ sweep: "memory-retention-sweep", retention: true, retention_effect: "not_run" });
  });

  it("alle 24 sveip: en `person`-tenant med `external` rad får akkurat det en ekstern business-tenant får, mens en `person`-tenant UTEN rad er uendret med i alle 24", async () => {
    const ext = await personWithRow("external");
    const { rt } = build();
    let included = 0;
    for (const [name, row] of SWEEP_REGISTRY) {
      const plan = await rt.plan(name, [ext, PERSONAL]);
      expect(plan.targets, name).toEqual(isInternal(row) ? [ext, PERSONAL] : [PERSONAL]);
      expect(plan.excluded.map((e) => e.tenant_id), name).toEqual(isInternal(row) ? [] : [ext]);
      expect(await rt.admit(name, ext), name).toEqual(await rt.admit(name, EXTERNAL));
      expect(plan.unavailable, name).toEqual([]);
      if (isInternal(row)) included += 1;
    }
    expect(included).toBe(INTERNAL_SWEEPS.length);
  });

  it("en `person`-tenant med en `owner_controlled` rad er uendret med i alle 24, også med MC6a enforce og en tilbakekalt tilkobling (ingen V3), mens en business-tenant i samme situasjon ekskluderes", async () => {
    const person = await personWithRow("owner_controlled");
    const dead = await stripeConnection(person, "prod");
    await kit.registry.revoke(person, dead.connection_id, "owner_decision", ACTOR);
    const { rt } = build({ connectionsMode: "enforce" });
    for (const [name] of SWEEP_REGISTRY) expect(await rt.admit(name, person), name).toEqual({ kind: "include" });
    expect(await rt.admit("stripe-payment-sync", CONN_DEAD)).toEqual({ kind: "exclude", code: "connection_not_usable" });
  });

  it("per_org (syntetisk rad): en `person`-tenant med `external` rad og en brukbar EGEN rad tas med, uten rad ekskluderes den: tilkoblingsfaktaene leses også for den", async () => {
    const withOwn = await personWithRow("external");
    await stripeConnection(withOwn, "prod");
    const without = await personWithRow("external");
    const { rt } = build({ registry: registryWithPerOrg() });
    expect(await rt.admit("test-per-org-sweep", withOwn)).toEqual({ kind: "include" });
    expect(await rt.admit("test-per-org-sweep", without)).toEqual({ kind: "exclude", code: "external_org_no_own_connection" });
  });

  it("en personlig tenant med en `external` rad i owner_tenants ekskluderes fra ALLE sveip (A6 uendret)", async () => {
    const ext = await personWithRow("external");
    const { rt } = build({ ownerTenants: [ext] });
    for (const [name] of SWEEP_REGISTRY) expect(await rt.admit(name, ext), name).toEqual({ kind: "exclude", code: "external_tenant_in_owner_tenants" });
  });
});

describe("WP-MC9 planlegger mot DB: tilkoblinger og miljø (V3 og per_org)", () => {
  const conns = [CONN_OK, CONN_NONE, CONN_STAGE, CONN_DEAD];

  it("MC6a av: ingen tilkobling leses og alle tas med, også tenanten med en tilbakekalt rad", async () => {
    const { rt } = build({ connectionsMode: "off" });
    expect((await rt.plan("stripe-payment-sync", conns)).targets).toEqual(conns);
  });

  it("MC6a enforce og observe: kun tenanten med en tilbakekalt rad i prosessmiljøet ekskluderes (connection_not_usable); ingen rad og en rad i et annet miljø er legacy og tas med", async () => {
    for (const connectionsMode of ["observe", "enforce"] as const) {
      const { rt } = build({ connectionsMode });
      const plan = await rt.plan("stripe-payment-sync", conns);
      expect(plan.targets, connectionsMode).toEqual([CONN_OK, CONN_NONE, CONN_STAGE]);
      expect(plan.excluded, connectionsMode).toEqual([{ tenant_id: CONN_DEAD, code: "connection_not_usable" }]);
    }
  });

  it("miljøet er en del av oppslaget: i staging er det staging-raden som teller, og prod-raden er ikke en kandidat", async () => {
    const { rt } = build({ connectionsMode: "enforce", environment: "staging" });
    const plan = await rt.plan("stripe-payment-sync", conns);
    expect(plan.excluded).toEqual([]);
    expect(plan.targets).toEqual(conns);
  });

  it("sveip uten connector-ider påvirkes aldri av en tilbakekalt tilkobling", async () => {
    const { rt } = build({ connectionsMode: "enforce" });
    expect((await rt.plan("business-scoring-recalc", conns)).targets).toEqual(conns);
  });

  it("hver tilkoblingstilstand (kun én rad): pending, active og degraded tas med; suspended, revoked og retired ekskluderes", async () => {
    const make = async (state: string): Promise<string> => {
      const tenant = await business(fresh(`st-${state}`), "owner_controlled");
      if (state === "pending") {
        const ref = await kit.secretRef(tenant, "prod", "stripe");
        await kit.register({ tenant_id: tenant, connector_id: "stripe", mode: "restricted_finance", data_class: "SECRET_RESTRICTED", secret_ref_id: ref });
        return tenant;
      }
      const row = await stripeConnection(tenant, "prod");
      if (state === "degraded") await kit.registry.recordVerification(tenant, row.connection_id, { outcome: "failed" }, ACTOR);
      if (state === "suspended") await kit.registry.suspend(tenant, row.connection_id, "owner_decision", ACTOR);
      if (state === "revoked") await kit.registry.revoke(tenant, row.connection_id, "owner_decision", ACTOR);
      if (state === "retired") await kit.registry.retire(tenant, row.connection_id, "owner_decision", ACTOR);
      return tenant;
    };
    const expected: Record<string, boolean> = { pending: true, active: true, degraded: true, suspended: false, revoked: false, retired: false };
    const { rt } = build({ connectionsMode: "enforce" });
    for (const [state, included] of Object.entries(expected)) {
      const tenant = await make(state);
      expect(await rt.admit("stripe-payment-sync", tenant), state).toEqual(included ? { kind: "include" } : { kind: "exclude", code: "connection_not_usable" });
    }
  });

  it("per_org (syntetisk rad): ekstern org med en brukbar EGEN rad i prosessmiljøet tas med; uten rad, tilbakekalt og rad i feil miljø ekskluderes", async () => {
    const { rt } = build({ registry: registryWithPerOrg() });
    const plan = await rt.plan("test-per-org-sweep", [EXT_CONN, EXTERNAL, EXT_DEAD, EXT_STAGE, OWNED]);
    expect(plan.targets).toEqual([EXT_CONN, OWNED]);
    expect(plan.excluded).toEqual([
      { tenant_id: EXTERNAL, code: "external_org_no_own_connection" }, { tenant_id: EXT_DEAD, code: "external_org_no_own_connection" }, { tenant_id: EXT_STAGE, code: "external_org_no_own_connection" }
    ]);
  });

  it("per_org i staging: staging-raden er nå den brukbare (miljøet er en del av oppslaget)", async () => {
    const { rt } = build({ registry: registryWithPerOrg(), environment: "staging" });
    const plan = await rt.plan("test-per-org-sweep", [EXT_CONN, EXT_STAGE]);
    expect(plan.targets).toEqual([EXT_STAGE]);
    expect(plan.excluded).toEqual([{ tenant_id: EXT_CONN, code: "external_org_no_own_connection" }]);
  });

  it("per_org uten profil (ukjent eierskap): uten egen rad ekskluderes tenanten med org_profile_missing", async () => {
    const tenant = await business(fresh("pp"), null);
    const { rt } = build({ registry: registryWithPerOrg() });
    expect(await rt.admit("test-per-org-sweep", tenant)).toEqual({ kind: "exclude", code: "org_profile_missing" });
  });
});

describe("WP-MC9 planlegger mot DB: revisjon i orgens EGEN tenant", () => {
  it("enforce skriver org_runtime.fanout_excluded (DENY, system) i den ekskluderte orgens tenant, og i INGEN annen", async () => {
    const owned = await business(fresh("au-own"), "owner_controlled");
    const ext = await business(fresh("au-ext"), "external");
    const noProfile = await business(fresh("au-nop"), null);
    const person = await personTenant(fresh("au-per"));
    const { rt } = build();
    await rt.plan("stripe-payment-sync", [owned, ext, noProfile, person]);
    const extRows = await orgAuditRows(ext);
    expect(extRows).toHaveLength(1);
    expect(extRows[0]).toMatchObject({ type: "org_runtime.fanout_excluded", decision: "DENY", reason: "external_org_shared_credential", person_id: "system", actor_kind: "system" });
    expect(extRows[0]?.payload).toEqual({ mode: "enforce", sweep: "stripe-payment-sync", code: "external_org_shared_credential", environment: "prod", retention: false });
    const noProfileRows = await orgAuditRows(noProfile);
    expect(noProfileRows).toHaveLength(1);
    expect(noProfileRows[0]).toMatchObject({ type: "org_runtime.fanout_excluded", decision: "DENY", reason: "org_profile_missing", person_id: "system", actor_kind: "system" });
    expect(await orgAuditRows(owned)).toEqual([]);
    expect(await orgAuditRows(person)).toEqual([]);
    const owners = (await admin.query("SELECT DISTINCT tenant_id FROM audit_events WHERE type LIKE 'org_runtime.%' AND tenant_id = ANY($1::text[]) ORDER BY 1", [[owned, ext, noProfile, person]])).rows.map((r: { tenant_id: string }) => r.tenant_id);
    expect(owners).toEqual([ext, noProfile].sort());
  });

  it("raden er synlig i orgens egen kontekst og usynlig fra en annen orgs (RLS), og nyttelasten bærer verken tenant-id eller innhold", async () => {
    const owned = await business(fresh("is-own"), "owner_controlled");
    const ext = await business(fresh("is-ext"), "external");
    const { rt } = build();
    await rt.plan("vipps-payment-sync", [owned, ext]);
    const count = (tenant: string): Promise<number> => withTenantTransaction(app, tenant, async (c) => (await c.query("SELECT count(*)::int AS n FROM audit_events WHERE type LIKE 'org_runtime.%'")).rows[0].n as number);
    expect(await count(ext)).toBe(1);
    expect(await count(owned)).toBe(0);
    const payloads = (await orgAuditRows(ext)).map((r) => r.payload);
    expect(JSON.stringify(payloads)).not.toContain(ext);
    expect(payloads.map((p) => Object.keys(p).sort())).toEqual([["code", "environment", "mode", "retention", "sweep"]]);
  });

  it("dedupe: gjentatte planer og admit samme dag gir ÉN rad per (sveip, tenant, kode)", async () => {
    const ext = await business(fresh("dd"), "external");
    const { rt } = build();
    for (let i = 0; i < 3; i += 1) await rt.plan("vipps-payment-sync", [ext]);
    await rt.admit("vipps-payment-sync", ext);
    expect(await orgAuditRows(ext)).toHaveLength(1);
    await rt.admit("neonomics-sweep", ext);
    expect(await orgAuditRows(ext)).toHaveLength(2);
  });

  it("dedupe er per prosess (PARTIAL, meldt): en ny prosess (ny runtime) skriver en ny rad for samme sveip, tenant og kode samme dag", async () => {
    const ext = await business(fresh("dp"), "external");
    await build().rt.plan("vipps-payment-sync", [ext]);
    await build().rt.plan("vipps-payment-sync", [ext]);
    expect(await orgAuditRows(ext)).toHaveLength(2);
  });

  it("observe skriver org_runtime.would_exclude (ALLOW) og endrer ikke listen", async () => {
    const ext = await business(fresh("ob"), "external");
    const { rt } = build({ mode: "observe" });
    const plan = await rt.plan("wallester-sweep", [ext]);
    expect(plan.targets).toEqual([ext]);
    expect(plan.excluded).toEqual([{ tenant_id: ext, code: "external_org_shared_credential" }]);
    const rows = await orgAuditRows(ext);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "org_runtime.would_exclude", decision: "ALLOW", reason: "external_org_shared_credential", person_id: "system", actor_kind: "system" });
    expect(rows[0]?.payload).toEqual({ mode: "observe", sweep: "wallester-sweep", code: "external_org_shared_credential", environment: "prod", retention: false });
  });

  it("kun det ene retensjonssveipet en ekstern org ikke får (memory-retention, LLM-konsolidering) sier i klartekst at oppbevaringen ikke kjørte; de andre seks retensjonssveipene (også vision-maintenance, F3, og EV11-utfallslagersveipet, WP-MC9a) kjører og skriver ingenting", async () => {
    const ext = await business(fresh("rt"), "external");
    const { rt } = build();
    const retention = [...SWEEP_REGISTRY].filter(([, row]) => row.retention).map(([name]) => name);
    expect(retention).toHaveLength(7);
    expect(retention).toContain("evolution-outcome-ledger-sweep");
    for (const name of retention) await rt.plan(name, [ext]);
    const rows = await orgAuditRows(ext);
    expect(rows.map((r) => r.payload["sweep"]).sort()).toEqual(["memory-retention-sweep"]);
    for (const row of rows) {
      expect(row.payload).toMatchObject({ retention: true, retention_effect: "not_run", code: "external_org_model_egress_unsettled" });
      expect(String(row.payload["note"])).toMatch(/ikke/);
      expect(String(row.payload["note"])).toMatch(/policy/);
    }
  });

  it("observe: retensjonssveip sier at oppbevaringen ville ikke ha kjørt", async () => {
    const ext = await business(fresh("rto"), "external");
    const { rt } = build({ mode: "observe" });
    await rt.plan("memory-retention-sweep", [ext]);
    const rows = await orgAuditRows(ext);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ mode: "observe", retention: true, retention_effect: "would_not_run" });
    expect(String(rows[0]?.payload["note"])).toMatch(/ville ikke/);
  });

  it("audit-sinken alene: en rad per kall i orgens egen tenant, kun faste felt (ingen fritekst) i nyttelasten", async () => {
    const owned = await business(fresh("sk"), "owner_controlled");
    const sink = new PgOrgRuntimeAuditSink(app);
    await sink.record({ tenant_id: owned, type: "org_runtime.fanout_excluded", sweep: "stripe-payment-sync", code: "connection_not_usable", mode: "enforce", environment: "recovery", retention: false });
    const rows = await orgAuditRows(owned);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]?.payload ?? {}).sort()).toEqual(["code", "environment", "mode", "retention", "sweep"]);
  });

  it("en revisjon som feiler (injisert) endrer ikke avgjørelsen og skriver ingenting", async () => {
    const ext = await business(fresh("af"), "external");
    const { rt } = build({ audit: { record: () => Promise.reject(new Error("audit_down")) } });
    const plan = await rt.plan("vipps-payment-sync", [ext]);
    expect(plan.targets).toEqual([]);
    expect(plan.excluded).toEqual([{ tenant_id: ext, code: "external_org_shared_credential" }]);
    expect(await orgAuditRows(ext)).toEqual([]);
  });
});

describe("WP-MC9 planlegger mot DB: cache som utløper mot en endring i databasen", () => {
  it("en org som BLIR ekstern slår inn først når cachen har utløpt, og en som slutter å være ekstern slipper inn igjen", async () => {
    const tenant = await business(fresh("flip"), "owner_controlled");
    const { rt, clock } = build();
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    await setRelation(tenant, "external");
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    clock.ms += 29_999;
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    clock.ms += 1;
    expect(await rt.admit("stripe-payment-sync", tenant)).toEqual({ kind: "exclude", code: "external_org_shared_credential" });
    await setRelation(tenant, "owner_controlled");
    clock.ms += 30_000;
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
  });

  it("en suspendert tilkobling slår inn etter at cachen har utløpt, og gjenopptakelse slipper tenanten inn igjen", async () => {
    const tenant = await business(fresh("v3c"), "owner_controlled");
    const row = await stripeConnection(tenant, "prod");
    const { rt, clock } = build({ connectionsMode: "enforce" });
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    await kit.registry.suspend(tenant, row.connection_id, "owner_decision", ACTOR);
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    clock.ms += 30_000;
    expect(await rt.admit("stripe-payment-sync", tenant)).toEqual({ kind: "exclude", code: "connection_not_usable" });
    await kit.registry.resume(tenant, row.connection_id, "owner_decision", ACTOR);
    clock.ms += 30_000;
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
  });

  it("uten cache (TTL 0) slår en endring inn umiddelbart", async () => {
    const tenant = await business(fresh("nocache"), "owner_controlled");
    const { rt } = build({ cacheTtlMs: 0 });
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("include");
    await setRelation(tenant, "external");
    expect((await rt.admit("stripe-payment-sync", tenant)).kind).toBe("exclude");
  });
});

describe("WP-MC9 planlegger mot DB: A6, en ekstern org i prosessens owner_tenants (PCF-3-02)", () => {
  it("funnet ekskluderer orgen fra ALLE 24 sveip (også de rene org-interne), signalet sendes ÉN gang, og den eierkontrollerte i owner_tenants er uberørt", async () => {
    const owned = await business(fresh("a6-own"), "owner_controlled");
    const ext = await business(fresh("a6-ext"), "external");
    const { rt, signals } = build({ ownerTenants: [owned, ext] });
    for (const [name] of SWEEP_REGISTRY) {
      expect(await rt.admit(name, ext), name).toEqual({ kind: "exclude", code: "external_tenant_in_owner_tenants" });
      expect((await rt.admit(name, owned)).kind, name).toBe("include");
    }
    expect(signals).toEqual([{ kind: "external_tenant_in_owner_tenants", count: 1 }]);
    expect(await orgAuditRows(owned)).toEqual([]);
  });

  it("revisjonen for funnet står i den eksterne orgens egen tenant, med koden external_tenant_in_owner_tenants", async () => {
    const ext = await business(fresh("a6-aud"), "external");
    const { rt } = build({ ownerTenants: [ext] });
    await rt.plan("business-scoring-recalc", [ext]);
    const rows = await orgAuditRows(ext);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "org_runtime.fanout_excluded", decision: "DENY", reason: "external_tenant_in_owner_tenants", person_id: "system" });
    expect(rows[0]?.payload).toMatchObject({ sweep: "business-scoring-recalc", code: "external_tenant_in_owner_tenants" });
  });

  it("en org som BLIR ekstern etter oppstart og står i owner_tenants fanges ved neste cache-oppfriskning (prosessen stoppes ikke)", async () => {
    const tenant = await business(fresh("a6-flip"), "owner_controlled");
    const { rt, clock, signals } = build({ ownerTenants: [tenant] });
    expect((await rt.admit("business-scoring-recalc", tenant)).kind).toBe("include");
    await setRelation(tenant, "external");
    clock.ms += 30_000;
    expect(await rt.admit("business-scoring-recalc", tenant)).toEqual({ kind: "exclude", code: "external_tenant_in_owner_tenants" });
    expect(signals).toEqual([{ kind: "external_tenant_in_owner_tenants", count: 1 }]);
  });

  it("uten owner_tenants gjøres ingen revalidering: en ekstern org som ikke er oppgitt påvirkes kun av de vanlige reglene, og ingen signal sendes", async () => {
    const ext = await business(fresh("a6-none"), "external");
    const { rt, signals } = build({ ownerTenants: [] });
    expect((await rt.admit("business-scoring-recalc", ext)).kind).toBe("include");
    expect(signals).toEqual([]);
  });

  it("en databasefeil i revalideringen er unavailable (fail closed) for en tenant i owner_tenants, men ikke for en som ikke står der", async () => {
    const owned = await business(fresh("a6-fail"), "owner_controlled");
    const { rt } = build({
      ownerTenants: [owned],
      facts: {
        readOrg: () => Promise.resolve({ tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } }),
        readExternalOwnerTenants: () => Promise.reject(new Error("db_down")),
        readConnections: () => Promise.resolve({ kind: "not_read" })
      }
    });
    expect(await rt.admit("business-scoring-recalc", owned)).toEqual({ kind: "unavailable", code: "org_facts_unavailable" });
    expect((await rt.admit("business-scoring-recalc", "t-ikke-i-owner-tenants")).kind).toBe("include");
  });
});
