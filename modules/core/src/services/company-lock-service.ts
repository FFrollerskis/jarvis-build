import type pg from "pg";
import {
  COMPANY_LOCK_AUDIT_TYPES,
  COMPANY_LOCK_TOUCH_INTERVAL_S,
  NO_COMPANY_LOCK_RISK,
  OWNER_STEP_UP_CHANNELS,
  RISK_CLASS_D_WINDOW_S,
  RISK_TRUST_WINDOW_S,
  UNAVAILABLE_COMPANY_LOCK_RISK,
  companyLockAuditPayload,
  evaluateCompanyLock,
  lockTimesFromGrant,
  normalizePortTimeoutMs,
  normalizeSecurityTier,
  readOrgLockPolicyRow,
  readPortWithTimeout,
  thresholdsFor,
  verifyLockEvent,
  type CompanyLockDecision,
  type CompanyLockEvent,
  type CompanyLockMode,
  type CompanyLockReason,
  type CompanyLockRisk,
  type CompanyLockRiskSource,
  type CompanyLockSignal,
  type CompanyLockSignalKind,
  type CompanyLockSignalSink,
  type CompanyLockSurface,
  type OrgLockPolicy,
  type TierThresholds
} from "@jarvis/contracts";
import { RepeatDetector } from "@jarvis/policy";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit, type AuditSubject } from "./audit-writer.ts";
import { TrustAuditDedupe, writeTrustObservation } from "./device-trust-gate.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, DV4, §3.2, K3): COMPANY LOCK-tjenesten. Håndhever (`enforce`) eller kun reviderer (`observe`) `evaluateCompanyLock` ved de tre flatene som slipper en org-sesjon gjennom: `SessionGrantService.issueOn` (hendelse `open`), `SessionGrantService.verify` (`resume`/`request`:
 * inaktivitets- og alderslås) og `OrgSessionService.switchOrg` (`switch`). Alt er DORMANT: uten flagget (`JARVIS_MC_COMPANY_LOCK` `off`) konstrueres ingen instans, og koden som tar en tjeneste kjører NØYAKTIG som main (ingen ekstra lesing, ingen ny SQL, ingen skriving; differensialtester låser det).
 *
 * Tenanten er aldri noe klienten selv påstår: den kommer fra det verifiserte grantet (verify), fra grant-bevisets transaksjon (issue) eller fra den allerede validerte måltenanten (switch). En låst sesjon låses KUN opp av et nytt enhetsbevis (step-up som i dag: en signert økt fra en
 * eier-kanal, `ownerStepUpDenial`), aldri av å vente. `standard` (og en organisasjon uten tier) er alltid `allow`: eierens egne tenanter har ingen ny friksjon (D-41), og for dem leses kun tieren (ÉN setning; ingen risikokilde, ingen skriving).
 */

/** Er identiteten et step-up (`signed` fra en eier-kanal)? SAMME regel som `ownerStepUpDenial` i Tool Gateway (som core ikke kan importere); en test låser paritet. */
export function ownerStepUpSatisfied(identity: { readonly auth_strength: unknown; readonly channel: unknown }): boolean {
  return identity.auth_strength === "signed" && typeof identity.channel === "string" && OWNER_STEP_UP_CHANNELS.has(identity.channel);
}

/** Kastes av `SessionGrantService.issueOn` i `enforce` når en NY org-sesjon (hendelse `open`) ikke er tillatt. Utstedelsen er nektet FØR noe er skrevet; kalleren (`authorizeProvenDevice`) ruller tilbake og reviderer i en egen transaksjon. */
export class CompanyLockIssueDenied extends Error {
  constructor(readonly decision: CompanyLockDecision, readonly audit: Record<string, unknown>) {
    super(`company_lock_issue_denied: ${decision.reason}`);
    this.name = "CompanyLockIssueDenied";
  }
}

export interface CompanyLockServiceOptions {
  /** `off` finnes ikke her: AV betyr at ingen tjeneste konstrueres. */
  readonly mode: Exclude<CompanyLockMode, "off">;
  /** Risikokilden (port). Uten en kilde er risikoen null. En kilde med `readOn` leses på kallerens transaksjon (ingen ekstra forbindelse). */
  readonly risk?: (CompanyLockRiskSource & { readOn?: (client: pg.PoolClient, input: RiskInput) => Promise<CompanyLockRisk> }) | undefined;
  readonly signals?: CompanyLockSignalSink | undefined;
  /** Tidsgrense for en risikokilde som leses inne i en åpen transaksjon (standard 250 ms; en kilde som henger kan ikke holde transaksjonen). */
  readonly portTimeoutMs?: number | undefined;
  /** Terskelen for «gjentatte avslag» (standard 5 per 10 minutter per (tenant, enhet, person)). */
  readonly repeat?: { readonly threshold: number; readonly window_ms: number } | undefined;
  /** Klokken (ms) strupingen av helsesignalene regnes på (standard `Date.now`). Injiserbar for test. */
  readonly clock?: (() => number) | undefined;
}

/**
 * Helsesignalene (`policy_unreadable`, `risk_source_unavailable`) vurderes ved HVER verify i en låst organisasjon: en uleselig policy eller en risikokilde som er nede ville gitt ett signal per forespørsel (en logg- og varselflom for noe eieren trenger å se ÉN gang). Fiks-runde 2 (B-INFO):
 * høyst ett per tenant og kode per intervall, per prosess. Tellerne (`stats()`) og vurderingene (fail closed i `high`) berøres ikke: kun selve signalet struper.
 */
export const COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS = 60_000;

export interface RiskInput {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
  /** Frist for en risikokilde som leses på kallerens transaksjon (`readOn`): databasekilden avbryter spørringen på fristen (`statement_timeout`), så en treg telling aldri holder transaksjonen (fiks-runde 1, A-M4). */
  readonly timeout_ms?: number;
}

/**
 * Hvor lenge ETTER fristen tjenestens egen tidtaker (`Promise.race`) venter før den gir opp en `readOn`-kilde: databasekilden avbryter spørringen på selve fristen og rydder opp (`ROLLBACK TO SAVEPOINT`) FØR tidtakeren ville ha slått til, så transaksjonen er frisk når
 * kalleren går videre. En kilde som ikke har sin egen frist (en test-kilde som henger) stoppes av tidtakeren.
 */
export const RISK_READ_BACKSTOP_MS = 300;

export interface LockContext {
  /** Råverdien fra `organizations.security_tier` (`null` = ingen tier eller ingen organisasjonsprofil). */
  readonly tier_raw: unknown;
  /** En lesbar policy (kontrollsum og format verifisert), ellers `null` (kode-standarden gjelder). */
  readonly policy: OrgLockPolicy | null;
  /** En policyrad finnes men er uleselig (kode-standarden gjelder og et signal sendes). */
  readonly policy_unreadable: boolean;
}

/** De nyeste versjonene som vurderes når den siste er uleselig (fiks-runde 1, B-L3/A-L4): første LESBARE versjon gjelder; er ingen av dem lesbare gjelder kode-standarden. */
export const LOCK_POLICY_FALLBACK_VERSIONS = 20;

const CONTEXT_SQL = `SELECT o.security_tier,
       ARRAY(SELECT jsonb_build_object('tenant_id', p.tenant_id, 'version', p.version, 'policy', p.policy, 'policy_digest', p.policy_digest)
               FROM org_lock_policies p WHERE p.tenant_id = $1 ORDER BY p.version DESC LIMIT ${LOCK_POLICY_FALLBACK_VERSIONS}) AS policy_rows
  FROM (SELECT 1) AS one
  LEFT JOIN organizations o ON o.tenant_id = $1`;

const GRANT_FACTS_SQL = `SELECT (EXTRACT(EPOCH FROM g.issued_at) * 1000)::bigint AS issued_ms, (EXTRACT(EPOCH FROM g.last_seen_at) * 1000)::bigint AS last_seen_ms,
       d.trust_state, (EXTRACT(EPOCH FROM (now() - d.created_at)))::double precision AS device_age_s
  FROM (SELECT 1) AS one
  LEFT JOIN session_grants g ON g.grant_id = $1 AND g.tenant_id = $2
  LEFT JOIN devices d ON d.tenant_id = $2 AND d.device_id = $3`;

const DEVICE_FACTS_SQL = `SELECT d.trust_state, (EXTRACT(EPOCH FROM (now() - d.created_at)))::double precision AS device_age_s
  FROM (SELECT 1) AS one LEFT JOIN devices d ON d.tenant_id = $1 AND d.device_id = $2`;

/** `sist brukt` skrives høyst én gang per `COMPANY_LOCK_TOUCH_INTERVAL_S` per grant (en `verify` per forespørsel skal ikke gi en skriving per forespørsel). */
const TOUCH_SQL = `UPDATE session_grants SET last_seen_at = to_timestamp($3 / 1000.0)
 WHERE grant_id = $1 AND tenant_id = $2 AND revoked_at IS NULL AND (last_seen_at IS NULL OR last_seen_at < to_timestamp($3 / 1000.0) - make_interval(secs => $4::int))`;

const nullableSeconds = (value: unknown): number | null => (value === null || value === undefined ? null : Number.isFinite(Number(value)) ? Number(value) : null);

/**
 * Risikotellingen (parametre: tenant, person, enhet, vindu for klasse D-avslag i sekunder, vindu for trust-avslag i sekunder). Klasse D-avslag: authority v2-avslag og verktøyavslag for klasse D de siste 10 minuttene (en «godkjenning kreves» uten godkjenning, `contract: none`, er det NORMALE første
 * steget og teller ikke). Predikatene `capability_class = 'D' AND decision = 'DENY'` og `type = 'device.trust_would_deny'` står BOKSTAVELIG likt i de delvise indeksene i migrasjonen (`audit_events_class_d_deny_idx`, `audit_events_trust_would_deny_idx`): en delvis indeks brukes kun når spørringen impliserer
 * predikatet (en test låser at planen bruker dem). Eksportert slik at planen kan kontrolleres mot NØYAKTIG denne setningen.
 */
export const COMPANY_LOCK_RISK_SQL = `SELECT
         (SELECT count(*) FROM audit_events a WHERE a.tenant_id = $1 AND a.person_id = $2 AND a.capability_class = 'D' AND a.decision = 'DENY'
             AND a.type IN ('authority.denied', 'tool.denied') AND COALESCE(a.payload ->> 'contract', '') <> 'none' AND a.at > now() - make_interval(secs => $4::int))::int AS class_d_denials,
         EXISTS (SELECT 1 FROM recovery_requests r WHERE r.tenant_id = $1 AND r.person_id = $2 AND r.state IN ('requested', 'notifying', 'cooling_off', 'awaiting_approval', 'approved')
                    AND NOT (r.initiated_via = 'unauthenticated_web' AND r.contact_confirmed_at IS NULL)) AS recovery_open,
         (SELECT EXTRACT(EPOCH FROM (now() - d.created_at))::double precision FROM devices d WHERE d.tenant_id = $1 AND d.device_id = $3) AS device_age_s,
         (SELECT count(*) FROM audit_events a WHERE a.tenant_id = $1 AND a.device_id = $3 AND a.type = 'device.trust_would_deny' AND a.at > now() - make_interval(secs => $5::int))::int AS trust_would_deny`;

/** Risiko fra Postgres, på kallerens transaksjon. Hvert felt er en billig, indeksert telling; en kilde som ikke kan lese gir `NO_COMPANY_LOCK_RISK` hos kalleren (aldri et unntak ut av `verify`). */
export class PgCompanyLockRiskSource implements CompanyLockRiskSource {
  constructor(private readonly pool: pg.Pool) {}

  async read(input: RiskInput): Promise<CompanyLockRisk> {
    return withTenantTransaction(this.pool, input.tenant_id, (client) => this.readOn(client, input));
  }

  async readOn(client: pg.PoolClient, input: RiskInput): Promise<CompanyLockRisk> {
    if (input.timeout_ms === undefined || !Number.isFinite(input.timeout_ms) || input.timeout_ms < 1) return this.query(client, input);
    // Tidsgrense på DATABASESIDEN (fiks-runde 1, A-M4): en tellende spørring som ikke blir ferdig innen fristen avbrytes (`statement_timeout`, kun for denne ene spørringen) og `ROLLBACK TO SAVEPOINT` setter transaksjonen tilbake i en frisk tilstand, så kalleren kan gå videre
    // (revisjon, «sist brukt») uten at en treg telling holder transaksjonen eller en aborted transaksjon. Rulles også tilbake etter en VELLYKKET lesing: spørringen er ren lesing, og det fjerner `SET LOCAL` (fristen lekker aldri til de neste setningene).
    const timeoutMs = normalizePortTimeoutMs(input.timeout_ms);
    await client.query(`SAVEPOINT jarvis_lock_risk; SELECT set_config('statement_timeout', '${timeoutMs}ms', true)`);
    try {
      const risk = await this.query(client, input);
      await client.query("ROLLBACK TO SAVEPOINT jarvis_lock_risk; RELEASE SAVEPOINT jarvis_lock_risk");
      return risk;
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT jarvis_lock_risk; RELEASE SAVEPOINT jarvis_lock_risk").catch(() => undefined);
      throw err;
    }
  }

  private async query(client: pg.PoolClient, input: RiskInput): Promise<CompanyLockRisk> {
    const result = await client.query(COMPANY_LOCK_RISK_SQL, [input.tenant_id, input.person_id, input.device_id, RISK_CLASS_D_WINDOW_S, RISK_TRUST_WINDOW_S]);
    const row = result.rows[0] as { class_d_denials: number; recovery_open: boolean; device_age_s: number | null; trust_would_deny: number } | undefined;
    if (row === undefined) return NO_COMPANY_LOCK_RISK;
    return {
      recent_class_d_denials: Number(row.class_d_denials) || 0, recovery_open: row.recovery_open === true, device_age_s: nullableSeconds(row.device_age_s), trust_would_deny_count: Number(row.trust_would_deny) || 0
    };
  }
}

export type VerifyLockOutcome =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "grant_company_locked" | "grant_company_step_up"; readonly detail: CompanyLockReason };

export interface VerifyLockGrant {
  readonly grant_id: string;
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
  readonly session_id: string;
  readonly auth_strength: string;
  readonly channel: string;
  readonly expires_at_ms: number;
}

export interface SwitchLockArgs {
  /** MÅLTENANTEN (transaksjonens tenant) og personen/enheten som får det nye grantet. */
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
  /** Kilde-sesjonen (revisjonsraden i måltenanten bærer den ikke: sesjonen finnes ikke der ennå). */
  readonly session_id?: string;
  /** Kilde-grantet: styrke, kanal og utløp (det opprinnelige beviset er `expires_at - TTL`). */
  readonly source_auth_strength: string;
  readonly source_channel: string;
  readonly source_expires_at_ms: number;
  /** Har kilde-identiteten step-up nå (`ownerStepUpSatisfied`)? */
  readonly step_up_satisfied: boolean;
}

export interface SwitchLockOutcome {
  readonly decision: CompanyLockDecision;
  readonly thresholds: TierThresholds;
  /** Kun `enforce` nekter; i `observe` er dette `false` selv om vurderingen sier nei (revisjonen er skrevet). */
  readonly enforced: boolean;
}

export class CompanyLockService {
  readonly mode: Exclude<CompanyLockMode, "off">;
  private readonly portTimeoutMs: number;
  private readonly dedupe = new TrustAuditDedupe();
  private readonly healthThrottle = new TrustAuditDedupe(COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS);
  private readonly repeat: RepeatDetector;
  private readonly switchRepeat: RepeatDetector;
  private signalFailures = 0;
  private riskFailures = 0;

  constructor(private readonly options: CompanyLockServiceOptions) {
    this.mode = options.mode === "observe" ? "observe" : "enforce";
    this.portTimeoutMs = normalizePortTimeoutMs(options.portTimeoutMs);
    const repeat = options.repeat ?? { threshold: 5, window_ms: 10 * 60_000 };
    this.repeat = new RepeatDetector(repeat);
    this.switchRepeat = new RepeatDetector(repeat);
  }

  /** Tellere (kun lesing): feil i signalmottaker og risikokilde. Ingen av dem har endret en avgjørelse. */
  stats(): { signal_failures: number; risk_failures: number } {
    return { signal_failures: this.signalFailures, risk_failures: this.riskFailures };
  }

  /**
   * Tier og policy for en tenant, i ÉN setning. Policyen er den SISTE LESBARE versjonen (format, strammer-bare og kontrollsum verifisert): er den nyeste versjonen uleselig, gjelder forrige lesbare (aldri en løsere kode-standard enn en versjon eieren allerede har publisert), og signalet
   * `policy_unreadable` sendes. Er INGEN av de nyeste versjonene lesbare, gjelder kode-standarden (og signalet sendes). En tenant uten policyrader har kode-standarden uten signal.
   */
  async readContextOn(client: pg.PoolClient, tenantId: string): Promise<LockContext> {
    const result = await client.query(CONTEXT_SQL, [tenantId]);
    const row = result.rows[0] as { security_tier: unknown; policy_rows: unknown } | undefined;
    const tierRaw = row?.security_tier ?? null;
    const rows = Array.isArray(row?.policy_rows) ? (row?.policy_rows as unknown[]) : [];
    let unreadable = false;
    for (const candidate of rows) {
      const record = candidate !== null && typeof candidate === "object" ? readOrgLockPolicyRow(candidate as { tenant_id: unknown; version: unknown; policy: unknown; policy_digest: unknown }) : null;
      if (record !== null && record.tenant_id === tenantId) {
        if (unreadable) await this.healthSignal("policy_unreadable", tenantId, "org_lock_policy_unreadable");
        return { tier_raw: tierRaw, policy: record.policy, policy_unreadable: unreadable };
      }
      unreadable = true;
    }
    if (unreadable) await this.healthSignal("policy_unreadable", tenantId, "org_lock_policy_unreadable");
    return { tier_raw: tierRaw, policy: null, policy_unreadable: unreadable };
  }

  private async readRisk(client: pg.PoolClient, input: RiskInput): Promise<CompanyLockRisk> {
    const source = this.options.risk;
    if (source === undefined) return NO_COMPANY_LOCK_RISK;
    try {
      const raw: unknown = source.readOn !== undefined
        ? await readPortWithTimeout(() => source.readOn?.(client, { ...input, timeout_ms: this.portTimeoutMs }), this.portTimeoutMs + RISK_READ_BACKSTOP_MS)
        : await readPortWithTimeout(() => source.read(input), this.portTimeoutMs);
      const risk = raw as Partial<CompanyLockRisk> | null;
      if (typeof risk !== "object" || risk === null) throw new Error("risk_invalid");
      return {
        recent_class_d_denials: Number(risk.recent_class_d_denials ?? 0), recovery_open: risk.recovery_open === true, device_age_s: nullableSeconds(risk.device_age_s), trust_would_deny_count: Number(risk.trust_would_deny_count ?? 0),
        ...(risk.unavailable === true ? { unavailable: true } : {})
      };
    } catch {
      // En kilde som ikke svarer (feil eller tidsgrense) er ikke «ingen risiko»: risikoen er null, men `unavailable` er satt og et synlig signal sendes. `high` krever da et ferskt step-up (fail closed), `elevated` fortsetter (fail-open, med signalet).
      this.riskFailures += 1;
      await this.healthSignal("risk_source_unavailable", input.tenant_id, "risk_source_unavailable", input.person_id, input.device_id);
      return UNAVAILABLE_COMPANY_LOCK_RISK;
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // verify (resume / request)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Vurderer et grant som `verify` ellers har godtatt (kalles på verify-transaksjonen, etter alle de eldre kontrollene). `standard`: ingenting mer leses eller skrives. Ellers: grant-tider og enhetens tillit leses (ÉN setning), risikoen leses (porten), og
   * `evaluateCompanyLock` avgjør. `enforce` nekter (revisjon `company_lock.denied`, signal, og «sist brukt» røres IKKE: en låst sesjon forblir låst); `observe` skriver `company_lock.would_deny` (dedupet, best effort) og fortsetter; en tillatt vurdering oppdaterer «sist brukt».
   */
  async checkVerifyOn(client: pg.PoolClient, grant: VerifyLockGrant, nowMs: number, options: { passive?: boolean } = {}): Promise<VerifyLockOutcome> {
    const context = await this.readContextOn(client, grant.tenant_id);
    const tier = normalizeSecurityTier(context.tier_raw);
    if (tier.tier === "standard" && !tier.unknown) return { allowed: true };

    const facts = await client.query(GRANT_FACTS_SQL, [grant.grant_id, grant.tenant_id, grant.device_id]);
    const row = facts.rows[0] as { issued_ms: string | number | null; last_seen_ms: string | number | null; trust_state: unknown; device_age_s: number | null } | undefined;
    // Uten en grant-rad (kan ikke skje: `verify` leste den i samme transaksjon) kan tidene ikke beregnes: fail closed.
    if (row === undefined || row.issued_ms === null || row.issued_ms === undefined) return this.verifyDenied(client, grant, nowMs, evaluateCompanyLock({
      tier: context.tier_raw, event: "request", auth_strength: grant.auth_strength, step_up_age_s: null, idle_s: Number.NaN, session_age_s: null, device_trust: null, risk: NO_COMPANY_LOCK_RISK,
      thresholds: thresholdsFor(tier.tier, context.policy), step_up_satisfied: false
    }), "request", options.passive === true);
    const times = lockTimesFromGrant({
      now_ms: nowMs, expires_at_ms: grant.expires_at_ms, issued_at_ms: Number(row.issued_ms), last_seen_ms: row.last_seen_ms === null || row.last_seen_ms === undefined ? null : Number(row.last_seen_ms), auth_strength: grant.auth_strength
    });
    const event = verifyLockEvent(times.idle_s);
    const baseRisk = await this.readRisk(client, { tenant_id: grant.tenant_id, person_id: grant.person_id, device_id: grant.device_id });
    // Enhetens alder kommer fra grant-setningen når kilden ikke ga den.
    const risk: CompanyLockRisk = baseRisk.device_age_s === null ? { ...baseRisk, device_age_s: nullableSeconds(row.device_age_s) } : baseRisk;
    const decision = evaluateCompanyLock({
      tier: context.tier_raw, event, auth_strength: grant.auth_strength, step_up_age_s: times.step_up_age_s, idle_s: times.idle_s, session_age_s: times.session_age_s,
      device_trust: row.trust_state, risk, thresholds: thresholdsFor(tier.tier, context.policy), step_up_satisfied: ownerStepUpSatisfied({ auth_strength: grant.auth_strength, channel: grant.channel })
    });
    if (decision.decision === "allow") {
      if (options.passive !== true) await this.touch(client, grant, nowMs);
      return { allowed: true };
    }
    return this.verifyDenied(client, grant, nowMs, decision, event, options.passive === true);
  }

  private async verifyDenied(client: pg.PoolClient, grant: VerifyLockGrant, nowMs: number, decision: CompanyLockDecision, event: CompanyLockEvent, passive = false): Promise<VerifyLockOutcome> {
    const subject: AuditSubject = { tenant_id: grant.tenant_id, person_id: grant.person_id, session_id: grant.session_id, device_id: grant.device_id };
    const payload = companyLockAuditPayload({ mode: this.mode, surface: "verify", event, decision });
    if (this.mode === "observe") {
      // WP-SECFIX20: en passiv lesing skriver ingenting når den slipper gjennom (verken «ville nektet»-rad eller «sist brukt»).
      if (passive) return { allowed: true };
      if (this.dedupe.shouldWrite(`${grant.tenant_id}|${grant.device_id}|verify|${decision.reason}`, nowMs)) {
        await writeTrustObservation(client, subject, { type: COMPANY_LOCK_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: decision.reason, payload });
      }
      await this.touch(client, grant, nowMs);
      return { allowed: true };
    }
    // enforce: fail closed på revisjon (en `company_lock.denied` som ikke kan skrives gir et unntak: aldri en stille «ok»).
    await writeAudit(client, subject, { type: COMPANY_LOCK_AUDIT_TYPES.denied, decision: "DENY", reason: decision.reason, payload });
    await this.signal("lock_denied", grant.tenant_id, decision.reason, grant.person_id, grant.device_id);
    const count = this.repeat.hit(`${grant.tenant_id}|${grant.device_id}|${grant.person_id}`, nowMs);
    if (count !== null) await this.signal("repeated_deny", grant.tenant_id, "company_lock_repeated_deny", grant.person_id, grant.device_id, count);
    return { allowed: false, reason: decision.decision === "step_up_required" ? "grant_company_step_up" : "grant_company_locked", detail: decision.reason };
  }

  /** «Sist brukt»: strupet (høyst én skriving per 15 s per grant), kun for en tillatt vurdering. En feil her stopper aldri forespørselen (inaktivitetslåsen er da litt strengere, aldri løsere). */
  private async touch(client: pg.PoolClient, grant: VerifyLockGrant, nowMs: number): Promise<void> {
    try {
      await client.query("SAVEPOINT jarvis_lock_touch");
      await client.query(TOUCH_SQL, [grant.grant_id, grant.tenant_id, nowMs, COMPANY_LOCK_TOUCH_INTERVAL_S]);
      await client.query("RELEASE SAVEPOINT jarvis_lock_touch");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT jarvis_lock_touch").catch(() => undefined);
      await client.query("RELEASE SAVEPOINT jarvis_lock_touch").catch(() => undefined);
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // issue (open)
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Hendelsen `open`: en NY org-sesjon (enhetsbevis) i en organisasjon med en tier. Kastes `CompanyLockIssueDenied` i `enforce` FØR noe er skrevet; `observe` skriver `company_lock.would_deny` (dedupet, best effort). */
  async checkOpenOn(client: pg.PoolClient, input: { readonly tenant_id: string; readonly person_id: string; readonly device_id: string; readonly session_id: string; readonly auth_strength: string; readonly channel: string }, nowMs: number): Promise<void> {
    const context = await this.readContextOn(client, input.tenant_id);
    const tier = normalizeSecurityTier(context.tier_raw);
    if (tier.tier === "standard" && !tier.unknown) return;
    const device = await client.query(DEVICE_FACTS_SQL, [input.tenant_id, input.device_id]);
    const drow = device.rows[0] as { trust_state: unknown; device_age_s: number | null } | undefined;
    const baseRisk = await this.readRisk(client, { tenant_id: input.tenant_id, person_id: input.person_id, device_id: input.device_id });
    const risk: CompanyLockRisk = baseRisk.device_age_s === null ? { ...baseRisk, device_age_s: nullableSeconds(drow?.device_age_s) } : baseRisk;
    const decision = evaluateCompanyLock({
      tier: context.tier_raw, event: "open", auth_strength: input.auth_strength, step_up_age_s: input.auth_strength === "signed" ? 0 : null, idle_s: null, session_age_s: null,
      device_trust: drow?.trust_state ?? null, risk, thresholds: thresholdsFor(tier.tier, context.policy), step_up_satisfied: ownerStepUpSatisfied({ auth_strength: input.auth_strength, channel: input.channel })
    });
    if (decision.decision === "allow") return;
    const payload = companyLockAuditPayload({ mode: this.mode, surface: "issue", event: "open", decision });
    if (this.mode === "enforce") {
      await this.signal("lock_denied", input.tenant_id, decision.reason, input.person_id, input.device_id);
      throw new CompanyLockIssueDenied(decision, payload);
    }
    if (this.dedupe.shouldWrite(`${input.tenant_id}|${input.device_id}|issue|${decision.reason}`, nowMs)) {
      await writeTrustObservation(client, { tenant_id: input.tenant_id, person_id: input.person_id, session_id: input.session_id, device_id: input.device_id }, { type: COMPANY_LOCK_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: decision.reason, payload });
    }
  }

  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  // switch
  // -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Hendelsen `switch`, på MÅLTENANTENS transaksjon (tier og terskler er målets; kilde-grantet gir styrke og alder). `enforced: true` betyr at kalleren MÅ nekte (`decision.decision !== allow`). I `observe` er `enforced` alltid `false`, og `company_lock.would_deny` er skrevet
   * i måltenanten (dedupet, best effort).
   */
  async evaluateSwitchOn(client: pg.PoolClient, args: SwitchLockArgs, nowMs: number): Promise<SwitchLockOutcome> {
    const context = await this.readContextOn(client, args.tenant_id);
    const tier = normalizeSecurityTier(context.tier_raw);
    const thresholds = thresholdsFor(tier.tier, context.policy);
    if (tier.tier === "standard" && !tier.unknown) {
      return { decision: evaluateCompanyLock({ tier: context.tier_raw, event: "switch", auth_strength: args.source_auth_strength, step_up_age_s: null, idle_s: null, session_age_s: null, device_trust: "trusted", risk: NO_COMPANY_LOCK_RISK, thresholds, step_up_satisfied: args.step_up_satisfied }), thresholds, enforced: false };
    }
    const device = await client.query(DEVICE_FACTS_SQL, [args.tenant_id, args.device_id]);
    const drow = device.rows[0] as { trust_state: unknown; device_age_s: number | null } | undefined;
    const baseRisk = await this.readRisk(client, { tenant_id: args.tenant_id, person_id: args.person_id, device_id: args.device_id });
    const risk: CompanyLockRisk = baseRisk.device_age_s === null ? { ...baseRisk, device_age_s: nullableSeconds(drow?.device_age_s) } : baseRisk;
    const times = lockTimesFromGrant({ now_ms: nowMs, expires_at_ms: args.source_expires_at_ms, issued_at_ms: nowMs, last_seen_ms: nowMs, auth_strength: args.source_auth_strength });
    const decision = evaluateCompanyLock({
      tier: context.tier_raw, event: "switch", auth_strength: args.source_auth_strength, step_up_age_s: times.step_up_age_s, idle_s: null, session_age_s: times.session_age_s,
      device_trust: drow?.trust_state ?? null, risk, thresholds, step_up_satisfied: args.step_up_satisfied
    });
    if (decision.decision === "allow") return { decision, thresholds, enforced: false };
    if (this.mode === "enforce") {
      await this.signal("lock_denied", args.tenant_id, decision.reason, args.person_id, args.device_id);
      return { decision, thresholds, enforced: true };
    }
    if (this.dedupe.shouldWrite(`${args.tenant_id}|${args.device_id}|switch|${decision.reason}`, nowMs)) {
      await writeTrustObservation(client, { tenant_id: args.tenant_id, person_id: args.person_id, device_id: args.device_id }, {
        type: COMPANY_LOCK_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: decision.reason, payload: companyLockAuditPayload({ mode: this.mode, surface: "switch", event: "switch", decision })
      });
    }
    return { decision, thresholds, enforced: false };
  }

  /** Revisjonsnyttelasten for et håndhevet switch-avslag (skrives av kalleren i KILDE-tenanten). */
  switchAuditPayload(decision: CompanyLockDecision): Record<string, unknown> {
    return companyLockAuditPayload({ mode: this.mode, surface: "switch" satisfies CompanyLockSurface, event: "switch", decision });
  }

  /** Teller org-switch-avslag per (tenant, person): ved terskelen sendes `org_switch_denied_repeated` (nøyaktig én gang per vindu). Kaster aldri. */
  async noteSwitchDenied(tenantId: string, personId: string, nowMs: number): Promise<void> {
    const count = this.switchRepeat.hit(`${tenantId}|${personId}`, nowMs);
    if (count !== null) await this.signal("org_switch_denied_repeated", tenantId, "org_switch_denied_repeated", personId, undefined, count);
  }

  /** Sender et signal til SAMME mottaker som lock-avgjørelsene (brukes av prompt-ledgeren: ÉN mottaker). Kaster aldri. */
  async emit(kind: CompanyLockSignalKind, tenantId: string, code: string, personId?: string, deviceId?: string, count?: number): Promise<void> {
    await this.signal(kind, tenantId, code, personId, deviceId, count);
  }

  /** Et helsesignal (policy uleselig, risikokilde nede) struper til ÉN per tenant og kode per `COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS` i denne prosessen (B-INFO). */
  private async healthSignal(kind: CompanyLockSignalKind, tenantId: string, code: string, personId?: string, deviceId?: string): Promise<void> {
    const now = this.options.clock?.() ?? Date.now();
    if (!this.healthThrottle.shouldWrite(`${tenantId}|${kind}|${code}`, Number.isFinite(now) ? now : Date.now())) return;
    await this.signal(kind, tenantId, code, personId, deviceId);
  }

  private async signal(kind: CompanyLockSignalKind, tenantId: string, code: string, personId?: string, deviceId?: string, count?: number): Promise<void> {
    const sink = this.options.signals;
    if (sink === undefined) return;
    const signal: CompanyLockSignal = {
      kind, tenant_id: tenantId, at_ms: Date.now(), code: /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown",
      ...(personId !== undefined ? { person_id: personId } : {}), ...(deviceId !== undefined ? { device_id: deviceId } : {}), ...(count !== undefined ? { count } : {})
    };
    try {
      await sink.emit(signal);
    } catch {
      this.signalFailures += 1;
    }
  }
}
