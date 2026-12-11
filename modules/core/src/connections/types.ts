import type {
  ConnectionActionClass, ConnectionAuditType, ConnectionCandidate, ConnectionEnvironment, ConnectionMode, ConnectionReasonCode, ConnectionRow, ProviderVerificationRow
} from "@jarvis/contracts";

/**
 * WP-MC6a (HF3 MC-6 del a): porter og resultattyper for connections-registeret. Kjernen kjenner ikke leverandørens API-form (regel 3): leverandørene ligger bak eksisterende `ConnectorTransport`/connector-sdk, og registeret er Jarvis-kanonisk (D-64).
 * INGEN type her bærer en hemmelighetsverdi: kun referanser, metadata og faste koder.
 */

// ------------------------------------------------------------------------------------------------------------------------------------------------ porten Tool Gateway kaller (K4)

/** Hva Tool Gateway spør om. Identiteten kommer fra den AUTENTISERTE konteksten, aldri fra parametere; `credential_ref` er den LØSTE referansen (etter `credential_ref_resolver`). */
export interface ConnectionGateRequest {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
  readonly tool_id: string;
  readonly action: string;
  readonly action_class: ConnectionActionClass;
  readonly credential_ref: string;
  readonly correlation?: { readonly task_id?: string; readonly trace_id?: string; readonly policy_decision_id?: string };
}

/**
 * `legacy` = kallet treffer ingen REGISTRERT tilkobling (eller modusen er `observe`): gatewayen kjører den eldre stien UENDRET. `allow` = styrt og tillatt. `deny` = styrt og nektet; den ENE klientsikre koden `connection_unavailable`
 * (ingen orakel for hvorfor; de interne kodene står kun i revisjonen). I `observe` returneres aldri `deny`.
 */
export type ConnectionGateOutcome =
  | { readonly kind: "legacy" }
  | { readonly kind: "allow"; readonly connection_ids: readonly string[] }
  | { readonly kind: "deny"; readonly reason: "connection_unavailable" };

export interface ConnectionGate {
  readonly mode: "observe" | "enforce";
  /** Kaster aldri (en intern feil er `deny` i `enforce` og `legacy` i `observe`). */
  evaluate(request: ConnectionGateRequest): Promise<ConnectionGateOutcome>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ lesing (runtime-rollen, RLS)

export interface ConnectionCandidates {
  readonly candidates: readonly ConnectionCandidate[];
  /** Rader som matchet men ikke lot seg tolke: hver er utilgjengelig (fail closed). */
  readonly invalid: number;
}

/** Leser registeret for gatewayen (runtime-rollen, tenant-kontekst, RLS FORCE). Alle spørringer er tenant- og miljøbundet; en annen tenants rad er aldri synlig. */
export interface ConnectionReader {
  /** Radene for (tenant, miljø, connectorer) som styrer et kall fra `personId` (delegerte rader kun for personen selv), med fakta for delegerte rader. */
  candidates(query: { readonly tenant_id: string; readonly environment: ConnectionEnvironment; readonly connector_ids: readonly string[]; readonly person_id: string }): Promise<ConnectionCandidates>;
  providerRows(query: { readonly tenant_id: string; readonly providers: readonly string[] }): Promise<readonly ProviderVerificationRow[]>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ revisjon

export interface ConnectionAuditSubject {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
}

export interface ConnectionAuditEntry {
  readonly type: ConnectionAuditType;
  readonly decision?: "ALLOW" | "DENY";
  /** Kun en fast kode (aldri fritekst). */
  readonly reason?: string;
  /** Kun faste koder, id-er og tellinger. Aldri verdi, leverandørtekst eller PII. */
  readonly payload: Record<string, unknown>;
  readonly tool_id?: string;
  readonly action?: string;
  readonly task_id?: string;
  readonly trace_id?: string;
}

export interface ConnectionAuditSink {
  record(subject: ConnectionAuditSubject, entry: ConnectionAuditEntry): Promise<void>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ invalidering (K5)

/** Hva en cache-sink får vite om en tilkobling som ble stoppet. Aldri en verdi. `connector_id`/`tool_ids` kan være tomme når raden ikke lot seg tolke: sinken invaliderer da bredere (aldri smalere). */
export interface ConnectionInvalidationTarget {
  readonly tenant_id: string;
  readonly connection_id: string;
  readonly environment: ConnectionEnvironment | null;
  readonly connector_id: string | null;
  readonly mode: ConnectionMode | null;
  readonly to_status: "suspended" | "revoked" | "retired";
  readonly reason: ConnectionReasonCode;
  readonly tool_ids: readonly string[];
  readonly secret_ref_id: string | null;
}

/**
 * Porten en cache implementerer (identitets-/tokencache, OAuth-tokencache, connector-helsecache, ...). Kjøres bundet i tid og FAIL CLOSED: en sink som kaster eller ikke svarer i tide gjør invalideringen SYNLIG som delvis
 * (`InvalidationReport.complete === false`), aldri et stille «ok». Må være idempotent (kan kjøres flere ganger for samme hendelse).
 */
export interface ConnectionInvalidationSink {
  readonly name: string;
  invalidate(target: ConnectionInvalidationTarget): void | Promise<void>;
}

export interface InvalidationSinkOutcome {
  readonly sink: string;
  readonly outcome: "ok" | "failed" | "timeout";
}

export interface InvalidationReport {
  readonly sinks: readonly InvalidationSinkOutcome[];
  /** `true` kun når HVER sink svarte ok (og minst en finnes). Ingen sinks = `false` med `sinks: []` (ikke nådd; aldri «ok»). */
  readonly complete: boolean;
}

/** Hva som skjedde i SAMME transaksjon som en begrensende endring (K5 pkt. 1 og 2): ventende bekreftelser utløpt og jobber som er berørt. */
export interface ConnectionDependentsReport {
  /** Ventende/godkjente-men-ikke-utførte bekreftelsesobjekter (`action_confirmations`) for connectorens verktøy som ble utløpt. */
  readonly confirmations_expired: number;
  /** Levende delegerte jobber (`tasks` created/running/paused) hvis kontrakt tillater connectorens verktøy: de nektes ved neste gatewaykall (ingen stille fortsettelse). Endres ikke. */
  readonly jobs_affected: number;
  /** `false` når connectoren ikke har noen kjente verktøy-id-er (katalogen mangler): da kunne verken bekreftelser eller jobber kobles til den. */
  readonly tools_mapped: boolean;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ registerradene

export type { ConnectionRow };
