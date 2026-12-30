import type pg from "pg";
import { scanStructuredForSecrets, writeAudit } from "@jarvis/core";
import { EvalDossierSchema, canonicalJson, evaluateEvalPublication, sha256Hex, strengthenPolicy, type EvalDossier, type SuiteDefinition } from "./expertise-adapter.ts";
import { stateOf } from "./chain.ts";
import { RegistryError } from "./errors.ts";
import type { ModelCatalogPort, RegistryClock, ScopeResolver } from "./ports.ts";
import { loadVersion, type LoadedVersion } from "./reader.ts";
import { acceptedSuiteRows, chainRows, findEvalByKeyOrId, inRegistryTx, insertDossierEval, lockExpert } from "./store.ts";
import { applySuiteChain, parseAcceptedSuite, type AcceptedSuite, type TaskContentRow } from "./suite-chain.ts";
import { actorMetaOf, assertIdempotencyKey, assertTenantId, draftLimitExceeded, type ActorInput } from "./validate.ts";
import { Denial, runWrite, versionPayload, type Denied } from "./write-common.ts";

/**
 * WP-EX0b del b (punkt 6, B-L5/B-L6/F-B6/I-B7): `registerEvalDossier`. Dossieret lagres kanonisk med avtrykk i en REGISTERKONVOLUTT (bibliotekets dossierskjema er uendret: det flytter digest-vektorene) sammen med innholdshashen per oppgave, og portens utfall
 * (ok + bruddkoder) lagres som eval-status for versjonen. `previous_accepted` er registerets egen suite-kjede (aldri innsenderens), `user:`-refer må løses, modellfelt må stå i den lukkede katalogen, og alt ukjent nektes lukket.
 * Konvolutten lagres også når porten sier nei (status = ikke godkjent): den NYESTE konvolutten er den publiseringen bruker, så en ny, feilende evaluering kan aldri dekkes av en eldre godkjent.
 */
export interface EvalDeps {
  readonly pool: pg.Pool;
  readonly scopes: ScopeResolver;
  readonly clock: RegistryClock;
  readonly models: ModelCatalogPort;
}

export const EVAL_ENVELOPE_SCHEMA = "jarvis.expertise.eval-envelope/v1";
const ENVELOPE_DOMAIN = `${EVAL_ENVELOPE_SCHEMA}\n`;
export const MAX_ENVELOPE_BYTES = 1_048_576;

export interface RegisterEvalRequest extends ActorInput {
  readonly tenant_id: string;
  readonly version_id: string;
  /** `{ dossier, task_content: [{ suite_id, task_id, content_sha256 }] }` (ubetrodd). */
  readonly submission: unknown;
  readonly idempotency_key?: string;
  readonly dry_run?: boolean;
}

export interface EvalPlan {
  readonly expert_id: string;
  readonly version_id: string;
  readonly eval_id: string;
  readonly envelope_digest: string;
  readonly gate_ok: boolean;
  readonly gate_codes: readonly string[];
  readonly suite_count: number;
  readonly task_count: number;
  readonly risk_class: string;
}

export type RegisterEvalResult = { readonly ok: true; readonly outcome: "would_register" | "registered" | "already_registered"; readonly plan: EvalPlan } | Denied;

export interface Submission {
  readonly dossier: unknown;
  readonly task_content: readonly TaskContentRow[];
}

const ID = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const HEX64 = /^[a-f0-9]{64}$/;

const plainKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

/** Innsendingens ytre form, håndsjekket (ubetrodd): strukturgrenser og hemmelighetsvakt FØRST, deretter nøyaktige nøkler. */
export function parseSubmission(raw: unknown): Submission {
  let exceeded: string | null;
  let secrets: number;
  try {
    exceeded = draftLimitExceeded(raw);
    secrets = exceeded === null ? scanStructuredForSecrets(raw).findings.length : 0;
  } catch {
    throw new Denial("invalid_input", "submission");
  }
  if (exceeded !== null) throw new Denial("pack_too_large", exceeded);
  if (secrets > 0) throw new Denial("invalid_input", "secret_shaped");
  if (!plainKeys(raw, ["dossier", "task_content"]) || !Array.isArray(raw["task_content"])) throw new Denial("invalid_input", "submission");
  const rows: TaskContentRow[] = [];
  for (const item of raw["task_content"] as unknown[]) {
    if (!plainKeys(item, ["suite_id", "task_id", "content_sha256"])) throw new Denial("invalid_input", "submission");
    const { suite_id, task_id, content_sha256 } = item;
    if (typeof suite_id !== "string" || !ID.test(suite_id) || typeof task_id !== "string" || !ID.test(task_id) || typeof content_sha256 !== "string" || !HEX64.test(content_sha256)) throw new Denial("invalid_input", "submission");
    rows.push({ suite_id, task_id, content_sha256 });
  }
  return { dossier: raw["dossier"], task_content: rows };
}

export function parseDossier(raw: unknown): EvalDossier {
  const parsed = EvalDossierSchema.safeParse(raw);
  if (!parsed.success) throw new Denial("dossier_invalid");
  return parsed.data;
}

const taskKey = (suiteId: string, taskId: string): string => `${suiteId}/${taskId}`;

/** Innholdshashene dekker NØYAKTIG hver oppgave i hver suite-definisjon én gang. */
export function assertTaskContent(definitions: readonly SuiteDefinition[], rows: readonly TaskContentRow[]): void {
  const expected = new Set(definitions.flatMap((d) => d.tasks.map((t) => taskKey(d.suite_id, t.task_id))));
  const seen = new Set<string>();
  for (const row of rows) {
    const key = taskKey(row.suite_id, row.task_id);
    if (!expected.has(key)) throw new Denial("task_content_mismatch", "unknown_task");
    if (seen.has(key)) throw new Denial("task_content_mismatch", "duplicate");
    seen.add(key);
  }
  if (seen.size !== expected.size) throw new Denial("task_content_mismatch", "missing");
}

type RefField = "human_author_refs" | "grader_author_ref" | "suite_reviewer_ref" | "attested_by_ref" | "human_reviewer_ref";

function personRefs(d: EvalDossier): Array<{ field: RefField; ref: string }> {
  return [
    ...d.builder.human_author_refs.map((ref) => ({ field: "human_author_refs" as const, ref })),
    ...d.graders.flatMap((g) => (g.author_ref === null ? [] : [{ field: "grader_author_ref" as const, ref: g.author_ref }])),
    ...d.suites.flatMap((s) => (s.review === null ? [] : [{ field: "suite_reviewer_ref" as const, ref: s.review.reviewer_ref }])),
    ...d.suites.flatMap((s) => (s.holdout_attestation === null ? [] : [{ field: "attested_by_ref" as const, ref: s.holdout_attestation.attested_by_ref }])),
    ...d.human_reviews.map((r) => ({ field: "human_reviewer_ref" as const, ref: r.reviewer_ref }))
  ];
}

/**
 * `user:`-refer må være et brukbart medlem av tenanten (`ScopeResolver`, samme betingelse som for private pakker). `professional:` er et EIER-ATTESTERT pseudonym: identiteten kan ikke slås opp (PARTIAL; dossierets avtrykk er bundet i den signerte
 * publiseringsgodkjenningen). Alle andre prefikser nektes.
 */
export async function assertRefsResolve(scopes: ScopeResolver, tenantId: string, dossier: EvalDossier): Promise<void> {
  const resolved = new Map<string, boolean>();
  for (const { field, ref } of personRefs(dossier)) {
    if (ref.startsWith("professional:")) continue;
    if (!ref.startsWith("user:")) throw new Denial("ref_unresolvable", field);
    let ok = resolved.get(ref);
    if (ok === undefined) {
      ok = (await scopes.resolve(tenantId, { kind: "private", owner_ref: ref, company_ref: null, access_ref: null })).ok;
      resolved.set(ref, ok);
    }
    if (!ok) throw new Denial("ref_unresolvable", field);
  }
}

/** Hvert deklarerte modellfelt (byggere og gradere) må stå i den lukkede modellkatalogen; en modellgrader må ha både leverandør og modell. */
export function assertModelsRegistered(models: ModelCatalogPort, dossier: EvalDossier): void {
  for (const m of dossier.builder.models) if (!models.isRegistered(m.provider, m.model)) throw new Denial("model_unregistered", "builder");
  for (const g of dossier.graders) {
    const declares = g.provider !== null || g.model !== null || g.model_family !== null;
    if (g.kind !== "model" && !declares) continue;
    if (g.provider === null || g.model === null || !models.isRegistered(g.provider, g.model)) throw new Denial("model_unregistered", "grader");
  }
}

export async function loadAcceptedChain(client: pg.PoolClient, tenantId: string, expertId: string): Promise<AcceptedSuite[]> {
  const out: AcceptedSuite[] = [];
  for (const row of await acceptedSuiteRows(client, tenantId, expertId)) {
    const parsed = row.tenant_id === tenantId && sha256Hex(`${ENVELOPE_DOMAIN}${row.envelope_json}`) === row.envelope_digest ? parseAcceptedSuite(row) : null;
    if (parsed === null) throw new RegistryError("integrity_failed", "suite_chain");
    out.push(parsed);
  }
  return out;
}

export interface Evaluated {
  /** Dossieret med registerets `previous_accepted`. */
  readonly dossier: EvalDossier;
  readonly envelope_json: string;
  readonly envelope_digest: string;
  readonly gate_ok: boolean;
  readonly gate_codes: readonly string[];
}

/** Kjede, port og konvolutt for et allerede kontrollert dossier. Brukes både ved registrering og (på nytt) i publiseringen. */
export function evaluateWithChain(loaded: LoadedVersion, dossier: EvalDossier, taskContent: readonly TaskContentRow[], chain: readonly AcceptedSuite[], now: Date): Evaluated {
  const applied = applySuiteChain(dossier, taskContent, chain, now);
  if (!applied.ok) throw new Denial(applied.code, applied.suite_id);
  const decision = evaluateEvalPublication(loaded.pack, applied.dossier, { now, policy: strengthenPolicy(undefined) });
  const codes = [...new Set([...decision.violations.map((v) => v.code), ...applied.codes])].sort();
  const sorted = [...taskContent].sort((a, b) => (a.suite_id === b.suite_id ? (a.task_id < b.task_id ? -1 : 1) : a.suite_id < b.suite_id ? -1 : 1));
  const json = canonicalJson({ envelope: EVAL_ENVELOPE_SCHEMA, version_id: loaded.row.version_id, dossier: applied.dossier, task_content: sorted });
  return { dossier: applied.dossier, envelope_json: json, envelope_digest: sha256Hex(`${ENVELOPE_DOMAIN}${json}`), gate_ok: codes.length === 0, gate_codes: codes };
}

const isRecalled = (kinds: readonly string[]): boolean => stateOf(kinds as Parameters<typeof stateOf>[0]) === "recalled";

export async function registerEvalDossier(deps: EvalDeps, request: RegisterEvalRequest): Promise<RegisterEvalResult> {
  return runWrite(deps.pool, request, { type: "expertise.eval_denied", action: "register_eval", capability_class: "B", payload: versionPayload(request.version_id) }, async (): Promise<RegisterEvalResult> => {
    assertTenantId(request.tenant_id);
    const meta = actorMetaOf(request);
    if (request.idempotency_key !== undefined) assertIdempotencyKey(request.idempotency_key);
    const submission = parseSubmission(request.submission);
    const dossier = parseDossier(submission.dossier);
    const loaded = await loadVersion(deps, request.tenant_id, request.version_id);
    if (loaded.state === "recalled") throw new Denial("version_recalled");
    if (dossier.version_id !== loaded.row.version_id) throw new Denial("dossier_version_mismatch");
    assertTaskContent(dossier.suites.map((s) => s.definition), submission.task_content);
    await assertRefsResolve(deps.scopes, request.tenant_id, dossier);
    assertModelsRegistered(deps.models, dossier);

    const { row } = loaded;
    return inRegistryTx(deps.pool, request.tenant_id, [row.memory_space_id], async (client): Promise<RegisterEvalResult> => {
      await lockExpert(client, request.tenant_id, row.expert_id);
      const own = (await chainRows(client, request.tenant_id, row.expert_id)).filter((t) => t.version_id === row.version_id);
      if (isRecalled(own.map((t) => t.kind))) throw new Denial("version_recalled");
      const chain = await loadAcceptedChain(client, request.tenant_id, row.expert_id);
      const evaluated = evaluateWithChain(loaded, dossier, submission.task_content, chain, deps.clock.now());
      if (Buffer.byteLength(evaluated.envelope_json, "utf8") > MAX_ENVELOPE_BYTES) throw new Denial("pack_too_large", "envelope");
      const evalId = `dossier-${evaluated.envelope_digest.slice(0, 40)}`;
      const key = request.idempotency_key ?? `eval:${row.version_id}:${evaluated.envelope_digest.slice(0, 32)}`;
      const plan: EvalPlan = {
        expert_id: row.expert_id,
        version_id: row.version_id,
        eval_id: evalId,
        envelope_digest: evaluated.envelope_digest,
        gate_ok: evaluated.gate_ok,
        gate_codes: evaluated.gate_codes,
        suite_count: dossier.suites.length,
        task_count: submission.task_content.length,
        risk_class: row.risk_class
      };
      const existing = await findEvalByKeyOrId(client, request.tenant_id, key, evalId);
      if (existing !== null) {
        if (existing.envelope_digest !== evaluated.envelope_digest || existing.version_id !== row.version_id) throw new Denial("idempotency_conflict");
        // den LAGREDE portvurderingen (nå-vurderingen kan avvike, men det er raden publiseringen leser; et annet utfall krever en ny eval-kjøring)
        return { ok: true, outcome: "already_registered", plan: { ...plan, eval_id: existing.eval_id, gate_ok: existing.gate_ok === true, gate_codes: existing.gate_codes } };
      }
      if (request.dry_run === true) return { ok: true, outcome: "would_register", plan };
      await insertDossierEval(client, request.tenant_id, {
        eval_id: evalId, expert_id: row.expert_id, version_id: row.version_id, space: row.memory_space_id, envelope_json: evaluated.envelope_json, envelope_digest: evaluated.envelope_digest,
        gate_ok: evaluated.gate_ok, gate_codes: evaluated.gate_codes, idempotency_key: key, meta
      });
      await writeAudit(
        client,
        { tenant_id: request.tenant_id, person_id: request.person_id },
        {
          type: "expertise.eval_registered",
          decision: "allow",
          tool_id: "expertise",
          action: "register_eval",
          capability_class: "B",
          payload: { expert_id: row.expert_id, version_id: row.version_id, eval_id: evalId, envelope_digest: evaluated.envelope_digest, gate_ok: evaluated.gate_ok, gate_codes: evaluated.gate_codes.slice(0, 50), suite_count: plan.suite_count, task_count: plan.task_count },
          ...(meta.task_id === null ? {} : { task_id: meta.task_id })
        }
      );
      return { ok: true, outcome: "registered", plan };
    });
  });
}
