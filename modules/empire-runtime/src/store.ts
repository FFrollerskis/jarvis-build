import type pg from "pg";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { TierSchema, evaluateTierChange, maxTier, tierPolicyDigest, tierRank, type EntityLifecycle, type Tier, type TierInputs } from "@jarvis/empire";
import { deriveInventory, type ConnectorCapabilityCatalog, type DerivedInventory, type InventoryRejection } from "./inventory.ts";
import { readInventoryFacts } from "./inventory-source.ts";

/** Nivået i en forespørsel (T1-T4), ellers `null`. En funksjon her, ikke en re-eksport i barrelen: en re-eksportert verdi fra den beskyttede pakken kunne byttes ut uten å røre den. */
export function parseTier(value: unknown): Tier | null {
  const parsed = TierSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * WP-MCE1: registeret `entity_security_tiers` (migrasjon 191). ÉN skrivevei: `reconcileTier` (deterministisk tildeling og HEVING) og `applyOwnerTierChange` (eierens klasse D-endring; kalles KUN etter at PolicyGateway har
 * tillatt og forbrukt godkjenningen). Ingen annen kode skriver tabellene, og ingen senking skjer uten godkjenning (databasen håndhever det også).
 *
 * «Uavklart» (ingen organisasjonsprofil, uleselig kilde eller en ukjent verdi i inventaret) gir INGEN skriving og ingen effektiv tier: ingen tildeling og ingen grant.
 */

export const EMPIRE_TOOL_ID = "empire_tier";
export const EMPIRE_SET_TIER_ACTION = "set_tier";
export const EMPIRE_GET_TIER_ACTION = "get_state";
/** Lengste engangs-ID som kan lagres som `approval_ref` (CHECK i migrasjon 191). En lengre ID avvises FØR godkjenningen forbrukes. */
export const EMPIRE_APPROVAL_REF_MAX = 200;

export const EMPIRE_AUDIT_TYPES = Object.freeze({
  assigned: "empire.tier_assigned",
  raised: "empire.tier_raised",
  floor_changed: "empire.tier_floor_changed",
  changed: "empire.tier_changed",
  change_denied: "empire.tier_change_denied"
});

export type TierSource = "api" | "cli" | "connection";

/** Hvem som utløste skrivingen (revisjon og merking). `person_id` er «system» når ingen person står bak. */
export interface TierActor {
  readonly person_id: string;
  readonly source: TierSource;
  readonly session_id?: string;
  readonly device_id?: string;
  readonly task_id?: string;
}

export interface TierRecord {
  readonly tenant_id: string;
  readonly tier: Tier;
  readonly floor: Tier;
  readonly floor_reasons: readonly string[];
  readonly inventory_digest: string;
  readonly tier_policy_digest: string;
  readonly tier_epoch: number;
  readonly assigned_by_kind: "person" | "system";
  readonly assigned_by: string;
  readonly approval_ref: string | null;
  readonly source: TierSource;
  readonly updated_at: string;
}

export type UnresolvedReason = "no_organization_profile" | "unreadable_source" | InventoryRejection;

export interface TierView {
  readonly tenant_id: string;
  /** `true` = inventaret er lest og tolket. Uavklart betyr ingen tildeling og ingen grant. */
  readonly resolved: boolean;
  readonly unresolved_reason: UnresolvedReason | null;
  readonly lifecycle: EntityLifecycle | null;
  readonly stored: TierRecord | null;
  /** LEVENDE inventar (innganger til gulvet), gulv og årsaker (ikke nødvendigvis det lagrede). */
  readonly inputs: TierInputs | null;
  readonly floor: Tier | null;
  readonly floor_reasons: readonly string[];
  /** Maks(lagret, levende gulv). `null` når uavklart eller ikke tildelt. */
  readonly effective_tier: Tier | null;
  readonly inventory_digest: string | null;
  /** Levende gulv ligger over lagret nivå: heves ved neste avstemming (automatisk og obligatorisk). */
  readonly raise_pending: boolean;
}

export type ReconcileOutcome = "unresolved" | "removed" | "assigned" | "raised" | "floor_changed" | "refreshed" | "unchanged";

export interface ReconcileResult {
  readonly outcome: ReconcileOutcome;
  readonly view: TierView;
}

export interface OwnerTierChange {
  readonly tenant_id: string;
  readonly from_tier: Tier;
  readonly to_tier: Tier;
  /** Avtrykket eieren så (og godkjenningen er bundet til). */
  readonly inventory_digest: string;
  /** Epoken eieren så: en godkjenning er bundet til den, så en senere tilstand med samme nivå og inventar kan ikke tas igjen. */
  readonly tier_epoch: number;
}

export type ChangeRejection = "unresolved" | "not_assigned" | "not_active" | "stale_tier" | "stale_inventory" | "no_change" | "below_floor";

export type ApplyResult = { readonly ok: true; readonly view: TierView } | { readonly ok: false; readonly rejection: ChangeRejection };

type Derivation = { readonly resolved: true; readonly inventory: Extract<DerivedInventory, { ok: true }> } | { readonly resolved: false; readonly reason: UnresolvedReason };

const SYSTEM_RULES = "tier_rules";

class InventoryUnreadable extends Error {
  constructor() {
    super("empire_inventory_unreadable");
    this.name = "InventoryUnreadable";
  }
}

const lockTier = (client: pg.PoolClient, tenantId: string): Promise<unknown> =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_empire_tier:' || $1, 0))", [tenantId]);

async function readRecord(client: pg.PoolClient, tenantId: string, forUpdate = false): Promise<TierRecord | null> {
  const result = await client.query(
    `SELECT tenant_id, tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch::int8 AS tier_epoch, assigned_by_kind, assigned_by, approval_ref, source, updated_at
       FROM entity_security_tiers WHERE tenant_id = $1${forUpdate ? " FOR UPDATE" : ""}`,
    [tenantId]
  );
  const row = result.rows[0] as (Omit<TierRecord, "tier_epoch" | "updated_at"> & { tier_epoch: string; updated_at: Date }) | undefined;
  if (row === undefined) return null;
  return { ...row, tier_epoch: Number(row.tier_epoch), updated_at: row.updated_at.toISOString() };
}

async function deriveInTransaction(client: pg.PoolClient, catalog: ConnectorCapabilityCatalog, tenantId: string): Promise<Derivation> {
  let facts;
  try {
    facts = await readInventoryFacts(client, tenantId);
  } catch {
    throw new InventoryUnreadable();
  }
  if (facts === null) return { resolved: false, reason: "no_organization_profile" };
  const inventory = deriveInventory(tenantId, facts, catalog);
  return inventory.ok ? { resolved: true, inventory } : { resolved: false, reason: inventory.rejection };
}

/** Feil lukket: en feil i lesingen (også i tilkoblingen) er «uavklart», aldri et tomt inventar. */
async function derive(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, tenantId: string): Promise<Derivation> {
  try {
    return await withTenantTransaction(pool, tenantId, (client) => deriveInTransaction(client, catalog, tenantId));
  } catch {
    return { resolved: false, reason: "unreadable_source" };
  }
}

function viewOf(tenantId: string, stored: TierRecord | null, derivation: Derivation): TierView {
  if (!derivation.resolved) {
    return { tenant_id: tenantId, resolved: false, unresolved_reason: derivation.reason, lifecycle: null, stored, inputs: null, floor: null, floor_reasons: [], effective_tier: null, inventory_digest: null, raise_pending: false };
  }
  const { inventory } = derivation;
  return {
    tenant_id: tenantId,
    resolved: true,
    unresolved_reason: null,
    lifecycle: inventory.lifecycle,
    stored,
    inputs: inventory.inputs,
    floor: inventory.floor,
    floor_reasons: inventory.reasons,
    effective_tier: stored === null ? null : maxTier(stored.tier, inventory.floor),
    inventory_digest: inventory.digest,
    raise_pending: stored !== null && tierRank(inventory.floor) > tierRank(stored.tier)
  };
}

/** Ren lesing (ingen skriving): lagret rad og LEVENDE gulv. */
export async function readTierView(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, tenantId: string): Promise<TierView> {
  const stored = await withTenantTransaction(pool, tenantId, (client) => readRecord(client, tenantId));
  return viewOf(tenantId, stored, await derive(pool, catalog, tenantId));
}

/** Som `readTierView`, men `null` når tenanten ikke er en virksomhet (nivå gjelder ikke; for lesevisninger). */
export async function readBusinessTierView(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, tenantId: string): Promise<TierView | null> {
  const business = await withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query("SELECT 1 FROM tenants WHERE tenant_id = $1 AND kind = 'business'", [tenantId]);
    return result.rows.length > 0;
  });
  return business ? readTierView(pool, catalog, tenantId) : null;
}

interface EventInput {
  readonly kind: "assigned" | "forced_raise" | "floor_changed" | "owner_change";
  readonly from_tier: Tier | null;
  readonly to_tier: Tier;
  readonly floor: Tier;
  readonly floor_reasons: readonly string[];
  readonly inventory_digest: string;
  readonly tier_epoch: number;
  readonly actor_kind: "person" | "system";
  readonly actor: string;
  readonly approval_ref: string | null;
}

async function writeEvent(client: pg.PoolClient, tenantId: string, actor: TierActor, event: EventInput): Promise<void> {
  await client.query(
    `INSERT INTO entity_security_tier_events
       (tenant_id, kind, from_tier, to_tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, actor_kind, actor, approval_ref, source, session_id, task_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      tenantId, event.kind, event.from_tier, event.to_tier, event.floor, [...event.floor_reasons], event.inventory_digest, tierPolicyDigest(), event.tier_epoch,
      event.actor_kind, event.actor, event.approval_ref, actor.source, actor.session_id ?? null, actor.task_id ?? null
    ]
  );
}

async function audit(
  client: pg.PoolClient,
  tenantId: string,
  actor: TierActor,
  entry: { readonly type: string; readonly decision: "ALLOW" | "DENY"; readonly reason: string; readonly action: string; readonly capability_class?: "D"; readonly payload: Record<string, unknown> }
): Promise<void> {
  await writeAudit(
    client,
    { tenant_id: tenantId, person_id: actor.person_id, ...(actor.session_id !== undefined ? { session_id: actor.session_id } : {}), ...(actor.device_id !== undefined ? { device_id: actor.device_id } : {}) },
    {
      type: entry.type,
      decision: entry.decision,
      reason: entry.reason,
      tool_id: EMPIRE_TOOL_ID,
      action: entry.action,
      ...(entry.capability_class !== undefined ? { capability_class: entry.capability_class } : {}),
      payload: { source: actor.source, ...entry.payload },
      ...(actor.task_id !== undefined ? { task_id: actor.task_id } : {})
    }
  );
}

const sameReasons = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Deterministisk avstemming av ÉN virksomhet, i én transaksjon under lås: første tildeling (nivå = gulv, epoke 1), tvungen HEVING når gulvet er over lagret nivå (epoke +1, hendelse, revisjon) og oppdatering av det lagrede gulvet.
 * Aldri en senking. Uavklart eller fjernet virksomhet uten rad: ingenting skrives.
 */
export async function reconcileTier(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, tenantId: string, actor: TierActor): Promise<ReconcileResult> {
  try {
    return await withTenantTransaction(pool, tenantId, async (client): Promise<ReconcileResult> => {
      await lockTier(client, tenantId);
      const derivation = await deriveInTransaction(client, catalog, tenantId);
      const stored = await readRecord(client, tenantId, true);
      if (!derivation.resolved) return { outcome: "unresolved", view: viewOf(tenantId, stored, derivation) };
      const { inventory } = derivation;
      const done = async (outcome: ReconcileOutcome): Promise<ReconcileResult> => ({ outcome, view: viewOf(tenantId, await readRecord(client, tenantId), derivation) });

      if (stored === null) {
        if (inventory.lifecycle === "removed") return { outcome: "removed", view: viewOf(tenantId, null, derivation) };
        await client.query(
          `INSERT INTO entity_security_tiers
             (tenant_id, tier, floor, floor_reasons, inventory_digest, tier_policy_digest, tier_epoch, assigned_by_kind, assigned_by, source, session_id, task_id)
           VALUES ($1, $2, $2, $3, $4, $5, 1, 'system', $6, $7, $8, $9)`,
          [tenantId, inventory.floor, [...inventory.reasons], inventory.digest, tierPolicyDigest(), SYSTEM_RULES, actor.source, actor.session_id ?? null, actor.task_id ?? null]
        );
        await writeEvent(client, tenantId, actor, {
          kind: "assigned", from_tier: null, to_tier: inventory.floor, floor: inventory.floor, floor_reasons: inventory.reasons, inventory_digest: inventory.digest, tier_epoch: 1,
          actor_kind: "system", actor: SYSTEM_RULES, approval_ref: null
        });
        await audit(client, tenantId, actor, { type: EMPIRE_AUDIT_TYPES.assigned, decision: "ALLOW", reason: "first_assignment", action: "assign", payload: { to_tier: inventory.floor, tier_epoch: 1, inventory_digest: inventory.digest, floor_reasons: inventory.reasons } });
        return done("assigned");
      }

      if (tierRank(inventory.floor) > tierRank(stored.tier)) {
        const epoch = stored.tier_epoch + 1;
        await client.query(
          `UPDATE entity_security_tiers
              SET tier = $2, floor = $2, floor_reasons = $3, inventory_digest = $4, tier_policy_digest = $5, tier_epoch = $6, assigned_by_kind = 'system', assigned_by = $7, approval_ref = NULL, source = $8, session_id = $9, task_id = $10
            WHERE tenant_id = $1`,
          [tenantId, inventory.floor, [...inventory.reasons], inventory.digest, tierPolicyDigest(), epoch, SYSTEM_RULES, actor.source, actor.session_id ?? null, actor.task_id ?? null]
        );
        await writeEvent(client, tenantId, actor, {
          kind: "forced_raise", from_tier: stored.tier, to_tier: inventory.floor, floor: inventory.floor, floor_reasons: inventory.reasons, inventory_digest: inventory.digest, tier_epoch: epoch,
          actor_kind: "system", actor: SYSTEM_RULES, approval_ref: null
        });
        await audit(client, tenantId, actor, { type: EMPIRE_AUDIT_TYPES.raised, decision: "ALLOW", reason: "floor_above_stored_tier", action: "raise", payload: { from_tier: stored.tier, to_tier: inventory.floor, tier_epoch: epoch, inventory_digest: inventory.digest, floor_reasons: inventory.reasons } });
        return done("raised");
      }

      const floorChanged = inventory.floor !== stored.floor;
      if (!floorChanged && inventory.digest === stored.inventory_digest && stored.tier_policy_digest === tierPolicyDigest() && sameReasons(stored.floor_reasons, inventory.reasons)) {
        return { outcome: "unchanged", view: viewOf(tenantId, stored, derivation) };
      }
      await client.query(
        "UPDATE entity_security_tiers SET floor = $2, floor_reasons = $3, inventory_digest = $4, tier_policy_digest = $5 WHERE tenant_id = $1",
        [tenantId, inventory.floor, [...inventory.reasons], inventory.digest, tierPolicyDigest()]
      );
      if (!floorChanged) return done("refreshed");
      await writeEvent(client, tenantId, actor, {
        kind: "floor_changed", from_tier: stored.tier, to_tier: stored.tier, floor: inventory.floor, floor_reasons: inventory.reasons, inventory_digest: inventory.digest, tier_epoch: stored.tier_epoch,
        actor_kind: "system", actor: SYSTEM_RULES, approval_ref: null
      });
      await audit(client, tenantId, actor, { type: EMPIRE_AUDIT_TYPES.floor_changed, decision: "ALLOW", reason: "floor_changed_tier_kept", action: "refresh", payload: { tier: stored.tier, from_floor: stored.floor, to_floor: inventory.floor, inventory_digest: inventory.digest } });
      return done("floor_changed");
    });
  } catch (err) {
    if (!(err instanceof InventoryUnreadable)) throw err;
    const stored = await withTenantTransaction(pool, tenantId, (client) => readRecord(client, tenantId));
    return { outcome: "unresolved", view: viewOf(tenantId, stored, { resolved: false, reason: "unreadable_source" }) };
  }
}

/**
 * REN kontroll av en ønsket eierendring mot en visning (brukes før godkjenningen brennes OG igjen under lås før skriving): virksomheten er avklart og aktiv, har et lagret nivå, `from_tier` og inventaravtrykket er det eieren så, nivået endres
 * og går aldri under det levende gulvet (heller ikke med godkjenning). Returnerer `null` når endringen kan gjennomføres.
 */
export function ownerChangeRejection(change: OwnerTierChange, view: TierView): ChangeRejection | null {
  if (!view.resolved || view.inputs === null) return "unresolved";
  if (view.stored === null) return "not_assigned";
  if (view.lifecycle !== "active") return "not_active";
  if (change.from_tier !== view.stored.tier || change.tier_epoch !== view.stored.tier_epoch) return "stale_tier";
  if (change.inventory_digest !== view.inventory_digest) return "stale_inventory";
  const decision = evaluateTierChange(view.stored.tier, change.to_tier, { inputs: view.inputs });
  switch (decision.outcome) {
    case "requires_class_d":
      return null;
    case "no_change":
      return "no_change";
    case "denied_below_floor":
      return "below_floor";
    case "forced_reclassification":
      return "stale_tier"; // gulvet er over lagret nivå: avstemmingen skal heve først
  }
}

/** Forhåndskontroll uten skriving (PolicyGateway kalles bare når endringen kan gjennomføres, så en godkjenning brennes ikke forgjeves). */
export async function previewOwnerTierChange(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, change: OwnerTierChange): Promise<ChangeRejection | null> {
  const stored = await withTenantTransaction(pool, change.tenant_id, (client) => readRecord(client, change.tenant_id));
  return ownerChangeRejection(change, viewOf(change.tenant_id, stored, await derive(pool, catalog, change.tenant_id)));
}

/**
 * Eierens klasse D-endring. KALLES KUN etter at PolicyGateway har tillatt `empire_tier.set_tier` (klasse D) og godkjenningen er forbrukt; `approvalRef` er engangs-ID-en. Alt kontrolleres på nytt under lås; databasen krever i tillegg
 * den forbrukte raden i `approvals`.
 */
export async function applyOwnerTierChange(pool: pg.Pool, catalog: ConnectorCapabilityCatalog, change: OwnerTierChange, actor: TierActor, approvalRef: string): Promise<ApplyResult> {
  try {
    return await withTenantTransaction(pool, change.tenant_id, async (client): Promise<ApplyResult> => {
      await lockTier(client, change.tenant_id);
      const derivation = await deriveInTransaction(client, catalog, change.tenant_id);
      const stored = await readRecord(client, change.tenant_id, true);
      const rejection = ownerChangeRejection(change, viewOf(change.tenant_id, stored, derivation));
      if (rejection !== null || !derivation.resolved) return { ok: false, rejection: rejection ?? "unresolved" };
      const { inventory } = derivation;
      const current = stored as TierRecord;
      const epoch = current.tier_epoch + 1;
      await client.query(
        `UPDATE entity_security_tiers
            SET tier = $2, floor = $3, floor_reasons = $4, inventory_digest = $5, tier_policy_digest = $6, tier_epoch = $7, assigned_by_kind = 'person', assigned_by = $8, approval_ref = $9, source = $10, session_id = $11, task_id = $12
          WHERE tenant_id = $1`,
        [change.tenant_id, change.to_tier, inventory.floor, [...inventory.reasons], inventory.digest, tierPolicyDigest(), epoch, actor.person_id, approvalRef, actor.source, actor.session_id ?? null, actor.task_id ?? null]
      );
      await writeEvent(client, change.tenant_id, actor, {
        kind: "owner_change", from_tier: current.tier, to_tier: change.to_tier, floor: inventory.floor, floor_reasons: inventory.reasons, inventory_digest: inventory.digest, tier_epoch: epoch,
        actor_kind: "person", actor: actor.person_id, approval_ref: approvalRef
      });
      await audit(client, change.tenant_id, actor, {
        type: EMPIRE_AUDIT_TYPES.changed, decision: "ALLOW", reason: "owner_class_d_approved", action: EMPIRE_SET_TIER_ACTION, capability_class: "D",
        payload: { from_tier: current.tier, to_tier: change.to_tier, floor: inventory.floor, tier_epoch: epoch, inventory_digest: inventory.digest, approval_ref: approvalRef }
      });
      return { ok: true, view: viewOf(change.tenant_id, await readRecord(client, change.tenant_id), derivation) };
    });
  } catch (err) {
    if (!(err instanceof InventoryUnreadable)) throw err;
    return { ok: false, rejection: "unresolved" };
  }
}

/** Revisjon av et avslått forsøk (best innsats: en feil her endrer aldri avslaget). */
export async function auditTierChangeDenied(pool: pg.Pool, tenantId: string, actor: TierActor, reason: string, change: Partial<OwnerTierChange>): Promise<void> {
  try {
    await withTenantTransaction(pool, tenantId, (client) =>
      audit(client, tenantId, actor, {
        type: EMPIRE_AUDIT_TYPES.change_denied, decision: "DENY", reason, action: EMPIRE_SET_TIER_ACTION, capability_class: "D",
        payload: { ...(change.from_tier !== undefined ? { from_tier: change.from_tier } : {}), ...(change.to_tier !== undefined ? { to_tier: change.to_tier } : {}) }
      })
    );
  } catch {
    console.error(JSON.stringify({ msg: "empire_denial_audit_failed" }));
  }
}

/** Alle tenanter med organisasjonsprofil (kun admin-pool/CLI: RLS gir runtime kun egen tenant). */
export async function listOrganizationTenants(adminPool: pg.Pool): Promise<string[]> {
  const result = await adminPool.query("SELECT tenant_id FROM organizations ORDER BY tenant_id");
  return (result.rows as { tenant_id: string }[]).map((r) => r.tenant_id);
}
