import type pg from "pg";
import {
  CAPABILITY_PAGE_MAX, CapabilityIdSchema, CapabilityReviewRequestSchema, CapabilityVersionSchema, isReservedCapabilityKey, type CapabilityListOptions, type CapabilityListPage, type CapabilityRegistryReader, type CapabilityReviewRequest,
  type CapabilityReviewResult, type CapabilitySkillSummary, type CapabilitySkillView, type CapabilityState, type CapabilityStateView, type CapabilityTransitionPage, type JsonValue
} from "@jarvis/contracts";
import { writeAudit } from "@jarvis/core";
import { CapabilityRegistryError } from "./errors.ts";
import { cryptoIds, type RegistryIds } from "./ports.ts";
import { compareVersions } from "./skill.ts";
import { findSkillById, inTenant, insertReviewRequest, listSkills, readHead, readTransitionsSince, versionHeads, type SkillRow, type VersionHead } from "./store.ts";

/**
 * WP-EV18 K6: LESE-implementasjonen av `CapabilityRegistryReader` (kontrakten i `@jarvis/contracts`). `get`, `list`, `stateOf`, `head` og `transitionsSince` leser kun; `requestReview` legger en FORESPØRSEL i en egen,
 * append-only tabell og endrer aldri en tilstand (ingen overgang, ingen skrivemetode for ACTIVE finnes på denne flaten). Alt kjører i en tenant-transaksjon (RLS FORCE) via `inTenant`, som fører HVER databasefeil (også en lesing) gjennom
 * `mapDatabaseError`: en leser ser aldri databasens egen tekst, kun en lukket årsak (A-L3).
 */
const DEFAULT_PAGE = 100;
const SEQ = /^\d{1,18}$/;

/** Den virksomme versjonen: den aktive hvis det finnes en, ellers den høyeste (semver). */
function effectiveOf(versions: readonly VersionHead[]): VersionHead | null {
  const active = versions.find((v) => v.state === "ACTIVE");
  if (active !== undefined) return active;
  return [...versions].sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

function summaryOf(skill: SkillRow, versions: readonly VersionHead[]): CapabilitySkillSummary | null {
  const effective = effectiveOf(versions);
  if (effective === null) return null;
  const active = versions.find((v) => v.state === "ACTIVE");
  return { ev_capability_id: skill.ev_capability_id, slug: skill.slug, origin: skill.origin, active_version: active?.version ?? null, effective_version: effective.version, effective_state: effective.state };
}

function viewOf(skill: SkillRow, versions: readonly VersionHead[]): CapabilitySkillView {
  const sorted = [...versions].sort((a, b) => compareVersions(a.version, b.version));
  return {
    ev_capability_id: skill.ev_capability_id,
    slug: skill.slug,
    origin: skill.origin,
    created_at: skill.created_at,
    active_version: sorted.find((v) => v.state === "ACTIVE")?.version ?? null,
    versions: sorted.map((v) => ({
      version: v.version,
      state: v.state,
      spec_hash: v.spec_hash,
      activation_class: v.activation_class,
      risk_class: v.risk_class,
      eval_suite_ref: v.eval_suite_id !== null && v.eval_suite_digest !== null ? { suite_id: v.eval_suite_id, digest: v.eval_suite_digest } : null,
      spec: JSON.parse(v.spec) as Readonly<Record<string, JsonValue>>,
      head_seq: v.head_seq,
      head_hash: v.head_hash
    }))
  };
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE;
  if (!Number.isInteger(limit) || limit < 1) throw new CapabilityRegistryError("spec_invalid", "limit");
  return Math.min(limit, CAPABILITY_PAGE_MAX);
}

export class PgCapabilityRegistryReader implements CapabilityRegistryReader {
  constructor(
    private readonly pool: pg.Pool,
    private readonly ids: RegistryIds = cryptoIds
  ) {}

  async get(tenantId: string, evCapabilityId: string): Promise<CapabilitySkillView | null> {
    if (!CapabilityIdSchema.safeParse(evCapabilityId).success) return null;
    return inTenant(this.pool, tenantId, async (client) => {
      const skill = await findSkillById(client, tenantId, evCapabilityId);
      if (skill === null) return null;
      return viewOf(skill, await versionHeads(client, tenantId, [evCapabilityId]));
    });
  }

  async list(tenantId: string, options: CapabilityListOptions = {}): Promise<CapabilityListPage> {
    const limit = pageLimit(options.limit);
    return inTenant(this.pool, tenantId, async (client) => {
      // sorteres i TypeScript (kodeenhet-rekkefølge) slik at markøren (`after`) betyr det samme uansett databasens kollasjon
      const skills = (await listSkills(client, tenantId)).sort((a, b) => (a.ev_capability_id < b.ev_capability_id ? -1 : a.ev_capability_id > b.ev_capability_id ? 1 : 0));
      const heads = await versionHeads(client, tenantId);
      const byId = new Map<string, VersionHead[]>();
      for (const h of heads) byId.set(h.ev_capability_id, [...(byId.get(h.ev_capability_id) ?? []), h]);
      const out: CapabilitySkillSummary[] = [];
      let nextAfter: string | null = null;
      for (const skill of skills) {
        if (options.after !== undefined && skill.ev_capability_id <= options.after) continue;
        if (options.origin !== undefined && skill.origin !== options.origin) continue;
        const summary = summaryOf(skill, byId.get(skill.ev_capability_id) ?? []);
        if (summary === null) continue;
        if (options.state !== undefined && summary.effective_state !== options.state) continue;
        if (out.length === limit) {
          nextAfter = out[out.length - 1]?.ev_capability_id ?? null;
          break;
        }
        out.push(summary);
      }
      return { skills: out, next_after: nextAfter };
    });
  }

  async stateOf(tenantId: string, evCapabilityId: string, version?: string): Promise<CapabilityStateView | null> {
    if (!CapabilityIdSchema.safeParse(evCapabilityId).success) return null;
    if (version !== undefined && !CapabilityVersionSchema.safeParse(version).success) return null;
    return inTenant(this.pool, tenantId, async (client) => {
      const versions = await versionHeads(client, tenantId, [evCapabilityId]);
      if (versions.length === 0) return null;
      const active = versions.find((v) => v.state === "ACTIVE");
      const chosen = version === undefined ? effectiveOf(versions) : (versions.find((v) => v.version === version) ?? null);
      if (chosen === null) return null;
      return { ev_capability_id: evCapabilityId, version: chosen.version, state: chosen.state as CapabilityState, active_version: active?.version ?? null };
    });
  }

  async head(tenantId: string): Promise<{ seq: string; entry_hash: string } | null> {
    return inTenant(this.pool, tenantId, (client) => readHead(client, tenantId));
  }

  async transitionsSince(tenantId: string, afterSeq: string, limit?: number): Promise<CapabilityTransitionPage> {
    if (typeof afterSeq !== "string" || !SEQ.test(afterSeq)) throw new CapabilityRegistryError("spec_invalid", "after_seq");
    const take = pageLimit(limit);
    return inTenant(this.pool, tenantId, async (client) => {
      const rows = await readTransitionsSince(client, tenantId, afterSeq, take + 1);
      const entries = rows.slice(0, take);
      return {
        entries,
        next_seq: entries.length > 0 ? (entries[entries.length - 1]?.seq ?? afterSeq) : afterSeq,
        head: await readHead(client, tenantId),
        has_more: rows.length > take
      };
    });
  }

  async requestReview(request: CapabilityReviewRequest): Promise<CapabilityReviewResult> {
    const parsed = CapabilityReviewRequestSchema.safeParse(request);
    if (!parsed.success) {
      const onKind = parsed.error.issues.some((i) => i.path[0] === "requested_by" && i.path[1] === "kind");
      throw new CapabilityRegistryError(onKind ? "review_actor_not_allowed" : "spec_invalid", onKind ? undefined : parsed.error.issues[0]?.path.map(String).join("."));
    }
    const r = parsed.data;
    // Aktøren er KALLERENS påstand (leseflaten har ingen identitet; ekte binding til identitet er konsumentens ansvar), men typen og referansen må henge sammen: en person er `user:`, alt annet er `service:` (A-L2/B-L7).
    if ((r.requested_by.kind === "owner") !== r.requested_by.ref.startsWith("user:")) throw new CapabilityRegistryError("review_actor_not_allowed", "actor_ref");
    // Reserverte nøkler (`sup.`, `seed.`) er registerets egne. `drift.` er drift-hjelperens avledede nøkler (`reviewRequestsForDrift`); den svakeste aktøren (læringsprojeksjonen) kan aldri forhåndsbesette dem.
    if (isReservedCapabilityKey(r.idempotency_key) && !(r.idempotency_key.startsWith("drift.") && r.requested_by.kind !== "learning_projection")) throw new CapabilityRegistryError("key_reserved");
    return inTenant(this.pool, r.tenant_id, async (client) => {
      const skill = await findSkillById(client, r.tenant_id, r.ev_capability_id);
      if (skill === null) throw new CapabilityRegistryError("review_target_unknown");
      if (r.version !== undefined) {
        const versions = await versionHeads(client, r.tenant_id, [r.ev_capability_id]);
        if (!versions.some((v) => v.version === r.version)) throw new CapabilityRegistryError("review_target_unknown", "version");
      }
      const result = await insertReviewRequest(client, r.tenant_id, {
        request_id: this.ids.newRequestId(),
        ev_capability_id: r.ev_capability_id,
        version: r.version ?? null,
        requested_by_kind: r.requested_by.kind,
        requested_by_ref: r.requested_by.ref,
        reason_code: r.reason_code,
        evidence_ref: r.evidence_ref ?? null,
        source: r.source,
        task_id: r.task_id ?? null,
        session_id: r.session_id ?? null,
        idempotency_key: r.idempotency_key
      });
      if (result.inserted) {
        const person = r.requested_by.ref.startsWith("user:") ? r.requested_by.ref.slice("user:".length) : "system";
        await writeAudit(
          client,
          { tenant_id: r.tenant_id, person_id: person, ...(r.session_id !== undefined ? { session_id: r.session_id } : {}) },
          {
            type: "capability_registry.review_requested",
            decision: "recorded",
            reason: r.reason_code,
            tool_id: "capability_registry",
            action: "request_review",
            ...(r.task_id !== undefined ? { task_id: r.task_id } : {}),
            payload: { ev_capability_id: r.ev_capability_id, version: r.version ?? null, requested_by_kind: r.requested_by.kind, request_id: result.request_id, source: r.source }
          }
        );
      }
      return result;
    });
  }
}
