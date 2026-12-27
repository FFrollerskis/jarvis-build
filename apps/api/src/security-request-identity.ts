import type { ServerResponse } from "node:http";
import { withTenantTransaction, writeAudit, type VerifiedSessionGrant } from "@jarvis/core";
import { IdentityContextSchema, clientSafeGrantReason, orgSessionIdentityFields, type IdentityContext } from "@jarvis/contracts";
import type { RateLimiter } from "./http-guard.ts";
import { routeBrake } from "./kill-switch-brake.ts";
import type { ApiDeps } from "./server.ts";

/**
 * Grant-oppløsningen og eier-porten for HTTP-API-et (flyttet ut av `server.ts` uten atferdsendring, så de ligger i den beskyttede `security-*`-familien).
 * `server.ts` gir svarhjelperne og enhetsgrensen inn, så trådformatet defineres fortsatt ETT sted; avgjørelsene (verifisering, identitet, grense, nødbrems, eier) tas her.
 */
export interface RequestIdentityIo {
  readonly json: (res: ServerResponse, status: number, body: unknown) => void;
  readonly requestIdOf: (res: ServerResponse) => string;
  /** Per-enhet-grensen for forespørselen (`undefined` = ingen grense koblet for denne responsen). */
  readonly deviceLimiter: (res: ServerResponse) => RateLimiter | undefined;
  /** Logger en tapt `tool.denied`-revisjonsrad (avslaget står uansett). Selve loggkallet står i `server.ts`, der det sto før (loggsink-vakten teller kallene pr. fil). */
  readonly logAuditFailure: (subject: { tool_id: string; action: string }, err: unknown) => void;
}

export function makeRequestIdentity(io: RequestIdentityIo) {
  const { json, requestIdOf, deviceLimiter, logAuditFailure } = io;

  /**
   * D-131 funn 1: DEN ENE veien fra et framlagt bærer-bevis til en
   * kontraktvalidert `IdentityContext`.
   *
   * To uavhengige porter, i denne rekkefølgen:
   *
   *   1. `grants.verify()` - er beviset selv fortsatt gyldig? (finnes / ikke
   *      utløpt / ikke tilbakekalt / enhetsnøkkelen er fortsatt NØYAKTIG den som
   *      ble bevist da grantet ble utstedt). Det er her tilbakekalling og
   *      nøkkelrotasjon slår inn STRUKTURELT, ved hvert eneste kall.
   *   2. `identity.resolveIdentity()` - er kombinasjonen person↔tenant↔enhet↔
   *      space fortsatt tillatt NÅ? Et grant fryser ikke medlemskap: mister
   *      personen tilgangen, eller slettes enheten/space-en, nektes kallet
   *      umiddelbart selv om grantet ennå ikke er utløpt.
   *
   * Hvert felt kommer fra grant-raden - `auth_strength` inkludert. En transport
   * kan derfor ikke lenger «oppgradere» seg selv: en `active`-autoritet (f.eks.
   * Telegram sin bot-token-baserte sesjon) forblir `active` hele veien, mens
   * kun et enhetssignert grant er `signed`.
   */
  async function resolveFromGrant(
    deps: ApiDeps,
    grantToken: string,
    res: ServerResponse
  ): Promise<{ ok: true; identity: IdentityContext; grant?: VerifiedSessionGrant } | { ok: false; reason: string; responded?: true }> {
    const verified = await deps.grants.verify(grantToken);
    if (!verified.ok) {
      // WP-MC3: de tre nye org-grunnene (kun med flagget PÅ) blir `reauthorization_required` mot klienten; alle eldre grunner er uendret.
      return { ok: false, reason: clientSafeGrantReason(verified.reason) };
    }
    const grant = verified.grant;
    const resolved = await deps.identity.resolveIdentity({
      person_id: grant.person_id,
      tenant_id: grant.tenant_id,
      memory_space: grant.memory_space,
      session_id: grant.session_id,
      device_id: grant.device_id,
      channel: grant.channel,
      auth_strength: grant.auth_strength
    });
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason };
    }
    // Arkitekt-review (P3): per-enhet rate limit gjelder ALLE grant-beskyttede ruter (ikke bare `authedRequest`-rutene) - et gyldig
    // grant er det som identifiserer enheten, så grensen tas først ETTER vellykket verifisering. Svaret (429) sendes her.
    const limiter = deviceLimiter(res);
    if (limiter && !limiter.take(`${resolved.identity.tenant_id}|${resolved.identity.device_id}`)) {
      json(res, 429, { error: "rate_limited", request_id: requestIdOf(res) });
      return { ok: false, reason: "rate_limited", responded: true };
    }
    // WP-SECFIX4: nødbremsen på rutenivå - ETTER autentisering og enhetsgrensen (ingen bremsetilstand lekker til uautentiserte), FØR noen rute har skrevet eller køet noe. `res` er påkrevd: uten den kan ruten ikke slås opp.
    // Markøren på konfig-ruter settes kun for eieren (`deps.ownerGate`, samme port som `owner_required`); avslaget på effekt-ruter er det samme for alle.
    const braked = await routeBrake(deps.emergencyBrake, res, resolved.identity, deps.ownerGate);
    if (braked !== undefined) {
      json(res, braked.status, braked.body);
      return { ok: false, reason: braked.body.reason, responded: true };
    }
    // WP-MC3 (kun `deps.orgSessions`, dvs. flagg PÅ): epoken og policyversjonen grantet er bundet til følger identiteten (serveren har nettopp verifisert at de fortsatt gjelder) - aldri fra en forespørsel. Uten flagget er svaret NØYAKTIG som før.
    if (deps.orgSessions === undefined) return { ok: true, identity: resolved.identity };
    return { ok: true, identity: IdentityContextSchema.parse({ ...resolved.identity, ...orgSessionIdentityFields(grant) }), grant };
  }

  /**
   * Gjennomgang av PR #324 (M3): `authedRequest` bekrefter bare at grantet er gyldig - IKKE at innehaveren er eieren. `/incidents/transition` merket derfor enhver autentisert person som `actor_kind: "owner"` (en
   * delegert/sekundær person i eierens tenant kunne lukke eierens hendelser og dermed dempe produsentene), og `/incidents/repair` og `/infra/overview` hadde ingen eier-sjekk. Denne porten bruker
   * `deps.ownerGate` (= kontrollsentrenes `ownerPredicate`, ingen ny logikk). Avslag: `403 owner_required` og en vanlig `tool.denied`-revisjonsrad (som H0), skrevet i AKTØRENS egen tenant. Fail-closed.
   */
  async function requireOwner(
    res: ServerResponse, deps: ApiDeps, identity: IdentityContext, subject: { tool_id: string; action: string }
  ): Promise<boolean> {
    let allowed = false;
    try {
      allowed = deps.ownerGate !== undefined && deps.ownerGate(identity) === true;
    } catch {
      allowed = false;
    }
    if (allowed) return true;
    const reason = deps.ownerGate === undefined ? "owner_gate_not_configured" : "owner_required";
    const pool = deps.incidents?.pool;
    if (pool) {
      await withTenantTransaction(pool, identity.tenant_id, (client) =>
        writeAudit(client, identity, { type: "tool.denied", decision: "DENY", reason, tool_id: subject.tool_id, action: subject.action })
      ).catch((err: unknown) => logAuditFailure(subject, err));
    }
    json(res, 403, { error: "owner_required", reason, request_id: requestIdOf(res) });
    return false;
  }

  return { resolveFromGrant, requireOwner };
}
