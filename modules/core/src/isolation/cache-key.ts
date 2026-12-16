/**
 * WP-MC8b (HF3 MC-8 del b, DA4): tenant-nøklede cachenøkler.
 *
 * En cache som holder org-/personavhengige data MÅ nøkles på (org, dataklasse, policy-versjon, miljø) FØR den egentlige nøkkelen: ellers kan to tenanter som tilfeldigvis har
 * samme interne nøkkelstreng (`default`, en kontoid, et sonenavn) dele en oppføring, en policy-endring kan servere verdier utlevert under en ELDRE policy, og et staging-miljø kan
 * lese produksjonsverdier. Hjelperen her lager nøkkelen på en KOLLISJONSFRI måte:
 *  - hver komponent kodes med lengdeprefiks (`<lengde>:<tekst>`), aldri med et skilletegn som kan inngå i en komponent: `("a|b","c")` og `("a","b|c")` gir ulike nøkler;
 *  - ingen normalisering (ingen trimming, ingen case-folding, ingen Unicode-normalisering): to org-id-er som kun skiller seg i store/små bokstaver er to org;
 *  - alle fem komponentene er OBLIGATORISKE og ikke-tomme: en nøkkel uten org/dataklasse/policy-versjon/miljø kan ikke lages (kaster `CacheKeyError`).
 *
 * `TenantScopedCache` er en liten, prosess-lokal lagring bygget på nøkkelen (TTL, størrelsestak, tenant-tømming) for cacher som ellers ville vært et rått `Map`.
 * Den er IKKE en delt cache og ikke en leverandør: ingenting forlater prosessen.
 */

export const CACHE_KEY_VERSION = "v1";

export class CacheKeyError extends Error {
  readonly code: "org_id_required" | "data_class_required" | "policy_version_required" | "env_required" | "key_required" | "ttl_invalid" | "max_entries_invalid";
  constructor(code: CacheKeyError["code"]) {
    super(`cache_key_invalid:${code}`);
    this.name = "CacheKeyError";
    this.code = code;
  }
}

export interface TenantCacheKeyParts {
  /** Organisasjonen (tenant) verdien tilhører. */
  org_id: string;
  /** Hva slags data det er (f.eks. `connection_token`, `zone_lookup`): to dataklasser deler aldri oppføring. */
  data_class: string;
  /** Policy-/skjemaversjonen verdien ble beregnet under. En ny versjon gir en ny nøkkel (gamle oppføringer kan ikke serveres). */
  policy_version: string | number;
  /** Driftsmiljø (`production`, `staging`, `test`, ...). */
  env: string;
  /** Den egentlige nøkkelen innenfor (org, klasse, versjon, miljø). */
  key: string;
}

function component(value: unknown, code: CacheKeyError["code"]): string {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== "string" || text.length === 0) throw new CacheKeyError(code);
  return `${text.length}:${text}`;
}

/** Den kollisjonsfrie nøkkelen: `v1|<len>:<org>|<len>:<klasse>|<len>:<versjon>|<len>:<miljø>|<len>:<nøkkel>`. Injektiv fordi hver komponent leses ved lengde, ikke ved skilletegn. */
export function tenantCacheKey(parts: TenantCacheKeyParts): string {
  return [
    CACHE_KEY_VERSION,
    component(parts.org_id, "org_id_required"),
    component(parts.data_class, "data_class_required"),
    component(parts.policy_version, "policy_version_required"),
    component(parts.env, "env_required"),
    component(parts.key, "key_required")
  ].join("|");
}

/** Prefikset ALLE nøkler for én org starter med (for tenant-tømming). Ikke en nøkkel selv. */
export function tenantCachePrefix(orgId: string): string {
  return `${CACHE_KEY_VERSION}|${component(orgId, "org_id_required")}|`;
}

export interface TenantScopedCacheOptions {
  /** Tid til oppføringer utløper. Utelatt = ingen utløp. */
  ttlMs?: number;
  /** Maks antall oppføringer (eldste ut først). Utelatt = ingen grense. */
  maxEntries?: number;
  now?: () => number;
}

interface Entry<V> {
  value: V;
  expiresAt: number | undefined;
}

export class TenantScopedCache<V> {
  private readonly store = new Map<string, Entry<V>>();
  private readonly ttlMs: number | undefined;
  private readonly maxEntries: number | undefined;
  private readonly now: () => number;

  constructor(options: TenantScopedCacheOptions = {}) {
    // Fiksrunde 1 (F7, B-I2): en TTL som ikke er et endelig tall > 0 (NaN, negativ, 0, Infinity) ga oppføringer som aldri utløp eller utløp med en gang uten at noen merket det.
    // Utelatt = ingen utløp (bevisst); alt annet må være gyldig, ellers kastes det ved konstruksjon.
    if (options.ttlMs !== undefined && !(typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0)) throw new CacheKeyError("ttl_invalid");
    if (options.maxEntries !== undefined && !(Number.isSafeInteger(options.maxEntries) && options.maxEntries >= 1)) throw new CacheKeyError("max_entries_invalid");
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries;
    this.now = options.now ?? Date.now;
  }

  get(parts: TenantCacheKeyParts): V | undefined {
    const key = tenantCacheKey(parts);
    const hit = this.store.get(key);
    if (hit === undefined) return undefined;
    if (hit.expiresAt !== undefined && hit.expiresAt <= this.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(parts: TenantCacheKeyParts, value: V): void {
    const key = tenantCacheKey(parts);
    this.store.delete(key);
    this.store.set(key, { value, expiresAt: this.ttlMs === undefined ? undefined : this.now() + this.ttlMs });
    if (this.maxEntries !== undefined) {
      while (this.store.size > this.maxEntries) {
        const oldest = this.store.keys().next();
        if (oldest.done) break;
        this.store.delete(oldest.value);
      }
    }
  }

  delete(parts: TenantCacheKeyParts): boolean {
    return this.store.delete(tenantCacheKey(parts));
  }

  /** Fjerner ALLE oppføringer for én org (org-sletting, medlemskapsendring, rotasjon). Returnerer antall fjernet. */
  clearOrg(orgId: string): number {
    const prefix = tenantCachePrefix(orgId);
    let removed = 0;
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
