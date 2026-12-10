import {
  VaultSignalSchema, buildVaultLocator, resolutionScopeKey, vaultLocatorHash,
  type ResolutionScope, type SecretRefRow, type VaultEnvironment, type VaultLocatorParts, type VaultSignal, type VaultSignalSink
} from "@jarvis/contracts";
import type {
  IdentityAcquireResult, IdentityDenial, IdentityGrant, MachineIdentityProvider, OrgVaultReader, SecretRefReader, VaultAuditEntry, VaultAuditSink, VaultAuditSubject, VaultReadFailure, VaultReadResult
} from "../../src/vault-v2/types.ts";

/**
 * WP-MC5b: testimplementasjoner av portene i vault v2 (ingen database, ingen leverandør). KUN for tester: filen ligger under `test/support/` (MC7-presedensen, A-F5), ikke i `src/` og ikke i barrelen `@jarvis/core/testing`, fordi `FakeOrgVaultReader` leverer
 * verdier og `InMemoryMachineIdentityProvider` utsteder tokens uten noe bevis: en eksportert produksjonsflate med dem kunne omgå hele resolveren. Importeres relativt av testene (som `wpmc3-fix1-db.ts`); d396-vakten (`src/`) har ingen rad for dem.
 */

/** Husker signalene i leveringsrekkefølge; et signal som ikke validerer kastes (som i drift: en sink kan aldri endre en avgjørelse, så avsenderen fanger det). */
export class RecordingVaultSignalSink implements VaultSignalSink {
  private readonly seen: VaultSignal[] = [];
  constructor(private readonly options: { throwOnEmit?: boolean } = {}) {}
  emit(signal: VaultSignal): void {
    if (this.options.throwOnEmit === true) throw new Error("sink_down");
    const parsed = VaultSignalSchema.safeParse(signal);
    if (!parsed.success) throw new Error("vault_signal_invalid");
    this.seen.push(parsed.data);
  }
  get signals(): readonly VaultSignal[] {
    return [...this.seen];
  }
}

export class MemoryVaultAuditSink implements VaultAuditSink {
  readonly entries: Array<{ subject: VaultAuditSubject; entry: VaultAuditEntry }> = [];
  constructor(private readonly options: { throwOnRecord?: boolean } = {}) {}
  record(subject: VaultAuditSubject, entry: VaultAuditEntry): Promise<void> {
    if (this.options.throwOnRecord === true) return Promise.reject(new Error("audit_down"));
    this.entries.push({ subject, entry });
    return Promise.resolve();
  }
  ofType(type: string): VaultAuditEntry[] {
    return this.entries.filter((e) => e.entry.type === type).map((e) => e.entry);
  }
}

/** Et register i minnet. `leakCrossTenant` returnerer en rad uansett tenant (simulerer en RLS-feilkonfigurasjon: beviser det andre laget, den eksplisitte tenant-sjekken). */
export class FakeSecretRefReader implements SecretRefReader {
  readonly rows = new Map<string, SecretRefRow>();
  readonly touches: Array<{ tenantId: string; secretRefId: string; minIntervalMs: number }> = [];
  lookups = 0;
  failLookups = false;
  touchResult = true;
  constructor(private readonly options: { leakCrossTenant?: boolean } = {}) {}
  put(row: SecretRefRow): SecretRefRow {
    this.rows.set(row.secret_ref_id, row);
    return row;
  }
  findById(tenantId: string, secretRefId: string): Promise<SecretRefRow | null> {
    this.lookups += 1;
    if (this.failLookups) return Promise.reject(new Error("registry_down"));
    const row = this.rows.get(secretRefId) ?? null;
    if (row !== null && row.tenant_id !== tenantId && this.options.leakCrossTenant !== true) return Promise.resolve(null);
    return Promise.resolve(row);
  }
  findByCredentialRef(tenantId: string, environment: VaultEnvironment, credentialRef: string): Promise<SecretRefRow | null> {
    this.lookups += 1;
    if (this.failLookups) return Promise.reject(new Error("registry_down"));
    for (const row of this.rows.values()) {
      if (row.credential_ref !== credentialRef || row.status === "retired") continue;
      if (this.options.leakCrossTenant === true ? true : row.tenant_id === tenantId && row.environment === environment) return Promise.resolve(row);
    }
    return Promise.resolve(null);
  }
  touchUse(tenantId: string, secretRefId: string, minIntervalMs: number): Promise<boolean> {
    this.touches.push({ tenantId, secretRefId, minIntervalMs });
    return Promise.resolve(this.touchResult);
  }
}

/** En grant som aldri serialiserer tokenet (`JSON.stringify` gir kun scope og utløp). */
class FakeGrant implements IdentityGrant {
  readonly #token: string;
  constructor(readonly scope: ResolutionScope, readonly scope_key: string, readonly expires_at_ms: number, token: string) {
    this.#token = token;
  }
  token(): string {
    return this.#token;
  }
  toJSON(): { scope_key: string; expires_at_ms: number } {
    return { scope_key: this.scope_key, expires_at_ms: this.expires_at_ms };
  }
}

/**
 * Maskinidentitet i minnet: ETT unikt token per scope-nøkkel (aldri delt mellom scope), bufret til utløp, single-flight. Styrbar: `revoke`, `expire`, `setUnavailable`. `acquired` teller hvert (nytt) utstedt token per scope.
 */
export class InMemoryMachineIdentityProvider implements MachineIdentityProvider {
  private readonly cache = new Map<string, FakeGrant>();
  private readonly revoked = new Set<string>();
  private readonly expired = new Set<string>();
  readonly acquired: string[] = [];
  readonly issuedTokens: string[] = [];
  acquireCalls = 0;
  unavailable = false;
  private seq = 0;
  constructor(private readonly options: { ttlMs?: number; now?: () => number; denyScope?: (scope: ResolutionScope) => IdentityDenial | null } = {}) {}

  acquire(scope: ResolutionScope): Promise<IdentityAcquireResult> {
    this.acquireCalls += 1;
    const key = resolutionScopeKey(scope);
    const denyCode = this.options.denyScope?.(scope) ?? null;
    if (denyCode !== null) return Promise.resolve({ status: "denied", code: denyCode });
    if (this.unavailable) return Promise.resolve({ status: "denied", code: "identity_unavailable" });
    if (this.revoked.has(key)) return Promise.resolve({ status: "denied", code: "identity_revoked" });
    if (this.expired.has(key)) return Promise.resolve({ status: "denied", code: "identity_expired" });
    const now = (this.options.now ?? Date.now)();
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expires_at_ms > now) return Promise.resolve({ status: "granted", grant: cached });
    this.seq += 1;
    const token = `fake-token-${this.seq}-${key.length}`;
    const grant = new FakeGrant(scope, key, now + (this.options.ttlMs ?? 300_000), token);
    this.cache.set(key, grant);
    this.acquired.push(key);
    this.issuedTokens.push(token);
    return Promise.resolve({ status: "granted", grant });
  }

  invalidate(scope: ResolutionScope): void {
    this.cache.delete(resolutionScopeKey(scope));
  }

  revoke(scope: ResolutionScope): void {
    this.revoked.add(resolutionScopeKey(scope));
    this.cache.delete(resolutionScopeKey(scope));
  }

  expire(scope: ResolutionScope): void {
    this.expired.add(resolutionScopeKey(scope));
    this.cache.delete(resolutionScopeKey(scope));
  }

  /** Tilbakekaller KUN det bufrede tokenet (som en 401 fra hvelvet): neste `acquire` utsteder et nytt. */
  dropToken(scope: ResolutionScope): void {
    this.cache.delete(resolutionScopeKey(scope));
  }
}

/**
 * Hvelv i minnet bundet til ETT miljø. `calls` husker HVERT kall (også avviste): bevis for at et miljøavvik aldri når hvelvet. Verdiene nøkles på lokator; kun et token utstedt av den parede identitetsleverandøren godtas (hvis oppgitt).
 */
export class FakeOrgVaultReader implements OrgVaultReader {
  readonly values = new Map<string, string>();
  readonly calls: Array<{ locator_hash: string; scope_key: string; token_ok: boolean }> = [];
  /** Svar `unavailable` med denne feilen for ALLE kall (simulerer et hvelv som er nede/avviser). */
  failWith: VaultReadFailure | null = null;
  /** Svar `auth_failed` for de N første kallene (simulerer et utløpt/tilbakekalt token). */
  authFailuresLeft = 0;
  constructor(readonly environment: VaultEnvironment, private readonly options: { acceptsToken?: (token: string) => boolean } = {}) {}

  set(locator: string, value: string): void {
    this.values.set(locator, value);
  }

  read(locator: VaultLocatorParts, grant: IdentityGrant): Promise<VaultReadResult> {
    let text: string;
    try {
      text = buildVaultLocator(locator);
    } catch {
      return Promise.resolve({ status: "unavailable", reason: "invalid_locator" });
    }
    const tokenOk = this.options.acceptsToken === undefined ? true : this.options.acceptsToken(grant.token());
    this.calls.push({ locator_hash: vaultLocatorHash(text), scope_key: grant.scope_key, token_ok: tokenOk });
    if (locator.environment !== this.environment) return Promise.resolve({ status: "unavailable", reason: "environment_mismatch" });
    if (grant.scope.tenant_id !== locator.tenant_id || grant.scope.environment !== locator.environment) return Promise.resolve({ status: "unavailable", reason: "scope_mismatch" });
    if (this.authFailuresLeft > 0) {
      this.authFailuresLeft -= 1;
      return Promise.resolve({ status: "unavailable", reason: "auth_failed" });
    }
    if (this.failWith !== null) return Promise.resolve({ status: "unavailable", reason: this.failWith });
    if (!tokenOk) return Promise.resolve({ status: "unavailable", reason: "auth_failed" });
    const value = this.values.get(text);
    return Promise.resolve(value === undefined ? { status: "absent" } : { status: "found", value });
  }
}
