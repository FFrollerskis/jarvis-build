import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { PgKnowledgeSyncStateStore, knowledgeSyncStateFromEnv } from "@jarvis/knowledge";

/**
 * WP-UA2a pkt 7: `worker-main.ts` er et top-level side-effekt-skript og kan ikke importeres i en test (samme presedens som `worker-knowledge-ingest-wiring.test.ts` og `wpd1-knowledge-wiring.test.ts`). Denne vakten låser KOBLINGEN strukturelt, og
 * fabrikken `worker-main.ts` kaller låses på adferd: AV som standard, kun den eksakte verdien `on` slår tilstanden på. Selve flyten gjennom den EKTE prosessen er `wpua2a-worker-flow.test.ts`.
 */
const source = readFileSync(fileURLToPath(new URL("../src/worker-main.ts", import.meta.url)), "utf8");
const fakePool = {} as unknown as pg.Pool;

describe("worker-main.ts kobler synk-tilstanden bak JARVIS_KNOWLEDGE_SYNC_STATE", () => {
  it("A: fabrikken importeres fra @jarvis/knowledge og kalles nøyaktig én gang med process.env og den delte poolen", () => {
    expect(source).toMatch(/import\s*\{[^}]*knowledgeSyncStateFromEnv[^}]*\}\s*from\s*"@jarvis\/knowledge"/s);
    expect([...source.matchAll(/knowledgeSyncStateFromEnv\(/g)]).toHaveLength(1);
    expect(source).toContain("const knowledgeSyncState = knowledgeSyncStateFromEnv(process.env, pool);");
  });

  it("B: SAMME lager gis til BÅDE e-posthåndtereren (som siste egenskap, etter `registry`) og kunnskapsløperen", () => {
    expect([...source.matchAll(/syncState: knowledgeSyncState\b/g)]).toHaveLength(2);
    const handlerIdx = source.indexOf("emailIngestHandler({");
    const handlerEnd = source.indexOf("})", source.indexOf("registry: knowledgeRegistry", handlerIdx));
    const handlerBlock = source.slice(handlerIdx, handlerEnd);
    expect(handlerBlock).toMatch(/registry: knowledgeRegistry,\s*syncState: knowledgeSyncState\s*$/);
    const runnerIdx = source.indexOf("new KnowledgeSyncRunner({");
    expect(runnerIdx).toBeGreaterThan(-1);
    const runnerBlock = source.slice(runnerIdx, source.indexOf("knowledgeSyncRunner.start();", runnerIdx));
    expect(runnerBlock).toContain("syncState: knowledgeSyncState");
    expect([...source.matchAll(/new KnowledgeSyncRunner\(/g)]).toHaveLength(1);
    expect([...source.matchAll(/emailIngestHandler\(/g)]).toHaveLength(1);
  });

  it("C: flagget leses kun av fabrikken (aldri rått i workeren), og workeren nevner verken tabellen eller kolonnen (ingen annen vei til tilstanden)", () => {
    expect(source).not.toContain("JARVIS_KNOWLEDGE_SYNC_STATE");
    expect(source).not.toContain("JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS");
    expect(source).not.toContain("knowledge_sync_state");
    expect(source).not.toContain("source_version");
    expect(source).not.toContain("PgKnowledgeSyncStateStore");
  });

  it("D: koblingen er en ren tilføyelse: de låste strengene i de øvrige kunnskapsvaktene står uendret", () => {
    expect(source).toContain("embeddings: createEmbeddingProviderFromEnv(process.env, { noRedirect }), visionGateway: gateway, registry: knowledgeRegistry");
    expect(source).toContain("pool, embeddings: memoryEmbedding, sources: configuredKnowledgeSources,");
    expect(source).toContain("entityIndexer: new KnowledgeEntityIndexer(),");
    expect(source).toContain('llmPass: knowledgeEntityLlmMode === "off" ? undefined : new KnowledgeLlmEntityPass(');
  });
});

describe("fabrikken workeren kaller: AV som standard", () => {
  it("uten flagget og for alt annet enn eksakt `on` gis ingen tilstand (undefined = ingen lesing/skriving av tabellen eller kolonnen)", () => {
    for (const value of [undefined, "", "off", "ON", "On", "true", "1", "yes", " on", "on "]) {
      expect(knowledgeSyncStateFromEnv(value === undefined ? {} : { JARVIS_KNOWLEDGE_SYNC_STATE: value }, fakePool), String(value)).toBeUndefined();
    }
  });

  it("med eksakt `on` gis lageret og intervallet (standard 168 timer; gyldig heltall brukes; ugyldig faller tilbake)", () => {
    const on = knowledgeSyncStateFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "on" }, fakePool);
    expect(on?.store).toBeInstanceOf(PgKnowledgeSyncStateStore);
    expect(on?.full_resync_hours).toBe(168);
    expect(knowledgeSyncStateFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "on", JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: "24" }, fakePool)?.full_resync_hours).toBe(24);
    for (const bad of ["0", "-5", "abc", "1.5", "100000", ""]) {
      expect(knowledgeSyncStateFromEnv({ JARVIS_KNOWLEDGE_SYNC_STATE: "on", JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS: bad }, fakePool)?.full_resync_hours, bad).toBe(168);
    }
  });
});
