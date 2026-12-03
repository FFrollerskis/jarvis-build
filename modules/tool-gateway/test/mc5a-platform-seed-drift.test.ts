import { describe, expect, it } from "vitest";
import { PLATFORM_SEED_SPECS, SEED_EXCLUSIONS } from "@jarvis/core";
// @ts-expect-error - .mjs uten typer (delt med ops/security)
import { CORE_ENV, NEVER_IN_RUNTIME, PLATFORM_ENV, SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { INFRA_GATED_TOOL_IDS, cloudControlToolDefinitions, firstWaveTools } from "../src/index.ts";

/**
 * WP-MC5a (K5): DRIFT-VAKTER mellom seed-listen og repoets egne kilder. En ny plattformhemmelighet (i `NEVER_IN_RUNTIME`) eller en ny infra-verktøy-credential kan ikke dukke opp uten at seed-listen
 * enten tar den med eller har en navngitt, begrunnet utelatelse; risikoklassen kan ikke være svakere enn verktøyets høyeste handlingsklasse; og «isolasjonsgjelden» (hvem som FORTSATT får den gamle
 * kopien) er målt mot service-env-manifestet, ikke påstått.
 */
const ORDER: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 };
const legacyNames = new Set(PLATFORM_SEED_SPECS.map((s) => s.legacy_ref).filter((n): n is string => n !== null));
const excluded = new Map(SEED_EXCLUSIONS.map((e) => [e.name, e]));
/**
 * Plattformens EGNE nøkler (`PLATFORM_ENV`, innført av denne pakken): de to hemmelige er egne seed-oppføringer UTEN gammel kopi (`legacy_ref` er null; navnet står i `source`), resten er identifikatorer/adresser.
 * Hvert navn i `PLATFORM_ENV` MÅ klassifiseres her: en ny nøkkel feller testen under til noen har tatt stilling til om den er hemmelig.
 */
const OWN_SECRET = ["INFISICAL_PLATFORM_CLIENT_SECRET", "JARVIS_PLATFORM_DB_PASSWORD"];
const OWN_IDENTIFIER = ["INFISICAL_PLATFORM_CLIENT_ID", "INFISICAL_PLATFORM_ENV", "INFISICAL_PLATFORM_PROJECT_ID", "INFISICAL_PLATFORM_URL", "JARVIS_PLATFORM_DB_USER"];
const own = new Set<string>([...OWN_SECRET, ...OWN_IDENTIFIER]);

describe("A: NEVER_IN_RUNTIME er dekket (med eller uten seed)", () => {
  it("hvert navn i NEVER_IN_RUNTIME er enten et av plattformens egne navn (neste test), et legacy_ref i seed-listen ELLER en navngitt utelatelse - aldri begge, aldri verken eller", () => {
    const uncovered = NEVER_IN_RUNTIME.filter((name: string) => !own.has(name) && !legacyNames.has(name) && !excluded.has(name));
    expect(uncovered).toEqual([]);
    const both = NEVER_IN_RUNTIME.filter((name: string) => legacyNames.has(name) && excluded.has(name));
    expect(both).toEqual([]);
  });

  it("plattformens EGNE nøkler (PLATFORM_ENV): alle er klassifisert her og står i NEVER_IN_RUNTIME; hver hemmelig er NØYAKTIG én seed-oppføring i host_env uten gammel kopi; ingen er et legacy_ref eller en utelatelse", () => {
    expect([...own].sort()).toEqual([...PLATFORM_ENV].sort());
    for (const name of PLATFORM_ENV) expect(NEVER_IN_RUNTIME, name).toContain(name);
    for (const name of OWN_SECRET) {
      const specs = PLATFORM_SEED_SPECS.filter((s) => s.source.includes(`(${name})`));
      expect(specs.length, name).toBe(1);
      expect(specs[0]?.legacy_ref, name).toBeNull();
      expect(specs[0]?.storage, name).toBe("host_env");
    }
    for (const name of own) {
      expect(legacyNames.has(name), name).toBe(false);
      expect(excluded.has(name), name).toBe(false);
    }
  });

  it("hver `non_secret`-utelatelse står faktisk i NEVER_IN_RUNTIME (ingen foreldede utelatelser), og hver `tenant_plane`-utelatelse står i CORE_ENV (api/worker leser den)", () => {
    for (const e of SEED_EXCLUSIONS) {
      if (e.kind === "non_secret") expect(NEVER_IN_RUNTIME, e.name).toContain(e.name);
      else expect(CORE_ENV, e.name).toContain(e.name);
    }
  });

  it("legacy_ref-er som står i NEVER_IN_RUNTIME får aldri nå api/worker (de står ikke i noen runtime-liste)", () => {
    for (const name of legacyNames) {
      if (!NEVER_IN_RUNTIME.includes(name)) continue;
      expect(SERVICE_ENV.api, name).not.toContain(name);
      expect(SERVICE_ENV.worker, name).not.toContain(name);
    }
  });
});

describe("B: infra-verktøyenes credentials (INFRA_GATED_TOOL_IDS) og risikoklassen", () => {
  const defs = [...firstWaveTools(), ...cloudControlToolDefinitions()].filter((d) => INFRA_GATED_TOOL_IDS.has(d.tool_id));
  const byRef = new Map<string, { tools: Set<string>; max: number }>();
  for (const d of defs) {
    const e = byRef.get(d.credential_ref) ?? { tools: new Set<string>(), max: 0 };
    e.tools.add(d.tool_id);
    e.max = Math.max(e.max, ORDER[d.capability_class] ?? 0);
    byRef.set(d.credential_ref, e);
  }

  it("probe-grunnlaget: det finnes infra-verktøy med credential_ref (testen er ikke tom)", () => {
    expect(byRef.size).toBeGreaterThanOrEqual(8);
  });

  it("hver infra-verktøy-credential er i seed-listen eller en navngitt utelatelse", () => {
    const uncovered = [...byRef.keys()].filter((ref) => !legacyNames.has(ref) && !excluded.has(ref));
    expect(uncovered).toEqual([]);
  });

  it("seed-klassen er ALDRI svakere enn verktøyets høyeste handlingsklasse (special er den strengeste)", () => {
    for (const spec of PLATFORM_SEED_SPECS) {
      if (spec.legacy_ref === null) continue;
      const tool = byRef.get(spec.legacy_ref);
      if (tool === undefined) continue;
      const seedRank = spec.risk_class === "special" ? 4 : (ORDER[spec.risk_class] ?? 0);
      expect(seedRank, `${spec.slug} (${[...tool.tools].join(",")})`).toBeGreaterThanOrEqual(tool.max);
    }
  });

  it("verktøyene vi forventer er dekket: cloudflare, docker, gce, github, postgres_ops, vercel (infisical og langfuse er tenant-plan-utelatelser)", () => {
    const toolsCovered = new Set<string>();
    for (const [ref, e] of byRef) if (legacyNames.has(ref)) for (const t of e.tools) toolsCovered.add(t);
    for (const t of ["cloudflare", "docker", "gce", "github", "postgres_ops", "vercel"]) expect(toolsCovered.has(t), t).toBe(true);
    for (const t of ["infisical", "langfuse"]) expect(INFRA_GATED_TOOL_IDS.has(t), t).toBe(true);
  });
});

describe("C: isolasjonsgjelden er målt mot manifestet", () => {
  it("legacy_runtime_exposure stemmer for hver oppføring med gammel kopi: api_worker = både api og worker, api = bare api, none = ingen av dem", () => {
    for (const spec of PLATFORM_SEED_SPECS) {
      if (spec.legacy_ref === null) {
        expect(spec.legacy_runtime_exposure, spec.slug).toBe("none");
        continue;
      }
      const inApi = SERVICE_ENV.api.includes(spec.legacy_ref);
      const inWorker = SERVICE_ENV.worker.includes(spec.legacy_ref);
      const measured = inApi && inWorker ? "api_worker" : inApi ? "api" : inWorker ? "worker" : "none";
      expect(spec.legacy_runtime_exposure, `${spec.slug} (${spec.legacy_ref})`).toBe(measured);
    }
  });

  it("de NYE plattformnøklene finnes ikke i noen api/worker-liste (kun i migrate, når wiringen er på plass)", () => {
    for (const name of ["JARVIS_PLATFORM_DB_USER", "JARVIS_PLATFORM_DB_PASSWORD", "INFISICAL_PLATFORM_URL", "INFISICAL_PLATFORM_CLIENT_ID", "INFISICAL_PLATFORM_CLIENT_SECRET", "INFISICAL_PLATFORM_PROJECT_ID", "INFISICAL_PLATFORM_ENV"]) {
      expect(SERVICE_ENV.api, name).not.toContain(name);
      expect(SERVICE_ENV.worker, name).not.toContain(name);
      expect(SERVICE_ENV.voice, name).not.toContain(name);
      expect(SERVICE_ENV.browser, name).not.toContain(name);
    }
  });
});
