// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { DEFAULT_SUITE_ID } from "@jarvis/eval-lab";
import { releaseObservabilityOk, type SloReport } from "@jarvis/executive";
import { withMemoryTransaction } from "@jarvis/memory";
import { loadConstitution, MIN_CANDIDATE_QUALITY, type Constitution, type ConstitutionFact, type EvalFact, type SystemSignals } from "@jarvis/self-modification";
import { parseMinVersion } from "./ev0-boot.ts";
import { openIncidentCount } from "./evolution-source.ts";

/**
 * WP-EV8 del a (HF2 §15): det utgivelsesporten måler UTENFOR registeret (flagget, systemsignaler, konstitusjon og eval-evidens). Kun LESING; brukes både av eierens CLI og av Evolusjon-senteret, slik at begge ser det
 * samme. Alt som ikke kan leses blir «ukjent» (fail-closed): ukjent signal = frys, uverifiserbar konstitusjon = budsjettet utømt, uleselig eval = ingen evidens.
 */
export const RELEASE_PLANE_FLAG = "JARVIS_EV_RELEASE_PLANE";
export type ReleasePlaneFlag = "on" | "off" | "invalid";

/** Nøyaktig `on` = på; usatt, tom eller `off` = av (repoets konvensjon); alt annet er en feil (aldri en stille av/på). */
export function parseReleasePlaneFlag(raw: string | undefined): ReleasePlaneFlag {
  if (raw === undefined || raw === "" || raw === "off") return "off";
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
 * Systemsignalene til change freeze (`evaluateChangeFreeze`). Observerbarhet krever minst ett GRUNNMÅL som faktisk er MÅLT (OK eller BREACH): en rapport der alt er UNKNOWN har ikke målt noe
 * (samme regel som verdikretsløpets sveip: `releaseObservabilityOk`). De utvidede målene teller aldri alene, men brudd på dem teller. Et mål hvis LESING feilet
 * (`read_failed`, kun med den utvidede rapporten) gir aldri «ingen brudd og observerbar» (evolusjonsrapporten bruker samme regel for den utvidede rapporten). Ukjent kill switch eller hendelsestall = `null`.
 */
export async function collectReleaseSignals(deps: ReleaseSignalDeps): Promise<SystemSignals> {
  const read = <T>(fn: () => Promise<T>): Promise<T | null> => Promise.resolve().then(fn).catch(() => null);
  const [slo, kill, incidents] = await Promise.all([
    read(() => deps.slo()), read(() => deps.killSwitchActive()), openIncidentCount({ pool: deps.pool, tenantId: deps.tenantId })
  ]);
  const slos = Array.isArray(slo?.slos) ? slo.slos : [];
  return {
    incident_open: incidents === null ? null : incidents > 0,
    observability_ok: releaseObservabilityOk(slos),
    slo_breaches: slos.filter((s) => s?.status === "BREACH").length,
    kill_switch_active: typeof kill === "boolean" ? kill : null
  };
}

/** Repoets signerte konstitusjon (samme katalog som oppstartssjekken i api). */
export const REPO_CONSTITUTION_DIR = fileURLToPath(new URL("../../../config/evolution/", import.meta.url));

/**
 * Budsjettgrensene kommer KUN fra en VERIFISERT konstitusjon (signatur + festet nøkkel + rollback-vern). Feil = `verified: false` med lukket kode. `constitution` (for å klassifisere en endring) finnes
 * bare når den er verifisert.
 */
export async function loadReleaseConstitutionDocument(env: Readonly<Record<string, string | undefined>>, configDir: string): Promise<{ readonly fact: ConstitutionFact; readonly constitution: Constitution | null }> {
  const refused = (code: string): { readonly fact: ConstitutionFact; readonly constitution: null } => ({ fact: { verified: false, code }, constitution: null });
  const min = parseMinVersion(env["JARVIS_CONSTITUTION_MIN_VERSION"]);
  if (!min.ok) return refused("constitution_min_version_invalid");
  try {
    const constitution = await loadConstitution({
      manifestPath: join(configDir, "constitution.v1.json"),
      signaturePath: join(configDir, "constitution.v1.sig"),
      publicKeyPath: join(configDir, "constitution.pub.pem"),
      pinnedPublicKeySha256: env["JARVIS_CONSTITUTION_PUBKEY_SHA256"]?.trim() || null,
      ...(min.value !== undefined ? { minVersion: min.value } : {})
    });
    const { max_deploys_per_day, max_deploys_per_hour, max_auto_merges_per_day } = constitution.budget;
    return { fact: { verified: true, version: constitution.version, digest: constitution.digest, caps: { max_deploys_per_day, max_deploys_per_hour, max_auto_merges_per_day } }, constitution };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return refused(typeof code === "string" && /^[a-z0-9_]{1,64}$/.test(code) ? code : "constitution_load_failed");
  }
}

export async function loadReleaseConstitution(env: Readonly<Record<string, string | undefined>>, configDir: string): Promise<ConstitutionFact> {
  return (await loadReleaseConstitutionDocument(env, configDir)).fact;
}

/** Eval-labens rom (`health`/`guest` finnes ikke i eval-tabellene). */
const EVAL_SPACES = ["personal", "business", "project", "home", "shared"] as const;

/**
 * Bindingen mellom en eval-kjøring og kandidaten: kandidatkjøringens `request_id` må være `rel:<git_sha>` (ev. med `:<noe>` etter). Eval-labens subjekt er en MODELL og har ingen commit-felt, så
 * bindingen er eierdeklarert (dokumentert avgrensning) - men en sammenligning uten bindingen godtas aldri, og hver sammenligning kan kun bære én utgivelse.
 */
export const evalBindingPrefix = (gitSha: string): string => `rel:${gitSha}`;

/**
 * `evals_passed` avledes KUN av en bedømt sammenligning i gullstandardsuiten med dom `pass`, der begge kjøringene er fullført, kandidaten er bundet til commiten og har målt kvalitet over gulvet - OG ingen bedømt
 * sammenligning for samme commit har endt i `regression` eller `rejected_security` (uansett suffiks: ellers kunne man kjøre på nytt til noe ble `pass`). Dette er eierens attestasjon (eval-labens subjekt er en
 * modell, og app-rollen kan skrive eval-tabellene), aldri en test av kandidatkoden.
 */
export async function readEvalFact(pool: pg.Pool, tenantId: string, comparisonId: string | null, gitSha: string): Promise<EvalFact> {
  if (comparisonId === null) return { ok: false, code: "eval_evidence_missing" };
  const prefix = evalBindingPrefix(gitSha);
  let rows: Array<Record<string, unknown>>;
  let failedBefore: boolean;
  try {
    ({ rows, failedBefore } = await withMemoryTransaction(pool, tenantId, EVAL_SPACES, async (client) => ({
      rows: (await client.query(
        `SELECT c.conclusion, c.judged_at IS NOT NULL AS judged, c.summary->'candidate_metrics'->>'quality' AS candidate_quality,
                cur.status AS current_status, cur.suite_id AS current_suite, cand.status AS candidate_status, cand.suite_id AS candidate_suite, cand.request_id AS candidate_request_id
           FROM eval_comparisons c
           JOIN eval_runs cur ON cur.tenant_id = c.tenant_id AND cur.memory_space_id = c.memory_space_id AND cur.run_id = c.current_run_id
           JOIN eval_runs cand ON cand.tenant_id = c.tenant_id AND cand.memory_space_id = c.memory_space_id AND cand.run_id = c.candidate_run_id
          WHERE c.comparison_id = $1`,
        [comparisonId]
      )).rows as Array<Record<string, unknown>>,
      failedBefore: (await client.query(
        `SELECT 1 FROM eval_comparisons c
           JOIN eval_runs cand ON cand.tenant_id = c.tenant_id AND cand.memory_space_id = c.memory_space_id AND cand.run_id = c.candidate_run_id
          WHERE c.judged_at IS NOT NULL AND c.conclusion IN ('regression', 'rejected_security') AND (cand.request_id = $1 OR starts_with(cand.request_id, $1 || ':'))
          LIMIT 1`,
        [prefix]
      )).rows.length > 0
    })));
  } catch {
    return { ok: false, code: "eval_unreadable" };
  }
  if (rows.length !== 1) return { ok: false, code: "eval_not_found" };
  const row = rows[0]!;
  if (row["conclusion"] !== "pass" || row["judged"] !== true) return { ok: false, code: "eval_not_passed" };
  if (row["current_status"] !== "completed" || row["candidate_status"] !== "completed") return { ok: false, code: "eval_run_incomplete" };
  const requestId = String(row["candidate_request_id"]);
  if (requestId !== prefix && !requestId.startsWith(`${prefix}:`)) return { ok: false, code: "eval_not_bound_to_candidate" };
  if (row["current_suite"] !== DEFAULT_SUITE_ID || row["candidate_suite"] !== DEFAULT_SUITE_ID) return { ok: false, code: "eval_not_gold_suite" };
  const quality = typeof row["candidate_quality"] === "string" ? Number(row["candidate_quality"]) : Number.NaN;
  if (!Number.isFinite(quality)) return { ok: false, code: "eval_quality_unmeasured" };
  if (quality < MIN_CANDIDATE_QUALITY) return { ok: false, code: "eval_quality_below_floor" };
  if (failedBefore) return { ok: false, code: "eval_sha_has_failed_comparison" };
  return { ok: true, comparison_id: comparisonId };
}
