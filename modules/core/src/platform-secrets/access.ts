import { SERVICE_RE } from "./patterns.ts";
import type { PlatformSecretLocator, PlatformSecretProvider, PlatformVaultFailure } from "./provider-port.ts";
import { reconcileRegistryWithVault, type ReconcileReport, type VaultInventoryItem, type VaultPresence } from "./reconcile.ts";
import { PlatformRegistryError, type PlatformActorInput, type PlatformDenialReason, type PlatformSecretRegistry } from "./registry.ts";
import type { PlatformEnvironment, PlatformSecretEntry } from "./types.ts";
import { validateActor } from "./validate.ts";

/**
 * WP-MC5a (K4/VT2/RT3): fasaden som binder REGISTERET (policy: hvem som har lov, hvilket miljoe, hvilken status) til PROVIDEREN (verdien). Den ENESTE veien en plattform-hemmelighet leveres paa:
 * `resolve` sjekker deterministisk i kode (ikke i prompt) at oppfoeringen finnes, hoerer til providerens miljoe, er levende (ikke `not_migrated`/`retired`), bor i platform-vault og tillater den kallende tjenesten -
 * foer et eneste kall mot vaulten. En nektelse revideres (`use_denied`), en levering registreres (`used`, coalesced) - og uten spor ingen verdi: kan bruken ikke registreres, forkastes verdien (fail-closed).
 *
 * Metodene KASTER ALDRI. Verdien finnes kun i `found`-resultatet fra `resolve`; ingen annen metode her returnerer, logger eller beholder den. Fasaden er IKKE koblet til noe i api/worker (HF3 ss 6.1: tenant-runtime
 * har ingen vei hit) - den brukes av plattform-prosessene (vertskjoert CLI i denne pakken, Platform Plane i MC9).
 */
export type PlatformVaultRegistry = Pick<PlatformSecretRegistry, "get" | "list" | "recordUse" | "recordDenied">;

/** Utledet fra den lukkede revisjonslisten (`PLATFORM_DENIAL_REASONS`): fasaden kan ikke nekte med en aarsak registeret ikke ville revidert. `invalid_service`/`invalid_actor` revideres aldri (intet gyldig merke). */
export type PlatformResolveDenial = "invalid_service" | "invalid_actor" | PlatformDenialReason;

export type PlatformResolveResult =
  | { status: "found"; value: string }
  /** Registeret sier at den finnes i vaulten, men vaulten har den ikke: drift (en hendelse, ikke en stille «mangler»). */
  | { status: "absent" }
  | { status: "denied"; reason: PlatformResolveDenial; audited: boolean }
  | { status: "unavailable"; reason: PlatformVaultFailure | "registry_unavailable" };

export type PlatformVerifyResult =
  | { status: "present"; version: number | null; updated_at: string | null }
  | { status: "absent" }
  | { status: "not_applicable"; reason: "unknown_secret" | "environment_mismatch" | "retired" | "not_in_vault" | "no_vault_reference" }
  | { status: "unavailable"; reason: PlatformVaultFailure | "registry_unavailable" };

export type PlatformReconcileResult = { status: "ok"; report: ReconcileReport } | { status: "unavailable"; reason: "registry_unavailable" };

export interface PlatformCaller {
  /** Tjenestenavnet som maa staa i oppfoeringens `allowed_services`. */
  service: string;
  actor: PlatformActorInput;
}

const RECONCILE_CONCURRENCY = 4;

function locatorOf(entry: PlatformSecretEntry): PlatformSecretLocator | null {
  return entry.vault_path === null || entry.vault_key === null ? null : { environment: entry.environment, path: entry.vault_path, key: entry.vault_key };
}

export class PlatformVault {
  constructor(private readonly registry: PlatformVaultRegistry, private readonly provider: PlatformSecretProvider) {}

  get environment(): PlatformEnvironment {
    return this.provider.environment;
  }

  /** Nektelsesgrunn for en levende/ikke levende oppfoering, i fast rekkefoelge. `null` = tillatt. Ren funksjon av oppfoeringen, miljoeet og tjenesten. */
  private denialFor(entry: PlatformSecretEntry | null, service: string): PlatformDenialReason | null {
    if (entry === null) return "unknown_secret";
    if (entry.environment !== this.provider.environment) return "environment_mismatch";
    if (entry.status === "retired") return "retired";
    if (entry.status === "not_migrated") return "not_migrated";
    if (entry.storage !== "platform_vault") return "not_in_vault";
    if (entry.vault_path === null || entry.vault_key === null) return "no_vault_reference";
    if (!entry.allowed_services.includes(service)) return "service_not_allowed";
    return null;
  }

  private async deny(id: string, caller: PlatformCaller, reason: PlatformDenialReason): Promise<PlatformResolveResult> {
    let audited = false;
    try {
      await this.registry.recordDenied(id, caller.service, reason, caller.actor);
      audited = true;
    } catch {
      audited = false; // nektelsen staar uansett; `audited: false` gjoer at kalleren/CLI-en ser at sporet mangler
    }
    return { status: "denied", reason, audited };
  }

  async resolve(id: string, caller: PlatformCaller): Promise<PlatformResolveResult> {
    const service = typeof caller?.service === "string" ? caller.service : "";
    if (!SERVICE_RE.test(service)) return { status: "denied", reason: "invalid_service", audited: false };
    if (!validateActor(caller.actor).ok) return { status: "denied", reason: "invalid_actor", audited: false };
    let entry: PlatformSecretEntry | null;
    try {
      entry = await this.registry.get(id);
    } catch {
      return { status: "unavailable", reason: "registry_unavailable" };
    }
    const denial = this.denialFor(entry, service);
    if (denial !== null || entry === null) return this.deny(id, caller, denial ?? "unknown_secret");
    const locator = locatorOf(entry);
    if (locator === null) return this.deny(id, caller, "no_vault_reference");
    const read = await this.guarded(() => this.provider.read(locator));
    if (read.status === "absent") return { status: "absent" };
    if (read.status === "unavailable") return { status: "unavailable", reason: read.reason };
    // Uten spor ingen verdi: bruken registreres FOER verdien gis videre. Kan den ikke det (databasen nede, tilstand endret under veis), forkastes verdien.
    try {
      await this.registry.recordUse(entry.platform_secret_id, service, caller.actor);
    } catch (err) {
      if (err instanceof PlatformRegistryError && (err.code === "service_not_allowed" || err.code === "not_available")) return this.deny(id, caller, err.code);
      return { status: "unavailable", reason: "registry_unavailable" };
    }
    return { status: "found", value: read.value };
  }

  /** Finnes verdien i vaulten (kun metadata, aldri verdien)? Grunnlaget for `markMigrated(vault_verified)`. */
  async verifyInVault(id: string): Promise<PlatformVerifyResult> {
    let entry: PlatformSecretEntry | null;
    try {
      entry = await this.registry.get(id);
    } catch {
      return { status: "unavailable", reason: "registry_unavailable" };
    }
    if (entry === null) return { status: "not_applicable", reason: "unknown_secret" };
    if (entry.environment !== this.provider.environment) return { status: "not_applicable", reason: "environment_mismatch" };
    if (entry.status === "retired") return { status: "not_applicable", reason: "retired" };
    if (entry.storage !== "platform_vault") return { status: "not_applicable", reason: "not_in_vault" };
    const locator = locatorOf(entry);
    if (locator === null) return { status: "not_applicable", reason: "no_vault_reference" };
    const inspected = await this.guarded(() => this.provider.inspect(locator));
    if (inspected.status === "present") return { status: "present", version: inspected.metadata.version, updated_at: inspected.metadata.updated_at };
    return inspected;
  }

  /** Avstemmer registeret mot vaulten for providerens miljoe (se `reconcileRegistryWithVault`). Verdier leses aldri. */
  async reconcile(): Promise<PlatformReconcileResult> {
    const environment = this.provider.environment;
    let entries: PlatformSecretEntry[];
    try {
      entries = await this.registry.list({ environment });
    } catch {
      return { status: "unavailable", reason: "registry_unavailable" };
    }
    // Filtreres OGSAA her (ikke bare i spoerringen): en oppfoering for et annet miljoe skal aldri sendes til en provider som er bundet til dette.
    const inScope = entries.filter((e) => e.environment === environment && e.storage === "platform_vault" && e.status !== "retired" && locatorOf(e) !== null);
    const presence = new Map<string, VaultPresence>();
    for (let i = 0; i < inScope.length; i += RECONCILE_CONCURRENCY) {
      await Promise.all(inScope.slice(i, i + RECONCILE_CONCURRENCY).map(async (e) => {
        const result = await this.guarded(() => this.provider.inspect(locatorOf(e) as PlatformSecretLocator));
        presence.set(e.platform_secret_id, result.status === "present" ? "present" : result.status === "absent" ? "absent" : "unknown");
      }));
    }
    const paths = [...new Set(["/", ...inScope.map((e) => e.vault_path as string)])].sort();
    const items: VaultInventoryItem[] = [];
    const unavailable: string[] = [];
    let skipped = 0;
    for (const path of paths) {
      const listed = await this.guarded(() => this.provider.list(environment, path));
      if (listed.status === "ok") {
        for (const s of listed.secrets) items.push({ environment, path, key: s.key });
        // En avkortet liste er en ufullstendig oversikt: aldri stille «ingen orphans».
        skipped += listed.skipped + (listed.truncated ? 1 : 0);
      } else unavailable.push(path);
    }
    return { status: "ok", report: reconcileRegistryWithVault(environment, entries, presence, { items, unavailable_paths: unavailable, skipped }) };
  }

  /** Porten KASTER ikke etter kontrakten; en provider som bryter den (programmeringsfeil) blir en `unreachable`, aldri en kastet feil som kan baere noe med seg. */
  private async guarded<T extends { status: string }>(call: () => Promise<T>): Promise<T | { status: "unavailable"; reason: PlatformVaultFailure }> {
    try {
      return await call();
    } catch {
      return { status: "unavailable", reason: "unreachable" };
    }
  }
}
