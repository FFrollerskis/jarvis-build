import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOWED_GLOBAL_CODES, CACHE_REGISTER_PATH, ORG_STATUSES, TENANT_WORDS, checkCacheRegister, loadCacheRegister, type CacheRegister } from "./support/mc8b-cache-register.ts";
import { TEST_ONLY_PACKAGES, productionSourceRoots, scanCacheStores, scanCacheStoresInSource, type CacheStore } from "./support/mc8b-cache-scan.ts";
import { ROOT, sourceFilesUnder } from "./support/mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA4): VAKT FOR CACHE-REGISTERET (`config/security/cache-register.json`). Faller når en NY prosess-/modullokal lagring (Map/WeakMap/Set/WeakSet/`{}`/`*Cache`-klasse som muteres) dukker opp i produksjonskoden
 * uten å stå i registeret, når en registrert lagring forsvinner eller byttes navn, når en «global» cache har en skrivenøkkel som nevner tenant/org/person, når en SCOPE_KEYED-nøkkel mister org, og når beviset til en
 * CALLER_KEYED/INSTANCE_BOUND-rad ikke lenger finnes i kilden. Tallene under er PINNET HER (i testkoden, samme mønster som MC8a-ratchetene): å heve et tak er en synlig, bevisst endring i diffen.
 * Selvtestene mater kontrollen med muterte kildetekster og endrede registre og viser at den faktisk feller. Begrensning (dokumentert i runbooken): lagringer som kun lever i en lukning og enkelt-plass-minner skannes ikke.
 */
const PINNED = {
  /** Åpne org-avhengige cacher uten bevist org-nøkkel (kun ned). */
  deferredCeiling: 5,
  /** Forekomstbundne cacher (kun ned; en ny må begrunnes). */
  instanceBoundCeiling: 4,
  /** Cacher som bruker den delte nøkkelhjelperen (kun opp). */
  helperFloor: 2,
  /** Skanneren må se minst så mange lagringer (ellers er den blind). */
  storesFloor: 120,
  /** Produksjonsmapper som alltid må være med i skanningen. */
  requiredRoots: ["modules/core/src", "modules/knowledge/src", "modules/tool-gateway/src", "modules/model-gateway/src", "apps/api/src", "apps/voice-gateway/src", "packages/provider-adapters/src"]
};

const register = loadCacheRegister();
const stores = scanCacheStores();
const clone = (): CacheRegister => JSON.parse(JSON.stringify(register)) as CacheRegister;
const source = (file: string): string => readFileSync(join(ROOT, file), "utf8");
const COUNCIL = "modules/model-gateway/src/council-limiter.ts";
const INDEXER = "modules/knowledge/src/entity-indexer.ts";

/** Skanneresultatet der én fil er byttet ut med skanningen av en mutert kildetekst. */
function withMutatedStores(file: string, mutate: (text: string) => string): CacheStore[] {
  return [...stores.filter((s) => s.file !== file), ...scanCacheStoresInSource(file, mutate(source(file)))];
}
const hasProblem = (problems: string[], rule: string, needle: string): boolean => problems.some((p) => p.startsWith(`${rule}:`) && p.includes(needle));

describe("enkelt-plass-minner i lukninger (fiksrunde 1, F9, A-INFO-4)", () => {
  const rows = (register as unknown as { closure_single_slot?: { file: string; pattern: string; status: string; reason: string }[] }).closure_single_slot ?? [];

  it("hver rad har begrunnelse og beviset finnes i kilden; skanneren ser dem ikke, derfor egen liste", () => {
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row.status).toBe("INSTANCE_BOUND");
      expect(row.reason.length, row.file).toBeGreaterThan(40);
      expect(new RegExp(row.pattern).test(source(row.file)), `${row.file}: ${row.pattern}`).toBe(true);
    }
  });

  it("et nytt `let cached: { at: number; ... }`-minne i apps/api/src uten rad her feller (snubletråd)", () => {
    const found: string[] = [];
    for (const root of ["apps/api/src"]) {
      for (const file of sourceFilesUnder(root)) {
        const text = source(file);
        for (const m of text.matchAll(/let \w*[cC]ache\w*: \{ at: number;[^}]*\} \| undefined/g)) found.push(`${file}: ${m[0]}`);
      }
    }
    const covered = (hit: string): boolean => rows.some((r) => hit.startsWith(`${r.file}:`) && new RegExp(r.pattern).test(hit));
    expect(found.filter((hit) => !covered(hit)), "nye enkelt-plass-minner uten rad i closure_single_slot").toEqual([]);
  });
});

describe("cache-registeret er konsistent med kilden", () => {
  it("ingen brudd mellom register og skannet kilde (dekning, nøkler, bevis, tester)", () => {
    expect(checkCacheRegister(register, stores)).toEqual([]);
  });

  it("skanneomfanget er pinnet og skanneren er ikke blind", () => {
    const roots = productionSourceRoots();
    for (const root of PINNED.requiredRoots) expect(roots, root).toContain(root);
    expect(stores.length).toBeGreaterThanOrEqual(PINNED.storesFloor);
    const ids = new Set(stores.map((s) => s.id));
    for (const id of [
      "modules/knowledge/src/entity-indexer.ts::KnowledgeEntityIndexer.cache",
      "modules/core/src/isolation/cache-key.ts::TenantScopedCache.store",
      "modules/tool-gateway/src/gateway.ts::ToolGateway.callTimes",
      "modules/tool-gateway/src/oauth-refresh.ts::AccessTokenCache.entries",
      "modules/tool-gateway/src/github-app-auth.ts::GitHubAppAuth.#cache"
    ]) expect(ids.has(id), id).toBe(true);
  });

  it("test-harness-pakken (SYS1a) er unntatt fra skanningen, og unntaket er pinnet: eksakt liste, `private`, ingen annen pakke avhenger av den", () => {
    expect([...TEST_ONLY_PACKAGES], "eksakt liste (en ny pakke her er en bevisst endring av denne filen)").toEqual(["modules/system"]);
    const roots = productionSourceRoots();
    const manifests: { dir: string; json: Record<string, unknown> }[] = [{ dir: ".", json: JSON.parse(source("package.json")) as Record<string, unknown> }];
    for (const base of ["apps", "modules", "packages", "ops"]) {
      if (!existsSync(join(ROOT, base))) continue;
      for (const name of readdirSync(join(ROOT, base)).sort()) {
        const manifest = `${base}/${name}/package.json`;
        if (existsSync(join(ROOT, manifest))) manifests.push({ dir: `${base}/${name}`, json: JSON.parse(source(manifest)) as Record<string, unknown> });
      }
    }
    for (const pkg of TEST_ONLY_PACKAGES) {
      expect(roots, `${pkg}/src skal ikke skannes`).not.toContain(`${pkg}/src`);
      const own = JSON.parse(source(`${pkg}/package.json`)) as { name: string; private?: boolean };
      expect(own.private, `${pkg} må være private`).toBe(true);
      for (const other of manifests.filter((m) => m.dir !== pkg)) {
        const declared = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => Object.keys((other.json[field] ?? {}) as Record<string, string>));
        expect(declared, `${other.dir} avhenger av ${own.name}`).not.toContain(own.name);
      }
    }
    expect(roots.length, "alle andre pakker med src er fortsatt med").toBeGreaterThanOrEqual(PINNED.requiredRoots.length);
  });

  it("ratchet: DEFERRED og INSTANCE_BOUND kan bare gå ned, HELPER bare opp; hver rad har kjent status og kode", () => {
    const count = (status: string): number => register.org_dependent.filter((e) => e.status === status).length;
    expect(count("DEFERRED"), "DEFERRED-rader (heves bare med bevisst endring av denne filen)").toBeLessThanOrEqual(PINNED.deferredCeiling);
    expect(count("INSTANCE_BOUND"), "INSTANCE_BOUND-rader").toBeLessThanOrEqual(PINNED.instanceBoundCeiling);
    expect(count("HELPER"), "HELPER-rader").toBeGreaterThanOrEqual(PINNED.helperFloor);
    for (const e of register.org_dependent) expect(ORG_STATUSES as readonly string[], e.id).toContain(e.status);
    for (const g of register.global) expect(ALLOWED_GLOBAL_CODES as readonly string[], g.reason_code).toContain(g.reason_code);
    const registered = register.org_dependent.length + register.global.reduce((n, g) => n + g.stores.length, 0);
    expect(registered, "hver skannet lagring er registrert nøyaktig én gang").toBe(stores.length);
  });

  it("revisjonstabellen er komplett: hver org-avhengig rad har nøkkel, dataklasse, policy-versjon, miljø og tiltak", () => {
    for (const e of register.org_dependent) {
      for (const field of ["key", "data_class", "policy_version", "env", "action"] as const) expect(e[field], `${e.id} ${field}`).toBeTruthy();
    }
    // konverterte cacher bærer ALLE fire nøkkeldeler
    for (const e of register.org_dependent.filter((x) => x.status === "HELPER")) {
      expect(e.policy_version, e.id).toBe("IN_KEY");
      expect(e.env, e.id).toBe("IN_KEY");
    }
  });

  it("registeret bærer ingen personnavn, e-postadresser eller hemmelighetslignende verdier (offentlig repo)", () => {
    const raw = readFileSync(join(ROOT, CACHE_REGISTER_PATH), "utf8");
    expect(raw).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(raw).not.toMatch(/(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN|ghp_[A-Za-z0-9]{20,})/);
  });
});

describe("SELVTEST: kontrollen feller på en ny uregistrert cache og på en cache som mister org-nøkkelen", () => {
  it("en ny Map med skriving i en skannet fil feller K3 (ny uregistrert cache)", () => {
    const mutated = withMutatedStores(INDEXER, (text) => `${text}\nexport class SneakyCache { private readonly byKey = new Map<string, string>(); put(key: string): void { this.byKey.set(key, "x"); } }\n`);
    const problems = checkCacheRegister(register, mutated);
    expect(hasProblem(problems, "K3", "SneakyCache.byKey")).toBe(true);
  });

  it("en ny *Cache-klasse som felt (uten synlige skrivinger) feller også K3", () => {
    const mutated = withMutatedStores(INDEXER, (text) => `${text}\nclass LookupCache { get(): undefined { return undefined; } }\nexport class Holder { private readonly lookup = new LookupCache(); }\n`);
    expect(hasProblem(checkCacheRegister(register, mutated), "K3", "Holder.lookup")).toBe(true);
  });

  it("en lagring som forsvinner eller byttes navn feller K3 begge veier", () => {
    const mutated = withMutatedStores(INDEXER, (text) => text.replaceAll("this.cache", "this.renamedStore").replace("private readonly cache = new", "private readonly renamedStore = new"));
    const problems = checkCacheRegister(register, mutated);
    expect(hasProblem(problems, "K3", "KnowledgeEntityIndexer.renamedStore")).toBe(true);
    expect(hasProblem(problems, "K3", "KnowledgeEntityIndexer.cache")).toBe(true);
  });

  it("en tenant-nøklet cache registrert som global feller K5 (feilklassifisert)", () => {
    const bad = clone();
    const id = `${COUNCIL}::CouncilAutoTriggerLimiter.hits`;
    bad.org_dependent = bad.org_dependent.filter((e) => e.id !== id);
    bad.global.find((g) => g.reason_code === "OPERATIONAL_HEALTH")?.stores.push({ id, key: "påstått global" });
    expect(hasProblem(checkCacheRegister(bad, stores), "K5", id)).toBe(true);
  });

  it.each(["tenantId", "tenant_id", "orgId", "org_id", "org", "personId", "person_id", "identity", "identity.person", "sessionKey", "session"])("K5 kjenner %s igjen som en org-/person-dimensjon i en nøkkel", (key) => {
    expect(TENANT_WORDS.test(key)).toBe(true);
  });

  it.each(["sessionId", "session_id", "requestId", "path", "ip", "digest", "hostname"])("K5 regner %s IKKE som en org-dimensjon (en rå id er en unik id, ikke en org)", (key) => {
    expect(TENANT_WORDS.test(key)).toBe(false);
  });

  it("en global cache hvis skrivenøkkel nevner org, person eller økt (ikke bare «tenant») feller K5", () => {
    for (const word of ["orgId", "personId", "identity", "session"]) {
      const text = [`const registry = new Map<string, number>();`, `export function remember(${word}: string): void { registry.set(${word}, 1); }`].join("\n");
      const found = scanCacheStoresInSource("synthetic/global.ts", text);
      expect(found.map((s) => s.id), word).toEqual(["synthetic/global.ts::<module>.registry"]);
      const bad = clone();
      bad.global.find((g) => g.reason_code === "OPERATIONAL_HEALTH")?.stores.push({ id: "synthetic/global.ts::<module>.registry", key: "påstått global" }); // ikke OBJECT_IDENTITY: der er nøkkelen selve objektet og K5 gjelder ikke
      expect(hasProblem(checkCacheRegister(bad, [...stores, ...found]), "K5", "synthetic/global.ts::<module>.registry"), word).toBe(true);
    }
  });

  it("en SCOPE_KEYED-rad hvis lagring ikke har noen synlig skriving feller K8 (nøkkelen kan ikke kontrolleres)", () => {
    const mutated = withMutatedStores(INDEXER, (text) => `${text}\nclass LookupCache { get(): undefined { return undefined; } }\nexport class Holder { private readonly lookup = new LookupCache(); }\n`);
    const bad = clone();
    bad.org_dependent.push({ id: `${INDEXER}::Holder.lookup`, key: "tenant|x", data_class: "knowledge", policy_version: "NOT_APPLICABLE", env: "NOT_APPLICABLE", action: "test", status: "SCOPE_KEYED", scope_regex: "tenant" });
    expect(hasProblem(checkCacheRegister(bad, mutated), "K8", "ingen skriving funnet")).toBe(true);
  });

  it("en HELPER-rad uten policy_version eller env i nøkkelen feller K6", () => {
    for (const patch of [{ policy_version: "NOT_APPLICABLE" }, { env: "PROCESS_LOCAL" }, { policy_version: "TTL_BOUNDED", env: "NOT_APPLICABLE" }]) {
      const bad = clone();
      Object.assign(bad.org_dependent.find((e) => e.id === `${INDEXER}::KnowledgeEntityIndexer.cache`)!, patch);
      expect(hasProblem(checkCacheRegister(bad, stores), "K6", "policy_version og env i nøkkelen"), JSON.stringify(patch)).toBe(true);
    }
  });

  it("en HELPER-rad uten hjelperen i kilden feller K6", () => {
    const text = source(INDEXER).replace("new TenantScopedCache<{ at: number; known: KnownEntity[] }>()", "new Map<string, { at: number; known: KnownEntity[] }>()");
    expect(text).not.toContain("new TenantScopedCache");
    const problems = checkCacheRegister(register, stores, { files: { [INDEXER]: text } });
    expect(hasProblem(problems, "K6", "KnowledgeEntityIndexer.cache")).toBe(true);
  });

  it("en HELPER-rad uten test, eller med en test som ikke nevner cachen, feller K6", () => {
    const noTest = clone();
    delete noTest.org_dependent.find((e) => e.id === `${INDEXER}::KnowledgeEntityIndexer.cache`)!.test;
    expect(hasProblem(checkCacheRegister(noTest, stores), "K6", "mangler test")).toBe(true);
    const wrongTest = clone();
    wrongTest.org_dependent.find((e) => e.id === `${INDEXER}::KnowledgeEntityIndexer.cache`)!.test = "modules/core/test/mc8b-cache-key.test.ts";
    expect(hasProblem(checkCacheRegister(wrongTest, stores), "K6", "nevner ikke")).toBe(true);
  });

  it("en SCOPED_KEY_FN-rad der nøkkelfunksjonen ikke lenger kalles feller K7", () => {
    const file = "modules/tool-gateway/src/infisical-org-vault.ts";
    const text = source(file).replaceAll("resolutionScopeKey(", "weakKey(");
    expect(text).not.toBe(source(file));
    expect(hasProblem(checkCacheRegister(register, stores, { files: { [file]: text } }), "K7", "InfisicalMachineIdentityProvider.cache")).toBe(true);
  });

  it("en SCOPE_KEYED-nøkkel som mister org feller K8 (skrivenøkkelen treffer ikke lenger)", () => {
    const mutated = withMutatedStores(COUNCIL, (text) => text.replaceAll("this.hits.set(tenantId", "this.hits.set(String(t)"));
    const problems = checkCacheRegister(register, mutated);
    expect(hasProblem(problems, "K8", "CouncilAutoTriggerLimiter.hits")).toBe(true);
  });

  it("en CREDENTIAL_KEYED-nøkkel som slutter å være legitimasjonen feller K8", () => {
    const file = "modules/finance/src/fiken-transport.ts";
    const mutated = withMutatedStores(file, (text) => text.replaceAll("fikenTokenCache.set(refreshToken", "fikenTokenCache.set(constantKey"));
    expect(hasProblem(checkCacheRegister(register, mutated), "K8", "fikenTokenCache")).toBe(true);
  });

  it("en CALLER_KEYED-kaller som mister tenant i nøkkelen feller K11 (beviset finnes ikke)", () => {
    const file = "modules/policy/src/authority-v2/gate.ts";
    const text = source(file).replace("repeat.hit(`${identity.tenant_id}|", "repeat.hit(`${identity.device_id}|");
    expect(text).not.toBe(source(file));
    const problems = checkCacheRegister(register, stores, { files: { [file]: text } });
    expect(hasProblem(problems, "K11", "RepeatDetector.hits")).toBe(true);
  });

  it("en INSTANCE_BOUND-binding som fjernes feller K11, og uten begrunnelse eller bevis også", () => {
    const file = "modules/tool-gateway/src/github-app-auth.ts";
    const text = source(file).replace("this.#installationId = options.installationId", "this.#installationId = shared");
    expect(hasProblem(checkCacheRegister(register, stores, { files: { [file]: text } }), "K11", "GitHubAppAuth.#cache")).toBe(true);
    const bad = clone();
    const row = bad.org_dependent.find((e) => e.id === `${file}::GitHubAppAuth.#cache`)!;
    delete row.evidence;
    row.reason = "kort";
    const problems = checkCacheRegister(bad, stores);
    expect(hasProblem(problems, "K11", "uten begrunnelse")).toBe(true);
    expect(hasProblem(problems, "K11", "krever minst ett bevismønster")).toBe(true);
  });

  it("en DEFERRED-rad uten grunn og oppfølging feller K9", () => {
    const bad = clone();
    const row = bad.org_dependent.find((e) => e.status === "DEFERRED")!;
    row.reason = "";
    row.followup = "";
    const problems = checkCacheRegister(bad, stores);
    expect(hasProblem(problems, "K9", "DEFERRED uten grunn")).toBe(true);
    expect(hasProblem(problems, "K9", "DEFERRED uten oppfølging")).toBe(true);
  });

  it("manglende revisjonsfelt og ukjente verdier feller K1/K4/K10", () => {
    const bad = clone();
    const first = bad.org_dependent[0]!;
    first.data_class = "";
    first.policy_version = "KANSKJE";
    first.env = "OVERALT";
    bad.org_dependent[1]!.status = "TRUST_ME" as never;
    bad.global[0]!.reason_code = "BEKVEMMELIGHET";
    bad.global[1]!.justification = "";
    const problems = checkCacheRegister(bad, stores);
    expect(hasProblem(problems, "K10", "mangler data_class")).toBe(true);
    expect(hasProblem(problems, "K10", "ugyldig policy_version")).toBe(true);
    expect(hasProblem(problems, "K10", "ugyldig env")).toBe(true);
    expect(hasProblem(problems, "K1", "ugyldig status")).toBe(true);
    expect(hasProblem(problems, "K4", "ukjent reason_code")).toBe(true);
    expect(hasProblem(problems, "K4", "mangler begrunnelse")).toBe(true);
  });

  it("samme lagring registrert to ganger feller K2", () => {
    const bad = clone();
    bad.global[0]!.stores.push({ id: bad.org_dependent[0]!.id, key: "dobbel" });
    expect(hasProblem(checkCacheRegister(bad, stores), "K2", bad.org_dependent[0]!.id)).toBe(true);
  });

  it("et ukjent registerskjema feller K1", () => {
    const bad = clone();
    bad.schema = "noe-annet";
    expect(hasProblem(checkCacheRegister(bad, stores), "K1", "ukjent skjema")).toBe(true);
  });
});

describe("SELVTEST: skanneren ser lagringene kontrollen er avhengig av", () => {
  it("finner felt, modulvariabler, private #-felt og `this.x = new Map()` med nøkkeluttrykkene løst ett ledd", () => {
    const text = [
      "const registry = new Map<string, number>();",
      "export function remember(tenantId: string): void { const key = `${tenantId}|a`; registry.set(key, 1); }",
      "export class A {",
      "  readonly #secret = new Map<string, string>();",
      "  private late!: Set<string>;",
      "  constructor() { this.late = new Set(); }",
      "  put(token: string): void { this.#secret.set(token, 'x'); this.late.add(this.keyOf(token)); }",
      "  private keyOf(t: string): string { return `${t}#tenant`; }",
      "}",
      "export const CONSTANT_TABLE = new Map<string, number>([['a', 1]]);"
    ].join("\n");
    const found = scanCacheStoresInSource("synthetic/example.ts", text);
    const byName = new Map(found.map((s) => [s.name, s]));
    expect([...byName.keys()].sort()).toEqual(["#secret", "late", "registry"]);
    expect(byName.get("registry")?.writes[0]).toContain("tenantId");
    expect(byName.get("late")?.writes[0]).toContain("#tenant");
    expect(byName.has("CONSTANT_TABLE")).toBe(false); // aldri skrevet etter opprettelse = oppslagstabell, ikke cache
  });

  it("finner `{}`-lagringer som skrives med `felt[nøkkel] = verdi`, og hverken fylte oppslagstabeller eller en `{}` som aldri skrives", () => {
    const text = [
      "const bucket: Record<string, number> = {};",
      "export function bump(tenantId: string): void { bucket[`${tenantId}|a`] = 1; }",
      "const TABLE = { a: 1 };",
      "export function read(k: string): number | undefined { return (TABLE as Record<string, number>)[k]; }",
      "const untouched: Record<string, number> = {};",
      "export function peek(): number | undefined { return untouched['x']; }"
    ].join("\n");
    const found = scanCacheStoresInSource("synthetic/bucket.ts", text);
    expect(found.map((s) => [s.name, s.kind])).toEqual([["bucket", "{}"]]);
    expect(found[0]?.writes).toHaveLength(1);
    expect(found[0]?.writes[0]).toContain("tenantId");
  });
});
