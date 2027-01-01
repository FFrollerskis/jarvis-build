// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import {
  isExperienceId, parseListFilter,
  type CorrectActor, type CorrectResult, type ExperienceDetail, type ExperienceRecord, type ExperienceStats, type ForgetResult, type ListFilter
} from "@jarvis/learning";

/**
 * WP-CI1a/CI1b: eierens innsyn i erfaringsregisteret. `POST /owner/experience-ledger` (list | get | stats, kun lesing), `.../correct` (eierens «dette stemmer ikke» om én erfaring: en rettelse som hendelse, erfaringen og utfallet
 * endres ikke) og `.../forget` (glem én erfaring: slett den og merk kilden så den aldri fanges igjen).
 * DORMANT: uten `deps.experienceLedger` (satt av `main.ts` KUN med `JARVIS_CI_EXPERIENCE=true`) finnes ikke rutene (404, identisk med main). Ingen modell og intet verktøy kan nå dem.
 *
 * Identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet. Rekkefølge: kropp/grant -> kun den suverene eieren (fail closed, `tool.denied` ved avslag) -> step-up (signert enhet, eier-kanal) for rettelse og sletting ->
 * felt og typer -> tjenesten. Rettelse og glemming krever i tillegg `confirm: true`. Ingen av dem tar fritekst. Svarene bærer referanser, lukkede trekk og tellere (registeret har ikke noe annet) og er `cache-control: no-store`.
 */
export const EXPERIENCE_LEDGER_PATH = "/owner/experience-ledger";
export const EXPERIENCE_LEDGER_CORRECT_PATH = "/owner/experience-ledger/correct";
export const EXPERIENCE_LEDGER_FORGET_PATH = "/owner/experience-ledger/forget";
export const EXPERIENCE_LEDGER_TOOL_ID = "experience_ledger";
export const EXPERIENCE_LEDGER_ACTIONS = ["list", "get", "stats"] as const;
export type ExperienceLedgerAction = (typeof EXPERIENCE_LEDGER_ACTIONS)[number];
/** `memory_space` er et serverforbudt identitetsfelt (avvises før hvitelisten), så det filteret finnes kun i terminalverktøyet. */
export const EXPERIENCE_LEDGER_BODY_KEYS = ["action", "experience_id", "task_family", "outcome", "limit", "before"] as const;
export const EXPERIENCE_LEDGER_CORRECT_BODY_KEYS = ["experience_id", "confirm"] as const;
export const EXPERIENCE_LEDGER_FORGET_BODY_KEYS = ["experience_id", "confirm"] as const;
const FILTER_KEYS = ["task_family", "outcome", "limit", "before"] as const;
/** Feltene hver lesehandling godtar utover `action`. Håndtereren og eierskjermen leser den samme tabellen. */
export const EXPERIENCE_LEDGER_READ_KEYS: Readonly<Record<ExperienceLedgerAction, readonly string[]>> = Object.freeze({ list: FILTER_KEYS, get: Object.freeze(["experience_id"]), stats: Object.freeze([]) });
const MAX_BODY_BYTES = 2_048;
const NO_STORE = { "cache-control": "no-store" } as const;

export interface RouteSpec {
  readonly action: string;
  readonly keys: readonly string[];
}

/** Rutene (alle POST). `read` er tre handlinger på én sti, skilt av `body.action` (se `EXPERIENCE_LEDGER_READ_KEYS`). Eierskjermen avledes av denne tabellen. */
export const ROUTES: Readonly<Record<string, RouteSpec>> = Object.freeze({
  [EXPERIENCE_LEDGER_PATH]: { action: "read", keys: EXPERIENCE_LEDGER_BODY_KEYS },
  [EXPERIENCE_LEDGER_CORRECT_PATH]: { action: "correct", keys: EXPERIENCE_LEDGER_CORRECT_BODY_KEYS },
  [EXPERIENCE_LEDGER_FORGET_PATH]: { action: "forget", keys: EXPERIENCE_LEDGER_FORGET_BODY_KEYS }
});

export interface ExperienceLedgerApiDeps {
  list(tenantId: string, filter: ListFilter): Promise<ExperienceRecord[]>;
  get(tenantId: string, experienceId: string): Promise<ExperienceDetail | undefined>;
  stats(tenantId: string): Promise<ExperienceStats>;
  correct(tenantId: string, experienceId: string, actor: CorrectActor): Promise<CorrectResult>;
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
  const correcting = pathname === EXPERIENCE_LEDGER_CORRECT_PATH;
  if (!forgetting && !correcting && pathname !== EXPERIENCE_LEDGER_PATH) return false;
  const authed = await h.authed(forgetting ? EXPERIENCE_LEDGER_FORGET_BODY_KEYS : correcting ? EXPERIENCE_LEDGER_CORRECT_BODY_KEYS : EXPERIENCE_LEDGER_BODY_KEYS, MAX_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const rawAction = body["action"];
  const action = typeof rawAction === "string" && (EXPERIENCE_LEDGER_ACTIONS as readonly string[]).includes(rawAction) ? (rawAction as ExperienceLedgerAction) : undefined;
  const label = forgetting ? "forget" : correcting ? "correct" : (action ?? "unknown");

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

  if (correcting) {
    const stepUp = h.stepUp(identity, "experience_ledger_correct");
    if (stepUp !== undefined) {
      h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
      return true;
    }
    const experienceId = body["experience_id"];
    if (!isExperienceId(experienceId)) return bad("experience_id");
    if (body["confirm"] !== true) return bad("confirm_required");
    // Person og økt kommer fra det verifiserte grantet; rettelsen har ett omfang (minneområdet) og ingen fritekst.
    const result = await deps.correct(identity.tenant_id, experienceId, { person_id: identity.person_id, session_id: identity.session_id });
    if (result.status === "corrected") return ok(result);
    if (result.status === "not_found") return notFound();
    h.json(409, { error: "already_corrected", request_id: requestId }, NO_STORE);
    return true;
  }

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
  const allowed = EXPERIENCE_LEDGER_READ_KEYS[action];
  if (EXPERIENCE_LEDGER_BODY_KEYS.some((key) => key !== "action" && body[key] !== undefined && !allowed.includes(key))) return bad("field_not_allowed_for_action");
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
