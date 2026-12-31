// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import {
  isExperienceId, parseListFilter,
  type ExperienceDetail, type ExperienceRecord, type ExperienceStats, type ForgetResult, type ListFilter
} from "@jarvis/learning";

/**
 * WP-CI1a: eierens innsyn i erfaringsregisteret. `POST /owner/experience-ledger` (list | get | stats, kun lesing) og `POST /owner/experience-ledger/forget` (glem én erfaring: slett den og merk kilden så den aldri fanges igjen).
 * DORMANT: uten `deps.experienceLedger` (satt av `main.ts` KUN med `JARVIS_CI_EXPERIENCE=true`) finnes ikke rutene (404, identisk med main). Ingen modell og intet verktøy kan nå dem.
 *
 * Identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet. Rekkefølge: kropp/grant -> kun den suverene eieren (fail closed, `tool.denied` ved avslag) -> step-up (signert enhet, eier-kanal) for sletting ->
 * felt og typer -> tjenesten. Glemming krever i tillegg `confirm: true`. Svarene bærer referanser, lukkede trekk og tellere (registeret har ikke noe annet) og er `cache-control: no-store`.
 */
export const EXPERIENCE_LEDGER_PATH = "/owner/experience-ledger";
export const EXPERIENCE_LEDGER_FORGET_PATH = "/owner/experience-ledger/forget";
export const EXPERIENCE_LEDGER_TOOL_ID = "experience_ledger";
export const EXPERIENCE_LEDGER_ACTIONS = ["list", "get", "stats"] as const;
export type ExperienceLedgerAction = (typeof EXPERIENCE_LEDGER_ACTIONS)[number];
export const EXPERIENCE_LEDGER_BODY_KEYS = ["action", "experience_id", "memory_space", "task_family", "outcome", "limit", "before"] as const;
export const EXPERIENCE_LEDGER_FORGET_BODY_KEYS = ["experience_id", "confirm"] as const;
const FILTER_KEYS = ["memory_space", "task_family", "outcome", "limit", "before"] as const;
const MAX_BODY_BYTES = 2_048;
const NO_STORE = { "cache-control": "no-store" } as const;

export interface ExperienceLedgerApiDeps {
  list(tenantId: string, filter: ListFilter): Promise<ExperienceRecord[]>;
  get(tenantId: string, experienceId: string): Promise<ExperienceDetail | undefined>;
  stats(tenantId: string): Promise<ExperienceStats>;
  forget(tenantId: string, experienceId: string, actorPersonId: string): Promise<ForgetResult>;
}

export interface ExperienceLedgerRouteHelpers {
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
export async function handleExperienceLedgerRoute(req: IncomingMessage, pathname: string, deps: ExperienceLedgerApiDeps, h: ExperienceLedgerRouteHelpers): Promise<boolean> {
  if (req.method !== "POST") return false;
  const forgetting = pathname === EXPERIENCE_LEDGER_FORGET_PATH;
  if (!forgetting && pathname !== EXPERIENCE_LEDGER_PATH) return false;
  const authed = await h.authed(forgetting ? EXPERIENCE_LEDGER_FORGET_BODY_KEYS : EXPERIENCE_LEDGER_BODY_KEYS, MAX_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const rawAction = body["action"];
  const action = typeof rawAction === "string" && (EXPERIENCE_LEDGER_ACTIONS as readonly string[]).includes(rawAction) ? (rawAction as ExperienceLedgerAction) : undefined;
  const label = forgetting ? "forget" : (action ?? "unknown");

  if (!(await h.requireOwner(identity, { tool_id: EXPERIENCE_LEDGER_TOOL_ID, action: label }))) return true;
  const bad = (reason: string): true => {
    h.json(400, { error: "malformed_request", reason, request_id: requestId }, NO_STORE);
    return true;
  };
  const notFound = (): true => {
    h.json(404, { error: "not_found", request_id: requestId }, NO_STORE);
    return true;
  };
  const ok = (data: unknown): true => {
    h.json(200, { ok: true, data }, NO_STORE);
    return true;
  };

  if (forgetting) {
    const stepUp = h.stepUp(identity, "experience_ledger_forget");
    if (stepUp !== undefined) {
      h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
      return true;
    }
    const experienceId = body["experience_id"];
    if (!isExperienceId(experienceId)) return bad("experience_id");
    if (body["confirm"] !== true) return bad("confirm_required");
    const result = await deps.forget(identity.tenant_id, experienceId, identity.person_id);
    return result.forgotten ? ok(result) : notFound();
  }

  if (action === undefined) return bad("action_not_allowed");
  if (action !== "get" && body["experience_id"] !== undefined) return bad("field_not_allowed_for_action");
  if (action !== "list" && FILTER_KEYS.some((key) => body[key] !== undefined)) return bad("field_not_allowed_for_action");
  if (action === "stats") return ok(await deps.stats(identity.tenant_id));
  if (action === "get") {
    const experienceId = body["experience_id"];
    if (!isExperienceId(experienceId)) return bad("experience_id");
    const detail = await deps.get(identity.tenant_id, experienceId);
    return detail === undefined ? notFound() : ok(detail);
  }
  const parsed = parseListFilter(body);
  if (!parsed.ok) return bad(parsed.field);
  return ok({ experiences: await deps.list(identity.tenant_id, parsed.filter) });
}
