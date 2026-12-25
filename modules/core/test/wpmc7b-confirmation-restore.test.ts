import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfirmationStore, createPool, runMigrations, type CanonicalCall, type PromptGuardPort } from "@jarvis/core";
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

describe("eierens nei mens kortet er under behandling", () => {
  const rejectionsOf = async (id: string): Promise<unknown[]> => (await adminPool.query("SELECT payload FROM audit_events WHERE type = 'confirmation.rejected' AND payload->>'confirmation_id' = $1", [id])).rows.map((r) => r.payload);

  it("nei på et tatt, uutført kort lagres («in_progress»): kortet blir aldri gjenopplivet og kan aldri tas igjen", async () => {
    const id = await takenConfirmation();
    expect(await store.decide(owner, id, "reject")).toBe("in_progress");
    expect((await statusOf(id)).status).toBe("rejected");
    expect(await rejectionsOf(id)).toEqual([{ confirmation_id: id, in_flight: true }]);
    expect(await store.restoreUnexecuted(owner, id)).toBe(false);
    expect(await store.approveAndTake(owner, id)).toBeNull();
    expect((await store.listPending(owner)).map((c) => c.confirmation_id)).not.toContain(id);
  });

  it("nei og gjenoppretting samtidig: uansett rekkefølge ender kortet avvist", async () => {
    for (let round = 0; round < 4; round += 1) {
      const id = await takenConfirmation();
      const restore = (): Promise<unknown> => store.restoreUnexecuted(owner, id);
      const reject = (): Promise<unknown> => store.decide(owner, id, "reject");
      await Promise.all(round % 2 === 0 ? [restore(), reject()] : [reject(), restore()]);
      expect((await statusOf(id)).status, `runde ${round}`).toBe("rejected");
    }
  });

  it("nei på et ventende kort er `true`; på et utført, utløpt, fremmed, allerede avvist eller utførerforbrukt kort `false`, og et `approve` rammer aldri et kort under behandling", async () => {
    const pending = await store.requestPending(call(), owner, ["wpmc7b"]);
    expect(await store.decide(owner, pending.confirmation_id, "reject")).toBe(true);
    expect(await rejectionsOf(pending.confirmation_id)).toEqual([{ confirmation_id: pending.confirmation_id }]);
    expect(await store.decide(owner, pending.confirmation_id, "reject")).toBe(false);

    const executed = await takenConfirmation();
    await store.recordResult(owner, executed, { ok: true });
    expect(await store.decide(owner, executed, "reject")).toBe(false);

    const expired = await takenConfirmation();
    await adminPool.query("UPDATE action_confirmations SET expires_at = now() - interval '1 second' WHERE confirmation_id = $1", [expired]);
    expect(await store.decide(owner, expired, "reject")).toBe(false);
    const stalePending = await store.requestPending(call(), owner, ["wpmc7b"]);
    await adminPool.query("UPDATE action_confirmations SET expires_at = now() - interval '1 second' WHERE confirmation_id = $1", [stalePending.confirmation_id]);
    expect(await store.decide(owner, stalePending.confirmation_id, "reject")).toBe(false);

    const foreign = await takenConfirmation();
    expect(await store.decide({ ...owner, person_id: OTHER }, foreign, "reject")).toBe(false);
    expect(await store.decide(owner, foreign, "approve")).toBe(false);
    expect((await statusOf(foreign)).status).toBe("consumed");

    const executorCall = call();
    const byExecutor = await store.checkAndConsume(executorCall, owner, ["wpmc7b"]);
    const bid = (byExecutor as { confirmation_id: string }).confirmation_id;
    expect(await store.decide(owner, bid, "approve")).toBe(true);
    expect((await store.checkAndConsume(executorCall, owner, ["wpmc7b"])).ok).toBe(true);
    expect(await store.decide(owner, bid, "reject")).toBe(false);
    expect((await statusOf(bid)).status).toBe("consumed");
  });

  it("en feil i prompt-ledgeren etter at kallet er kjørt tar aldri med seg utførelsesresultatet (logges kun med feilnavnet)", async () => {
    const failing = new ConfirmationStore(appPool, undefined, { outcomeOn: async (client: pg.PoolClient) => { await client.query("SELECT 1 / 0"); } } as unknown as PromptGuardPort);
    const id = await takenConfirmation();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await failing.recordResult(owner, id, { ok: true });
      const logged = spy.mock.calls.flat().join(" ");
      expect(logged).toContain("confirmation_prompt_outcome_failed");
      expect(logged).not.toContain("division");
      // uten vakt (flagget AV) er det ingenting å registrere og ingenting å logge
      spy.mockClear();
      await store.recordResult(owner, await takenConfirmation(), { ok: true });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(id)).toMatchObject({ status: "consumed", executed: true });
  });

  it("lyktes utførelsen likevel (etter nei eller et sveip), står kortet `consumed` med resultatet (historikken er sann); feilet den, står det `rejected`", async () => {
    const swept = await takenConfirmation();
    // det et stopp- eller tilbakekallingssveip skriver
    await adminPool.query("UPDATE action_confirmations SET status = 'expired' WHERE confirmation_id = $1", [swept]);
    await store.recordResult(owner, swept, { ok: true });
    expect(await statusOf(swept)).toMatchObject({ status: "consumed", executed: true });
    const succeeded = await takenConfirmation();
    expect(await store.decide(owner, succeeded, "reject")).toBe("in_progress");
    await store.recordResult(owner, succeeded, { ok: true, data: null });
    expect(await statusOf(succeeded)).toMatchObject({ status: "consumed", executed: true });
    const failed = await takenConfirmation();
    expect(await store.decide(owner, failed, "reject")).toBe("in_progress");
    await store.recordResult(owner, failed, { ok: false, reason: "provider_error" });
    expect(await statusOf(failed)).toMatchObject({ status: "rejected", executed: true });
  });
});
