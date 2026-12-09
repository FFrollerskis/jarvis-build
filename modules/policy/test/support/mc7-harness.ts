import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import {
  EXTERNAL_TENANT_POLICY_TEMPLATE,
  OWNER_DEFAULT_POLICY,
  authorityPolicyDigest,
  signApprovalV2,
  type AuthorityPolicy,
  type AuthorityPolicyRecord,
  type AuthorityV2Mode,
  type IdentityContext,
  type JsonValue,
  type OrgRole,
  type SignedApprovalV2
} from "@jarvis/contracts";
import {
  AuthorityV2Gate,
  InMemoryDeviceRegistry,
  InMemoryNonceStore,
  KillSwitch,
  PolicyGateway,
  type AuthorityConfig,
  type AuthorityV2GateOptions,
  type AuthorizationResult,
  type PolicyGatewayOptions
} from "@jarvis/policy";
import { InMemoryApprovalConsumerV2, InMemoryApproverRegistryV2, InMemoryAuthorityFacts, RecordingAuthorityAuditWriter, RecordingAuthoritySignalSink } from "./authority-v2-in-memory.ts";

/**
 * WP-MC7: felles testverden for authority v2 (policy-modulen). TO tenants (`tenant-a` = eierens tenant i `owner_tenants`, `tenant-b` = ekstern organisasjon) og FLERE personer pr tenant, hver med egen enhet og egen nøkkel. Alle nøkler genereres
 * i minnet pr testkjøring (aldri hemmeligheter i repoet). Klokka er fast og styres av testen.
 */

export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";
export const NOW = new Date("2026-06-15T10:00:00.000Z");

export interface Actor {
  readonly key: string;
  readonly tenant: string;
  readonly person: string;
  readonly device: string;
  readonly roles: readonly OrgRole[];
  readonly limits?: { approval_limit_minor: number; approval_currency: string };
}

const FIN_LIMITS_A = { approval_limit_minor: 50_000, approval_currency: "NOK" } as const;
const FIN_LIMITS_B = { approval_limit_minor: 20_000, approval_currency: "NOK" } as const;

export const ACTORS = {
  aOwner: { key: "aOwner", tenant: TENANT_A, person: "person-a-owner", device: "dev-a-owner", roles: ["owner"] },
  aFin: { key: "aFin", tenant: TENANT_A, person: "person-a-fin", device: "dev-a-fin", roles: ["finance"], limits: FIN_LIMITS_A },
  aAud: { key: "aAud", tenant: TENANT_A, person: "person-a-aud", device: "dev-a-aud", roles: ["viewer_auditor"] },
  aOps: { key: "aOps", tenant: TENANT_A, person: "person-a-ops", device: "dev-a-ops", roles: ["system"] },
  bOwner: { key: "bOwner", tenant: TENANT_B, person: "person-b-owner", device: "dev-b-owner", roles: ["owner"] },
  bFin: { key: "bFin", tenant: TENANT_B, person: "person-b-fin", device: "dev-b-fin", roles: ["finance"], limits: FIN_LIMITS_B },
  bAud: { key: "bAud", tenant: TENANT_B, person: "person-b-aud", device: "dev-b-aud", roles: ["viewer_auditor"] },
  /** Samme enhets-ID i BEGGE tenants (en enhets-ID er kun unik innen en tenant i testverdenen): beviser tenant-skoping av oppslaget. */
  bShared: { key: "bShared", tenant: TENANT_B, person: "person-b-shared", device: "dev-shared", roles: ["owner"] },
  aShared: { key: "aShared", tenant: TENANT_A, person: "person-a-shared", device: "dev-shared", roles: ["owner"] }
} as const satisfies Record<string, Actor>;
export type ActorKey = keyof typeof ACTORS;

export const OWNER_CONFIG: AuthorityConfig = { owner_person_id: ACTORS.aOwner.person, owner_tenants: [TENANT_A] };

/** Policyen til den eksterne tenanten i testverdenen: malen, men eier OG økonomi kan godkjenne (økonomi innen sin grense). */
export const POLICY_B: AuthorityPolicy = Object.freeze({
  ...EXTERNAL_TENANT_POLICY_TEMPLATE,
  approval: Object.freeze({ ...EXTERNAL_TENANT_POLICY_TEMPLATE.approval, approver_roles: ["owner", "finance"] as OrgRole[] })
}) as AuthorityPolicy;

export function policyRecord(policy: AuthorityPolicy, version: number, tenant: string): AuthorityPolicyRecord {
  return { tenant_id: tenant, version, policy, policy_digest: authorityPolicyDigest(policy) };
}

/** En policy avledet av en annen ved å endre en kopi (policyer er frosne). Resultatet er IKKE validert (en test skal kunne lage ugyldige policyer); bruk `parseAuthorityPolicy` der gyldighet skal bevises. */
export function derivePolicy(base: AuthorityPolicy, patch: (draft: AuthorityPolicy) => void): AuthorityPolicy {
  const draft = JSON.parse(JSON.stringify(base)) as AuthorityPolicy;
  patch(draft);
  return draft;
}

export const PAYMENT = { tool_id: "finance", action: "submit_payment_intent" } as const;
export const RECIPIENT = "b".repeat(64);
export function paymentParams(amount = 12_500, currency = "NOK", recipient = RECIPIENT): Record<string, JsonValue> {
  return { payment_intent_id: "pi-1", expected_amount_ore: amount, expected_currency: currency, expected_recipient: recipient };
}

export interface World {
  readonly registry: InMemoryApproverRegistryV2;
  readonly facts: InMemoryAuthorityFacts;
  readonly consumer: InMemoryApprovalConsumerV2;
  readonly audit: RecordingAuthorityAuditWriter;
  readonly signals: RecordingAuthoritySignalSink;
  readonly keys: Map<string, ReturnType<typeof generateKeyPairSync>>;
  readonly clock: { now: Date };
  gate(mode: Exclude<AuthorityV2Mode, "off">, extra?: Partial<AuthorityV2GateOptions>): AuthorityV2Gate;
  policyGateway(mode: AuthorityV2Mode, extra?: { gate?: Partial<AuthorityV2GateOptions>; gateway?: Partial<PolicyGatewayOptions>; mandates?: ReadonlySet<string> }): PolicyGateway;
  /** En Policy Gateway rundt en GITT gate (så testen kan lese `gate.stats()`); `undefined` = uten gate (AV). */
  gatewayWith(gate: AuthorityV2Gate | undefined, extra?: { gateway?: Partial<PolicyGatewayOptions>; mandates?: ReadonlySet<string> }): PolicyGateway;
  /** v1-enhetsregisteret (samme personer/enheter/nøkler) for v1-godkjenninger i differensialtester. */
  readonly v1Devices: InMemoryDeviceRegistry;
  readonly nonces: InMemoryNonceStore;
  readonly killSwitch: KillSwitch;
  keyFor(actor: Actor | ActorKey, tenant?: string): ReturnType<typeof generateKeyPairSync>;
  identity(actor: Actor | ActorKey, over?: Partial<IdentityContext>): IdentityContext;
  sign(actor: Actor | ActorKey, input: SignInput): SignedApprovalV2;
}

export interface SignInput {
  tool_id: string;
  action: string;
  parameters: Record<string, JsonValue>;
  exclude_parameters?: readonly string[];
  /** Forespørrende person (standard: tenantens eier). */
  requester?: Actor | ActorKey;
  tenant_id?: string;
  policy_version: number;
  amount?: number | null;
  currency?: string | null;
  target?: string | null;
  nonce?: string;
  issued_at?: string;
  expires_at?: string;
  ttl_ms?: number;
  /** Signer med en ANNEN nøkkel (en uregistrert/rogue enhet). */
  signWith?: KeyObject;
  approving_device_id?: string;
  approver_person_id?: string;
  person_id?: string;
  second_device_evidence?: SignedApprovalV2["second_device_evidence"];
}

const resolveActor = (actor: Actor | ActorKey): Actor => (typeof actor === "string" ? ACTORS[actor] : actor);

export function makeWorld(options: { policyB?: AuthorityPolicy | null; policyBVersion?: number; clockStart?: Date } = {}): World {
  const registry = new InMemoryApproverRegistryV2();
  const facts = new InMemoryAuthorityFacts();
  const consumer = new InMemoryApprovalConsumerV2(registry, facts);
  const audit = new RecordingAuthorityAuditWriter();
  const signals = new RecordingAuthoritySignalSink();
  const clock = { now: options.clockStart ?? NOW };
  const keys = new Map<string, ReturnType<typeof generateKeyPairSync>>();
  const v1Devices = new InMemoryDeviceRegistry();
  const nonces = new InMemoryNonceStore();
  const killSwitch = new KillSwitch();

  for (const actor of Object.values(ACTORS) as Actor[]) {
    const pair = generateKeyPairSync("ed25519");
    keys.set(`${actor.tenant}|${actor.device}`, pair);
    registry.register({
      device_id: actor.device,
      tenant_id: actor.tenant,
      person_id: actor.person,
      key: pair.publicKey,
      membership: { roles: actor.roles, limits: actor.limits ?? {} }
    });
    facts.setRoles(actor.tenant, actor.person, actor.roles);
  }
  const policyB = options.policyB === undefined ? POLICY_B : options.policyB;
  if (policyB !== null) facts.setPolicy(policyRecord(policyB, options.policyBVersion ?? 1, TENANT_B));

  const world: World = {
    registry, facts, consumer, audit, signals, keys, clock, v1Devices, nonces, killSwitch,
    keyFor(actor, tenant) {
      const resolved = resolveActor(actor);
      const pair = keys.get(`${tenant ?? resolved.tenant}|${resolved.device}`);
      if (pair === undefined) throw new Error("unknown_test_actor");
      return pair;
    },
    identity(actor, over = {}) {
      const resolved = resolveActor(actor);
      return {
        person_id: resolved.person, tenant_id: resolved.tenant, memory_space_id: "home", session_id: `sess-${resolved.person}`, device_id: resolved.device,
        channel: "web", auth_strength: "active", ...over
      } as IdentityContext;
    },
    sign(approver, input) {
      const resolved = resolveActor(approver);
      const requester = resolveActor(input.requester ?? (resolved.tenant === TENANT_A ? ACTORS.aOwner : ACTORS.bOwner));
      return signApprovalV2(input.signWith ?? world.keyFor(resolved).privateKey, {
        tool_id: input.tool_id,
        action: input.action,
        parameters: input.parameters,
        ...(input.exclude_parameters !== undefined ? { exclude_parameters: input.exclude_parameters } : {}),
        tenant_id: input.tenant_id ?? resolved.tenant,
        person_id: input.person_id ?? requester.person,
        approver_person_id: input.approver_person_id ?? resolved.person,
        approving_device_id: input.approving_device_id ?? resolved.device,
        policy_version: input.policy_version,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        target: input.target ?? null,
        second_device_evidence: input.second_device_evidence ?? null,
        nonce: input.nonce ?? `nonce-${randomUUID()}`,
        issued_at: input.issued_at ?? clock.now.toISOString(),
        ...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {}),
        ...(input.ttl_ms !== undefined ? { ttl_ms: input.ttl_ms } : {})
      });
    },
    gate(mode, extra = {}) {
      return new AuthorityV2Gate({ mode, authority: OWNER_CONFIG, facts, registry, consumer, audit, signals, clock: () => clock.now, ...extra });
    },
    gatewayWith(gate, extra = {}) {
      return new PolicyGateway({
        devices: v1Devices, nonces, killSwitch, authority: OWNER_CONFIG, clock: () => clock.now,
        ...(extra.mandates !== undefined ? { mandates: extra.mandates } : {}),
        ...(gate !== undefined ? { authorityV2: gate } : {}),
        ...(extra.gateway ?? {})
      });
    },
    policyGateway(mode, extra = {}) {
      return world.gatewayWith(mode === "off" ? undefined : world.gate(mode, extra.gate), {
        ...(extra.mandates !== undefined ? { mandates: extra.mandates } : {}),
        ...(extra.gateway !== undefined ? { gateway: extra.gateway } : {})
      });
    }
  };
  // v1-enhetene (samme nøkler) for differensialtestene.
  for (const actor of Object.values(ACTORS) as Actor[]) {
    const pair = keys.get(`${actor.tenant}|${actor.device}`);
    if (pair !== undefined) v1Devices.register(actor.device, pair.publicKey, { tenant_id: actor.tenant, person_id: actor.person, is_owner: actor.roles.includes("owner") });
  }
  return world;
}

/**
 * Den FULLE interne årsaken til en avgjørelse, slått opp i policy-journalen (`auditLog`) med `decision_id`. Fra fiks-runde 1 (B-M1) er `AuthorizationResult.reason` for et authority v2-avslag en av de fem grove, klientsikre kodene; testene som skal bevise HVILKEN intern
 * regel som avslo leser den fulle koden her (journalen har alltid den), mens grensetestene (`wpmc7-fix1-boundary`) låser at utsiden aldri bærer den.
 */
export function internalReason(gateway: PolicyGateway, result: Pick<AuthorizationResult, "decision_id" | "reason">): string {
  const entry = gateway.auditLog.find((event) => event.decision_id === result.decision_id);
  if (entry === undefined) throw new Error("decision_missing_in_journal");
  return entry.reason;
}

/** Standardpolicyer som brukes av flere tester. */
export const POLICIES = { owner: OWNER_DEFAULT_POLICY, external: POLICY_B } as const;

/** Innholdet i en NYERE policyversjon for den eksterne tenanten (en synlig endring: kortere levetidstak). */
export const POLICY_B_NEXT: AuthorityPolicy = derivePolicy(POLICY_B, (draft) => { draft.approval.max_ttl_ms = 120_000; });
