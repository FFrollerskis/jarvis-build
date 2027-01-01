// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import { TierSchema } from "@jarvis/empire";
import { EMPIRE_GET_TIER_ACTION, EMPIRE_SET_TIER_ACTION, EMPIRE_TOOL_ID, type ReconcileResult } from "@jarvis/empire-runtime";
import type { EmpireChangeResult, EmpireTierRequest } from "./empire-tier-service.ts";

/**
 * WP-MCE1: `POST /empire/tier` (les og avstem nivået til virksomheten i sesjonen) og `POST /empire/tier/change` (eierens klasse D-endring). DORMANT: uten `deps.empire` (satt av `main.ts` KUN med `JARVIS_EMPIRE=on`) finnes ikke rutene
 * (404, identisk med main). Ingen modell og intet verktøy kan nå dem.
 *
 * Virksomhet og person kommer UTELUKKENDE fra det verifiserte grantet (`tenant_id` i kroppen avvises av `authedRequest`). Rekkefølge: kropp/grant -> kun den suverene eieren (fail closed, `tool.denied` ved avslag) -> step-up (endring) ->
 * felt og typer -> tjenesten (som krever signert klasse D-godkjenning). Svarene er `cache-control: no-store`.
 */
export const EMPIRE_TIER_PATH = "/empire/tier";
export const EMPIRE_TIER_CHANGE_PATH = "/empire/tier/change";
export const EMPIRE_TIER_BODY_KEYS = [] as const;
export const EMPIRE_TIER_CHANGE_BODY_KEYS = ["from_tier", "to_tier", "inventory_digest", "tier_epoch", "approval"] as const;
const MAX_BODY_BYTES = 8_192;
const NO_STORE = { "cache-control": "no-store" } as const;
const DIGEST = /^[0-9a-f]{64}$/;

export interface EmpireRouteDeps {
  read(identity: IdentityContext): Promise<ReconcileResult>;
  change(identity: IdentityContext, request: EmpireTierRequest): Promise<EmpireChangeResult>;
}

export interface EmpireRouteHelpers {
  /** Kropp -> forbudte identitetsfelt -> hvitelistede felt -> grant -> enhets-rate-limit (server.ts `authedRequest`). Sender selv svar og gir `null` ved avslag. */
  authed(allowedKeys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  /** Eier-porten; sender selv `403 owner_required` og gir `false` ved avslag. */
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  /** Step-up: `undefined` = godkjent, ellers årsakskoden. */
  stepUp(identity: IdentityContext, action: string): string | undefined;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

/** Returnerer `true` når ruten er håndtert (svar sendt), `false` når stien/metoden ikke er en av disse rutene. */
export async function handleEmpireRoute(req: IncomingMessage, pathname: string, deps: EmpireRouteDeps, h: EmpireRouteHelpers): Promise<boolean> {
  if (req.method !== "POST") return false;
  const changing = pathname === EMPIRE_TIER_CHANGE_PATH;
  if (!changing && pathname !== EMPIRE_TIER_PATH) return false;
  const authed = await h.authed(changing ? EMPIRE_TIER_CHANGE_BODY_KEYS : EMPIRE_TIER_BODY_KEYS, MAX_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const action = changing ? EMPIRE_SET_TIER_ACTION : EMPIRE_GET_TIER_ACTION;

  if (!(await h.requireOwner(identity, { tool_id: EMPIRE_TOOL_ID, action }))) return true;
  const bad = (reason: string): true => {
    h.json(400, { error: "malformed_request", reason, request_id: requestId }, NO_STORE);
    return true;
  };

  if (!changing) {
    const result = await deps.read(identity);
    h.json(200, { ok: true, outcome: result.outcome, data: result.view }, NO_STORE);
    return true;
  }

  const stepUp = h.stepUp(identity, EMPIRE_SET_TIER_ACTION);
  if (stepUp !== undefined) {
    h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
    return true;
  }
  const fromTier = TierSchema.safeParse(body["from_tier"]);
  if (!fromTier.success) return bad("from_tier");
  const toTier = TierSchema.safeParse(body["to_tier"]);
  if (!toTier.success) return bad("to_tier");
  const digest = body["inventory_digest"];
  if (typeof digest !== "string" || !DIGEST.test(digest)) return bad("inventory_digest");
  const epoch = body["tier_epoch"];
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1) return bad("tier_epoch");
  const approval = body["approval"];
  if (approval !== undefined && (typeof approval !== "object" || approval === null || Array.isArray(approval))) return bad("approval_malformed");

  const result = await deps.change(identity, { from_tier: fromTier.data, to_tier: toTier.data, inventory_digest: digest, tier_epoch: epoch, ...(approval !== undefined ? { approval } : {}) });
  if (!result.ok) {
    h.json(result.status, { error: result.error, reason: result.reason, request_id: requestId }, NO_STORE);
    return true;
  }
  h.json(200, { ok: true, data: result.view }, NO_STORE);
  return true;
}
