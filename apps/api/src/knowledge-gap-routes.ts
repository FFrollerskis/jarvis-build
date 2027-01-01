// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import { isGapId, parseGapListFilter, type DismissActor, type DismissResult, type GapListFilter, type GapRecord } from "@jarvis/knowledge-gap";

/**
 * WP-JX7a: eierens innsyn i kunnskapshullene. `POST /owner/knowledge-gaps` (liste, kun lesing) og `POST /owner/knowledge-gaps/dismiss` (avvis ett hull: det lukkes og kan ikke gjenoppstå før perioden er ute).
 * DORMANT: uten `deps.knowledgeGaps` (satt av `main.ts` KUN med `JARVIS_KNOWLEDGE_GAP=on`) finnes ikke rutene (404, identisk med main). Ingen modell og intet verktøy kan nå dem, og ingen rute utfører noe med et hull.
 *
 * Identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet. Rekkefølge: kropp/grant -> kun den suverene eieren (fail closed, `tool.denied` ved avslag) -> step-up (signert enhet, eier-kanal) for
 * avvisning -> felt og typer -> tjenesten. Svarene er `cache-control: no-store` og bærer aldri digestene.
 */
export const KNOWLEDGE_GAPS_PATH = "/owner/knowledge-gaps";
export const KNOWLEDGE_GAP_DISMISS_PATH = "/owner/knowledge-gaps/dismiss";
export const KNOWLEDGE_GAPS_TOOL_ID = "knowledge_gaps";
export const KNOWLEDGE_GAPS_BODY_KEYS = ["status", "limit"] as const;
export const KNOWLEDGE_GAP_DISMISS_BODY_KEYS = ["gap_id"] as const;
const MAX_BODY_BYTES = 2_048;
const NO_STORE = { "cache-control": "no-store" } as const;

export interface KnowledgeGapApiDeps {
  list(tenantId: string, filter: GapListFilter): Promise<GapRecord[]>;
  dismiss(tenantId: string, gapId: string, actor: DismissActor): Promise<DismissResult>;
}

export interface KnowledgeGapRouteHelpers {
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
export async function handleKnowledgeGapRoute(req: IncomingMessage, pathname: string, deps: KnowledgeGapApiDeps, h: KnowledgeGapRouteHelpers): Promise<boolean> {
  if (req.method !== "POST") return false;
  const dismissing = pathname === KNOWLEDGE_GAP_DISMISS_PATH;
  if (!dismissing && pathname !== KNOWLEDGE_GAPS_PATH) return false;
  const authed = await h.authed(dismissing ? KNOWLEDGE_GAP_DISMISS_BODY_KEYS : KNOWLEDGE_GAPS_BODY_KEYS, MAX_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  if (!(await h.requireOwner(identity, { tool_id: KNOWLEDGE_GAPS_TOOL_ID, action: dismissing ? "dismiss" : "list" }))) return true;
  const bad = (reason: string): true => {
    h.json(400, { error: "malformed_request", reason, request_id: requestId }, NO_STORE);
    return true;
  };

  if (!dismissing) {
    const parsed = parseGapListFilter(body);
    if (!parsed.ok) return bad(parsed.field);
    h.json(200, { ok: true, data: { gaps: await deps.list(identity.tenant_id, parsed.filter) } }, NO_STORE);
    return true;
  }

  const stepUp = h.stepUp(identity, "knowledge_gap_dismiss");
  if (stepUp !== undefined) {
    h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
    return true;
  }
  const gapId = body["gap_id"];
  if (!isGapId(gapId)) return bad("gap_id");
  const result = await deps.dismiss(identity.tenant_id, gapId, { person_id: identity.person_id, session_id: identity.session_id });
  if (result.dismissed) h.json(200, { ok: true, data: result }, NO_STORE);
  else h.json(result.reason === "not_found" ? 404 : 409, { error: result.reason, request_id: requestId }, NO_STORE);
  return true;
}
