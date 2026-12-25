import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfirmationStore, createPool, runMigrations, type CanonicalCall } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC7b: en godkjent bekreftelse der INGENTING ble utført fordi en signert godkjenning manglet, settes tilbake til ventende (`restoreUnexecuted`), slik at den kan godkjennes igjen MED signatur.
 * Bare: samme person og tenant, status `consumed`, uten resultat, og aldri når enheten som laget eller besluttet den er tilbakekalt.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let store: ConfirmationStore;
const TENANT = "tenant-wpmc7b-conf";
const OTHER_TENANT = "tenant-wpmc7b-other";
const OWNER = "person-wpmc7b-owner";
const OTHER = "person-wpmc7b-other";
const DEVICE = "dev-wpmc7b-conf";
const APPROVER_DEVICE = "dev-wpmc7b-approver";

const owner = { tenant_id: TENANT, person_id: OWNER, device_id: DEVICE };
let n = 0;
const call = (): CanonicalCall => {
  n += 1;
  return { tool_id: "finance_stripe", action: "submit_refund", parameters: { tenant_id: TENANT, refund_id: `ref-${n}` } };
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-wpmc7b-conf-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_wpmc7b_conf LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_wpmc7b_conf");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'MC7b', 'business'), ('${OTHER_TENANT}', 'MC7b annen', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier'), ('${OTHER}', 'Annen');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}'), ('${OTHER}', '${TENANT}'), ('${OWNER}', '${OTHER_TENANT}');
    INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('${DEVICE}', '${TENANT}', '${OWNER}', 'mac'), ('${APPROVER_DEVICE}', '${TENANT}', '${OWNER}', 'iphone');
  `);
  appPool = createPool({ ...base, user: "jarvis_wpmc7b_conf", password: "pw2" });
  store = new ConfirmationStore(appPool);
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const statusOf = async (id: string): Promise<{ status: string; executed: boolean; decided: boolean }> => {
  const row = (await adminPool.query("SELECT status, executed_at IS NOT NULL AS executed, decided_at IS NOT NULL OR consumed_at IS NOT NULL OR decided_by_person_id IS NOT NULL OR decided_via_device_id IS NOT NULL AS decided FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0];
  return row as { status: string; executed: boolean; decided: boolean };
};

async function takenConfirmation(decider = { ...owner, device_id: APPROVER_DEVICE }): Promise<string> {
  const created = await store.requestPending(call(), owner, ["wpmc7b"]);
  expect(await store.approveAndTake(decider, created.confirmation_id)).not.toBeNull();
  return created.confirmation_id;
}

describe("restoreUnexecuted", () => {
  it("setter en tatt, uutført bekreftelse tilbake til ventende (med revisjonsrad), og den kan godkjennes én gang til", async () => {
    const id = await takenConfirmation();
    expect(await statusOf(id)).toEqual({ status: "consumed", executed: false, decided: true });
    expect(await store.restoreUnexecuted(owner, id)).toBe(true);
    expect(await statusOf(id)).toEqual({ status: "pending", executed: false, decided: false });
    expect(await store.peekPending(owner, id)).toEqual({ tool_id: "finance_stripe", action: "submit_refund" });
    const audit = await adminPool.query("SELECT tenant_id, person_id, device_id, payload FROM audit_events WHERE type = 'confirmation.restored' AND payload->>'confirmation_id' = $1", [id]);
    expect(audit.rows).toEqual([{ tenant_id: TENANT, person_id: OWNER, device_id: DEVICE, payload: { confirmation_id: id, reason: "approval_required" } }]);
    expect(await store.approveAndTake(owner, id)).not.toBeNull();
    expect(await store.approveAndTake(owner, id)).toBeNull();
  });

  it("andre gang er det ingenting å gjenopprette, og en ventende eller avvist rad røres ikke", async () => {
    const id = await takenConfirmation();
    expect(await store.restoreUnexecuted(owner, id)).toBe(true);
    expect(await store.restoreUnexecuted(owner, id)).toBe(false);
    expect(await statusOf(id)).toEqual({ status: "pending", executed: false, decided: false });
    const rejected = await store.requestPending(call(), owner, ["wpmc7b"]);
    expect(await store.decide(owner, rejected.confirmation_id, "reject")).toBe(true);
    expect(await store.restoreUnexecuted(owner, rejected.confirmation_id)).toBe(false);
    expect((await statusOf(rejected.confirmation_id)).status).toBe("rejected");
  });

  it("en utført bekreftelse (resultat lagret) blir aldri ventende igjen", async () => {
    const id = await takenConfirmation();
    await store.recordResult(owner, id, { ok: false, reason: "provider_error" });
    expect(await store.restoreUnexecuted(owner, id)).toBe(false);
    expect(await statusOf(id)).toEqual({ status: "consumed", executed: true, decided: true });
  });

  it("kun samme person og tenant", async () => {
    const id = await takenConfirmation();
    expect(await store.restoreUnexecuted({ ...owner, person_id: OTHER }, id)).toBe(false);
    expect(await store.restoreUnexecuted({ ...owner, tenant_id: OTHER_TENANT }, id)).toBe(false);
    expect((await statusOf(id)).status).toBe("consumed");
    // Tenant-betingelsen står i spørringen også der RLS ikke virker (superbruker): en annen tenant gjenoppretter aldri.
    expect(await new ConfirmationStore(adminPool).restoreUnexecuted({ ...owner, tenant_id: OTHER_TENANT }, id)).toBe(false);
    expect((await statusOf(id)).status).toBe("consumed");
  });

  it("er enheten som besluttet eller laget den tilbakekalt i mellomtiden, gjenopprettes den ikke (tilbakekalling er terminal)", async () => {
    const enroll = async (device: string): Promise<void> => {
      await adminPool.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'mac')", [device, TENANT, OWNER]);
    };
    const take = async (creator: string, decider: string): Promise<string> => {
      const created = await store.requestPending(call(), { ...owner, device_id: creator }, ["wpmc7b"]);
      expect(await store.approveAndTake({ ...owner, device_id: decider }, created.confirmation_id)).not.toBeNull();
      return created.confirmation_id;
    };
    for (const device of ["dev-mc7b-c1", "dev-mc7b-d1", "dev-mc7b-c2", "dev-mc7b-d2"]) await enroll(device);
    const deciderRevoked = await take("dev-mc7b-c1", "dev-mc7b-d1");
    const creatorRevoked = await take("dev-mc7b-c2", "dev-mc7b-d2");
    await adminPool.query("UPDATE devices SET revoked_at = now() WHERE device_id = ANY($1)", [["dev-mc7b-d1", "dev-mc7b-c2"]]);
    expect(await store.restoreUnexecuted(owner, deciderRevoked)).toBe(false);
    expect(await store.restoreUnexecuted(owner, creatorRevoked)).toBe(false);
    expect((await statusOf(deciderRevoked)).status).toBe("consumed");
    expect((await statusOf(creatorRevoked)).status).toBe("consumed");
  });
});
