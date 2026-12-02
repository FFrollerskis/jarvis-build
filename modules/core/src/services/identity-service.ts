import type pg from "pg";
import {
  IdentityContextSchema,
  ORG_LIFECYCLE_STATES,
  membershipUsabilityFromWindow,
  orgLifecycleCapabilities,
  type AuthStrength,
  type Channel,
  type IdentityContext,
  type MemorySpace
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";

/**
 * WP-MC2 fiks-runde 1 (M1/F1): ÉN delt SQL-betingelse for «brukbart medlemskap», med `pt` som alias for `person_tenants`. Samme grenser som `IdentityService.checkAuthorizationOn` (flagg PÅ): kun status `active`, `valid_from <= now()`,
 * `valid_to > now()` (øvre grense eksklusiv; NULL = ubegrenset) og INGEN organisasjonsprofil i en tilstand som ikke tar imot sesjoner (`archived`, `delete_pending`, `deleted`; en ukjent tilstand regnes som «tar ikke imot», som i
 * `orgLifecycleCapabilities`: fail closed). Tilstandslisten utledes av kontraktens kapabiliteter, aldri skrevet for hånd. En tenant uten profil (personlig tenant) er upåvirket.
 *
 * Brukes KUN når flagget `JARVIS_MC_MEMBERSHIP_V2` er på (klasse D-godkjenneren `PgDeviceRegistry` og `DeviceEnrollmentService`); med flagget AV kjører de ordrett main-SQL. En differensialtest kjører fragmentet og
 * `checkAuthorizationOn` mot hele matrisen status x vindu x livssyklus.
 */
const SESSION_ALLOWED_STATES = ORG_LIFECYCLE_STATES.filter((state) => orgLifecycleCapabilities(state).sessions_allowed);
export const USABLE_MEMBERSHIP_SQL = [
  "pt.status = 'active'",
  "(pt.valid_from IS NULL OR pt.valid_from <= now())",
  "(pt.valid_to IS NULL OR pt.valid_to > now())",
  `NOT EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = pt.tenant_id AND o.lifecycle_state NOT IN (${SESSION_ALLOWED_STATES.map((state) => `'${state}'`).join(", ")}))`
].join(" AND ");

export interface ResolveIdentityInput {
  person_id: string;
  tenant_id: string;
  memory_space: MemorySpace;
  session_id: string;
  device_id: string;
  channel: Channel;
  auth_strength: AuthStrength;
  delegation_id?: string;
}

export type IdentityDenialReason = "unknown_membership" | "unknown_device" | "unknown_memory_space";

export type ResolveResult = { ok: true; identity: IdentityContext } | { ok: false; reason: IdentityDenialReason };

/**
 * D-131 (arkitektkontroll av PR #79, funn 3): akkurat de opplysningene
 * autorisasjonen faktisk avhenger av - UTEN `session_id`.
 *
 * Reviewen fant at `ChannelSessionAuthority` opprettet/oppdaterte en sesjonsrad
 * FØR medlemskap/space ble kontrollert, fordi `resolveIdentity()` krever et
 * `session_id` og et `session_id` bare finnes ETTER `resumeOrCreate()`. Den
 * avhengigheten var kunstig: ingen av de tre DB-sjekkene under bruker
 * `session_id` til noe - det brukes kun i audit-raden og i den ferdige
 * `IdentityContext`-en. Ved å skille sjekkene ut kan hele autorisasjonen
 * gjøres FØR noen sesjons-sideeffekt i det hele tatt.
 */
export interface AuthorizationCheckInput {
  person_id: string;
  tenant_id: string;
  memory_space: MemorySpace;
  device_id: string;
}

/**
 * WP-MC2: `detail` finnes KUN når `JARVIS_MC_MEMBERSHIP_V2` er på og et medlemskap/en organisasjon nektet adgang (`membership_suspended`, `membership_expired`, `org_archived`, ...). Det er et revisjonsfelt, aldri en del av
 * kontrakten mot klienten: `reason` er fortsatt den grove `unknown_membership` (ingen ny verdi i noen kontrakt-enum, og ingen lekkasje av hvorfor).
 */
export type AuthorizationCheckResult = { ok: true } | { ok: false; reason: IdentityDenialReason; detail?: string };

export interface IdentityServiceOptions {
  /** WP-MC2 (HF3 MC-2): `true` = leser medlemskapets status/gyldighet og organisasjonens livssyklus i `checkAuthorizationOn`. Kun eksakt `true`; alt annet = dagens atferd. `main.ts` gir `membershipV2Enabled(process.env)`. */
  membershipV2?: boolean | undefined;
}

/**
 * Identity Service (fase 2): slår opp og VALIDERER identitetskontekst mot
 * databasen under RLS - medlemskap, enhet og memory space må finnes i riktig
 * tenant. Returnerer en kontraktvalidert IdentityContext.
 */
export class IdentityService {
  private readonly membershipV2: boolean;

  constructor(private readonly pool: pg.Pool, options: IdentityServiceOptions = {}) {
    this.membershipV2 = options.membershipV2 === true;
  }

  /**
   * WP-MC2: medlemskap v2. EN setning leser medlemskapet og organisasjonens livssyklus (profilen finnes kun for org-styrte tenants: ingen rad = ikke org-styrt = ingen sperre). Databasen er klokken (`now()` er transaksjonstid, samme
   * kilde som resten av autorisasjonen), så klokkeavvik mellom prosesser kan aldri gi et annet svar. Avgjørelsen er den rene `membershipUsabilityFromWindow` + `orgLifecycleCapabilities` (contracts), som testene kjører mot samme matrise.
   * `null` = medlemskapet er i orden. Avslaget har ALLTID reason `unknown_membership` (som i dag); hvorfor står bare i `detail` (revisjon).
   */
  private async membershipV2Denial(client: pg.PoolClient, input: AuthorizationCheckInput): Promise<AuthorizationCheckResult | null> {
    const result = await client.query(
      `SELECT pt.status,
              (pt.valid_from IS NULL OR pt.valid_from <= now()) AS started,
              (pt.valid_to IS NULL OR pt.valid_to > now()) AS not_expired,
              o.lifecycle_state
         FROM person_tenants pt
         LEFT JOIN organizations o ON o.tenant_id = pt.tenant_id
        WHERE pt.person_id = $1 AND pt.tenant_id = $2`,
      [input.person_id, input.tenant_id]
    );
    const row = result.rows[0] as { status: string; started: boolean; not_expired: boolean; lifecycle_state: string | null } | undefined;
    if (row === undefined) return { ok: false, reason: "unknown_membership" };
    const usability = membershipUsabilityFromWindow(row.status, row.started === true, row.not_expired === true);
    if (!usability.usable) return { ok: false, reason: "unknown_membership", detail: usability.detail };
    if (row.lifecycle_state !== null && !orgLifecycleCapabilities(row.lifecycle_state).sessions_allowed) {
      return { ok: false, reason: "unknown_membership", detail: `org_${String(row.lifecycle_state).slice(0, 40)}` };
    }
    return null;
  }

  /**
   * DEN kanoniske person↔tenant↔enhet↔space-konjunksjonen, kjørt på en
   * EKSISTERENDE transaksjonsklient og UTEN å skrive noe som helst (heller
   * ingen audit-rad - kalleren eier audit, fordi kalleren vet om avslaget skal
   * rulles tilbake sammen med resten av transaksjonen eller ikke).
   *
   * `resolveIdentity()` under bruker NØYAKTIG denne metoden, så det finnes
   * fortsatt kun ÉN implementasjon av selve autorisasjonsregelen.
   */
  async checkAuthorizationOn(client: pg.PoolClient, input: AuthorizationCheckInput): Promise<AuthorizationCheckResult> {
    if (this.membershipV2) {
      const denied = await this.membershipV2Denial(client, input);
      if (denied !== null) return denied;
    } else {
      const membership = await client.query("SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [
        input.person_id,
        input.tenant_id
      ]);
      if (!membership.rowCount) {
        return { ok: false, reason: "unknown_membership" };
      }
    }

    const device = await client.query(
      "SELECT 1 FROM devices WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 AND revoked_at IS NULL",
      [input.device_id, input.tenant_id, input.person_id]
    );
    if (!device.rowCount) {
      return { ok: false, reason: "unknown_device" };
    }

    const space = await client.query("SELECT memory_space_id FROM memory_spaces WHERE tenant_id = $1 AND space = $2", [
      input.tenant_id,
      input.memory_space
    ]);
    if (!space.rows[0]) {
      return { ok: false, reason: "unknown_memory_space" };
    }

    return { ok: true };
  }

  /**
   * Bygger den kontraktvaliderte `IdentityContext`-en. Ren funksjon, ingen
   * DB-tilgang: den forutsetter at `checkAuthorizationOn()` allerede har sagt
   * ja, og finnes for at kallere som eier sin egen transaksjon skal slippe å
   * duplisere `IdentityContextSchema.parse(...)`-formen.
   */
  buildContext(input: ResolveIdentityInput): IdentityContext {
    return IdentityContextSchema.parse({
      person_id: input.person_id,
      tenant_id: input.tenant_id,
      memory_space_id: input.memory_space,
      session_id: input.session_id,
      device_id: input.device_id,
      channel: input.channel,
      auth_strength: input.auth_strength,
      ...(input.delegation_id !== undefined ? { delegation_id: input.delegation_id } : {})
    });
  }

  /**
   * D-131: skriver KUN avslags-audit-raden, i sin EGEN transaksjon.
   *
   * Brukes av kallere som kjører autorisasjonen inne i en transaksjon de
   * ruller tilbake ved avslag (så ingen sesjons-/grant-mutasjon overlever et
   * DENY) - avslaget skal likevel være revidert. Reviewen sa dette eksplisitt:
   * «Ingen grant/session-mutasjon ved avslag; sikkerhetsaudit av avslag og
   * konsum av nonce kan naturligvis beholdes.»
   */
  async recordDenial(
    subject: { tenant_id: string; person_id: string; device_id: string; session_id?: string },
    reason: string,
    type = "identity.denied",
    payload?: Record<string, unknown>
  ): Promise<void> {
    await withTenantTransaction(this.pool, subject.tenant_id, async (client) => {
      // WP-S1: valgfri `payload` (f.eks. enhetstype/kanal/modus ved et kanalbindingsavslag) så eieren kan se HVA som ble nektet uten å lete i andre tabeller. Aldri hemmeligheter.
      await writeAudit(client, subject, { type, decision: "DENY", reason, ...(payload !== undefined ? { payload } : {}) });
    });
  }

  async resolveIdentity(input: ResolveIdentityInput): Promise<ResolveResult> {
    return withTenantTransaction(this.pool, input.tenant_id, async (client) => {
      const auditIdentity = {
        tenant_id: input.tenant_id,
        person_id: input.person_id,
        session_id: input.session_id,
        device_id: input.device_id
      };

      const check = await this.checkAuthorizationOn(client, input);
      if (!check.ok) {
        await writeAudit(client, auditIdentity, {
          type: "identity.denied",
          decision: "DENY",
          reason: check.reason,
          // WP-MC2: kun med flagget PÅ finnes en detalj (hvorfor medlemskapet/organisasjonen nektet); AV = nøyaktig main-raden.
          ...(check.detail !== undefined ? { payload: { detail: check.detail } } : {})
        });
        return { ok: false, reason: check.reason } as const;
      }

      const identity = this.buildContext(input);
      await writeAudit(client, auditIdentity, { type: "identity.resolved", decision: "ALLOW" });
      return { ok: true, identity } as const;
    });
  }
}
