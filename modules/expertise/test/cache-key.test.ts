import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/canonical.ts";
import { CACHE_KEY_DOMAIN, CACHE_KEY_PATTERN, buildExpertCacheKey, cacheKeysToInvalidate, resolveCacheHit, type CacheEntry, type ExpertCacheKeyParts } from "../src/cache-key.ts";
import { NOW, prng, type Raw } from "./fixtures.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const vid = (label: string): string => `exv1_${createHash("sha256").update(`cache:${label}`).digest("hex")}`;
const SENSITIVITIES = ["PUBLIC_OR_LOW_SENSITIVITY", "PRIVATE", "BUSINESS_CONFIDENTIAL", "SECRET_RESTRICTED"] as const;

const globalScope = { kind: "global", owner_ref: null, company_ref: null, access_ref: null };
const companyScope = (c = "company:a") => ({ kind: "company", owner_ref: c, company_ref: c, access_ref: null });
const org = (over: Partial<{ company_ref: string | null; empire_ref: string | null; user_ref: string | null }> = {}) => ({ company_ref: null, empire_ref: null, user_ref: null, ...over });

const base = (over: Raw = {}): Raw => ({ version_id: vid("v1"), sensitivity: "BUSINESS_CONFIDENTIAL", scope: companyScope(), org: org({ company_ref: "company:a" }), slice: "summary", combined: false, ...over });
const keyOf = (raw: unknown): string => {
  const r = buildExpertCacheKey(raw);
  if (!r.ok) throw new Error(`${r.code}: ${r.detail}`);
  return r.key;
};

describe("K15: noekkelformat og deterministisk bygging", () => {
  it("er `exck1_` + SHA-256 over kanonisk JSON med domeneprefiks, og samme deler gir samme noekkel", () => {
    const parts = base();
    const key = keyOf(parts);
    expect(key).toMatch(CACHE_KEY_PATTERN);
    const r = buildExpertCacheKey(parts);
    if (!r.ok) throw new Error("fixture");
    const independent = createHash("sha256").update(CACHE_KEY_DOMAIN + canonicalJson(r.parts), "utf8").digest("hex");
    expect(key).toBe(`exck1_${independent}`);
    expect(keyOf(base())).toBe(key);
    expect(keyOf({ ...base(), scope: { access_ref: null, company_ref: "company:a", owner_ref: "company:a", kind: "company" } })).toBe(key);
  });

  it("noekkelrekkefoelgen paa inndata spiller ingen rolle", () => {
    const a = base();
    const reordered = Object.fromEntries(Object.entries(a).reverse());
    expect(keyOf(reordered)).toBe(keyOf(a));
  });
});

describe("K15: ENHVER forskjell i delene gir en annen noekkel (versjon, sensitivitet, scope, org, skive, kombinasjon)", () => {
  const original = keyOf(base());

  it("versjon", () => {
    expect(keyOf(base({ version_id: vid("v2") }))).not.toBe(original);
  });

  it("sensitivitet: alle fire verdier gir fire ulike noekler", () => {
    const keys = SENSITIVITIES.map((s) => keyOf(base({ sensitivity: s })));
    expect(new Set(keys).size).toBe(4);
  });

  it("scope-type og scope-referanser", () => {
    const variants: Raw[] = [
      { ...base(), scope: companyScope("company:b"), org: org({ company_ref: "company:b" }) },
      { ...base(), scope: { kind: "business_unit", owner_ref: "bu:x", company_ref: "company:a", access_ref: null } },
      { ...base(), scope: { kind: "business_unit", owner_ref: "bu:y", company_ref: "company:a", access_ref: null } },
      { ...base(), scope: { kind: "restricted", owner_ref: "company:a", company_ref: "company:a", access_ref: "roleset:r1" } },
      { ...base(), scope: { kind: "restricted", owner_ref: "company:a", company_ref: "company:a", access_ref: "roleset:r2" } },
      { ...base(), scope: globalScope },
      { ...base(), scope: { kind: "empire", owner_ref: "empire:o", company_ref: null, access_ref: null }, org: org({ empire_ref: "empire:o" }) },
      { ...base(), scope: { kind: "private", owner_ref: "user:u1", company_ref: null, access_ref: null }, org: org({ user_ref: "user:u1" }) }
    ];
    const keys = variants.map(keyOf);
    expect(new Set([original, ...keys]).size).toBe(variants.length + 1);
  });

  it("org-identitet: ulikt selskap, Empire og bruker gir ulike noekler (ogsaa naar scopet er likt)", () => {
    const a = keyOf(base({ org: org({ company_ref: "company:a" }) }));
    const withEmpire = keyOf(base({ org: org({ company_ref: "company:a", empire_ref: "empire:o" }) }));
    const withUser = keyOf(base({ org: org({ company_ref: "company:a", user_ref: "user:u1" }) }));
    const otherUser = keyOf(base({ org: org({ company_ref: "company:a", user_ref: "user:u2" }) }));
    expect(new Set([a, withEmpire, withUser, otherUser]).size).toBe(4);
  });

  it("skive og kombinasjonsstatus", () => {
    const s1 = keyOf(base({ slice: "summary" }));
    const s2 = keyOf(base({ slice: "detail:c-001" }));
    const combined = keyOf(base({ combined: true }));
    expect(new Set([s1, s2, combined]).size).toBe(3);
  });

  it("global skive: uten org (delt), med selskap A, med selskap B og kombinert er ALLE ulike noekler", () => {
    const shared = keyOf({ ...base(), scope: globalScope, org: org() });
    const a = keyOf({ ...base(), scope: globalScope, org: org({ company_ref: "company:a" }) });
    const b = keyOf({ ...base(), scope: globalScope, org: org({ company_ref: "company:b" }) });
    const combinedA = keyOf({ ...base(), scope: globalScope, org: org({ company_ref: "company:a" }), combined: true });
    expect(new Set([shared, a, b, combinedA]).size).toBe(4);
  });
});

describe("K15: egenskapstest - noekkelen er injektiv over 3000 tilfeldige gyldige deler (fast seed)", () => {
  it("like deler gir lik noekkel og ulike deler gir ulik noekkel", () => {
    const rand = prng(20261201);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const seen = new Map<string, string>();
    let collisions = 0;
    let built = 0;
    for (let i = 0; i < 3000; i++) {
      const company = pick(["company:a", "company:b", "company:c"]);
      const empire = pick(["empire:o", "empire:p"]);
      const user = pick(["user:u1", "user:u2"]);
      const kind = pick(["global", "empire", "company", "business_unit", "restricted", "private"] as const);
      const scope =
        kind === "global"
          ? globalScope
          : kind === "empire"
            ? { kind, owner_ref: empire, company_ref: null, access_ref: null }
            : kind === "company"
              ? companyScope(company)
              : kind === "business_unit"
                ? { kind, owner_ref: pick(["bu:x", "bu:y"]), company_ref: company, access_ref: null }
                : kind === "restricted"
                  ? { kind, owner_ref: company, company_ref: company, access_ref: pick(["roleset:r1", "roleset:r2"]) }
                  : { kind, owner_ref: user, company_ref: pick([null, company]), access_ref: null };
      const combined = rand() < 0.3;
      const extra = rand() < 0.5;
      const orgIdentity = {
        company_ref: kind === "company" || kind === "business_unit" || kind === "restricted" ? company : extra || (kind === "global" && combined) ? company : null,
        empire_ref: kind === "empire" ? empire : extra ? empire : null,
        user_ref: kind === "private" ? user : extra && rand() < 0.5 ? user : null
      };
      const parts = { version_id: vid(`v${Math.floor(rand() * 3)}`), sensitivity: pick(SENSITIVITIES), scope, org: orgIdentity, slice: pick(["summary", "detail:c-001", "detail:c-002"]), combined };
      const r = buildExpertCacheKey(parts);
      if (!r.ok) continue;
      built += 1;
      const canon = canonicalJson(r.parts);
      const prior = seen.get(r.key);
      if (prior !== undefined && prior !== canon) collisions += 1;
      seen.set(r.key, canon);
    }
    expect(built).toBeGreaterThan(2000);
    expect(collisions).toBe(0);
    // Ogsaa omvendt: like kanoniske deler gir like noekkel (antall noekler = antall unike deler).
    const canonicals = new Set([...seen.values()]);
    expect(seen.size).toBe(canonicals.size);
    expect(seen.size).toBeGreaterThan(500);
  });
});

describe("K15: org-krav (en noekkel kan ikke bygges for en org-kontekst som ikke eier scopet)", () => {
  const err = (raw: unknown) => {
    const r = buildExpertCacheKey(raw);
    return r.ok ? null : `${r.code}:${r.detail}`;
  };

  it("selskaps-/BU-/restricted-pakke: selskapsreferanse kreves og maa vaere pakkens selskap", () => {
    for (const scope of [companyScope(), { kind: "business_unit", owner_ref: "bu:x", company_ref: "company:a", access_ref: null }, { kind: "restricted", owner_ref: "company:a", company_ref: "company:a", access_ref: "roleset:r1" }]) {
      expect(err({ ...base(), scope, org: org() }), String(scope.kind)).toMatch(/^org_required:/);
      expect(err({ ...base(), scope, org: org({ company_ref: "company:b" }) }), String(scope.kind)).toMatch(/^org_scope_mismatch:/);
      expect(err({ ...base(), scope, org: org({ empire_ref: "empire:o" }) }), String(scope.kind)).toMatch(/^org_required:/);
      expect(err({ ...base(), scope, org: org({ company_ref: "company:a" }) }), String(scope.kind)).toBeNull();
    }
  });

  it("empire-pakke: Empire-referanse kreves og maa vaere pakkens Empire", () => {
    const scope = { kind: "empire", owner_ref: "empire:o", company_ref: null, access_ref: null };
    expect(err({ ...base(), scope, org: org() })).toMatch(/^org_required:/);
    expect(err({ ...base(), scope, org: org({ empire_ref: "empire:p" }) })).toMatch(/^org_scope_mismatch:/);
    expect(err({ ...base(), scope, org: org({ company_ref: "company:a" }) })).toMatch(/^org_required:/);
    expect(err({ ...base(), scope, org: org({ empire_ref: "empire:o" }) })).toBeNull();
  });

  it("privat pakke: brukerreferanse kreves og maa vaere eieren", () => {
    const scope = { kind: "private", owner_ref: "user:u1", company_ref: null, access_ref: null };
    expect(err({ ...base(), scope, org: org() })).toMatch(/^org_required:/);
    expect(err({ ...base(), scope, org: org({ user_ref: "user:u2" }) })).toMatch(/^org_scope_mismatch:/);
    expect(err({ ...base(), scope, org: org({ user_ref: "user:u1" }) })).toBeNull();
  });

  it("global pakke: delt skive krever ingen org, men en KOMBINERT skive (med org-data) krever en", () => {
    expect(err({ ...base(), scope: globalScope, org: org(), combined: false })).toBeNull();
    expect(err({ ...base(), scope: globalScope, org: org(), combined: true })).toMatch(/^org_required:combined_global_slice_requires_org/);
    expect(err({ ...base(), scope: globalScope, org: org({ company_ref: "company:a" }), combined: true })).toBeNull();
    expect(err({ ...base(), scope: globalScope, org: org({ user_ref: "user:u1" }), combined: true })).toBeNull();
  });

  it("selskap A sin pakke har aldri en noekkel i selskap B sin kontekst (heller ikke naar Empire/bruker er oppgitt)", () => {
    for (const orgIdentity of [org({ company_ref: "company:b" }), org({ company_ref: "company:b", empire_ref: "empire:o", user_ref: "user:u1" })]) {
      expect(err({ ...base(), org: orgIdentity })).toMatch(/^org_scope_mismatch:/);
    }
  });
});

describe("K15: ugyldige deler gir invalid_parts (aldri en noekkel)", () => {
  it("ugyldig versjons-ID, sensitivitet, skive, scope og ukjente noekler", () => {
    const bad: Array<[string, unknown]> = [
      ["versjon", base({ version_id: "exv1_abc" })],
      ["versjon som tekst", base({ version_id: "latest" })],
      ["sensitivitet", base({ sensitivity: "TOP_SECRET" })],
      ["skive med store bokstaver", base({ slice: "Summary" })],
      ["skive med mellomrom", base({ slice: "a b" })],
      ["tom skive", base({ slice: "" })],
      ["for lang skive", base({ slice: "a".repeat(121) })],
      ["inkonsistent scope", base({ scope: { kind: "company", owner_ref: "empire:o", company_ref: "company:a", access_ref: null } })],
      ["ukjent noekkel", { ...base(), extra: 1 }],
      ["ukjent org-noekkel", base({ org: { company_ref: "company:a", empire_ref: null, user_ref: null, team_ref: "t" } })],
      ["combined som tekst", base({ combined: "yes" })],
      ["null", null],
      ["tekst", "x"],
      ["tomt objekt", {}]
    ];
    for (const [name, raw] of bad) {
      const r = buildExpertCacheKey(raw);
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.code, name).toBe("invalid_parts");
    }
  });
});

describe("K15: oppslag - RECALLED versjon gir aldri treff", () => {
  const parts = base();
  const built = buildExpertCacheKey(parts);
  if (!built.ok) throw new Error("fixture");
  const entry = (over: Partial<CacheEntry<string>> = {}): CacheEntry<string> => ({ key: built.key, parts: built.parts, stored_at: iso(NOW.getTime() - 60_000), ttl_seconds: 600, value: "cached", ...over });
  const store = (e: CacheEntry<string>): Map<string, CacheEntry<string>> => new Map([[e.key, e]]);
  const none: ReadonlySet<string> = new Set();

  it("treff, miss og at verdien returneres uendret", () => {
    const hit = resolveCacheHit(store(entry()), parts, { now: NOW, recalled_version_ids: none });
    expect(hit).toEqual({ hit: true, entry: entry() });
    expect(resolveCacheHit(new Map(), parts, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "miss" });
  });

  it("en recalled versjon gir aldri treff, selv om oppfoeringen finnes og er fersk - og for ALLE skiver og org-er", () => {
    const recalled = new Set([built.parts.version_id]);
    expect(resolveCacheHit(store(entry()), parts, { now: NOW, recalled_version_ids: recalled })).toEqual({ hit: false, reason: "version_recalled" });
    for (const slice of ["summary", "detail:c-001"]) {
      const p = base({ slice });
      const b = buildExpertCacheKey(p);
      if (!b.ok) throw new Error("fixture");
      const e: CacheEntry<string> = { key: b.key, parts: b.parts, stored_at: iso(NOW.getTime() - 1), ttl_seconds: 600, value: "v" };
      expect(resolveCacheHit(store(e), p, { now: NOW, recalled_version_ids: recalled }).hit, slice).toBe(false);
    }
    // En ANNEN versjon paavirkes ikke.
    expect(resolveCacheHit(store(entry()), parts, { now: NOW, recalled_version_ids: new Set([vid("other")]) }).hit).toBe(true);
    // Recall sjekkes foer oppslag: ogsaa naar det ikke finnes noen oppfoering er svaret `version_recalled`.
    expect(resolveCacheHit(new Map(), parts, { now: NOW, recalled_version_ids: recalled })).toEqual({ hit: false, reason: "version_recalled" });
  });

  it("TTL: gyldig foer utloep, utloept paa grensen og etterpaa; ugyldig dato/TTL er fail-closed", () => {
    const stored = NOW.getTime() - 600_000;
    const e = (over: Partial<CacheEntry<string>> = {}) => store(entry({ stored_at: iso(stored), ttl_seconds: 600, ...over }));
    expect(resolveCacheHit(e(), parts, { now: new Date(stored + 599_999), recalled_version_ids: none }).hit).toBe(true);
    expect(resolveCacheHit(e(), parts, { now: new Date(stored + 600_000), recalled_version_ids: none })).toEqual({ hit: false, reason: "expired" });
    expect(resolveCacheHit(e(), parts, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "expired" });
    for (const over of [{ ttl_seconds: 0 }, { ttl_seconds: -1 }, { ttl_seconds: Number.NaN }, { ttl_seconds: Number.POSITIVE_INFINITY }, { stored_at: "garbage" }]) {
      expect(resolveCacheHit(e(over), parts, { now: NOW, recalled_version_ids: none }), JSON.stringify(over)).toEqual({ hit: false, reason: "invalid_entry" });
    }
  });

  it("en forfalsket/ødelagt oppfoering (deler som ikke stemmer med noekkelen) gir key_mismatch, ikke treff", () => {
    const other = buildExpertCacheKey(base({ slice: "detail:c-009" }));
    if (!other.ok) throw new Error("fixture");
    const forged = entry({ parts: other.parts });
    expect(resolveCacheHit(store(forged), parts, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "key_mismatch" });
    const wrongKey = entry({ key: "exck1_" + "0".repeat(64) });
    expect(resolveCacheHit(new Map([[built.key, wrongKey]]), parts, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "key_mismatch" });
  });

  it("ugyldige deler gir aldri treff", () => {
    expect(resolveCacheHit(store(entry()), { ...parts, extra: 1 }, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "invalid_key_parts" });
    expect(resolveCacheHit(store(entry()), base({ org: org({ company_ref: "company:b" }) }), { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "invalid_key_parts" });
  });

  it("ulikt selskap/scope treffer aldri hverandres oppfoering", () => {
    const a = entry();
    const bParts = base({ scope: companyScope("company:b"), org: org({ company_ref: "company:b" }) });
    expect(resolveCacheHit(store(a), bParts, { now: NOW, recalled_version_ids: none })).toEqual({ hit: false, reason: "miss" });
  });
});

describe("K15: noekler som maa ugyldiggjoeres ved recall", () => {
  it("alle noekler for versjonen (alle skiver, org-er, sensitiviteter), sortert og unike - og ingen andre", () => {
    const mk = (over: Raw): CacheEntry<string> => {
      const r = buildExpertCacheKey(base(over));
      if (!r.ok) throw new Error("fixture");
      return { key: r.key, parts: r.parts, stored_at: iso(NOW.getTime()), ttl_seconds: 60, value: "x" };
    };
    const entries = [
      mk({ slice: "summary" }),
      mk({ slice: "detail:c-001" }),
      mk({ sensitivity: "PRIVATE" }),
      mk({ scope: companyScope("company:b"), org: org({ company_ref: "company:b" }) }),
      mk({ version_id: vid("v2"), slice: "summary" })
    ];
    const keys = cacheKeysToInvalidate(vid("v1"), entries);
    expect(keys).toEqual(entries.slice(0, 4).map((e) => e.key).sort());
    expect(keys.some((k) => k === entries[4]!.key)).toBe(false);
    expect(cacheKeysToInvalidate(vid("none"), entries)).toEqual([]);
    expect(cacheKeysToInvalidate(vid("v1"), [...entries, entries[0]!])).toEqual(keys);
  });

  it("tydelig: ingen ubrukte typer (ExpertCacheKeyParts er den validerte formen)", () => {
    const r = buildExpertCacheKey(base());
    expect(r.ok).toBe(true);
    if (r.ok) {
      const parts: ExpertCacheKeyParts = r.parts;
      expect(Object.keys(parts).sort()).toEqual(["combined", "org", "scope", "sensitivity", "slice", "version_id"]);
      expect(r.key.startsWith("exck1_")).toBe(true);
    }
  });
});
