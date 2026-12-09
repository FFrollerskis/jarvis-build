import type pg from "pg";
import { canonicalStringify, type CapabilityActivationClass, type CapabilityActorKind, type CapabilityState, type CapabilityOrigin, type JsonValue } from "@jarvis/contracts";
import { canonicalSpecText, parseSkillSpec, specHash, type SkillSpec } from "../../src/skill.ts";
import { tryQuery, type DbFailure } from "./db.ts";

/**
 * Rå SQL-hjelpere for databasens BACKSTOP-tester: de omgår tjenestelaget helt (ingen TypeScript-vakt), slik at det er triggerne i migrasjon 284 som avgjør. Alt kjøres som en rolle som holder `jarvis_app`-rettigheter.
 */
export const SHA = (c: string): string => c.repeat(64);
export const SUITE = { suite_id: "golden-suite", digest: SHA("a") } as const;

export const specOf = (over: Record<string, unknown> = {}): SkillSpec => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: SUITE, ...over });

export type EvidenceKind = "registration" | "baseline" | "sandbox_run" | "eval_result" | "owner_approval" | "canary" | "deprecation";

/** Gyldig bevis av en gitt type (mot en versjon med `SUITE`); `over` overstyrer felt. */
export function evidenceOf(kind: EvidenceKind, over: Record<string, JsonValue> = {}): Record<string, JsonValue> {
  const base: Record<EvidenceKind, Record<string, JsonValue>> = {
    registration: { kind: "registration", source_ref: "radar.item-1" },
    baseline: { kind: "baseline", baseline_digest: SHA("b"), catalog_ref: "catalog.v1" },
    sandbox_run: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" },
    eval_result: { kind: "eval_result", run_ref: "evalrun.1", suite_id: SUITE.suite_id, suite_digest: SUITE.digest, result: "pass" },
    owner_approval: { kind: "owner_approval", approval_ref: "appr.1", approver_ref: "user:owner-1", issued_at: "2026-12-01T10:00:00.000Z", expires_at: "2026-12-01T10:04:00.000Z" },
    canary: { kind: "canary", canary_ref: "canary.1", result: "pass" },
    deprecation: { kind: "deprecation", reason_code: "owner_decision" }
  };
  return { ...base[kind], ...over };
}

let counter = 0;
export const nextKey = (prefix = "k"): string => {
  counter += 1;
  return `${prefix}.${counter}`;
};

export interface RawTransition {
  readonly id: string;
  readonly version: string;
  readonly from: CapabilityState | null;
  readonly to: CapabilityState;
  readonly actor: CapabilityActorKind;
  readonly evidence: Record<string, JsonValue>;
  readonly approval_ref?: string | null;
  readonly idempotency_key?: string;
  readonly actor_ref?: string;
  readonly source?: string;
  /** Kolonner kallere IKKE skal kunne bestemme (triggeren overstyrer): sendes likevel for å bevise det. */
  readonly extra?: Record<string, unknown>;
}

export async function insertSkillRaw(client: pg.ClientBase, tenant: string, id: string, slug: string, origin: CapabilityOrigin): Promise<DbFailure | null> {
  return tryQuery(client, "INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, $3, $4)", [tenant, id, slug, origin]);
}

export async function insertVersionRaw(
  client: pg.ClientBase,
  tenant: string,
  id: string,
  version: string,
  spec: SkillSpec,
  classes: { activation_class: CapabilityActivationClass; risk_class: "A" | "B" | "C" | "D" } = { activation_class: "E1", risk_class: "A" },
  override: Record<string, unknown> = {}
): Promise<DbFailure | null> {
  const text = canonicalSpecText(spec);
  const row: Record<string, unknown> = {
    tenant_id: tenant, ev_capability_id: id, version, spec: text, spec_hash: specHash(spec), activation_class: classes.activation_class, risk_class: classes.risk_class,
    eval_suite_id: spec.eval_suite_ref?.suite_id ?? null, eval_suite_digest: spec.eval_suite_ref?.digest ?? null, ...override
  };
  const cols = Object.keys(row);
  return tryQuery(client, `INSERT INTO capability_registry_versions (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
}

export async function insertTransitionRaw(client: pg.ClientBase, tenant: string, t: RawTransition): Promise<DbFailure | null> {
  const row: Record<string, unknown> = {
    tenant_id: tenant, ev_capability_id: t.id, version: t.version, from_state: t.from, to_state: t.to, actor_kind: t.actor, actor_ref: t.actor_ref ?? (t.actor === "owner" ? "user:owner-1" : "service:pipeline-1"),
    source: t.source ?? "ev.test", approval_ref: t.approval_ref ?? null, idempotency_key: t.idempotency_key ?? nextKey("idem"), evidence: canonicalStringify(t.evidence), ...(t.extra ?? {})
  };
  const cols = Object.keys(row);
  return tryQuery(client, `INSERT INTO capability_registry_transitions (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
}

/** Evidensen og aktøren en LOVLIG overgang bruker (brukes til å nå en tilstand via den lovlige veien, rått). */
export function legalStep(from: CapabilityState | null, to: CapabilityState, activationClass: CapabilityActivationClass): { actor: CapabilityActorKind; evidence: Record<string, JsonValue>; approval_ref: string | null } {
  if (from === null && to === "DISCOVERED") return { actor: "discovery", evidence: evidenceOf("registration"), approval_ref: null };
  if (from === null && to === "ACTIVE") return { actor: "system_seed", evidence: evidenceOf("baseline"), approval_ref: null };
  if (to === "SANDBOX") return { actor: "discovery", evidence: evidenceOf("sandbox_run"), approval_ref: null };
  if (to === "VERIFIED") return { actor: "release_pipeline", evidence: evidenceOf("eval_result"), approval_ref: null };
  if (to === "APPROVED") {
    const ref = nextKey("appr");
    return { actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: ref }), approval_ref: ref };
  }
  if (to === "ACTIVE") {
    if (activationClass === "E1") return { actor: "release_pipeline", evidence: evidenceOf("canary"), approval_ref: null };
    const ref = nextKey("appr");
    return { actor: "owner", evidence: evidenceOf("owner_approval", { approval_ref: ref }), approval_ref: ref };
  }
  return { actor: "owner", evidence: evidenceOf("deprecation"), approval_ref: null };
}

const PATH: readonly CapabilityState[] = ["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"];

/** Oppretter skill + versjon + opprettelsesrad (som `discovery`), og går den lovlige veien til `target` (rå innsettinger; kaster ved en uventet avvisning). Må kjøres i en åpen transaksjon med tenant-kontekst. */
export async function createRaw(
  client: pg.ClientBase,
  tenant: string,
  input: { id: string; slug: string; version?: string; target: CapabilityState; activation_class?: CapabilityActivationClass; spec?: SkillSpec; origin?: CapabilityOrigin; create?: boolean }
): Promise<void> {
  const version = input.version ?? "1.0.0";
  const activationClass = input.activation_class ?? "E1";
  const spec = input.spec ?? specOf();
  const fail = (what: string, f: DbFailure | null): void => {
    if (f !== null) throw new Error(`createRaw ${what}: ${f.message}`);
  };
  if (input.create !== false) fail("skill", await insertSkillRaw(client, tenant, input.id, input.slug, input.origin ?? "discovered"));
  fail("version", await insertVersionRaw(client, tenant, input.id, version, spec, { activation_class: activationClass, risk_class: "A" }));
  const first = legalStep(null, "DISCOVERED", activationClass);
  fail("DISCOVERED", await insertTransitionRaw(client, tenant, { id: input.id, version, from: null, to: "DISCOVERED", ...first }));
  let from: CapabilityState = "DISCOVERED";
  for (const to of PATH.slice(1)) {
    if (from === input.target) break;
    const step = legalStep(from, to, activationClass);
    fail(to, await insertTransitionRaw(client, tenant, { id: input.id, version, from, to, ...step }));
    from = to;
  }
}
