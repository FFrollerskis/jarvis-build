import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, createClassCPipeline, type ClassCAdapter, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { HARNESS_IDENTITY } from "./support/class-c-baseline-harness.ts";
import { startClassCTestDb, type ClassCTestDb } from "./support/class-c-test-db.ts";

/**
 * WP-HARD1 (review A L2 / review B M1): klasse C-pipelinens frigivelser og før-tilstand-oppdateringer er bundet til reservasjonens token (`reservation.at`) med `ledgerReservationBinding: true`, akkurat som klasse D.
 * Uten bindingen kunne en TAPT generasjon (kall A, stanset rett etter reservasjonen) frigi eller overskrive en NYERE reservasjon (kall B, i flukt i leverandørkallet), og et tredje kall C kunne da utføre en 2. mutasjon under samme nøkkel
 * (reviewer Bs probe P-ABA-C: `mutateCalls: 2`). Scenarioet er gjort om til en permanent atferdstest (ekte Postgres, ekte gateway, klasse C-pipeline `enforce`); `wphard1-class-c-token-binding.test.ts` er kildevakten som peker på de fire kallene.
 */
let db: ClassCTestDb;
beforeAll(async () => { db = await startClassCTestDb(); }, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);

class Store implements ToolTransport {
  value = "v0";
  mutateCalls = 0;
  gateB: Promise<void> | undefined;
  async invoke(action: string, parameters: Record<string, JsonValue>): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "read_state") return { data: { value: this.value, rev: 1 } };
    if (action === "mutate") {
      this.mutateCalls += 1;
      if (this.mutateCalls === 1 && this.gateB !== undefined) await this.gateB; // kall B (første mutasjon) henger i leverandørkallet
      else this.value = String(parameters["value"]);
      return { external_id: `ext-${this.mutateCalls}`, data: { value: this.value } };
    }
    throw new Error(`unsupported_${action}`);
  }
}

const readOf = (reads: Record<string, unknown>): { value: string; rev: number } => (reads["s"] as { data: { value: string; rev: number } }).data;
const adapter: ClassCAdapter = {
  key: "gen-c.mutate",
  validate: (p) => (typeof p["target"] === "string" && typeof p["value"] === "string" ? null : "bad_params"),
  before: {
    reads: (p) => [{ id: "s", action: "read_state", parameters: { target: p["target"] ?? null } }],
    judge: (p, reads) => (readOf(reads).value === p["value"] ? { block: "no_change" } : { block: null }),
    snapshot: (_p, reads) => ({ state: { value: readOf(reads).value }, context: { rev: readOf(reads).rev } })
  },
  after: {
    reads: (p) => [{ id: "s", action: "read_state", parameters: { target: p["target"] ?? null } }],
    snapshot: (_p, _m, reads) => ({ state: { value: readOf(reads).value }, context: { rev: readOf(reads).rev } })
  },
  expect: (p) => [{ path: "value", op: "equals", value: p["value"] ?? null }],
  rollback: (p, _m, before) => ({ kind: "compensating_action", steps: [{ tool_id: "gen-c", action: "mutate", parameters: { target: p["target"] ?? null, value: before.state["value"] ?? null } }], note: "tilbake" })
};
const params = z.object({ target: z.string(), value: z.string() }).strict() as unknown as z.ZodType<Record<string, JsonValue>>;

async function row(key: string): Promise<{ status: string; reason: string | null; at: string }> {
  const r = await db.adminPool.query("SELECT status, postcondition_reason AS reason, to_char(executed_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at FROM tool_executions WHERE idempotency_key = $1", [key]);
  return r.rows[0] as never;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("klasse C (enforce, binding PÅ): en tapt generasjon kan ikke frigi en nyere reservasjon (review A L2 / review B M1)", () => {
  it("kall A (stanset etter reservasjonen, så kill switch) flytter ikke kall Bs reservasjon, og et tredje kall C utfører ingen 2. mutasjon mens B er i flukt", async () => {
    const store = new Store();
    const killSwitch = new KillSwitch();
    const controls = new OwnerControls(killSwitch);
    const key = "wphard1-class-c-aba-1";
    let aStalled = false;
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => { releaseA = r; });
    (killSwitch as unknown as { isActiveDurable: () => Promise<boolean> }).isActiveDurable = async () => {
      const st = (await db.adminPool.query("SELECT status FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as { status: string } | undefined;
      if (!aStalled && st?.status === "reserved") { aStalled = true; await aGate; return true; } // A stanser rett etter reservasjonen og får til slutt kill_switch_active
      return false;
    };
    const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"] } });
    const gw = new ToolGateway(db.appPool, policy, { name: "t", get: async () => "cred" }, controls, undefined, {
      classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
      credentialBinding: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"], internalRefs: new Set<string>() },
      classCPipeline: createClassCPipeline({ mode: "enforce", adapters: [adapter] }),
      ledgerReservationBinding: true
    } as never);
    gw.register({ tool_id: "gen-c", action: "read_state", description: "les", input_schema: z.object({}).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>, capability_class: "A", scopes: ["gen:read"], reversible: true, rollback_procedure: "ingen", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 1_000, credential_ref: "GEN_C_TOKEN", output_trust: "internal", transport: store } as ToolDefinition);
    gw.register({ tool_id: "gen-c", action: "mutate", description: "mutasjon", input_schema: params, capability_class: "C", scopes: ["gen:write"], reversible: true, rollback_procedure: "tilbake", idempotent_external: true, timeout_ms: 20_000, rate_limit_per_minute: 1_000, credential_ref: "GEN_C_TOKEN", output_trust: "internal", transport: store } as ToolDefinition);
    const run = (): Promise<{ ok: boolean; reason?: string }> => gw.execute({ identity: HARNESS_IDENTITY, tool_id: "gen-c", action: "mutate", parameters: { target: "t1", value: "v1" }, idempotency_key: key } as never) as Promise<{ ok: boolean; reason?: string }>;

    // 1) A reserverer (token tA) og stanser før live-recheck
    const callA = run();
    for (let i = 0; i < 100 && !aStalled; i += 1) await sleep(50);
    expect(aStalled, "A står stille etter reservasjonen").toBe(true);
    const rowA = await row(key);
    expect(rowA.status).toBe("reserved");

    // 2) avstemming + eierens `not_executed`: reserved -> failed (lovlig overgang); B re-armerer (NY token tB) og henger i selve mutasjonen
    await db.adminPool.query("UPDATE tool_executions SET status = 'failed', postcondition_reason = 'sim_not_executed', executed_at = now() WHERE idempotency_key = $1 AND status = 'reserved'", [key]);
    let releaseB!: () => void;
    store.gateB = new Promise<void>((r) => { releaseB = r; });
    const callB = run();
    for (let i = 0; i < 100 && store.mutateCalls < 1; i += 1) await sleep(50);
    expect(store.mutateCalls, "B er i flukt i leverandørkallet").toBe(1);
    const rowB = await row(key);
    expect(rowB.status).toBe("reserved");
    expect(rowB.at, "B har en NY token").not.toBe(rowA.at);

    // 3) A våkner (kill switch): frigivelsen er bundet til tA og treffer IKKE Bs rad
    releaseA();
    const aResult = await callA;
    expect(aResult.ok).toBe(false);
    const afterA = await row(key);
    expect(afterA.status, "A skal ikke kunne frigi Bs reservasjon").toBe("reserved");
    expect(afterA.at, "Bs token er urørt").toBe(rowB.at);

    // 4) et tredje kall C mens B ennå er i flukt: ingen 2. mutasjon under samme nøkkel
    const cResult = await run();
    expect(cResult.ok).toBe(false);
    expect(store.mutateCalls, "kun Bs mutasjon er sendt").toBe(1);

    // 5) B fullfører: raden er avgjort av B (ikke av A), mutasjonen utført nøyaktig én gang
    releaseB();
    await callB;
    expect(store.mutateCalls).toBe(1);
    expect((await row(key)).status).not.toBe("reserved");
  }, 120_000);
});
