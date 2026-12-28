import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PRICING } from "@jarvis/model-gateway";
import { applyIdempotencyDecisions, buildToolManifest, FORBIDDEN_MODEL_TOOL_IDS, inferEffect, isJarvisCoreNamespace, OWNER_ONLY_NAMESPACES } from "@jarvis/tool-gateway";
import { EVAL_ACTIONS, EVAL_MUTATE_ACTIONS, EVAL_QUERY_ACTIONS, EvalLabTransport, evalLabToolDefinitions } from "../src/eval-lab.ts";
import { evalLabWiringOrExit, evalRunsProblems } from "../src/eval-lab-wiring.ts";
import { EVAL_ROUTE_MUTATE_ACTIONS, EVAL_ROUTE_QUERY_ACTIONS } from "../src/server.ts";
import { productionDefinitions } from "./support/production-registry.ts";

/**
 * WP-EV4: KOBLINGEN er flagget og er minst mulig. Rene vakter (ingen database):
 *  - flaggleseren: kun usatt/tom/`off` er AV og kun eksakt `on` er PÅ; alt annet nekter oppstart uten å gjengi verdien;
 *  - rutenes allowlister er nøyaktig verktøyets handlinger, og alt som ikke er klasse A står i skriveruten;
 *  - verktøyet er eierens, står på ingen modellflate, og hver skrivehandling krever signert eier-økt;
 *  - `main.ts` gir verktøyene og rutene bare når koblingen er på.
 * Kjøretidsbeviset (ekte Postgres, hele kjeden gjennom HTTP, gateway og ModelGateway) er `wpev4-eval-flow-db.test.ts`.
 */
const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

const wiringDeps = {
  pool: {} as never,
  models: {} as never,
  pricing: DEFAULT_PRICING,
  owner: { person_id: "eier", tenant_ids: ["t"] },
  braked: async () => false,
  frozen: async () => false
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("flagget JARVIS_EV_EVAL_RUNS", () => {
  it("usatt, tom streng og `off` er AV og `on` er PÅ, uten problemer", () => {
    for (const env of [{}, { JARVIS_EV_EVAL_RUNS: "" }, { JARVIS_EV_EVAL_RUNS: "off" }, { JARVIS_EV_EVAL_RUNS: "on" }]) expect(evalRunsProblems(env), JSON.stringify(env)).toEqual([]);
  });

  it.each(["On", "ON", "true", "1", " on", "on ", "enabled", "Off", "false", "0"])("ukjent verdi %j er et problem (aldri stille AV eller PÅ)", (value) => {
    expect(evalRunsProblems({ JARVIS_EV_EVAL_RUNS: value })).toEqual(["ev4_eval_flag_invalid"]);
  });

  it("AV (usatt, tom, `off`): ingen verktøy, ingen tjeneste (avhengighetene røres aldri)", () => {
    const untouchable = new Proxy({}, { get: () => { throw new Error("avhengighet brukt med flagget AV"); } });
    for (const env of [{}, { JARVIS_EV_EVAL_RUNS: "" }, { JARVIS_EV_EVAL_RUNS: "off" }]) {
      const wiring = evalLabWiringOrExit(env, { pool: untouchable as never, models: untouchable as never, pricing: untouchable as never, owner: untouchable as never, braked: async () => false, frozen: async () => false });
      expect(wiring).toEqual({ on: false, tools: [] });
    }
  });

  it("PÅ: alle handlingene registreres", () => {
    const wiring = evalLabWiringOrExit({ JARVIS_EV_EVAL_RUNS: "on" }, wiringDeps);
    expect(wiring.on).toBe(true);
    expect(wiring.tools.map((t) => t.action).sort()).toEqual(Object.keys(EVAL_ACTIONS).sort());
    expect(wiring.tools.every((t) => t.tool_id === "eval_lab")).toBe(true);
  });

  it("en ugyldig verdi avslutter prosessen (kode 1) med en fast kode, aldri med verdien", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit:${code}`); }) as never);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => evalLabWiringOrExit({ JARVIS_EV_EVAL_RUNS: "hemmelig-verdi-123" }, wiringDeps)).toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    const printed = errors.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("ev4_eval_flag_invalid");
    expect(printed).not.toContain("hemmelig-verdi-123");
  });
});

describe("flaten", () => {
  const definitions = evalLabToolDefinitions(new EvalLabTransport({} as never, { person_id: "eier", tenant_ids: ["t"] }));
  const sorted = (list: readonly string[]): string[] => [...list].sort();

  it("rutenes allowlister er nøyaktig verktøyets handlinger (lesing = klasse A, resten i skriveruten)", () => {
    expect(sorted(EVAL_ROUTE_QUERY_ACTIONS)).toEqual(sorted(EVAL_QUERY_ACTIONS));
    expect(sorted(EVAL_ROUTE_MUTATE_ACTIONS)).toEqual(sorted(EVAL_MUTATE_ACTIONS));
    expect(EVAL_ROUTE_QUERY_ACTIONS.filter((a) => EVAL_ROUTE_MUTATE_ACTIONS.includes(a))).toEqual([]);
    for (const d of definitions) expect(EVAL_ROUTE_QUERY_ACTIONS.includes(d.action), d.action).toBe(d.capability_class === "A");
  });

  it("hver definisjon er eierens; alt som skriver krever signert eier-økt; svar med oppgavetekst eller modellsvar er ubetrodd", () => {
    expect(definitions.length).toBe(17);
    for (const d of definitions) {
      expect(d.owner_only, d.action).toBe(true);
      expect(d.step_up_required === true, d.action).toBe(d.capability_class !== "A");
      expect(inferEffect(d.tool_id, d.action), d.action).toBe(d.capability_class === "A" ? "read" : "write");
    }
    expect(sorted(definitions.filter((d) => d.output_trust === "untrusted").map((d) => d.action))).toEqual(["get_comparison", "get_suite", "open_comparison", "reveal_outputs"]);
    expect(definitions.find((d) => d.action === "set_budget")?.capability_class).toBe("C");
  });

  it("ingen skrivehandling krever idempotensnøkkel (eierens rute sender ingen; tjenesten dedupliserer selv)", () => {
    for (const d of applyIdempotencyDecisions(definitions)) expect(d.idempotency, d.action).not.toBe("required");
  });

  it("verktøyet er Jarvis-eid og eier-eksklusivt: aldri på en modellflate, og manifestet gir ingen flate", () => {
    expect(isJarvisCoreNamespace("eval_lab")).toBe(true);
    expect(OWNER_ONLY_NAMESPACES.has("eval_lab")).toBe(true);
    expect(FORBIDDEN_MODEL_TOOL_IDS).toContain("eval_lab");
    const manifest = buildToolManifest(productionDefinitions());
    const entries = [...manifest.values()].filter((e) => e.tool_id === "eval_lab");
    expect(entries.length).toBe(17);
    for (const e of entries) expect(e.surfaces, e.key).toEqual([]);
  });
});

describe("main.ts gir verktøy og ruter bare gjennom koblingen", () => {
  const main = read("apps/api/src/main.ts");

  it("verktøyene spres fra koblingen og rutene gis kun når den er på", () => {
    expect(main).toContain("...evalLab.tools,");
    expect(main).toContain("...(evalLab.on ? { evalLab: { gateway: toolGateway } } : {}),");
    expect(main.match(/evalLabWiringOrExit\(/g)).toHaveLength(1);
  });

  it("flagget leses kun i koblingen, og workeren kjenner verken flagget, koblingen eller pakken", () => {
    const readsFlag = /(\.|\[["'])JARVIS_EV_EVAL_RUNS\b|EVAL_RUNS_FLAG\]/;
    for (const file of ["apps/api/src/main.ts", "apps/api/src/server.ts", "apps/api/src/eval-lab.ts", "apps/api/src/worker-main.ts"]) expect(read(file), file).not.toMatch(readsFlag);
    expect(read("apps/api/src/eval-lab-wiring.ts")).toMatch(readsFlag);
    const worker = read("apps/api/src/worker-main.ts");
    expect(worker).not.toContain("JARVIS_EV_EVAL_RUNS");
    expect(worker).not.toContain("eval-lab");
  });
});
