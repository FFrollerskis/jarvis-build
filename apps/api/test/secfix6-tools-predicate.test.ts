import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext, JobContract, JsonValue } from "@jarvis/contracts";
import { MemoryTraceSink, ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { TaskService, type ClaimedTask, type JobContext } from "@jarvis/tasks";
import type { MeshToolMapping } from "@jarvis/tool-gateway";
import { ExecutiveToolsDeniedError, executiveHandler } from "../src/executive.ts";
import { taskContractExternalEffect, type ToolRegistryView } from "../src/task-effect.ts";

/**
 * WP-SECFIX6 (R4): «verktøyjobb» er ÉTT predikat i tre lag, og det er sannhetsverdien til `input.data.tools`:
 *  1. porten på `/tasks/submit` (`taskContractExternalEffect`): `null` = ingen eier-/step-up-port, ellers en effekt;
 *  2. innsendingen (`TaskService.submit`): en verktøyjobb MÅ ha en allowlist (`job_tools_require_allowlist`) og kan ikke være ubetrodd;
 *  3. kjøretiden (`executiveHandler`, `if (input.tools && opts.tools)`): slår verktøyløkka på.
 * Leser ett lag `=== true` mens et annet leser sannhetsverdi, går en sann, ikke-boolsk verdi forbi porten og inn i løkka. Denne testen kjører SAMME verdisett gjennom alle tre og krever lik avgjørelse.
 *
 * Hvordan kjøretidens predikat nås uten å starte løkka: handleren sjekker allowlisten FØRST etter predikatet. Med en TOM allowlist og `opts.tools` satt kaster en sann verdi `ExecutiveToolsDeniedError("job_tools_require_allowlist")`
 * før noe verktøy eller modell berøres, mens en usann verdi går den vanlige prompt-veien (modellen svarer, ingen verktøy). Beviset er dermed atferd i den ekte handleren, ikke en kildepinne.
 */

/** Verdier kjøretiden tolker som «verktøy PÅ» (JavaScript-sannhet): også tekst som ser usann ut («false», «0»), tomme beholdere og negative tall. */
const ENABLED: readonly unknown[] = [true, 1, -1, 0.5, "true", "false", "0", "yes", " ", {}, [], [1], { a: 1 }];
/** Verdier kjøretiden tolker som «verktøy AV». `undefined` = nøkkelen er utelatt. */
const DISABLED: readonly unknown[] = [false, 0, "", null, undefined];

const label = (value: unknown): string => (value === undefined ? "utelatt" : JSON.stringify(value));
const dataWith = (value: unknown): Record<string, JsonValue> => ({ prompt: "hva skjer?", purpose: "BACKGROUND", ...(value === undefined ? {} : { tools: value as JsonValue }) });

const TENANT = "tenant-sf6-predicate";
const PERSON = "person-sf6-predicate";

const contractWith = (value: unknown, allowedTools: string[], trust: "internal" | "untrusted" = "internal"): JobContract => ({
  task_id: `task-sf6-predicate-${Math.random().toString(36).slice(2, 10)}`, owner_person_id: PERSON, tenant_id: TENANT, goal: "mål", acceptance_criteria: ["ok"],
  input: { data: dataWith(value), trust_level: trust, provenance: "test" }, allowed_tools: allowedTools, allowed_memory_spaces: ["personal"], allowed_network_targets: [],
  agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
});

// ---- lag 1: porten --------------------------------------------------------------------------------------------------------------------------------------------------------------

const REGISTRY = { list: () => [{ tool_id: "github", action: "create_pr", capability_class: "C" as const }, { tool_id: "memory", action: "search", capability_class: "A" as const }] };
/** `true` når porten sier at kontrakten har en ekstern effekt (eier + step-up kreves). Allowlisten er skrivende og kjent i registeret: en verktøyjobb gir `tools_write`. */
const gateTreatsAsToolsJob = (value: unknown): boolean => taskContractExternalEffect(contractWith(value, ["github.create_pr"]), REGISTRY) !== null;

// ---- lag 2: innsendingen --------------------------------------------------------------------------------------------------------------------------------------------------------

const identity: IdentityContext = { person_id: PERSON, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-sf6-predicate", device_id: "dev-sf6", channel: "web", auth_strength: "signed" };
/** `true` når `TaskService.submit` behandler kontrakten som en verktøyjobb: en TOM allowlist avvises med `job_tools_require_allowlist` før policyen og uten at noe køes. */
async function submitTreatsAsToolsJob(value: unknown): Promise<boolean> {
  const run = async (): Promise<{ rows: never[]; rowCount: number }> => ({ rows: [], rowCount: 0 });
  const client = { query: vi.fn(run), release: vi.fn() };
  const pool = { connect: vi.fn(async () => client), query: vi.fn(run) };
  const queue = { enqueue: vi.fn(async () => undefined), get: vi.fn(async () => null) };
  const policy = { authorize: vi.fn(async () => ({ decision: "ALLOW" as const, reason: "ok" })) };
  const service = new TaskService(pool as never, queue as never, policy as never);
  const result = await service.submit(identity, contractWith(value, []));
  if (result.ok) {
    expect(queue.enqueue, `submit godtok tools=${label(value)}: kontrakten skal være køet`).toHaveBeenCalledTimes(1);
    return false;
  }
  expect(result.reason, `tools=${label(value)}`).toBe("job_tools_require_allowlist");
  expect(queue.enqueue, `tools=${label(value)}`).not.toHaveBeenCalled();
  expect(policy.authorize, `tools=${label(value)}`).not.toHaveBeenCalled();
  return true;
}

// ---- lag 3: kjøretiden ----------------------------------------------------------------------------------------------------------------------------------------------------------

function fakePool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}
const TOOLS: MeshToolMapping[] = [
  { def: { name: "read_calendar_today", description: "Les kalender", input_schema: { type: "object", properties: {}, required: [], additionalProperties: false } }, tool_id: "calendar", action: "read_events" } as unknown as MeshToolMapping
];
const noExecutor: ToolExecutor = { execute: async () => { throw new Error("verktøyutføreren skal aldri nås i denne testen"); } };
const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };
/** `true` når kjøretiden går inn i verktøygrenen: en TOM allowlist gir `job_tools_require_allowlist`. Ellers går handleren prompt-veien og modellen svarer (ScriptedAdapter), uten verktøy. */
async function runtimeEntersToolsBranch(value: unknown): Promise<boolean> {
  const adapter = new ScriptedAdapter(() => "svar uten verktøy", () => []);
  const gateway = new ModelGateway({ pool: fakePool(), trace: new MemoryTraceSink(), providers: [adapter] });
  const handler = executiveHandler({ gateway, tools: { all: TOOLS, executorFor: () => noExecutor } });
  const task: ClaimedTask = { task_id: "task-sf6-predicate", tenant_id: TENANT, contract: contractWith(value, []), attempts: 1, checkpoint: null };
  try {
    const result = await handler(task, ctx);
    expect(result["text"], `tools=${label(value)}: prompt-veien skal gi et modellsvar`).toBe("svar uten verktøy");
    return false;
  } catch (error) {
    if (error instanceof ExecutiveToolsDeniedError && error.reason === "job_tools_require_allowlist") return true;
    throw error;
  }
}

describe("R4: «verktøyjobb» er det samme predikatet i porten, i TaskService.submit og i kjøretiden", () => {
  it("verdisettet er delt riktig: ENABLED er nøyaktig JavaScript-sannhet og DISABLED nøyaktig usannhet (ellers måler testen feil ting)", () => {
    for (const value of ENABLED) expect(Boolean(value), label(value)).toBe(true);
    for (const value of DISABLED) expect(Boolean(value), label(value)).toBe(false);
  });

  it("hver verdi gir samme avgjørelse i alle tre lag, og avgjørelsen er sannhetsverdien", async () => {
    const table: Array<{ tools: string; gate: boolean; submit: boolean; runtime: boolean }> = [];
    for (const value of [...ENABLED, ...DISABLED]) {
      table.push({ tools: label(value), gate: gateTreatsAsToolsJob(value), submit: await submitTreatsAsToolsJob(value), runtime: await runtimeEntersToolsBranch(value) });
    }
    const expected = [...ENABLED, ...DISABLED].map((value) => ({ tools: label(value), gate: Boolean(value), submit: Boolean(value), runtime: Boolean(value) }));
    expect(table).toEqual(expected);
  });

  it("en sann verdi med en allowlist porten ikke kan bevise som ren lesing er en effekt (feiler lukket): ukjent verktøy og manglende register; ren lesing og usann verdi gir ingen port", () => {
    for (const value of ENABLED) {
      expect(taskContractExternalEffect(contractWith(value, ["ukjent_verktoy"]), REGISTRY), `ukjent verktøy / tools=${label(value)}`).toBe("tools_unverified");
      expect(taskContractExternalEffect(contractWith(value, ["memory.search"]), undefined), `uten register / tools=${label(value)}`).toBe("tools_unverified");
      expect(taskContractExternalEffect(contractWith(value, ["memory.search"]), REGISTRY), `ren lesing / tools=${label(value)}`).toBeNull();
    }
    for (const value of DISABLED) expect(taskContractExternalEffect(contractWith(value, ["ukjent_verktoy"]), REGISTRY), `tools=${label(value)}`).toBeNull();
  });
});

describe("R4: porten feiler lukket når verktøyregisteret ikke kan leses som en liste", () => {
  // Et register porten ikke får lest som en liste kan ikke bevise at en allowlist er ren lesing. Da er svaret det samme som for et ukjent verktøy (`tools_unverified`), aldri `null` og aldri en uhåndtert feil.
  const BROKEN_REGISTRIES: ReadonlyArray<{ name: string; registry: ToolRegistryView }> = [
    { name: "list() kaster", registry: { list: () => { throw new Error("register utilgjengelig"); } } },
    { name: "undefined", registry: { list: () => undefined } },
    { name: "null", registry: { list: () => null } },
    { name: "tomt objekt", registry: { list: () => ({}) } },
    { name: "tekst", registry: { list: () => "memory.search" } },
    { name: "tall", registry: { list: () => 42 } },
    { name: "objekt med en egen filter()", registry: { list: () => ({ filter: () => [] }) } }
  ].map(({ name, registry }) => ({ name, registry: registry as unknown as ToolRegistryView }));

  it("et verktøyregister som kaster, eller ikke gir en liste, gir tools_unverified selv for en allowlist som ellers er ren lesing", () => {
    expect(taskContractExternalEffect(contractWith(true, ["memory.search"]), REGISTRY), "kontroll: et friskt register beviser ren lesing").toBeNull();
    for (const { name, registry } of BROKEN_REGISTRIES) {
      expect(taskContractExternalEffect(contractWith(true, ["memory.search"]), registry), name).toBe("tools_unverified");
      expect(taskContractExternalEffect(contractWith(1, ["memory.search", "github.create_pr"]), registry), `${name} / tools=1`).toBe("tools_unverified");
    }
  });

  it("registeret leses bare når kontrakten er en verktøyjobb med en allowlist: usann `tools` og tom allowlist gir null uten at registeret røres", () => {
    for (const { name, registry } of BROKEN_REGISTRIES) {
      const list = vi.spyOn(registry, "list");
      expect(taskContractExternalEffect(contractWith(false, ["memory.search"]), registry), `${name} / tools=false`).toBeNull();
      expect(taskContractExternalEffect(contractWith(true, []), registry), `${name} / tom allowlist`).toBeNull();
      expect(list, name).not.toHaveBeenCalled();
    }
  });
});
