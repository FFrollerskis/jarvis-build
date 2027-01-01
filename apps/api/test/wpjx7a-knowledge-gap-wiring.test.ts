import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { SignalDrainProc } from "@jarvis/core";
import type { ToolDefinition } from "@jarvis/tool-gateway";
import {
  createKnowledgeGapPorts, createKnowledgeGaps, parseKnowledgeGapFlag, startKnowledgeGaps, type KnowledgeGapWiringDeps
} from "../src/knowledge-gap-wiring.ts";

/**
 * WP-JX7a kobling (uten database): kun eksakt «on» slår på; AV konstruerer ingenting (ingen port, timer, lytter, rute eller loggline); portene oversetter fakta riktig; og deteksjonen står under nødbremsen mens
 * oppryddingen (som kun snevrer inn) kjører uansett.
 */
afterEach(() => vi.restoreAllMocks());

/** En pool som feller testen ved ethvert oppslag (ingen database får røres). */
const untouchable = new Proxy({}, {
  get: (_target, property) => {
    throw new Error(`databasen skulle ikke røres (${String(property)})`);
  }
}) as unknown as pg.Pool;

const definition = (tool_id: string, action: string): ToolDefinition => ({ tool_id, action, capability_class: "A" }) as unknown as ToolDefinition;
const gateway = { get: (toolId: string, action: string): ToolDefinition | undefined => (toolId === "ukjent" ? undefined : definition(toolId, action)) };
const braked = { isActiveDurable: async (): Promise<boolean> => true };
const free = { isActiveDurable: async (): Promise<boolean> => false };

const deps = (env: Record<string, string | undefined>, overrides: Partial<KnowledgeGapWiringDeps> = {}): KnowledgeGapWiringDeps => ({
  pool: untouchable, env, gateway, killSwitch: free, tenantId: "tenant-x", ownerPersonId: "person-x", ...overrides
});

describe("WP-JX7a flagg", () => {
  it("kun eksakt «on» slår på", () => {
    expect(parseKnowledgeGapFlag({ JARVIS_KNOWLEDGE_GAP: "on" })).toBe(true);
    for (const value of [undefined, "", "ON", "On", " on", "on ", "true", "1", "yes", "off", "enforce"]) {
      expect(parseKnowledgeGapFlag({ JARVIS_KNOWLEDGE_GAP: value }), String(value)).toBe(false);
    }
  });

  it("AV: ingenting konstrueres, ingen timer, ingen loggline, ingen database", () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    const logged: unknown[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => { logged.push(line); });
    for (const env of [{}, { JARVIS_KNOWLEDGE_GAP: "off" }, { JARVIS_KNOWLEDGE_GAP: "true" }]) {
      expect(createKnowledgeGaps(deps(env))).toBeUndefined();
      expect(startKnowledgeGaps(deps(env))).toBeUndefined();
    }
    expect(timers).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
  });
});

describe("WP-JX7a porter", () => {
  const ports = createKnowledgeGapPorts(gateway);

  it("finansverktøy er SECRET_RESTRICTED, ukjent verktøy er ukjent", () => {
    expect(ports.toolSensitivity("finance_ledger", "list")).toBe("SECRET_RESTRICTED");
    expect(ports.toolSensitivity("ukjent", "list")).toBeUndefined();
    expect(ports.toolSensitivity("executive", "get_connector_status")).not.toBeUndefined();
  });

  it("jobbsensitiviteten utledes av kontrakten; slettet eller uleselig kontrakt gir ukjent", () => {
    expect(ports.taskSensitivity({ goal: "syntetisk", allowed_memory_spaces: ["business"], input: { data: {} } })).toBe("BUSINESS_CONFIDENTIAL");
    // En kontrakt uten `input.data` er uleselig og gir ukjent (detektoren behandler det som strengeste nivå), ikke et lavt nivå.
    expect(ports.taskSensitivity({ goal: "syntetisk", allowed_memory_spaces: ["business"] })).toBeUndefined();
    expect(ports.taskSensitivity({ erased: true })).toBeUndefined();
    expect(ports.taskSensitivity(null)).toBeUndefined();
  });

  it("områdegulvet følger modellgatewayen", () => {
    expect(ports.spaceSensitivity("business")).toBe("BUSINESS_CONFIDENTIAL");
    expect(ports.spaceSensitivity("personal")).toBe("PRIVATE");
  });
});

describe("WP-JX7a nødbremsen", () => {
  const counting = () => {
    let connects = 0;
    const pool = { connect: async () => { connects += 1; throw new Error("ingen database i denne testen"); } } as unknown as pg.Pool;
    return { pool, connects: () => connects };
  };

  it("deteksjonen står under bremsen; oppryddingen (kun innsnevrende) kjører uansett", async () => {
    const { pool, connects } = counting();
    const lines: Array<Record<string, unknown>> = [];
    vi.spyOn(console, "log").mockImplementation((line) => { lines.push(JSON.parse(String(line)) as Record<string, unknown>); });
    const gaps = createKnowledgeGaps(deps({ JARVIS_KNOWLEDGE_GAP: "on" }, { pool, killSwitch: braked, log: (line) => lines.push(line) }))!;
    await gaps.detector.tick();
    expect(connects()).toBe(0);
    expect(lines.filter((l) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === "knowledge-gap-detect")).toHaveLength(1);
    await gaps.sweeper.tick();
    expect(connects()).toBe(1);
    expect(lines.some((l) => l["msg"] === "knowledge_gap_sweep_failed")).toBe(true);
    await gaps.stop();
  });

  it("SIGTERM tømmer løkkene (ingen ny runde etterpå) før signalet sendes videre", async () => {
    const { pool, connects } = counting();
    const handlers = new Map<string, () => void>();
    const kills: string[] = [];
    const proc = {
      pid: 4242,
      once: (signal: string, handler: () => void) => { handlers.set(signal, handler); return proc; },
      off: (signal: string) => { handlers.delete(signal); return proc; },
      kill: (_pid: number, signal: string) => { kills.push(signal); return true; },
      exit: () => undefined
    } as unknown as SignalDrainProc;
    const gaps = createKnowledgeGaps(deps({ JARVIS_KNOWLEDGE_GAP: "on" }, { pool, killSwitch: free, log: () => undefined, proc }))!;
    gaps.start();
    await vi.waitFor(() => expect(connects()).toBe(2));
    handlers.get("SIGTERM")!();
    await vi.waitFor(() => expect(kills).toEqual(["SIGTERM"]));
    await gaps.detector.tick();
    await gaps.sweeper.tick();
    expect(connects()).toBe(2);
  });

  it("uten brems kjører deteksjonen, og en feil logges uten å velte prosessen", async () => {
    const { pool, connects } = counting();
    const lines: Array<Record<string, unknown>> = [];
    const gaps = createKnowledgeGaps(deps({ JARVIS_KNOWLEDGE_GAP: "on" }, { pool, killSwitch: free, log: (line) => lines.push(line) }))!;
    await gaps.detector.tick();
    expect(connects()).toBe(1);
    expect(lines.some((l) => l["msg"] === "knowledge_gap_detection_failed")).toBe(true);
    await gaps.stop();
    await gaps.detector.tick();
    expect(connects()).toBe(1);
  });
});
