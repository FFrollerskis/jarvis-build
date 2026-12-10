import type pg from "pg";
import type { ActivationBinding, CapabilityActor, CapabilityCatalogPort, CapabilityState, CapabilityVersionView } from "@jarvis/contracts";
import { CapabilityRegistryError, type RegistryReason } from "../../src/index.ts";
import { PgCapabilityRegistryReader } from "../../src/reader.ts";
import { CapabilityLifecycleService, type TransitionResult } from "../../src/service.ts";
import { FakeActivationAuthority, FakeCatalog, ManualClock, RecordingPublisher, SequentialIds, standardCatalogEntries } from "./fakes.ts";
import { seedTenants, startRegistryDb, type RegistryDb } from "./db.ts";

/**
 * WP-EV18: felles testoppsett for tjeneste-testene. Én embedded Postgres per testfil; tjenesten og leseren bruker app-poolen (rollen `jarvis_ev18`: medlem av `jarvis_app`, NOSUPERUSER/NOBYPASSRLS), slik runtime ville kjørt.
 * Observasjon og tukling skjer via admin-poolen.
 */
export const OWNER: CapabilityActor = { kind: "owner", ref: "user:owner-1" };
export const DISCOVERY: CapabilityActor = { kind: "discovery", ref: "service:radar-1" };
export const EVOLUTION: CapabilityActor = { kind: "evolution_pipeline", ref: "service:evo-1" };
export const RELEASE: CapabilityActor = { kind: "release_pipeline", ref: "service:release-1" };
export const LEARNING: CapabilityActor = { kind: "learning_projection", ref: "service:learning-1" };
export const SEED: CapabilityActor = { kind: "system_seed", ref: "service:capability-seed" };

export const SUITE = { suite_id: "golden-suite", digest: "a".repeat(64) } as const;
export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";

let counter = 0;
export const key = (prefix = "k"): string => {
  counter += 1;
  return `${prefix}.${counter}`;
};

export interface Ctx {
  readonly db: RegistryDb;
  readonly clock: ManualClock;
  readonly authority: FakeActivationAuthority;
  readonly catalog: FakeCatalog;
  readonly publisher: RecordingPublisher;
  readonly ids: SequentialIds;
  readonly service: CapabilityLifecycleService;
  readonly reader: PgCapabilityRegistryReader;
}

export async function startCtx(prefix: string, tenants: readonly string[] = [TENANT_A, TENANT_B]): Promise<Ctx> {
  const db = await startRegistryDb(prefix);
  await seedTenants(db.adminPool, tenants.map((tenant_id) => ({ tenant_id, person_id: "owner-1" })));
  return makeCtx(db);
}

export function makeCtx(db: RegistryDb, catalogEntries = standardCatalogEntries(), port?: CapabilityCatalogPort): Ctx {
  const clock = new ManualClock();
  const authority = new FakeActivationAuthority();
  const catalog = new FakeCatalog(catalogEntries);
  const publisher = new RecordingPublisher();
  const ids = new SequentialIds();
  // `port` lar en test gi tjenesten en annen katalogport (f.eks. den som leser de ekte registrene) uten å miste den muterbare `ctx.catalog`
  const service = new CapabilityLifecycleService({ pool: db.appPool, clock, authority, catalog: port ?? catalog, ids, events: publisher });
  const reader = new PgCapabilityRegistryReader(db.appPool, ids);
  return { db, clock, authority, catalog, publisher, ids, service, reader };
}

export const specInput = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: SUITE, ...over });

let slugCounter = 0;
export const nextSlug = (prefix = "skill"): string => {
  slugCounter += 1;
  return `${prefix}.n${slugCounter}`;
};

export interface Registered {
  readonly id: string;
  readonly version: string;
  readonly slug: string;
}

/** Registrerer en ny skill (som `discovery`) og returnerer id/versjon/slug. */
export async function register(ctx: Ctx, tenant: string, over: { spec?: Record<string, unknown>; slug?: string; version?: string; actor?: CapabilityActor } = {}): Promise<Registered> {
  const slug = over.slug ?? nextSlug();
  const result = await ctx.service.registerSkill({
    tenant_id: tenant, actor: over.actor ?? DISCOVERY, source: "ev.test", idempotency_key: key("reg"), slug, version: over.version ?? "1.0.0", spec: over.spec ?? specInput(), source_ref: "radar.item-1"
  });
  return { id: result.ev_capability_id, version: result.version, slug };
}

export async function versionView(ctx: Ctx, tenant: string, id: string, version: string): Promise<CapabilityVersionView> {
  const view = await ctx.reader.get(tenant, id);
  const v = view?.versions.find((x) => x.version === version);
  if (v === undefined) throw new Error(`versionView: ${id}@${version} finnes ikke i ${tenant}`);
  return v;
}

export async function stateOfVersion(ctx: Ctx, tenant: string, id: string, version: string): Promise<CapabilityState> {
  return (await versionView(ctx, tenant, id, version)).state;
}

export interface StepOverrides {
  readonly actor?: CapabilityActor;
  readonly evidence?: unknown;
  readonly approval_ref?: string;
  readonly idempotency_key?: string;
  readonly expected_prev_hash?: string;
  readonly task_id?: string;
  readonly session_id?: string;
  /** Hopp over `authority.grant` (godkjenningen registreres ikke; testen styrer porten selv). */
  readonly skipGrant?: boolean;
  /** Bindingen som godkjenningen utstedes for (som standard den ventede). */
  readonly binding?: Partial<ActivationBinding>;
  readonly noEvidence?: boolean;
}

/** Den lovlige veien til `to` fra versjonens nåværende tilstand (riktig aktør, bevis og godkjenning), med mulighet for å overstyre hvert ledd. */
export async function step(ctx: Ctx, tenant: string, id: string, version: string, to: CapabilityState, over: StepOverrides = {}): Promise<TransitionResult> {
  const v = await versionView(ctx, tenant, id, version);
  let actor: CapabilityActor = DISCOVERY;
  let evidence: unknown;
  let approvalRef: string | undefined;
  const needsApproval = to === "APPROVED" || (to === "ACTIVE" && v.activation_class !== "E1");
  if (to === "SANDBOX") {
    actor = DISCOVERY;
    evidence = { kind: "sandbox_run", run_ref: key("run"), credential_scope: "sandbox" };
  } else if (to === "VERIFIED") {
    actor = RELEASE;
    evidence = { kind: "eval_result", run_ref: key("evalrun"), suite_id: v.eval_suite_ref?.suite_id ?? SUITE.suite_id, suite_digest: v.eval_suite_ref?.digest ?? SUITE.digest, result: "pass" };
  } else if (needsApproval) {
    actor = OWNER;
    approvalRef = over.approval_ref ?? key("appr");
    if (over.skipGrant !== true) {
      const binding: ActivationBinding = { tenant_id: tenant, ev_capability_id: id, version, spec_hash: v.spec_hash, target_state: to as "APPROVED" | "ACTIVE", ...(over.binding ?? {}) };
      ctx.authority.grant(approvalRef, binding, ctx.clock.now());
    }
  } else if (to === "ACTIVE") {
    actor = RELEASE;
    evidence = { kind: "canary", canary_ref: key("canary"), result: "pass" };
  } else if (to === "DEPRECATED") {
    actor = OWNER;
    evidence = { kind: "deprecation", reason_code: "owner_decision" };
  }
  const input: Record<string, unknown> = {
    tenant_id: tenant, actor: over.actor ?? actor, source: "ev.test", idempotency_key: over.idempotency_key ?? key("tr"), ev_capability_id: id, version, to_state: to, expected_prev_hash: over.expected_prev_hash ?? v.head_hash,
    ...(over.task_id !== undefined ? { task_id: over.task_id } : {}), ...(over.session_id !== undefined ? { session_id: over.session_id } : {})
  };
  if (over.evidence !== undefined) input["evidence"] = over.evidence;
  else if (evidence !== undefined && over.noEvidence !== true) input["evidence"] = evidence;
  if (approvalRef !== undefined) input["approval_ref"] = approvalRef;
  return ctx.service.transition(input as unknown as Parameters<CapabilityLifecycleService["transition"]>[0]);
}

const NEXT: Readonly<Record<CapabilityState, CapabilityState | null>> = {
  DISCOVERED: "SANDBOX", SANDBOX: "VERIFIED", VERIFIED: "APPROVED", APPROVED: "ACTIVE", ACTIVE: "DEPRECATED", DEPRECATED: null
};

/** Går den lovlige veien fra versjonens nåværende tilstand til `target`. */
export async function walkTo(ctx: Ctx, tenant: string, id: string, version: string, target: CapabilityState): Promise<void> {
  for (;;) {
    const state = await stateOfVersion(ctx, tenant, id, version);
    if (state === target) return;
    const next = NEXT[state];
    if (next === null) throw new Error(`walkTo: ${state} er terminal, kan ikke nå ${target}`);
    await step(ctx, tenant, id, version, next);
  }
}

/** Forventer en lukket registerfeil med denne årsaken (og returnerer den). */
export async function expectReason(promise: Promise<unknown>, reason: RegistryReason): Promise<CapabilityRegistryError> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof CapabilityRegistryError)) throw error;
    if (error.reason !== reason) throw new Error(`forventet årsak ${reason}, fikk ${error.reason}${error.detail === undefined ? "" : ` (${error.detail})`}`);
    return error;
  }
  throw new Error(`forventet avvisning ${reason}, men kallet lyktes`);
}

export async function countRows(pool: pg.Pool, table: string, tenant: string): Promise<number> {
  const r = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE tenant_id = $1`, [tenant]);
  return Number(r.rows[0]?.n ?? "0");
}

export async function auditRows(pool: pg.Pool, tenant: string, type: string): Promise<Array<Record<string, unknown>>> {
  const r = await pool.query("SELECT * FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type]);
  return r.rows;
}
