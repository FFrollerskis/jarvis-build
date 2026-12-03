import { createHash } from "node:crypto";
import type pg from "pg";
import {
  ORG_ROLES_DAY1_ACTIVE,
  channelAllowedForDeviceKind,
  defaultSwitchMemorySpace,
  effectiveOrgRoles,
  membershipUsabilityFromWindow,
  orgLifecycleCapabilities,
  switchRequiresStepUp,
  type IdentityContext,
  type OrgRole,
  type OrgSwitchDenialCode,
  type SessionGrant,
  type StepUpBindingMode,
  type SwitchStepUpMode,
  type SwitchTargetOrg
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import type { DeviceService } from "./device-service.ts";
import { USABLE_MEMBERSHIP_SQL, type IdentityService } from "./identity-service.ts";
import { OrgSessionIssueDenied, type SessionGrantService, type VerifiedSessionGrant } from "./session-grant-service.ts";
import type { SessionService } from "./session-service.ts";
import { listAllTenantIds } from "./tenant-catalog.ts";

/**
 * WP-MC3 (HF3 MC-3, D-MC-19, §3.2, §9.4): org-sesjoner. `OrgSessionService` eier to ting, begge bak flagget `JARVIS_MC_ORG_SESSIONS` (api-ruter finnes kun da):
 *
 *  - `switchOrg`: en org-switch er en NY, server-utstedt `SessionGrant` for måltenanten (aldri en mutasjon av et eksisterende grants tenant). Identiteten kommer ALLTID fra kilde-grantet som kalleren allerede har verifisert (`resolveFromGrant`); kroppen bærer
 *    kun måltenanten. Alt skjer i ÉN transaksjon i MÅLTENANTEN (RLS): medlemskapet og organisasjonen leses, step-up-regelen avgjøres, SAMME enhetsnøkkel finnes i måltenanten, et NYTT samtalesegment startes og grantet utstedes (`SessionGrantService.issueOn` binder epoken og
 *    håndhever IdP-regelen). Et avslag skriver ingenting i måltenanten (kun `session.org_switch_denied` i KILDE-tenanten: en utenforstående kan aldri fylle en annen organisasjons revisjon). Kilde-grantet revokeres IKKE (brukeren kan ha begge åpne), og et avledet
 *    grant lever aldri lenger enn kilden (ingen forlengelse av det første enhetsbeviset via en kjede av switcher).
 *  - `listMemberships`: kun organisasjoner der personen har et AKTIVT medlemskap innenfor vinduet og organisasjonen tar imot sesjoner, i en klientsikker form (ingen limits, registreringsnummer, andre medlemmer, IdP-felt eller interne id-er).
 *
 * Tenanten utledes ALDRI fra klienten: ingen header, slug eller kropp velger «nåværende» org.
 */

/** En kort, stabil referanse til en id i revisjonsraden (aldri selve verdien): 16 hex av SHA-256, samme formel som `shortFingerprint` i Tool Gateway (kan ikke importeres herfra). */
function ref(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

const TARGET_TENANT_MAX = 128;
const LIST_CONCURRENCY = 4;
const LIST_MAX = 100;

export interface OrgSessionServiceDeps {
  pool: pg.Pool;
  devices: DeviceService;
  sessions: SessionService;
  identity: IdentityService;
  /** MÅ være konstruert med `orgSessions: true` (ellers utstedes ingen epoke-bundne grants, og switchen nekter). */
  grants: SessionGrantService;
  /** WP-S1: kun `enforce` nekter en kanal som ikke hører til måltenantens enhetstype (samme modus som `authorizeProvenDevice`). */
  channelBindingMode?: StepUpBindingMode | undefined;
  /** `JARVIS_MC_SWITCH_STEPUP` (`always` = step-up for HVER switch). */
  switchStepUp?: SwitchStepUpMode | undefined;
  /** Oppfyller kildeidentiteten step-up (signert enhetsøkt fra en eier-kanal)? Gis av api (`ownerStepUpDenial` i Tool Gateway, som core ikke kan importere). Fail closed: mangler eller kaster = ikke oppfylt. */
  stepUpSatisfied?: ((identity: IdentityContext) => boolean) | undefined;
}

export interface OrgSwitchRequest {
  /** Kilde-identiteten og det VERIFISERTE kilde-grantet (`resolveFromGrant`): aldri fra kroppen. */
  identity: IdentityContext;
  grant: VerifiedSessionGrant;
  /** UBETRODD: kroppens `target_tenant_id`. Valideres her. */
  target_tenant_id: unknown;
}

export type OrgSwitchOutcome =
  | { ok: true; grant: SessionGrant; session_id: string; identity: IdentityContext; step_up_required: boolean }
  | { ok: false; code: OrgSwitchDenialCode };

export interface OrgMembershipListing {
  tenant_id: string;
  display_name: string;
  relation: "owner_controlled" | "external";
  roles: readonly OrgRole[];
  requires_step_up: boolean;
  org_state: string | null;
  current: boolean;
}

/** Kastes inne i måltenant-transaksjonen for å rulle ALT tilbake med en fast kode. */
class SwitchDenied extends Error {
  constructor(readonly code: OrgSwitchDenialCode, readonly audit: Record<string, unknown> = {}) {
    super(`org_switch_denied: ${code}`);
    this.name = "SwitchDenied";
  }
}

export class OrgSessionService {
  constructor(private readonly deps: OrgSessionServiceDeps) {}

  private stepUpOk(identity: IdentityContext): boolean {
    try {
      return this.deps.stepUpSatisfied !== undefined && this.deps.stepUpSatisfied(identity) === true;
    } catch {
      return false;
    }
  }

  async switchOrg(request: OrgSwitchRequest, nowMs: number = Date.now()): Promise<OrgSwitchOutcome> {
    const source = request.identity;
    const targetRaw = request.target_tenant_id;
    const targetRef = ref(typeof targetRaw === "string" ? targetRaw : `non_string:${typeof targetRaw}`);
    try {
      // K5-rekkefølgen (fail closed): (1) kilde-beviset er ikke utløpt, (2) målet er en gyldig tenant-id, (3) målet er ikke nåværende tenant; så medlemskap, organisasjon, step-up og enhet i måltenanten.
      if (!(request.grant.expires_at_ms > nowMs)) throw new SwitchDenied("source_grant_expired");
      if (typeof targetRaw !== "string" || targetRaw.length === 0 || targetRaw.length > TARGET_TENANT_MAX) throw new SwitchDenied("target_membership_missing");
      if (targetRaw === source.tenant_id) throw new SwitchDenied("same_tenant");
      return await this.switchInTarget(request, targetRaw, targetRef, nowMs);
    } catch (err) {
      if (!(err instanceof SwitchDenied)) throw err;
      // Revisjon av avslaget i KILDE-tenanten, i en egen transaksjon (alt i måltenanten er rullet tilbake). Fast kode + referanse; aldri klientens tekst.
      await withTenantTransaction(this.deps.pool, source.tenant_id, (client) =>
        writeAudit(
          client,
          { tenant_id: source.tenant_id, person_id: source.person_id, session_id: source.session_id, device_id: source.device_id },
          { type: "session.org_switch_denied", decision: "DENY", reason: err.code, payload: { target_ref: targetRef, ...err.audit } }
        )
      );
      return { ok: false, code: err.code };
    }
  }

  private async switchInTarget(request: OrgSwitchRequest, target: string, targetRef: string, nowMs: number): Promise<OrgSwitchOutcome> {
    const source = request.identity;
    const person = source.person_id;
    return withTenantTransaction(this.deps.pool, target, async (client) => {
      // 1. Medlemskap og organisasjon i måltenanten (ett oppslag; RLS = kun måltenantens rader). Personen leser kun SIN EGEN rad: en utenforstående får ingenting.
      const found = await client.query(
        `SELECT pt.status,
                (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started,
                (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired,
                t.kind, org.lifecycle_state, org.ownership_relation, org.security_tier, (org.tenant_id IS NOT NULL) AS has_profile
           FROM person_tenants pt
           JOIN tenants t ON t.tenant_id = pt.tenant_id
           LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id
          WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
        [person, target]
      );
      const row = found.rows[0] as
        | { status: string; started: boolean; not_expired: boolean; kind: string; lifecycle_state: string | null; ownership_relation: string | null; security_tier: string | null; has_profile: boolean }
        | undefined;
      if (row === undefined) throw new SwitchDenied("target_membership_missing");
      const usability = membershipUsabilityFromWindow(row.status, row.started === true, row.not_expired === true);
      if (!usability.usable) throw new SwitchDenied("target_membership_unusable", { detail: usability.detail });
      if (row.has_profile === true && !orgLifecycleCapabilities(String(row.lifecycle_state)).sessions_allowed) throw new SwitchDenied("target_org_not_active", { detail: `org_${String(row.lifecycle_state).slice(0, 40)}` });

      // 2. Step-up-regelen (ren funksjon). Kravet røpes aldri for klienten utover `step_up_required`.
      const org: SwitchTargetOrg | null = row.has_profile === true ? { ownership_relation: row.ownership_relation, security_tier: row.security_tier } : null;
      const stepUpRequired = switchRequiresStepUp({ auth_strength: request.grant.auth_strength }, { status: row.status }, org, this.deps.switchStepUp ?? "default");
      if (stepUpRequired && !this.stepUpOk(source)) throw new SwitchDenied("step_up_required", { step_up: true });

      // 3. SAMME nøkkel i måltenanten: enheten som bevistes i kilden (nøkkelavtrykket i kilde-grantet) må være innrullert (og ikke tilbakekalt) for personen i måltenanten, under en annen `device_id`. Raden låses og avtrykket sammenlignes på nytt
      //    (som `authorizeProvenDevice`, D-131b: en samtidig rotasjon kan ikke smette imellom).
      const sourceFingerprint = request.grant.device_key_fingerprint;
      if (typeof sourceFingerprint !== "string" || sourceFingerprint.length === 0) throw new SwitchDenied("target_device_not_enrolled", { detail: "source_fingerprint_missing" });
      const candidate = await client.query(
        `SELECT device_id FROM devices
          WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL AND public_key_pem IS NOT NULL
            AND encode(sha256(convert_to(public_key_pem, 'UTF8')), 'hex') = $3
          ORDER BY device_id LIMIT 1`,
        [target, person, sourceFingerprint]
      );
      const targetDevice = (candidate.rows[0] as { device_id: string } | undefined)?.device_id;
      if (targetDevice === undefined) throw new SwitchDenied("target_device_not_enrolled");
      const locked = await this.deps.devices.lockDeviceKeyOn(client, { tenant_id: target, person_id: person, device_id: targetDevice });
      if (locked === null || locked.fingerprint !== sourceFingerprint) throw new SwitchDenied("target_device_not_enrolled", { detail: "key_changed" });
      if (this.deps.channelBindingMode === "enforce" && !channelAllowedForDeviceKind(locked.device_kind, source.channel)) {
        throw new SwitchDenied("target_authorization_failed", { detail: "channel_not_allowed_for_device_kind" });
      }

      // 4. Fast standard-memory space for måltenanten (aldri overført fra kilden) og den kanoniske person/tenant/enhet/space-sjekken (medlemskap v2).
      const space = defaultSwitchMemorySpace(row.kind);
      if (space === null) throw new SwitchDenied("target_authorization_failed", { detail: "no_default_space" });
      const check = await this.deps.identity.checkAuthorizationOn(client, { person_id: person, tenant_id: target, memory_space: space, device_id: targetDevice });
      if (!check.ok) throw new SwitchDenied("target_authorization_failed", { detail: check.detail ?? check.reason });

      // 5. NYTT segment i måltenanten + nytt grant (IdP-regelen og epoke-bindingen håndheves i `issueOn`). Utløpet kappes til kildens.
      const segment = await this.deps.sessions.startSegmentOn(client, { tenant_id: target, person_id: person, device_id: targetDevice }, source.channel);
      let issued;
      try {
        issued = await this.deps.grants.issueOn(
          client,
          {
            tenant_id: target, person_id: person, device_id: targetDevice, session_id: segment.session_id, memory_space: space, channel: source.channel,
            auth_strength: request.grant.auth_strength, device_key_fingerprint: locked.fingerprint, expires_cap_ms: request.grant.expires_at_ms, origin: "org_switch"
          },
          nowMs
        );
      } catch (err) {
        if (err instanceof OrgSessionIssueDenied) {
          throw new SwitchDenied(err.reason === "idp_degraded" ? "idp_degraded" : err.detail === "source_grant_expired" ? "source_grant_expired" : "target_membership_unusable", err.audit);
        }
        throw err;
      }
      // Fail closed: en grant-tjeneste uten org-binding (flagget AV der) ville utstedt et grant uten epoke: ALT rulles tilbake.
      if (issued.org_bound !== true) throw new Error("org_sessions_not_enabled_on_grants");

      // 6. Revisjon på BEGGE sider i samme transaksjon (alt-eller-ingenting): måltenanten (innkommende) og kilde-tenanten (utgående). Ingen token, grant-id eller PII; kun referanser og faste felt.
      // (Epoken står i den tilhørende `session.org_grant_issued`-raden som `issueOn` skriver i samme transaksjon; den gjentas ikke her.)
      const facts = { channel: source.channel, memory_space: space, expires_at_ms: issued.expires_at_ms, step_up_required: stepUpRequired, new_segment: true };
      await writeAudit(client, { tenant_id: target, person_id: person, session_id: segment.session_id, device_id: targetDevice }, { type: "session.org_switch", decision: "ALLOW", payload: { direction: "in", counterpart_ref: ref(source.tenant_id), ...facts } });
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [source.tenant_id]);
      await writeAudit(client, { tenant_id: source.tenant_id, person_id: person, session_id: source.session_id, device_id: source.device_id }, { type: "session.org_switch", decision: "ALLOW", payload: { direction: "out", counterpart_ref: targetRef, ...facts } });
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [target]);

      const identity = this.deps.identity.buildContext({ person_id: person, tenant_id: target, memory_space: space, session_id: segment.session_id, device_id: targetDevice, channel: source.channel, auth_strength: request.grant.auth_strength });
      return {
        ok: true as const,
        grant: {
          grant_token: issued.grant_token,
          expires_at_ms: issued.expires_at_ms,
          session_id: segment.session_id,
          person_id: person,
          tenant_id: target,
          device_id: targetDevice,
          memory_space: space,
          channel: source.channel,
          auth_strength: request.grant.auth_strength
        },
        session_id: segment.session_id,
        identity,
        step_up_required: stepUpRequired
      };
    });
  }

  /**
   * K7: organisasjonene personen (fra det verifiserte grantet) har et brukbart medlemskap i. `person_tenants` har kun tenant-RLS, så hver tenant leses i sin EGEN transaksjon (kun personens egen rad); tenantene kommer fra den smale katalogfunksjonen.
   * Brukbart = SAMME fragment som resten av MC-2 (`USABLE_MEMBERSHIP_SQL`: aktiv, innenfor vinduet, org som tar imot sesjoner). Svaret har ingen limits, registreringsnummer, IdP-felt, andre medlemmer eller interne id-er utover det klienten trenger.
   */
  async listMemberships(identity: IdentityContext): Promise<OrgMembershipListing[]> {
    const tenantIds = await listAllTenantIds(this.deps.pool, 1000, { quiet: true });
    const mode = this.deps.switchStepUp ?? "default";
    const listings: OrgMembershipListing[] = [];
    for (let i = 0; i < tenantIds.length; i += LIST_CONCURRENCY) {
      const chunk = tenantIds.slice(i, i + LIST_CONCURRENCY);
      const rows = await Promise.all(
        chunk.map((tenantId) =>
          withTenantTransaction(this.deps.pool, tenantId, async (client) => {
            const result = await client.query(
              `SELECT pt.tenant_id, t.name, pt.role, pt.org_roles, org.lifecycle_state, org.ownership_relation, org.security_tier, (org.tenant_id IS NOT NULL) AS has_profile
                 FROM person_tenants pt
                 JOIN tenants t ON t.tenant_id = pt.tenant_id
                 LEFT JOIN organizations org ON org.tenant_id = pt.tenant_id
                WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`,
              [identity.person_id, tenantId]
            );
            return result.rows[0] as { tenant_id: string; name: string; role: string; org_roles: string[] | null; lifecycle_state: string | null; ownership_relation: string | null; security_tier: string | null; has_profile: boolean } | undefined;
          })
        )
      );
      for (const row of rows) {
        if (row === undefined) continue;
        const org: SwitchTargetOrg | null = row.has_profile === true ? { ownership_relation: row.ownership_relation, security_tier: row.security_tier } : null;
        const day1 = effectiveOrgRoles({ role: row.role, org_roles: row.org_roles }).filter((role) => (ORG_ROLES_DAY1_ACTIVE as readonly string[]).includes(role));
        listings.push({
          tenant_id: row.tenant_id,
          display_name: row.name,
          // En tenant uten profil (personlig / fra før MC-2) er eierens egen; en ukjent relasjon behandles som ekstern (fail closed).
          relation: org === null || org.ownership_relation === "owner_controlled" ? "owner_controlled" : "external",
          roles: day1,
          requires_step_up: switchRequiresStepUp({ auth_strength: identity.auth_strength }, { status: "active" }, org, mode),
          org_state: row.has_profile === true ? row.lifecycle_state : null,
          current: row.tenant_id === identity.tenant_id
        });
      }
    }
    return listings.sort((a, b) => (a.tenant_id < b.tenant_id ? -1 : a.tenant_id > b.tenant_id ? 1 : 0)).slice(0, LIST_MAX);
  }
}
