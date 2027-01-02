import type pg from "pg";
import type { OutcomeDecisionRecord, OutcomeExperimentRecord, OutcomeLedgerReader, OutcomeLedgerRow, OutcomeObservationRecord, OutcomeAssessment, OutcomeActionRecord } from "@jarvis/contracts";
import { ExperimentRegistryService, GrowthService, type Provenance } from "@jarvis/growth";

export { seedTenants, startH0Db as startEv11Db, type H0Db } from "./h0-db.ts";

/**
 * WP-EV11: felles hjelpere for DB-testene av første produsent (vekst-eksperimenter -> utfallslageret) og flyten gjennom den ekte sammensetningen. Alt går mot en EKTE Postgres som `jarvis_app`-avledet rolle (RLS gjelder); superbrukeren brukes bare til å SÅ tenanter,
 * observere (omgår RLS) og tukle. Vekstradene lages med de EKTE tjenestene (`GrowthService`, `ExperimentRegistryService`): produsenten leser nøyaktig det de skriver.
 *
 * Datoer (F-A4): en observasjon beskriver aldri tid som ikke har vært, så planens vindu ligger i FORTIDEN (standard 10 døgn bakover fra dagens dato, UTC, når testen kjører: ingen tidsbombe). For at lageret likevel skal kunne kalle eksperimentet forhåndsregistrert
 * (registreringen må ligge strengt før første måledag) settes plan og varianter bakover i tid etter oppsettet: vekstregisteret stempler med databaseklokka, og det er bare dette ene steget som flytter tidsstempler (superbrukeren, utenom tjenestene).
 */
export interface GrowthServices {
  readonly growth: GrowthService;
  readonly registry: ExperimentRegistryService;
  /** Superbruker-pool: brukes kun til å flytte registreringstidspunktet bakover (se over). */
  readonly admin: pg.Pool;
}

export const growthServices = (appPool: pg.Pool, adminPool: pg.Pool): GrowthServices => ({ growth: new GrowthService(appPool), registry: new ExperimentRegistryService(appPool), admin: adminPool });

export const OWNER_PERSON = "person-ev11-owner";

/** En tenant uten person/tilhørighet (vekst- og lagerradene har ingen FK til personer): `business` er den eneste arten sveipet teller. */
export async function addTenant(admin: pg.Pool, tenantId: string, kind: "business" | "person" = "business"): Promise<string> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2)", [tenantId, kind]);
  return tenantId;
}

export const ownerProvenance = (tag: string): Provenance => ({ source: "owner", actor_person_id: OWNER_PERSON, task_id: `task-ev11-${tag}`, session_id: `sess-ev11-${tag}` });

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` (UTC) for dagens dato pluss `days` (negativt = bakover). */
export const dayFromToday = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);

export const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export interface SeedArm {
  readonly impressions: number;
  readonly clicks: number;
  readonly conversions?: number;
  readonly spend_ore?: number;
  readonly revenue_ore?: number;
}

export type SeedMetric = "ctr" | "cvr" | "cpc" | "cpa" | "roas";
export type SeedSourceType = "manual" | "csv_import" | "provider_sync" | "derived_from_campaign";
export type SeedVariantKind = "creative" | "keyword" | "bid" | "budget" | "audience" | "landing_page" | "other";

export interface SeedTreatment {
  readonly key: string;
  readonly arm: SeedArm;
  readonly kind?: SeedVariantKind;
}

export type SeedDecision = { readonly by: "rule" } | { readonly by: "owner"; readonly verdict: "winner" | "no_winner" | "inconclusive" | "abandoned"; readonly winner?: string };

export interface SeedOptions {
  /** Entydig per eksperiment i en test (inngår i proveniens og i fritekstmarkøren). */
  readonly tag: string;
  /** Rommet vekstradene settes inn i (standard `business`: det eneste produsenten leser). */
  readonly space?: "business" | "project" | "personal";
  readonly metric?: SeedMetric;
  readonly control: SeedArm;
  readonly treatments: readonly SeedTreatment[];
  /** Kilden til ALLE observasjonsradene (standard `provider_sync` = maskinkilde). */
  readonly source_type?: SeedSourceType;
  readonly min_impressions?: number;
  /** Planens konfidensnivå (vekstregisteret godtar 0,8 til 0,999; standard 0,95) og praktiske terskel `min_effect_pct` (standard 5): bestemmer vekstens EGET verdikt, som lageret aldri skal motsi (F-A2). */
  readonly confidence_level?: number;
  readonly min_effect_pct?: number;
  /** Dager fra i dag til vinduet starter (standard -10: hele vinduet ligger i fortiden; et vindu som ikke har startet gir ingen observasjon, projektoren hopper det over som `window_unusable`). */
  readonly start_in_days?: number;
  /** Døgn FØR vinduet starter at plan og varianter står registrert (standard 2 = forhåndsregistrert). `null` lar registreringen stå på tidspunktet den faktisk skjedde, altså etter at vinduet startet (ikke forhåndsregistrert). */
  readonly registered_days_before_window?: number | null;
  /** `undefined` = regelen avgjør; `null` = ingen avgjørelse føres. */
  readonly decide?: SeedDecision | null;
  /** Fritekstmarkør som plantes i navn, hypotese, etikett og begrunnelse (lageret skal aldri bære den). */
  readonly marker?: string;
}

export interface Seeded {
  readonly experiment_id: string;
  /** Variantnøkkel -> variant-id (inkl. `control`). */
  readonly variants: Readonly<Record<string, string>>;
  readonly outcome_id: string | null;
  readonly verdict: string | null;
  /** Vekstregisterets status etter avgjørelsen (`running`, `concluded`, `abandoned`). */
  readonly status: string;
  readonly window_start: string;
}

const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`test_fixture_missing:${what}`);
  return value;
};

const split = (value: number | undefined): readonly [number, number] => {
  const v = value ?? 0;
  const second = Math.floor(v / 2);
  return [v - second, second];
};

/** Setter opp ett vekst-eksperiment (plan, varianter, to måledager per variant) og avgjør det. Summene over vinduet er NØYAKTIG tallene i `arm`. */
export async function seedExperiment(services: GrowthServices, tenant: string, options: SeedOptions): Promise<Seeded> {
  const { growth, registry } = services;
  const prov = ownerProvenance(options.tag);
  const marker = options.marker ?? `merke-${options.tag}`;
  const space = options.space ?? "business";
  const experiment = await growth.createExperiment(tenant, space, { name: `Eksperiment ${marker}`, hypothesis: `Hypotese ${marker}` });
  const id = experiment.experiment_id;
  await growth.setExperimentStatus(tenant, space, id, "running");
  const start = dayFromToday(options.start_in_days ?? -10);
  await registry.setPlan(
    tenant, space, id,
    {
      primary_metric: options.metric ?? "ctr", window_start: start, window_end: addDays(start, 6), min_impressions_per_variant: options.min_impressions ?? 1000,
      ...(options.confidence_level === undefined ? {} : { confidence_level: options.confidence_level }), ...(options.min_effect_pct === undefined ? {} : { min_effect_pct: options.min_effect_pct })
    },
    prov
  );
  const variants: Record<string, string> = {};
  variants["control"] = (await registry.addVariant(tenant, space, id, { variant_key: "control", label: `Kontroll ${marker}`, variant_kind: "creative", is_control: true, status: "live" }, prov)).variant_id;
  for (const t of options.treatments) {
    variants[t.key] = (await registry.addVariant(tenant, space, id, { variant_key: t.key, label: `Variant ${t.key} ${marker}`, variant_kind: t.kind ?? "creative", status: "live" }, prov)).variant_id;
  }
  const days = [addDays(start, 1), addDays(start, 2)] as const;
  const arms: ReadonlyArray<readonly [string, SeedArm]> = [["control", options.control], ...options.treatments.map((t): readonly [string, SeedArm] => [t.key, t.arm])];
  for (const [key, arm] of arms) {
    const parts = { impressions: split(arm.impressions), clicks: split(arm.clicks), conversions: split(arm.conversions), spend_ore: split(arm.spend_ore), revenue_ore: split(arm.revenue_ore) };
    for (const index of [0, 1] as const) {
      await registry.recordObservation(
        tenant, space, must(variants[key], key),
        {
          observed_on: days[index], impressions: parts.impressions[index], clicks: parts.clicks[index], conversions: parts.conversions[index], spend_ore: parts.spend_ore[index], revenue_ore: parts.revenue_ore[index],
          source_type: options.source_type ?? "provider_sync"
        },
        prov
      );
    }
  }
  const lead = options.registered_days_before_window === undefined ? 2 : options.registered_days_before_window;
  if (lead !== null) {
    const registeredAt = `${addDays(start, -lead)}T00:00:00Z`;
    await services.admin.query("UPDATE marketing_experiment_plans SET updated_at = $3 WHERE tenant_id = $1 AND experiment_id = $2", [tenant, id, registeredAt]);
    await services.admin.query("UPDATE marketing_experiment_variants SET created_at = $3 WHERE tenant_id = $1 AND experiment_id = $2", [tenant, id, registeredAt]);
  }
  const decide = options.decide === undefined ? ({ by: "rule" } as const) : options.decide;
  let outcomeId: string | null = null;
  let verdict: string | null = null;
  let status = "running";
  if (decide !== null) {
    const rationale = `Begrunnelse ${marker}`;
    const result =
      decide.by === "rule"
        ? await registry.recordOutcome(tenant, space, id, { decided_by: "rule", rationale }, prov)
        : await registry.recordOutcome(tenant, space, id, { decided_by: "owner", verdict: decide.verdict, rationale, ...(decide.winner === undefined ? {} : { winner_variant_id: must(variants[decide.winner], decide.winner) }) }, prov);
    outcomeId = result.outcome.outcome_id;
    verdict = result.outcome.verdict;
    status = result.experiment.status;
  }
  return { experiment_id: id, variants, outcome_id: outcomeId, verdict, status, window_start: start };
}

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lageret sett utenfra: rader via lese-porten, tellinger og tekst via superbrukeren (omgår RLS)
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface LedgerView {
  readonly experiments: OutcomeExperimentRecord[];
  readonly decisions: OutcomeDecisionRecord[];
  readonly actions: OutcomeActionRecord[];
  readonly observations: Array<{ readonly record: OutcomeObservationRecord; readonly assessment: OutcomeAssessment }>;
}

/** Leser ALLE rader i ett (tenant, rom) gjennom lese-porten (markørsider). */
export async function readLedger(reader: OutcomeLedgerReader, tenant: string, space: "business" | "personal" | "project" | "home" | "shared" = "business"): Promise<LedgerView> {
  const view: LedgerView = { experiments: [], decisions: [], actions: [], observations: [] };
  let cursor: { recorded_at: string; id: string } | null = null;
  for (let page = 0; page < 200; page += 1) {
    const result: { rows: readonly OutcomeLedgerRow[]; next: { recorded_at: string; id: string } | null } = await reader.listByCursor({ tenant_id: tenant, memory_space_id: space }, cursor, 500);
    if (result.rows.length === 0 || result.next === null) break;
    for (const row of result.rows) {
      if (row.table === "outcome_ledger_experiments") view.experiments.push(row.record);
      else if (row.table === "outcome_ledger_decisions") view.decisions.push(row.record);
      else if (row.table === "outcome_ledger_actions") view.actions.push(row.record);
      else view.observations.push({ record: row.record, assessment: row.assessment });
    }
    cursor = result.next;
  }
  return view;
}

export interface LedgerRowCounts {
  readonly experiments: number;
  readonly decisions: number;
  readonly actions: number;
  readonly observations: number;
}

const countOf = async (admin: pg.Pool, table: string, tenant: string): Promise<number> => Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0]?.n ?? 0);

/** Radantall per tabell for en tenant, sett med superbrukeren (omgår RLS): beviser at noe IKKE ble skrevet. */
export async function ledgerRowCounts(admin: pg.Pool, tenant: string): Promise<LedgerRowCounts> {
  return {
    experiments: await countOf(admin, "outcome_ledger_experiments", tenant),
    decisions: await countOf(admin, "outcome_ledger_decisions", tenant),
    actions: await countOf(admin, "outcome_ledger_actions", tenant),
    observations: await countOf(admin, "outcome_ledger_observations", tenant)
  };
}

/** Hva en klonet observasjon skal avvike i fra originalen (alt annet er likt). */
export interface ObservationCloneOverrides {
  readonly actor?: string;
  readonly kind?: string;
  readonly key?: string;
  readonly metricKind?: string;
  readonly spread?: number;
  readonly startShiftDays?: number;
}

/**
 * En rå klone av en eksisterende observasjon utenom skriveporten (superbrukeren omgår RLS og skriveveien; databasens vakter gjelder fortsatt), der NØYAKTIG de oppgitte feltene avviker. Brukes til å bevise at projektoren aldri velger en rad som en
 * erstatning ikke kan peke på (F-A7: samme skriver, målekilde-type, metrikknøkkel, metrikkslag og vindusstart).
 */
export async function cloneObservationRow(admin: pg.Pool, sourceId: string, cloneId: string, idempotencyKey: string, measurementSourceId: string, over: ObservationCloneOverrides): Promise<void> {
  await admin.query(
    `INSERT INTO outcome_ledger_observations (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, experiment_id, arm_key, metric_key, metric_kind,
       treatment_n, treatment_value, treatment_spread, control_n, control_value, control_spread, window_start, window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence)
     SELECT $2::text, tenant_id, memory_space_id, COALESCE($3::text, actor_person_id), source, task_id, session_id, $4::text, content_digest, decision_id, experiment_id, arm_key, COALESCE($5::text, metric_key), COALESCE($6::text, metric_kind),
       treatment_n, treatment_value, COALESCE($7::float8, treatment_spread), control_n, control_value, COALESCE($7::float8, control_spread), window_start + (COALESCE($8::int, 0) * interval '1 day'), window_end, COALESCE($9::text, measurement_source_kind), $10::text,
       source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence
     FROM outcome_ledger_observations WHERE id = $1`,
    [sourceId, cloneId, over.actor ?? null, idempotencyKey, over.key ?? null, over.metricKind ?? null, over.spread ?? null, over.startShiftDays ?? null, over.kind ?? null, measurementSourceId]
  );
}

/** Rader i hele lageret uavhengig av tenant (superbruker): «ingenting skrevet noe sted». */
export async function ledgerTotalRows(admin: pg.Pool): Promise<number> {
  const sql = "SELECT (SELECT count(*) FROM outcome_ledger_experiments) + (SELECT count(*) FROM outcome_ledger_decisions) + (SELECT count(*) FROM outcome_ledger_actions) + (SELECT count(*) FROM outcome_ledger_observations) AS n";
  return Number((await admin.query<{ n: string }>(sql)).rows[0]?.n ?? 0);
}

/** ALL tekst i en tenants ledger-rader (hver rad som JSON, alle kolonner): for å bevise at en fritekstmarkør aldri havner i lageret. */
export async function ledgerText(admin: pg.Pool, tenant: string): Promise<string> {
  const parts: string[] = [];
  for (const table of ["outcome_ledger_experiments", "outcome_ledger_decisions", "outcome_ledger_actions", "outcome_ledger_observations"]) {
    parts.push(...(await admin.query<{ t: string }>(`SELECT row_to_json(x)::text AS t FROM ${table} x WHERE tenant_id = $1 ORDER BY id`, [tenant])).rows.map((r) => r.t));
  }
  return parts.join("\n");
}

/** Superbruker: ta fra eller gi app-rollen lesetilgang til observasjonene, for å bevise at en lesing av utfall som feiler håndteres (kalleren må gi den tilbake). */
export async function setObservationSelect(admin: pg.Pool, allowed: boolean): Promise<void> {
  await admin.query(allowed ? "GRANT SELECT ON outcome_ledger_observations TO jarvis_app" : "REVOKE SELECT ON outcome_ledger_observations FROM jarvis_app");
}

/** Rommene en tenant har ledger-rader i (alle fire tabellene, superbruker). */
export async function ledgerSpaces(admin: pg.Pool, tenant: string): Promise<string[]> {
  const spaces = new Set<string>();
  for (const table of ["outcome_ledger_experiments", "outcome_ledger_decisions", "outcome_ledger_actions", "outcome_ledger_observations"]) {
    for (const row of (await admin.query<{ memory_space_id: string }>(`SELECT DISTINCT memory_space_id FROM ${table} WHERE tenant_id = $1`, [tenant])).rows) spaces.add(row.memory_space_id);
  }
  return [...spaces].sort();
}

/** Hvilke tenanter og rom har ledger-rader med disse subjekt-id-ene (superbruker)? Beviser at en tenants varianter aldri havner hos en annen. */
export async function ledgerOwnersOfSubjects(admin: pg.Pool, subjectIds: readonly string[]): Promise<Array<{ tenant_id: string; memory_space_id: string }>> {
  return (await admin.query<{ tenant_id: string; memory_space_id: string }>("SELECT DISTINCT tenant_id, memory_space_id FROM outcome_ledger_decisions WHERE subject_id = ANY($1::text[]) ORDER BY 1, 2", [subjectIds])).rows;
}

/** Fingeravtrykk av en tenants vekstrader (alle fem tabeller, hele radtekster): produsenten skal aldri skrive tilbake til vekst-tabellene. */
export async function growthDigest(admin: pg.Pool, tenant: string): Promise<string> {
  const tables = ["marketing_experiments", "marketing_experiment_plans", "marketing_experiment_variants", "marketing_experiment_observations", "marketing_experiment_outcomes"];
  const out: string[] = [];
  for (const table of tables) {
    const row = (await admin.query<{ d: string; n: string }>(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS d, count(*)::text AS n FROM ${table} x WHERE tenant_id = $1`, [tenant])).rows[0];
    out.push(`${table}:${row?.n ?? "0"}:${row?.d ?? ""}`);
  }
  return out.join("\n");
}
