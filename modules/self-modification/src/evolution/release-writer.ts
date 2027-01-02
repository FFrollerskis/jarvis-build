import type pg from "pg";
import type { JsonValue } from "@jarvis/contracts";
import {
  ROLLBACK_REASONS, earlierReleaseProblems, evidenceText, isDeployAuthorized, isGitSha, manifestDigest, manifestProblems,
  type ManifestContent, type PlanDecision, type ReleaseHealth
} from "./release-register.ts";
import { isChangeKind } from "./change-kind.ts";
import type { ReleaseStage } from "./release-gate.ts";
import {
  abandonBlock, assessAdvance, assessDeploy, assessManifest, earlierReleases, getRelease, releaseHistory,
  type AdvanceAssessment, type AdvanceInput, type DeployAssessment, type DeployInput
} from "./release-store.ts";

/**
 * WP-EV8 del a: SKRIVE-siden av utgivelsesregisteret. Kun eierens CLI (`apps/api/src/release-cli.ts`) bruker den, med admin-pool (runtime-rollen har bare SELECT i databasen). Bevisst IKKE eksportert av pakkens
 * hovedinngang (egen `./release-writer`-inngang), og `check:containment` nekter api, worker og alle andre kilder å nå den. Ingenting her utfører, deployer eller ruller tilbake: det registreres kun.
 *
 * Hver skriving tar én rådgivende lås for HELE registeret før den leser noe: budsjettsjekken og innsettingen skjer dermed serielt (to samtidige trinnskifter kan aldri begge få den siste plassen i budsjettet).
 */
export interface ReleaseActor {
  readonly person_id: string;
  readonly tenant_id: string;
  readonly session_id: string;
}

export type WriteRefusal = { readonly ok: false; readonly reasons: string[] };

const REGISTER_LOCK = "jarvis_release_register";

async function inRegister<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [REGISTER_LOCK]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function appendEvent(
  client: pg.PoolClient, actor: ReleaseActor,
  event: { release_id: string | null; event_type: string; stage: ReleaseStage | null; evidence: Record<string, JsonValue> }
): Promise<number> {
  // Alle handlinger merkes med person, tenant, økt og kilde (regel 4); tabellene er globale, så merkene står i evidensen.
  const evidence = evidenceText({ ...event.evidence, tenant_id: actor.tenant_id, session_id: actor.session_id, source: "release_cli" });
  const inserted = await client.query(
    "INSERT INTO release_events (release_id, event_type, stage, actor, evidence) VALUES ($1, $2, $3, $4, $5) RETURNING seq::int AS seq",
    [event.release_id, event.event_type, event.stage, `person:${actor.person_id}`, evidence]
  );
  return inserted.rows[0]!["seq"] as number;
}

/** Kun lukkede verdier lagres for et avslått forslag (ukjent verdi blir `ukjent`): loggen er uforanderlig og får aldri fritekst. */
function refusedPlanEvidence(plan: { git_sha: string; change_class: string; kind: string; reasons: string[] }): Record<string, JsonValue> {
  return {
    action: "plan",
    git_sha: isGitSha(plan.git_sha) ? plan.git_sha : "ukjent",
    change_class: ["E0", "E1", "E2", "E3"].includes(plan.change_class) ? plan.change_class : "ukjent",
    kind: isChangeKind(plan.kind) ? plan.kind : "ukjent",
    reasons: plan.reasons.filter((r) => /^[a-z0-9_]{1,64}$/.test(r))
  };
}

export type PlanResult = { readonly ok: true; readonly release_id: string } | WriteRefusal;

/**
 * Ny utgivelse i `shadow` (kun et godkjent `decidePlan`-resultat kan skrives). Registerets egne krav (ingen annen åpen utgivelse av commiten, aldri lavere klasse enn en tidligere) vurderes INNE i låsen; et
 * avslag står i kjeden.
 */
export async function writePlan(pool: pg.Pool, actor: ReleaseActor, plan: Extract<PlanDecision, { ok: true }>): Promise<PlanResult> {
  return inRegister(pool, async (client): Promise<PlanResult> => {
    const reasons = earlierReleaseProblems(await earlierReleases(client, plan.git_sha), plan.change_class);
    if (reasons.length > 0) {
      await appendEvent(client, actor, { release_id: null, event_type: "refused", stage: null, evidence: refusedPlanEvidence({ git_sha: plan.git_sha, change_class: plan.change_class, kind: plan.kind, reasons }) });
      return { ok: false, reasons };
    }
    const run = await client.query("INSERT INTO release_runs (git_sha, change_class, kind) VALUES ($1, $2, $3) RETURNING release_id", [plan.git_sha, plan.change_class, plan.kind]);
    const release_id = run.rows[0]!["release_id"] as string;
    await appendEvent(client, actor, { release_id, event_type: "planned", stage: "shadow", evidence: { git_sha: plan.git_sha, change_class: plan.change_class, kind: plan.kind, needs_canary: plan.needs_canary } });
    return { ok: true, release_id };
  });
}

/** Et avslått forslag fra den rene regelen (f.eks. E3 eller under typens gulv) står i kjeden, uten at det finnes en utgivelse. */
export async function writeRefusedPlan(pool: pg.Pool, actor: ReleaseActor, plan: { git_sha: string; change_class: string; kind: string; reasons: string[] }): Promise<void> {
  await inRegister(pool, async (client) => {
    await appendEvent(client, actor, { release_id: null, event_type: "refused", stage: null, evidence: refusedPlanEvidence(plan) });
  });
}

export type AdvanceResult =
  | { readonly ok: true; readonly assessment: AdvanceAssessment }
  | (WriteRefusal & { readonly assessment?: AdvanceAssessment });

/** Ett trinnskifte: vurderes på nytt INNE i den låste transaksjonen; avslag skrives i kjeden, og kun et tillatt skifte endrer trinnet. */
export async function writeAdvance(pool: pg.Pool, actor: ReleaseActor, releaseId: string, input: AdvanceInput): Promise<AdvanceResult> {
  return inRegister(pool, async (client): Promise<AdvanceResult> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    const assessment = await assessAdvance(client, run, input);
    const { decision } = assessment;
    const evidence: Record<string, JsonValue> = {
      action: "advance", git_sha: run.git_sha, change_class: run.change_class, kind: run.kind, from: decision.from, to: decision.target, requested: input.expected_to, needs_canary: decision.needs_canary,
      eval_comparison_id: input.evals.ok ? input.evals.comparison_id : run.eval_comparison_id, review_attested: assessment.review_ref,
      constitution: input.constitution.verified ? { version: input.constitution.version, digest: input.constitution.digest } : { unverified: input.constitution.code },
      usage: { ...assessment.usage }, lkg_git_sha: assessment.lkg?.git_sha ?? null,
      signals: { kill_switch_active: input.signals.kill_switch_active, incident_open: input.signals.incident_open, observability_ok: input.signals.observability_ok, slo_breaches: input.signals.slo_breaches }
    };
    if (!decision.allowed || decision.target === null) {
      await appendEvent(client, actor, { release_id: releaseId, event_type: "refused", stage: decision.target, evidence: { ...evidence, reasons: decision.reasons } });
      return { ok: false, reasons: decision.reasons, assessment };
    }
    // Hendelsen FØRST: databasens trinnmaskin krever en `advanced`-hendelse i samme transaksjon før trinnet kan skiftes.
    await appendEvent(client, actor, { release_id: releaseId, event_type: "advanced", stage: decision.target, evidence });
    await client.query(
      "UPDATE release_runs SET stage = $2, eval_comparison_id = coalesce(eval_comparison_id, $3), review_ref = coalesce(review_ref, $4) WHERE release_id = $1",
      [releaseId, decision.target, assessment.eval_comparison_id, assessment.review_ref]
    );
    return { ok: true, assessment };
  });
}

/**
 * Registrerer at en utrulling ER gjort (eier-attestert; utføreren som måler den kommer i del b). `authorized` sier om registeret hadde gått inn i nettopp dette trinnet på en levende utgivelse; en utrulling registeret
 * ikke hadde autorisert, registreres likevel (sannheten skal stå i loggen og teller i budsjettet), men kan aldri brukes som canary-evidens eller som grunnlag for LKG.
 */
export async function writeDeploy(pool: pg.Pool, actor: ReleaseActor, releaseId: string, stage: ReleaseStage): Promise<{ ok: true; authorized: boolean } | WriteRefusal> {
  if (stage === "shadow") return { ok: false, reasons: ["deploy_stage_invalid"] };
  return inRegister(pool, async (client): Promise<{ ok: true; authorized: boolean } | WriteRefusal> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    const authorized = isDeployAuthorized(run.stage, stage, await releaseHistory(client, releaseId));
    await appendEvent(client, actor, { release_id: releaseId, event_type: "deploy", stage, evidence: { git_sha: run.git_sha, authorized } });
    return { ok: true, authorized };
  });
}

export type GatedDeployResult = { readonly ok: true; readonly assessment: DeployAssessment } | (WriteRefusal & { readonly assessment?: DeployAssessment });

/**
 * Utførerens port (del b, `record deploy --gated`): utrullingen vurderes (`assessDeploy`: trinn, frys, konstitusjon, budsjett, eval, review, helse, LKG og kjede) INNE i den låste transaksjonen og registreres KUN når den
 * tillates, slik at to samtidige kjøringer aldri begge kan ta den siste plassen i budsjettet. Utføreren kaller den rett FØR byttet (skriv-før-handling): hendelsen betyr «utrullingen er autorisert og gjøres nå». Et
 * avslag står i kjeden (`refused`) og teller ikke i budsjettet.
 */
export async function writeGatedDeploy(pool: pg.Pool, actor: ReleaseActor, releaseId: string, input: DeployInput): Promise<GatedDeployResult> {
  if (input.deploy_stage === "shadow") return { ok: false, reasons: ["deploy_stage_invalid"] };
  return inRegister(pool, async (client): Promise<GatedDeployResult> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    const assessment = await assessDeploy(client, run, input);
    const evidence: Record<string, JsonValue> = {
      action: "deploy", gated: true, git_sha: run.git_sha, change_class: run.change_class, kind: run.kind, eval_comparison_id: run.eval_comparison_id,
      constitution: input.constitution.verified ? { version: input.constitution.version, digest: input.constitution.digest } : { unverified: input.constitution.code },
      usage_after: { ...assessment.usage_after }, lkg_git_sha: assessment.lkg?.git_sha ?? null,
      content: input.content === null ? null : { ...input.content }, expected_lkg_git_sha: input.expected_lkg_git_sha,
      signals: { kill_switch_active: input.signals.kill_switch_active, incident_open: input.signals.incident_open, observability_ok: input.signals.observability_ok, slo_breaches: input.signals.slo_breaches }
    };
    if (!assessment.allowed) {
      await appendEvent(client, actor, { release_id: releaseId, event_type: "refused", stage: input.deploy_stage, evidence: { ...evidence, reasons: assessment.reasons } });
      return { ok: false, reasons: assessment.reasons, assessment };
    }
    await appendEvent(client, actor, { release_id: releaseId, event_type: "deploy", stage: input.deploy_stage, evidence: { ...evidence, authorized: true } });
    return { ok: true, assessment };
  });
}

/** Registrerer en tilbakerulling (lukket årsaksliste). Commiten er deretter stoppet: ingen utgivelse av den, planlagt før nå, kan gå videre eller bli LKG. */
export async function writeRollback(pool: pg.Pool, actor: ReleaseActor, releaseId: string, reason: string): Promise<{ ok: true } | WriteRefusal> {
  if (!ROLLBACK_REASONS.includes(reason)) return { ok: false, reasons: ["rollback_reason_invalid"] };
  return inRegister(pool, async (client): Promise<{ ok: true } | WriteRefusal> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    await appendEvent(client, actor, { release_id: releaseId, event_type: "rollback", stage: run.stage, evidence: { git_sha: run.git_sha, reason } });
    return { ok: true };
  });
}

/** Lukker en utgivelse som aldri har vært rullet ut til canary eller full, uten å merke commiten som dårlig. Den går aldri videre igjen. */
export async function writeAbandon(pool: pg.Pool, actor: ReleaseActor, releaseId: string): Promise<{ ok: true } | WriteRefusal> {
  return inRegister(pool, async (client): Promise<{ ok: true } | WriteRefusal> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    const block = await abandonBlock(client, run);
    if (block !== null) return { ok: false, reasons: [block] };
    await appendEvent(client, actor, { release_id: releaseId, event_type: "abandoned", stage: run.stage, evidence: { git_sha: run.git_sha } });
    return { ok: true };
  });
}

/**
 * Registrerer et manifest (image-id-er, konfig-hash, migrasjonshode, helsedom, LKG-merke). Uten `release_id` er det grunnlinjen (det som kjører nå, uten en utgivelse). Reglene for hva som kan merkes LKG står i
 * `assessManifest`; `manualBaseline` (bryteren `--manual-baseline`) lagres som evidens og vises som «attestert av eier, ikke gått gjennom trinnene».
 */
export async function writeManifest(pool: pg.Pool, actor: ReleaseActor, manifest: ManifestContent, options: { readonly manualBaseline?: boolean } = {}): Promise<{ ok: true; manifest_seq: number } | WriteRefusal> {
  const manualBaseline = options.manualBaseline === true;
  const problems = manifestProblems(manifest);
  if (manualBaseline && (manifest.release_id !== null || !manifest.lkg)) problems.push("manual_baseline_requires_lkg_without_release");
  if (problems.length > 0) return { ok: false, reasons: problems };
  return inRegister(pool, async (client): Promise<{ ok: true; manifest_seq: number } | WriteRefusal> => {
    const assessment = await assessManifest(client, manifest, { manualBaseline });
    if (assessment.block !== null) return { ok: false, reasons: [assessment.block] };
    const inserted = await client.query(
      `INSERT INTO release_manifests (release_id, git_sha, images, config_hash, migration_head, health, lkg) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7) RETURNING manifest_seq::int AS manifest_seq`,
      [manifest.release_id, manifest.git_sha, JSON.stringify(manifest.images), manifest.config_hash, manifest.migration_head, manifest.health, manifest.lkg]
    );
    const manifest_seq = inserted.rows[0]!["manifest_seq"] as number;
    await appendEvent(client, actor, {
      release_id: manifest.release_id, event_type: "manifest", stage: assessment.stage,
      evidence: { manifest_seq, manifest_digest: manifestDigest(manifest), git_sha: manifest.git_sha, health: manifest.health as ReleaseHealth, lkg: manifest.lkg, ...(manualBaseline ? { manual_baseline: true } : {}) }
    });
    return { ok: true, manifest_seq };
  });
}
