import {
  ConnectionSignalSchema, buildConnectorCatalog, type ConnectionCandidate, type ConnectionRow, type ConnectionSignal, type ConnectionSignalSink, type ConnectorCatalog, type ProviderVerificationRow
} from "@jarvis/contracts";
import type {
  ConnectionAuditEntry, ConnectionAuditSink, ConnectionAuditSubject, ConnectionCandidates, ConnectionInvalidationSink, ConnectionInvalidationTarget, ConnectionReader
} from "../../src/connections/types.ts";

/**
 * WP-MC6a: testimplementasjoner av portene i connections-registeret (ingen database, ingen leverandør). KUN for tester: filen ligger under `test/support/` (MC5b/MC7-presedensen), ikke i `src/` og ikke i barrelen `@jarvis/core/testing`
 * (d396-vakten). Importeres relativt av testene.
 */

/** Husker signalene i leveringsrekkefølge; et signal som ikke validerer kastes (som i drift: en sink kan aldri endre en avgjørelse, så avsenderen fanger det). */
export class RecordingConnectionSignalSink implements ConnectionSignalSink {
  private readonly seen: ConnectionSignal[] = [];
  constructor(private readonly options: { throwOnEmit?: boolean } = {}) {}
  emit(signal: ConnectionSignal): void {
    if (this.options.throwOnEmit === true) throw new Error("sink_down");
    const parsed = ConnectionSignalSchema.safeParse(signal);
    if (!parsed.success) throw new Error("connection_signal_invalid");
    this.seen.push(parsed.data);
  }
  get signals(): readonly ConnectionSignal[] {
    return [...this.seen];
  }
  ofKind(kind: string): ConnectionSignal[] {
    return this.seen.filter((s) => s.kind === kind);
  }
}

export class MemoryConnectionAuditSink implements ConnectionAuditSink {
  readonly entries: Array<{ subject: ConnectionAuditSubject; entry: ConnectionAuditEntry }> = [];
  constructor(private readonly options: { throwOnRecord?: boolean; hang?: boolean } = {}) {}
  record(subject: ConnectionAuditSubject, entry: ConnectionAuditEntry): Promise<void> {
    if (this.options.hang === true) return new Promise<void>(() => undefined);
    if (this.options.throwOnRecord === true) return Promise.reject(new Error("audit_down"));
    this.entries.push({ subject, entry });
    return Promise.resolve();
  }
  ofType(type: string): ConnectionAuditEntry[] {
    return this.entries.filter((e) => e.entry.type === type).map((e) => e.entry);
  }
}

/** Et register i minnet (kandidatene returneres som de er satt; filtreringen på person gjør beslutningsfunksjonen, ikke denne leseren: den er IKKE en kopi av SQL-en). */
export class FakeConnectionReader implements ConnectionReader {
  candidatesResult: ConnectionCandidates = { candidates: [], invalid: 0 };
  providerResult: readonly ProviderVerificationRow[] = [];
  readonly candidateQueries: Array<{ tenant_id: string; environment: string; connector_ids: readonly string[]; person_id: string }> = [];
  readonly providerQueries: Array<{ tenant_id: string; providers: readonly string[] }> = [];
  failCandidates = false;
  failProviders = false;
  hangCandidates = false;
  hangProviders = false;

  put(...rows: Array<ConnectionRow | ConnectionCandidate>): void {
    this.candidatesResult = { candidates: rows.map((r) => ("row" in r ? r : { row: r, facts: null })), invalid: this.candidatesResult.invalid };
  }
  candidates(query: { tenant_id: string; environment: string; connector_ids: readonly string[]; person_id: string }): Promise<ConnectionCandidates> {
    this.candidateQueries.push(query);
    if (this.hangCandidates) return new Promise<ConnectionCandidates>(() => undefined);
    if (this.failCandidates) return Promise.reject(new Error("registry_down"));
    return Promise.resolve(this.candidatesResult);
  }
  providerRows(query: { tenant_id: string; providers: readonly string[] }): Promise<readonly ProviderVerificationRow[]> {
    this.providerQueries.push(query);
    if (this.hangProviders) return new Promise<readonly ProviderVerificationRow[]>(() => undefined);
    if (this.failProviders) return Promise.reject(new Error("registry_down"));
    return Promise.resolve(this.providerResult);
  }
}

/** En cache-sink som husker hva den ble bedt om, og kan feile eller henge. */
export class RecordingInvalidationSink implements ConnectionInvalidationSink {
  readonly targets: ConnectionInvalidationTarget[] = [];
  private failuresLeft: number;
  constructor(readonly name: string, private readonly behavior: { fail?: boolean; hang?: boolean; failTimes?: number } = {}) {
    this.failuresLeft = behavior.failTimes ?? 0;
  }
  invalidate(target: ConnectionInvalidationTarget): void | Promise<void> {
    this.targets.push(target);
    if (this.behavior.hang === true) return new Promise<void>(() => undefined);
    if (this.behavior.fail === true) throw new Error("cache_down");
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      throw new Error("cache_down");
    }
    return undefined;
  }
}

/** En liten katalog med de connectorene testene trenger (deler `JARVIS_GOOGLE_TOKEN` mellom kalender og disk som i drift). */
export function testCatalog(): ConnectorCatalog {
  return buildConnectorCatalog(
    [
      { id: "google_calendar", category: "tool_gateway", credential_refs: ["JARVIS_GOOGLE_TOKEN"], tool_ids: ["calendar", "google_calendar"] },
      { id: "google_drive", category: "tool_gateway", credential_refs: ["JARVIS_GOOGLE_TOKEN"], tool_ids: ["drive", "google_drive"] },
      { id: "gmail", category: "tool_gateway", credential_refs: ["JARVIS_EMAIL_TOKEN"], tool_ids: ["email"] },
      { id: "slack", category: "tool_gateway", credential_refs: ["JARVIS_SLACK_BOT_TOKEN"], tool_ids: ["slack"] },
      { id: "stripe", category: "finance", credential_refs: ["JARVIS_STRIPE_SECRET_KEY"], tool_ids: ["finance_stripe"] },
      { id: "openai", category: "model_provider", credential_refs: ["OPENAI_API_KEY"], tool_ids: [] },
      { id: "openai_images", category: "tool_gateway", credential_refs: ["JARVIS_OPENAI_IMAGES_API_KEY"], tool_ids: ["openai_images"] }
    ],
    ["JARVIS_BUSINESS_INTERNAL_TOKEN"]
  );
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
let seq = 0;
const code26 = (n: number): string => `${"a".repeat(21)}${ALPHA[Math.floor(n / 1024) % 32]}${ALPHA[Math.floor(n / 32) % 32]}${ALPHA[n % 32]}${"a".repeat(2)}`;

/** En rad i minnet (standard: aktiv organisasjonseid tilkobling i prod). */
export function connectionRow(over: Partial<ConnectionRow> = {}): ConnectionRow {
  seq += 1;
  return {
    connection_id: `conn_${code26(seq)}`, tenant_id: "tenant-a", environment: "prod", mode: "organization_owned", connector_id: "slack", account_label: `main_${seq}`, secret_ref_id: `sref_${code26(seq)}`, scopes: [], status: "active",
    data_class: "BUSINESS_CONFIDENTIAL", delegated_person_id: null, verification_status: "verified", verified_at: "2026-12-01T00:00:00.000Z", verification_expires_at: null, created_by: "system:test", created_at: "2026-12-01T00:00:00.000Z",
    status_changed_at: "2026-12-01T00:00:00.000Z", ...over
  };
}

export function providerRow(over: Partial<ProviderVerificationRow> = {}): ProviderVerificationRow {
  seq += 1;
  return {
    verification_id: `pver_${code26(seq)}`, tenant_id: "tenant-a", provider: "openai", kind: "legal", status: "passed", evidence_ref: "doc:1", blocks: ["ai_data_egress", "delegated_person_data"], verified_at: "2026-12-01T00:00:00.000Z", expires_at: null,
    created_by: "system:test", created_at: "2026-12-01T00:00:00.000Z", status_changed_at: "2026-12-01T00:00:00.000Z", ...over
  };
}
