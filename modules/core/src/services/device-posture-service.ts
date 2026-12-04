import type pg from "pg";
import {
  DEVICE_TRUST_AUDIT_TYPES,
  DevicePostureReportSchema,
  POSTURE_EVIDENCE_KINDS,
  POSTURE_SOURCE_NAME_RE,
  assembleDeviceEvidence,
  isDeviceTrustState,
  isStoredId,
  isValidPostureKindSource,
  normalizePortTimeoutMs,
  postureBelowMinimum,
  readPortWithTimeout,
  validatePostureValue,
  type DeviceTrustPolicy,
  type DeviceTrustState,
  type DevicePostureSource,
  type DevicePostureSourceRef,
  type PostureEvidenceKind,
  type PostureSource
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { postureEvidenceAggSql } from "./device-trust-gate.ts";
import type { DeviceTrustService } from "./device-trust-service.ts";

/**
 * WP-MC4a (HF3 MC-4 del a, K7): POSTURE-INNSAMLING. Tar imot hva en AUTENTISERT enhet (eller en server-side kilde bak porten `DevicePostureSource`) vet om enheten, validerer det strengt (lukkede lister, versjonsformat, ingen fritekst),
 * lagrer det med utløp og kobler det til nedgraderingsreglene (`postureBelowMinimum` mot `DeviceTrustPolicy`; app/OS under konfigurert minimum gir `limited`).
 *
 *  - `recordClientReport`: enheten rapporterer KUN versjoner om seg selv (`client_reported`, lav tillit alene). Kalleren gir identiteten fra et VERIFISERT grant (aldri fra kroppen). Ratebegrenset pr enhet (i minnet), revisjonslogget
 *    (`device.posture_recorded`; kun faste koder og validerte versjoner). En klient-oppgitt rapport kan NEDGRADERE enheten (under minimum), men aldri gjenopprette den: det kan kun en eier eller ikke-klient-evidens («enheten kan aldri løfte seg selv»).
 *  - `recordObserved`: server-observert evidens (innrullingsmåte, sist sett, versjoner serveren selv har sett). Kan gjenopprette en posture-nedgradering når evidensen viser at minimum er oppfylt.
 *  - `refreshFromSource`: en `DevicePostureSource` (MDM, plattformattestering) leveres bak porten med en tidsgrense; hver observasjon valideres mot (type, kilde)-reglene. Ingen leverandør-SDK i kjernen (K1): den ekte attesteringen er EXTERNAL/DEFERRED.
 *
 * All tilstandsendring går via `DeviceTrustService.transitionOn` (én vaktet sti). Raden låses (`FOR UPDATE`) FØR evidensen skrives, så en samtidig autorisasjon/tilbakekalling serialiseres mot oppdateringen.
 */
export interface PostureSubject {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
}

export type PostureRecordRefusal = "subject_invalid" | "rate_limited" | "report_invalid" | "device_not_found" | "device_revoked" | "observation_invalid" | "source_invalid" | "source_unavailable";

export type PostureRecordOutcome =
  | {
      readonly ok: true;
      readonly recorded: readonly PostureEvidenceKind[];
      /** Antall observasjoner som ble avvist: ugyldig verdi/par/tidspunkt fra en kilde, eller ELDRE enn den lagrede observasjonen fra samme kilde (A-L1: beviset er monotont på tid). En ugyldig klient-rapport avvises i sin helhet (`report_invalid`). */
      readonly rejected: number;
      readonly trust_state: DeviceTrustState;
      readonly trust_changed: "limited" | "trusted" | null;
      readonly below_minimum: boolean;
    }
  | { readonly ok: false; readonly code: PostureRecordRefusal };

export interface DevicePostureServiceOptions {
  pool: pg.Pool;
  trust: DeviceTrustService;
  /** Standard: tillitstjenestens policy. */
  policy?: DeviceTrustPolicy;
  now?: () => number;
  /** Rategrense pr enhet for klient-rapporter (standard 6 per 60 sekunder). */
  rate?: { max: number; windowMs: number };
  /** Tidsgrense for en posture-kilde (standard 250 ms, kappet til 5 s). */
  portTimeoutMs?: number;
}

const RATE_DEFAULT = { max: 6, windowMs: 60_000 } as const;
const RATE_KEYS_MAX = 5_000;
const POSTURE_REASON_FOR_KIND = { app_version: "app_version_below_minimum", os_version: "os_version_below_minimum" } as const;
const SKEW_MS = 5 * 60_000;

class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly windowMs: number) {}

  take(key: string, nowMs: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => nowMs - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.hits.delete(key);
    this.hits.set(key, recent);
    // Minnet er aldri ubegrenset: eldste nøkkel byttes ut (Map beholder innsettingsrekkefølgen).
    while (this.hits.size > RATE_KEYS_MAX) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
    return true;
  }
}

interface Observation {
  readonly kind: PostureEvidenceKind;
  readonly value: string;
  readonly observedAtMs: number;
}

export class DevicePostureService {
  private readonly pool: pg.Pool;
  private readonly trust: DeviceTrustService;
  private readonly policy: DeviceTrustPolicy;
  private readonly now: () => number;
  private readonly limiter: SlidingWindowLimiter;
  private readonly portTimeoutMs: number;

  constructor(options: DevicePostureServiceOptions) {
    this.pool = options.pool;
    this.trust = options.trust;
    this.policy = options.policy ?? options.trust.policy;
    this.now = options.now ?? Date.now;
    const rate = options.rate ?? RATE_DEFAULT;
    this.limiter = new SlidingWindowLimiter(Number.isInteger(rate.max) && rate.max >= 1 ? rate.max : RATE_DEFAULT.max, Number.isInteger(rate.windowMs) && rate.windowMs >= 1 ? rate.windowMs : RATE_DEFAULT.windowMs);
    this.portTimeoutMs = normalizePortTimeoutMs(options.portTimeoutMs);
  }

  /** `subject` MÅ komme fra et verifisert grant. En ugyldig id-form avvises før noe leses. */
  async recordClientReport(subject: PostureSubject, rawReport: unknown): Promise<PostureRecordOutcome> {
    if (!validSubject(subject)) return { ok: false, code: "subject_invalid" };
    const nowMs = this.now();
    if (!this.limiter.take(`${subject.tenant_id}|${subject.device_id}`, nowMs)) return { ok: false, code: "rate_limited" };
    const parsed = DevicePostureReportSchema.safeParse(rawReport);
    if (!parsed.success) return { ok: false, code: "report_invalid" };
    const observations: Observation[] = [];
    if (parsed.data.app_version !== undefined) observations.push({ kind: "app_version", value: parsed.data.app_version, observedAtMs: nowMs });
    if (parsed.data.os_version !== undefined) observations.push({ kind: "os_version", value: parsed.data.os_version, observedAtMs: nowMs });
    return this.store(subject, "client_reported", observations, 0, nowMs);
  }

  /** Server-observert evidens (kalles av serverkode, aldri av en klient). Hver (type, verdi) valideres; en ugyldig post avviser hele kallet. */
  async recordObserved(subject: PostureSubject, items: ReadonlyArray<{ readonly evidence_kind: PostureEvidenceKind; readonly value: string }>): Promise<PostureRecordOutcome> {
    if (!validSubject(subject)) return { ok: false, code: "subject_invalid" };
    const nowMs = this.now();
    const observations: Observation[] = [];
    for (const item of items) {
      if (!(POSTURE_EVIDENCE_KINDS as readonly string[]).includes(item.evidence_kind) || !validatePostureValue(item.evidence_kind, item.value) || !isValidPostureKindSource(item.evidence_kind, "server_observed")) {
        return { ok: false, code: "observation_invalid" };
      }
      observations.push({ kind: item.evidence_kind, value: item.value, observedAtMs: nowMs });
    }
    if (observations.length === 0) return { ok: false, code: "observation_invalid" };
    return this.store(subject, "server_observed", observations, 0, nowMs);
  }

  /** Henter observasjoner fra en kilde bak porten (tidsgrense, validering per observasjon). En kilde som feiler eller ikke svarer endrer ingenting (fail closed). */
  async refreshFromSource(source: DevicePostureSource, ref: DevicePostureSourceRef & { readonly person_id: string }): Promise<PostureRecordOutcome> {
    const subject: PostureSubject = { tenant_id: ref.tenant_id, person_id: ref.person_id, device_id: ref.device_id };
    if (!validSubject(subject)) return { ok: false, code: "subject_invalid" };
    if (typeof source?.name !== "string" || !POSTURE_SOURCE_NAME_RE.test(source.name) || (source.source !== "server_observed" && source.source !== "attested")) return { ok: false, code: "source_invalid" };
    let raw: readonly unknown[];
    try {
      const collected: unknown = await readPortWithTimeout(() => source.collect({ tenant_id: ref.tenant_id, device_id: ref.device_id, device_kind: ref.device_kind }), this.portTimeoutMs);
      if (!Array.isArray(collected)) return { ok: false, code: "source_unavailable" };
      raw = collected as readonly unknown[];
    } catch {
      return { ok: false, code: "source_unavailable" };
    }
    const nowMs = this.now();
    const observations: Observation[] = [];
    let rejected = 0;
    for (const item of raw.slice(0, 32)) {
      const o = item as { evidence_kind?: unknown; value?: unknown; observed_at_ms?: unknown } | null;
      const kind = o?.evidence_kind;
      const observedAt = o?.observed_at_ms;
      if (
        typeof kind !== "string" || !(POSTURE_EVIDENCE_KINDS as readonly string[]).includes(kind) || !validatePostureValue(kind, o?.value) || !isValidPostureKindSource(kind, source.source)
        || typeof observedAt !== "number" || !Number.isFinite(observedAt) || !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > nowMs + SKEW_MS
        || observedAt + (this.policy.evidence_ttl_ms[kind as PostureEvidenceKind] ?? 0) <= nowMs
      ) {
        rejected += 1;
        continue;
      }
      observations.push({ kind: kind as PostureEvidenceKind, value: o?.value as string, observedAtMs: Math.min(observedAt, nowMs) });
    }
    rejected += Math.max(0, raw.length - 32);
    return this.store(subject, source.source, observations, rejected, nowMs);
  }

  private async store(subject: PostureSubject, source: PostureSource, observations: readonly Observation[], rejected: number, nowMs: number): Promise<PostureRecordOutcome> {
    return withTenantTransaction(this.pool, subject.tenant_id, async (client): Promise<PostureRecordOutcome> => {
      const found = await client.query("SELECT person_id, (revoked_at IS NOT NULL) AS revoked FROM devices WHERE tenant_id = $1 AND device_id = $2 FOR UPDATE", [subject.tenant_id, subject.device_id]);
      const device = found.rows[0] as { person_id: string; revoked: boolean } | undefined;
      // Samme svar for «finnes ikke» og «tilhører en annen person»: ingen orakel om andres enheter.
      if (device === undefined || device.person_id !== subject.person_id) return { ok: false, code: "device_not_found" };
      if (device.revoked === true) return { ok: false, code: "device_revoked" };
      // Fiks-runde 1 (A-L1): beviset er MONOTONT på observasjonstid. En ny rad erstatter den lagrede kun når den ikke er ELDRE (`observed_at` >= lagret); en forsinket levering av en eldre observasjon (en kilde som svarer i feil rekkefølge) gir 0 rader og
      // telles som avvist, slik at den aldri kan tilbakestille en nyere observasjon (og dermed aldri gjenopprette en enhet på eldre bevis).
      const applied: Observation[] = [];
      let stale = 0;
      for (const o of observations) {
        const ttl = this.policy.evidence_ttl_ms[o.kind];
        const written = await client.query(
          `INSERT INTO device_posture_evidence (tenant_id, device_id, evidence_kind, value, source, observed_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), to_timestamp($7 / 1000.0))
           ON CONFLICT (tenant_id, device_id, evidence_kind, source)
           DO UPDATE SET value = EXCLUDED.value, observed_at = EXCLUDED.observed_at, expires_at = EXCLUDED.expires_at
           WHERE device_posture_evidence.observed_at <= EXCLUDED.observed_at`,
          [subject.tenant_id, subject.device_id, o.kind, o.value, source, o.observedAtMs, o.observedAtMs + ttl]
        );
        if ((written.rowCount ?? 0) > 0) applied.push(o);
        else stale += 1;
      }
      const rules = await this.applyRulesOn(client, subject, nowMs, source !== "client_reported");
      const versions: Record<string, string> = {};
      for (const o of applied) if (o.kind === "app_version" || o.kind === "os_version") versions[o.kind] = o.value;
      const kinds = [...new Set(applied.map((o) => o.kind))];
      const rejectedTotal = rejected + stale;
      await writeAudit(client, { tenant_id: subject.tenant_id, person_id: subject.person_id, device_id: subject.device_id }, {
        type: DEVICE_TRUST_AUDIT_TYPES.posture_recorded,
        decision: "ALLOW",
        payload: { source, kinds, ...versions, rejected: rejectedTotal, below_minimum: rules.below_minimum, trust_changed: rules.trust_changed }
      });
      return { ok: true, recorded: kinds, rejected: rejectedTotal, trust_state: rules.trust_state, trust_changed: rules.trust_changed, below_minimum: rules.below_minimum };
    });
  }

  /**
   * Nedgraderingsreglene (deterministiske, K4a/b): fersk evidens UNDER konfigurert minimum nedgraderer en `trusted` enhet til `limited` (kilde `posture_policy`). En posture-nedgradert enhet gjenopprettes KUN når evidensen som viser at minimum er
   * oppfylt IKKE er klient-oppgitt (`nonClient`) og det finnes fersk ikke-klient-evidens for typen som utløste nedgraderingen, og INGEN fersk evidens (heller ikke en gammel klient-rapport) fortsatt er under minimum. Alt annet er en eier-handling.
   * Raden er allerede låst av kalleren.
   */
  private async applyRulesOn(client: pg.PoolClient, subject: PostureSubject, nowMs: number, nonClient: boolean): Promise<{ trust_state: DeviceTrustState; trust_changed: "limited" | "trusted" | null; below_minimum: boolean }> {
    const read = await client.query(
      `SELECT d.trust_state, d.trust_reason_code, d.device_kind_source, ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS posture_evidence
         FROM devices d WHERE d.tenant_id = $1 AND d.device_id = $2`,
      [subject.tenant_id, subject.device_id]
    );
    const row = read.rows[0] as { trust_state: unknown; trust_reason_code: string; device_kind_source: unknown; posture_evidence: unknown } | undefined;
    if (row === undefined || !isDeviceTrustState(row.trust_state)) return { trust_state: "revoked", trust_changed: null, below_minimum: false };
    const evidence = assembleDeviceEvidence(row.posture_evidence, row.device_kind_source);
    const below = postureBelowMinimum(evidence, this.policy, nowMs);
    let state: DeviceTrustState = row.trust_state;
    let changed: "limited" | "trusted" | null = null;
    if (state === "trusted" && below.below) {
      const reason = below.kinds.includes("app_version") ? POSTURE_REASON_FOR_KIND.app_version : POSTURE_REASON_FOR_KIND.os_version;
      const outcome = await this.trust.transitionOn(client, { tenant_id: subject.tenant_id, device_id: subject.device_id, to: "limited", actor: "posture_policy", reason });
      if (outcome.ok && outcome.changed) { state = "limited"; changed = "limited"; }
    } else if (state === "limited" && !below.below && nonClient && (row.trust_reason_code === POSTURE_REASON_FOR_KIND.app_version || row.trust_reason_code === POSTURE_REASON_FOR_KIND.os_version)) {
      const kind: PostureEvidenceKind = row.trust_reason_code === POSTURE_REASON_FOR_KIND.app_version ? "app_version" : "os_version";
      const proven = evidence.some((e) => e.evidence_kind === kind && e.expires_at_ms > nowMs && e.source !== "client_reported");
      if (proven) {
        const outcome = await this.trust.transitionOn(client, { tenant_id: subject.tenant_id, device_id: subject.device_id, to: "trusted", actor: "posture_policy", reason: "posture_restored", non_client_evidence: true });
        if (outcome.ok && outcome.changed) { state = "trusted"; changed = "trusted"; }
      }
    }
    return { trust_state: state, trust_changed: changed, below_minimum: below.below };
  }
}

/** Fiks-runde 1 (A-M2): subjektet SLÅS OPP (parametrisert SQL) og valideres som innrullingen (ikke-tom id); en enhet som finnes kan alltid få posture-evidens, uansett tegnsett og lengde. */
function validSubject(subject: PostureSubject): boolean {
  return typeof subject === "object" && subject !== null && isStoredId(subject.tenant_id) && isStoredId(subject.person_id) && isStoredId(subject.device_id);
}
