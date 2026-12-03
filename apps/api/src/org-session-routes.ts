import type { IncomingMessage, ServerResponse } from "node:http";
import { clientSafeSwitchCode, hasControlOrInvalidUnicode, isValidTenantIdInput, type IdentityContext } from "@jarvis/contracts";
import type { OrgSessionService, VerifiedSessionGrant } from "@jarvis/core";
import { FORBIDDEN_IDENTITY_BODY_KEYS } from "./http-guard.ts";

/**
 * WP-MC3 K5/K7 (HF3 MC-3, §3.2, §9.4): HTTP-rutene for org-sesjoner. DORMANT: uten `deps.orgSessions` (satt av main.ts KUN med `JARVIS_MC_ORG_SESSIONS=true` + `JARVIS_MC_MEMBERSHIP_V2=true`) finnes ingen av dem (404, identisk med main), og
 * ingen av dem er i den strenge per-IP-grensen (med flagget PÅ er begge det).
 *
 *  - `POST /session/switch-org`: kroppen er KUN `{ grant_token, target_tenant_id }`. Identiteten (person, tenant, enhet, styrke, kanal) kommer ALLTID fra det verifiserte kilde-grantet; et identitetsfelt i kroppen, en spørringsparameter eller en ukjent nøkkel
 *    gir 400 FØR noe annet skjer. Svaret er samme form som `/session/authorize` (`{ ok, grant, session_id, identity }`) og inneholder aldri epoke, medlemskapsdetaljer eller hvorfor et avslag kom: `step_up_required` og `idp_degraded` er handlingsbare,
 *    alt annet er `switch_denied` (ingen orakel for andre organisasjoners eksistens eller medlemmer).
 *  - `GET /me/memberships`: grantet legges fram i `Authorization: Bearer <grant_token>` (aldri i URL-en: den havner i logger og Referer). Ingen spørringsparametere, og ingen header utenom `Authorization` leses (en `x-tenant-id` er uten virkning).
 *    Svaret lister KUN organisasjoner der personen har et aktivt medlemskap innenfor vinduet og organisasjonen tar imot sesjoner; ingen limits, registreringsnummer, IdP-felt, andres medlemmer eller interne id-er.
 */
export interface OrgSessionsApiDeps {
  service: Pick<OrgSessionService, "switchOrg" | "listMemberships">;
}

export interface OrgSessionRouteHelpers {
  res: ServerResponse;
  /** Leser og validerer kroppen som `grantBodyOrReject` (ikke-objekt, forbudt identitetsfelt, ukjent felt, manglende grant). Svaret er allerede sendt og resultatet `null` ved avvisning. */
  parseGrantBody(allowedKeys: readonly string[]): Promise<Record<string, unknown> | null>;
  /** `resolveFromGrant`: grant + identitet + (med flagget PÅ) org-bindingen. `responded: true` = 429 er allerede sendt. */
  resolveGrant(token: string): Promise<{ ok: true; identity: IdentityContext; grant: VerifiedSessionGrant } | { ok: false; reason: string; responded?: true }>;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

export const SWITCH_ORG_PATH = "/session/switch-org";
export const MY_MEMBERSHIPS_PATH = "/me/memberships";
/** Stier som får den strenge per-IP-grensen (som `AUTH_ROUTES`) KUN når rutene finnes. Medlemskapslisten er med fordi den koster én kort transaksjon pr tenant (kostnaden følger antall organisasjoner, ikke svaret). */
export const ORG_SESSION_STRICT_PATHS: readonly string[] = [SWITCH_ORG_PATH, MY_MEMBERSHIPS_PATH];

const SWITCH_BODY_KEYS = ["grant_token", "target_tenant_id"] as const;
const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;
const BEARER = /^Bearer ([^\s,]{1,512})$/;

/** Avviser enhver spørringsparameter (en klient-sendt tenant i URL-en kan aldri bytte noe): `identity_field_forbidden` for identitetsnøkler, ellers `unknown_field`. `true` = avvist og besvart. */
function rejectQuery(url: URL, h: OrgSessionRouteHelpers): boolean {
  const keys = [...url.searchParams.keys()];
  if (keys.length === 0) return false;
  const forbidden = keys.find((key) => FORBIDDEN_IDENTITY_BODY_KEYS.includes(key));
  if (forbidden !== undefined) h.json(400, { error: "identity_field_forbidden", field: forbidden, request_id: h.requestId() });
  else h.json(400, { error: "malformed_request", reason: "unknown_field", request_id: h.requestId() });
  return true;
}

export async function handleOrgSessionRoute(req: IncomingMessage, url: URL, deps: OrgSessionsApiDeps, h: OrgSessionRouteHelpers): Promise<boolean> {
  if (req.method === "POST" && url.pathname === SWITCH_ORG_PATH) {
    await handleSwitch(url, deps, h);
    return true;
  }
  if (req.method === "GET" && url.pathname === MY_MEMBERSHIPS_PATH) {
    await handleMemberships(req, url, deps, h);
    return true;
  }
  return false;
}

async function handleSwitch(url: URL, deps: OrgSessionsApiDeps, h: OrgSessionRouteHelpers): Promise<void> {
  if (rejectQuery(url, h)) return;
  const body = await h.parseGrantBody(SWITCH_BODY_KEYS);
  if (body === null) return;
  // Ubetrodd inndata fra kroppen avvises som 400 FØR grantet verifiseres og FØR tjenesten kalles: måltenanten må ha tenant-id-formen (og aldri inneholde kontrolltegn, NUL eller ugyldig Unicode), og tokenet aldri kontrolltegn/ugyldig Unicode.
  // Aldri en rå databasefeil (en NUL i en streng gir 22021 mot Postgres) og aldri en 500.
  const target = body["target_tenant_id"];
  if (!isValidTenantIdInput(target)) {
    h.json(400, { error: "malformed_request", reason: "target_tenant_id", request_id: h.requestId() });
    return;
  }
  const grantToken = body["grant_token"] as string;
  if (hasControlOrInvalidUnicode(grantToken)) {
    h.json(400, { error: "malformed_request", reason: "grant_token", request_id: h.requestId() });
    return;
  }
  const resolved = await h.resolveGrant(grantToken);
  if (!resolved.ok) {
    if (resolved.responded === true) return;
    h.json(403, { error: "identity_denied", reason: resolved.reason, request_id: h.requestId() }, NO_STORE);
    return;
  }
  const outcome = await deps.service.switchOrg({ identity: resolved.identity, grant: resolved.grant, target_tenant_id: target });
  if (!outcome.ok) {
    h.json(403, { error: clientSafeSwitchCode(outcome.code), request_id: h.requestId() }, NO_STORE);
    return;
  }
  // Samme form som `/session/authorize`: grantet er det klienten bruker videre; `identity` er den vanlige kontekstkontrakten (aldri epoke eller medlemskapsdetaljer).
  h.json(200, { ok: true, grant: outcome.grant, session_id: outcome.session_id, identity: outcome.identity }, NO_STORE);
}

async function handleMemberships(req: IncomingMessage, url: URL, deps: OrgSessionsApiDeps, h: OrgSessionRouteHelpers): Promise<void> {
  if (rejectQuery(url, h)) return;
  const header = req.headers.authorization;
  const match = typeof header === "string" ? BEARER.exec(header) : null;
  if (match === null || match[1] === undefined || hasControlOrInvalidUnicode(match[1])) {
    h.json(401, { error: "grant_required", request_id: h.requestId() }, NO_STORE);
    return;
  }
  const resolved = await h.resolveGrant(match[1]);
  if (!resolved.ok) {
    if (resolved.responded === true) return;
    h.json(403, { error: "identity_denied", reason: resolved.reason, request_id: h.requestId() }, NO_STORE);
    return;
  }
  const memberships = await deps.service.listMemberships(resolved.identity);
  h.json(200, { ok: true, data: { memberships } }, NO_STORE);
}
