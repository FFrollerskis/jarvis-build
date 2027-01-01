// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { SloReport } from "@jarvis/executive";
import { withMemoryTransaction } from "@jarvis/memory";
import { loadConstitution, type ConstitutionFact, type EvalFact, type SystemSignals } from "@jarvis/self-modification";
import { parseMinVersion } from "./ev0-boot.ts";
import { openIncidentCount } from "./evolution-source.ts";

/**
 * WP-EV8 del a (HF2 §15): det utgivelsesporten måler UTENFOR registeret (flagget, systemsignaler, konstitusjon og eval-evidens). Kun LESING; brukes både av eierens CLI og av Evolusjon-senteret, slik at begge ser det
 * samme. Alt som ikke kan leses blir «ukjent» (fail-closed): ukjent signal = frys, uverifiserbar konstitusjon = budsjettet utømt, uleselig eval = ingen evidens.
 */
export const RELEASE_PLANE_FLAG = "JARVIS_EV_RELEASE_PLANE";
export type ReleasePlaneFlag = "on" | "off" | "invalid";

/** Nøyaktig `on` = på; usatt eller tom = av; alt annet er en feil (aldri en stille av/på). */
export function parseReleasePlaneFlag(raw: string | undefined): ReleasePlaneFlag {
  if (raw === undefined || raw === "") return "off";
  return raw === "on" ? "on" : "invalid";
}

export interface ReleaseSignalDeps {
  /** RUNTIME-pool (RLS gjelder). */
  readonly pool: pg.Pool;
  readonly tenantId: string;
  readonly slo: () => Promise<SloReport>;
  readonly killSwitchActive: () => Promise<boolean>;
}

/**
 * Systemsignalene til change freeze (`evaluateChangeFreeze`). Observerbarhet krever minst ett tjenestemål som faktisk er MÅLT (OK eller BREACH): en rapport der alt er UNKNOWN har ikke målt noe
 * (strengere enn evolusjonsrapportens «rapporten kunne leses», samme regel som verdikretsløpets sveip). Ukjent kill switch eller hendelsestall = `null`.
 */
export async function collectReleaseSignals(deps: ReleaseSignalDeps): Promise<SystemSignals> {
  const read = <T>(fn: () => Promise<T>): Promise<T | null> => Promise.resolve().then(fn).catch(() => null);
  const [slo, kill, incidents] = await Promise.all([
    read(() => deps.slo()), read(() => deps.killSwitchActive()), openIncidentCount({ pool: deps.pool, tenantId: deps.tenantId })
  ]);
  const slos = Array.isArray(slo?.slos) ? slo.slos : [];
  return {
    incident_open: incidents === null ? null : incidents > 0,
    observability_ok: slos.some((s) => s?.status === "OK" || s?.status === "BREACH"),
    slo_breaches: slos.filter((s) => s?.status === "BREACH").length,
    kill_switch_active: typeof kill === "boolean" ? kill : null
  };
}

/** Repoets signerte konstitusjon (samme katalog som oppstartssjekken i api). */
export const REPO_CONSTITUTION_DIR = fileURLToPath(new URL("../../../config/evolution/", import.meta.url));

/** Budsjettgrensene kommer KUN fra en VERIFISERT konstitusjon (signatur + festet nøkkel + rollback-vern). Feil = `verified: false` med lukket kode. */
export async function loadReleaseConstitution(env: Readonly<Record<string, string | undefined>>, configDir: string): Promise<ConstitutionFact> {
  const min = parseMinVersion(env["JARVIS_CONSTITUTION_MIN_VERSION"]);
  if (!min.ok) return { verified: false, code: "constitution_min_version_invalid" };
  try {
    const constitution = await loadConstitution({
      manifestPath: join(configDir, "constitution.v1.json"),
      signaturePath: join(configDir, "constitution.v1.sig"),
      publicKeyPath: join(configDir, "constitution.pub.pem"),
      pinnedPublicKeySha256: env["JARVIS_CONSTITUTION_PUBKEY_SHA256"]?.trim() || null,
      ...(min.value !== undefined ? { minVersion: min.value } : {})
    });
    const { max_deploys_per_day, max_deploys_per_hour, max_auto_merges_per_day } = constitution.budget;
    return { verified: true, version: constitution.version, digest: constitution.digest, caps: { max_deploys_per_day, max_deploys_per_hour, max_auto_merges_per_day } };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { verified: false, code: typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) ? code : "constitution_load_failed" };
  }
}

/** Eval-labens rom (`health`/`guest` finnes ikke i eval-tabellene). */
const EVAL_SPACES = ["personal", "business", "project", "home", "shared"] as const;

/**
 * Bindingen mellom en eval-kjøring og kandidaten: kandidatkjøringens `request_id` må være `rel:<git_sha>` (ev. med `:<noe>` etter). Eval-labens subjekt er en MODELL og har ingen commit-felt, så
 * bindingen er eierdeklarert (dokumentert avgrensning) - men en sammenligning uten bindingen godtas aldri, og hver sammenligning kan kun bære én utgivelse.
 */
export const evalBindingPrefix = (gitSha: string): string => `rel:${gitSha}`;

/** `evals_passed` avledes KUN av en bedømt sammenligning med dom `pass` der begge kjøringene er fullført og kandidaten er bundet til commiten. */
export async function readEvalFact(pool: pg.Pool, tenantId: string, comparisonId: string | null, gitSha: string): Promise<EvalFact> {
  if (comparisonId === null) return { ok: false, code: "eval_evidence_missing" };
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await withMemoryTransaction(pool, tenantId, EVAL_SPACES, async (client) => (await client.query(
      `SELECT c.conclusion, c.judged_at IS NOT NULL AS judged, cur.status AS current_status, cand.status AS candidate_status, cand.request_id AS candidate_request_id
         FROM eval_comparisons c
         JOIN eval_runs cur ON cur.tenant_id = c.tenant_id AND cur.memory_space_id = c.memory_space_id AND cur.run_id = c.current_run_id
         JOIN eval_runs cand ON cand.tenant_id = c.tenant_id AND cand.memory_space_id = c.memory_space_id AND cand.run_id = c.candidate_run_id
        WHERE c.comparison_id = $1`,
      [comparisonId]
    )).rows as Array<Record<string, unknown>>);
  } catch {
    return { ok: false, code: "eval_unreadable" };
  }
  if (rows.length !== 1) return { ok: false, code: "eval_not_found" };
  const row = rows[0]!;
  if (row["conclusion"] !== "pass" || row["judged"] !== true) return { ok: false, code: "eval_not_passed" };
  if (row["current_status"] !== "completed" || row["candidate_status"] !== "completed") return { ok: false, code: "eval_run_incomplete" };
  const requestId = String(row["candidate_request_id"]);
  const prefix = evalBindingPrefix(gitSha);
  if (requestId !== prefix && !requestId.startsWith(`${prefix}:`)) return { ok: false, code: "eval_not_bound_to_candidate" };
  return { ok: true, comparison_id: comparisonId };
}
