import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ORG_LIFECYCLE_STATES } from "@jarvis/contracts";
import { createOrgWriteGate, createPool, listBusinessTenantIds, runMigrations, setBusinessTenantCatalogFilter } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MC_MEMBERSHIP_OFF, startMcMembershipV2 } from "../src/mc-membership.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC2 fiks-runde 1 (M2): livssyklusen stenger flere skrivere enn ToolGateway når flagget er PÅ.
 *  A. `POST /tasks/submit` bruker SAMME skriveport (`orgWriteGate`): en organisasjon uten skrivetilgang får 403 `task_rejected` FØR oppgaven sendes inn; active og tenant uten profil er uendret.
 *  B. flagg AV (ingen port i `orgMembershipV2`, eller ingen `orgMembershipV2`): ruten er som før, uansett livssyklus.
 *  C. porten feiler LUKKET (`org_write_gate_unavailable`) når livssyklusen ikke kan leses; svaret er 503 (midlertidig feil), ikke 403 (WP-MC9).
 *  D. oppstarten (`startMcMembershipV2`) gir samme port til verktøykall og rute og installerer tenant-katalogfilteret KUN med flagget PÅ; AV (`MC_MEMBERSHIP_OFF`) installerer ingenting.
 *  E. (WP-MC9) `POST /incidents/repair` går rett til `TaskService` og bruker SAMME port: ingen betalt kodejobb for en organisasjon uten skrivetilgang.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let broken: pg.Pool;
let urlOff = "";
let urlNoGate = "";
let urlOn = "";
let urlBroken = "";
const closers: Array<() => Promise<void>> = [];
const submitted: string[] = [];
let seq = 0;

const GRANTS: Record<string, { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string }> = {};

function makeDeps(extra: Partial<ApiDeps>): ApiDeps {
  return {
    grants: {
      verify: async (token: string) => (GRANTS[token] ? { ok: true, grant: { ...GRANTS[token], memory_space: "business", device_id: "d1" } } : { ok: false, reason: "grant_invalid" })
    },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    owner: { tenant_id: "tenant-wpmc2-f1t-owner", person_id: "person-wpmc2-f1t-owner" },
    tasks: { submit: async (identity: { tenant_id: string }) => { submitted.push(identity.tenant_id); return { ok: true, value: { task_id: `task-${submitted.length}` } }; } },
    ...extra
  } as unknown as ApiDeps;
}

async function listen(deps: ApiDeps): Promise<string> {
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc2-f1t-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc2_f1t LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc2_f1t");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_wpmc2_f1t", password: "pw2" });
  // en pool mot en port uten lytter: livssyklusen kan ikke leses (portens feil-lukket-gren)
  broken = new pg.Pool({ host: "127.0.0.1", port: 1, database: "jarvis_test", user: "jarvis_wpmc2_f1t", password: "pw2", connectionTimeoutMillis: 800, max: 1 });
  broken.on("error", () => undefined);
  urlOff = await listen(makeDeps({}));
  urlNoGate = await listen(makeDeps({ orgMembershipV2: { ownerTenants: [] } }));
  urlOn = await listen(makeDeps({ orgMembershipV2: { ownerTenants: [], orgWriteGate: createOrgWriteGate(app) } }));
  urlBroken = await listen(makeDeps({ orgMembershipV2: { ownerTenants: [], orgWriteGate: createOrgWriteGate(broken) } }));
}, 240_000);

afterEach(() => {
  setBusinessTenantCatalogFilter(undefined);
});

afterAll(async () => {
  for (const c of closers) await c();
  await app?.end();
  await broken?.end().catch(() => undefined);
  await admin?.end();
  await stop?.();
}, 120_000);

/** En business-tenant (med eller uten profil i gitt tilstand) og et grant-token som peker på den. */
async function tenantWithGrant(state: string | null): Promise<{ tenant: string; token: string }> {
  seq += 1;
  const tenant = `t-f1t-${seq}`;
  const person = `p-f1t-${seq}`;
  const token = `grant-${seq}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', '{owner}')", [person, tenant]);
  if (state !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, person, state]);
  GRANTS[token] = { person_id: person, tenant_id: tenant, channel: "web", auth_strength: "signed", session_id: `s-${seq}` };
  return { tenant, token };
}

const submit = (base: string, token: string): Promise<Response> =>
  fetch(`${base}/tasks/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, contract: { goal: "x", input: { data: { prompt: "x" } } } }) });
interface Body { error?: string; reason?: string; task_id?: string; request_id?: string }
const body = async (res: Response): Promise<Body> => (await res.json()) as Body;

describe("A: /tasks/submit følger skriveporten (flagg PÅ)", () => {
  it("active og en tenant uten profil tar imot oppgaver; suspended, offboarding, archived, delete_pending og deleted gir 403 task_rejected med årsaken FØR oppgaven sendes inn", async () => {
    for (const state of [null, ...ORG_LIFECYCLE_STATES]) {
      const t = await tenantWithGrant(state);
      const before = submitted.length;
      const res = await submit(urlOn, t.token);
      if (state === null || state === "active") {
        expect(res.status, String(state)).toBe(200);
        expect(await body(res)).toMatchObject({ task_id: expect.stringMatching(/^task-/) });
        expect(submitted.length, `${state}: sendt inn`).toBe(before + 1);
      } else {
        expect(res.status, String(state)).toBe(403);
        expect(await body(res)).toMatchObject({ error: "task_rejected", reason: `org_write_denied:${state}`, request_id: expect.any(String) });
        expect(submitted.length, `${state}: IKKE sendt inn`).toBe(before);
      }
    }
  });

  it("en organisasjon som åpnes igjen tar imot oppgaver igjen (porten leser ferskt, ingen cache)", async () => {
    const t = await tenantWithGrant("suspended");
    expect((await submit(urlOn, t.token)).status).toBe(403);
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE organizations SET lifecycle_state = 'active' WHERE tenant_id = $1", [t.tenant]);
      await c.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, actor_person_id, reason) VALUES ($1, $2, 'suspended', 'active', 'owner', $3, 'åpnet igjen')", [`ev-${t.tenant}`, t.tenant, GRANTS[t.token]?.person_id]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    expect((await submit(urlOn, t.token)).status).toBe(200);
  });
});

describe("B: flagg AV - ruten er som før", () => {
  it("uten orgMembershipV2 og uten port i orgMembershipV2 sendes oppgaven inn uansett livssyklus", async () => {
    for (const base of [urlOff, urlNoGate]) {
      for (const state of ["suspended", "archived", "deleted"]) {
        const t = await tenantWithGrant(state);
        const before = submitted.length;
        const res = await submit(base, t.token);
        expect(res.status, `${state} (${base === urlOff ? "uten orgMembershipV2" : "uten port"})`).toBe(200);
        expect(submitted.length).toBe(before + 1);
      }
    }
  });
});

describe("C: porten feiler lukket", () => {
  it("kan livssyklusen ikke leses, nektes oppgaven med 503 temporarily_unavailable (midlertidig feil) og ingenting sendes inn", async () => {
    const t = await tenantWithGrant("active");
    const before = submitted.length;
    const res = await submit(urlBroken, t.token);
    expect(res.status).toBe(503);
    expect(await body(res)).toMatchObject({ error: "temporarily_unavailable", reason: "org_write_gate_unavailable" });
    expect(submitted.length).toBe(before);
  });
});

describe("E: /incidents/repair følger samme port (ingen betalt kodejobb for en organisasjon uten skrivetilgang)", () => {
  const reads: string[] = [];
  let urlRepair = "";
  let urlRepairBroken = "";
  beforeAll(async () => {
    const incidents = { service: { getIncident: async (tenantId: string) => { reads.push(tenantId); return null; } }, pool: app };
    const deps = (pool: pg.Pool): ApiDeps => makeDeps({ orgMembershipV2: { ownerTenants: [], orgWriteGate: createOrgWriteGate(pool) }, ownerGate: () => true, incidents } as unknown as Partial<ApiDeps>);
    urlRepair = await listen(deps(app));
    urlRepairBroken = await listen(deps(broken));
  });
  const repair = (base: string, token: string): Promise<Response> =>
    fetch(`${base}/incidents/repair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, incident_id: "inc-f1t", repo_url: "https://github.com/example/repo", goal: "g", test_command: ["pnpm", "test"] }) });

  it("suspendert: 403 repair_task_rejected før hendelsen leses og før noen jobb; active slipper gjennom porten (404 siden hendelsen ikke finnes)", async () => {
    const suspended = await tenantWithGrant("suspended");
    const active = await tenantWithGrant("active");
    const before = submitted.length;
    const refused = await repair(urlRepair, suspended.token);
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({ error: "repair_task_rejected", reason: "org_write_denied:suspended" });
    expect(reads).not.toContain(suspended.tenant);
    expect((await repair(urlRepair, active.token)).status).toBe(404);
    expect(reads).toContain(active.tenant);
    expect(submitted.length).toBe(before);
  });

  it("kan livssyklusen ikke leses: 503 og verken lesing eller jobb", async () => {
    const t = await tenantWithGrant("active");
    const res = await repair(urlRepairBroken, t.token);
    expect(res.status).toBe(503);
    expect(await body(res)).toMatchObject({ error: "temporarily_unavailable", reason: "org_write_gate_unavailable" });
    expect(reads).not.toContain(t.tenant);
  });
});

describe("D: oppstarten gir samme port til verktøykall og rute, og installerer katalogfilteret KUN med flagget PÅ", () => {
  const ON = { JARVIS_MC_MEMBERSHIP_V2: "true" };
  const quiet = (): void => undefined;

  it("PÅ: gateway og api deler EN port, og tenant-katalogen utelater en suspendert organisasjon (og tar med active)", async () => {
    const active = await tenantWithGrant("active");
    const suspended = await tenantWithGrant("suspended");
    const runtime = await startMcMembershipV2({ pool: app, ownerTenants: [], env: ON, log: quiet });
    expect(runtime.enabled).toBe(true);
    expect(runtime.gateway.orgWriteGate).toBeTypeOf("function");
    expect(runtime.api.orgMembershipV2?.orgWriteGate).toBe(runtime.gateway.orgWriteGate);
    const ids = await listBusinessTenantIds(app, 1000);
    expect(ids).toContain(active.tenant);
    expect(ids).not.toContain(suspended.tenant);
  });

  it("AV: ingenting installeres (tenant-katalogen er uendret) og alle tre delene er tomme objekter; en mislykket oppstart installerer heller ikke noe", async () => {
    const suspended = await tenantWithGrant("suspended");
    for (const env of [{}, { JARVIS_MC_MEMBERSHIP_V2: "false" }]) {
      const runtime = await startMcMembershipV2({ pool: app, ownerTenants: [], env, log: quiet });
      expect(runtime).toBe(MC_MEMBERSHIP_OFF);
    }
    // WP-SECFIX8: en skrivefeil avviser oppstarten (ingenting installeres)
    for (const raw of ["TRUE", " true", "1"]) await expect(startMcMembershipV2({ pool: app, ownerTenants: [], env: { JARVIS_MC_MEMBERSHIP_V2: raw }, log: quiet }), raw).rejects.toThrow("guard_switch_invalid");
    expect(await listBusinessTenantIds(app, 1000)).toContain(suspended.tenant);
    // ekstern tenant i owner_tenants: vakten kaster FØR filteret installeres
    const ext = await tenantWithGrant("active");
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('jarvis.org_relation_change', 'on', true)");
      await c.query("UPDATE organizations SET ownership_relation = 'external' WHERE tenant_id = $1", [ext.tenant]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    await expect(startMcMembershipV2({ pool: app, ownerTenants: [ext.tenant], env: ON, log: quiet })).rejects.toThrow();
    expect(await listBusinessTenantIds(app, 1000)).toContain(suspended.tenant);
  });
});
