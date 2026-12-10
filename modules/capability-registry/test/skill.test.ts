import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CAPABILITY_ID_FORMAT, CAPABILITY_SLUG_FORMAT } from "@jarvis/contracts";
import { EvalSuiteSchema, suiteDigest } from "@jarvis/self-modification";
import { CapabilityRegistryError } from "../src/errors.ts";
import { canonicalJson } from "../src/json.ts";
import {
  MAX_SPEC_BYTES, MAX_TOOL_REFS, SkillSpecSchema, canonicalSpecText, capabilityIdFromRandomHex, compareVersions, grandfatheredCapabilityId, hashSpecText, parseSkillSpec, parseVersion, slugForTool, specFromStoredText, specHash
} from "../src/skill.ts";

/**
 * WP-EV18 K1: skill-modellen. Spesifikasjonen er `.strict()`, har låste formater (ingen fritekst), minste privilegium som standard og en KANONISK tekst som hashes: like spesifikasjoner gir alltid samme hash,
 * uavhengig av rekkefølge og duplikater.
 */
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const base = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ tool_refs: [{ tool_id: "github", action: "read_issues" }], ...over });
const reasonOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof CapabilityRegistryError ? `${e.reason}:${e.detail ?? ""}` : "other";
  }
};

describe("minste privilegium: ingen deklarert tilgang er ingen tilgang", () => {
  it("en spesifikasjon med kun verktøyreferanser får tomme tilganger, ingen modellkrav og ingen påstått klasse", () => {
    const spec = parseSkillSpec(base());
    expect(spec).toEqual({
      spec_version: 1,
      tool_refs: [{ tool_id: "github", action: "read_issues" }],
      permissions: { scopes: [], memory: { read: [], write: [] }, outbound_domains: [], protected_surfaces: [] },
      model_requirements: { capabilities: [], locality: "any", min_context_tokens: null },
      eval_suite_ref: null,
      io_schema: { input_digest: null, output_digest: null },
      claimed: { risk_class: null, activation_class: null }
    });
  });

  it("utelatte og eksplisitt tomme felt gir SAMME kanoniske tekst og hash (standardene fylles inn før hashing)", () => {
    const omitted = parseSkillSpec(base());
    const explicit = parseSkillSpec(base({ permissions: { scopes: [], memory: { read: [], write: [] }, outbound_domains: [], protected_surfaces: [] }, eval_suite_ref: null, claimed: {} }));
    expect(canonicalSpecText(omitted)).toBe(canonicalSpecText(explicit));
    expect(specHash(omitted)).toBe(specHash(explicit));
  });
});

describe("kanonisk tekst og hash", () => {
  it("rekkefølge og duplikater spiller ingen rolle: lister sorteres og dedupliseres, nøkler sorteres", () => {
    const a = parseSkillSpec({
      tool_refs: [{ tool_id: "slack", action: "read_channel" }, { tool_id: "github", action: "read_issues" }, { tool_id: "github", action: "read_issues" }],
      permissions: { scopes: ["b:read", "a:read", "a:read"], memory: { read: ["shared", "business"], write: [] }, outbound_domains: ["b.example.org", "a.example.org"] }
    });
    const b = parseSkillSpec({
      permissions: { outbound_domains: ["a.example.org", "b.example.org"], memory: { write: [], read: ["business", "shared"] }, scopes: ["a:read", "b:read"] },
      tool_refs: [{ action: "read_issues", tool_id: "github" }, { action: "read_channel", tool_id: "slack" }]
    });
    expect(canonicalSpecText(a)).toBe(canonicalSpecText(b));
    expect(a.tool_refs.map(slugForTool)).toEqual(["github.read_issues", "slack.read_channel"]);
    expect(a.permissions.scopes).toEqual(["a:read", "b:read"]);
  });

  it("hashen er SHA-256 over den kanoniske teksten (uavhengig beregning), og teksten har sorterte nøkler uten blanke", () => {
    const spec = parseSkillSpec(base({ eval_suite_ref: { suite_id: "golden-suite", digest: SHA_A } }));
    const text = canonicalSpecText(spec);
    expect(text).toBe(
      '{"claimed":{"activation_class":null,"risk_class":null},"eval_suite_ref":{"digest":"' + SHA_A + '","suite_id":"golden-suite"},"io_schema":{"input_digest":null,"output_digest":null},' +
        '"model_requirements":{"capabilities":[],"locality":"any","min_context_tokens":null},"permissions":{"memory":{"read":[],"write":[]},"outbound_domains":[],"protected_surfaces":[],"scopes":[]},' +
        '"spec_version":1,"tool_refs":[{"action":"read_issues","tool_id":"github"}]}'
    );
    expect(specHash(spec)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(hashSpecText(text)).toBe(specHash(spec));
  });

  it("en endring i hvert enkelt felt gir en annen hash (hashen dekker hele spesifikasjonen)", () => {
    const hashes = new Set<string>();
    const variants: Array<Record<string, unknown>> = [
      base(),
      base({ tool_refs: [{ tool_id: "github", action: "read_pr" }] }),
      base({ permissions: { scopes: ["repo:read"] } }),
      base({ permissions: { memory: { read: ["shared"] } } }),
      base({ permissions: { memory: { write: ["shared"] } } }),
      base({ permissions: { outbound_domains: ["api.example.org"] } }),
      base({ permissions: { protected_surfaces: ["policy"] } }),
      base({ model_requirements: { capabilities: ["vision"] } }),
      base({ model_requirements: { locality: "local" } }),
      base({ model_requirements: { min_context_tokens: 1000 } }),
      base({ eval_suite_ref: { suite_id: "s", digest: SHA_A } }),
      base({ eval_suite_ref: { suite_id: "s", digest: SHA_B } }),
      base({ eval_suite_ref: { suite_id: "t", digest: SHA_A } }),
      base({ io_schema: { input_digest: SHA_A } }),
      base({ io_schema: { output_digest: SHA_A } }),
      base({ claimed: { risk_class: "C" } }),
      base({ claimed: { activation_class: "E2" } })
    ];
    for (const v of variants) hashes.add(specHash(parseSkillSpec(v)));
    expect(hashes.size).toBe(variants.length);
  });

  it("den lagrede teksten leses tilbake kun når den er NØYAKTIG kanonisk (en endret eller omformatert tekst er et brudd)", () => {
    const spec = parseSkillSpec(base());
    const text = canonicalSpecText(spec);
    expect(specFromStoredText(text)).toEqual(spec);
    expect(reasonOf(() => specFromStoredText(JSON.stringify(spec, null, 2)))).toBe("spec_hash_mismatch:non_canonical");
    // samme innhold med nøklene i en annen rekkefølge er ikke kanonisk heller
    expect(reasonOf(() => specFromStoredText('{"spec_version":1,' + text.slice(1)))).toBe("spec_hash_mismatch:non_canonical");
    expect(reasonOf(() => specFromStoredText("{not json"))).toBe("spec_invalid:not_json");
    expect(reasonOf(() => specFromStoredText(text.replace('"spec_version":1', '"spec_version":2')))).toBe("spec_invalid:spec_version");
  });
});

describe("strenge formater: ingen fritekst, ingen ukjente felt", () => {
  const invalid: Array<[string, unknown, string]> = [
    ["ukjent toppnivåfelt", { ...base(), notes: "x" }, "spec_invalid:spec"],
    ["ingen verktøyreferanser", { tool_refs: [] }, "spec_invalid:tool_refs"],
    ["mangler verktøyreferanser", {}, "spec_invalid:tool_refs"],
    ["for mange verktøyreferanser", { tool_refs: Array.from({ length: MAX_TOOL_REFS + 1 }, (_, i) => ({ tool_id: "t", action: `a${i}` })) }, "spec_invalid:tool_refs"],
    ["verktøy-id med stor bokstav", base({ tool_refs: [{ tool_id: "GitHub", action: "read" }] }), "spec_invalid:tool_refs.0.tool_id"],
    ["handling med punktum", base({ tool_refs: [{ tool_id: "github", action: "read.issues" }] }), "spec_invalid:tool_refs.0.action"],
    ["ukjent felt i verktøyreferansen", base({ tool_refs: [{ tool_id: "github", action: "read", risk: "A" }] }), "spec_invalid:tool_refs.0"],
    ["ukjent minnerom", base({ permissions: { memory: { read: ["secret"] } } }), "spec_invalid:permissions.memory.read.0"],
    ["URL som utgående domene", base({ permissions: { outbound_domains: ["https://api.example.org"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["domene med port", base({ permissions: { outbound_domains: ["api.example.org:443"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["domene med sti", base({ permissions: { outbound_domains: ["api.example.org/v1"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["jokertegn-domene", base({ permissions: { outbound_domains: ["*.example.org"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["IP-adresse som domene", base({ permissions: { outbound_domains: ["10.0.0.1"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["domene uten punktum", base({ permissions: { outbound_domains: ["localhost"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["store bokstaver i domene", base({ permissions: { outbound_domains: ["Api.Example.org"] } }), "spec_invalid:permissions.outbound_domains.0"],
    ["scope med mellomrom", base({ permissions: { scopes: ["repo read"] } }), "spec_invalid:permissions.scopes.0"],
    ["ukjent beskyttet flate", base({ permissions: { protected_surfaces: ["everything"] } }), "spec_invalid:permissions.protected_surfaces.0"],
    ["ukjent modellflagg", base({ model_requirements: { capabilities: ["telepathy"] } }), "spec_invalid:model_requirements.capabilities.0"],
    ["ukjent modell-lokalitet", base({ model_requirements: { locality: "moon" } }), "spec_invalid:model_requirements.locality"],
    ["negativt kontekstkrav", base({ model_requirements: { min_context_tokens: -1 } }), "spec_invalid:model_requirements.min_context_tokens"],
    ["eval-digest som ikke er SHA-256", base({ eval_suite_ref: { suite_id: "s", digest: "abc" } }), "spec_invalid:eval_suite_ref.digest"],
    ["eval-digest med store bokstaver", base({ eval_suite_ref: { suite_id: "s", digest: "A".repeat(64) } }), "spec_invalid:eval_suite_ref.digest"],
    ["suite-id med mellomrom", base({ eval_suite_ref: { suite_id: "gylden suite", digest: SHA_A } }), "spec_invalid:eval_suite_ref.suite_id"],
    ["skjema-digest som ikke er SHA-256", base({ io_schema: { input_digest: "x" } }), "spec_invalid:io_schema.input_digest"],
    ["påstått risikoklasse E", base({ claimed: { risk_class: "E1" } }), "spec_invalid:claimed.risk_class"],
    ["påstått aktiveringsklasse E3 (kan aldri påstås)", base({ claimed: { activation_class: "E3" } }), "spec_invalid:claimed.activation_class"],
    ["påstått aktiveringsklasse E0", base({ claimed: { activation_class: "E0" } }), "spec_invalid:claimed.activation_class"],
    ["spesifikasjonsversjon 2", base({ spec_version: 2 }), "spec_invalid:spec_version"],
    ["ikke et objekt", "tekst", "spec_invalid:spec"],
    ["null", null, "spec_invalid:spec"]
  ];
  it.each(invalid)("avvises: %s", (_name, input, expected) => {
    expect(reasonOf(() => parseSkillSpec(input))).toBe(expected);
  });

  it("feilmeldingen bærer aldri den avviste verdien (kun feltstien)", () => {
    const credential = ["pa", "55", "w0rd"].join("");
    const secretLike = `https://user:${credential}@evil.example.org/x`;
    try {
      parseSkillSpec(base({ permissions: { outbound_domains: [secretLike] } }));
      expect.unreachable("skulle avvises");
    } catch (e) {
      expect((e as Error).message).not.toContain(credential);
      expect((e as Error).message).not.toContain("evil");
    }
  });

  it("en spesifikasjon over taket avvises (too_large), og taket gjelder den kanoniske teksten", () => {
    const label = (c: string, n: number): string => c.repeat(n);
    const domains = Array.from({ length: 50 }, (_, i) => `${label("x", 59)}${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}.${label("y", 60)}.${label("z", 60)}.${label("w", 60)}.org`);
    const refs = Array.from({ length: MAX_TOOL_REFS }, (_, i) => ({ tool_id: `t${String(i).padStart(3, "0")}${"q".repeat(30)}`, action: `a${String(i).padStart(3, "0")}${"r".repeat(55)}` }));
    const scopes = Array.from({ length: 50 }, (_, i) => `scope:${"s".repeat(66)}${String(i).padStart(2, "0")}`);
    const big = base({ tool_refs: refs, permissions: { scopes, outbound_domains: domains } });
    expect(MAX_SPEC_BYTES).toBe(32 * 1024);
    expect(reasonOf(() => parseSkillSpec(big))).toBe("spec_invalid:too_large");
    // og uten domenene er den samme spesifikasjonen innenfor taket
    expect(reasonOf(() => parseSkillSpec(base({ tool_refs: refs, permissions: { scopes } })))).toBeNull();
  });

  it("K04 (grensen): en spesifikasjon på NØYAKTIG taket (32768 byte kanonisk tekst) godtas, én byte mer avvises (too_large)", () => {
    const refs = Array.from({ length: MAX_TOOL_REFS }, (_, i) => ({ tool_id: `t${String(i).padStart(3, "0")}${"q".repeat(30)}`, action: `a${String(i).padStart(3, "0")}${"r".repeat(55)}` }));
    const domains = Array.from({ length: 50 }, (_, i) => `${"x".repeat(60)}${String(i).padStart(3, "0")}.${"y".repeat(60)}.${"z".repeat(60)}.${"w".repeat(55)}.org`);
    const scope = (i: number): string => `s${String(i).padStart(2, "0")}${"a".repeat(77)}`;
    /** Størrelsen på den kanoniske teksten UTEN taket (taket gjelder parseSkillSpec, ikke målingen). */
    const measure = (spec: Record<string, unknown>): number => Buffer.byteLength(canonicalJson(SkillSpecSchema.parse(spec)), "utf8");
    const build = (nScopes: number, suiteLen: number): Record<string, unknown> => ({
      tool_refs: refs,
      permissions: { scopes: Array.from({ length: nScopes }, (_, i) => scope(i)), outbound_domains: domains },
      eval_suite_ref: { suite_id: "s".repeat(suiteLen), digest: SHA_A }
    });
    /** Bygger en spesifikasjon hvis kanoniske tekst er nøyaktig `target` byte: grovt med scopes à 83 byte, finjustert med lengden på suite_id (1 byte per tegn). */
    const specAt = (target: number): Record<string, unknown> => {
      let nScopes = 0;
      while (target - measure(build(nScopes, 1)) > 83) nScopes += 1;
      const rest = target - measure(build(nScopes, 1));
      const spec = build(nScopes, 1 + rest);
      expect(measure(spec)).toBe(target);
      return spec;
    };
    const atCap = specAt(MAX_SPEC_BYTES);
    expect(Buffer.byteLength(canonicalSpecText(parseSkillSpec(atCap)), "utf8")).toBe(MAX_SPEC_BYTES);
    expect(reasonOf(() => parseSkillSpec(atCap))).toBeNull();
    expect(reasonOf(() => parseSkillSpec(specAt(MAX_SPEC_BYTES + 1)))).toBe("spec_invalid:too_large");
    expect(reasonOf(() => parseSkillSpec(specAt(MAX_SPEC_BYTES - 1)))).toBeNull();
  });

  it("__proto__ og andre ukjente nøkler smugles aldri inn (strict)", () => {
    const hostile = JSON.parse('{"tool_refs":[{"tool_id":"github","action":"read_issues"}],"__proto__":{"admin":true}}') as unknown;
    expect(reasonOf(() => parseSkillSpec(hostile))).toMatch(/^spec_invalid:/);
  });
});

describe("identitet: stabil, opak id og lesbar slug", () => {
  it("en seedet skill har en deterministisk id (samme slug gir samme id) på formen cap_ + 24 heksadesimale tegn", () => {
    const id = grandfatheredCapabilityId("github.read_issues");
    expect(id).toBe(grandfatheredCapabilityId("github.read_issues"));
    expect(id).not.toBe(grandfatheredCapabilityId("github.read_pr"));
    expect(CAPABILITY_ID_FORMAT.test(id)).toBe(true);
    expect(id).toBe(`cap_${createHash("sha256").update("grandfathered:github.read_issues", "utf8").digest("hex").slice(0, 24)}`);
  });

  it("slug-formatet: små bokstaver, tall og enkle skilletegn, aldri doble eller avsluttende", () => {
    for (const ok of ["github.read_issues", "home-assistant.critical_lock", "a", "a1.b2-c3_d4"]) expect(CAPABILITY_SLUG_FORMAT.test(ok), ok).toBe(true);
    for (const bad of ["", "Github.read", "1abc", "a..b", "a.", ".a", "a b", "a/b", "a__b", `a${"b".repeat(120)}`]) expect(CAPABILITY_SLUG_FORMAT.test(bad), bad).toBe(false);
    expect(reasonOf(() => grandfatheredCapabilityId("Not A Slug"))).toBe("spec_invalid:slug");
  });

  it("id fra tilfeldige byte må være 24 heksadesimale tegn", () => {
    expect(capabilityIdFromRandomHex("0123456789abcdef01234567")).toBe("cap_0123456789abcdef01234567");
    expect(reasonOf(() => capabilityIdFromRandomHex("xyz"))).toBe("spec_invalid:capability_id");
    expect(reasonOf(() => capabilityIdFromRandomHex("0123456789ABCDEF01234567"))).toBe("spec_invalid:capability_id");
  });

  it("versjoner sammenlignes som tall-triplett (1.10.0 er nyere enn 1.9.0)", () => {
    expect(parseVersion("1.10.2")).toEqual([1, 10, 2]);
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.9.9", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("2.0.0", "1.99.99")).toBeGreaterThan(0);
    expect(reasonOf(() => parseVersion("1.0"))).toBe("spec_invalid:version");
    expect(reasonOf(() => parseVersion("1.0.0-rc1"))).toBe("spec_invalid:version");
  });
});

describe("eval_suite_ref er i `suiteDigest`-format (EV-4)", () => {
  const suite = EvalSuiteSchema.parse({
    suite_id: "golden-suite",
    version: 1,
    tasks: [{ id: "t1", category: "norwegian", prompt: "Oppsummer en faktisk, anonymisert driftsoppgave", origin_ref: "issue.1", pass_threshold: 0.8, human_labelled: false }]
  });

  it("digesten fra den ekte `suiteDigest` (SHA-256, små heksadesimale tegn) godtas som `eval_suite_ref.digest`", () => {
    const digest = suiteDigest(suite);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const spec = parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: { suite_id: suite.suite_id, digest } });
    expect(spec.eval_suite_ref).toEqual({ suite_id: "golden-suite", digest });
  });

  it("en endret suite gir en annen digest, og registerets referanse følger den (spec_hash endres)", () => {
    const changed = EvalSuiteSchema.parse({ ...suite, version: 2 });
    const a = parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: { suite_id: suite.suite_id, digest: suiteDigest(suite) } });
    const b = parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: { suite_id: suite.suite_id, digest: suiteDigest(changed) } });
    expect(suiteDigest(changed)).not.toBe(suiteDigest(suite));
    expect(hashSpecText(canonicalSpecText(a))).not.toBe(hashSpecText(canonicalSpecText(b)));
  });

  it("KJENT FORSKJELL (meldt): EV-4 tillater et fritt `suite_id`, registeret krever ID-alfabetet (ingen mellomrom eller norske tegn) fordi ingen fritekst skal inn i registeret", () => {
    expect(EvalSuiteSchema.safeParse({ ...suite, suite_id: "gull suite æøå" }).success).toBe(true);
    expect(reasonOf(() => parseSkillSpec({ tool_refs: [{ tool_id: "notes", action: "read_notes" }], eval_suite_ref: { suite_id: "gull suite æøå", digest: SHA_A } }))).toBe("spec_invalid:eval_suite_ref.suite_id");
  });
});
