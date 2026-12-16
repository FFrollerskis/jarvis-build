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
 * og godkjenningens nonce. Det siste gjelder KUN startsjekken: et kall som nektes ALLEREDE VED START leser ingen hemmelighet og brenner ingen godkjenning. For klasse C og styrt klasse D sjekkes tilkoblingen PÅ NYTT rett før leverandørkallet, og den sjekken
 * ligger ETTER hemmelighetsoppløsningen og `decision.commit` (godkjenningens nonce): en nekting der frigir reservasjonen uten leverandørkall, men hemmeligheten er da lest (kun i minnet) og godkjenningen er brukt (FAIL-SAFE: aldri et leverandørkall, aldri en gjenbrukt godkjenning).
 *
 * Revisjonsvolum (fiks-runde 1, F4; fiksrunde 2, F2): en travel løkke mot en stoppet tilkobling skal ikke skrive én revisjonsrad og ett signal per kall. Porten holder en BEGRENSET dedupe i minnet (per prosess, ingen timer): første nekting per (tenant, tilkobling eller connector, kode, modus,
 * handlingsklasse) og vindu revideres og signaleres, gjentakelser innenfor vinduet telles, og neste LAGREDE hendelse for samme nøkkel bærer `suppressed_count`. Vinduet starter ved den sist lagrede hendelsen (en vedvarende nekting gir dermed én rad per vindu, aldri null), standard 60 s, og
 * nøkkeltabellen har et FIFO-tak (2048). Handlingsklassen er med i nøkkelen så et klasse A-avslag aldri skjuler en klasse C/D-nektelse (høyst fire rader per tilkobling, kode og modus per vindu). Det er PARTIAL med vilje: tellerne ligger kun i minnet (de går tapt ved prosessdød og ved utkastelse fra taket),
 * og ulike verktøy/personer på samme tilkobling, kode og klasse slås sammen innenfor vinduet (verktøy og person er BEVISST utenfor nøkkelen). Selve avgjørelsen berøres aldri (hvert kall nektes).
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
  /** Dedupe-vinduet for revisjon og signal (standard 60 s; 0 = av, hver nekting lagres). Heltall >= 0. Kun tester og drift av porten setter den; den påvirker aldri en avgjørelse. */
  readonly dedupeWindowMs?: number;
  /** Tak for antall nøkler dedupe-tabellen holder (standard 2048, FIFO: den eldste vindusstarten kastes først). Heltall >= 1. */
  readonly dedupeMaxKeys?: number;
}

export const DEFAULT_CONNECTION_GATE_TIMEOUT_MS = 5_000;
export const DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS = 60_000;
export const DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS = 2_048;

const LEGACY: ConnectionGateOutcome = Object.freeze({ kind: "legacy" });
const DENIED: ConnectionGateOutcome = Object.freeze({ kind: "deny", reason: "connection_unavailable" });

export class ConnectionGateConfigError extends Error {
  constructor(readonly code: "mode_invalid" | "environment_invalid" | "dedupe_invalid") {
    super(`connection_gate_config_invalid: ${code}`);
    this.name = "ConnectionGateConfigError";
  }
}

/** Tilstanden for ÉN dedupe-nøkkel: når den sist LAGREDE hendelsen var, og hvor mange gjentakelser som er talt siden. */
interface DedupeEntry {
  stored_at_ms: number;
  suppressed: number;
}

/** Avgjørelsen for én nektelse: lagre (og med hvilken teller) eller undertrykk (kun telt). `entry` er null når dedupe er av eller klokken feilet. */
type DedupeAdmission = { readonly store: false } | { readonly store: true; readonly carried: number; readonly entry: DedupeEntry | null };

export class ConnectionAccessGate implements ConnectionGate {
  readonly mode: "observe" | "enforce";
  /** ES-`#private`: porten holder lesere/pool; ingenting skal kunne leses ut via `util.inspect`/`JSON.stringify`. */
  readonly #deps: ConnectionAccessGateDeps;
  private readonly environment: VaultEnvironment;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  /** ES-`#private` også her: dedupe-tilstanden (nøkler med tenant-/tilkoblings-id-er) skal heller ikke kunne leses ut via `util.inspect`/`Object.keys`. */
  readonly #dedupeWindowMs: number;
  readonly #dedupeMaxKeys: number;
  /** Innsettingsrekkefølgen er FIFO-rekkefølgen (Map): en ny vindusstart flyttes bakerst, så det er alltid den eldste vindusstarten som kastes ved taket. Ingen timer; opprydding skjer kun ved innsetting. */
  readonly #dedupe = new Map<string, DedupeEntry>();

  constructor(deps: ConnectionAccessGateDeps) {
    if (deps.mode !== "observe" && deps.mode !== "enforce") throw new ConnectionGateConfigError("mode_invalid");
    if (!isVaultEnvironment(deps.environment)) throw new ConnectionGateConfigError("environment_invalid");
    const window = deps.dedupeWindowMs ?? DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS;
    const maxKeys = deps.dedupeMaxKeys ?? DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS;
    if (!Number.isSafeInteger(window) || window < 0 || !Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new ConnectionGateConfigError("dedupe_invalid");
    this.#deps = deps;
    this.mode = deps.mode;
    this.environment = deps.environment;
    this.now = deps.now ?? (() => new Date());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_CONNECTION_GATE_TIMEOUT_MS;
    this.#dedupeWindowMs = window;
    this.#dedupeMaxKeys = maxKeys;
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

  /**
   * Dedupe-avgjørelsen for ÉN nektelse (F4; fiksrunde 2, F2). SYNKRON (ingen `await` mellom lesing og oppdatering: samtidige kall kan ikke begge bli «første»). Nøkkelen er (tenant, tilkobling eller, uten tilkobling, connectorene, kode, modus, handlingsklasse) som en JSON-liste (entydig, ingen skilletegn å forveksle).
   * Verktøy og person er BEVISST ikke med i nøkkelen (volumet skal holdes nede; en travel løkke fra mange personer skal ikke gi én rad per person); handlingsklassen ER med så et klasse A-avslag ikke skjuler en klasse C/D-nektelse på samme tilkobling og kode.
   * Innenfor vinduet (regnet fra den sist LAGREDE hendelsen) telles nektelsen og lagres ikke; ellers lagres den og bærer de talte gjentakelsene. En klokke som går bakover eller en feilende klokke gir alltid lagring (aldri færre rader enn uten dedupe, bortsett fra de talte gjentakelsene).
   */
  private admit(tenantId: string, connectionId: string | null, connectorIds: readonly string[], code: ConnectionDenialCode, actionClass: ConnectionActionClass): DedupeAdmission {
    if (this.#dedupeWindowMs === 0) return { store: true, carried: 0, entry: null };
    let nowMs: number;
    try {
      nowMs = this.now().getTime();
    } catch {
      return { store: true, carried: 0, entry: null };
    }
    const key = JSON.stringify([tenantId, connectionId !== null ? ["connection", connectionId] : ["connectors", [...connectorIds].sort()], code, this.mode, actionClass]);
    const existing = this.#dedupe.get(key);
    if (existing !== undefined) {
      const age = nowMs - existing.stored_at_ms;
      if (age >= 0 && age < this.#dedupeWindowMs) {
        existing.suppressed = Math.min(existing.suppressed + 1, Number.MAX_SAFE_INTEGER);
        return { store: false };
      }
      const carried = existing.suppressed;
      existing.stored_at_ms = nowMs;
      existing.suppressed = 0;
      // ny vindusstart = bakerst i FIFO-køen
      this.#dedupe.delete(key);
      this.#dedupe.set(key, existing);
      return { store: true, carried, entry: existing };
    }
    if (this.#dedupe.size >= this.#dedupeMaxKeys) {
      const oldest = this.#dedupe.keys().next();
      if (oldest.done !== true) this.#dedupe.delete(oldest.value);
    }
    const entry: DedupeEntry = { stored_at_ms: nowMs, suppressed: 0 };
    this.#dedupe.set(key, entry);
    return { store: true, carried: 0, entry };
  }

  /**
   * Revisjon og signal. Nyttelasten bærer KUN faste koder, id-er og tellinger (aldri verdi, leverandørtekst eller PII). Aldri et kast ut herfra. Gjentatte nektelser innenfor dedupe-vinduet lagres ikke (de telles); den første lagrede etter vinduet bærer `suppressed_count`
   * (i revisjonen og i signalet). Selve nektelsen (`DENIED`) berøres aldri av dedupe.
   */
  private async record(
    request: ConnectionGateRequest, code: ConnectionDenialCode, connectionId: string | null, connectorIds: readonly string[], type: ConnectionAuditType, signalKind: ConnectionSignalKind
  ): Promise<void> {
    const admission = this.admit(request.tenant_id, connectionId, connectorIds, code, request.action_class);
    if (!admission.store) return;
    const carried = admission.carried;
    const corr = request.correlation;
    const payload: Record<string, unknown> = {
      mode: this.mode, code, environment: this.environment, tool_id: request.tool_id, action: request.action, action_class: request.action_class,
      ...(connectionId !== null ? { connection_id: connectionId } : {}), ...(connectorIds.length > 0 ? { connector_ids: [...connectorIds] } : {}),
      ...(type === "connection.would_deny" ? { would_deny: true } : {}), ...(corr?.policy_decision_id !== undefined ? { policy_decision_id: corr.policy_decision_id } : {}),
      ...(carried > 0 ? { suppressed_count: carried } : {})
    };
    let delivered = false;
    try {
      await this.bounded(this.#deps.audit.record(
        { tenant_id: request.tenant_id, person_id: request.person_id, ...(request.session_id !== undefined ? { session_id: request.session_id } : {}), ...(request.device_id !== undefined ? { device_id: request.device_id } : {}) },
        {
          type, decision: type === "connection.denied" ? "DENY" : "ALLOW", reason: code, tool_id: request.tool_id, action: request.action, payload,
          ...(corr?.task_id !== undefined ? { task_id: corr.task_id } : {}), ...(corr?.trace_id !== undefined ? { trace_id: corr.trace_id } : {})
        }
      ));
      delivered = true;
    } catch {
      // revisjonen er best effort: en feil kan aldri endre en avgjørelse
    }
    try {
      await this.bounded(Promise.resolve(this.#deps.signals.emit({
        kind: signalKind, tenant_id: request.tenant_id, at_ms: this.now().getTime(), code, environment: this.environment,
        ...(connectionId !== null ? { connection_id: connectionId } : {}),
        ...(corr?.task_id !== undefined && CONNECTION_CORRELATION_RE.test(corr.task_id) ? { correlation: corr.task_id } : {}),
        ...(carried > 0 ? { suppressed_count: carried } : {})
      })));
      delivered = true;
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
    // En teller som verken revisjonen eller signalet fikk med seg tas med til neste lagrede hendelse (aldri stille tapt fordi en sink feilet).
    if (!delivered && carried > 0 && admission.entry !== null) admission.entry.suppressed += carried;
  }
}

function needsProviderCheck(candidate: ConnectionCandidate): boolean {
  const { row } = candidate;
  return (row.mode === "ai_provider" || row.mode === "delegated_user") && isPersonDataClass(row.data_class);
}
