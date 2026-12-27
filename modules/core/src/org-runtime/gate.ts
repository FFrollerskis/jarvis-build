import type { CapabilityClass, IdentityContext, JobContract, OrgRuntimeGateCode } from "@jarvis/contracts";
import type { OrgRuntimeEgress } from "./planner.ts";
import { currentOrgRuntime } from "./scope.ts";

/**
 * WP-MC9 del b (HF3 MC-9): PORTEN i `ToolGateway`. Ren avgjørelse over (ambient org-kontekst, kallets identitet, A6-predikatet); den reviderer og nekter ingenting selv (gatewayen gjør det). To regler:
 *  1. Finnes en ambient `OrgRuntimeContext` (lest VED KALLET, aldri fra et bufret objekt), må identitetens tenant være kontekstens tenant: en iterasjon for org A kan ikke handle med identiteten til org B (`org_runtime_scope_mismatch`).
 *  2. Identiteten kan ikke tilhøre en EKSTERN org i prosessens owner_tenants (PCF-3-02 ved egress-grensen; samme bufrede predikat som sveipene): `org_runtime_external_owner_tenant`. Kan eierskapet ikke leses, `org_runtime_unavailable`.
 * Uten kontekst gjelder kun regel 2 (et kall fra en rute, en jobb eller en godkjenning har ingen iterasjon å holde identiteten mot). `enforce` avslår; `observe` sier kun hva `enforce` ville gjort (utfallet er uendret). Porten får identitet, verktøy,
 * handling, klasse og jobbkontrakt, så del c kan legge jobbreglene her uten ny gateway-kode. Kaster aldri: en uventet feil i predikatet er `org_runtime_unavailable`.
 */
export interface OrgRuntimeGateRequest {
  readonly identity: IdentityContext;
  readonly tool_id: string;
  readonly action: string;
  readonly capability_class: CapabilityClass;
  readonly job_contract?: JobContract | undefined;
}

export type OrgRuntimeGateVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "deny" | "would_deny"; readonly code: OrgRuntimeGateCode; readonly sweep?: string };

export interface OrgRuntimeGate {
  readonly mode: "observe" | "enforce";
  check(request: OrgRuntimeGateRequest): Promise<OrgRuntimeGateVerdict>;
}

const ALLOW: OrgRuntimeGateVerdict = Object.freeze({ kind: "allow" });

/** Utfallet når porten selv feiler: `enforce` nekter (fail closed), `observe` endrer aldri utfallet. */
export function orgRuntimeGateFailure(mode: "observe" | "enforce"): OrgRuntimeGateVerdict {
  return Object.freeze({ kind: mode === "observe" ? "would_deny" : "deny", code: "org_runtime_unavailable" });
}

export function createOrgRuntimeGate(runtime: OrgRuntimeEgress & { readonly mode: "observe" | "enforce" }): OrgRuntimeGate {
  const mode = runtime.mode;
  return Object.freeze({
    mode,
    async check(request: OrgRuntimeGateRequest): Promise<OrgRuntimeGateVerdict> {
      const tenantId = request.identity.tenant_id;
      // Lest HER og nå: en kontekst fra en tidligere iterasjon (timer, lytter, singleton) skal aldri gjenbrukes.
      const context = currentOrgRuntime();
      const flagged = (code: OrgRuntimeGateCode): OrgRuntimeGateVerdict =>
        Object.freeze({ kind: mode === "observe" ? "would_deny" : "deny", code, ...(context?.capability.sweep !== undefined ? { sweep: context.capability.sweep } : {}) });
      if (context !== undefined && context.tenant_id !== tenantId) return flagged("org_runtime_scope_mismatch");
      let external: boolean | null;
      try {
        external = await runtime.externalOwnerTenant(tenantId);
      } catch {
        external = null;
      }
      if (external === null) return flagged("org_runtime_unavailable");
      return external ? flagged("org_runtime_external_owner_tenant") : ALLOW;
    }
  });
}
