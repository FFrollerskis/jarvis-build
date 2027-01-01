import type pg from "pg";
import type { JsonValue } from "@jarvis/contracts";
import {
  ROLLBACK_REASONS, evidenceText, isGitSha, manifestDigest, manifestProblems,
  type ManifestContent, type PlanDecision, type ReleaseHealth
} from "./release-register.ts";
import { isChangeKind } from "./change-kind.ts";
import type { ReleaseStage } from "./release-gate.ts";
import { assessAdvance, baselineLkgBlock, getRelease, releaseHistory, type AdvanceAssessment, type AdvanceInput } from "./release-store.ts";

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

/** Ny utgivelse i `shadow` (kun et godkjent `decidePlan`-resultat kan skrives). */
export async function writePlan(pool: pg.Pool, actor: ReleaseActor, plan: Extract<PlanDecision, { ok: true }>): Promise<{ release_id: string }> {
  return inRegister(pool, async (client) => {
    const run = await client.query("INSERT INTO release_runs (git_sha, change_class, kind) VALUES ($1, $2, $3) RETURNING release_id", [plan.git_sha, plan.change_class, plan.kind]);
    const release_id = run.rows[0]!["release_id"] as string;
    await appendEvent(client, actor, { release_id, event_type: "planned", stage: "shadow", evidence: { git_sha: plan.git_sha, change_class: plan.change_class, kind: plan.kind, needs_canary: plan.needs_canary } });
    return { release_id };
  });
}

/** Et avslått forslag (f.eks. E3 eller under typens gulv) står i kjeden, uten at det finnes en utgivelse. Kun lukkede verdier lagres (ukjent verdi blir `ukjent`): loggen er uforanderlig og får aldri fritekst. */
export async function writeRefusedPlan(pool: pg.Pool, actor: ReleaseActor, plan: { git_sha: string; change_class: string; kind: string; reasons: string[] }): Promise<void> {
  const evidence = {
    action: "plan",
    git_sha: isGitSha(plan.git_sha) ? plan.git_sha : "ukjent",
    change_class: ["E0", "E1", "E2", "E3"].includes(plan.change_class) ? plan.change_class : "ukjent",
    kind: isChangeKind(plan.kind) ? plan.kind : "ukjent",
    reasons: plan.reasons.filter((r) => /^[a-z0-9_]{1,64}$/.test(r))
  };
  await inRegister(pool, async (client) => {
    await appendEvent(client, actor, { release_id: null, event_type: "refused", stage: null, evidence });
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
      action: "advance", git_sha: run.git_sha, change_class: run.change_class, kind: run.kind, from: decision.from, to: decision.target, needs_canary: decision.needs_canary,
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
 * Registrerer at en utrulling ER gjort (eier-attestert; utføreren som måler den kommer i del b). `authorized` sier om registeret hadde gått inn i nettopp dette trinnet; en utrulling registeret ikke hadde
 * autorisert, registreres likevel (sannheten skal stå i loggen og teller i budsjettet), men kan aldri brukes som canary-evidens.
 */
export async function writeDeploy(pool: pg.Pool, actor: ReleaseActor, releaseId: string, stage: ReleaseStage): Promise<{ ok: true; authorized: boolean } | WriteRefusal> {
  if (stage === "shadow") return { ok: false, reasons: ["deploy_stage_invalid"] };
  return inRegister(pool, async (client): Promise<{ ok: true; authorized: boolean } | WriteRefusal> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    const authorized = run.stage === stage;
    await appendEvent(client, actor, { release_id: releaseId, event_type: "deploy", stage, evidence: { git_sha: run.git_sha, authorized } });
    return { ok: true, authorized };
  });
}

/** Registrerer en tilbakerulling (lukket årsaksliste). Utgivelsen kan deretter aldri gå videre. */
export async function writeRollback(pool: pg.Pool, actor: ReleaseActor, releaseId: string, reason: string): Promise<{ ok: true } | WriteRefusal> {
  if (!ROLLBACK_REASONS.includes(reason)) return { ok: false, reasons: ["rollback_reason_invalid"] };
  return inRegister(pool, async (client): Promise<{ ok: true } | WriteRefusal> => {
    const run = await getRelease(client, releaseId, { forUpdate: true });
    if (run === null) return { ok: false, reasons: ["release_unknown"] };
    await appendEvent(client, actor, { release_id: releaseId, event_type: "rollback", stage: run.stage, evidence: { git_sha: run.git_sha, reason } });
    return { ok: true };
  });
}

/**
 * Registrerer et manifest (image-id-er, konfig-hash, migrasjonshode, helsedom, LKG-merke). Uten `release_id` er det grunnlinjen (det som kjører nå, før registeret). En utgivelses manifest kan kun merkes LKG når
 * utgivelsen står i `full` og ikke er rullet tilbake, og en grunnlinje kan ikke merke en commit som har en utgivelse under vei eller en tilbakerullet utgivelse: en uprøvd kandidat er aldri «sist kjent god».
 */
export async function writeManifest(pool: pg.Pool, actor: ReleaseActor, manifest: ManifestContent): Promise<{ ok: true; manifest_seq: number } | WriteRefusal> {
  const problems = manifestProblems(manifest);
  if (problems.length > 0) return { ok: false, reasons: problems };
  return inRegister(pool, async (client): Promise<{ ok: true; manifest_seq: number } | WriteRefusal> => {
    let stage: ReleaseStage | null = null;
    if (manifest.release_id !== null) {
      const run = await getRelease(client, manifest.release_id, { forUpdate: true });
      if (run === null) return { ok: false, reasons: ["release_unknown"] };
      if (run.git_sha !== manifest.git_sha) return { ok: false, reasons: ["manifest_sha_mismatch"] };
      stage = run.stage;
      if (manifest.lkg && run.stage !== "full") return { ok: false, reasons: ["lkg_requires_full_release"] };
      if (manifest.lkg && (await releaseHistory(client, run.release_id)).rolled_back) return { ok: false, reasons: ["lkg_rolled_back"] };
    } else if (manifest.lkg) {
      // Uten `release_id` er manifestet en grunnlinje: den kan aldri merke en kandidat under utgivelse, eller en tilbakerullet commit, som «sist kjent god».
      const block = await baselineLkgBlock(client, manifest.git_sha);
      if (block !== null) return { ok: false, reasons: [block] };
    }
    const inserted = await client.query(
      `INSERT INTO release_manifests (release_id, git_sha, images, config_hash, migration_head, health, lkg) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7) RETURNING manifest_seq::int AS manifest_seq`,
      [manifest.release_id, manifest.git_sha, JSON.stringify(manifest.images), manifest.config_hash, manifest.migration_head, manifest.health, manifest.lkg]
    );
    const manifest_seq = inserted.rows[0]!["manifest_seq"] as number;
    await appendEvent(client, actor, {
      release_id: manifest.release_id, event_type: "manifest", stage,
      evidence: { manifest_seq, manifest_digest: manifestDigest(manifest), git_sha: manifest.git_sha, health: manifest.health as ReleaseHealth, lkg: manifest.lkg }
    });
    return { ok: true, manifest_seq };
  });
}
