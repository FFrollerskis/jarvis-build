import { describe, expect, it } from "vitest";
import { CacheKeyError, TenantScopedCache, tenantCacheKey, tenantCachePrefix, type TenantCacheKeyParts } from "@jarvis/core";

/**
 * WP-MC8b DA4: tenant-nøklede cachenøkler. Beviser (a) at ingen komponent kan utelates, (b) at kodingen er injektiv (skilletegn-kollisjoner umulige),
 * og (c) at org A aldri får org B sin cachede verdi, selv med samme nøkkelstreng, annen policy-versjon eller annet miljø.
 */
const base: TenantCacheKeyParts = { org_id: "org-a", data_class: "connection_token", policy_version: 3, env: "production", key: "default" };
const withPart = (patch: Partial<Record<keyof TenantCacheKeyParts, unknown>>): TenantCacheKeyParts => ({ ...base, ...patch }) as TenantCacheKeyParts;

describe("tenantCacheKey: alle fem komponentene teller", () => {
  it("endrer en hvilken som helst komponent, endres nøkkelen (org, dataklasse, policy-versjon, miljø, nøkkel)", () => {
    const k = tenantCacheKey(base);
    expect(tenantCacheKey(withPart({ org_id: "org-b" }))).not.toBe(k);
    expect(tenantCacheKey(withPart({ data_class: "zone_lookup" }))).not.toBe(k);
    expect(tenantCacheKey(withPart({ policy_version: 4 }))).not.toBe(k);
    expect(tenantCacheKey(withPart({ env: "staging" }))).not.toBe(k);
    expect(tenantCacheKey(withPart({ key: "other" }))).not.toBe(k);
    expect(tenantCacheKey({ ...base })).toBe(k);
  });

  it("mangler en komponent (tom, undefined, null, ikke-streng, NaN), kastes CacheKeyError med riktig kode og ingen nøkkel lages", () => {
    const cases: Array<[keyof TenantCacheKeyParts, string]> = [
      ["org_id", "org_id_required"], ["data_class", "data_class_required"], ["policy_version", "policy_version_required"], ["env", "env_required"], ["key", "key_required"]
    ];
    for (const [field, code] of cases) {
      for (const bad of ["", undefined, null, {}, Number.NaN, Number.POSITIVE_INFINITY]) {
        let caught: unknown;
        try {
          tenantCacheKey(withPart({ [field]: bad }));
        } catch (err) {
          caught = err;
        }
        expect(caught, `${field}=${String(bad)}`).toBeInstanceOf(CacheKeyError);
        expect((caught as CacheKeyError).code).toBe(code);
      }
    }
  });

  it("policy_version 0 er en gyldig versjon (ikke «mangler»), og tallet 3 og teksten «3» er samme versjon", () => {
    expect(() => tenantCacheKey(withPart({ policy_version: 0 }))).not.toThrow();
    expect(tenantCacheKey(withPart({ policy_version: 3 }))).toBe(tenantCacheKey(withPart({ policy_version: "3" })));
  });

  it("ingen normalisering: store/små bokstaver, mellomrom og NFC/NFD er ulike org", () => {
    const keys = new Set([
      tenantCacheKey(withPart({ org_id: "org-a" })), tenantCacheKey(withPart({ org_id: "Org-A" })), tenantCacheKey(withPart({ org_id: "org-a " })),
      tenantCacheKey(withPart({ org_id: "é" })), tenantCacheKey(withPart({ org_id: "é" }))
    ]);
    expect(keys.size).toBe(5);
  });
});

describe("tenantCacheKey: kollisjonsfri koding", () => {
  it("klassiske skilletegn-kollisjoner gir ulike nøkler (`a|b`+`c` mot `a`+`b|c`, kolon, lengdeprefiks-etterligning)", () => {
    const pairs: Array<[Partial<TenantCacheKeyParts>, Partial<TenantCacheKeyParts>]> = [
      [{ org_id: "a|b", key: "c" }, { org_id: "a", key: "b|c" }],
      [{ org_id: "a", data_class: "b|c", key: "d" }, { org_id: "a|b", data_class: "c", key: "d" }],
      [{ org_id: "a:1", key: "b" }, { org_id: "a", key: "1:b" }],
      [{ org_id: "1:a", key: "b" }, { org_id: "a", key: "b" }],
      [{ data_class: "x", key: "2:yz" }, { data_class: "x2:y", key: "z" }],
      [{ env: "production", key: "a" }, { env: "production|1:a", key: "x" }]
    ];
    for (const [l, r] of pairs) expect(tenantCacheKey({ ...base, ...l }), JSON.stringify([l, r])).not.toBe(tenantCacheKey({ ...base, ...r }));
  });

  it("er injektiv over en uttømmende liten alfabet-kombinasjon (org x dataklasse x nøkkel; ~80 000 tupler uten en eneste kollisjon)", () => {
    const frags = ["a", "b", "|", "1:", "2:ab", "v1", ":"];
    const strings = new Set<string>(frags);
    for (const x of frags) for (const y of frags) strings.add(x + y);
    const list = [...strings];
    const seen = new Map<string, string>();
    for (const org of list) {
      for (const cls of list) {
        for (const key of list) {
          const k = tenantCacheKey({ org_id: org, data_class: cls, policy_version: 1, env: "t", key });
          const tuple = JSON.stringify([org, cls, key]);
          const prior = seen.get(k);
          if (prior !== undefined && prior !== tuple) throw new Error(`kollisjon: ${prior} == ${tuple}`);
          seen.set(k, tuple);
        }
      }
    }
    expect(seen.size).toBe(list.length ** 3);
  });

  it("prefikset for en org matcher kun nøkler for akkurat den orgen (`org-a` er ikke prefiks for `org-ab`)", () => {
    const prefixA = tenantCachePrefix("org-a");
    expect(tenantCacheKey(withPart({ org_id: "org-a" })).startsWith(prefixA)).toBe(true);
    expect(tenantCacheKey(withPart({ org_id: "org-ab" })).startsWith(prefixA)).toBe(false);
    expect(() => tenantCachePrefix("")).toThrow(CacheKeyError);
  });
});

describe("TenantScopedCache: org A får aldri org B sin verdi", () => {
  const put = (cache: TenantScopedCache<string>, parts: TenantCacheKeyParts, value: string): void => cache.set(parts, value);

  it("samme nøkkelstreng i to orgs: hver ser kun sin egen verdi", () => {
    const cache = new TenantScopedCache<string>();
    put(cache, withPart({ org_id: "org-a" }), "verdi-a");
    put(cache, withPart({ org_id: "org-b" }), "verdi-b");
    expect(cache.get(withPart({ org_id: "org-a" }))).toBe("verdi-a");
    expect(cache.get(withPart({ org_id: "org-b" }))).toBe("verdi-b");
    expect(cache.get(withPart({ org_id: "org-c" }))).toBeUndefined();
  });

  it("annen policy-versjon, annet miljø og annen dataklasse gir MISS (en gammel policy kan ikke serveres)", () => {
    const cache = new TenantScopedCache<string>();
    put(cache, base, "v3-prod");
    expect(cache.get(withPart({ policy_version: 4 }))).toBeUndefined();
    expect(cache.get(withPart({ env: "staging" }))).toBeUndefined();
    expect(cache.get(withPart({ data_class: "zone_lookup" }))).toBeUndefined();
    expect(cache.get(base)).toBe("v3-prod");
  });

  it("TTL: utløpt oppføring leveres aldri (grensen er eksklusiv) og fjernes", () => {
    let now = 1_000;
    const cache = new TenantScopedCache<string>({ ttlMs: 100, now: () => now });
    put(cache, base, "x");
    now = 1_099;
    expect(cache.get(base)).toBe("x");
    now = 1_100;
    expect(cache.get(base)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("maxEntries kaster ut den ELDSTE (og en ny skriving av samme nøkkel gjør den til den nyeste)", () => {
    const cache = new TenantScopedCache<string>({ maxEntries: 2 });
    put(cache, withPart({ key: "1" }), "e1");
    put(cache, withPart({ key: "2" }), "e2");
    put(cache, withPart({ key: "1" }), "e1b"); // fornyer 1
    put(cache, withPart({ key: "3" }), "e3"); // kaster ut 2
    expect(cache.get(withPart({ key: "1" }))).toBe("e1b");
    expect(cache.get(withPart({ key: "2" }))).toBeUndefined();
    expect(cache.get(withPart({ key: "3" }))).toBe("e3");
  });

  it("clearOrg tømmer KUN den orgen (og ikke naboen `org-ab`) og rapporterer antallet", () => {
    const cache = new TenantScopedCache<string>();
    put(cache, withPart({ org_id: "org-a", key: "1" }), "a1");
    put(cache, withPart({ org_id: "org-a", key: "2" }), "a2");
    put(cache, withPart({ org_id: "org-ab", key: "1" }), "ab1");
    put(cache, withPart({ org_id: "org-b", key: "1" }), "b1");
    expect(cache.clearOrg("org-a")).toBe(2);
    expect(cache.get(withPart({ org_id: "org-a", key: "1" }))).toBeUndefined();
    expect(cache.get(withPart({ org_id: "org-ab", key: "1" }))).toBe("ab1");
    expect(cache.get(withPart({ org_id: "org-b", key: "1" }))).toBe("b1");
  });

  it("delete og clear virker, og en ugyldig nøkkel kaster i stedet for å treffe en delt oppføring", () => {
    const cache = new TenantScopedCache<string>();
    put(cache, base, "x");
    expect(cache.delete(base)).toBe(true);
    expect(cache.delete(base)).toBe(false);
    put(cache, base, "y");
    cache.clear();
    expect(cache.size).toBe(0);
    expect(() => cache.get(withPart({ org_id: "" }))).toThrow(CacheKeyError);
    expect(() => cache.set(withPart({ env: "" }), "z")).toThrow(CacheKeyError);
  });

  it("F7 (B-I2): en TTL som ikke er et endelig tall > 0 kaster ved konstruksjon (NaN/negativ/0/Infinity ga før oppføringer som aldri utløp)", () => {
    for (const bad of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "60000" as unknown as number]) {
      expect(() => new TenantScopedCache<string>({ ttlMs: bad }), String(bad)).toThrow(CacheKeyError);
    }
    expect(() => new TenantScopedCache<string>({ ttlMs: Number.NaN })).toThrow(/ttl_invalid/);
    // utelatt TTL = bevisst ingen utløp; gyldig TTL fungerer som før
    expect(() => new TenantScopedCache<string>()).not.toThrow();
    let now = 0;
    const cache = new TenantScopedCache<string>({ ttlMs: 1, now: () => now });
    put(cache, base, "v");
    now = 1;
    expect(cache.get(base)).toBeUndefined();
  });

  it("F7: maxEntries må være et positivt heltall (0/negativ/NaN/brøk avvises)", () => {
    for (const bad of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) expect(() => new TenantScopedCache<string>({ maxEntries: bad }), String(bad)).toThrow(/max_entries_invalid/);
    expect(() => new TenantScopedCache<string>({ maxEntries: 1 })).not.toThrow();
  });
});
