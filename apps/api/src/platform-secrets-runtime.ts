// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { PlatformSecretRegistry, PlatformVault, assertPlatformRoleSafe, createPool, guardSwitchState, platformDbConfigFromEnv, type PlatformSecretProvider } from "@jarvis/core";
import { InfisicalPlatformSecretProvider, platformVaultConfigFromEnv } from "@jarvis/tool-gateway";
import { PLATFORM_VAULT_SWITCH, platformVaultEnabled, type EnvLike } from "./platform-vault-wiring.ts";

/**
 * WP-MC5a (K4/K8): plattform-CLI-ens kjøring (`platform-secrets-main.ts`, i `migrate`-tjenesten via `ops/nas/platform-secrets.sh`) - ALDRI api/worker (de importerer ikke denne filen; en vakttest låser det). Åpner pool som
 * plattformens EGEN rolle (aldri runtime/admin), kjører fail-closed rollevakt, og bygger registeret og (hvis `INFISICAL_PLATFORM_*` er gyldig) hvelvet. Feil er FASTE KODER, aldri verdier.
 */
export interface PlatformRuntime {
  pool: pg.Pool;
  registry: PlatformSecretRegistry;
  /** `null` når hvelvet ikke er konfigurert (ikke alle kommandoer trenger det); `vaultProblems` forklarer hvorfor (faste koder). */
  vault: PlatformVault | null;
  provider: PlatformSecretProvider | null;
  vaultProblems: string[];
  close(): Promise<void>;
}

export type PlatformRuntimeResult = { ok: true; runtime: PlatformRuntime } | { ok: false; problems: string[] };

/** Bryteren AV gir `JARVIS_PLATFORM_VAULT:off` og en ugyldig verdi gir `JARVIS_PLATFORM_VAULT:invalid`, begge uten å åpne noe. `now` injiseres kun av tester. */
export async function openPlatformRuntime(env: EnvLike = process.env, options: { now?: () => Date } = {}): Promise<PlatformRuntimeResult> {
  if (guardSwitchState(env, PLATFORM_VAULT_SWITCH) === "invalid") return { ok: false, problems: ["JARVIS_PLATFORM_VAULT:invalid"] };
  if (!platformVaultEnabled(env)) return { ok: false, problems: ["JARVIS_PLATFORM_VAULT:off"] };
  const dbConfig = platformDbConfigFromEnv(env);
  if (!dbConfig.ok) return { ok: false, problems: dbConfig.problems };
  const pool = createPool(dbConfig.config, env);
  pool.on("error", () => undefined);
  try {
    await assertPlatformRoleSafe(pool);
  } catch (err) {
    await pool.end().catch(() => undefined);
    // Meldingen er `platform_db_role_unsafe:<rolle> (<årsaker>) - <forklaring>`: kun koden og årsakene beholdes (aldri en tilkoblingsfeil med vert/bruker).
    const m = /^(platform_db_role_unsafe):[^\s]+ \(([^)]*)\)/.exec(String((err as Error).message));
    return { ok: false, problems: [m ? `${m[1]}:${m[2]}` : "platform_db_unavailable"] };
  }
  const registry = new PlatformSecretRegistry(pool, options.now ? { now: options.now } : {});
  const vaultConfig = platformVaultConfigFromEnv(env);
  const provider = vaultConfig.ok ? new InfisicalPlatformSecretProvider(vaultConfig.config) : null;
  return {
    ok: true,
    runtime: {
      pool, registry, provider, vault: provider === null ? null : new PlatformVault(registry, provider), vaultProblems: vaultConfig.ok ? [] : vaultConfig.problems,
      close: async () => { await pool.end().catch(() => undefined); }
    }
  };
}
