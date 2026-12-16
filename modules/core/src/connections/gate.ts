import {
  CONNECTION_CORRELATION_RE, connectorIdsForCall, decideConnectionAccess, isPersonDataClass, isVaultEnvironment,
  type ConnectionAccessDecision, type ConnectionActionClass, type ConnectionAuditType, type ConnectionCandidate, type ConnectionDenialCode, type ConnectionRow, type ConnectionSignalKind, type ConnectionSignalSink, type ConnectorCatalog,
  type ProviderVerificationRow, type VaultEnvironment
} from "@jarvis/contracts";
import type { ConnectionAuditSink, ConnectionGate, ConnectionGateOutcome, ConnectionGateRequest, ConnectionReader } from "./types.ts";

/**
 * Hva registeret sier om en connector i et omfang, lest med SAMME leser og SAMME regler som porten (fiks-runde 1, F2: eierens CLI-forhåndsvisning skal vise det gatewayen faktisk avgjør, ikke bare den ene raden). `override` er KUN til forhåndsvisning
 * (en rad som erstatter raden med samme id: hva som ville gjelde etter en endring); porten setter den aldri.
 */
export interface RegistryReadQuery {
  readonly tenant_id: string;
  readonly environment: VaultEnvironment;
  readonly connector_ids: readonly string[];
  readonly person_id: string;
  readonly override?: ConnectionRow;
}

export interface RegistryRead {
  readonly candidates: readonly ConnectionCandidate[];
  readonly invalid: number;
  readonly providerRows: readonly ProviderVerificationRow[];
}

/** Leser kandidatradene (delegerte kun for personen selv) og, KUN når en kandidat er en AI-provider/delegert tilkobling med persondata (§13.3), provider-verifiseringene. `wrap` bærer tidsgrensen (porten); standard er ingen. */
export async function readRegistryForCall(reader: ConnectionReader, query: RegistryReadQuery, wrap: <T>(promise: Promise<T>) => Promise<T> = (promise) => promise): Promise<RegistryRead> {
  const found = await wrap(reader.candidates({ tenant_id: query.tenant_id, environment: query.environment, connector_ids: query.connector_ids, person_id: query.person_id }));
  const override = query.override;
  const candidates = override === undefined ? found.candidates : found.candidates.map((c) => (c.row.connection_id === override.connection_id ? { ...c, row: override } : c));
  const providers = [...new Set(candidates.filter((c) => needsProviderCheck(c)).map((c) => c.row.connector_id))].sort();
  const providerRows = providers.length === 0 ? [] : await wrap(reader.providerRows({ tenant_id: query.tenant_id, providers }));
  return { candidates, invalid: found.invalid, providerRows };
}

/** Ren: avgjørelsen for en lesing (`decideConnectionAccess`). Én lesing kan avgjøres for begge handlingsklasser uten å lese på nytt. */
export function decideFromRegistryRead(read: RegistryRead, input: { readonly action_class: ConnectionActionClass; readonly person_id: string; readonly now: Date }): ConnectionAccessDecision {
  return decideConnectionAccess({
    candidates: read.candidates, invalid_rows: read.invalid, action_class: input.action_class, person_id: input.person_id, provider_rows: read.providerRows, now: input.now
  });
}

/**
 * WP-MC6a (K4, K6; HF3 §8.1 pkt. 6, §13.2/§13.3, D-MC-15/D-MC-18): `ConnectionAccessGate` - ORG-SCOPET frys/revoke i Tool Gateway. Avgjørelsen er den rene `decideConnectionAccess` (contracts); denne klassen er limet: finn hvilke connectorer kallet treffer
 * (`connectorIdsForCall`, A1), les de REGISTRERTE radene for (tenant, prosessens miljø, connector) og (kun når nødvendig) provider-verifiseringene, avgjør, og revider.
 *
 * Plassering i gatewayen: ETTER eier-binding, `credential_ref_resolver`, GLOBAL frys og tilbakekalling (`isFrozenDurable`/`isRevokedDurable` er uendret og sjekkes FØRST: ingen vei der en org-revoke omgår den globale, og omvendt) og FØR hemmelighetsoppløsning
 * og godkjenningens nonce (en nektet tilkobling verken leser en hemmelighet eller brenner en godkjenning).
 *
 * Eier-suverenitet (D-41): kun REGISTRERTE tilkoblinger styres. Et kall som ikke treffer noen registrert rad (de aller fleste, og ALLE eierens eksisterende connectors) er `legacy`: den eldre stien UENDRET, og atferden er byte-lik main. `observe` beregner alt og
 * reviderer `connection.would_deny` (+ signal), men returnerer alltid `legacy`/`allow`. `enforce` nekter (`connection.denied`) med ÉN fast klientkode. En intern feil (databasen, et kast) er `deny` i `enforce` og `legacy` i `observe`: porten kaster aldri.
 * Revisjon og signaler er best effort og kan aldri endre en avgjørelse.
 */
export interface ConnectionAccessGateDeps {
  readonly mode: "observe" | "enforce";
  /** Prosessens validerte miljø (`JARVIS_ENV`): kun tilkoblinger i DETTE miljøet styrer kallet. */
  readonly environment: VaultEnvironment;
  readonly catalog: ConnectorCatalog;
  readonly reader: ConnectionReader;
  readonly audit: ConnectionAuditSink;
  readonly signals: ConnectionSignalSink;
  readonly now?: () => Date;
  /** Tak for registeroppslaget (standard 5 s): et hengt oppslag er `deny` i `enforce` og `legacy` i `observe`. */
  readonly timeoutMs?: number;
}

export const DEFAULT_CONNECTION_GATE_TIMEOUT_MS = 5_000;

const LEGACY: ConnectionGateOutcome = Object.freeze({ kind: "legacy" });
const DENIED: ConnectionGateOutcome = Object.freeze({ kind: "deny", reason: "connection_unavailable" });

export class ConnectionGateConfigError extends Error {
  constructor(readonly code: "mode_invalid" | "environment_invalid") {
    super(`connection_gate_config_invalid: ${code}`);
    this.name = "ConnectionGateConfigError";
  }
}

export class ConnectionAccessGate implements ConnectionGate {
  readonly mode: "observe" | "enforce";
  /** ES-`#private`: porten holder lesere/pool; ingenting skal kunne leses ut via `util.inspect`/`JSON.stringify`. */
  readonly #deps: ConnectionAccessGateDeps;
  private readonly environment: VaultEnvironment;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(deps: ConnectionAccessGateDeps) {
    if (deps.mode !== "observe" && deps.mode !== "enforce") throw new ConnectionGateConfigError("mode_invalid");
    if (!isVaultEnvironment(deps.environment)) throw new ConnectionGateConfigError("environment_invalid");
    this.#deps = deps;
    this.mode = deps.mode;
    this.environment = deps.environment;
    this.now = deps.now ?? (() => new Date());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_CONNECTION_GATE_TIMEOUT_MS;
  }

  toJSON(): { name: string; mode: "observe" | "enforce"; environment: VaultEnvironment } {
    return { name: "connection-access-gate", mode: this.mode, environment: this.environment };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `ConnectionAccessGate<${this.mode}/${this.environment}>`;
  }

  async evaluate(request: ConnectionGateRequest): Promise<ConnectionGateOutcome> {
    try {
      return await this.evaluateInner(request);
    } catch {
      // Aldri et kast ut av porten (en intern feil er `deny` i enforce og `legacy` i observe; observe endrer aldri atferd). Selve feilen revideres som `gate_unavailable` (best effort).
      return this.finish(request, { kind: "deny", code: "gate_unavailable", connection_id: null }, []);
    }
  }

  private async evaluateInner(request: ConnectionGateRequest): Promise<ConnectionGateOutcome> {
    const { reader, catalog } = this.#deps;
    // (1) Hvilke connectorer treffer kallet? Ingen = ingen tilkobling styrer det (intern/ukatalogisert vei): ingen databaselesing, atferden er byte-lik main.
    const connectorIds = connectorIdsForCall(catalog, { tool_id: request.tool_id, credential_ref: request.credential_ref });
    if (connectorIds.length === 0) return LEGACY;
    // (2) De registrerte radene for (tenant, prosessens miljø, connectorer); delegerte rader kun for personen selv. (3) Provider-verifiseringer leses KUN når en kandidat er en AI-provider/delegert tilkobling med persondata (§13.3); ellers ingen ekstra spørring.
    const read = await readRegistryForCall(reader, { tenant_id: request.tenant_id, environment: this.environment, connector_ids: connectorIds, person_id: request.person_id }, (promise) => this.bounded(promise));
    // (4) Avgjørelsen er deny-wins per connector (en stoppet rad stopper connectoren) og nekter når NOEN av connectorene kallet treffer nektes.
    const decision = decideFromRegistryRead(read, { action_class: request.action_class, person_id: request.person_id, now: this.now() });
    return this.finish(request, decision, connectorIds);
  }

  private async finish(request: ConnectionGateRequest, decision: ConnectionAccessDecision, connectorIds: readonly string[]): Promise<ConnectionGateOutcome> {
    if (decision.kind === "legacy") return LEGACY;
    if (decision.kind === "allow") return { kind: "allow", connection_ids: decision.connection_ids };
    if (this.mode === "observe") {
      await this.record(request, decision.code, decision.connection_id, connectorIds, "connection.would_deny", "would_deny");
      return LEGACY;
    }
    await this.record(request, decision.code, decision.connection_id, connectorIds, "connection.denied", "denied");
    return DENIED;
  }

  private bounded<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("connection_gate_timeout")), this.timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  /** Revisjon og signal. Nyttelasten bærer KUN faste koder, id-er og tellinger (aldri verdi, leverandørtekst eller PII). Aldri et kast ut herfra. */
  private async record(
    request: ConnectionGateRequest, code: ConnectionDenialCode, connectionId: string | null, connectorIds: readonly string[], type: ConnectionAuditType, signalKind: ConnectionSignalKind
  ): Promise<void> {
    const corr = request.correlation;
    const payload: Record<string, unknown> = {
      mode: this.mode, code, environment: this.environment, tool_id: request.tool_id, action: request.action, action_class: request.action_class,
      ...(connectionId !== null ? { connection_id: connectionId } : {}), ...(connectorIds.length > 0 ? { connector_ids: [...connectorIds] } : {}),
      ...(type === "connection.would_deny" ? { would_deny: true } : {}), ...(corr?.policy_decision_id !== undefined ? { policy_decision_id: corr.policy_decision_id } : {})
    };
    try {
      await this.bounded(this.#deps.audit.record(
        { tenant_id: request.tenant_id, person_id: request.person_id, ...(request.session_id !== undefined ? { session_id: request.session_id } : {}), ...(request.device_id !== undefined ? { device_id: request.device_id } : {}) },
        {
          type, decision: type === "connection.denied" ? "DENY" : "ALLOW", reason: code, tool_id: request.tool_id, action: request.action, payload,
          ...(corr?.task_id !== undefined ? { task_id: corr.task_id } : {}), ...(corr?.trace_id !== undefined ? { trace_id: corr.trace_id } : {})
        }
      ));
    } catch {
      // revisjonen er best effort: en feil kan aldri endre en avgjørelse
    }
    try {
      await this.bounded(Promise.resolve(this.#deps.signals.emit({
        kind: signalKind, tenant_id: request.tenant_id, at_ms: this.now().getTime(), code, environment: this.environment,
        ...(connectionId !== null ? { connection_id: connectionId } : {}),
        ...(corr?.task_id !== undefined && CONNECTION_CORRELATION_RE.test(corr.task_id) ? { correlation: corr.task_id } : {})
      })));
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }
}

function needsProviderCheck(candidate: ConnectionCandidate): boolean {
  const { row } = candidate;
  return (row.mode === "ai_provider" || row.mode === "delegated_user") && isPersonDataClass(row.data_class);
}
