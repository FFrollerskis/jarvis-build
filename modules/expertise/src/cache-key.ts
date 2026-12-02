import { DataSensitivitySchema } from "@jarvis/contracts";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { PackScopeRefSchema } from "./pack-schema.ts";
import { RefSchema, VersionIdSchema, assertValidNow, isoToMs, safeIssueMessage } from "./primitives.ts";

/**
 * WP-EX0c (K15, X31, D-EX-04, plan kap. 13): CACHE-NOEKKELREGLER. Noekkelen er identiteten til en cachet ekspertskive: ekspertversjon + sensitivitet + scope + org/legal_entity (+ skive-id og om skiven er
 * kombinert med org-data). Reglene (alle testet):
 *  - to ulike versjoner, sensitiviteter, scope, org-identiteter, skiver eller kombinasjonsstatus gir ALDRI samme noekkel (noekkelen er SHA-256 over kanonisk JSON av ALLE delene, domeneseparert),
 *  - en noekkel kan ikke bygges for en org-kontekst som ikke eier pakkens scope (selskap A sin pakke har aldri en noekkel i selskap B sin kontekst),
 *  - en kombinert skive (pakke + org-data) og enhver ikke-global pakke krever en org-identitet,
 *  - en RECALLED versjon gir aldri treff, selv om en oppfoering finnes (`resolveCacheHit` sjekker recall FOER oppslag).
 * Selve cachen (lagring, TTL-opprydding) er EX1/EX8; dette er kun reglene.
 */
export const CACHE_KEY_PREFIX = "exck1_";
export const CACHE_KEY_DOMAIN = `jarvis.expertise.cache-key/v1\n`;
export const CACHE_KEY_PATTERN = /^exck1_[a-f0-9]{64}$/;

export const SLICE_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,119}$/;

/** Lengste levetid (sekunder) en cache-oppfoering kan ha: ett aar. En lengre/ubegrenset TTL ville gjort en oppfoering til et evig treff (B-L2). */
export const MAX_CACHE_TTL_SECONDS = 365 * 86_400;

export const OrgIdentitySchema = z.object({ company_ref: RefSchema.nullable(), empire_ref: RefSchema.nullable(), user_ref: RefSchema.nullable() }).strict();
export type OrgIdentity = z.infer<typeof OrgIdentitySchema>;

export const ExpertCacheKeyPartsSchema = z
  .object({
    version_id: VersionIdSchema,
    sensitivity: DataSensitivitySchema,
    scope: PackScopeRefSchema,
    org: OrgIdentitySchema,
    slice: z.string().regex(SLICE_PATTERN, "invalid_slice"),
    /** Er skiven kombinert med org-spesifikk data (selskapskunnskap, minne, aktuell kontekst)? Da hoerer den til EN organisasjon, ogsaa for en global pakke. */
    combined: z.boolean()
  })
  .strict();
export type ExpertCacheKeyParts = z.infer<typeof ExpertCacheKeyPartsSchema>;

export type CacheKeyErrorCode = "invalid_parts" | "org_required" | "org_scope_mismatch";

export type CacheKeyResult = { ok: true; key: string; parts: ExpertCacheKeyParts } | { ok: false; code: CacheKeyErrorCode; detail: string };

/** Sjekker at org-identiteten faktisk eier pakkens scope (kun referansesammenligning; medlemskap avgjoeres av MC). */
function orgProblem(parts: ExpertCacheKeyParts): { code: CacheKeyErrorCode; detail: string } | null {
  const { scope, org, combined } = parts;
  const anyOrg = org.company_ref !== null || org.empire_ref !== null || org.user_ref !== null;
  switch (scope.kind) {
    case "global":
      return combined && !anyOrg ? { code: "org_required", detail: "combined_global_slice_requires_org" } : null;
    case "empire":
      if (org.empire_ref === null) return { code: "org_required", detail: "empire_scope_requires_empire_ref" };
      return org.empire_ref === scope.owner_ref ? null : { code: "org_scope_mismatch", detail: "empire_ref_differs_from_pack_owner" };
    case "company":
    case "business_unit":
    case "restricted":
      if (org.company_ref === null) return { code: "org_required", detail: `${scope.kind}_scope_requires_company_ref` };
      return org.company_ref === scope.company_ref ? null : { code: "org_scope_mismatch", detail: "company_ref_differs_from_pack_company" };
    case "private":
      if (org.user_ref === null) return { code: "org_required", detail: "private_scope_requires_user_ref" };
      return org.user_ref === scope.owner_ref ? null : { code: "org_scope_mismatch", detail: "user_ref_differs_from_pack_owner" };
  }
}

/** Bygger noekkelen. Ugyldige deler, manglende org og org som ikke eier scopet gir en strukturert feil - aldri en noekkel. */
export function buildExpertCacheKey(input: unknown): CacheKeyResult {
  const parsed = ExpertCacheKeyPartsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_parts", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`).join(";") };
  const problem = orgProblem(parsed.data);
  if (problem !== null) return { ok: false, ...problem };
  const key = `${CACHE_KEY_PREFIX}${sha256Hex(CACHE_KEY_DOMAIN + canonicalJson(parsed.data))}`;
  return { ok: true, key, parts: parsed.data };
}

export interface CacheEntry<V> {
  key: string;
  /** Delene noekkelen ble bygget av: sammenlignes ved treff (forsvar mot en ødelagt/forfalsket oppfoering). */
  parts: ExpertCacheKeyParts;
  /** ISO dato-tid. */
  stored_at: string;
  ttl_seconds: number;
  value: V;
}

export type CacheMissReason = "miss" | "version_recalled" | "expired" | "key_mismatch" | "invalid_key_parts" | "invalid_entry";
export type CacheLookup<V> = { hit: true; entry: CacheEntry<V> } | { hit: false; reason: CacheMissReason };

/**
 * Oppslag med reglene: (1) ugyldige deler -> aldri treff, (2) RECALLED versjon -> aldri treff (foer noe oppslag), (3) ingen oppfoering -> miss, (4) oppfoeringens deler maa vaere
 * identiske med de forespurte, (5) TTL (`stored_at + ttl <= now` er utloept; ugyldig dato/TTL regnes som ugyldig oppfoering = fail-closed).
 * Ugyldig `now` kaster `RangeError("invalid_now")` (en utloept oppfoering ville ellers gitt treff). En oppfoering lagret I FREMTIDEN (`stored_at > now`) eller med en TTL over
 * `MAX_CACHE_TTL_SECONDS` er `invalid_entry` (aldri et evig treff).
 */
export function resolveCacheHit<V>(store: ReadonlyMap<string, CacheEntry<V>>, input: unknown, ctx: { now: Date; recalled_version_ids: ReadonlySet<string> }): CacheLookup<V> {
  const nowMs = assertValidNow(ctx.now);
  const built = buildExpertCacheKey(input);
  if (!built.ok) return { hit: false, reason: "invalid_key_parts" };
  if (ctx.recalled_version_ids.has(built.parts.version_id)) return { hit: false, reason: "version_recalled" };
  const entry = store.get(built.key);
  if (entry === undefined) return { hit: false, reason: "miss" };
  let sameParts = false;
  try {
    sameParts = entry.key === built.key && canonicalJson(entry.parts) === canonicalJson(built.parts);
  } catch {
    // En oppfoering hvis deler ikke lar seg gjoere kanonisk (sykel, ugyldig verdi) er en oedelagt oppfoering.
    sameParts = false;
  }
  if (!sameParts) return { hit: false, reason: "key_mismatch" };
  const stored = typeof entry.stored_at === "string" ? isoToMs(entry.stored_at) : null;
  if (stored === null || stored > nowMs || !Number.isFinite(entry.ttl_seconds) || entry.ttl_seconds <= 0 || entry.ttl_seconds > MAX_CACHE_TTL_SECONDS) return { hit: false, reason: "invalid_entry" };
  if (stored + entry.ttl_seconds * 1000 <= nowMs) return { hit: false, reason: "expired" };
  return { hit: true, entry };
}

/** Alle noekler som maa ugyldiggjoeres naar en versjon recalles (grunnlag for recall-planen). Sortert og unike. */
export function cacheKeysToInvalidate(versionId: string, entries: Iterable<Pick<CacheEntry<unknown>, "key" | "parts">>): string[] {
  const keys = new Set<string>();
  for (const e of entries) if (e.parts.version_id === versionId) keys.add(e.key);
  return [...keys].sort();
}
