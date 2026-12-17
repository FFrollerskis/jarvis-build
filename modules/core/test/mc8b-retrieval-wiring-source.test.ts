import { describe, expect, it } from "vitest";
import { loadRegister } from "./support/mc8b-retrieval-register.ts";
import { COMPOSITION_ROOTS, checkRetrievalWiring, diskReader, wiredServiceFiles, type SourceReader } from "./support/mc8b-retrieval-wiring.ts";

/**
 * WP-MC8b fiksrunde 1 (F1b, A-MEDIUM-1 / B-M1): KILDEVAKT for standardkoblingen. `apps/api/src/main.ts` og `worker-main.ts` bygger tjenestene uten `guard`-valg (bevisst urørte), så den virkelige
 * koblingen er `this.guard = options.guard ?? RetrievalGuard.forPool(pool)` i hver tjeneste. Reviewernes mutanter W01-W06/w1-w3 (passthrough, `new RetrievalGuard()`) skal feile her, ikke bare i DB-testene.
 * Selvtestene mater kontrollen med mutert kildetekst (samme funksjon som den ekte kjøringen).
 */
const register = loadRegister();

function mutated(file: string, change: (text: string) => string): SourceReader {
  return (path) => {
    const text = diskReader(path);
    if (path !== file) return text;
    const next = change(text);
    expect(next, `mutanten må endre ${file}`).not.toBe(text);
    return next;
  };
}

describe("standardkoblingen: hver tjenestekonstruktør har options.guard ?? RetrievalGuard.forPool(pool)", () => {
  it("ingen brudd i dagens kilde (alle WIRED tjenestefiler, funksjonsformen og sammensetningsrøttene)", () => {
    expect(checkRetrievalWiring(register)).toEqual([]);
  });

  it("kontrollen er ikke vakuøs: registeret har minst ti WIRED tjenestefiler, og begge sammensetningsrøttene finnes og bygger tjenestene", () => {
    const files = wiredServiceFiles(register);
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const file of ["modules/memory/src/retriever.ts", "modules/knowledge/src/retriever.ts", "modules/conversation-graph/src/service.ts", "modules/core/src/services/context-builder.ts", "modules/vision/src/service.ts", "modules/vision/src/snapshots.ts"]) {
      expect(files, file).toContain(file);
    }
    const main = diskReader("apps/api/src/main.ts");
    expect(main).toMatch(/new MemoryRetriever\(/);
    expect(main).toMatch(/new KnowledgeRetriever\(/);
    expect(main).toMatch(/new ContextBuilder\(/);
    expect(main).toMatch(/new VisionService\(/);
    expect(COMPOSITION_ROOTS.length).toBe(2);
  });
});

describe("SELVTEST: kontrollen feller når koblingen svekkes (reviewernes mutanter W01-W07)", () => {
  const SERVICE_FILES = wiredServiceFiles(register).filter((f) => f !== "modules/knowledge/src/entity-graph.ts");

  it.each(SERVICE_FILES)("%s: `?? RetrievalGuard.forPool(pool)` byttet med en ren konsollsink (`new RetrievalGuard()`) feller", (file) => {
    const problems = checkRetrievalWiring(register, mutated(file, (t) => t.replace("RetrievalGuard.forPool(pool)", "new RetrievalGuard()")));
    expect(problems.some((p) => p.startsWith("W3") && p.includes(file)), problems.join("\n")).toBe(true);
  });

  it.each(SERVICE_FILES)("%s: standardverdien byttet med passthrough (`options.guard ?? passthrough`) feller", (file) => {
    const problems = checkRetrievalWiring(register, mutated(file, (t) => t.replace("RetrievalGuard.forPool(pool)", "passthrough")));
    expect(problems.some((p) => p.startsWith("W3") && p.includes(file)), problems.join("\n")).toBe(true);
  });

  it.each(SERVICE_FILES)("%s: guard-tilordningen fjernet helt feller", (file) => {
    const problems = checkRetrievalWiring(register, mutated(file, (t) => t.replace(/this\.guard\s*=\s*options\.guard\s*\?\?\s*RetrievalGuard\.forPool\(pool\);/, "")));
    expect(problems.some((p) => p.startsWith("W2") && p.includes(file)), problems.join("\n")).toBe(true);
  });

  it.each(SERVICE_FILES)("%s: `options.guard` ignorert (alltid forPool, ikke overstyrbar) feller", (file) => {
    const problems = checkRetrievalWiring(register, mutated(file, (t) => t.replace("options.guard ?? RetrievalGuard.forPool(pool)", "RetrievalGuard.forPool(pool)")));
    expect(problems.some((p) => p.startsWith("W3") && p.includes(file)), problems.join("\n")).toBe(true);
  });

  it("funksjonsformen: knowledge-retrieveren som slutter å sende this.guard til entity-graph feller (stille fallback uten revisjon)", () => {
    const problems = checkRetrievalWiring(register, mutated("modules/knowledge/src/retriever.ts", (t) => t.replace("mentionTargets(options.mentions), this.guard)", "mentionTargets(options.mentions))")));
    expect(problems.some((p) => p.startsWith("W1") && p.includes("documentsMentioning")), problems.join("\n")).toBe(true);
    const second = checkRetrievalWiring(register, mutated("modules/knowledge/src/retriever.ts", (t) => t.replace("hits.map((h) => h.document_id), this.guard)", "hits.map((h) => h.document_id))")));
    expect(second.some((p) => p.startsWith("W1") && p.includes("loadEntitiesForDocuments")), second.join("\n")).toBe(true);
  });

  it("sammensetningsrøttene: et guard-valg i et konstruktørkall eller en import av RetrievalGuard feller", () => {
    for (const root of COMPOSITION_ROOTS) {
      const withImport = checkRetrievalWiring(register, mutated(root, (t) => `import { RetrievalGuard } from "@jarvis/core";\n${t}`));
      expect(withImport.some((p) => p.startsWith("W6") && p.includes(root)), withImport.join("\n")).toBe(true);
    }
    const withOption = checkRetrievalWiring(register, mutated("apps/api/src/main.ts", (t) => t.replace("new MemoryRetriever(pool, memoryEmbedding)", "new MemoryRetriever(pool, memoryEmbedding, { guard: sharedGuard })")));
    expect(withOption.some((p) => p.startsWith("W7") && p.includes("MemoryRetriever")), withOption.join("\n")).toBe(true);
    const withKnowledge = checkRetrievalWiring(register, mutated("apps/api/src/main.ts", (t) => t.replace("new KnowledgeRetriever(pool, memoryEmbedding)", "new KnowledgeRetriever(pool, memoryEmbedding, { guard })")));
    expect(withKnowledge.some((p) => p.startsWith("W7") && p.includes("KnowledgeRetriever")), withKnowledge.join("\n")).toBe(true);
  });

  it("en ny tjeneste som bruker RetrievalGuard.forPool uten å stå som WIRED rad i registeret feller (skjult tredje vei)", () => {
    const orphan = { ...register, entries: register.entries.filter((e) => !(e.id === "vision:VisionInventoryService.list" || e.file === "modules/vision/src/inventory.ts")) };
    const problems = checkRetrievalWiring(orphan);
    expect(problems.some((p) => p.startsWith("W5") && p.includes("modules/vision/src/inventory.ts")), problems.join("\n")).toBe(true);
  });

  it("uten `guard?: RetrievalGuard`-valget kan ikke testene overstyre standardkoblingen: feller", () => {
    const problems = checkRetrievalWiring(register, mutated("modules/memory/src/retriever.ts", (t) => t.replace("guard?: RetrievalGuard;", "guardx?: RetrievalGuard;")));
    expect(problems.some((p) => p.startsWith("W4")), problems.join("\n")).toBe(true);
  });
});
