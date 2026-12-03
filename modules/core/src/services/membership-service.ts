import type pg from "pg";
import {
  isMembershipStatus,
  membershipTransitionAllowed,
  normalizeOrgReason,
  ORG_REASON_MAX,
  parseMembershipLimits,
  validateOrgRoleAssignment,
  type OrgRoleAssignmentDenialCode
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit, type AuditSubject } from "./audit-writer.ts";
import { clipRedacted } from "./secret-scan.ts";

/**
 * WP-MC2 (HF3 §3.1/§17.1, D-497): ENDRING av medlemskap v2 (`person_tenants`): status, typede roller, grenser og gyldighetsvindu. All validering er REN logikk i `@jarvis/contracts` (status-maskinen, rollevokabularet, grense-skjemaet);
 * epoken (`membership_epoch`) økes av DATABASEVAKTEN (migrasjon 160) ved hver reell endring og kan aldri skrives herfra; denne tjenesten leser den bare tilbake. Hver vellykket endring skriver én audit-rad (`membership.*_changed`,
 * uten årsakstekst), hvert avslag én DENY-rad (`membership.change_denied`).
 *
 * INVARIANT «aldri uten en brukbar eier»: en endring som ville tatt bort den SISTE brukbare eieren (aktiv, innenfor vinduet, med eierrolle) avvises (`last_active_owner`) og rulles tilbake. Radene låses i fast rekkefølge (alle eier-rader
 * og målraden i ÉN setning, sortert på person_id), så to samtidige fjerninger av to eiere aldri kan lykkes begge. Er organisasjonen uten brukbar eier fra før (uavklarte eldre data), er invarianten ikke i spill.
 *
 * Hvem som får kjøre den: som `OrgLifecycleService` - MC-2 har ingen rute; tjenesten kjøres med en ADMIN-tilkobling av eieren selv. Runtime-rollen har ingen UPDATE-grant på `person_tenants` (minste privilegium) og feiler med
 * `permission denied`. Autoritetsreglene (hva en rolle får lov til) er WP-MC7; her har ingen rolle atferd.
 */

export type MembershipDenialCode =
  | "membership_not_found"
  | "actor_invalid"
  | "last_active_owner"
  | "unknown_status"
  | "same_status"
  | "illegal_transition"
  | "reason_required"
  | "reason_invalid"
  | OrgRoleAssignmentDenialCode
  | "limits_invalid"
  | "validity_invalid";

export type MembershipChangeOutcome =
  | { ok: true; membership_epoch: number; previous_epoch: number; changed: boolean }
  | { ok: false; code: MembershipDenialCode };

interface MembershipChangeBase {
  tenant_id: string;
  person_id: string;
  /** Den som utfører endringen (eieren). Må finnes i `people`; skrives i audit. */
  actor_person_id: string;
  session_id?: string;
  device_id?: string;
}

interface LockedRow {
  person_id: string;
  role: string;
  org_roles: string[];
  status: string;
  valid_from: Date | null;
  valid_to: Date | null;
  limits: Record<string, unknown>;
  membership_epoch: string;
  usable_owner: boolean;
}

/** «Brukbar eier» = aktiv, innenfor vinduet og eier etter de EFFEKTIVE rollene (typede roller vinner; ellers kun den eldre `owner`) - samme regel som `effectiveOrgRoles` i contracts, i SQL. */
const OWNER_SQL = "((cardinality(org_roles) > 0 AND 'owner' = ANY(org_roles)) OR (cardinality(org_roles) = 0 AND role = 'owner'))";
const USABLE_OWNER_SQL = `(status = 'active' AND (valid_from IS NULL OR valid_from <= now()) AND (valid_to IS NULL OR valid_to > now()) AND ${OWNER_SQL})`;

type Plan =
  | { deny: MembershipDenialCode }
  | { noop: true }
  | { noop?: false; set: string; params: unknown[]; audit: { type: string; reason: string; payload: Record<string, unknown> } };

class LastOwnerRollback extends Error {
  constructor() {
    super("last_active_owner");
  }
}

const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(value);
};
const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export class MembershipService {
  constructor(private readonly pool: pg.Pool) {}

  /** Statusendring (lovlige par fra `MEMBERSHIP_STATUS_PAIRS`); en årsak er ALLTID påkrevd (lagres i `status_reason`, ikke i audit). */
  setStatus(input: MembershipChangeBase & { to: string; reason: unknown }): Promise<MembershipChangeOutcome> {
    return this.change("status", input, (row) => {
      if (!isMembershipStatus(input.to)) return { deny: "unknown_status" };
      if (input.to === row.status) return { deny: "same_status" };
      if (!membershipTransitionAllowed(row.status, input.to)) return { deny: "illegal_transition" };
      const reason = normalizeOrgReason(input.reason);
      if (!reason.ok) return { deny: reason.code };
      return { set: "status = $3, status_reason = $4", params: [input.to, clipRedacted(reason.reason, ORG_REASON_MAX)], audit: { type: "membership.status_changed", reason: `${row.status}>${input.to}`, payload: { from: row.status, to: input.to } } };
    });
  }

  /** Typede roller (kun Day-1-aktiverte; kanonisk rekkefølge). Samme sett = ingen endring og ingen ny epoke. */
  setRoles(input: MembershipChangeBase & { roles: unknown }): Promise<MembershipChangeOutcome> {
    return this.change("roles", input, (row) => {
      const assignment = validateOrgRoleAssignment(input.roles);
      if (!assignment.ok) return { deny: assignment.code };
      if (stableStringify(row.org_roles) === stableStringify(assignment.roles)) return { noop: true };
      return { set: "org_roles = $3::text[]", params: [[...assignment.roles]], audit: { type: "membership.roles_changed", reason: "roles_changed", payload: { from: row.org_roles, to: [...assignment.roles] } } };
    });
  }

  /** Grenser (`MembershipLimitsSchema`). Et tomt objekt nullstiller. Modellert, ikke håndhevet i MC-2. */
  setLimits(input: MembershipChangeBase & { limits: unknown }): Promise<MembershipChangeOutcome> {
    return this.change("limits", input, (row) => {
      const parsed = parseMembershipLimits(input.limits);
      if (!parsed.ok) return { deny: parsed.code };
      if (stableStringify(row.limits) === stableStringify(parsed.limits)) return { noop: true };
      return { set: "limits = $3::jsonb", params: [JSON.stringify(parsed.limits)], audit: { type: "membership.limits_changed", reason: "limits_changed", payload: {} } };
    });
  }

  /** Gyldighetsvindu (`valid_from <= nå < valid_to`; `null` = ubegrenset). `valid_to` må være etter `valid_from`. */
  setValidity(input: MembershipChangeBase & { valid_from: Date | null; valid_to: Date | null }): Promise<MembershipChangeOutcome> {
    return this.change("validity", input, (row) => {
      const { valid_from: from, valid_to: to } = input;
      const bad = (d: Date | null): boolean => d !== null && !(d instanceof Date && Number.isFinite(d.getTime()));
      if (bad(from) || bad(to) || (from !== null && to !== null && to.getTime() <= from.getTime())) return { deny: "validity_invalid" };
      if (iso(row.valid_from) === iso(from) && iso(row.valid_to) === iso(to)) return { noop: true };
      return { set: "valid_from = $3, valid_to = $4", params: [from, to], audit: { type: "membership.validity_changed", reason: "validity_changed", payload: { valid_from: iso(from), valid_to: iso(to) } } };
    });
  }

  private async change(kind: string, input: MembershipChangeBase, plan: (row: LockedRow) => Plan): Promise<MembershipChangeOutcome> {
    const subject: AuditSubject = {
      tenant_id: input.tenant_id,
      person_id: input.actor_person_id,
      ...(input.session_id !== undefined ? { session_id: input.session_id } : {}),
      ...(input.device_id !== undefined ? { device_id: input.device_id } : {})
    };
    const denied = async (client: pg.PoolClient, code: MembershipDenialCode): Promise<MembershipChangeOutcome> => {
      await writeAudit(client, subject, { type: "membership.change_denied", decision: "DENY", reason: code, payload: { operation: kind, target: input.person_id.slice(0, 80) } });
      return { ok: false, code };
    };
    try {
      return await withTenantTransaction(this.pool, input.tenant_id, async (client): Promise<MembershipChangeOutcome> => {
        const actor = await client.query("SELECT 1 FROM people WHERE person_id = $1", [input.actor_person_id]);
        if (actor.rowCount === 0) return { ok: false, code: "actor_invalid" };
        // Målraden og ALLE eier-rader låses i ÉN setning, sortert: samme rekkefølge for alle kallere (ingen vranglås), og invarianten måles mot låste rader.
        const locked = await client.query(
          `SELECT person_id, role, org_roles, status, valid_from, valid_to, limits, membership_epoch, ${USABLE_OWNER_SQL} AS usable_owner
             FROM person_tenants
            WHERE tenant_id = $1 AND (person_id = $2 OR ${OWNER_SQL})
            ORDER BY person_id
              FOR UPDATE`,
          [input.tenant_id, input.person_id]
        );
        const rows = locked.rows as LockedRow[];
        const row = rows.find((r) => r.person_id === input.person_id);
        if (row === undefined) return denied(client, "membership_not_found");
        const ownersBefore = rows.filter((r) => r.usable_owner).length;
        const decided = plan(row);
        if ("deny" in decided) return denied(client, decided.deny);
        const before = Number(row.membership_epoch);
        if (decided.noop === true) return { ok: true, membership_epoch: before, previous_epoch: before, changed: false };
        const updated = await client.query(`UPDATE person_tenants SET ${decided.set} WHERE person_id = $1 AND tenant_id = $2 RETURNING membership_epoch`, [input.person_id, input.tenant_id, ...decided.params]);
        const after = Number((updated.rows[0] as { membership_epoch: string }).membership_epoch);
        if (ownersBefore > 0) {
          const remaining = await client.query(`SELECT count(*)::int AS n FROM person_tenants WHERE tenant_id = $1 AND ${USABLE_OWNER_SQL}`, [input.tenant_id]);
          if ((remaining.rows[0] as { n: number }).n === 0) throw new LastOwnerRollback();
        }
        await writeAudit(client, subject, {
          type: decided.audit.type,
          decision: "ALLOW",
          reason: decided.audit.reason,
          payload: { person_id: input.person_id, ...decided.audit.payload, epoch_before: before, epoch_after: after }
        });
        return { ok: true, membership_epoch: after, previous_epoch: before, changed: true };
      });
    } catch (err) {
      if (err instanceof LastOwnerRollback) {
        // Transaksjonen er rullet tilbake (ingen endring); selve avslaget revideres i en egen, kort transaksjon.
        return withTenantTransaction(this.pool, input.tenant_id, (client) => denied(client, "last_active_owner"));
      }
      throw err;
    }
  }
}
