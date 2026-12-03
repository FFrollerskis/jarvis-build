import type pg from "pg";
import { PLATFORM_ID_RE } from "./patterns.ts";
import { EVENT_ROTATION_REASONS, PLAN_MAX_AGE_DAYS, ROTATION_CLOCK_SKEW_MS, assessRotation, effectiveMaxAgeDays, eventRequiresRotation, usableInstant, type RotationPolicyTable } from "./rotation.ts";
import { buildEv17Export, buildStaleReport, type PlatformEv17Export, type PlatformStaleReport } from "./ev17.ts";
import { listStaleEntries, type RotationFacts, type StaleFinding, type StaleOptions } from "./stale.ts";
import {
  PLATFORM_AUDIT_FIELDS, PLATFORM_ROTATION_REASONS,
  type CalendarRiskClass, type PlatformActor, type PlatformAuditEvent, type PlatformAuditField, type PlatformRotationReason, type PlatformSecretEntry, type PlatformStatus
} from "./types.ts";
import { isAuditableServiceName, validateActor, validateRegistration, type NormalizedRegistration, type ValidationProblem } from "./validate.ts";

/**
 * WP-MC5a (K3, VT2): PlatformSecretRegistry - CRUD paa METADATA om plattformens egne hemmeligheter, med revisjon i SAMME transaksjon (hvem/hva/naar, aldri verdier), idempotent registrering,
 * rotasjonsmerking (kalender + hendelse, D-MC-36), to-person-review for `special`, avvikling og bruksregistrering. Tar en `Pool` for den EGNE platform-rollen (`jarvis_platform`) - aldri en global pool,
 * aldri `jarvis_app`. Tjenesten kan ikke lese, skrive eller returnere en hemmelighetsverdi: det finnes ingen kolonne for den og ingen parameter som kan baere den.
 *
 * FEIL: `PlatformRegistryError` med en fast kode; meldingen inneholder kun koder/feltnavn, ALDRI en avvist verdi (den kan vaere en hemmelighet). Uventede databasefeil pakkes inn (SQLSTATE + constraint-navn): en pg-feil
 * baerer `detail` med hele raden, og den skal aldri ende i en logg. Hver endring er en transaksjon: `SELECT ... FOR UPDATE` -> UPDATE (+1 versjon) -> revisjonsrad for den nye versjonen. Databasen haandhever dette selv
 * (utsatt constraint-trigger, migrasjon 173): en endring uten revisjonsrad for riktig versjon committer ikke.
 */
export class PlatformRegistryError extends Error {
  constructor(readonly code: string, readonly detail: { problems?: ValidationProblem[]; fields?: string[] } = {}) {
    const suffix = detail.problems !== undefined ? `:${detail.problems.map((p) => `${p.field}:${p.code}`).join(",")}` : detail.fields !== undefined ? `:${detail.fields.join(",")}` : "";
    super(`${code}${suffix}`);
    this.name = "PlatformRegistryError";
  }
  get problems(): ValidationProblem[] | undefined {
    return this.detail.problems;
  }
  get fields(): string[] | undefined {
    return this.detail.fields;
  }
}

export interface PlatformActorInput {
  kind: string;
  id: string;
  source: string;
  task_id?: string | null;
  session_id?: string | null;
}

export interface PlatformSecretRegistryOptions {
  now?: () => Date;
  /** Minste tid mellom to `used`-registreringer for samme (hemmelighet, tjeneste). Standard 1 time. */
  usageMinIntervalMs?: number;
}

export const METADATA_FIELDS = ["category", "display_name", "purpose", "owner_role", "storage", "vault_path", "vault_key", "legacy_ref", "allowed_services", "risk_class", "rotation_policy", "max_age_days_override", "break_glass_policy"] as const;
export type MetadataField = (typeof METADATA_FIELDS)[number];
export type MetadataPatch = Partial<Pick<PlatformSecretEntry, MetadataField>>;

export const RETIRE_REASONS = ["decommissioned", "replaced", "compromised", "no_longer_needed"] as const;
export type RetireReason = (typeof RETIRE_REASONS)[number];

/**
 * Nektelsesgrunnene som kan revideres (`use_denied`): en LUKKET liste, aldri fritekst i revisjonen. Fasaden (`access.ts`) utleder sin nektelsestype fra den (kompileringssikkert), og `recordDenied` avviser alt annet.
 * `invalid_service`/`invalid_actor` er bevisst IKKE med: uten gyldig tjeneste/aktoer finnes det intet gyldig merke aa revidere under.
 */
export const PLATFORM_DENIAL_REASONS = ["unknown_secret", "environment_mismatch", "retired", "not_migrated", "not_in_vault", "no_vault_reference", "service_not_allowed", "not_available"] as const;
export type PlatformDenialReason = (typeof PLATFORM_DENIAL_REASONS)[number];

export interface MarkRotatedOptions {
  rotated_at?: Date;
  /** Paakrevd (og ulik utfoereren) KUN naar oppfoeringen har break_glass `two_person` (HF3 ss 5.4 stiller kravet om to personer bare der det lar seg gjoere: en eneeier kan ikke tvinges til en person som ikke finnes). Valgfri ellers, men maa da vaere en ANNEN person. */
  reviewer?: PlatformActorInput;
  /** Paakrevd for `special` (root/master/recovery): eieren attesterer at rotasjonen fulgte en TESTET prosedyre (HF3 ss 5.4). Revideres som `tested_procedure`. */
  procedure_tested?: boolean;
}

export interface MarkMigratedOptions {
  rotated_at: Date;
  /** `vault_verified` = verdien er bekreftet i platform-vault (metadata-lesing, aldri verdien). `owner_confirmed` kun for rot-hemmeligheter utenfor vaulten (host_env/offline_escrow). */
  evidence: "vault_verified" | "owner_confirmed";
}

export interface RegistryFilter {
  environment?: PlatformSecretEntry["environment"];
  status?: PlatformStatus;
  category?: PlatformSecretEntry["category"];
}

export interface PlatformAuditRow {
  at: Date;
  event_type: PlatformAuditEvent;
  platform_secret_id: string | null;
  from_status: PlatformStatus | null;
  to_status: PlatformStatus | null;
  reason_code: string | null;
  changed_fields: string[];
  registry_version: number | null;
  actor_kind: string;
  actor_id: string;
  source: string;
  service: string | null;
  task_id: string | null;
  session_id: string | null;
}

const COLUMNS = [
  "platform_secret_id", "environment", "category", "display_name", "purpose", "owner_role", "storage", "vault_path", "vault_key", "legacy_ref", "legacy_removed_at", "allowed_services", "risk_class",
  "rotation_policy", "max_age_days_override", "break_glass_policy", "status", "rotation_due_reason", "last_rotated_at", "last_used_at", "last_used_by_service", "retired_at", "version", "created_at",
  "updated_at", "created_by", "updated_by"
].join(", ");
const AUDIT_COLUMNS = "at, event_type, platform_secret_id, from_status, to_status, reason_code, changed_fields, registry_version, actor_kind, actor_id, source, service, task_id, session_id";

function toEntry(row: Record<string, unknown>): PlatformSecretEntry {
  return row as unknown as PlatformSecretEntry;
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  return a === b;
}

const REGISTRATION_FIELDS = [
  "category", "display_name", "purpose", "owner_role", "storage", "vault_path", "vault_key", "legacy_ref", "allowed_services", "risk_class", "rotation_policy", "max_age_days_override", "break_glass_policy"
] as const;

/** Feltene (kun NAVN) der en eksisterende oppfoering avviker fra en validert registrering; `environment` forst hvis den er ulik. Ren funksjon: brukes av `register` (konflikt) og av seed-planen (dry-run uten skriving). */
export function registrationDifferences(existing: PlatformSecretEntry, desired: NormalizedRegistration): string[] {
  // `allowed_services` er en MENGDE: en rad satt direkte i SQL kan ha en annen rekkefoelge enn validatorens sorterte liste, og det er ingen konflikt.
  const normalize = (field: string, value: unknown): unknown => (field === "allowed_services" && Array.isArray(value) ? [...(value as string[])].sort() : value);
  const differing: string[] = REGISTRATION_FIELDS.filter((f) => !same(normalize(f, (existing as unknown as Record<string, unknown>)[f]), normalize(f, (desired as unknown as Record<string, unknown>)[f])));
  if (existing.environment !== desired.environment) differing.unshift("environment");
  return differing;
}

function sqlState(err: unknown): { code: string; constraint: string | null } | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as { code?: unknown; constraint?: unknown };
  return typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code) ? { code: e.code, constraint: typeof e.constraint === "string" ? e.constraint : null } : null;
}

export class PlatformSecretRegistry {
  private readonly now: () => Date;
  private readonly usageMinIntervalMs: number;

  constructor(private readonly pool: pg.Pool, options: PlatformSecretRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.usageMinIntervalMs = options.usageMinIntervalMs ?? 3_600_000;
  }

  // ------------------------------------------------------------------------------------------------------------------------------ infrastruktur

  private actor(input: PlatformActorInput): PlatformActor {
    const r = validateActor(input);
    if (!r.ok) throw new PlatformRegistryError("invalid_actor", { problems: r.problems });
    return r.value;
  }

  private async tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof PlatformRegistryError) throw err;
      const state = sqlState(err);
      // Aldri en raa pg-feil videre: `detail` baerer hele raden (kan inneholde en avvist verdi).
      if (state !== null) throw new PlatformRegistryError(`db_error:${state.code}${state.constraint === null ? "" : `:${state.constraint}`}`);
      throw err;
    } finally {
      client.release();
    }
  }

  private async lock(client: pg.PoolClient, id: string): Promise<PlatformSecretEntry> {
    if (!PLATFORM_ID_RE.test(id)) throw new PlatformRegistryError("not_found");
    const r = await client.query(`SELECT ${COLUMNS} FROM platform_secret_registry WHERE platform_secret_id = $1 FOR UPDATE`, [id]);
    if (r.rowCount === 0) throw new PlatformRegistryError("not_found");
    return toEntry(r.rows[0] as Record<string, unknown>);
  }

  private async audit(client: pg.PoolClient, row: {
    event: PlatformAuditEvent; id: string | null; actor: PlatformActor; at: Date; from?: PlatformStatus | null; to?: PlatformStatus | null; reason?: string | null; changed?: readonly string[];
    version?: number | null; service?: string | null;
  }): Promise<void> {
    await client.query(
      `INSERT INTO platform_secret_audit (at, event_type, platform_secret_id, from_status, to_status, reason_code, changed_fields, registry_version, actor_kind, actor_id, source, service, task_id, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [row.at, row.event, row.id, row.from ?? null, row.to ?? null, row.reason ?? null, [...(row.changed ?? [])], row.version ?? null, row.actor.kind, row.actor.id, row.actor.source, row.service ?? null, row.actor.task_id, row.actor.session_id]
    );
  }

  /**
   * Endrer en laast rad: +1 versjon, updated_at/updated_by, og EN revisjonsrad for den nye versjonen med FELTNAVNENE som faktisk endret seg. `set` maa kun inneholde muterbare kolonner. Returnerer null uten aa skrive noe
   * hvis ingenting endret seg (en no-op er ikke en versjon).
   */
  private async change(
    client: pg.PoolClient, current: PlatformSecretEntry, set: Record<string, unknown>, actor: PlatformActor, event: PlatformAuditEvent, extra: { reason?: string | null; service?: string | null } = {}
  ): Promise<PlatformSecretEntry | null> {
    const at = this.now();
    const changed: PlatformAuditField[] = PLATFORM_AUDIT_FIELDS.filter((f) => f !== "max_age_days" && f in set && !same((current as unknown as Record<string, unknown>)[f], set[f]));
    if (changed.length === 0) return null;
    const assignments: string[] = [];
    const params: unknown[] = [current.platform_secret_id, current.version];
    for (const f of changed) {
      params.push(set[f]);
      assignments.push(`${f} = $${params.length}`);
    }
    params.push(at, actor.label);
    const r = await client.query(
      `UPDATE platform_secret_registry SET ${assignments.join(", ")}, version = version + 1, updated_at = $${params.length - 1}, updated_by = $${params.length}
        WHERE platform_secret_id = $1 AND version = $2 RETURNING ${COLUMNS}`,
      params
    );
    if (r.rowCount === 0) throw new PlatformRegistryError("version_conflict");
    const next = toEntry(r.rows[0] as Record<string, unknown>);
    await this.audit(client, { event, id: next.platform_secret_id, actor, at, from: current.status, to: next.status, reason: extra.reason ?? null, changed, version: next.version, service: extra.service ?? null });
    return next;
  }

  // ------------------------------------------------------------------------------------------------------------------------------ lesing

  async get(id: string): Promise<PlatformSecretEntry | null> {
    if (typeof id !== "string" || !PLATFORM_ID_RE.test(id)) return null;
    const r = await this.pool.query(`SELECT ${COLUMNS} FROM platform_secret_registry WHERE platform_secret_id = $1`, [id]);
    return r.rowCount === 0 ? null : toEntry(r.rows[0] as Record<string, unknown>);
  }

  async list(filter: RegistryFilter = {}): Promise<PlatformSecretEntry[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const key of ["environment", "status", "category"] as const) {
      const v = filter[key];
      if (v !== undefined) {
        params.push(v);
        where.push(`${key} = $${params.length}`);
      }
    }
    const r = await this.pool.query(`SELECT ${COLUMNS} FROM platform_secret_registry${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY platform_secret_id`, params);
    return r.rows.map((row) => toEntry(row as Record<string, unknown>));
  }

  async auditTrail(id: string, limit = 100): Promise<PlatformAuditRow[]> {
    if (!PLATFORM_ID_RE.test(id)) return [];
    const r = await this.pool.query(`SELECT ${AUDIT_COLUMNS} FROM platform_secret_audit WHERE platform_secret_id = $1 ORDER BY at DESC, registry_version DESC NULLS LAST LIMIT $2`, [id, Math.max(1, Math.min(limit, 1000))]);
    return r.rows as PlatformAuditRow[];
  }

  async getRotationPolicy(): Promise<RotationPolicyTable> {
    const r = await this.pool.query("SELECT risk_class, max_age_days FROM platform_rotation_policy");
    const table: Record<CalendarRiskClass, number> = { ...PLAN_MAX_AGE_DAYS };
    for (const row of r.rows as Array<{ risk_class: CalendarRiskClass; max_age_days: number }>) {
      // En manglende rad faller tilbake til planens verdi, og en verdi over planen (umulig: CHECK) ignoreres: aldri en lengre frist enn planens.
      if (row.risk_class in table && Number.isInteger(row.max_age_days) && row.max_age_days >= 1 && row.max_age_days <= PLAN_MAX_AGE_DAYS[row.risk_class]) table[row.risk_class] = row.max_age_days;
    }
    return table;
  }

  /**
   * Fakta fra REVISJONEN som stale-/EV-17-logikken trenger (fiks-runde 1, B-M2/B-L6): tidspunktet for siste `rotation_required`-rad per id (hendelsesforfall regnes herfra, ikke fra `updated_at` som bruk bumper),
   * og for `not_migrated`: siste notert hendelse som KREVER rotasjon for klassen (ubesvart til `markMigrated`).
   * Fiks-runde 2 (A-N1): rader datert MER enn skjevhetstoleransen (`ROTATION_CLOCK_SKEW_MS`) etter `now` regnes ikke som hendelser her (samme regel som bakdateringsvakten); de samles i `future_dated` og meldes
   * som funn (`future_dated_event`) i stedet for aa blokkere stille. `at` er tjenestelagets klokke og er ikke databasebundet.
   */
  private async rotationFacts(entries: readonly PlatformSecretEntry[], now: Date): Promise<RotationFacts> {
    const limit = new Date(now.getTime() + ROTATION_CLOCK_SKEW_MS);
    const required = await this.pool.query("SELECT platform_secret_id, max(at) AS at FROM platform_secret_audit WHERE event_type = 'rotation_required' AND platform_secret_id IS NOT NULL AND at <= $1 GROUP BY platform_secret_id", [limit]);
    const required_at = new Map<string, Date>();
    for (const row of required.rows as Array<{ platform_secret_id: string; at: unknown }>) {
      const at = usableInstant(row.at); // pg leverer `-infinity` som et tall: ingen brukbar tid
      if (at !== null) required_at.set(row.platform_secret_id, at);
    }
    const waiting = new Map(entries.filter((e) => e.status === "not_migrated").map((e) => [e.platform_secret_id, e] as const));
    const pending_event = new Map<string, { reason: string; at: Date }>();
    if (waiting.size > 0) {
      const noted = await this.pool.query("SELECT platform_secret_id, reason_code, at FROM platform_secret_audit WHERE event_type = 'rotation_event_noted' AND platform_secret_id = ANY($1) AND at <= $2 ORDER BY at ASC", [[...waiting.keys()], limit]);
      for (const row of noted.rows as Array<{ platform_secret_id: string; reason_code: string | null; at: unknown }>) {
        const entry = waiting.get(row.platform_secret_id);
        const at = usableInstant(row.at);
        if (entry !== undefined && at !== null && row.reason_code !== null && eventRequiresRotation(entry.risk_class, row.reason_code as PlatformRotationReason)) pending_event.set(row.platform_secret_id, { reason: row.reason_code, at });
      }
    }
    // Gruppert per id (en rad per oppfoering, aldri en rad per revisjonsrad): en haug fremtidsdaterte rader gir fortsatt ett funn per id.
    const ahead = await this.pool.query(
      "SELECT platform_secret_id, max(at) AS latest, bool_or(event_type IN ('rotation_required', 'rotation_event_noted') AND reason_code IS NOT NULL AND reason_code <> 'max_age') AS rotation_event FROM platform_secret_audit WHERE platform_secret_id IS NOT NULL AND at > $1 GROUP BY platform_secret_id", [limit]
    );
    const future_dated = new Map<string, { latest: Date; rotation_event: boolean }>();
    for (const row of ahead.rows as Array<{ platform_secret_id: string; latest: Date; rotation_event: boolean | null }>) future_dated.set(row.platform_secret_id, { latest: row.latest, rotation_event: row.rotation_event === true });
    return { required_at, pending_event, future_dated };
  }

  /**
   * Tidspunktet for siste hendelse som KREVER rotasjon for oppfoeringen (`rotation_required`/`rotation_event_noted` med en hendelsesaarsak som krever rotasjon for KLASSEN; kalenderen `max_age` er ingen hendelse), eller null.
   * Filteret ligger i SQL (fiks-runde 2, B-N3): et tak paa antall rader FOER filtreringen lot 201 nyere ikke-paakrevde notater skjule en paakrevd hendelse. Rader datert mer enn skjevhetstoleransen etter `now` hoppes
   * over (A-N1): en klokke som gaar foran, eller en fremtidsdatert rad satt inn av en plattform-rolle, kan ikke blokkere rotasjon for alltid (raden er append-only); de meldes som `future_dated_event`. Grensen er INKLUSIV:
   * en rad datert noeyaktig `now + toleranse` teller (selvhelbredende innen toleransen). En `-infinity`-rad er ingen brukbar tid og teller ikke.
   */
  private async latestRequiredEventAt(client: pg.PoolClient, entry: PlatformSecretEntry, now: Date): Promise<Date | null> {
    const reasons = EVENT_ROTATION_REASONS.filter((reason) => eventRequiresRotation(entry.risk_class, reason));
    const r = await client.query(
      "SELECT at FROM platform_secret_audit WHERE platform_secret_id = $1 AND event_type IN ('rotation_required', 'rotation_event_noted') AND reason_code = ANY($2::text[]) AND at <= $3 ORDER BY at DESC LIMIT 1",
      [entry.platform_secret_id, [...reasons], new Date(now.getTime() + ROTATION_CLOCK_SKEW_MS)]
    );
    return usableInstant((r.rows[0] as { at?: unknown } | undefined)?.at);
  }

  async listStale(options: StaleOptions = {}, now: Date = this.now()): Promise<StaleFinding[]> {
    const [entries, policy] = await Promise.all([this.list(), this.getRotationPolicy()]);
    const facts = await this.rotationFacts(entries, now);
    return listStaleEntries(entries, now, { policy, facts, ...options });
  }

  async staleReport(options: StaleOptions = {}, now: Date = this.now()): Promise<PlatformStaleReport> {
    const [entries, policy] = await Promise.all([this.list(), this.getRotationPolicy()]);
    const facts = await this.rotationFacts(entries, now);
    return buildStaleReport(entries, now, { policy, facts, ...options });
  }

  /** Filkontrakten mot EV-17 (`platform-ev17-states/v1`): levende oppføringer som `CredentialState`-er med rotasjonsfrist som utløp. Aldri pekere/verdier. */
  async ev17Export(now: Date = this.now()): Promise<PlatformEv17Export> {
    const [entries, policy] = await Promise.all([this.list(), this.getRotationPolicy()]);
    return buildEv17Export(entries, now, policy, await this.rotationFacts(entries, now));
  }

  // ------------------------------------------------------------------------------------------------------------------------------ registrering og metadata

  /**
   * Idempotent: samme id og samme metadata gir `created: false` (ingen ny versjon/revisjon); samme id med ANNEN metadata er `registration_conflict` (feltnavn, aldri verdier) - bruk `updateMetadata`.
   * En AVVIKLET oppfoering kan ikke registreres paa nytt med samme id (`entry_retired`: bruk en NY id; vault-referansen er frigjort). En `platform_vault`-oppfoering kan KUN registreres som `active` naar kalleren
   * eksplisitt attesterer at verdien er verifisert i vaulten (`vault_verified: true`, fiks-runde 1, B-L4); ellers gaar den veien `not_migrated` -> `markMigrated(vault_verified)`.
   */
  async register(input: unknown, actorInput: PlatformActorInput, options: { vault_verified?: boolean } = {}): Promise<{ created: boolean; entry: PlatformSecretEntry }> {
    const actor = this.actor(actorInput);
    const at = this.now();
    const v = validateRegistration(input, { now: at });
    if (!v.ok) throw new PlatformRegistryError("validation_failed", { problems: v.problems });
    const n = v.value;
    if (n.status === "active" && n.storage === "platform_vault" && options.vault_verified !== true) throw new PlatformRegistryError("vault_verification_required");
    return this.tx(async (client) => {
      let inserted;
      try {
        inserted = await client.query(
          `INSERT INTO platform_secret_registry (platform_secret_id, environment, category, display_name, purpose, owner_role, storage, vault_path, vault_key, legacy_ref, allowed_services, risk_class,
              rotation_policy, max_age_days_override, break_glass_policy, status, last_rotated_at, created_at, updated_at, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18, $19, $19)
           ON CONFLICT (platform_secret_id) DO NOTHING RETURNING ${COLUMNS}`,
          [n.platform_secret_id, n.environment, n.category, n.display_name, n.purpose, n.owner_role, n.storage, n.vault_path, n.vault_key, n.legacy_ref, n.allowed_services, n.risk_class, n.rotation_policy,
            n.max_age_days_override, n.break_glass_policy, n.status, n.last_rotated_at, at, actor.label]
        );
      } catch (err) {
        if (sqlState(err)?.code === "23505" && sqlState(err)?.constraint === "platform_secret_registry_vault_ref_uq") throw new PlatformRegistryError("vault_ref_in_use");
        throw err;
      }
      if ((inserted.rowCount ?? 0) > 0) {
        const entry = toEntry(inserted.rows[0] as Record<string, unknown>);
        await this.audit(client, {
          event: "registered", id: entry.platform_secret_id, actor, at, from: null, to: entry.status, reason: entry.status === "active" ? (entry.storage === "platform_vault" ? "vault_verified" : "owner_confirmed") : null, changed: [], version: entry.version
        });
        return { created: true, entry };
      }
      const existing = await this.lock(client, n.platform_secret_id);
      if (existing.status === "retired") throw new PlatformRegistryError("entry_retired");
      const differing = registrationDifferences(existing, n);
      if (differing.length > 0) throw new PlatformRegistryError("registration_conflict", { fields: differing });
      return { created: false, entry: existing };
    });
  }

  /** Endrer KUN metadata (se `METADATA_FIELDS`). Status, rotasjonsgrunnlag, bruk og avvikling har egne, reviderte operasjoner. Ingen endring = ingen ny versjon. */
  async updateMetadata(id: string, patch: MetadataPatch, actorInput: PlatformActorInput, expectedVersion?: number): Promise<PlatformSecretEntry> {
    const actor = this.actor(actorInput);
    // `undefined` betyr «uendret» (aldri «tom»): fjernes foer sammenslaaing.
    const clean = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined)) as MetadataPatch;
    const keys = Object.keys(clean);
    if (keys.some((k) => !(METADATA_FIELDS as readonly string[]).includes(k))) throw new PlatformRegistryError("unknown_field", { fields: keys.filter((k) => !(METADATA_FIELDS as readonly string[]).includes(k)) });
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      if (expectedVersion !== undefined && expectedVersion !== current.version) throw new PlatformRegistryError("version_conflict");
      const merged = { ...registrationFromEntry(current), ...clean };
      const v = validateRegistration(merged, { now: this.now() });
      if (!v.ok) throw new PlatformRegistryError("validation_failed", { problems: v.problems });
      const set: Record<string, unknown> = {};
      for (const f of METADATA_FIELDS) if (f in clean) set[f] = (v.value as unknown as Record<string, unknown>)[f];
      if (current.status !== "not_migrated") this.assertLiveChangeAllowed(current, v.value, set);
      else if ("risk_class" in set && !same(current.risk_class, set["risk_class"]) && (await this.latestRequiredEventAt(client, current, this.now())) !== null) {
        // B-N4: en ubesvart paakrevd hendelse (lekkasje/kompromittering/...) kan ikke fjernes ved aa endre risikoklassen: `eventRequiresRotation` leses mot DEN GJELDENDE klassen, saa en klassesenking ville stille slettet
        // `migration_pending` og bakdateringsvakten. Besvar hendelsen foerst (rotasjon + `markMigrated` datert etter den); deretter gjelder tilstandsmaskinen for levende oppfoeringer.
        throw new PlatformRegistryError("rotation_event_pending", { fields: ["risk_class"] });
      }
      // Uten legacy_ref kan en bekreftelse paa fjernet kopi ikke staa igjen (CHECK i databasen).
      if ("legacy_ref" in set && set["legacy_ref"] === null && current.legacy_removed_at !== null) set["legacy_removed_at"] = null;
      return (await this.change(client, current, set, actor, "updated")) ?? current;
    });
  }

  /**
   * Tilstandsmaskinen (fiks-runde 1, B-L4): en LEVENDE oppfoering (active/rotation_due) kan ikke flyttes eller svekkes via `updateMetadata`. Plasseringen (`storage`, `vault_path`, `vault_key`) er bevist ved flyttingen
   * (`vault_verified`) og kan ikke endres uten nytt bevis; risikoklassen kan ikke senkes, kalenderfristen kan ikke forlenges eller fjernes (policy/override), og nodprosedyren kan ikke svekkes
   * (`break_glass_policy`, fiks-runde 2). Stramming er lov. Veien for aa lempe eller flytte er aa AVVIKLE oppfoeringen og registrere en ny (flyttingen bevises paa nytt).
   * BEVISST UNNTAK (fiks-runde 2, B-N2, dokumentert i runbooken): en OPPGRADERING til `special` er lov paa en levende oppfoering, ogsaa naar kalenderfristen forsvinner (special har per definisjon ingen kalender; rotasjon
   * krever da en testet prosedyre, og hendelsesreglene er strengere). Endringen revideres som `updated` med feltnavnene (risk_class, rotation_policy).
   */
  private assertLiveChangeAllowed(current: PlatformSecretEntry, merged: NormalizedRegistration, set: Record<string, unknown>): void {
    const moved = (["storage", "vault_path", "vault_key"] as const).filter((f) => f in set && !same((current as unknown as Record<string, unknown>)[f], set[f]));
    if (moved.length > 0) throw new PlatformRegistryError("live_entry_location_fixed", { fields: [...moved] });
    const strength: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, special: 5 };
    const before = effectiveMaxAgeDays(current);
    const after = effectiveMaxAgeDays(merged);
    const weakened: string[] = [];
    if ((strength[merged.risk_class] ?? 0) < (strength[current.risk_class] ?? 0)) weakened.push("risk_class");
    // Kalenderfristen forlenges eller fjernes (felt-navnene er de som faktisk ble endret; sammenslaaingen er radens verdier + patchen). Unntak: en OPPGRADERING til \`special\` (root/master/recovery) har per definisjon
    // ingen kalenderfrist og strengere hendelsesregler; alle andre klasser beholder kalenderen (eller aa fjerne den krever avvikling + ny registrering).
    else if (merged.risk_class !== "special" && before !== null && (after === null || after > before)) {
      weakened.push(...(["risk_class", "rotation_policy", "max_age_days_override"] as const).filter((f) => f in set && !same((current as unknown as Record<string, unknown>)[f], set[f])));
    }
    // Nodprosedyren (fiks-runde 2, B-N2): `two_person` er den eneste som koden selv haandhever (to personer ved rotasjon), og `none` er ingen prosedyre. Aa gaa ned i styrke (two_person -> noe annet, hva som helst -> none)
    // er en svekkelse; `runbook` <-> `offline_escrow` er likeverdige og lov. Stramming er lov.
    const glass: Record<string, number> = { none: 0, runbook: 1, offline_escrow: 1, two_person: 2 };
    if ((glass[merged.break_glass_policy] ?? 0) < (glass[current.break_glass_policy] ?? 0)) weakened.push("break_glass_policy");
    if (weakened.length > 0) throw new PlatformRegistryError("live_entry_weakening", { fields: [...new Set(weakened)] });
  }

  // ------------------------------------------------------------------------------------------------------------------------------ livssyklus

  /** `not_migrated` -> `active` med rotasjonsgrunnlag. `platform_vault`-oppfoeringer krever `vault_verified` (bevis fra vaulten); rot-hemmeligheter utenfor vaulten tar `owner_confirmed`. */
  async markMigrated(id: string, actorInput: PlatformActorInput, options: MarkMigratedOptions): Promise<PlatformSecretEntry> {
    const actor = this.actor(actorInput);
    if (options?.evidence !== "vault_verified" && options?.evidence !== "owner_confirmed") throw new PlatformRegistryError("invalid_evidence");
    const rotatedAt = options.rotated_at;
    if (!(rotatedAt instanceof Date) || Number.isNaN(rotatedAt.getTime())) throw new PlatformRegistryError("rotated_at_invalid");
    if (rotatedAt.getTime() > this.now().getTime()) throw new PlatformRegistryError("rotated_at_in_future");
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      if (current.status !== "not_migrated") throw new PlatformRegistryError("invalid_transition");
      if (current.storage === "platform_vault" && options.evidence !== "vault_verified") throw new PlatformRegistryError("vault_verification_required");
      // En paakrevd rotasjonshendelse som er notert mens oppfoeringen ventet (B-M2) er besvart først av en rotasjon DATERT ETTER hendelsen: et bakdatert grunnlag nuller den ikke (B-L2).
      const eventAt = await this.latestRequiredEventAt(client, current, this.now());
      if (eventAt !== null && rotatedAt.getTime() < eventAt.getTime()) throw new PlatformRegistryError("rotated_at_before_event");
      const next = await this.change(client, current, { status: "active", last_rotated_at: rotatedAt }, actor, "migrated", { reason: options.evidence === "vault_verified" ? "vault_verified" : "owner_confirmed" });
      return next as PlatformSecretEntry;
    });
  }

  /** Eieren har bekreftet at den GAMLE kopien (`legacy_ref`) er fjernet etter flyttingen. Idempotent. Kun for aktive `platform_vault`-oppfoeringer med legacy_ref. */
  async confirmLegacyRemoved(id: string, actorInput: PlatformActorInput): Promise<PlatformSecretEntry> {
    const actor = this.actor(actorInput);
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      if ((current.status !== "active" && current.status !== "rotation_due") || current.storage !== "platform_vault") throw new PlatformRegistryError("invalid_transition");
      if (current.legacy_ref === null) throw new PlatformRegistryError("no_legacy_ref");
      if (current.legacy_removed_at !== null) return current;
      return (await this.change(client, current, { legacy_removed_at: this.now() }, actor, "legacy_removed")) as PlatformSecretEntry;
    });
  }

  /**
   * En rotasjon er UTFOERT (utenfor registeret: leverandoer/eier/EV-17): nytt rotasjonsgrunnlag (standard naa), `rotation_due` -> `active`. HF3 ss 5.4 (attestert testet prosedyre, og to personer bare der det lar seg gjoere):
   *   - `special` krever `procedure_tested: true` (eierens attestasjon, revidert som `tested_procedure`),
   *   - break_glass `two_person` krever en ANNEN person som reviewer: to revisjonsrader for samme versjon. En reviewer er ellers valgfri, men maa da vaere en annen person enn utfoereren.
   * Aldri frem i tid, aldri foer forrige rotasjon.
   */
  async markRotated(id: string, actorInput: PlatformActorInput, options: MarkRotatedOptions = {}): Promise<PlatformSecretEntry> {
    const actor = this.actor(actorInput);
    const reviewer = options.reviewer === undefined ? null : this.actor(options.reviewer);
    const rotatedAt = options.rotated_at ?? this.now();
    if (!(rotatedAt instanceof Date) || Number.isNaN(rotatedAt.getTime())) throw new PlatformRegistryError("rotated_at_invalid");
    if (rotatedAt.getTime() > this.now().getTime()) throw new PlatformRegistryError("rotated_at_in_future");
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      if (current.status !== "active" && current.status !== "rotation_due") throw new PlatformRegistryError("invalid_transition");
      if (current.last_rotated_at !== null && rotatedAt.getTime() < current.last_rotated_at.getTime()) throw new PlatformRegistryError("rotated_at_not_after_previous");
      // For en hendelsesaarsak (lekkasje/kompromittering ...) maa rotasjonen vaere datert ETTER hendelsen (B-L2): et bakdatert tidspunkt nuller ikke en paakrevd rotasjon. Sjekken er UBETINGET for rotation_due (ogsaa
      // et kalenderforfall): `requireRotation` oppgraderer et kalenderforfall til hendelsesaarsaken, og `rotated_at_not_after_previous` dekker besvarte hendelser, men vakten skal ikke avhenge av den invarianten.
      if (current.status === "rotation_due") {
        const eventAt = await this.latestRequiredEventAt(client, current, this.now());
        if (eventAt !== null && rotatedAt.getTime() < eventAt.getTime()) throw new PlatformRegistryError("rotated_at_before_event");
      }
      const special = current.risk_class === "special";
      const twoPerson = current.break_glass_policy === "two_person";
      if (special && options.procedure_tested !== true) throw new PlatformRegistryError("tested_procedure_required");
      // At reviewer er en annen person sammenlignes paa id uavhengig av kind (system:eier og person:eier er samme identitet). Reviewer er en ATTESTASJON fra den som kjoerer kommandoen, ikke en bekreftet godkjenning (B-L7).
      if (reviewer !== null && reviewer.id === actor.id) throw new PlatformRegistryError(twoPerson ? "two_person_review_required" : "reviewer_must_differ");
      if (twoPerson && reviewer === null) throw new PlatformRegistryError("two_person_review_required");
      const next = (await this.change(client, current, { status: "active", rotation_due_reason: null, last_rotated_at: rotatedAt }, actor, "rotated", special ? { reason: "tested_procedure" } : {})) ?? current;
      if (reviewer !== null && next.version !== current.version) {
        await this.audit(client, { event: "rotated", id: next.platform_secret_id, actor: reviewer, at: this.now(), from: current.status, to: next.status, reason: "second_review", changed: [], version: next.version });
      }
      return next;
    });
  }

  /**
   * En HENDELSE som kan kreve umiddelbar rotasjon (D-MC-36): lekkasje/kompromittering/manuell/leverandoervarsel alltid, resten per risikoklasse (HF3 ss 5.4). `required` = hendelsen krever rotasjon for klassen;
   * `applied` = registeret ble endret (status `rotation_due`). En hendelse som ikke krever rotasjon for klassen, eller som kommer paa en oppfoering som allerede er forfalt paa grunn av en annen hendelse, NOTERES
   * (revisjon `rotation_event_noted`) uten aa endre aarsaken. En hendelse overstyrer et kalender-forfall (`max_age`).
   */
  async requireRotation(id: string, reason: PlatformRotationReason, actorInput: PlatformActorInput): Promise<{ required: boolean; applied: boolean; entry: PlatformSecretEntry }> {
    const actor = this.actor(actorInput);
    if (reason === "max_age" || !(PLATFORM_ROTATION_REASONS as readonly string[]).includes(reason)) throw new PlatformRegistryError("invalid_reason");
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      const required = eventRequiresRotation(current.risk_class, reason);
      const note = async (): Promise<{ required: boolean; applied: boolean; entry: PlatformSecretEntry }> => {
        await this.audit(client, { event: "rotation_event_noted", id: current.platform_secret_id, actor, at: this.now(), from: current.status, to: current.status, reason, changed: [], version: current.version });
        return { required, applied: false, entry: current };
      };
      if (!required || current.status === "not_migrated") return note();
      if (current.status === "rotation_due" && current.rotation_due_reason !== "max_age") return note();
      const next = (await this.change(client, current, { status: "rotation_due", rotation_due_reason: reason }, actor, "rotation_required", { reason })) as PlatformSecretEntry;
      return { required, applied: true, entry: next };
    });
  }

  /** Kalenderen: aktive oppfoeringer hvis rotasjonsfrist er naadd blir `rotation_due(max_age)`. Idempotent. Returnerer id-ene som ble endret. Brukes av et sveip (EV-17/vedlikehold), aldri av en tenant-prosess. */
  async syncRotationStatus(actorInput: PlatformActorInput): Promise<string[]> {
    const actor = this.actor(actorInput);
    const policy = await this.getRotationPolicy();
    return this.tx(async (client) => {
      const rows = await client.query(`SELECT ${COLUMNS} FROM platform_secret_registry WHERE status = 'active' ORDER BY platform_secret_id FOR UPDATE`);
      const changed: string[] = [];
      for (const row of rows.rows) {
        const entry = toEntry(row as Record<string, unknown>);
        if (!assessRotation(entry, this.now(), policy).due) continue;
        const next = await this.change(client, entry, { status: "rotation_due", rotation_due_reason: "max_age" }, actor, "rotation_required", { reason: "max_age" });
        if (next !== null) changed.push(next.platform_secret_id);
      }
      return changed;
    });
  }

  /** Konfigurerbar rotasjonstabell: kan KUN stramme (aldri over planens 365/180/90/30). Samme verdi = ingen endring. Revidert. */
  async setRotationPolicy(riskClass: CalendarRiskClass, days: number, actorInput: PlatformActorInput): Promise<void> {
    const actor = this.actor(actorInput);
    if (!(riskClass in PLAN_MAX_AGE_DAYS) || typeof days !== "number" || !Number.isInteger(days) || days < 1) throw new PlatformRegistryError("invalid_policy");
    if (days > PLAN_MAX_AGE_DAYS[riskClass]) throw new PlatformRegistryError("policy_above_plan_ceiling");
    await this.tx(async (client) => {
      const cur = await client.query("SELECT max_age_days FROM platform_rotation_policy WHERE risk_class = $1 FOR UPDATE", [riskClass]);
      if (cur.rowCount === 0) throw new PlatformRegistryError("invalid_policy");
      if ((cur.rows[0] as { max_age_days: number }).max_age_days === days) return;
      const at = this.now();
      await client.query("UPDATE platform_rotation_policy SET max_age_days = $2, updated_at = $3, updated_by = $4 WHERE risk_class = $1", [riskClass, days, at, actor.label]);
      await this.audit(client, { event: "rotation_policy_changed", id: null, actor, at, reason: `class_${riskClass.toLowerCase()}`, changed: ["max_age_days"] });
    });
  }

  /** Avvikler en oppfoering (irreversibelt: samme id gir `entry_retired`; registrer en NY oppfoering med ny id for aa gjeninnfoere, den kan gjenbruke vault-referansen). Aarsak fra en lukket liste. */
  async retire(id: string, actorInput: PlatformActorInput, reason: RetireReason): Promise<PlatformSecretEntry> {
    const actor = this.actor(actorInput);
    if (!(RETIRE_REASONS as readonly string[]).includes(reason)) throw new PlatformRegistryError("invalid_reason");
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status === "retired") throw new PlatformRegistryError("entry_retired");
      return (await this.change(client, current, { status: "retired", rotation_due_reason: null, retired_at: this.now() }, actor, "retired", { reason })) as PlatformSecretEntry;
    });
  }

  // ------------------------------------------------------------------------------------------------------------------------------ bruk

  /** Registrerer at `service` brukte hemmeligheten (stale-deteksjon). Kun levende oppfoeringer og kun tillatte tjenester. Samme (hemmelighet, tjeneste) innen intervallet coalesces (`recorded: false`). */
  async recordUse(id: string, service: string, actorInput: PlatformActorInput): Promise<{ recorded: boolean; entry: PlatformSecretEntry }> {
    const actor = this.actor(actorInput);
    if (!isAuditableServiceName(service)) throw new PlatformRegistryError("validation_failed", { problems: [{ field: "service", code: "invalid_pattern" }] });
    return this.tx(async (client) => {
      const current = await this.lock(client, id);
      if (current.status !== "active" && current.status !== "rotation_due") throw new PlatformRegistryError("not_available");
      if (!current.allowed_services.includes(service)) throw new PlatformRegistryError("service_not_allowed");
      const at = this.now();
      if (current.last_used_at !== null && current.last_used_by_service === service && at.getTime() - current.last_used_at.getTime() < this.usageMinIntervalMs) return { recorded: false, entry: current };
      const next = await this.change(client, current, { last_used_at: at, last_used_by_service: service }, actor, "used", { service });
      // Ingen endring (samme tidsstempel og tjeneste, f.eks. usageMinIntervalMs = 0 i samme ms) er ikke en registrert bruk: ingen versjon, ingen revisjonsrad (B-L5).
      if (next === null) return { recorded: false, entry: current };
      return { recorded: true, entry: next };
    });
  }

  /** Revisjon av en NEKTET bruk (aldri en endring av registeret). Aarsaken er fra den lukkede listen `PLATFORM_DENIAL_REASONS` (alt annet er `validation_failed`). En ukjent id lagres som NULL (ingen avvist id-tekst havner i en FK-kolonne). */
  async recordDenied(id: string, service: string, reasonCode: string, actorInput: PlatformActorInput): Promise<void> {
    const actor = this.actor(actorInput);
    const problems: ValidationProblem[] = [];
    if (!isAuditableServiceName(service)) problems.push({ field: "service", code: "invalid_pattern" });
    if (typeof reasonCode !== "string" || !(PLATFORM_DENIAL_REASONS as readonly string[]).includes(reasonCode)) problems.push({ field: "reason_code", code: "invalid_enum" });
    if (problems.length > 0) throw new PlatformRegistryError("validation_failed", { problems });
    await this.tx(async (client) => {
      const known = typeof id === "string" && PLATFORM_ID_RE.test(id) ? (await client.query("SELECT 1 FROM platform_secret_registry WHERE platform_secret_id = $1", [id])).rowCount !== 0 : false;
      await this.audit(client, { event: "use_denied", id: known ? id : null, actor, at: this.now(), reason: reasonCode, changed: [], service });
    });
  }
}

/** Raden som en registrering (brukes til aa validere en sammenslaatt endring). `rotation_due`/`retired` vises som `not_migrated` (validatoren godtar kun de to ved registrering). */
export function registrationFromEntry(e: PlatformSecretEntry): Record<string, unknown> {
  return {
    platform_secret_id: e.platform_secret_id, environment: e.environment, category: e.category, display_name: e.display_name, purpose: e.purpose, owner_role: e.owner_role, storage: e.storage,
    vault_path: e.vault_path, vault_key: e.vault_key, legacy_ref: e.legacy_ref, allowed_services: e.allowed_services, risk_class: e.risk_class, rotation_policy: e.rotation_policy,
    max_age_days_override: e.max_age_days_override, break_glass_policy: e.break_glass_policy, status: e.status === "active" ? "active" : "not_migrated", last_rotated_at: e.last_rotated_at
  };
}
