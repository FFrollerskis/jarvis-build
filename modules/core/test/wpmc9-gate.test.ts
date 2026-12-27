import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { IdentityContext, OrgRuntimeContext } from "@jarvis/contracts";
import { createOrgRuntime, createOrgRuntimeGate, orgRuntimeGateFailure, type ConnectionFactsQuery, type OrgBaseFacts, type OrgFactsReader, type OrgRuntimeGateRequest, type SweepConnectionFacts } from "../src/index.ts";
import { runInOrgRuntime } from "../src/org-runtime/scope.ts";

/**
 * WP-MC9 del b: PORTEN (`gate.ts`) og egress-predikatet (`externalOwnerTenant`), uten database. Porten leser den ambiente konteksten VED KALLET, nekter identitet for en annen tenant (`enforce`), gjenbruker A6-predikatet for ekstern org i owner_tenants og
 * feiler lukket når eierskapet ikke kan leses; `observe` sier kun hva `enforce` ville gjort. Gjennom ToolGateway: `modules/tool-gateway/test/wpmc9-org-gate.test.ts`.
 */
const identity = (tenantId: string): IdentityContext => ({ person_id: "p-gate", tenant_id: tenantId, memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" });
const request = (tenantId: string): OrgRuntimeGateRequest => ({ identity: identity(tenantId), tool_id: "slack", action: "get_bot_info", capability_class: "A" });
const context = (tenantId: string, sweep?: string): OrgRuntimeContext => ({ tenant_id: tenantId, environment: "dev", job_class: "scheduled", job_id: "memory-profile-sweep", capability: { connector_ids: [], ...(sweep !== undefined ? { sweep } : {}) } });

interface Probe {
  readonly asked: string[];
  result: boolean | null | Error;
}
function gate(mode: "observe" | "enforce", result: boolean | null | Error = false): { gate: ReturnType<typeof createOrgRuntimeGate>; probe: Probe } {
  const probe: Probe = { asked: [], result };
  return {
    probe,
    gate: createOrgRuntimeGate({
      mode,
      externalOwnerTenant: async (tenantId) => {
        probe.asked.push(tenantId);
        if (probe.result instanceof Error) throw probe.result;
        return probe.result;
      }
    })
  };
}

describe("porten: regel 1 (identiteten må være iterasjonens tenant)", () => {
  it("uten kontekst gjelder kun egress-regelen; med kontekst for SAMME tenant tillates", async () => {
    for (const mode of ["observe", "enforce"] as const) {
      const { gate: g, probe } = gate(mode);
      expect(g.mode).toBe(mode);
      expect(await g.check(request("t-a"))).toEqual({ kind: "allow" });
      expect(await runInOrgRuntime(context("t-a"), () => g.check(request("t-a")))).toEqual({ kind: "allow" });
      expect(probe.asked).toEqual(["t-a", "t-a"]);
    }
  });

  it("identitet for en ANNEN tenant enn konteksten: enforce avslår, observe melder kun would_deny, begge med sveipnavnet; egress-predikatet spørres ikke (første treff gjelder)", async () => {
    for (const [mode, kind] of [["enforce", "deny"], ["observe", "would_deny"]] as const) {
      const { gate: g, probe } = gate(mode, true);
      expect(await runInOrgRuntime(context("t-a", "business-weekly-brief"), () => g.check(request("t-b")))).toEqual({ kind, code: "org_runtime_scope_mismatch", sweep: "business-weekly-brief" });
      expect(probe.asked).toEqual([]);
    }
    const { gate: g } = gate("enforce");
    expect(await runInOrgRuntime(context("t-a"), () => g.check(request("t-b")))).toEqual({ kind: "deny", code: "org_runtime_scope_mismatch" });
  });

  it("konteksten leses VED KALLET: en port bygget inne i en kontekst ser ingen kontekst utenfor, og en port bygget utenfor ser den inne; en timer startet inne i A har fortsatt A (og nektes for B)", async () => {
    const built = await runInOrgRuntime(context("t-a"), async () => gate("enforce").gate);
    expect(await built.check(request("t-b"))).toEqual({ kind: "allow" });
    const outside = gate("enforce").gate;
    expect(await runInOrgRuntime(context("t-a"), () => outside.check(request("t-b")))).toMatchObject({ kind: "deny" });
    const fromTimer = await runInOrgRuntime(context("t-a"), () => new Promise((resolve) => setTimeout(() => resolve(outside.check(request("t-b"))), 5)));
    expect(fromTimer).toMatchObject({ kind: "deny", code: "org_runtime_scope_mismatch" });
    expect(await outside.check(request("t-b"))).toEqual({ kind: "allow" });
  });

  it("to samtidige iterasjoner blander aldri konteksten", async () => {
    const { gate: g } = gate("enforce");
    const run = (tenant: string, other: string) => runInOrgRuntime(context(tenant), async () => {
      await new Promise((resolve) => setTimeout(resolve, tenant === "t-a" ? 10 : 1));
      return [await g.check(request(tenant)), await g.check(request(other))];
    });
    const [a, b] = await Promise.all([run("t-a", "t-b"), run("t-b", "t-a")]);
    for (const verdicts of [a, b]) {
      expect(verdicts[0]).toEqual({ kind: "allow" });
      expect(verdicts[1]).toMatchObject({ kind: "deny", code: "org_runtime_scope_mismatch" });
    }
  });
});

describe("porten: regel 2 (ekstern org i owner_tenants) og fail closed", () => {
  it("ekstern: enforce avslår, observe melder; uten sveipnavn utenfor en kontekst", async () => {
    expect(await gate("enforce", true).gate.check(request("t-x"))).toEqual({ kind: "deny", code: "org_runtime_external_owner_tenant" });
    expect(await gate("observe", true).gate.check(request("t-x"))).toEqual({ kind: "would_deny", code: "org_runtime_external_owner_tenant" });
  });

  it("eierskapet kan ikke leses (null eller kast): org_runtime_unavailable, aldri en tillatelse i enforce; porten kaster aldri", async () => {
    for (const result of [null, new Error("db nede")] as const) {
      expect(await gate("enforce", result).gate.check(request("t-a"))).toEqual({ kind: "deny", code: "org_runtime_unavailable" });
      expect(await gate("observe", result).gate.check(request("t-a"))).toEqual({ kind: "would_deny", code: "org_runtime_unavailable" });
    }
  });

  it("orgRuntimeGateFailure: enforce nekter, observe endrer aldri utfallet", () => {
    expect(orgRuntimeGateFailure("enforce")).toEqual({ kind: "deny", code: "org_runtime_unavailable" });
    expect(orgRuntimeGateFailure("observe")).toEqual({ kind: "would_deny", code: "org_runtime_unavailable" });
  });
});

class Facts implements OrgFactsReader {
  external: string[] | Error = [];
  reads = 0;
  async readOrg(): Promise<OrgBaseFacts> { throw new Error("skal ikke leses"); }
  async readExternalOwnerTenants(): Promise<readonly string[]> {
    this.reads += 1;
    if (this.external instanceof Error) throw this.external;
    return this.external;
  }
  async readConnections(_query: ConnectionFactsQuery): Promise<SweepConnectionFacts> { throw new Error("skal ikke leses"); }
}

describe("egress-predikatet (planleggerens externalOwnerTenant)", () => {
  const rig = (ownerTenants: string[]) => {
    const facts = new Facts();
    const clock = { ms: Date.parse("2026-12-01T10:00:00.000Z") };
    const signals: string[] = [];
    const runtime = createOrgRuntime({ pool: {} as pg.Pool, mode: "enforce", environment: "dev", ownerTenants, connectionsMode: "off", facts, now: () => new Date(clock.ms), signals: { emit: (s) => signals.push(`${s.kind}:${s.count}`) }, log: () => undefined });
    return { facts, clock, signals, runtime };
  };

  it("en tenant utenfor owner_tenants: false UTEN noen lesing", async () => {
    const { facts, runtime } = rig(["t-a"]);
    facts.external = ["t-b"];
    expect(await runtime.externalOwnerTenant("t-b")).toBe(false);
    expect(facts.reads).toBe(0);
  });

  it("owner-tenant: svaret følger lesingen, buffres innen TTL (ingen ny lesing) og leses på nytt etter TTL; signalet sendes ved funn", async () => {
    const { facts, clock, signals, runtime } = rig(["t-a", "t-b"]);
    expect(await runtime.externalOwnerTenant("t-a")).toBe(false);
    expect(await runtime.externalOwnerTenant("t-b")).toBe(false);
    expect(facts.reads).toBe(1);
    facts.external = ["t-b"];
    expect(await runtime.externalOwnerTenant("t-b")).toBe(false);
    clock.ms += 60_000;
    expect(await runtime.externalOwnerTenant("t-b")).toBe(true);
    expect(await runtime.externalOwnerTenant("t-a")).toBe(false);
    expect(facts.reads).toBe(2);
    expect(signals).toEqual(["external_tenant_in_owner_tenants:1"]);
  });

  it("lesefeil: null (porten nekter), og feilen buffres aldri", async () => {
    const { facts, runtime } = rig(["t-a"]);
    facts.external = new Error("låst");
    expect(await runtime.externalOwnerTenant("t-a")).toBeNull();
    expect(await runtime.externalOwnerTenant("t-a")).toBeNull();
    expect(facts.reads).toBe(2);
    facts.external = [];
    expect(await runtime.externalOwnerTenant("t-a")).toBe(false);
  });
});
