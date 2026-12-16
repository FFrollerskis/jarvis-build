import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import type { ConnectionGate, ConnectionGateOutcome, ConnectionGateRequest } from "@jarvis/core";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, createClassCPipeline, type ClassCAdapter, type ClassCMode, type ToolDefinition, type ToolResult, type ToolTransport } from "@jarvis/tool-gateway";
import { HARNESS_IDENTITY } from "./support/class-c-baseline-harness.ts";
import { startClassCTestDb, type ClassCTestDb } from "./support/class-c-test-db.ts";

/**
 * WP-MC6a (K4): tilkoblingsregisteret kontrolleres PÅ NYTT rett før leverandørkallet også for klasse C-pipelinen (ikke bare for klasse D-kjeden). En tilbakekalling som skjer mens pipelinen leser før-tilstanden skal gjelde helt frem til mutasjonen:
 * mutasjonen kalles aldri, reservasjonen frigis (`recheck_connection_unavailable`), og revisjonen bærer klasse C-blokken. En tilkobling som er tillatt begge ganger kjører til ende. Mot ekte (embedded) Postgres for ledger og revisjon, med en styrt gate (ingen nettverk).
 */
let db: ClassCTestDb;
beforeAll(async () => { db = await startClassCTestDb(); }, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);

const CONNECTION_ID = `conn_${"a".repeat(26)}`;
const ALLOW: ConnectionGateOutcome = { kind: "allow", connection_ids: [CONNECTION_ID] };
const DENY: ConnectionGateOutcome = { kind: "deny", reason: "connection_unavailable" };

/** Svarer med en fast rekke utfall (siste gjentas) og husker hver forespørsel. */
class SequenceGate implements ConnectionGate {
  readonly requests: ConnectionGateRequest[] = [];
  constructor(readonly mode: "observe" | "enforce", private readonly outcomes: readonly ConnectionGateOutcome[]) {}
  evaluate(request: ConnectionGateRequest): Promise<ConnectionGateOutcome> {
    this.requests.push(request);
    return Promise.resolve(this.outcomes[Math.min(this.requests.length - 1, this.outcomes.length - 1)] as ConnectionGateOutcome);
  }
}

/** Tilstandsfull falsk leverandør: `read_state` leser, `mutate` endrer. */
class StateStore implements ToolTransport {
  value = "v0";
  rev = 1;
  readonly calls: string[] = [];
  async invoke(action: string, parameters: Record<string, JsonValue>): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push(action);
    if (action === "read_state") return { data: { value: this.value, rev: this.rev } };
    if (action === "mutate") {
      this.value = String(parameters["value"]);
      this.rev += 1;
      return { external_id: "ext-1", data: { value: this.value } };
    }
    throw new Error(`unsupported_${action}`);
  }
}

const stateOf = (reads: Record<string, unknown>): { value: string; rev: number } => (reads["s"] as { data: { value: string; rev: number } }).data;

function stateAdapter(): ClassCAdapter {
  return {
    key: "gen-c.mutate",
    validate: (p) => (typeof p["target"] === "string" && p["target"] !== "" && typeof p["value"] === "string" && p["value"] !== "" ? null : "bad_params"),
    before: {
      reads: (p) => [{ id: "s", action: "read_state", parameters: { target: p["target"] ?? null } }],
      judge: (p, reads) => (stateOf(reads).value === p["value"] ? { block: "no_change" } : { block: null }),
      snapshot: (_p, reads) => ({ state: { value: stateOf(reads).value }, context: { rev: stateOf(reads).rev } })
    },
    after: {
      reads: (p) => [{ id: "s", action: "read_state", parameters: { target: p["target"] ?? null } }],
      snapshot: (_p, _m, reads) => ({ state: { value: stateOf(reads).value }, context: { rev: stateOf(reads).rev } })
    },
    expect: (p) => [{ path: "value", op: "equals", value: p["value"] ?? null }],
    rollback: (p, _m, before) => ({
      kind: "compensating_action",
      steps: [{ tool_id: "gen-c", action: "mutate", parameters: { target: p["target"] ?? null, value: before.state["value"] ?? null } }],
      note: "Sett forrige verdi tilbake"
    })
  };
}

const strictParams = z.object({ target: z.string(), value: z.string() }).strict() as unknown as z.ZodType<Record<string, JsonValue>>;

interface Rig {
  gw: ToolGateway;
  store: StateStore;
  run(key: string): Promise<ToolResult>;
}

function rig(mode: ClassCMode, gate: ConnectionGate): Rig {
  const store = new StateStore();
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch, authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"] }
  });
  const gw = new ToolGateway(db.appPool, policy, { name: "t", get: async () => "cred" }, controls, undefined, {
    classDPipeline: { enforce: true, notifier: { ready: () => true, notify: async () => undefined } },
    credentialBinding: { owner_person_id: "person-owner", owner_tenants: ["tenant-a"], internalRefs: new Set<string>() },
    classCPipeline: createClassCPipeline({ mode, adapters: [stateAdapter()] }),
    connections: gate
  } as never);
  gw.register({
    tool_id: "gen-c", action: "read_state", description: "syntetisk lesing (klasse A)", input_schema: z.object({}).passthrough() as unknown as z.ZodType<Record<string, JsonValue>>, capability_class: "A", scopes: ["gen:read"], reversible: true,
    rollback_procedure: "ingen (lesing)", idempotent_external: true, timeout_ms: 2_000, rate_limit_per_minute: 1_000, credential_ref: "GEN_C_TOKEN", output_trust: "internal", transport: store
  } as ToolDefinition);
  gw.register({
    tool_id: "gen-c", action: "mutate", description: "syntetisk", input_schema: strictParams, capability_class: "C", scopes: ["gen:write"], reversible: true, rollback_procedure: "sett forrige verdi tilbake", idempotent_external: true,
    timeout_ms: 2_000, rate_limit_per_minute: 1_000, credential_ref: "GEN_C_TOKEN", output_trust: "internal", transport: store
  } as ToolDefinition);
  return { gw, store, run: (key) => gw.execute({ identity: HARNESS_IDENTITY, tool_id: "gen-c", action: "mutate", parameters: { target: "t1", value: "v1" }, idempotency_key: key } as never) };
}

async function ledgerRow(key: string): Promise<{ status: string; postcondition_reason: string | null } | undefined> {
  return (await db.adminPool.query("SELECT status, postcondition_reason FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as never;
}
async function mark(): Promise<number> {
  return Number((await db.adminPool.query("SELECT COALESCE(MAX(audit_id), 0) AS m FROM audit_events")).rows[0].m);
}
async function auditSince(watermark: number): Promise<Array<{ type: string; reason: string | null; payload: Record<string, unknown> }>> {
  return (await db.adminPool.query("SELECT type, reason, payload FROM audit_events WHERE audit_id > $1 AND tenant_id = 'tenant-a' ORDER BY audit_id", [watermark])).rows as never;
}

describe("klasse C-pipelinen: tilkoblingsregisteret kontrolleres på nytt rett før mutasjonen", () => {
  it("enforce: porten spørres ved start OG rett før mutasjonen; nektes den andre gangen kalles mutasjonen aldri, reservasjonen frigis og revisjonen bærer klasse C-blokken", async () => {
    const gate = new SequenceGate("enforce", [ALLOW, DENY]);
    const r = rig("enforce", gate);
    const w = await mark();
    const key = "mc6a-cc-recheck-1";
    expect(await r.run(key)).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(gate.requests).toHaveLength(2);
    expect(gate.requests.every((q) => q.action_class === "C" && q.tool_id === "gen-c" && q.action === "mutate")).toBe(true);
    expect(r.store.calls).toEqual(["read_state"]);
    expect(await ledgerRow(key)).toEqual({ status: "failed", postcondition_reason: "recheck_connection_unavailable" });
    const denied = (await auditSince(w)).find((a) => a.type === "tool.denied")!;
    expect(denied.reason).toBe("connection_unavailable");
    expect(denied.payload["class_c"]).toMatchObject({ mode: "enforce", adapter: "gen-c.mutate", preflight: { outcome: "passed" } });
  });

  it("enforce: en tilkobling som er tillatt begge ganger kjører til ende (porten spørres to ganger), og en nektelse ved start gir ingen lesing og ingen ny spørring", async () => {
    const allowed = new SequenceGate("enforce", [ALLOW]);
    const r = rig("enforce", allowed);
    expect((await r.run("mc6a-cc-recheck-2")).ok).toBe(true);
    expect(allowed.requests).toHaveLength(2);
    expect(r.store.calls).toEqual(["read_state", "mutate", "read_state"]);
    expect(await ledgerRow("mc6a-cc-recheck-2")).toMatchObject({ status: "succeeded" });

    const deniedAtStart = new SequenceGate("enforce", [DENY]);
    const r2 = rig("enforce", deniedAtStart);
    expect(await r2.run("mc6a-cc-recheck-3")).toEqual({ ok: false, reason: "connection_unavailable" });
    expect(deniedAtStart.requests).toHaveLength(1);
    expect(r2.store.calls).toEqual([]);
    expect(await ledgerRow("mc6a-cc-recheck-3")).toBeUndefined();
  });

  it("observe: en port som ville nektet rett før mutasjonen endrer ingenting (mutasjonen utføres, ingen nektelse)", async () => {
    const gate = new SequenceGate("observe", [DENY]);
    const r = rig("enforce", gate);
    expect((await r.run("mc6a-cc-recheck-4")).ok).toBe(true);
    expect(r.store.calls).toEqual(["read_state", "mutate", "read_state"]);
    expect(gate.requests.length).toBeGreaterThanOrEqual(2);
  });
});
