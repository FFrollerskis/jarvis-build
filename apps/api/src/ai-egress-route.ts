// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  AI_ORG_POLICY_WILDCARD, PROVIDER_SLUG_RE, effectiveAiOrgPolicy, evaluateAiEgress,
  type AiEgressActiveMode, type DataSensitivity, type IdentityContext
} from "@jarvis/contracts";
import { AiEgressStoreError, appendOrgModelPolicy, listAiProviderRegistry, readAiEgressFacts, withTenantTransaction } from "@jarvis/core";

/**
 * WP-MC6b (HF3 §7): eierens rute for AI-grensen (stien står i `server.ts`; den finnes KUN når `deps.aiEgressOwner` er satt, dvs. med `JARVIS_MC_AI_EGRESS=observe|enforce` - ellers 404, identisk med main).
 *   `status` (lese)  : registeret med hva porten avgjør NÅ for denne organisasjonen (S1 = lavsensitivt, S2 = personlig/forretningsmessig), og organisasjonens gjeldende policy.
 *   `deny`   (stenge): legger til en `deny`-rad i organisasjonens modellpolicy (`*` = alle eksterne). Kun innstramming: å åpne igjen, endre registeret eller verifiseringer er en admin-handling i `ops/nas/ai-egress.sh` (databasen håndhever det også).
 *
 * Identitet og tenant kommer UTELUKKENDE fra det verifiserte grantet. Rekkefølge: kropp/grant (`authed`) -> kun eieren (`requireOwner`, `tool.denied`-revisjon ved avslag) -> step-up (signert enhet + eier-kanal) for BEGGE handlinger -> felt -> tjenesten.
 * Svarene bærer kun metadata (aldri innhold, aldri hemmeligheter) og er `cache-control: no-store`.
 */
export const AI_EGRESS_TOOL_ID = "ai_egress";
export const AI_EGRESS_ROUTE_ACTIONS = ["status", "deny"] as const;
export type AiEgressRouteAction = (typeof AI_EGRESS_ROUTE_ACTIONS)[number];
export const AI_EGRESS_BODY_KEYS = ["action", "provider"] as const;
const MAX_BODY_BYTES = 1_024;

export interface AiEgressRouteDeps {
  pool: pg.Pool;
  mode: AiEgressActiveMode;
  now?: () => Date;
}

export interface AiEgressRouteHelpers {
  authed(allowedKeys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  stepUp(identity: IdentityContext, action: string): string | undefined;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

const NO_STORE = { "cache-control": "no-store" } as const;
const PROBES: ReadonlyArray<readonly ["s1" | "s2", DataSensitivity]> = [["s1", "PUBLIC_OR_LOW_SENSITIVITY"], ["s2", "PRIVATE"]];

async function status(deps: AiEgressRouteDeps, tenantId: string): Promise<Record<string, unknown>> {
  const now = (deps.now ?? (() => new Date()))();
  const registry = await listAiProviderRegistry(deps.pool);
  const providers: Array<Record<string, unknown>> = [];
  for (const row of registry) {
    const facts = await withTenantTransaction(deps.pool, tenantId, (client) => readAiEgressFacts(client, { tenant_id: tenantId, provider_id: row.provider_id, service: row.service }));
    const decisions: Record<string, string> = {};
    for (const [key, sensitivity] of PROBES) {
      const decision = evaluateAiEgress({ tenant_id: tenantId, provider_id: row.provider_id, service: row.service, locality: row.locality, sensitivity }, facts, now);
      decisions[key] = decision.allowed ? "allowed" : (decision.reason ?? "denied");
    }
    const policy = effectiveAiOrgPolicy(facts.org_policy, row.provider_id);
    providers.push({
      provider_id: row.provider_id, service: row.service, locality: row.locality, max_data_class: row.max_data_class, verification_status: row.verification_status, enabled: row.enabled,
      policy: policy === null ? null : { provider_id: policy.row.provider_id, decision: policy.row.decision, max_data_class: policy.row.max_data_class, policy_version: policy.row.policy_version, wildcard: !policy.specific },
      ...decisions
    });
  }
  return { mode: deps.mode, providers };
}

export async function handleAiEgressRoute(deps: AiEgressRouteDeps, h: AiEgressRouteHelpers): Promise<void> {
  const authed = await h.authed(AI_EGRESS_BODY_KEYS, MAX_BODY_BYTES);
  if (authed === null) return;
  const { identity, body } = authed;
  const rawAction = body["action"];
  const action: AiEgressRouteAction | undefined = typeof rawAction === "string" && (AI_EGRESS_ROUTE_ACTIONS as readonly string[]).includes(rawAction) ? (rawAction as AiEgressRouteAction) : undefined;
  const label = action ?? "unknown";
  if (!(await h.requireOwner(identity, { tool_id: AI_EGRESS_TOOL_ID, action: label }))) return;
  const stepUp = h.stepUp(identity, `ai_egress_${label}`);
  if (stepUp !== undefined) return h.json(403, { error: "step_up_required", reason: stepUp, request_id: h.requestId() }, NO_STORE);
  const bad = (reason: string): void => h.json(400, { error: "malformed_request", reason, request_id: h.requestId() }, NO_STORE);
  if (action === undefined) return bad("action_not_allowed");
  if (action === "status") {
    if (body["provider"] !== undefined) return bad("provider_not_allowed");
    return h.json(200, { ok: true, data: await status(deps, identity.tenant_id) }, NO_STORE);
  }
  const provider = body["provider"];
  if (typeof provider !== "string" || (provider !== AI_ORG_POLICY_WILDCARD && !PROVIDER_SLUG_RE.test(provider))) return bad("provider");
  try {
    const record = await appendOrgModelPolicy(deps.pool, {
      tenant_id: identity.tenant_id, provider_id: provider, decision: "deny", reason_code: "owner_decision", actor_person_id: identity.person_id, source: "owner_route", session_id: identity.session_id
    });
    h.json(200, { ok: true, data: { policy_version: record.policy_version, provider_id: record.provider_id, decision: record.decision } }, NO_STORE);
  } catch (err) {
    // En leverandør som ikke finnes i registeret (skrivefeil) gir en tydelig feil i stedet for en nekt-rad som ikke treffer noen.
    if (err instanceof AiEgressStoreError && err.code === "unknown_provider") return bad("provider_unknown");
    throw err;
  }
}
