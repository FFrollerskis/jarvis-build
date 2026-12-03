import type { PlatformEnvironment, PlatformSecretEntry } from "./types.ts";

/**
 * WP-MC5a (VT2): AVSTEMMING mellom registeret (hva vi SIER finnes) og platform-vaulten (hva som FAKTISK finnes) som en ren funksjon. Kun nokkelnavn/metadata, aldri verdier.
 *   - `missing_in_vault`: registeret sier aktiv/rotation_due i platform-vaulten, men vaulten har den ikke (drift: hendelse - verdien er borte eller flyttet),
 *   - `not_migrated_but_present`: registeret sier `not_migrated`, men verdien finnes i vaulten (eieren har flyttet den uten aa bekrefte: kjoer bekreftelsen),
 *   - `orphans_in_vault`: en hemmelighet i en registrert mappe som INGEN levende oppfoering peker paa (skygge-hemmelighet utenfor registeret/rotasjonen/revisjonen),
 *   - `unknown_presence`: vaulten kunne ikke spoerres for oppfoeringen (ikke «fravaerende»: et avbrudd er ikke et funn),
 *   - `inventory_unavailable_paths`: mapper som ikke kunne listes (orphan-sjekken er da ufullstendig for dem - aldri stilt «ingen orphans»).
 * Orphan-sjekken dekker kun mapper det finnes en oppfoering for (+ roten `/`): rekursiv oppramsing av ukjente mapper er DEFERRED (leverandoerens `recursive`-semantikk er ikke verifisert).
 * Kun oppfoeringer for ETT miljoe avstemmes (provideren er bundet til ett miljoe): oppfoeringer for andre miljoeer er utenfor omfang, ikke «ukjente».
 */
export type VaultPresence = "present" | "absent" | "unknown";

export interface VaultInventoryItem {
  environment: PlatformEnvironment;
  path: string;
  key: string;
}

/** Det som ble sett i vaulten: nokkler per listet mappe, og mapper som ikke lot seg liste. */
export interface VaultInventory {
  items: readonly VaultInventoryItem[];
  unavailable_paths: readonly string[];
  /** Antall elementer i vaulten som ikke lot seg gjengi (se `PlatformSecretListResult.skipped`) + mapper listet med `truncated`. */
  skipped: number;
}

export interface ReconcileReport {
  schema: "platform-vault-reconcile/v1";
  environment: PlatformEnvironment;
  missing_in_vault: string[];
  not_migrated_but_present: string[];
  unknown_presence: string[];
  orphans_in_vault: VaultInventoryItem[];
  inventory_unavailable_paths: string[];
  /** Elementer i vaulten som ikke lot seg gjengi i oversikten (ugyldig navn / over taket): orphan-sjekken er ufullstendig naar dette er > 0. */
  inventory_skipped: number;
  /** Antall oppfoeringer i platform-vault som ble sjekket (levende + not_migrated, kun dette miljoet). */
  checked: number;
}

const refKey = (environment: string, path: string | null, key: string | null): string => `${environment}|${path ?? ""}|${key ?? ""}`;

export function reconcileRegistryWithVault(
  environment: PlatformEnvironment, entries: readonly PlatformSecretEntry[], presence: ReadonlyMap<string, VaultPresence>, inventory: VaultInventory | null
): ReconcileReport {
  const vaultEntries = entries.filter((e) => e.environment === environment && e.storage === "platform_vault" && e.status !== "retired");
  const missing: string[] = [];
  const present: string[] = [];
  const unknown: string[] = [];
  for (const e of vaultEntries) {
    const p = presence.get(e.platform_secret_id) ?? "unknown";
    if (p === "unknown") unknown.push(e.platform_secret_id);
    else if (p === "absent" && e.status !== "not_migrated") missing.push(e.platform_secret_id);
    else if (p === "present" && e.status === "not_migrated") present.push(e.platform_secret_id);
  }
  const known = new Set(vaultEntries.map((e) => refKey(e.environment, e.vault_path, e.vault_key)));
  const orphans = (inventory?.items ?? []).filter((i) => i.environment === environment && !known.has(refKey(i.environment, i.path, i.key)));
  const byRef = (a: VaultInventoryItem, b: VaultInventoryItem): number => refKey(a.environment, a.path, a.key).localeCompare(refKey(b.environment, b.path, b.key));
  return {
    schema: "platform-vault-reconcile/v1",
    environment,
    missing_in_vault: missing.sort(),
    not_migrated_but_present: present.sort(),
    unknown_presence: unknown.sort(),
    orphans_in_vault: [...orphans].sort(byRef),
    inventory_unavailable_paths: [...(inventory?.unavailable_paths ?? [])].sort(),
    inventory_skipped: inventory?.skipped ?? 0,
    checked: vaultEntries.length
  };
}
