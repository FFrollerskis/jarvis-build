import {
  ResolutionScopeSchema, VAULT_CREDENTIAL_REF_RE, VAULT_JOB_CLASSES, isSecretRefId, isVaultEnvironment, parseVaultLocator, resolutionScopeKey, vaultLocatorHash,
  type ResolutionScope, type ResolverDenialCode, type SecretRefRow, type VaultEnvironment, type VaultJobClass, type VaultLocatorParts, type VaultSignalSink
} from "@jarvis/contracts";
import type {
  IdentityGrant, MachineIdentityProvider, OrgCredentialOutcome, OrgCredentialRequest, OrgCredentialResolver, OrgVaultReader, SecretRefReader, VaultAuditEntry, VaultAuditSink, VaultReadResult
} from "./types.ts";

/**
 * WP-MC5b (K3, K4, K5; HF3 §5.1/§6.1, D-MC-04/09/32): `OrgSecretResolver` - per-org oppløsning av en credential-referanse. Alle regler er fail closed og avgjøres i denne rekkefølgen (hver gir én intern, lukket avslagskode):
 *   (a) tenant: raden MÅ tilhøre identitetens tenant (RLS skjuler en annen tenants rad: en gjettet id gir `ref_not_registered`; den eksplisitte kodesjekken `tenant_mismatch` er det andre laget hvis en rad likevel skulle komme fra en annen tenant);
 *   (b) miljø: radens miljø MÅ være lik PROSESSENS miljø - avgjort FØR noe identitets- eller hvelvkall (en prod-ref i en dev-prosess får aldri en eneste forespørsel til hvelvet);
 *   (c) status: kun `active` (en tilbakekalt/avviklet/under-rotasjon/rotasjonspåkrevd ref løses ikke);
 *   (d) jobbklasse: scopets klasse MÅ stå i `allowed_job_classes`;
 *   (e) lokator: valideres PÅ NYTT ved bruk (form, tenant- og miljøsegment mot raden OG prosessen);
 *   (f) verdien returneres kun til kalleren i minnet - aldri i revisjon, signal, logg, feilmelding eller LLM-kontekst (interne feil er faste koder);
 *   (g) uregistrerte statiske `credential_ref` er IKKE styrt: de virker UENDRET (`legacy`) til tenanten uttrykkelig har registrert et ref for dem. Et styrt navn faller ALDRI tilbake til legacy ved et avslag.
 * `observe` beregner alt og reviderer `vault.would_deny` (+ signal), men bruker alltid den eldre stien og rører aldri hvelvet eller identiteten. `enforce` nekter (`vault.denied`) eller leser verdien via en kortlevd, scope-bundet identitet.
 * En intern feil (databasen, identiteten, hvelvet, et kast) er `denied` i `enforce` og `legacy` i `observe`: resolveren kaster aldri. Revisjon og signaler er best effort og kan aldri endre en avgjørelse.
 */
export interface OrgSecretResolverDeps {
  readonly mode: "observe" | "enforce";
  /** Prosessens miljø (validert `JARVIS_ENV`). */
  readonly environment: VaultEnvironment;
  /** Jobbklassen for kall uten jobbkontrakt: `interactive` (api) eller `scheduled` (worker). */
  readonly defaultJobClass: VaultJobClass;
  readonly registry: SecretRefReader;
  readonly audit: VaultAuditSink;
  readonly signals: VaultSignalSink;
  /** Påkrevd for `enforce` (uten dem er alle styrte refs `scope_unavailable`). */
  readonly identity?: MachineIdentityProvider;
  readonly vault?: OrgVaultReader;
  readonly now?: () => number;
  /** Høyst én `last_used_at`-skriving per ref per intervall (standard 1 time). */
  readonly useIntervalMs?: number;
  /** Tak for identitets-/hvelvkall (standard 10 s): et hengt kall er `scope_unavailable`. */
  readonly timeoutMs?: number;
}

const LEGACY: OrgCredentialOutcome = Object.freeze({ kind: "legacy" });
const DENIED: OrgCredentialOutcome = Object.freeze({ kind: "denied", reason: "credential_unavailable" });
export const DEFAULT_VAULT_USE_INTERVAL_MS = 3_600_000;
export const DEFAULT_VAULT_CALL_TIMEOUT_MS = 10_000;

export class OrgSecretResolverConfigError extends Error {
  constructor(readonly code: "mode_invalid" | "environment_invalid" | "job_class_invalid" | "vault_environment_mismatch") {
    super(`org_secret_resolver_config_invalid: ${code}`);
    this.name = "OrgSecretResolverConfigError";
  }
}

type Decision = { readonly ok: true; readonly parts: VaultLocatorParts } | { readonly ok: false; readonly code: ResolverDenialCode };

export class OrgSecretResolver implements OrgCredentialResolver {
  readonly mode: "observe" | "enforce";
  /** ES-`#private` (B-L2): resolveren holder identitetsleverandøren (og dermed klienthemmeligheter) og databasepoolen; ingenting av det skal kunne leses ut via `util.inspect`/`JSON.stringify` av resolveren eller et objekt som holder den. */
  readonly #deps: OrgSecretResolverDeps;
  private readonly environment: VaultEnvironment;
  private readonly defaultJobClass: VaultJobClass;
  private readonly now: () => number;
  private readonly useIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(deps: OrgSecretResolverDeps) {
    this.#deps = deps;
    if (deps.mode !== "observe" && deps.mode !== "enforce") throw new OrgSecretResolverConfigError("mode_invalid");
    if (!isVaultEnvironment(deps.environment)) throw new OrgSecretResolverConfigError("environment_invalid");
    if (!(VAULT_JOB_CLASSES as readonly string[]).includes(deps.defaultJobClass)) throw new OrgSecretResolverConfigError("job_class_invalid");
    // Forsvar i dybden: en leser bundet til et ANNET miljø enn prosessen kan aldri kobles på.
    if (deps.vault !== undefined && deps.vault.environment !== deps.environment) throw new OrgSecretResolverConfigError("vault_environment_mismatch");
    this.mode = deps.mode;
    this.environment = deps.environment;
    this.defaultJobClass = deps.defaultJobClass;
    this.now = deps.now ?? Date.now;
    this.useIntervalMs = deps.useIntervalMs ?? DEFAULT_VAULT_USE_INTERVAL_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_VAULT_CALL_TIMEOUT_MS;
  }

  toJSON(): { name: string; mode: "observe" | "enforce"; environment: VaultEnvironment } {
    return { name: "org-secret-resolver", mode: this.mode, environment: this.environment };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `OrgSecretResolver<${this.mode}/${this.environment}>`;
  }

  async resolve(request: OrgCredentialRequest): Promise<OrgCredentialOutcome> {
    try {
      return await this.resolveInner(request);
    } catch {
      // Aldri et kast ut av resolveren (en feil her er `denied` i enforce og `legacy` i observe; observe endrer aldri atferd).
      return this.mode === "enforce" ? DENIED : LEGACY;
    }
  }

  private async resolveInner(request: OrgCredentialRequest): Promise<OrgCredentialOutcome> {
    const tenant = request.identity.tenant_id;
    const ref = request.credentialRef;
    const byId = isSecretRefId(ref);
    // (g) Kun en `secret_ref_id` eller en statisk `credential_ref` med gyldig form kan være styrt; alt annet er legacy uten noe oppslag.
    if (!byId && !(typeof ref === "string" && VAULT_CREDENTIAL_REF_RE.test(ref))) return LEGACY;
    let row: SecretRefRow | null;
    try {
      // B-L4: et hengt registeroppslag (databasestopp) er et avslag i `enforce` og `legacy` i `observe` etter tidsgrensen - aldri en hengende credential-lesing.
      row = await this.bounded(byId ? this.#deps.registry.findById(tenant, ref) : this.#deps.registry.findByCredentialRef(tenant, this.environment, ref));
    } catch {
      return this.mode === "enforce" ? this.deny(request, null, "scope_unavailable", { stage: "registry" }) : LEGACY;
    }
    if (row === null) {
      // En statisk ref uten rad er IKKE styrt (legacy). En `sref_`-id uten synlig rad (finnes ikke, eller tilhører en annen tenant som RLS skjuler) kan aldri være en legacy-hemmelighet.
      if (!byId) return LEGACY;
      return this.refuse(request, null, "ref_not_registered");
    }
    const scope = this.scopeOf(request);
    if (scope === null) return this.refuse(request, row, "scope_unavailable", { stage: "scope" });
    const decision = this.evaluate(row, scope);
    if (!decision.ok) return this.refuse(request, row, decision.code, undefined, scope);
    if (this.mode === "observe") return LEGACY;
    return this.read(request, row, scope, decision.parts);
  }

  /**
   * Jobbklassen og jobb-id-en for kallet (B-M1): det ambiente skopet (`jobScope`: et planlagt sveip, en jobb, også for nøstede kall) går først, så den eldre `job` (task-id fra jobbkontrakten = `background_job`), ellers prosessens standardklasse.
   * Aldri en bredere klasse enn skopet: gatewayen gir ytterste skop (`job-scope.ts`), og `jobScope` er den ENE kilden når det finnes.
   */
  private jobOf(request: OrgCredentialRequest): { readonly job_class: VaultJobClass; readonly job_id?: string } {
    if (request.jobScope !== undefined) return request.jobScope;
    if (request.job !== undefined) return { job_class: "background_job", job_id: request.job.task_id };
    return { job_class: this.defaultJobClass };
  }

  /** Scopet: tenant fra den autentiserte identiteten, prosessens miljø, jobbklasse fra skopet/jobbkontrakten (ellers prosessens standard). Ugyldig = `null` (aldri en delvis korreksjon). */
  private scopeOf(request: OrgCredentialRequest): ResolutionScope | null {
    const job = this.jobOf(request);
    const parsed = ResolutionScopeSchema.safeParse({
      tenant_id: request.identity.tenant_id,
      environment: this.environment,
      job_class: job.job_class,
      ...(job.job_id !== undefined ? { job_id: job.job_id } : {})
    });
    return parsed.success ? parsed.data : null;
  }

  /** Reglene (a)-(e) i fast rekkefølge: miljø før status og jobbklasse, så en prod-ref i en dev-prosess alltid sier `environment_mismatch`. */
  private evaluate(row: SecretRefRow, scope: ResolutionScope): Decision {
    if (row.tenant_id !== scope.tenant_id) return { ok: false, code: "tenant_mismatch" };
    if (row.environment !== this.environment) return { ok: false, code: "environment_mismatch" };
    if (row.status !== "active") return { ok: false, code: "ref_not_active" };
    if (!row.allowed_job_classes.includes(scope.job_class)) return { ok: false, code: "job_class_not_allowed" };
    const parsed = parseVaultLocator(row.vault_locator);
    if (!parsed.ok) return { ok: false, code: "locator_invalid" };
    if (parsed.parts.tenant_id !== scope.tenant_id || parsed.parts.tenant_id !== row.tenant_id) return { ok: false, code: "tenant_mismatch" };
    if (parsed.parts.environment !== this.environment || parsed.parts.environment !== row.environment) return { ok: false, code: "environment_mismatch" };
    return { ok: true, parts: parsed.parts };
  }

  /** Et avslag fra reglene: `observe` reviderer «ville nektet» og bruker den eldre stien; `enforce` nekter. */
  private async refuse(request: OrgCredentialRequest, row: SecretRefRow | null, code: ResolverDenialCode, extra?: Record<string, unknown>, scope?: ResolutionScope): Promise<OrgCredentialOutcome> {
    if (this.mode === "observe") {
      await this.record(request, row, "vault.would_deny", "would_deny", code, { ...extra, mode: "observe" }, scope);
      return LEGACY;
    }
    return this.deny(request, row, code, extra, scope);
  }

  private async deny(request: OrgCredentialRequest, row: SecretRefRow | null, code: ResolverDenialCode, extra?: Record<string, unknown>, scope?: ResolutionScope): Promise<OrgCredentialOutcome> {
    await this.record(request, row, "vault.denied", "denied", code, { ...extra, mode: "enforce" }, scope);
    return DENIED;
  }

  /** `enforce`: identitet for scopet -> hvelvet -> verdien (kun i minnet). Ingen fallback til en bredere identitet eller til legacy. */
  private async read(request: OrgCredentialRequest, row: SecretRefRow, scope: ResolutionScope, parts: VaultLocatorParts): Promise<OrgCredentialOutcome> {
    const { identity, vault } = this.#deps;
    if (identity === undefined || vault === undefined) return this.deny(request, row, "scope_unavailable", { stage: "unconfigured" }, scope);
    let result: VaultReadResult;
    try {
      result = await this.attempt(identity, vault, scope, parts);
      if (result.status === "unavailable" && result.reason === "auth_failed") {
        // En 401 fra hvelvet betyr utløpt/tilbakekalt token: forkast det bufrede tokenet og forsøk NØYAKTIG én gang til med en fersk identitet for samme scope. Et nytt avslag er endelig.
        identity.invalidate(scope);
        result = await this.attempt(identity, vault, scope, parts);
      }
    } catch (err) {
      return this.deny(request, row, "scope_unavailable", { stage: err instanceof IdentityDenied ? "identity" : "vault", ...(err instanceof IdentityDenied ? { identity_code: err.code } : {}) }, scope);
    }
    if (result.status === "absent") return this.deny(request, row, "value_unavailable", undefined, scope);
    if (result.status === "unavailable") return this.deny(request, row, "scope_unavailable", { stage: "vault", reader_code: result.reason }, scope);
    if (typeof result.value !== "string" || result.value === "") return this.deny(request, row, "value_unavailable", undefined, scope);
    await this.noteUse(request, row, scope);
    return { kind: "value", value: result.value };
  }

  private async attempt(identity: MachineIdentityProvider, vault: OrgVaultReader, scope: ResolutionScope, parts: VaultLocatorParts): Promise<VaultReadResult> {
    const acquired = await this.bounded(identity.acquire(scope));
    if (acquired.status !== "granted") throw new IdentityDenied(acquired.code);
    const grant: IdentityGrant = acquired.grant;
    // Grant for et annet scope enn det som ble bedt om er en feil i leverandøren av identiteter: aldri brukt (aldri delt mellom scope).
    if (grant.scope_key !== resolutionScopeKey(scope)) throw new IdentityDenied("scope_invalid");
    return this.bounded(vault.read(parts, grant));
  }

  private bounded<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("vault_call_timeout")), this.timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  /** Grov bruksregistrering (høyst én gang per intervall): `last_used_at` + `vault.resolved`. Best effort: en feil her endrer aldri avgjørelsen. */
  private async noteUse(request: OrgCredentialRequest, row: SecretRefRow, scope: ResolutionScope): Promise<void> {
    try {
      const wrote = await this.bounded(this.#deps.registry.touchUse(row.tenant_id, row.secret_ref_id, this.useIntervalMs));
      if (wrote) await this.record(request, row, "vault.resolved", undefined, undefined, { mode: "enforce" }, scope);
    } catch {
      // best effort
    }
  }

  /** Revisjon og signal. Nyttelasten bærer KUN faste koder, id-er og en kort lokator-hash (aldri lokator, verdi, leverandørtekst eller PII). Aldri et kast ut herfra. */
  private async record(
    request: OrgCredentialRequest, row: SecretRefRow | null, type: VaultAuditEntry["type"], signalKind: "would_deny" | "denied" | undefined, code: ResolverDenialCode | undefined,
    extra: Record<string, unknown>, scope?: ResolutionScope
  ): Promise<void> {
    const ref = request.credentialRef;
    const refId = row?.secret_ref_id ?? (isSecretRefId(ref) ? ref : undefined);
    const jobClass: VaultJobClass = scope?.job_class ?? this.jobOf(request).job_class;
    const payload: Record<string, unknown> = {
      ...extra,
      ...(code !== undefined ? { code } : {}),
      environment: this.environment,
      job_class: jobClass,
      ...(scope?.job_id !== undefined ? { job_id: scope.job_id } : {}),
      ...(refId !== undefined ? { secret_ref_id: refId } : {}),
      ...(refId === undefined && typeof ref === "string" && VAULT_CREDENTIAL_REF_RE.test(ref) ? { credential_ref: ref } : {}),
      ...(row !== null ? { ref_environment: row.environment, ref_status: row.status, locator_hash: vaultLocatorHash(row.vault_locator) } : {}),
      ...(request.tool !== undefined ? { tool_id: request.tool.tool_id, action: request.tool.action } : {})
    };
    const corr = request.correlation;
    try {
      await this.bounded(this.#deps.audit.record(
        { tenant_id: request.identity.tenant_id, person_id: request.identity.person_id, ...(request.identity.session_id !== undefined ? { session_id: request.identity.session_id } : {}), ...(request.identity.device_id !== undefined ? { device_id: request.identity.device_id } : {}) },
        {
          type, ...(type === "vault.resolved" ? { decision: "ALLOW" as const } : type === "vault.would_deny" ? { decision: "ALLOW" as const } : { decision: "DENY" as const }), ...(code !== undefined ? { reason: code } : {}),
          payload, ...(corr?.task_id !== undefined ? { task_id: corr.task_id } : {}), ...(corr?.trace_id !== undefined ? { trace_id: corr.trace_id } : {})
        }
      ));
    } catch {
      // revisjonen er best effort: en feil kan aldri endre en avgjørelse
    }
    if (signalKind === undefined) return;
    try {
      await this.bounded(Promise.resolve(this.#deps.signals.emit({
        kind: signalKind, tenant_id: request.identity.tenant_id, at_ms: this.now(), ...(code !== undefined ? { code } : {}), ...(refId !== undefined ? { secret_ref_id: refId } : {}), environment: this.environment, job_class: jobClass,
        ...(corr?.task_id !== undefined && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(corr.task_id) ? { correlation: corr.task_id } : {})
      })));
    } catch {
      // et signal kan aldri endre en avgjørelse
    }
  }
}

class IdentityDenied extends Error {
  constructor(readonly code: string) {
    super("identity_denied");
  }
}
