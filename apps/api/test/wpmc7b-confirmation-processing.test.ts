import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfirmationStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-MC7b: ekte `/confirmations`-rute og ekte `ConfirmationStore` mot Postgres. Kallet svarer at en signert godkjenning mangler (ingenting er utført), mens noe annet skjer underveis: eierens nei, eller enheten som besluttet blir tilbakekalt.
 * Kan kortet da ikke settes tilbake, skrives verken resultat eller utførelsestid, og svaret er det vanlige «ikke lenger ventende».
 */
const TENANT = "tenant-wpmc7b-proc";
const OWNER = "person-wpmc7b-proc";
const CREATOR = "dev-wpmc7b-proc-mac";
const DECIDER = "dev-wpmc7b-proc-web";
const SECOND_DECIDER = "dev-wpmc7b-proc-phone";
const NOT_PENDING = { status: 404, body: { error: "not_pending", reason: "confirmation_not_pending_or_expired" } };
const REQUEST = { contract_version: 2, tool_id: "finance_stripe", action: "submit_refund", reason: "approval_required" };

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let store: ConfirmationStore;
let url = "";
let close: (() => Promise<void>) | undefined;
/** Enheten grantet tilhører (den som beslutter). */
let device = DECIDER;
/** Det som skjer mens kallet behandles. */
let during: () => Promise<void> = async () => undefined;
let calls = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc7b-proc-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_wpmc7b_proc LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_wpmc7b_proc");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'MC7b', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}');
    INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('${CREATOR}', '${TENANT}', '${OWNER}', 'mac'), ('${DECIDER}', '${TENANT}', '${OWNER}', 'mac'), ('${SECOND_DECIDER}', '${TENANT}', '${OWNER}', 'iphone');
  `);
  app = createPool({ ...base, user: "jarvis_wpmc7b_proc", password: "pw2" });
  store = new ConfirmationStore(app);
  const deps = {
    grants: { verify: async () => ({ ok: true, grant: { person_id: OWNER, tenant_id: TENANT, memory_space: "personal", session_id: "s-proc", device_id: device, channel: "web", auth_strength: "signed" } }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: i["memory_space"] } }) },
    executive: { gateway: { get: () => undefined, execute: async () => { calls += 1; await during(); return { ok: false, reason: "approval_required", approval_request: REQUEST }; } } },
    confirmations: store
  } as unknown as ApiDeps;
  const server = createApiServer(deps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
}, 240_000);

afterAll(async () => {
  await close?.();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

beforeEach(() => { device = DECIDER; during = async () => undefined; calls = 0; });

async function decide(id: string, decision: "approve" | "reject"): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${url}/confirmations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "grant", action: "decide", parameters: { confirmation_id: id, decision } }) });
  return { status: res.status, body: await res.json() };
}
async function card(n: number): Promise<string> {
  const created = await store.requestPending({ tool_id: "finance_stripe", action: "submit_refund", parameters: { tenant_id: TENANT, refund_id: `ref-proc-${n}` } }, { tenant_id: TENANT, person_id: OWNER, device_id: CREATOR }, ["wpmc7b"]);
  return created.confirmation_id;
}
const rowOf = async (id: string): Promise<{ status: string; executed: boolean; result: unknown }> =>
  (await admin.query("SELECT status, executed_at IS NOT NULL AS executed, result FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0] as { status: string; executed: boolean; result: unknown };

describe("godkjenning der signaturen mangler", () => {
  it("uten endringer underveis: 409 med `approval_request`, og kortet venter igjen uten resultat", async () => {
    const id = await card(1);
    const res = await decide(id, "approve");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { confirmation_id: id, executed: false }, approval_request: REQUEST });
    expect(await rowOf(id)).toEqual({ status: "pending", executed: false, result: null });
  });

  it("avvist mens kallet behandles: 404 `not_pending` uten `approval_request`, og verken resultat eller utførelsestid skrives", async () => {
    const id = await card(2);
    let rejection: { status: number; body: unknown } | undefined;
    during = async () => { rejection = await decide(id, "reject"); };
    expect(await decide(id, "approve")).toEqual(NOT_PENDING);
    expect(calls).toBe(1);
    expect(rejection).toEqual({ status: 200, body: { ok: true, data: { confirmation_id: id, decision: "reject", approval_in_progress: true } } });
    expect(await rowOf(id)).toEqual({ status: "rejected", executed: false, result: null });
  });

  it("enheten som besluttet tilbakekalles mens kallet behandles: samme svar, og verken resultat eller utførelsestid skrives", async () => {
    const id = await card(3);
    device = SECOND_DECIDER;
    during = async () => { await admin.query("UPDATE devices SET revoked_at = now() WHERE device_id = $1", [SECOND_DECIDER]); };
    expect(await decide(id, "approve")).toEqual(NOT_PENDING);
    expect(calls).toBe(1);
    expect(await rowOf(id)).toEqual({ status: "consumed", executed: false, result: null });
  });
});
