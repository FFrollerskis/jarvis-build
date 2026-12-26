import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, type ErasureMark } from "@jarvis/core";
import { MemoryTraceSink, type ModelGateway } from "@jarvis/model-gateway";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { ConversationEngine, type ConversationDeps } from "../src/conversation.ts";
import { createMemoryIngest } from "../src/memory-ingest.ts";

/**
 * Slettemerket tas når turen starter (før modellkallet) og følger skrivingen til minnet: en sletting som fullføres underveis gjør at ingenting fra turen lagres (skriveren kontrollerer merket, se `erasure-fence.ts`).
 */
const identity: IdentityContext = { person_id: "person-1", tenant_id: "tenant-1", memory_space_id: "personal", session_id: "session-1", device_id: "dev-1", channel: "web", auth_strength: "active" };
const mark: ErasureMark = { person_id: "person-1", completed: 4 };

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function engineWith(memory: ConversationDeps["memory"], onModel: () => void = () => undefined): ConversationEngine {
  const client = { query: async (sql: string) => ({ rows: [], rowCount: typeof sql === "string" && sql.includes("SET turn_restricted") ? 1 : 0 }), release: () => undefined };
  const pool = { connect: async () => client } as unknown as pg.Pool;
  const gateway = { complete: async () => { onModel(); return { text: "svar", usage: { input_tokens: 1, output_tokens: 1 }, provider: "scripted", model: "scripted-1" }; } } as unknown as ModelGateway;
  return new ConversationEngine({ messages: new MessageStore(pool), context: new ContextBuilder(pool), gateway, tasks: {} as TaskService, worker: {} as InProcessWorker, trace: new MemoryTraceSink(), ...(memory ? { memory } : {}) });
}

describe("slettemerket i samtaleturen", () => {
  it("leses før modellkallet og gis til skrivingen av turens minne", async () => {
    const order: string[] = [];
    const ingest = vi.fn(async () => undefined);
    const engine = engineWith({ contextFor: async () => "", erasureMark: async () => { order.push("merke"); return mark; }, ingest }, () => order.push("modell"));
    await engine.handle(identity, "Jeg bruker alltid sykkel til jobben om sommeren.");
    await flush();
    expect(order).toEqual(["merke", "modell"]);
    expect(ingest).toHaveBeenCalledWith(identity, expect.any(String), expect.objectContaining({ erasure_mark: mark }));
  });

  it("kan merket ikke leses, læres ingenting av turen, og svaret er uendret", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ingest = vi.fn(async () => undefined);
    const engine = engineWith({ contextFor: async () => "", erasureMark: async () => { throw new Error("merke_utilgjengelig"); }, ingest });
    expect((await engine.handle(identity, "Jeg bruker alltid sykkel til jobben om sommeren.")).reply).toBe("svar");
    await flush();
    expect(ingest).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("skriveveien gir merket videre til minneskriveren, og produktet kobler begge", async () => {
    const ingestText = vi.fn(async () => []);
    await createMemoryIngest({ ingestText })(identity, "Jeg bruker alltid sykkel til jobben.", { erasure_mark: mark });
    expect(ingestText).toHaveBeenCalledWith(identity, expect.anything(), expect.any(String), expect.objectContaining({ erasure_mark: mark }));
    const main = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
    expect(main).toContain("erasureMark: (identity) => memoryWriter.erasureMark(identity)");
  });
});
