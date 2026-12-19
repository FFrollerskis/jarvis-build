import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyStepUpBindingGate } from "@jarvis/contracts";
import { SituationSignalsTransport, situationSignalsToolDefinitions } from "@jarvis/situations";
import { OWNER_UI_SURFACE_IDS } from "../src/owner-ui/contract.ts";
import { createOwnerUiWiring } from "../src/owner-ui/wiring.ts";

/**
 * WP-UI1 (UI1a): koblingen. ALT er AV som standard (byte-identisk med main); flaggene er bundet til step-up-kanalbindingen (gruppen `owner_ui`), så `JARVIS_OWNER_UI=on` uten `enforce` har INGEN effekt; wiringen leser aldri `process.env`;
 * `main.ts` har ÉN kobling og gir den `stepUpGate.env`. En flate på listen uten monterte domeneruter meldes som `domain_disabled`, aldri som en handling som svarer 404.
 */
const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const tools = (feedback: boolean) => situationSignalsToolDefinitions(new SituationSignalsTransport({} as never), { feedback });
const ON = { JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: "situations" };
const situations = (feedback = true) => ({ tools: tools(feedback), feedback });

describe("createOwnerUiWiring: flagg AV gir ingenting", () => {
  it("usatt, `off` og tom: `api` er null (siden og ruten finnes ikke) og det logges ingenting", () => {
    for (const env of [{}, { JARVIS_OWNER_UI: "off" }, { JARVIS_OWNER_UI: "" }, { JARVIS_OWNER_UI_SURFACES: "situations" }]) {
      expect(createOwnerUiWiring({ env, situations: situations() }), JSON.stringify(env)).toEqual({ state: "off", api: null, log: null });
    }
  });

  it("en ikke-tom verdi som ikke er `on`/`off` er AV, men meldes (`invalid_flag`); aldri en stille aktivering", () => {
    for (const value of ["ON", "true", "1", " on "]) {
      const wiring = createOwnerUiWiring({ env: { JARVIS_OWNER_UI: value, JARVIS_OWNER_UI_SURFACES: "situations" }, situations: situations() });
      expect(wiring.state).toBe("invalid_flag");
      expect(wiring.api).toBeNull();
      expect(wiring.log).toMatchObject({ msg: "owner_ui_invalid_flag", flag: "JARVIS_OWNER_UI" });
    }
  });
});

describe("createOwnerUiWiring: flagg PÅ", () => {
  it("PÅ + `situations` + monterte ruter: flaten står i katalogen og oppstartsloggen navngir den", () => {
    const wiring = createOwnerUiWiring({ env: ON, situations: situations() });
    expect(wiring.state).toBe("on");
    expect(wiring.api?.surfaces.map((s) => s.id)).toEqual(["situations"]);
    expect(wiring.api?.inactive).toEqual([]);
    expect(wiring.log).toMatchObject({ msg: "owner_ui", surfaces: ["situations"], inactive: [] });
    expect(wiring.log).not.toHaveProperty("note");
  });

  it("PÅ + tom flateliste: api finnes, men uten flater («ingen flater aktivert» i siden), og loggen sier det", () => {
    const wiring = createOwnerUiWiring({ env: { JARVIS_OWNER_UI: "on" }, situations: situations() });
    expect(wiring.state).toBe("on");
    expect(wiring.api).toEqual({ surfaces: [], inactive: [] });
    expect(wiring.log).toMatchObject({ msg: "owner_ui", surfaces: [], note: expect.stringContaining("ingen flater aktivert") });
  });

  it("PÅ + flate på listen, men domeneruter ikke montert: `inactive: domain_disabled`, ingen handlinger", () => {
    const wiring = createOwnerUiWiring({ env: ON, situations: null });
    expect(wiring.api).toEqual({ surfaces: [], inactive: [{ id: "situations", reason: "domain_disabled" }] });
    expect(wiring.log).toMatchObject({ inactive: [{ id: "situations", reason: "domain_disabled" }] });
  });

  it("en flate som ikke lar seg bygge (verktøydefinisjon mangler) vises ikke og meldes `catalog_build_failed`: aldri en halvferdig flate", () => {
    const wiring = createOwnerUiWiring({ env: ON, situations: { tools: [], feedback: true } });
    expect(wiring.api).toEqual({ surfaces: [], inactive: [{ id: "situations", reason: "catalog_build_failed" }] });
    expect(wiring.log).toMatchObject({ build_failed: [{ id: "situations", error: expect.any(String) }] });
  });

  it("ukjente id-er på listen ignoreres og meldes i oppstartsloggen (ikke i katalogen)", () => {
    const wiring = createOwnerUiWiring({ env: { ...ON, JARVIS_OWNER_UI_SURFACES: "situations,finans,*" }, situations: situations() });
    expect(wiring.api?.surfaces.map((s) => s.id)).toEqual(["situations"]);
    expect(wiring.log).toMatchObject({ unknown_surface_ids: ["finans", "*"], flag: "JARVIS_OWNER_UI_SURFACES" });
  });

  it("hver flate-id i kontrakten har en bygger (en id uten gren ville gitt en tom, stille flate)", () => {
    for (const id of OWNER_UI_SURFACE_IDS) {
      const wiring = createOwnerUiWiring({ env: { JARVIS_OWNER_UI: "on", JARVIS_OWNER_UI_SURFACES: id }, situations: situations() });
      expect([...(wiring.api?.surfaces ?? []).map((s) => s.id), ...(wiring.api?.inactive ?? []).map((i) => i.id)], id).toEqual([id]);
    }
  });
});

describe("step-up-bindingen: gruppen `owner_ui` (begge flagg har INGEN effekt uten `enforce`)", () => {
  it("observe (standard) og usatt modus fjerner begge flagg fra miljøet wiringen leser, og meldes som blokkert", () => {
    for (const mode of [undefined, "observe", "ukjent"]) {
      const gate = applyStepUpBindingGate({ ...ON, ...(mode !== undefined ? { JARVIS_STEPUP_CHANNEL_BINDING: mode } : {}) });
      expect(gate.env["JARVIS_OWNER_UI"], String(mode)).toBeUndefined();
      expect(gate.env["JARVIS_OWNER_UI_SURFACES"], String(mode)).toBeUndefined();
      expect(gate.blocked.filter((b) => b.group === "owner_ui").map((b) => b.flag).sort(), String(mode)).toEqual(["JARVIS_OWNER_UI", "JARVIS_OWNER_UI_SURFACES"]);
      expect(createOwnerUiWiring({ env: gate.env, situations: situations() }).api, String(mode)).toBeNull();
    }
  });

  it("enforce slipper flaggene gjennom: flaten monteres", () => {
    const gate = applyStepUpBindingGate({ ...ON, JARVIS_STEPUP_CHANNEL_BINDING: "enforce" });
    expect(gate.blocked).toEqual([]);
    expect(createOwnerUiWiring({ env: gate.env, situations: situations() }).api?.surfaces.map((s) => s.id)).toEqual(["situations"]);
  });
});

describe("kilden: main.ts har ÉN kobling og gir den det rensede miljøet", () => {
  const main = read("../src/main.ts");
  const call = /createOwnerUiWiring\(\{[^\n]*\}\);/.exec(main)?.[0] ?? "";

  it("nøyaktig ett kall til createOwnerUiWiring, med `env: stepUpGate.env` (aldri process.env), og `deps.ownerUi` settes kun når api finnes", () => {
    expect(main.match(/createOwnerUiWiring\(/g)).toHaveLength(1);
    expect(call).toContain("env: stepUpGate.env");
    expect(call).not.toContain("process.env");
    expect(main).toContain("...(ownerUi.api !== null ? { ownerUi: ownerUi.api } : {})");
    expect(main).toContain("situations: situationSignals.api !== null ? { tools: situationSignals.tools, feedback: situationSignals.api.feedback !== undefined } : null");
  });

  it("wiringen, flaggene og katalogen leser aldri prosessmiljøet, og ruten leser aldri flagg", () => {
    for (const file of ["wiring.ts", "flags.ts", "catalog.ts", "routes.ts", "contract.ts", "surfaces/situations.ts"]) {
      const source = read(`../src/owner-ui/${file}`);
      expect(source.includes("process.env"), file).toBe(false);
      expect(/\bprocess\b/.test(source), file).toBe(false);
    }
  });

  it("server.ts har eier-flaten bak `deps.ownerUi`: siden (GET) og katalogruten (POST) finnes ikke uten", () => {
    const server = read("../src/server.ts");
    expect(server.includes('if (deps?.ownerUi !== undefined && req.method === "GET" && url.pathname === "/owner")')).toBe(true);
    expect(server.includes('if (deps.ownerUi !== undefined && req.method === "POST" && url.pathname === "/owner/surfaces")')).toBe(true);
    expect(server.match(/"\/owner\/surfaces"/g)).toHaveLength(1);
    expect(server.match(/WEB_OWNER/g)).toHaveLength(2);
  });

  it("begge flagg står i service-env, compose og .env.example, og ingen av dem er satt som standard", () => {
    const serviceEnv = read("../../../infra/local/service-env.mjs");
    const compose = read("../../../infra/local/docker-compose.yml");
    const example = read("../../../.env.example");
    for (const name of ["JARVIS_OWNER_UI", "JARVIS_OWNER_UI_SURFACES"]) {
      expect(serviceEnv, name).toContain(`"${name}"`);
      expect(compose, name).toContain(`${name}: "\${${name}:-}"`);
      expect(example, name).toMatch(new RegExp(`^#?\\s*${name}=`, "m"));
      expect(example, name).not.toMatch(new RegExp(`^${name}=\\S`, "m"));
    }
  });
});
