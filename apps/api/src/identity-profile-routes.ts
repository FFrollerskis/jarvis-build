// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { IncomingMessage } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import type { IdentityProfileFailure, IdentityProfileResult, IdentityProfileVersion } from "./identity-profile-store.ts";

/**
 * WP-JX6a (JX6-02): eierens ruter for identitets- og oppdragsprofilen. `POST /owner/identity-profile` (active | history, kun lesing) og `POST /owner/identity-profile/write`
 * (save | rollback). DORMANT: uten `deps.identityProfile` (satt av `main.ts` KUN med `JARVIS_IDENTITY_PROFILE=on`) finnes ikke rutene (404, identisk med main). Ingen modell og
 * intet verktøy kan nå dem: profilen kan bare skrives av eieren herfra.
 *
 * Identitet, tenant og person kommer UTELUKKENDE fra det verifiserte grantet. Rekkefølge: kropp/grant -> kun den suverene eieren (fail closed, `tool.denied` ved avslag) ->
 * step-up (signert enhet, eier-kanal) for skriving -> felt og typer -> tjenesten. Tilbakerulling krever i tillegg `confirm: true`. Svarene er `cache-control: no-store`.
 */
export const IDENTITY_PROFILE_PATH = "/owner/identity-profile";
export const IDENTITY_PROFILE_WRITE_PATH = "/owner/identity-profile/write";
export const IDENTITY_PROFILE_TOOL_ID = "identity_profile";
export const IDENTITY_PROFILE_READ_ACTIONS = ["active", "history"] as const;
export const IDENTITY_PROFILE_WRITE_ACTIONS = ["save", "rollback"] as const;
export const IDENTITY_PROFILE_BODY_KEYS = ["action", "limit"] as const;
export const IDENTITY_PROFILE_WRITE_BODY_KEYS = ["action", "profile", "version", "expected_version", "confirm"] as const;
const READ_BODY_BYTES = 1_024;
// Fem tekstfelt på til sammen rundt 6 000 tegn; UTF-8 og JSON-escaping kan firedoble det.
const WRITE_BODY_BYTES = 32_768;
const NO_STORE = { "cache-control": "no-store" } as const;

export interface IdentityProfileApiDeps {
  active(tenantId: string): Promise<IdentityProfileVersion | null>;
  history(tenantId: string, limit: number): Promise<IdentityProfileVersion[]>;
  save(identity: IdentityContext, input: unknown, expectedVersion?: number): Promise<IdentityProfileResult>;
  rollback(identity: IdentityContext, version: number, expectedVersion?: number): Promise<IdentityProfileResult>;
}

export interface IdentityProfileRouteHelpers {
  /** Kropp -> forbudte identitetsfelt -> hvitelistede felt -> grant -> enhets-rate-limit (server.ts `authedRequest`). Sender selv svar og gir `null` ved avslag. */
  authed(allowedKeys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  /** Eier-porten; sender selv `403 owner_required` og gir `false` ved avslag. */
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  /** Step-up: `undefined` = godkjent, ellers årsakskoden. */
  stepUp(identity: IdentityContext, action: string): string | undefined;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

const isVersionNumber = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

function failureStatus(failure: IdentityProfileFailure): { status: number; body: Record<string, unknown> } {
  switch (failure.error) {
    case "invalid_field":
    case "secret_detected":
      return { status: 400, body: { error: failure.error, field: failure.field } };
    case "version_conflict":
      return { status: 409, body: { error: failure.error, active_version: failure.active_version } };
    case "already_active":
      return { status: 409, body: { error: failure.error } };
    case "version_not_found":
      return { status: 404, body: { error: "not_found" } };
  }
}

/** Returnerer `true` når ruten er håndtert (svar sendt), `false` når stien/metoden ikke er en av disse rutene. */
export async function handleIdentityProfileRoute(req: IncomingMessage, pathname: string, deps: IdentityProfileApiDeps, h: IdentityProfileRouteHelpers): Promise<boolean> {
  if (req.method !== "POST") return false;
  const writing = pathname === IDENTITY_PROFILE_WRITE_PATH;
  if (!writing && pathname !== IDENTITY_PROFILE_PATH) return false;
  const authed = await h.authed(writing ? IDENTITY_PROFILE_WRITE_BODY_KEYS : IDENTITY_PROFILE_BODY_KEYS, writing ? WRITE_BODY_BYTES : READ_BODY_BYTES);
  if (authed === null) return true;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const actions: readonly string[] = writing ? IDENTITY_PROFILE_WRITE_ACTIONS : IDENTITY_PROFILE_READ_ACTIONS;
  const rawAction = body["action"];
  const action = typeof rawAction === "string" && actions.includes(rawAction) ? rawAction : undefined;
  const label = action ?? "unknown";

  if (!(await h.requireOwner(identity, { tool_id: IDENTITY_PROFILE_TOOL_ID, action: label }))) return true;
  const bad = (reason: string): true => {
    h.json(400, { error: "malformed_request", reason, request_id: requestId }, NO_STORE);
    return true;
  };
  const ok = (data: unknown): true => {
    h.json(200, { ok: true, data }, NO_STORE);
    return true;
  };
  const answer = (result: IdentityProfileResult): true => {
    if (result.ok) return ok({ profile: result.profile });
    const failure = failureStatus(result);
    h.json(failure.status, { ...failure.body, request_id: requestId }, NO_STORE);
    return true;
  };

  if (writing) {
    const stepUp = h.stepUp(identity, `identity_profile_${label}`);
    if (stepUp !== undefined) {
      h.json(403, { error: "step_up_required", reason: stepUp, request_id: requestId }, NO_STORE);
      return true;
    }
    if (action === undefined) return bad("action_not_allowed");
    const expected = body["expected_version"];
    if (expected !== undefined && !isVersionNumber(expected, 0)) return bad("expected_version");
    if (action === "save") {
      if (body["version"] !== undefined || body["confirm"] !== undefined) return bad("field_not_allowed_for_action");
      return answer(await deps.save(identity, body["profile"], expected));
    }
    if (body["profile"] !== undefined) return bad("field_not_allowed_for_action");
    if (body["confirm"] !== true) return bad("confirm_required");
    const version = body["version"];
    if (!isVersionNumber(version, 1)) return bad("version");
    return answer(await deps.rollback(identity, version, expected));
  }

  if (action === undefined) return bad("action_not_allowed");
  const limit = body["limit"];
  if (action === "active") {
    if (limit !== undefined) return bad("field_not_allowed_for_action");
    return ok({ profile: await deps.active(identity.tenant_id) });
  }
  if (limit !== undefined && !(isVersionNumber(limit, 1) && limit <= 100)) return bad("limit");
  return ok({ versions: await deps.history(identity.tenant_id, limit ?? 20) });
}
