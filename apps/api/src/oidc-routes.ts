import type { IncomingMessage, ServerResponse } from "node:http";
import type { IdentityContext } from "@jarvis/contracts";
import { hasControlChar, subjectRef, type IdentityProviderLinkService, type LinkAuditAction, type OidcCallbackResult, type OidcLoginService, type OidcStartResult } from "@jarvis/core";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";

/**
 * WP-MC1a K5/K6/K8 (HF3 MC-1a): HTTP-rutene for OIDC-innlogging og eierens kobling av IdP-identiteter. DORMANT: uten `deps.oidc` (satt av main.ts KUN når `JARVIS_OIDC=on` og konfigurasjonen er gyldig) finnes ingen av
 * rutene (404, identisk med main) og de er heller ikke i de strenge per-IP-grensene.
 *
 *  - `GET /auth/oidc/start` (uautentisert): oppretter et forsøk (state/nonce/PKCE-verifier lagres server-side), setter binding-cookien og sender nettleseren (302) til IdP-ens autorisasjonsendepunkt. Kun `redirect_uri` godtas som
 *    parameter, og kun hvis den er EKSAKT lik en oppføring i allowlisten (ingen åpen omdirigering; ingen `return_to`).
 *  - `GET /auth/oidc/callback` (uautentisert): forbruker forsøket, verifiserer beviset og svarer KUN med et nøytralt utfall. Ingen sesjon, cookie med autoritet, grant eller token utstedes (sesjonsutstedelse er MC3, `DEFERRED`):
 *    en vellykket callback gir en revidert `oidc_login_verified` og en forseglet, intern `VerifiedLogin` som svaret aldri inneholder. Svar avslører aldri hvilken validering som feilet (kun en grov kategori) og aldri tokens, koder
 *    eller svar fra IdP-en. Binding-cookien slettes ved HVER callback.
 *  - `POST /owner/identity-links` (grant, KUN den suverene eieren): `preview | link | revoke | list`. `link` krever step-up (enhetssignert økt fra en eier-kanal) og typet bekreftelse (`LINK <person> <subject_ref>`), og utsteder er ALLTID den
 *    konfigurerte (aldri fra kroppen). Kroppen kan ikke bære identitetsfelt (`person_id` osv. avvises av `authed`): personen heter `target_person`. Selve opprettelsen er `IdentityProviderLinkService.createLink` (signert økt +
 *    autorisasjon + revisjon); denne ruten har ingen egen skrivevei å omgå.
 */
export interface OidcCookieSpec {
  name: string;
  path: string;
  secure: boolean;
}

export interface OidcApiDeps {
  login: Pick<OidcLoginService, "start" | "complete">;
  /** Eksakt allowlist; første er standard for `start`. */
  redirectUris: readonly string[];
  cookie: OidcCookieSpec;
  /** Den konfigurerte utstederen: koblinger opprettes alltid mot denne. */
  issuer: string;
  links: Pick<IdentityProviderLinkService, "createLink" | "revokeLink" | "listForPerson" | "auditMalformedRequest">;
}

export interface OidcRouteHelpers {
  res: ServerResponse;
  authed(keys: readonly string[], maxBytes?: number): Promise<{ identity: IdentityContext; body: Record<string, unknown> } | null>;
  requireOwner(identity: IdentityContext, subject: { tool_id: string; action: string }): Promise<boolean>;
  /** WP-SECFIX4 (F1b): nødbremsen for en handling som UTVIDER tilgang. Sender selv 503 `effect_blocked` og gir `true` når bremsen er på eller ikke kan leses (kalles FØR noe skrives). */
  brakeExpanding(identity: IdentityContext, action: string): Promise<boolean>;
  json(status: number, body: unknown, headers?: Record<string, string>): void;
  requestId(): string;
}

export const OIDC_START_PATH = "/auth/oidc/start";
export const OIDC_CALLBACK_PATH = "/auth/oidc/callback";
export const OIDC_LINKS_PATH = "/owner/identity-links";
/** Stier som får den strenge per-IP-grensen (samme grense som øvrige autentiseringsruter) KUN når ruten finnes. */
export const OIDC_STRICT_PATHS: readonly string[] = [OIDC_START_PATH, OIDC_CALLBACK_PATH];

const LINK_BODY_KEYS = ["grant_token", "action", "target_person", "subject", "link_id", "reason", "confirm"] as const;
/** Fritekstfeltene som lagres/slås opp (B-L1): kontrolltegn i dem avvises med 400 før noe røres. `confirm` regnes ikke med (en feil frase er bare en uriktig bekreftelse). */
const LINK_TEXT_KEYS = ["target_person", "subject", "link_id", "reason"] as const;
const LINK_AUDIT_ACTION: Record<string, LinkAuditAction> = { preview: "preview", link: "create", revoke: "revoke", list: "list" };
const NO_STORE: Record<string, string> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'"
};
const MAX_PARAM = { code: 2048, state: 256, error: 128, iss: 512, redirect_uri: 2048 } as const;

function respond(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...NO_STORE, ...extra });
  res.end(JSON.stringify(body));
}

function cookieHeader(spec: OidcCookieSpec, value: string, maxAgeSeconds: number): string {
  return `${spec.name}=${value}; Max-Age=${maxAgeSeconds}; Path=${spec.path}; HttpOnly; SameSite=Lax${spec.secure ? "; Secure" : ""}`;
}

/** Verdien av binding-cookien, eller `undefined` (mangler, eller finnes flere ganger = tvetydig og dermed ikke brukt). */
export function readBindingCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length > 4096) return undefined;
  const values: string[] = [];
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) values.push(part.slice(index + 1).trim());
  }
  if (values.length !== 1) return undefined;
  const value = values[0] as string;
  return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : undefined;
}

/** `string` når parameteren finnes nøyaktig én gang og er innenfor grensen, `undefined` når den mangler, `null` når den er duplisert eller for lang. */
function singleParam(url: URL, name: string, max: number): string | undefined | null {
  const all = url.searchParams.getAll(name);
  if (all.length === 0) return undefined;
  const value = all[0] as string;
  if (all.length > 1 || value.length > max) return null;
  return value;
}

const FAILURE_STATUS: Record<string, { status: number; error: string }> = {
  callback_invalid: { status: 400, error: "login_failed" },
  token_invalid: { status: 401, error: "login_failed" },
  identity_not_linked: { status: 403, error: "identity_not_linked" },
  auth_strength_insufficient: { status: 403, error: "auth_strength_insufficient" },
  idp_unavailable: { status: 503, error: "idp_unavailable" },
  configuration: { status: 503, error: "login_unavailable" },
  too_many_attempts: { status: 503, error: "too_many_attempts" }
};

function failureResponse(res: ServerResponse, category: string, requestId: string, extra: Record<string, string | string[]> = {}): void {
  const mapped = FAILURE_STATUS[category] ?? { status: 400, error: "login_failed" };
  respond(res, mapped.status, { error: mapped.error, request_id: requestId }, { ...(mapped.status === 503 ? { "retry-after": "30" } : {}), ...extra });
}

export async function handleOidcRoute(req: IncomingMessage, url: URL, deps: OidcApiDeps, h: OidcRouteHelpers): Promise<boolean> {
  const path = url.pathname;
  if (path === OIDC_START_PATH && req.method === "GET") {
    await handleStart(url, deps, h);
    return true;
  }
  if (path === OIDC_CALLBACK_PATH && req.method === "GET") {
    await handleCallback(req, url, deps, h);
    return true;
  }
  if (path === OIDC_LINKS_PATH && req.method === "POST") {
    await handleLinks(deps, h);
    return true;
  }
  return false;
}

async function handleStart(url: URL, deps: OidcApiDeps, h: OidcRouteHelpers): Promise<void> {
  const requestId = h.requestId();
  for (const key of new Set(url.searchParams.keys())) {
    if (key !== "redirect_uri") return respond(h.res, 400, { error: "malformed_request", reason: "unknown_parameter", request_id: requestId });
  }
  const requested = singleParam(url, "redirect_uri", MAX_PARAM.redirect_uri);
  if (requested === null) return respond(h.res, 400, { error: "malformed_request", reason: "invalid_redirect_uri", request_id: requestId });
  const redirectUri = requested ?? (deps.redirectUris[0] as string);
  // EKSAKT match mot allowlisten: ingen normalisering, prefiks- eller vertsmatch (åpen omdirigering).
  if (!deps.redirectUris.includes(redirectUri)) return respond(h.res, 400, { error: "malformed_request", reason: "invalid_redirect_uri", request_id: requestId });
  const started: OidcStartResult = await deps.login.start({ redirectUri });
  if (!started.ok) return failureResponse(h.res, started.category, requestId);
  respond(h.res, 302, { ok: true }, { location: started.authorizationUrl, "set-cookie": cookieHeader(deps.cookie, started.bindingSecret, started.ttlSeconds) });
}

async function handleCallback(req: IncomingMessage, url: URL, deps: OidcApiDeps, h: OidcRouteHelpers): Promise<void> {
  const requestId = h.requestId();
  // Binding-cookien brukes (eller mangler) og slettes UANSETT utfall: den er engangs og følger forsøket.
  const clear = cookieHeader(deps.cookie, "", 0);
  const bindingSecret = readBindingCookie(req, deps.cookie.name);
  const params = { code: singleParam(url, "code", MAX_PARAM.code), state: singleParam(url, "state", MAX_PARAM.state), error: singleParam(url, "error", MAX_PARAM.error), iss: singleParam(url, "iss", MAX_PARAM.iss) };
  if (Object.values(params).some((v) => v === null)) return respond(h.res, 400, { error: "login_failed", request_id: requestId }, { "set-cookie": clear });
  const result: OidcCallbackResult = await deps.login.complete({
    ...(params.code !== undefined && params.code !== null ? { code: params.code } : {}),
    ...(params.state !== undefined && params.state !== null ? { state: params.state } : {}),
    ...(params.error !== undefined && params.error !== null ? { error: params.error } : {}),
    ...(params.iss !== undefined && params.iss !== null ? { iss: params.iss } : {}),
    ...(bindingSecret !== undefined ? { bindingSecret } : {})
  });
  if (!result.ok) return failureResponse(h.res, result.category, requestId, { "set-cookie": clear });
  // Utfallet er auditert og `VerifiedLogin` er forseglet internt (MC3 konsumerer den senere). Svaret inneholder ingenting om personen, tenanten eller beviset.
  respond(h.res, 200, { ok: true, status: "verified", session: "not_issued", request_id: requestId }, { "set-cookie": clear });
}

const LINK_FAILURE_STATUS: Record<string, number> = {
  invalid_input: 400, step_up_required: 403, not_authorized: 403, membership_missing: 409, subject_linked_to_other_person: 409, subject_linked_elsewhere: 409, not_found: 404
};

async function handleLinks(deps: OidcApiDeps, h: OidcRouteHelpers): Promise<void> {
  const authed = await h.authed(LINK_BODY_KEYS);
  if (authed === null) return;
  const { identity, body } = authed;
  const requestId = h.requestId();
  const action = body["action"];
  if (typeof action !== "string" || !["preview", "link", "revoke", "list"].includes(action)) return h.json(400, { error: "malformed_request", reason: "action_not_allowed", request_id: requestId });
  if (!(await h.requireOwner(identity, { tool_id: "idp_links", action }))) return;
  // B-L1: NUL og andre kontrolltegn i fritekstfeltene ga tidligere 500 (Postgres 22021). Nå 400 + en revidert avvisning (lukket kode, aldri teksten), FØR noe slås opp eller skrives.
  if (LINK_TEXT_KEYS.some((key) => typeof body[key] === "string" && hasControlChar(body[key] as string))) {
    await deps.links.auditMalformedRequest(identity, LINK_AUDIT_ACTION[action] as LinkAuditAction);
    return h.json(400, { error: "malformed_request", reason: "invalid_characters", request_id: requestId }, NO_STORE);
  }
  const text = (key: string, max: number): string | undefined =>
    (typeof body[key] === "string" && (body[key] as string).length > 0 && (body[key] as string).length <= max && !hasControlChar(body[key] as string) ? (body[key] as string) : undefined);
  const targetPerson = text("target_person", 200);
  const subject = text("subject", 255);

  if (action === "preview" || action === "link") {
    if (targetPerson === undefined || subject === undefined) return h.json(400, { error: "malformed_request", reason: "target_person_and_subject_required", request_id: requestId });
    // B-L5: bekreftelsen binder PERSONEN OG SUBJECT (`subject_ref`, hashen eieren sammenlignet i preview): en bytte av subject mellom preview og link gir en annen frase og avvises.
    const ref = subjectRef(deps.issuer, subject);
    const phrase = `LINK ${targetPerson} ${ref}`;
    if (action === "preview") {
      // `subject_ref` er samme hash som revisjonsradene `oidc_login_unlinked` bærer: eieren kan sammenligne den med et faktisk, ukoblet innloggingsforsøk FØR koblingen bekreftes (feil subject = feil person får tilgang).
      return h.json(200, { ok: true, data: { issuer: deps.issuer, target_person: targetPerson, subject, subject_ref: ref, tenant_id: identity.tenant_id, confirm_phrase: phrase, requires_step_up: true } }, NO_STORE);
    }
    const denial = ownerStepUpDenial(identity);
    if (denial !== undefined) return h.json(403, { error: "step_up_required", reason: denial, request_id: requestId });
    // WP-SECFIX4 (F1b): `link` utvider tilgang og nektes som en effekt-rute mens nødbremsen er på (etter eier og steg-opp, FØR bekreftelsen og FØR noe skrives); forhåndsvisning, tilbakekall og liste virker.
    if (await h.brakeExpanding(identity, "link")) return;
    // B-L5: et feilet forsøk ekkoer ALDRI frasen (preview er den eneste kilden): ellers kunne en blind kaller lese svaret og sende det rett tilbake uten å ha sammenlignet hashen.
    if (body["confirm"] !== phrase) return h.json(400, { error: "confirmation_required", request_id: requestId });
    const created = await deps.links.createLink(identity, { person_id: targetPerson, issuer: deps.issuer, subject });
    if (!created.ok) return h.json(LINK_FAILURE_STATUS[created.reason] ?? 400, { error: "link_denied", reason: created.reason, request_id: requestId }, NO_STORE);
    return h.json(200, { ok: true, data: { link_id: created.link.link_id, outcome: created.outcome, status: created.link.status, target_person: created.link.person_id } }, NO_STORE);
  }

  if (action === "revoke") {
    const linkId = text("link_id", 80);
    const reason = text("reason", 200);
    if (linkId === undefined || reason === undefined) return h.json(400, { error: "malformed_request", reason: "link_id_and_reason_required", request_id: requestId });
    // WP-SECFIX6 (R7): tilbakekall endrer hvem som kan logge inn som personen og krever samme step-up (signert enhetsøkt) som `link`, FØR bekreftelsen vurderes og FØR noe skrives. Tjenesten (`revokeLink`) godtar fortsatt `active` som risikoreduserende; strengheten ligger bevisst på ruten.
    const revokeDenial = ownerStepUpDenial(identity);
    if (revokeDenial !== undefined) return h.json(403, { error: "step_up_required", reason: revokeDenial, request_id: requestId });
    const phrase = `REVOKE ${linkId}`;
    if (body["confirm"] !== phrase) return h.json(400, { error: "confirmation_required", confirm_phrase: phrase, request_id: requestId });
    const revoked = await deps.links.revokeLink(identity, { link_id: linkId, reason });
    if (!revoked.ok) return h.json(LINK_FAILURE_STATUS[revoked.reason] ?? 400, { error: "link_denied", reason: revoked.reason, request_id: requestId }, NO_STORE);
    return h.json(200, { ok: true, data: { link_id: revoked.link.link_id, status: revoked.link.status } }, NO_STORE);
  }

  if (targetPerson === undefined) return h.json(400, { error: "malformed_request", reason: "target_person_required", request_id: requestId });
  const listed = await deps.links.listForPerson(identity, targetPerson);
  if (!listed.ok) return h.json(LINK_FAILURE_STATUS[listed.reason] ?? 400, { error: "link_denied", reason: listed.reason, request_id: requestId }, NO_STORE);
  return h.json(200, {
    ok: true,
    data: { links: listed.links.map((l) => ({ link_id: l.link_id, issuer: l.issuer, subject: l.subject, status: l.status, linked_at: l.linked_at.toISOString(), revoked_at: l.revoked_at?.toISOString() ?? null })) }
  }, NO_STORE);
}
