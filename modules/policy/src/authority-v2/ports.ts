import type { KeyObject } from "node:crypto";
import type {
  ApprovalV2DenialCode,
  AuthorityPolicyRecord,
  DeviceTrustFacts,
  OrgRole,
  SecondDeviceEvidence,
  SignedApprovalV2
} from "@jarvis/contracts";

/**
 * WP-MC7 (HF3 MC-7): PORTENE authority v2 trenger. Ingen leverandør, ingen SDK, ingen databaseimport: `@jarvis/core` implementerer dem mot Postgres (`PgApproverRegistryV2`, `PgApprovalConsumerV2`, `PgAuthorityFacts`), og testene bruker
 * minneimplementasjonene i `modules/policy/test/support/authority-v2-in-memory.ts` (kun tester). En port som kaster er alltid DENY (fail closed): usikkerhet gir aldri ALLOW.
 */

/** Hva registeret vet om godkjennerens medlemskap i forespørselens tenant. `null` i en kolonne = ukjent (behandles som ikke brukbart). */
export interface ApproverMembershipFacts {
  readonly exists: boolean;
  readonly status: string | null;
  /** `valid_from` er passert (databasens klokke), eller ikke satt. */
  readonly started: boolean;
  /** `valid_to` er ikke passert (databasens klokke), eller ikke satt. */
  readonly not_expired: boolean;
  /** MC-2s server-eide medlemskapsepoke. Bindes til forbruket (TOCTOU). */
  readonly epoch: number | null;
  /** Effektive typede roller (`effectiveOrgRoles`: typede roller vinner; ellers kun den eldre `owner`). */
  readonly roles: readonly OrgRole[];
  /** Rå `limits` (jsonb): parses av verifikatoren (`parseMembershipLimits`); en ugyldig verdi er fail closed for beløp. */
  readonly limits: unknown;
  /** Organisasjonens livssyklus (`null` = ingen profil = ikke org-styrt). */
  readonly lifecycle_state: string | null;
}

export interface ApproverFacts {
  readonly device_id: string;
  readonly device_tenant_id: string;
  /** Personen som eier enheten. */
  readonly device_person_id: string;
  /** Enhetens offentlige Ed25519-nøkkel. `null` = ingen nøkkel (tilbakekalt/keyless): signaturen kan aldri verifiseres. */
  readonly key: KeyObject | null;
  /** SHA-256 (hex) av nøkkelens PEM (`fingerprintPem`): bindes til forbruket så en rotert nøkkel dreper en ventende godkjenning. */
  readonly key_fingerprint: string | null;
  /** Enhetens tillit (MC-4a): tilstand, hvor typen kom fra og lagret posture-evidens. `null` = kunne ikke leses (behandles som `revoked`). */
  readonly trust: DeviceTrustFacts | null;
  readonly membership: ApproverMembershipFacts;
}

/** Slår opp godkjennerens enhet OG medlemskap i ÉN tenant-skopet lesing, ved HVER verifisering (ingen cache). `undefined` = enheten finnes ikke i tenanten. */
export interface ApproverRegistryV2 {
  approverFactsFor(deviceId: string, tenantId: string): Promise<ApproverFacts | undefined>;
}

/** Konteksten for forbruk av en v2-godkjenning: det verifikatoren så, slik at forbruket kan sammenligne mot NÅ. */
export interface ApprovalV2ConsumeContext {
  readonly approval: SignedApprovalV2;
  readonly tenant_id: string;
  /** Godkjennerens medlemskapsepoke slik verifikatoren leste den. */
  readonly approver_epoch: number;
  readonly approver_key_fingerprint: string | null;
}

export type ApprovalV2ConsumeDenial = Extract<ApprovalV2DenialCode, "nonce_already_used" | "nonce_store_error" | "approver_epoch_changed" | "approver_device_changed" | "policy_version_changed">;
export type ApprovalV2ConsumeResult = { readonly ok: true } | { readonly ok: false; readonly code: ApprovalV2ConsumeDenial };

/**
 * Engangsforbruket for v2. Implementasjonen MÅ sjekke godkjennerens medlemskap (aktivt, vindu, ORGANISASJON, EPOKE), enhetens tilstand (ikke tilbakekalt, `trusted`, SAMME nøkkel) og at `policy_version` fortsatt er den gjeldende
 * i SAMME transaksjon (helst SAMME setning) som den lagrer engangs-ID-en. Én engangs-ID kan brukes ÉN gang på tvers av kontraktsversjoner og tenants.
 */
export interface ApprovalConsumerV2 {
  consume(context: ApprovalV2ConsumeContext): Promise<ApprovalV2ConsumeResult>;
}

export type SecondDeviceVerdict = { readonly ok: true } | { readonly ok: false; readonly code: "second_device_invalid" };

/**
 * Verifiseringsporten for «distinct-device»-beviset (MC-4b leverer en ekte kilde; i dag finnes INGEN produksjonsimplementasjon: «policyen krever det» er DENY inntil en finnes). Implementasjonen får de signerte bytene den andre enheten
 * skal ha signert (`approvalV2SecondDeviceBytes`) og avgjør om enheten er registrert, betrodd, forskjellig fra hovedenheten og at signaturen er gyldig.
 */
export interface SecondDeviceEvidenceVerifier {
  verify(input: {
    readonly tenant_id: string;
    readonly primary_device_id: string;
    readonly approver_person_id: string;
    readonly evidence: SecondDeviceEvidence;
    readonly signing_bytes: Buffer;
  }): Promise<SecondDeviceVerdict>;
}

/** Det forespørrer-siden trenger (tenant-skopet): policyen og forespørrerens roller. Kaster ved databasefeil (kalleren feiler lukket). */
export interface AuthorityFacts {
  /** Gjeldende policyrad, eller `null` = ingen rad. */
  readonly policy: AuthorityPolicyRecord | null;
  /** En rad finnes men er uleselig (format/kontrollsum). */
  readonly policy_unreadable: boolean;
  /** Forespørrerens effektive roller fra et BRUKBART medlemskap (tom når medlemskapet mangler eller ikke er brukbart). */
  readonly requester_roles: readonly OrgRole[];
}

export interface AuthorityFactsSource {
  load(tenantId: string, personId: string): Promise<AuthorityFacts>;
}

/** Revisjonsskriveren (`authority.*`): faste felt, aldri parametre/beløp/hemmeligheter. Feil kan aldri endre en avgjørelse (kalleren fanger og teller). */
export interface AuthorityAuditEntry {
  readonly type: string;
  readonly decision: "ALLOW" | "DENY";
  readonly reason: string;
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id: string;
  readonly device_id: string;
  readonly tool_id: string;
  readonly action: string;
  readonly capability_class: string;
  readonly payload: Record<string, unknown>;
  readonly task_id?: string;
  readonly trace_id?: string;
}

export interface AuthorityAuditWriter {
  write(entry: AuthorityAuditEntry): Promise<void>;
}
