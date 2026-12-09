import { createHash, type KeyObject } from "node:crypto";
import type { AuthoritySignal, AuthoritySignalSink, OrgRole, SecondDeviceEvidence } from "@jarvis/contracts";
import { effectiveOrgRoles } from "@jarvis/contracts";
import type {
  ApprovalConsumerV2,
  ApprovalV2ConsumeContext,
  ApprovalV2ConsumeResult,
  ApproverFacts,
  ApproverMembershipFacts,
  ApproverRegistryV2,
  AuthorityAuditEntry,
  AuthorityAuditWriter,
  AuthorityFacts,
  AuthorityFactsSource,
  SecondDeviceEvidenceVerifier,
  SecondDeviceVerdict
} from "../../src/authority-v2/ports.ts";
import type { AuthorityPolicyRecord, DeviceTrustFacts } from "@jarvis/contracts";

/**
 * WP-MC7: minneimplementasjoner av portene (KUN tester; ingen produksjonskode importerer dem). De speiler Postgres-implementasjonene i `@jarvis/core` (samme avgjørelser: godkjennerens medlemskap/epoke, enhetens tilstand, nøkkelavtrykk og policyversjon
 * kontrolleres på nytt ved forbruk), så et test mot dem beviser det samme som en databasetest. Alt er muterbart nettopp for å kunne bevise TOCTOU: en test endrer tilstanden MELLOM verifisering og forbruk.
 *
 * Fiks-runde 1 (A-F5): filen ligger under `test/support` (var `src/authority-v2/in-memory.ts` og ble eksportert fra produksjons-barrelen `@jarvis/policy`). `FakeSecondDeviceVerifier` godtar ALT bevis som standard (`accept = () => true`), så den skal aldri kunne nås
 * fra produksjonskode eller barrelen: da ville en senere kobling kunne omgå distinct-device. Fake-eksportvakten (d396) har derfor ingen rader for disse klassene (de ligger ikke i `src/`). Testene importerer via sti.
 */

const fingerprintOf = (key: KeyObject): string => createHash("sha256").update(key.export({ type: "spki", format: "pem" }).toString(), "utf8").digest("hex");

export interface InMemoryApproverInput {
  readonly device_id: string;
  readonly tenant_id: string;
  readonly person_id: string;
  readonly key: KeyObject | null;
  readonly trust?: DeviceTrustFacts | null;
  readonly membership?: Partial<ApproverMembershipFacts> & { readonly role?: string; readonly org_roles?: readonly string[] };
}

/** Standard betrodd enhet med innrullingsmåte (oppfyller klasse D uten ytterligere evidens). */
export const TRUSTED_DEVICE_FACTS: DeviceTrustFacts = Object.freeze({ state: "trusted", device_kind_source: "enrollment_ticket", evidence: Object.freeze([]) });

export class InMemoryApproverRegistryV2 implements ApproverRegistryV2 {
  private readonly devices = new Map<string, ApproverFacts>();
  /** Antall oppslag (testhjelper). */
  lookups = 0;
  /** En test kan sette en feil som kastes ved neste oppslag (databasefeil). */
  failWith: Error | undefined;
  /** Kalles ETTER hvert oppslag (TOCTOU-tester endrer tilstanden her, mellom verifisering og forbruk). */
  afterLookup: (() => void) | undefined;

  register(input: InMemoryApproverInput): ApproverFacts {
    const member = input.membership ?? {};
    const roles: readonly OrgRole[] = member.roles ?? effectiveOrgRoles({ role: member.role ?? "owner", org_roles: member.org_roles ?? null });
    const facts: ApproverFacts = {
      device_id: input.device_id,
      device_tenant_id: input.tenant_id,
      device_person_id: input.person_id,
      key: input.key,
      key_fingerprint: input.key === null ? null : fingerprintOf(input.key),
      trust: input.trust === undefined ? TRUSTED_DEVICE_FACTS : input.trust,
      membership: {
        exists: member.exists ?? true,
        status: member.status === undefined ? "active" : member.status,
        started: member.started ?? true,
        not_expired: member.not_expired ?? true,
        epoch: member.epoch === undefined ? 1 : member.epoch,
        roles,
        limits: member.limits ?? {},
        lifecycle_state: member.lifecycle_state === undefined ? null : member.lifecycle_state
      }
    };
    this.devices.set(`${input.tenant_id}|${input.device_id}`, facts);
    return facts;
  }

  get(tenantId: string, deviceId: string): ApproverFacts | undefined {
    return this.devices.get(`${tenantId}|${deviceId}`);
  }

  /** Endrer medlemskapet (øker epoken som databasevakten gjør ved en reell endring, med mindre testen setter den selv). */
  updateMembership(tenantId: string, deviceId: string, patch: Partial<ApproverMembershipFacts>, bumpEpoch = true): void {
    const current = this.devices.get(`${tenantId}|${deviceId}`);
    if (current === undefined) throw new Error("unknown_test_device");
    const epoch = patch.epoch !== undefined ? patch.epoch : bumpEpoch && current.membership.epoch !== null ? current.membership.epoch + 1 : current.membership.epoch;
    this.devices.set(`${tenantId}|${deviceId}`, { ...current, membership: { ...current.membership, ...patch, epoch } });
  }

  setTrust(tenantId: string, deviceId: string, trust: DeviceTrustFacts | null): void {
    const current = this.devices.get(`${tenantId}|${deviceId}`);
    if (current === undefined) throw new Error("unknown_test_device");
    this.devices.set(`${tenantId}|${deviceId}`, { ...current, trust });
  }

  rotateKey(tenantId: string, deviceId: string, key: KeyObject | null): void {
    const current = this.devices.get(`${tenantId}|${deviceId}`);
    if (current === undefined) throw new Error("unknown_test_device");
    this.devices.set(`${tenantId}|${deviceId}`, { ...current, key, key_fingerprint: key === null ? null : fingerprintOf(key) });
  }

  remove(tenantId: string, deviceId: string): void {
    this.devices.delete(`${tenantId}|${deviceId}`);
  }

  async approverFactsFor(deviceId: string, tenantId: string): Promise<ApproverFacts | undefined> {
    this.lookups += 1;
    if (this.failWith !== undefined) throw this.failWith;
    const facts = this.devices.get(`${tenantId}|${deviceId}`);
    this.afterLookup?.();
    return facts;
  }
}

export class InMemoryAuthorityFacts implements AuthorityFactsSource {
  private readonly policies = new Map<string, AuthorityPolicyRecord>();
  private readonly unreadable = new Set<string>();
  private readonly roles = new Map<string, readonly OrgRole[]>();
  loads = 0;
  failWith: Error | undefined;

  setPolicy(record: AuthorityPolicyRecord | null, tenantId?: string): void {
    const tenant = tenantId ?? record?.tenant_id;
    if (tenant === undefined) throw new Error("tenant_required");
    if (record === null) this.policies.delete(tenant);
    else this.policies.set(tenant, record);
  }

  setUnreadable(tenantId: string, unreadable = true): void {
    if (unreadable) this.unreadable.add(tenantId);
    else this.unreadable.delete(tenantId);
  }

  setRoles(tenantId: string, personId: string, roles: readonly OrgRole[]): void {
    this.roles.set(`${tenantId}|${personId}`, roles);
  }

  currentVersion(tenantId: string): number {
    return this.policies.get(tenantId)?.version ?? 0;
  }

  async load(tenantId: string, personId: string): Promise<AuthorityFacts> {
    this.loads += 1;
    if (this.failWith !== undefined) throw this.failWith;
    return { policy: this.policies.get(tenantId) ?? null, policy_unreadable: this.unreadable.has(tenantId), requester_roles: this.roles.get(`${tenantId}|${personId}`) ?? [] };
  }
}

/** Speiler `PgApprovalConsumerV2`: engangs-ID (global), og en NY sjekk av godkjennerens medlemskap/epoke, enhetens tilstand/nøkkel og policyversjonen mot tilstanden NÅ. */
export class InMemoryApprovalConsumerV2 implements ApprovalConsumerV2 {
  readonly used = new Set<string>();
  /** Forbrukene som lyktes (testhjelper). */
  readonly consumed: ApprovalV2ConsumeContext[] = [];
  failWith: Error | undefined;

  constructor(private readonly registry: InMemoryApproverRegistryV2, private readonly facts: InMemoryAuthorityFacts) {}

  async consume(context: ApprovalV2ConsumeContext): Promise<ApprovalV2ConsumeResult> {
    if (this.failWith !== undefined) throw this.failWith;
    const approval = context.approval;
    if (this.used.has(approval.nonce)) return { ok: false, code: "nonce_already_used" };
    const device = this.registry.get(context.tenant_id, approval.approving_device_id);
    const trusted = device !== undefined && device.key !== null && device.trust !== null && device.trust.state === "trusted" && device.key_fingerprint === context.approver_key_fingerprint && device.device_person_id === approval.approver_person_id;
    if (!trusted) return { ok: false, code: "approver_device_changed" };
    const member = device.membership;
    const memberOk = member.exists && member.status === "active" && member.started && member.not_expired && member.epoch === context.approver_epoch && (member.lifecycle_state === null || ["active", "suspended", "offboarding"].includes(member.lifecycle_state));
    if (!memberOk) return { ok: false, code: "approver_epoch_changed" };
    if (this.facts.currentVersion(context.tenant_id) !== approval.policy_version) return { ok: false, code: "policy_version_changed" };
    this.used.add(approval.nonce);
    this.consumed.push(context);
    return { ok: true };
  }
}

export class RecordingAuthoritySignalSink implements AuthoritySignalSink {
  readonly signals: AuthoritySignal[] = [];
  failWith: Error | undefined;

  emit(signal: AuthoritySignal): void {
    if (this.failWith !== undefined) throw this.failWith;
    this.signals.push(signal);
  }

  kinds(): string[] {
    return this.signals.map((s) => s.kind);
  }
}

export class RecordingAuthorityAuditWriter implements AuthorityAuditWriter {
  readonly entries: AuthorityAuditEntry[] = [];
  failWith: Error | undefined;

  async write(entry: AuthorityAuditEntry): Promise<void> {
    if (this.failWith !== undefined) throw this.failWith;
    this.entries.push(entry);
  }
}

/** En falsk kilde for distinct-device-beviset (produksjon har ingen før MC-4b): godtar kun beviset `accept` peker på. */
export class FakeSecondDeviceVerifier implements SecondDeviceEvidenceVerifier {
  readonly calls: Array<Parameters<SecondDeviceEvidenceVerifier["verify"]>[0]> = [];

  constructor(private readonly accept: (evidence: SecondDeviceEvidence) => boolean = () => true, private readonly throws = false) {}

  async verify(input: Parameters<SecondDeviceEvidenceVerifier["verify"]>[0]): Promise<SecondDeviceVerdict> {
    this.calls.push(input);
    if (this.throws) throw new Error("second_device_source_down");
    return this.accept(input.evidence) ? { ok: true } : { ok: false, code: "second_device_invalid" };
  }
}
