import type pg from "pg";
import {
  ACTOR_TRUST_SOURCE,
  DEFAULT_DEVICE_TRUST_POLICY,
  DEVICE_TRUST_REASON_STATE,
  DeviceTrustSignalSchema,
  SIGNAL_REASON,
  isDeviceTrustState,
  isPostureLimitReason,
  isStoredId,
  isValidTrustSourceReason,
  trustRestatementAllowed,
  trustTransitionAllowed,
  type DeviceTrustFacts,
  type DeviceTrustPolicy,
  type DeviceTrustReasonCode,
  type DeviceTrustSignal,
  type DeviceTrustSignalResult,
  type DeviceTrustSignalSink,
  type DeviceTrustState,
  type TrustTransitionDenial
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { readDeviceTrustFactsOn, type DeviceTrustEnforcementMode, type DeviceTrustGate, type DeviceTrustRef } from "./device-trust-gate.ts";

/**
 * WP-MC4a (HF3 MC-4 del a, K4): eier av tilstandsendringene i `devices.trust_state`. Konstrueres KUN med flagget `JARVIS_MC_DEVICE_TRUST` på (`observe`/`enforce`); AV = ingen instans, og koden som tar en gate kjører som main.
 *
 * Denne tjenesten er den ENE vaktede stien (som `DeviceService.registerDeviceOn` er for typen): den låser enhetsraden (`FOR UPDATE`, samme lås som autorisasjon og nøkkelrotasjon, så en endring og en autorisasjon aldri interleaver), vurderer
 * kanten i ren kode (`trustTransitionAllowed`) og skriver med den transaksjonslokale tillatelsen databasevakten krever (migrasjon 163). Databasevakten gjentar reglene (kant, kilde, `revoked` terminal) som forsvar i dybden og skriver historikk
 * og revisjon selv, uansett kodevei. En tilbakekalling gjøres IKKE her (den fjerner nøkkelen: `DeviceService.revokeDeviceKeyOn`); tilstanden `revoked` følger av `revoked_at` i databasen.
 *
 * Ingen LLM: alle nedgraderingsregler er deterministiske. Enheten selv kan aldri endre sin egen tilstand (`trustTransitionAllowed(..., "device")` er alltid nektet, og tjenesten har ingen vei for en enhets egne påstander utover posture-evidens).
 */
export interface DeviceTrustServiceOptions {
  mode: DeviceTrustEnforcementMode;
  /** Standard: `DEFAULT_DEVICE_TRUST_POLICY` (ingen minimumsversjoner; C og D krever verifisert innrullingsmåte). */
  policy?: DeviceTrustPolicy;
}

export interface TrustTransitionInput {
  readonly tenant_id: string;
  readonly device_id: string;
  readonly to: "limited" | "trusted";
  /** Hvem som ber om endringen. `device` finnes ikke her med vilje. */
  readonly actor: "owner" | "posture_policy" | "signal";
  readonly reason: DeviceTrustReasonCode;
  /** `person:<person_id>` (PÅKREVD for `owner`; ignoreres for de øvrige, som er systemet). */
  readonly actor_ref?: string;
  /** Kort referanse som knytter flere endringer til ÉN operasjon. */
  readonly correlation?: string;
  /** Kun `posture_policy`: den nye evidensen er IKKE klient-oppgitt (en enhet kan aldri løfte seg selv med egne påstander). */
  readonly non_client_evidence?: boolean;
}

/** `posture_cannot_restore` (fiks-runde 1, A-M1/A-L2): posture kan kun løfte en begrensning som selv skyldes posture; en eier- eller signalbegrensning løftes kun av eieren. */
export type TrustTransitionRefusal = TrustTransitionDenial | "device_not_found" | "input_invalid" | "posture_cannot_restore";

/**
 * `restated: true` (fiks-runde 1, A-M1): ingen tilstandsendring (`changed: false`, enheten var allerede `limited`), men hendelsen (eier-nedgradering eller signal) er REGISTRERT som en ny begrensende årsak: historikkrad og revisjonsrad er skrevet, og posture kan
 * aldri løfte begrensningen. Utelatt ellers (formen er som før).
 */
export type TrustTransitionOutcome =
  | { readonly ok: true; readonly changed: boolean; readonly from: DeviceTrustState; readonly to: DeviceTrustState; readonly restated?: true }
  | { readonly ok: false; readonly code: TrustTransitionRefusal };

/** Kastes av `handle` for et signal som ikke validerer (ukjent type/omfang/felt). Bærer ingen verdier. */
export class DeviceTrustSignalInvalid extends Error {
  constructor() {
    super("device_trust_signal_invalid");
    this.name = "DeviceTrustSignalInvalid";
  }
}

const ACTOR_REF_RE = /^person:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CORRELATION_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const SELECT_DEVICES_BY_DEVICE = "SELECT device_id FROM devices WHERE tenant_id = $1 AND device_id = $2 ORDER BY device_id FOR UPDATE";
const SELECT_DEVICES_BY_PERSON = "SELECT device_id FROM devices WHERE tenant_id = $1 AND person_id = $2 ORDER BY device_id FOR UPDATE";
const SELECT_DEVICES_BY_TENANT = "SELECT device_id FROM devices WHERE tenant_id = $1 ORDER BY device_id FOR UPDATE";

export class DeviceTrustService implements DeviceTrustGate, DeviceTrustSignalSink {
  readonly mode: DeviceTrustEnforcementMode;
  readonly policy: DeviceTrustPolicy;

  constructor(private readonly pool: pg.Pool, options: DeviceTrustServiceOptions) {
    // Fail closed: en ukjent modus er `enforce` (aldri en stille svakere modus).
    this.mode = options.mode === "observe" ? "observe" : "enforce";
    this.policy = options.policy ?? DEFAULT_DEVICE_TRUST_POLICY;
  }

  readFactsOn(client: pg.PoolClient, ref: DeviceTrustRef): Promise<DeviceTrustFacts | null> {
    return readDeviceTrustFactsOn(client, ref);
  }

  /**
   * Endrer tilstanden `trusted <-> limited` for ÉN enhet, på en eksisterende tenant-transaksjon. Idempotent (samme tilstand = `changed: false`). Avvisninger er verdier, ikke unntak: `input_invalid`, `device_not_found`, `revoked_is_terminal`,
   * `illegal_edge`, `actor_not_allowed`, `client_evidence_cannot_restore`. Kun databasefeil kaster.
   */
  async transitionOn(client: pg.PoolClient, input: TrustTransitionInput): Promise<TrustTransitionOutcome> {
    const source = input.actor === "owner" || input.actor === "posture_policy" || input.actor === "signal" ? ACTOR_TRUST_SOURCE[input.actor] : undefined;
    // Fiks-runde 1 (A-M2): tenant og enhet SLÅS OPP (parametrisert SQL) og valideres som innrullingen (`isStoredId`: ikke-tom); kun `person:<id>`-aktørreferansen som SKRIVES har den strenge grammatikken (`ACTOR_REF_RE`, samme CHECK i databasen).
    if (
      source === undefined || !isStoredId(input.tenant_id) || !isStoredId(input.device_id) || (input.to !== "limited" && input.to !== "trusted")
      || !isValidTrustSourceReason(source, input.reason) || DEVICE_TRUST_REASON_STATE[input.reason] !== input.to
      || (input.actor === "owner" ? typeof input.actor_ref !== "string" || !ACTOR_REF_RE.test(input.actor_ref) : false)
      || (input.correlation !== undefined && (typeof input.correlation !== "string" || !CORRELATION_RE.test(input.correlation)))
    ) {
      return { ok: false, code: "input_invalid" };
    }
    const found = await client.query("SELECT trust_state, trust_reason_code, (revoked_at IS NOT NULL) AS revoked FROM devices WHERE tenant_id = $1 AND device_id = $2 FOR UPDATE", [input.tenant_id, input.device_id]);
    const row = found.rows[0] as { trust_state: unknown; trust_reason_code: unknown; revoked: boolean } | undefined;
    if (row === undefined) return { ok: false, code: "device_not_found" };
    if (row.revoked === true || row.trust_state === "revoked") return { ok: false, code: "revoked_is_terminal" };
    if (!isDeviceTrustState(row.trust_state)) return { ok: false, code: "input_invalid" };
    const from = row.trust_state;
    // Fiks-runde 1 (A-M1): en ny BEGRENSENDE hendelse (eier-nedgradering eller signal) mot en enhet som allerede er `limited` er ingen tilstandsendring, men en ny ÅRSAK som aldri går tapt: den registreres (historikk + revisjon), og posture kan
    // dermed aldri løfte den. Alle andre «samme tilstand»-kall (gjenoppretting av en enhet som er `trusted`; posture) er idempotente uten spor, som før.
    const restating = from === input.to && input.to === "limited" && trustRestatementAllowed(from, input.actor);
    if (from === input.to && !restating) return { ok: true, changed: false, from, to: input.to };
    if (!restating) {
      const verdict = trustTransitionAllowed(from, input.to, input.actor, { nonClientEvidence: input.non_client_evidence === true });
      if (!verdict.ok) return { ok: false, code: verdict.code };
      // Posture kan kun løfte en begrensning som selv skyldes posture (speilet av databasevakten): en eier- eller signalbegrensning løftes kun av eieren.
      if (input.actor === "posture_policy" && input.to === "trusted" && !isPostureLimitReason(row.trust_reason_code)) return { ok: false, code: "posture_cannot_restore" };
    }

    try {
      await client.query("SELECT set_config('jarvis.device_trust_change', 'on', true)");
      if (input.correlation !== undefined) await client.query("SELECT set_config('jarvis.device_trust_correlation', $1, true)", [input.correlation]);
      // En fornyet begrensning setter `trust_changed_at` eksplisitt (databasevakten overstyrer med `clock_timestamp()`): uten en endret kolonne ville ikke vakten eller hendelsesskriveren kjørt for en identisk gjentakelse.
      const updated = restating
        ? await client.query(
            `UPDATE devices SET trust_state_source = $3, trust_reason_code = $4, trust_changed_by = $5, trust_changed_at = clock_timestamp()
              WHERE tenant_id = $1 AND device_id = $2 AND trust_state = 'limited'`,
            [input.tenant_id, input.device_id, source, input.reason, input.actor === "owner" ? input.actor_ref : null]
          )
        : await client.query(
            `UPDATE devices SET trust_state = $3, trust_state_source = $4, trust_reason_code = $5, trust_changed_by = $6
              WHERE tenant_id = $1 AND device_id = $2`,
            [input.tenant_id, input.device_id, input.to, source, input.reason, input.actor === "owner" ? input.actor_ref : null]
          );
      if ((updated.rowCount ?? 0) !== 1) return { ok: false, code: "device_not_found" };
    } finally {
      // Tillatelsen og korrelasjonen er transaksjonslokale og nullstilles likevel straks (S1-mønsteret): ingen senere setning i samme transaksjon arver dem.
      await client.query("SELECT set_config('jarvis.device_trust_change', '', true)").catch(() => undefined);
      await client.query("SELECT set_config('jarvis.device_trust_correlation', '', true)").catch(() => undefined);
    }
    return restating ? { ok: true, changed: false, from, to: input.to, restated: true } : { ok: true, changed: true, from, to: input.to };
  }

  /** Som `transitionOn`, i en egen tenant-transaksjon. */
  transition(input: TrustTransitionInput): Promise<TrustTransitionOutcome> {
    if (!isStoredId(input.tenant_id)) return Promise.resolve({ ok: false, code: "input_invalid" });
    return withTenantTransaction(this.pool, input.tenant_id, (client) => this.transitionOn(client, input));
  }

  /**
   * K4c: porten eksterne signaler leveres til (recovery startet, innloggings-/step-up-anomali, org-tamper; MC-4b/MC-13a kobler seg på senere). Et signal nedgraderer KUN (`trusted -> limited`, kilde `signal`): det kan aldri gjenopprette og
   * aldri tilbakekalle, og en tilbakekalt enhet røres aldri. Omfang: én enhet, alle en persons enheter eller alle enheter i tenanten; radene låses i stigende `device_id` (felles låsrekkefølge, ingen vranglås mot en samtidig fjerning).
   * Et signal som ikke validerer kaster `DeviceTrustSignalInvalid` (ingenting er endret).
   */
  async handle(raw: unknown): Promise<DeviceTrustSignalResult> {
    const parsed = DeviceTrustSignalSchema.safeParse(raw);
    if (!parsed.success) throw new DeviceTrustSignalInvalid();
    const signal = parsed.data;
    return withTenantTransaction(this.pool, signal.tenant_id, (client) => this.applySignalOn(client, signal));
  }

  /**
   * Fiks-runde 1 (A-HIGH-1/B-H1): som `handle`, men på kallerens EKSISTERENDE tenant-transaksjon: nedgraderingen og kallerens egne skrivinger committer eller ruller tilbake SAMMEN (recovery skriver aldri en åpen rad uten at nedgraderingen den lover har skjedd,
   * og et signal som feiler lar ingenting stå igjen). Et signal som ikke validerer kaster `DeviceTrustSignalInvalid` (ingenting er endret).
   */
  async handleOn(client: pg.PoolClient, raw: unknown): Promise<DeviceTrustSignalResult> {
    const parsed = DeviceTrustSignalSchema.safeParse(raw);
    if (!parsed.success) throw new DeviceTrustSignalInvalid();
    return this.applySignalOn(client, parsed.data);
  }

  private async applySignalOn(client: pg.PoolClient, signal: DeviceTrustSignal): Promise<DeviceTrustSignalResult> {
    const candidates =
      signal.scope.kind === "device" ? await client.query(SELECT_DEVICES_BY_DEVICE, [signal.tenant_id, signal.scope.device_id])
        : signal.scope.kind === "person" ? await client.query(SELECT_DEVICES_BY_PERSON, [signal.tenant_id, signal.scope.person_id])
          : await client.query(SELECT_DEVICES_BY_TENANT, [signal.tenant_id]);
    let downgraded = 0;
    let unchanged = 0;
    let restated = 0;
    let skippedRevoked = 0;
    for (const device of candidates.rows as Array<{ device_id: string }>) {
      const outcome = await this.transitionOn(client, {
        tenant_id: signal.tenant_id, device_id: device.device_id, to: "limited", actor: "signal", reason: SIGNAL_REASON[signal.kind],
        ...(signal.correlation !== undefined ? { correlation: signal.correlation } : {})
      });
      if (outcome.ok && outcome.changed) {
        downgraded += 1;
      } else if (outcome.ok) {
        unchanged += 1;
        if (outcome.restated === true) restated += 1;
      } else if (outcome.code === "revoked_is_terminal") {
        skippedRevoked += 1;
      } else {
        throw new Error(`device_trust_signal_failed: ${outcome.code}`);
      }
    }
    return { downgraded, unchanged, skipped_revoked: skippedRevoked, ...(restated > 0 ? { restated } : {}) };
  }

  /** Tilstanden for en enhet slik den står nå (kontrollsenter/test). `null` = finnes ikke. */
  async stateOf(tenantId: string, deviceId: string): Promise<DeviceTrustState | null> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const facts = await readDeviceTrustFactsOn(client, { tenant_id: tenantId, device_id: deviceId });
      return facts !== null && isDeviceTrustState(facts.state) ? facts.state : null;
    });
  }
}
