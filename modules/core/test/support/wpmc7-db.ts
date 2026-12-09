import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  EXTERNAL_TENANT_POLICY_TEMPLATE,
  authorityPolicyDigest,
  signApprovalV2,
  type AuthorityPolicy,
  type JsonValue,
  type SignedApprovalV2
} from "@jarvis/contracts";
import { fingerprintPem } from "@jarvis/core";
import { mc4aHelpers } from "./wpmc4a-db.ts";
import { pemOf, type Mc3Db } from "./wpmc3-fix1-db.ts";

/**
 * WP-MC7: felles DB-sele for authority v2-testene. TO tenants (A = eierens, B = ekstern organisasjon) og FLERE personer pr tenant (eier, økonomi, revisor, system), hver med egen enhet og egen nøkkel; en person som er medlem av BEGGE tenants
 * (to ulike enheter). Alt er sammensatt ved kjøring (nøkler, id-er); ingen faste verdier som ligner hemmeligheter. Kun testhjelper.
 *
 * Rollene brukes som lagret i `person_tenants.org_roles`. Kun owner/viewer_auditor/system er tildelbare via kode i dag (`ORG_ROLES_DAY1_ACTIVE`); `finance` settes her direkte (admin-SQL) for å bevise at policy/verifikator håndterer hele det lukkede vokabularet.
 */

export interface Mc7Actor {
  readonly key: string;
  readonly tenant: string;
  readonly person: string;
  readonly device: string;
  readonly privateKey: KeyObject;
  readonly pem: string;
  readonly fingerprint: string;
  readonly roles: readonly string[];
  readonly limits: Record<string, unknown>;
}

export interface Mc7World {
  readonly db: Mc3Db;
  readonly prefix: string;
  readonly tenantA: string;
  readonly tenantB: string;
  readonly actors: {
    aOwner: Mc7Actor; aFin: Mc7Actor; aAud: Mc7Actor; aOps: Mc7Actor;
    bOwner: Mc7Actor; bFin: Mc7Actor; bAud: Mc7Actor;
    /** Samme PERSON i begge tenants, med to ulike enheter og nøkler. */
    multiA: Mc7Actor; multiB: Mc7Actor;
  };
  /** Eierpersonen (SOVEREIGN i tenant A). */
  readonly ownerPersonId: string;
  signV2(actor: Mc7Actor, input: SignV2Input): SignedApprovalV2;
  setMembership(actor: Mc7Actor, patch: { status?: "active" | "suspended" | "revoked"; roles?: readonly string[]; limits?: Record<string, unknown>; validFrom?: string | null; validTo?: string | null }): Promise<void>;
  epochOf(actor: Mc7Actor): Promise<number>;
  setTrust(actor: Mc7Actor, state: "trusted" | "limited" | "revoked"): Promise<void>;
  rotateKey(actor: Mc7Actor): Promise<{ privateKey: KeyObject; pem: string }>;
  setLifecycle(tenant: string, state: string | null): Promise<void>;
  /** En EKSTRA enhet (egen nøkkel) for samme person og tenant: til tester som ødelegger enheten (tilbakekalling) uten å røre de felles aktørene. */
  addDevice(base: Mc7Actor, label: string): Promise<Mc7Actor>;
  /** Et EKSTRA medlem (egen person, enhet og nøkkel) med en GITT eldre rolleetikett (`person_tenants.role`) og GITTE typede roller (`org_roles`; tom liste = en rad fra før MC-2): til tester av hvordan etiketten og de typede rollene tolkes sammen. */
  addMember(tenant: string, label: string, legacyRole: string, typedRoles: readonly string[]): Promise<Mc7Actor>;
  /** Setter enhetens type og kilde (databasevakten krever tillatelsen; kun admin/test). */
  setDeviceKind(actor: Mc7Actor, kind: string, source: string): Promise<void>;
  /** Gjenoppretter en aktør til utgangstilstanden (aktivt medlemskap med de opprinnelige rollene/grensene, `trusted`, opprinnelig nøkkel). */
  restore(actor: Mc7Actor): Promise<void>;
  publishPolicy(tenant: string, policy: AuthorityPolicy, version?: number): Promise<number>;
  approvalRow(nonce: string): Promise<Record<string, unknown> | undefined>;
  approvalCount(): Promise<number>;
  audits(tenant: string, type: string): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string; session_id: string | null; device_id: string | null; tool_id: string | null; action: string | null; capability_class: string | null; task_id: string | null; trace_id: string | null }>>;
}

export interface SignV2Input {
  tool_id: string;
  action: string;
  parameters: Record<string, JsonValue>;
  requester: Mc7Actor;
  policy_version: number;
  tenant_id?: string;
  amount?: number | null;
  currency?: string | null;
  target?: string | null;
  nonce?: string;
  issued_at?: string;
  ttl_ms?: number;
  expires_at?: string;
  exclude_parameters?: readonly string[];
  signWith?: KeyObject;
  approver_person_id?: string;
  approving_device_id?: string;
}

/** Policyen til den eksterne tenanten: malen, men eier OG økonomi kan godkjenne (økonomi innen sin grense). */
export function externalPolicyWithFinance(): AuthorityPolicy {
  const draft = JSON.parse(JSON.stringify(EXTERNAL_TENANT_POLICY_TEMPLATE)) as AuthorityPolicy;
  draft.approval.approver_roles = ["owner", "finance"];
  return draft;
}

export async function buildMc7World(db: Mc3Db, prefix: string): Promise<Mc7World> {
  const { admin } = db;
  const trust = mc4aHelpers(db, prefix);
  const tenantA = `t-${prefix}-a`;
  const tenantB = `t-${prefix}-b`;
  for (const tenant of [tenantA, tenantB]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, 'owner_controlled', 'active')", [`org-${tenantA}`, tenantA]);
  await admin.query("INSERT INTO organizations (org_id, tenant_id, name, ownership_relation, lifecycle_state) VALUES ($1, $2, $2, 'external', 'active')", [`org-${tenantB}`, tenantB]);

  const people = new Set<string>();
  async function actor(key: string, tenant: string, person: string, roles: readonly string[], limits?: Record<string, unknown>): Promise<Mc7Actor> {
    if (!people.has(person)) {
      await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
      people.add(person);
    }
    const pair = generateKeyPairSync("ed25519");
    const pem = pemOf(pair);
    const device = `d-${prefix}-${key}`;
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [person, tenant, roles.includes("owner") ? "owner" : "member"]);
    await admin.query("UPDATE person_tenants SET org_roles = $3::text[], limits = $4::jsonb WHERE person_id = $1 AND tenant_id = $2", [person, tenant, [...roles], JSON.stringify(limits ?? {})]);
    await admin.query(
      "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')",
      [device, tenant, person, pem]
    );
    return { key, tenant, person, device, privateKey: pair.privateKey, pem, fingerprint: fingerprintPem(pem), roles, limits: limits ?? {} };
  }
  const P = (name: string): string => `p-${prefix}-${name}`;
  const actors = {
    aOwner: await actor("aOwner", tenantA, P("a-owner"), ["owner"]),
    aFin: await actor("aFin", tenantA, P("a-fin"), ["finance"], { approval_limit_minor: 50_000, approval_currency: "NOK" }),
    aAud: await actor("aAud", tenantA, P("a-aud"), ["viewer_auditor"]),
    aOps: await actor("aOps", tenantA, P("a-ops"), ["system"]),
    bOwner: await actor("bOwner", tenantB, P("b-owner"), ["owner"]),
    bFin: await actor("bFin", tenantB, P("b-fin"), ["finance"], { approval_limit_minor: 20_000, approval_currency: "NOK" }),
    bAud: await actor("bAud", tenantB, P("b-aud"), ["viewer_auditor"]),
    multiA: await actor("multiA", tenantA, P("multi"), ["finance"], { approval_limit_minor: 50_000, approval_currency: "NOK" }),
    multiB: await actor("multiB", tenantB, P("multi"), ["viewer_auditor"])
  };
  // Tenant B får policy v1 (admin-banen): malen med eier og økonomi som godkjennere.
  const policyB = externalPolicyWithFinance();
  await admin.query(
    "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, 1, $2::jsonb, $3, 'system:test_seed', 'test seed', NULL)",
    [tenantB, JSON.stringify(policyB), authorityPolicyDigest(policyB)]
  );

  const world: Mc7World = {
    db, prefix, tenantA, tenantB, actors, ownerPersonId: actors.aOwner.person,
    signV2(approver, input) {
      return signApprovalV2(input.signWith ?? approver.privateKey, {
        tool_id: input.tool_id,
        action: input.action,
        parameters: input.parameters,
        ...(input.exclude_parameters !== undefined ? { exclude_parameters: input.exclude_parameters } : {}),
        tenant_id: input.tenant_id ?? approver.tenant,
        person_id: input.requester.person,
        approver_person_id: input.approver_person_id ?? approver.person,
        approving_device_id: input.approving_device_id ?? approver.device,
        policy_version: input.policy_version,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        target: input.target ?? null,
        nonce: input.nonce ?? `nonce-${randomUUID()}`,
        ...(input.issued_at !== undefined ? { issued_at: input.issued_at } : {}),
        ...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {}),
        ...(input.ttl_ms !== undefined ? { ttl_ms: input.ttl_ms } : {})
      });
    },
    async setMembership(who, patch) {
      const sets: string[] = [];
      const values: unknown[] = [who.person, who.tenant];
      const add = (column: string, value: unknown, cast = ""): void => {
        values.push(value);
        sets.push(`${column} = $${values.length}${cast}`);
      };
      if (patch.status !== undefined) {
        add("status", patch.status);
        if (patch.status !== "active") add("status_reason", "test");
      }
      if (patch.roles !== undefined) add("org_roles", [...patch.roles], "::text[]");
      if (patch.limits !== undefined) add("limits", JSON.stringify(patch.limits), "::jsonb");
      if (patch.validFrom !== undefined) add("valid_from", patch.validFrom, "::timestamptz");
      if (patch.validTo !== undefined) add("valid_to", patch.validTo, "::timestamptz");
      await admin.query(`UPDATE person_tenants SET ${sets.join(", ")} WHERE person_id = $1 AND tenant_id = $2`, values);
    },
    async epochOf(who) {
      return Number((await admin.query("SELECT membership_epoch FROM person_tenants WHERE person_id = $1 AND tenant_id = $2", [who.person, who.tenant])).rows[0].membership_epoch);
    },
    async setTrust(who, state) {
      if (state === "revoked") await trust.revokeLegacy(who.device, "test");
      else await trust.forceState(who.device, state, "owner", state === "limited" ? "owner_downgraded" : "owner_restored");
    },
    async rotateKey(who) {
      const pair = generateKeyPairSync("ed25519");
      const pem = pemOf(pair);
      await admin.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1", [who.device, pem]);
      return { privateKey: pair.privateKey, pem };
    },
    async setLifecycle(tenant, state) {
      await admin.query("DELETE FROM organizations WHERE tenant_id = $1", [tenant]);
      if (state !== null) await admin.query("INSERT INTO organizations (org_id, tenant_id, name, lifecycle_state) VALUES ($1, $2, $2, $3)", [`org-${tenant}`, tenant, state]);
    },
    async addDevice(base, label) {
      const pair = generateKeyPairSync("ed25519");
      const pem = pemOf(pair);
      const device = `d-${prefix}-${base.key}-${label}`;
      await admin.query(
        "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'web', $4, 'iphone', 'trusted_provisioning')",
        [device, base.tenant, base.person, pem]
      );
      return { ...base, key: `${base.key}-${label}`, device, privateKey: pair.privateKey, pem, fingerprint: fingerprintPem(pem) };
    },
    async addMember(tenant, label, legacyRole, typedRoles) {
      const created = await actor(`m-${label}`, tenant, P(`m-${label}`), typedRoles);
      await admin.query("UPDATE person_tenants SET role = $3, org_roles = $4::text[] WHERE person_id = $1 AND tenant_id = $2", [created.person, tenant, legacyRole, [...typedRoles]]);
      return created;
    },
    async setDeviceKind(who, kind, source) {
      const client = await admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.device_kind_change', 'on', true)");
        await client.query("UPDATE devices SET device_kind = $2, device_kind_source = $3 WHERE device_id = $1", [who.device, kind, source]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async restore(who) {
      await world.setMembership(who, { status: "active", roles: who.roles, limits: who.limits, validFrom: null, validTo: null });
      const row = (await admin.query("SELECT trust_state, revoked_at FROM devices WHERE device_id = $1", [who.device])).rows[0] as { trust_state: string; revoked_at: Date | null };
      if (row.revoked_at === null && row.trust_state !== "trusted") await world.setTrust(who, "trusted");
      await admin.query("UPDATE devices SET public_key_pem = $2 WHERE device_id = $1 AND revoked_at IS NULL", [who.device, who.pem]);
    },
    async publishPolicy(tenant, policy, version) {
      const latest = Number((await admin.query("SELECT COALESCE(max(version), 0) AS v FROM authority_policies WHERE tenant_id = $1", [tenant])).rows[0].v);
      const next = version ?? latest + 1;
      await admin.query(
        "INSERT INTO authority_policies (tenant_id, version, policy, policy_digest, created_by, reason, supersedes) VALUES ($1, $2, $3::jsonb, $4, 'system:test_seed', 'test publish', $5)",
        [tenant, next, JSON.stringify(policy), authorityPolicyDigest(policy), next === 1 ? null : next - 1]
      );
      return next;
    },
    async approvalRow(nonce) {
      return (await admin.query("SELECT * FROM approvals WHERE nonce = $1", [nonce])).rows[0] as Record<string, unknown> | undefined;
    },
    async approvalCount() {
      return Number((await admin.query("SELECT count(*) AS n FROM approvals WHERE tenant_id IN ($1, $2)", [tenantA, tenantB])).rows[0].n);
    },
    async audits(tenant, type) {
      return (await admin.query("SELECT decision, reason, payload, person_id, session_id, device_id, tool_id, action, capability_class, task_id, trace_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows;
    }
  };
  return world;
}
