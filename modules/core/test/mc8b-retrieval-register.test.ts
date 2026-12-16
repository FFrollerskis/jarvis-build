import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOWED_REASON_CODES, checkRegister, loadRegister, scanRegisterRoots, type Register } from "./support/mc8b-retrieval-register.ts";
import { ENTRY_LITERAL, ROOT, scanFile, type ScanResult } from "./support/mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA2): VAKT FOR RETRIEVAL-REGISTERET (`config/security/retrieval-register.json`). Faller når en NY lesing (en klassemetode, funksjon eller SQL-konstant med `SELECT ... FROM`) dukker opp i en skannet
 * kilderot uten å være ført inn som retrieval-inngang eller hvitelistet med begrunnelse, når en guard-literal står i kilden uten en register-rad, når en WIRED-rad mister literalen sin eller testen sin, og når
 * antall PARTIAL-rader vokser. Tallene under er PINNET HER (i testkoden, samme mønster som MC8a-ratchetene): å heve dem er en synlig, bevisst endring i diffen. Krymping (en PARTIAL blir WIRED) trenger ingen endring.
 * Selvtestene viser at kontrollen faktisk feller (en syntetisk ny lesing, en fjernet literal, et slettet symbol), ikke bare at dagens register er grønt. Begrensning: skanneren leser kun bokstavelige strenger; SQL satt
 * sammen av tegnkoder ses ikke (en snubletråd, ikke et sandkassebevis).
 */
const PINNED = {
  /** Øvre grense for antall PARTIAL-rader (RLS + eksplisitt SQL, uten validering før retur). */
  partialCeiling: 11,
  /** Nedre grense for antall WIRED-rader (validering før retur koblet inn). */
  wiredFloor: 32,
  /** Øvre grense for antall hvitelistede symboler (lesinger som ikke er retrieval). */
  allowlistSymbolCeiling: 61,
  /** Skanneomfanget kan bare vokse: disse rotene/filene må alltid være med. */
  scanRoots: ["modules/memory/src", "modules/knowledge/src", "modules/vision/src", "modules/conversation-graph/src", "modules/context/src"],
  scanFiles: ["modules/core/src/services/context-builder.ts", "modules/core/src/services/message-store.ts", "apps/api/src/control-center/memory.ts"]
};

const register = loadRegister();
const scan = scanRegisterRoots(register);

/** Erstatter skanneresultatet for én fil med resultatet av en mutert kildetekst (en syntetisk endring uten å røre disken). */
function withMutatedFile(file: string, mutate: (text: string) => string): ScanResult {
  const original = readFileSync(join(ROOT, file), "utf8");
  const mutated = scanFile(file, mutate(original));
  const keep = (key: string): boolean => !key.startsWith(`${file}::`);
  return {
    selects: [...scan.selects.filter((s) => s.file !== file), ...mutated.selects],
    literals: [...scan.literals.filter((l) => l.file !== file), ...mutated.literals],
    declared: new Set([...[...scan.declared].filter(keep), ...[...mutated.declared].map((s) => `${file}::${s}`)])
  };
}
const clone = (): Register => JSON.parse(JSON.stringify(register)) as Register;

describe("retrieval-registeret er konsistent med kilden", () => {
  it("ingen brudd mellom register og skannet kilde (dekning, symboler, literaler, tester, verktøy)", () => {
    expect(checkRegister(register, scan)).toEqual([]);
  });

  it("skanneomfanget er pinnet: rotene og filene kan bare vokse", () => {
    for (const root of PINNED.scanRoots) expect(register.scan.roots, root).toContain(root);
    for (const file of PINNED.scanFiles) expect(register.scan.files, file).toContain(file);
    expect(scan.selects.length).toBeGreaterThan(100); // skanneren ser faktisk kilden (ikke et tomt resultat)
  });

  it("ratchet: PARTIAL-taket, WIRED-gulvet og hvitelistetaket holder", () => {
    const partial = register.entries.filter((e) => e.status === "PARTIAL").length;
    const wired = register.entries.filter((e) => e.status === "WIRED").length;
    const allow = register.allowlist.reduce((n, a) => n + a.symbols.length, 0);
    expect(partial, "PARTIAL-rader (heves bare med bevisst endring av denne filen)").toBeLessThanOrEqual(PINNED.partialCeiling);
    expect(wired, "WIRED-rader").toBeGreaterThanOrEqual(PINNED.wiredFloor);
    expect(allow, "hvitelistede symboler").toBeLessThanOrEqual(PINNED.allowlistSymbolCeiling);
  });

  it("hver PARTIAL-rad forklarer hvorfor og hva som gjenstår; hver hviteliste-rad har en kjent årsakskode og en begrunnelse", () => {
    for (const e of register.entries.filter((x) => x.status === "PARTIAL")) {
      expect(e.reason?.length ?? 0, e.id).toBeGreaterThan(30);
      expect(e.followup?.length ?? 0, e.id).toBeGreaterThan(15);
    }
    for (const a of register.allowlist) {
      expect(ALLOWED_REASON_CODES as readonly string[], a.file).toContain(a.reason_code);
      expect(a.justification.length, a.file).toBeGreaterThan(40);
    }
  });

  it("registeret bærer ingen personnavn, e-postadresser eller hemmelighetslignende verdier (offentlig repo)", () => {
    const raw = readFileSync(join(ROOT, "config/security/retrieval-register.json"), "utf8");
    expect(raw).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(raw).not.toMatch(/(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN)/);
  });
});

describe("SELVTEST: kontrollen feller på en ny, uregistrert lesing (ikke bare på dagens register)", () => {
  it("en ny offentlig metode med SELECT i en skannet fil feller R3", () => {
    const mutated = withMutatedFile("modules/vision/src/service.ts", (text) => `${text}\nexport class SneakyReader { async leak(pool: { query(sql: string): Promise<unknown> }) { return pool.query("SELECT * FROM vision_rooms WHERE true = true"); } }\n`);
    const problems = checkRegister(register, mutated);
    expect(problems.some((p) => p.startsWith("R3:") && p.includes("SneakyReader.leak"))).toBe(true);
  });

  it("en ny PRIVAT hjelper med SELECT kan ikke skjule en lesing (R3)", () => {
    const mutated = withMutatedFile("modules/knowledge/src/retriever.ts", (text) => `${text}\nclass HiddenHelper { private async peek(pool: { query(sql: string): Promise<unknown> }) { return pool.query(\`SELECT content FROM knowledge_documents WHERE 1 = 1\`); } }\n`);
    expect(checkRegister(register, mutated).some((p) => p.startsWith("R3:") && p.includes("HiddenHelper.peek"))).toBe(true);
  });

  it("en ny SQL-konstant på modulnivå og en ny funksjon med SELECT feller R3", () => {
    const mutated = withMutatedFile("modules/conversation-graph/src/service.ts", (text) => `${text}\nconst LEAKY_SQL = "SELECT * FROM conversation_identities";\nexport async function leakyFn(client: { query(sql: string): Promise<unknown> }) { return client.query("SELECT identity_id FROM conversation_channel_links"); }\n`);
    const problems = checkRegister(register, mutated).filter((p) => p.startsWith("R3:"));
    expect(problems.some((p) => p.includes("LEAKY_SQL"))).toBe(true);
    expect(problems.some((p) => p.includes("leakyFn"))).toBe(true);
  });

  it("SELECT i en kommentar eller i en vanlig setning uten FROM feller ikke (ingen falske treff)", () => {
    const mutated = withMutatedFile("modules/vision/src/service.ts", (text) => `${text}\n// SELECT * FROM vision_rooms (kun en kommentar)\nexport function plain() { return "select a room"; }\n`);
    expect(checkRegister(register, mutated)).toEqual([]);
  });

  it("en ny guard-literal uten register-rad feller R5; en fjernet literal feller R6", () => {
    const added = withMutatedFile("modules/vision/src/service.ts", (text) => `${text}\nexport const NEW_ENTRY = "vision:VisionService.newLeakyRead";\n`);
    expect(checkRegister(register, added).some((p) => p.startsWith("R5:") && p.includes("vision:VisionService.newLeakyRead"))).toBe(true);
    const removed = withMutatedFile("modules/knowledge/src/retriever.ts", (text) => text.split('"knowledge:KnowledgeRetriever.searchHits#fts"').join('"knowledge:KnowledgeRetriever.searchHits#renamed"'));
    const problems = checkRegister(register, removed);
    expect(problems.some((p) => p.startsWith("R6:") && p.includes("searchHits#fts"))).toBe(true);
  });

  it("et slettet eller omdøpt symbol feller R4", () => {
    const broken = clone();
    (broken.entries.find((e) => e.id === "vision:VisionService.listRooms") as { symbols: string[] }).symbols = ["VisionService.listRoomsRenamed"];
    const problems = checkRegister(broken, scan);
    expect(problems.some((p) => p.startsWith("R4:") && p.includes("listRoomsRenamed"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R3:") && p.includes("VisionService.listRooms"))).toBe(true); // symbolet er også uten dekning
  });

  it("en WIRED-rad uten eksisterende test, en PARTIAL uten grunn og en hviteliste med ukjent årsakskode feller R6/R7/R1", () => {
    const broken = clone();
    (broken.entries.find((e) => e.id === "vision:VisionService.listRooms") as { tests: string[] }).tests = ["modules/vision/test/finnes-ikke.test.ts"];
    (broken.entries.find((e) => e.id === "core:MessageStore.history") as { reason: string }).reason = "kort";
    (broken.allowlist[0] as { reason_code: string }).reason_code = "BECAUSE";
    const problems = checkRegister(broken, scan);
    expect(problems.some((p) => p.startsWith("R6:") && p.includes("finnes-ikke"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R7:") && p.includes("core:MessageStore.history"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R1:") && p.includes("BECAUSE"))).toBe(true);
  });

  it("et WIRED verktøy som delegerer til en PARTIAL-rad, og et verktøy med ukjent delegat eller handling, feller R8", () => {
    const broken = clone();
    (broken.entries.find((e) => e.id === "tool:memory.search") as { delegates_to: string[] }).delegates_to = ["memory:MemoryWriter.listProposals"];
    (broken.entries.find((e) => e.id === "tool:knowledge.search") as { delegates_to: string[]; action: string }).delegates_to = ["knowledge:finnes.ikke"];
    (broken.entries.find((e) => e.id === "tool:conversation_graph.read") as { action: string }).action = "no_such_action";
    const problems = checkRegister(broken, scan).filter((p) => p.startsWith("R8:"));
    expect(problems.some((p) => p.includes("tool:memory.search") && p.includes("PARTIAL"))).toBe(true);
    expect(problems.some((p) => p.includes("knowledge:finnes.ikke"))).toBe(true);
    expect(problems.some((p) => p.includes("no_such_action"))).toBe(true);
  });

  it("to rader med samme symbol, og en duplisert id, feller R3/R2", () => {
    const broken = clone();
    broken.entries.push({ ...(broken.entries.find((e) => e.id === "vision:VisionService.listRooms") as Register["entries"][number]), id: "vision:VisionService.listRoomsKopi" });
    broken.entries.push({ ...(broken.entries.find((e) => e.id === "vision:VisionService.getLastSeen") as Register["entries"][number]) });
    const problems = checkRegister(broken, scan);
    expect(problems.some((p) => p.startsWith("R3:") && p.includes("er dekket av både"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R2:"))).toBe(true);
  });
});

describe("inngangsnavnet: formen er stram nok til å utelate signaltyper og andre koloner-strenger", () => {
  it.each(["vision:opening_detected", "health:resting_heart_rate_deviation", "knowledge:health", "memory:search", "vision:VisionService"])("%s er IKKE et inngangsnavn", (value) => {
    expect(ENTRY_LITERAL.test(value)).toBe(false);
  });
  it.each(["memory:MemoryRetriever.search", "memory:MemoryRetriever.search#final", "knowledge:entity-graph.documentsMentioning", "conversation-graph:ConversationGraphService.readIdentity", "core:ContextBuilder.build#open_tasks"])("%s er et inngangsnavn", (value) => {
    expect(ENTRY_LITERAL.test(value)).toBe(true);
  });
});
