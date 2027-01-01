import type pg from "pg";
import type { ChangeKind } from "./change-kind.ts";
import type { DeployUsage, ReleaseStage, SystemSignals } from "./release-gate.ts";
import { computeDeployUsage, decideAdvance, isReviewRef, manifestDigest, releaseEventHash, utcDayStart, type AdvanceDecision, type BudgetEvent, type ConstitutionFact, type EvalFact, type ReleaseClass, type ReleaseEventType, type ReleaseHealth } from "./release-register.ts";

/**
 * WP-EV8 del a: LESE-siden av utgivelsesregisteret (kun SELECT). Runtime-rollen (`jarvis_app`) har bare SELECT, så både api (Evolusjon-senteret) og CLI kan bruke dette. Skrivingen bor i `release-writer.ts`,
 * som IKKE er eksportert av pakkens hovedinngang og som ingen prosess-inngang kan nå (`check:containment`).
 */
export type Queryable = Pick<pg.Pool, "query">;

export interface ReleaseRun {
  readonly release_id: string;
  readonly git_sha: string;
  readonly change_class: ReleaseClass;
  readonly kind: ChangeKind;
  readonly stage: ReleaseStage;
  readonly eval_comparison_id: string | null;
  readonly review_ref: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ReleaseSummary extends ReleaseRun {
  readonly last_event_type: ReleaseEventType | null;
  readonly last_event_at: Date | null;
}

export interface LkgManifest {
  readonly manifest_seq: number;
  readonly release_id: string | null;
  readonly git_sha: string;
  readonly images: Record<string, string>;
  readonly config_hash: string;
  readonly migration_head: string;
  readonly recorded_at: Date;
}

export interface ReleaseHistory {
  readonly rolled_back: boolean;
  readonly latest_health: ReleaseHealth | null;
  readonly canary: { readonly deployed: boolean; readonly healthy_after: boolean };
}

/** Ett lesebilde av registeret, brukt av BÅDE eierens `status` og Evolusjon-senteret (bygges i `apps/api/src/release-view.ts`). Image-id-er er ikke hemmeligheter. */
export interface ReleasePlaneView {
  readonly schema_present: boolean;
  /** Change freeze slik utgivelsesporten ser den nå (systemsignalene og om konstitusjonen er verifisert). */
  readonly freeze: { readonly frozen: boolean; readonly reasons: readonly string[] };
  readonly constitution: ConstitutionFact;
  /** Forbruket i inneværende UTC-time og -døgn; `null` når migrasjon 288 ikke er kjørt. */
  readonly usage: DeployUsage | null;
  readonly lkg: { readonly git_sha: string; readonly recorded_at: Date; readonly images: Readonly<Record<string, string>> } | null;
  readonly chain: ChainState | null;
  readonly releases: readonly ReleaseSummary[];
}

export interface ChainState {
  readonly ok: boolean;
  readonly events: number;
  /** Første ødelagte `seq` (SQL- eller TypeScript-kontrollen), ellers `null`. */
  readonly broken_seq: number | null;
  /** Første manifest uten én nøyaktig kjedehendelse med samme avtrykk, ellers `null`. */
  readonly broken_manifest_seq: number | null;
}

const RUN_COLUMNS = "release_id, git_sha, change_class, kind, stage, eval_comparison_id, review_ref, created_at, updated_at";

/** Migrasjon 288 kjørt? (`to_regclass` svarer NULL uten å kaste når tabellen mangler.) */
export async function releaseSchemaPresent(db: Queryable): Promise<boolean> {
  return (await db.query("SELECT to_regclass('public.release_runs') IS NOT NULL AS present")).rows[0]?.["present"] === true;
}

/** Databasens klokke: den samme som skriver `at` på hendelsene, så budsjettvinduene aldri avhenger av prosessens klokke. */
export async function databaseNow(db: Queryable): Promise<Date> {
  return (await db.query("SELECT clock_timestamp() AS now")).rows[0]!["now"] as Date;
}

export async function getRelease(db: Queryable, releaseId: string, options: { forUpdate?: boolean } = {}): Promise<ReleaseRun | null> {
  const rows = (await db.query(`SELECT ${RUN_COLUMNS} FROM release_runs WHERE release_id = $1${options.forUpdate === true ? " FOR UPDATE" : ""}`, [releaseId])).rows;
  return (rows[0] as ReleaseRun | undefined) ?? null;
}

export async function listReleases(db: Queryable, limit: number): Promise<ReleaseSummary[]> {
  const rows = (await db.query(
    `SELECT r.release_id, r.git_sha, r.change_class, r.kind, r.stage, r.eval_comparison_id, r.review_ref, r.created_at, r.updated_at, e.event_type AS last_event_type, e.at AS last_event_at
       FROM release_runs r
       LEFT JOIN LATERAL (SELECT event_type, at FROM release_events WHERE release_id = r.release_id ORDER BY seq DESC LIMIT 1) e ON true
      ORDER BY r.created_at DESC, r.release_id LIMIT $1`,
    [limit]
  )).rows;
  return rows as ReleaseSummary[];
}

/** Autoriserte trinnskifter og registrerte utrullinger fra og med `since` (budsjettgrunnlaget). */
export async function budgetEvents(db: Queryable, since: Date): Promise<BudgetEvent[]> {
  const rows = (await db.query(
    `SELECT e.seq::int AS seq, e.event_type, e.release_id, e.stage, r.change_class, e.at
       FROM release_events e LEFT JOIN release_runs r ON r.release_id = e.release_id
      WHERE e.event_type IN ('advanced', 'deploy') AND e.at >= $1::timestamptz
      ORDER BY e.seq`,
    [since]
  )).rows;
  return rows as BudgetEvent[];
}

/**
 * Siste kjente gode tilstand: nyeste friske LKG-manifest (skrevet gjennom registeret, dvs. med kjedehendelse) for en ANNEN commit enn `excludeSha`, der samme commit ikke senere har fått en dårlig dom
 * eller en registrert tilbakerulling. `null` = ingen (porten nekter da: `last_known_good_missing`).
 */
export async function currentLkg(db: Queryable, excludeSha: string | null): Promise<LkgManifest | null> {
  const rows = (await db.query(
    `SELECT m.manifest_seq::int AS manifest_seq, m.release_id, m.git_sha, m.images, m.config_hash, m.migration_head, m.recorded_at
       FROM release_manifests m
      WHERE m.lkg AND m.health = 'healthy' AND ($1::text IS NULL OR m.git_sha <> $1)
        AND EXISTS (SELECT 1 FROM release_events w WHERE w.event_type = 'manifest' AND w.evidence::jsonb->>'manifest_seq' = m.manifest_seq::text)
        AND NOT EXISTS (SELECT 1 FROM release_manifests n WHERE n.git_sha = m.git_sha AND n.manifest_seq > m.manifest_seq AND n.health <> 'healthy')
        AND NOT EXISTS (SELECT 1 FROM release_events e JOIN release_runs r ON r.release_id = e.release_id
                         WHERE r.git_sha = m.git_sha AND e.event_type = 'rollback' AND e.at >= m.recorded_at)
      ORDER BY m.manifest_seq DESC LIMIT 1`,
    [excludeSha]
  )).rows;
  return (rows[0] as LkgManifest | undefined) ?? null;
}

/** Utgivelsens historikk slik porten trenger den, lest fra kjeden (rekkefølgen er `seq`, aldri klokker). */
export async function releaseHistory(db: Queryable, releaseId: string): Promise<ReleaseHistory> {
  const row = (await db.query(
    `SELECT EXISTS (SELECT 1 FROM release_events WHERE release_id = $1 AND event_type = 'rollback') AS rolled_back,
            (SELECT max(seq) FROM release_events WHERE release_id = $1 AND event_type = 'deploy' AND stage = 'canary' AND evidence::jsonb->>'authorized' = 'true')::int AS canary_seq,
            (SELECT max(seq) FROM release_events WHERE release_id = $1 AND event_type = 'manifest')::int AS manifest_seq,
            (SELECT evidence::jsonb->>'health' FROM release_events
              WHERE event_type = 'manifest'
                AND (release_id = $1 OR (evidence::jsonb->>'git_sha' = (SELECT git_sha FROM release_runs WHERE release_id = $1) AND evidence::jsonb->>'health' <> 'healthy'))
              ORDER BY seq DESC LIMIT 1) AS latest_health`,
    [releaseId]
  )).rows[0]!;
  const canarySeq = row["canary_seq"] as number | null;
  const manifestSeq = row["manifest_seq"] as number | null;
  const latest = row["latest_health"] as ReleaseHealth | null;
  return {
    rolled_back: row["rolled_back"] === true,
    latest_health: latest,
    canary: { deployed: canarySeq !== null, healthy_after: canarySeq !== null && manifestSeq !== null && manifestSeq > canarySeq && latest === "healthy" }
  };
}

/**
 * Hvorfor en grunnlinje (manifest uten utgivelse) ikke kan merke commiten som LKG, eller null: en tilbakerullet utgivelse (commiten må gjennom en ny utgivelse til `full`), eller en uprøvd kandidat (en
 * utgivelse som ikke står i `full`). Uten dette kunne reglene for `--release` omgås ved å utelate flagget.
 */
export async function baselineLkgBlock(db: Queryable, gitSha: string): Promise<"lkg_sha_rolled_back" | "lkg_sha_has_open_release" | null> {
  const rows = (await db.query(
    `SELECT r.stage, EXISTS (SELECT 1 FROM release_events e WHERE e.release_id = r.release_id AND e.event_type = 'rollback') AS rolled_back FROM release_runs r WHERE r.git_sha = $1`,
    [gitSha]
  )).rows;
  if (rows.some((r) => r["rolled_back"] !== false)) return "lkg_sha_rolled_back";
  return rows.some((r) => r["stage"] !== "full") ? "lkg_sha_has_open_release" : null;
}

/** Brukes eval-sammenligningen allerede av en ANNEN utgivelse? */
export async function evalUsedByOther(db: Queryable, comparisonId: string, releaseId: string): Promise<boolean> {
  return (await db.query("SELECT 1 FROM release_runs WHERE eval_comparison_id = $1 AND release_id <> $2 LIMIT 1", [comparisonId, releaseId])).rows.length > 0;
}

interface ChainRow { seq: number; release_id: string | null; event_type: string; stage: string | null; actor: string; evidence: string; at_text: string; prev_hash: string; entry_hash: string }

/**
 * Kjeden verifiseres to veier (SQL-funksjonen og en uavhengig TypeScript-beregning), og hvert manifest må ha nøyaktig én kjedehendelse med samme avtrykk. Et ødelagt register stanser alle trinnskifter (fail-closed).
 */
export async function verifyReleaseChain(db: Queryable): Promise<ChainState> {
  const sqlBroken = (await db.query("SELECT release_events_verify()::int AS broken")).rows[0]!["broken"] as number | null;
  const rows = (await db.query(
    `SELECT seq::int AS seq, release_id, event_type, stage, actor, evidence, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text, prev_hash, entry_hash
       FROM release_events ORDER BY seq`
  )).rows as ChainRow[];
  let previous = "0".repeat(64);
  let tsBroken: number | null = null;
  rows.forEach((row, index) => {
    if (tsBroken === null && (row.seq !== index + 1 || row.prev_hash !== previous || row.entry_hash !== releaseEventHash(row))) tsBroken = row.seq;
    previous = row.entry_hash;
  });
  const manifests = (await db.query("SELECT manifest_seq::int AS manifest_seq, release_id, git_sha, images, config_hash, migration_head, health, lkg FROM release_manifests ORDER BY manifest_seq")).rows as Array<{
    manifest_seq: number; release_id: string | null; git_sha: string; images: Record<string, string>; config_hash: string; migration_head: string; health: ReleaseHealth; lkg: boolean;
  }>;
  const entries = rows.filter((r) => r.event_type === "manifest").map((r) => ({ release_id: r.release_id, evidence: JSON.parse(r.evidence) as { manifest_seq?: unknown; manifest_digest?: unknown } }));
  let brokenManifest: number | null = null;
  for (const m of manifests) {
    const matches = entries.filter((e) => e.evidence.manifest_seq === m.manifest_seq);
    if (matches.length !== 1 || matches[0]!.evidence.manifest_digest !== manifestDigest(m) || matches[0]!.release_id !== m.release_id) {
      brokenManifest = m.manifest_seq;
      break;
    }
  }
  // Og motsatt vei: hver manifesthendelse må ha sin rad. En slettet rad (f.eks. en usunn dom) ville ellers gjort en dårlig commit til kandidat for LKG igjen.
  if (brokenManifest === null) {
    const orphan = entries.find((e) => !manifests.some((m) => m.manifest_seq === e.evidence.manifest_seq));
    if (orphan !== undefined) brokenManifest = typeof orphan.evidence.manifest_seq === "number" ? orphan.evidence.manifest_seq : -1;
  }
  const broken = sqlBroken ?? tsBroken;
  return { ok: broken === null && brokenManifest === null, events: rows.length, broken_seq: broken, broken_manifest_seq: brokenManifest };
}

/** Det portene UTENFOR registeret har målt og verifisert (kalleren samler inn; ingenting herfra er en innsendt boolean). */
export interface AdvanceInput {
  readonly signals: SystemSignals;
  readonly constitution: ConstitutionFact;
  /** Eval-evidensen for DENNE kandidaten, allerede avledet av eval-laben (bundet sammenligning eller den oppgitte). */
  readonly evals: EvalFact;
  /** Attestert review-referanse oppgitt nå; utelatt/`null` = den som allerede er bundet (om noen). */
  readonly review_ref: string | null;
}

export interface AdvanceAssessment {
  readonly decision: AdvanceDecision;
  readonly usage: DeployUsage;
  readonly lkg: LkgManifest | null;
  readonly chain: ChainState;
  /** Det som bindes til utgivelsen hvis trinnskiftet tillates. */
  readonly eval_comparison_id: string | null;
  readonly review_ref: string | null;
}

/**
 * Vurderer ett trinnskifte mot registeret slik det står NÅ (budsjett, LKG, historikk og kjede leses på den gitte forbindelsen). Brukes både av tørrkjøringen og av skriveren inne i den låste transaksjonen, så de to
 * aldri kan bli uenige. Skriver ingenting.
 */
export async function assessAdvance(db: Queryable, run: ReleaseRun, input: AdvanceInput): Promise<AdvanceAssessment> {
  const now = await databaseNow(db);
  const usage = computeDeployUsage(await budgetEvents(db, utcDayStart(now)), now);
  const lkg = await currentLkg(db, run.git_sha);
  const history = await releaseHistory(db, run.release_id);
  const chain = await verifyReleaseChain(db);
  let evals = input.evals;
  if (evals.ok && run.eval_comparison_id !== null && evals.comparison_id !== run.eval_comparison_id) evals = { ok: false, code: "eval_mismatch" };
  else if (evals.ok && (await evalUsedByOther(db, evals.comparison_id, run.release_id))) evals = { ok: false, code: "eval_already_used" };
  const given = input.review_ref;
  const extra: string[] = [];
  if (given !== null && !isReviewRef(given)) extra.push("review_ref_invalid");
  else if (given !== null && run.review_ref !== null && given !== run.review_ref) extra.push("review_ref_mismatch");
  const review = run.review_ref ?? (given !== null && extra.length === 0 ? given : null);
  const decision = decideAdvance({
    change_class: run.change_class, kind: run.kind, stage: run.stage, signals: input.signals, constitution: input.constitution, usage, lkg_stored: lkg !== null, evals,
    review_attested: review !== null, rolled_back: history.rolled_back, latest_health: history.latest_health, canary: history.canary
  });
  // Et ødelagt register er ingen kilde for noe: ingen trinnskifter før eieren har sett på det.
  if (!chain.ok) extra.push("register_chain_broken");
  const reasons = [...decision.reasons, ...extra];
  return {
    decision: { ...decision, allowed: reasons.length === 0, reasons },
    usage,
    lkg,
    chain,
    eval_comparison_id: evals.ok ? evals.comparison_id : run.eval_comparison_id,
    review_ref: review
  };
}
