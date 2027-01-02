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
  // 11 ved levering; 12 etter flettingen av main: WP-H3 la til eksporten `memory:MemoryJsonExporter` (eksplisitt tenant-filter, ikke validert før retur), ført ærlig som PARTIAL.
  // 14 etter fiksrunde 1 (F9): utvidet skanning (apps/api/src, modules/erasure/src) fant to RLS-only lesinger til: ChatJobs.list/get/sweepDeliveries og evolution-source memorySection. Ført ærlig som PARTIAL.
  partialCeiling: 14,
  /** Nedre grense for antall WIRED-rader (validering før retur koblet inn). */
  // 35 etter WP-JX3a: de tre lesingene i forpliktelsesmotorens store (WIRED fra start).
  // 44 etter WP-JX5a: de ni lesingene i telefonilageret som gir rader til en kaller eller en endring (WIRED fra start).
  wiredFloor: 44,
  /** Øvre grense for antall hvitelistede symboler (lesinger som ikke er retrieval). */
  // 149 etter fiksrunde 1 (F9): 12 skrivestier (RETURNING) i eksisterende røtter + 76 symboler i apps/api/src og modules/erasure/src (drift, aggregater, operatør-CLI, oppstartskobling).
  // 151 etter flettingen av WP-EV11: to nye lesinger som ikke er retrieval: `readGrowthSources` (innlesing til den nattlige føringen inn i utfallslageret, kun strukturelle kolonner) og `outcomeLedgerDecisionIdsOfPerson` (id-liste i slettplanen).
  // 154 etter WP-UA2a: tre nye interne lesinger i synk-stien (tilstandsrader: `PgKnowledgeSyncStateStore.selectState`; versjonskartet: `KnowledgeSyncService.loadKnownVersions`; verifisering av et uendret-svar: `KnowledgeSyncService.loadStoredForAnswer`).
  // 155 etter WP-SECFIX16: `MessageStore.markTurnRestricted` (skrivesti som `markRestricted`: merker et flagg etter oppslag, returnerer ingen rad).
  // 156 etter WP-MC9 del b: `SCHEMA_PROBES` i apps/api/src/org-runtime-wiring.ts (LIMIT 0-prober av migrasjon 160/175 ved oppstart; ingen rader).
  // 158 etter WP-SECFIX23: sletting på person-omfang (planPersonDerivedInContext, redactTasksOfPerson, collectPersonDerived): id-mengder og tellinger til slettplanleggeren, aldri innhold til en kaller.
  // 161 etter WP-SECFIX23 fiksrunde: tellingen for radene som tømmes i stedet for å slettes (`rewrite`) og to skriveveier som leser for å avgjøre skrivingen (`MemoryWriter.ownSubject`: kun emnenavn; `upsertVector`: finnes raden fortsatt).
  // 164 etter WP-SECFIX23 fiksrunde 2: merking av motstrid i delte rom og glemsel uten egen aktiv rad (`rowsOfOthers`, `forgetWithoutActiveRow`: kun sammenligning og id-er) og eierens egne arkiverte rader som hint til uttrekket (`archivedHints`).
  // 165 etter flettingen av MC-9 og SECFIX23: unionen av radene over (SECFIX23 sine ni symboler og MC-9 sitt ene).
  // 167 etter WP-SECFIX26: romslettingen velger hvilke entiteter som skal slettes (`entitiesToEraseWithSpace`) og leser id-ene til målene for koblinger fra andre områder (`planCrossRoomLinks`): kun id-mengder til slettplanleggeren.
  // 169 etter WP-AUTONOMY1: `readRevokedAutonomy` leser eierens egen revisjonsrad for siste tilbakekall (gjenoppretting og kontrollsenterets «Gjenopprett autonomi»; aldri parametre til visning), og
  // `autonomyClearAuditRestorableInTx` spør i tilbakekallets transaksjon kun om domenet fortsatt har bindinger (SELECT 1, ingen innhold).
  // 171 etter flettingen av WP-EV4: unionen av radene over og eval-laboratoriets to (slettplanleggerens `planEvalLabOfPerson` og `planEvalBudgetElsewhere`: kun id-er).
  // 174 etter flettingen av WP-CI1a: personsletting av erfaringsregisteret (`planExperiencesOfPerson`, `collectExperienceRefsOfPerson` og eier-predikatet `OWN_EXPERIENCES`): kun id-mengder og kildedigester til slettplanleggeren, aldri innhold til en kaller.
  // 182 etter flettingen av WP-JX5a (8 symboler på toppen av 174): seks kontroller som avgjør en skriving eller gjenspilling (ja/nei, tall og id-er) og to vedlikeholdslesinger (`listDue`, `purgeExpired`); ingen rad til en kaller.
  // 185 etter WP-EV2: den utvidede SLO-rapportens tellinger (`CORRUPTED_SQL`, `STALE_SQL`, `createExtendedSloComposer`): kun antall, tidspunkter og summer, aldri innhold.
  // WP-JX6a (+2): identitetsprofilens skrivesti leser to versjonsnummer (`IdentityProfileStore.write`, aldri innhold) og oppstartsproben av migrasjon 225 (`buildIdentityPresenceWiring`, LIMIT 0).
  // WP-EV8 del a (+1): `readEvalFact` leser dom, status og request_id for én eval-sammenligning for å avgjøre et trinnskifte (kun en lukket kode eller id-en tilbake; ingen innhold).
  // 188 etter flettingen av utgivelsesplanen inn i identitetsgrenen (unionen av radene over: 185 + 2 + 1).
  // WP-WIRE1a (+1): `readPolicyJournal` viser lukkede journalfelter (tellinger og siste avslag) i Autoritet-senteret; aldri person-, sesjons- eller oppgave-id, og ikke lagret innhold.
  // WP-DX1b (+2): produsentens klassifiseringslesing av jobbraden i overgangens transaksjon (`TASK_ROW_SQL`, kun lukkede verdier skrives) og kommandolinjens medlemskapssjekk før et auditert hopp (`MEMBER_SQL`, SELECT 1).
  allowlistSymbolCeiling: 191,
  /** Skanneomfanget kan bare vokse: disse rotene/filene må alltid være med. */
  scanRoots: ["modules/memory/src", "modules/knowledge/src", "modules/vision/src", "modules/conversation-graph/src", "modules/context/src", "apps/api/src", "modules/erasure/src", "modules/commitments/src", "modules/telephony/src"],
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
    expect(problems.some((p) => p.startsWith("R6:") && p.includes("testfilen modules/vision/test/finnes-ikke.test.ts finnes ikke"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R7:") && p.includes("core:MessageStore.history"))).toBe(true);
    expect(problems.some((p) => p.startsWith("R1:") && p.includes("BECAUSE"))).toBe(true);
  });

  it("en WIRED-rad uten guard_entries, uten test, med en testfil som ikke finnes eller som ikke nevner inngangen, feller R6 med hver sin melding", () => {
    const rowOf = (draft: Register): Register["entries"][number] => draft.entries.find((e) => e.id === "vision:VisionService.listRooms") as Register["entries"][number];
    const r6 = (draft: Register): string[] => checkRegister(draft, scan).filter((p) => p.startsWith("R6:") && p.includes("vision:VisionService.listRooms"));

    const noGuard = clone();
    rowOf(noGuard).guard_entries = [];
    expect(r6(noGuard).some((p) => p.includes("WIRED uten guard_entries"))).toBe(true);

    const noTests = clone();
    rowOf(noTests).tests = [];
    expect(r6(noTests).some((p) => p.includes("WIRED uten test"))).toBe(true);

    const missing = clone();
    rowOf(missing).tests = ["modules/vision/test/finnes-ikke.test.ts"];
    expect(r6(missing).filter((p) => p.includes("testfilen modules/vision/test/finnes-ikke.test.ts finnes ikke"))).toHaveLength(1);
    expect(r6(missing).some((p) => p.includes("nevner verken"))).toBe(false); // en manglende fil leses ikke videre (ingen følgefeil)

    const unrelated = clone();
    rowOf(unrelated).tests = ["modules/core/test/mc8b-object-claims.test.ts"]; // finnes, men nevner hverken inngangen, metoden eller symbolet
    expect(r6(unrelated).some((p) => p.includes("nevner verken inngangen, metoden eller symbolet"))).toBe(true);
  });

  it("et WIRED verktøy hvis testfil ikke kaller handlingen (verktøynavnet står der, handlingen gjør ikke) feller R6", () => {
    const broken = clone();
    (broken.entries.find((e) => e.id === "tool:conversation_graph.read") as { action: string }).action = "no_such_action";
    const problems = checkRegister(broken, scan).filter((p) => p.startsWith("R6:"));
    expect(problems.some((p) => p.includes("tool:conversation_graph.read") && p.includes("kaller ikke verktøyet") && p.includes("no_such_action"))).toBe(true);
  });

  it("et verktøy uten noen delegat feller R8", () => {
    const broken = clone();
    (broken.entries.find((e) => e.id === "tool:memory.search") as { delegates_to: string[] }).delegates_to = [];
    expect(checkRegister(broken, scan).some((p) => p.startsWith("R8:") && p.includes("tool:memory.search") && p.includes("delegerer ikke til noen rad"))).toBe(true);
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

describe("SELVTEST: skanneren ser lesinger i malstrenger med innsatte uttrykk og i klasse-egenskaper", () => {
  const symbolsOf = (text: string): string[] => scanFile("synthetic/example.ts", text).selects.map((s) => s.symbol).sort();

  it("en SELECT i en malstreng med innsatte uttrykk er en lesing, også når SELECT og FROM står i hver sin del av malstrengen", () => {
    expect(symbolsOf("export class A { async f(c: Q, id: string) { return c.query(`SELECT a FROM t WHERE id = ${id}`); } }")).toEqual(["A.f"]);
    expect(symbolsOf("export class B { async g(c: Q, cols: string) { return c.query(`SELECT ${cols} FROM t`); } }")).toEqual(["B.g"]);
    expect(symbolsOf("export async function h(c: Q, table: string) { return c.query(`SELECT * FROM ${table}`); }")).toEqual(["h"]);
  });

  it("en lesing i en klasse-egenskap (pilfunksjon) regnes som en lesing under egenskapens navn", () => {
    expect(symbolsOf("export class C { readonly peek = async (c: Q) => c.query(\"SELECT a FROM t\"); }")).toEqual(["C.peek"]);
    expect(scanFile("synthetic/example.ts", "export class C { readonly peek = async (c: Q) => c.query(\"SELECT a FROM t\"); }").declared.has("C.peek")).toBe(true);
  });

  it("uten SELECT ... FROM er det ingen lesing (malstreng uten SELECT, og SELECT uten FROM)", () => {
    expect(symbolsOf("export class D { f(id: string) { return `UPDATE t SET a = ${id}`; } g() { return `SELECT ${1}`; } }")).toEqual([]);
  });
});

describe("SELVTEST (fiksrunde 1, F9): skanneren ser små bokstaver, sammenslått tekst, TABLE og RETURNING", () => {
  const symbolsOf = (text: string): string[] => scanFile("synthetic/example.ts", text).selects.map((s) => s.symbol).sort();

  it("små bokstaver (select ... from) er en lesing (A-LOW-1/B-L1)", () => {
    expect(symbolsOf("export class A { f(c: Q) { return c.query(\"select a from t\"); } }")).toEqual(["A.f"]);
  });

  it("SQL delt over `+`-konkatenering og over [..].join er en lesing (A-LOW-2)", () => {
    expect(symbolsOf("export class B { f(c: Q) { return c.query(\"SELECT a \" + \"FROM t\"); } }")).toEqual(["B.f"]);
    expect(symbolsOf("export class C { f(c: Q) { return c.query([\"SELECT a\", \"FROM t\"].join(\" \")); } }")).toEqual(["C.f"]);
    expect(symbolsOf("export class D { f(c: Q, x: string) { return c.query(`SELECT a ` + `FROM ${x}`); } }")).toEqual(["D.f"]);
  });

  it("TABLE x er en lesing; CREATE/ALTER/DROP TABLE er det ikke", () => {
    expect(symbolsOf("export class E { f(c: Q) { return c.query(\"TABLE memory_items\"); } }")).toEqual(["E.f"]);
    expect(symbolsOf("export class F { f(c: Q) { return c.query(\"CREATE TABLE t (a int)\"); } g(c: Q) { return c.query(\"DROP TABLE t\"); } }")).toEqual([]);
  });

  it("UPDATE/DELETE ... RETURNING av innhold er en lesing; RETURNING id er det ikke", () => {
    expect(symbolsOf("export class G { f(c: Q) { return c.query(\"UPDATE t SET a = 1 RETURNING *\"); } }")).toEqual(["G.f"]);
    expect(symbolsOf("export class H { f(c: Q) { return c.query(\"DELETE FROM t WHERE a = 1 RETURNING content\"); } }")).toEqual(["H.f"]);
    expect(symbolsOf("export class I { f(c: Q) { return c.query(\"UPDATE t SET a = 1 RETURNING id\"); } }")).toEqual([]);
  });
});

describe("SELVTEST (fiksrunde 2, F7): skanneren ser COPY <tabell> TO (tabellformen), men ikke vanlig tekst", () => {
  const symbolsOf = (text: string): string[] => scanFile("synthetic/example.ts", text).selects.map((s) => s.symbol).sort();
  const asClass = (sql: string): string => `export class A { f(c: Q) { return c.query(${JSON.stringify(sql)}); } }`;

  it.each([
    "COPY memory_items TO STDOUT",
    "copy memory_items to stdout",
    "COPY public.memory_items TO STDOUT WITH (FORMAT csv)",
    "COPY \"public\".\"memory_items\" TO STDOUT",
    "COPY memory_items (content, subject) TO PROGRAM 'cat'",
    "COPY memory_items TO '/tmp/out.csv'",
    "COPY\n  memory_items\n  TO STDOUT",
    "BEGIN; COPY memory_items TO STDOUT; COMMIT",
    "BEGIN;COPY memory_items TO STDOUT;COMMIT"
  ])("%j er en lesing av hele tabellen", (sql) => {
    expect(symbolsOf(asClass(sql))).toEqual(["A.f"]);
  });

  it("med innsatt tabellnavn i en malstreng er det også en lesing (samme som `SELECT * FROM ${tabell}`)", () => {
    expect(symbolsOf("export class B { f(c: Q, t: string) { return c.query(`COPY ${t} TO STDOUT`); } }")).toEqual(["B.f"]);
    expect(symbolsOf("export class C { f(c: Q, t: string) { return c.query(`COPY ${t} (content) TO PROGRAM 'cat'`); } }")).toEqual(["C.f"]);
  });

  it.each([
    "COPY memory_items FROM STDIN",
    "COPY memory_items FROM '/tmp/in.csv'",
    "Copy the file to the server",
    "copy settings to the clipboard",
    "Failed to copy to 'target'",
    "copy to stdout is not supported",
    "scopy memory_items to stdout",
    "copyright to 'everyone'",
    "UPDATE t SET copy_count = 1"
  ])("%j er IKKE en lesing (innlasting eller vanlig tekst)", (text) => {
    expect(symbolsOf(asClass(text))).toEqual([]);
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
