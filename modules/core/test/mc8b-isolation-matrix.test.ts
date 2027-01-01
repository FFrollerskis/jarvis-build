import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeMigrations, loadManifest, readMigrationFiles, resolveClasses } from "@jarvis/core/testing";
import { loadCacheRegister } from "./support/mc8b-cache-register.ts";
import {
  LOG_BASELINE_PATH,
  MATRIX_PATH,
  REQUIRED_SURFACES,
  RUNBOOK_PATH,
  checkMatrix,
  liveTablesReferenced,
  loadMatrix,
  readText,
  tablesInSourceText,
  type Matrix,
  type MatrixInputs,
  type MatrixSurface,
  type PinnedSurface
} from "./support/mc8b-isolation-matrix.ts";
import { loadRegister } from "./support/mc8b-retrieval-register.ts";
import { ROOT } from "./support/mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA8): VAKT FOR ISOLASJONSMATRISEN (`config/security/isolation-matrix.json`). Matrisen er den ene maskinleste oversikten (SYS1b og MC13d leser den) over hvilke isolasjonsflater som finnes, hva som
 * er bevist og hva som mangler. Vakten feller når en oppført testfil mangler (eller ikke kjøres av vitest, har ingen testtilfeller eller er hoppet over), når en retrieval-inngang, en org-avhengig cache eller en
 * ORG-tabell som retrieval-koden leser ikke er koblet til en flate, når en status ikke stemmer med registrene (PROVEN_HERMETIC med et PARTIAL-register, PARTIAL uten hull, en DEFERRED-cache uten hull), og når en
 * flates status eller kjernebevis endres uten at DENNE filen endres. De pinnede verdiene under står bevisst her og ikke i JSON-en (samme mønster som MC8a-ratchetene): å oppgradere en flate er en synlig, bevisst
 * endring i diffen som lead eller arkitekten må godkjenne. Selvtestene viser at hver regel faktisk feller, ikke bare at dagens matrise er grønn.
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../src/db/migrations", import.meta.url));

const PINNED: Readonly<Record<string, PinnedSurface>> = {
  db_escape: { status: "PROVEN_HERMETIC", anchors: ["modules/core/test/mc8a-schema-classes-db.test.ts", "modules/core/test/mc8a-tenant-isolation-matrix.test.ts"] },
  memory_retrieval: { status: "PARTIAL", anchors: ["modules/memory/test/mc8b-memory-retrieval-isolation.test.ts", "modules/memory/test/mc8b-memory-retrieval-legs.test.ts"] },
  knowledge_retrieval: { status: "PARTIAL", anchors: ["modules/knowledge/test/mc8b-knowledge-retrieval-isolation.test.ts", "modules/knowledge/test/mc8b-knowledge-retrieval-legs.test.ts"] },
  vision_retrieval: { status: "PARTIAL", anchors: ["modules/vision/test/mc8b-vision-retrieval-isolation.test.ts", "modules/vision/test/mc8b-vision-retrieval-legs.test.ts"] },
  conversation_context_retrieval: {
    status: "PARTIAL",
    anchors: ["modules/conversation-graph/test/mc8b-conversation-retrieval-isolation.test.ts", "modules/conversation-graph/test/mc8b-conversation-retrieval-legs.test.ts", "modules/core/test/mc8b-context-retrieval-isolation.test.ts"]
  },
  object_storage: { status: "PARTIAL", anchors: ["modules/core/test/mc8b-object-claims.test.ts", "modules/core/test/mc8b-object-key-policy.test.ts"] },
  secret_resolution: { status: "PROVEN_HERMETIC", anchors: ["modules/core/test/wpmc5b-resolver.test.ts", "modules/core/test/wpmc5b-schema.test.ts", "modules/core/test/wpmc6a-gate-db.test.ts"] },
  org_session_tampering: { status: "PROVEN_HERMETIC", anchors: ["apps/api/test/wpmc3-org-session-routes.test.ts", "modules/core/test/wpmc3-grant-binding.test.ts"] },
  cache_keys: { status: "PARTIAL", anchors: ["modules/core/test/mc8b-cache-key.test.ts", "modules/core/test/mc8b-cache-register.test.ts"] },
  policy_rules: { status: "PROVEN_HERMETIC", anchors: ["modules/core/test/wpmc7-authority-store.test.ts", "modules/policy/test/wpmc7-gate.test.ts"] },
  logs: { status: "PARTIAL", anchors: ["apps/api/test/mc8b-log-proof.test.ts", "modules/core/test/mc8b-log-sinks.test.ts"] },
  restore: { status: "PROVEN_HERMETIC", anchors: ["apps/api/test/mc8b-restore-flow.test.ts", "ops/backup/test/post-restore-isolation.test.mjs"] },
  cross_org_shares: { status: "NOT_BUILT", anchors: [] },
  domain_module_reads: { status: "NOT_BUILT", anchors: [] }
};

const matrix = loadMatrix();
const manifest = loadManifest();
const resolved = resolveClasses(manifest, analyzeMigrations(readMigrationFiles(MIGRATIONS_DIR), manifest), null);
const classes = new Map<string, string>([...resolved.classes.entries()].map(([table, info]) => [table, info.class]));
const orgTables = new Set([...classes].filter(([, cls]) => cls === "ORG_OWNED").map(([table]) => table));
const retrieval = loadRegister();
const cache = loadCacheRegister();
const logBaseline = JSON.parse(readFileSync(join(ROOT, LOG_BASELINE_PATH), "utf8")) as { raw_console_sites: Record<string, number> };

const referencedMemo = new Map<string, ReadonlySet<string>>();
const referencedLive = liveTablesReferenced(orgTables);
const textMemo = new Map<string, string | undefined>();
const live: MatrixInputs = {
  retrievalEntries: retrieval.entries.map((e) => ({ id: e.id, status: e.status })),
  retrievalScan: retrieval.scan,
  cacheRows: cache.org_dependent.map((r) => ({ id: r.id, status: r.status })),
  logRawSites: logBaseline.raw_console_sites,
  classes,
  tablesReferenced: (paths) => {
    const key = [...paths].join("|");
    let found = referencedMemo.get(key);
    if (found === undefined) {
      found = referencedLive(paths);
      referencedMemo.set(key, found);
    }
    return found;
  },
  fileText: (rel) => {
    if (!textMemo.has(rel)) textMemo.set(rel, readText(rel));
    return textMemo.get(rel);
  },
  registerSchema: (rel) => {
    const text = readText(rel);
    if (text === undefined) return undefined;
    try {
      return (JSON.parse(text) as { schema?: string }).schema;
    } catch {
      return undefined;
    }
  }
};

const clone = (): Matrix => JSON.parse(JSON.stringify(matrix)) as Matrix;
function mutated(change: (m: Matrix) => void): Matrix {
  const copy = clone();
  change(copy);
  return copy;
}
const surfaceOf = (m: Matrix, id: string): MatrixSurface => m.surfaces.find((s) => s.id === id) as MatrixSurface;
const problemsOf = (m: Matrix, inputs: MatrixInputs = live, checkRunbook = false): string[] => checkMatrix(m, inputs, { pinned: PINNED, checkRunbook });
function expectProblem(problems: string[], rule: string, fragment: string): void {
  expect(problems.filter((p) => p.startsWith(`${rule}:`) && p.includes(fragment)), `forventet ${rule} med «${fragment}», fikk:\n${problems.join("\n")}`).not.toHaveLength(0);
}

describe("isolasjonsmatrisen er konsistent med registre, tester og tabellklasser", () => {
  it("ingen brudd (format, testfiler, statusens ærlighet, retrieval, tabeller, cache, logger, pinnet status, registre)", () => {
    expect(problemsOf(matrix)).toEqual([]);
  });

  it("runbooken finnes, matrisen peker på den, og den nevner hver flate i backticks (en ny flate uten omtale i runbooken feller)", () => {
    expect(matrix.runbook).toBe(RUNBOOK_PATH);
    expect(problemsOf(matrix, live, true)).toEqual([]);
  });

  it("flatene er nøyaktig de påkrevde, og hver flate bærer sin pinnede status", () => {
    expect(matrix.surfaces.map((s) => s.id).sort()).toEqual([...REQUIRED_SURFACES].sort());
    expect(Object.keys(PINNED).sort()).toEqual([...REQUIRED_SURFACES].sort());
    for (const surface of matrix.surfaces) expect(surface.status, surface.id).toBe((PINNED[surface.id] as PinnedSurface).status);
  });

  it("vakten er ikke blind: klassifiseringen, registrene og skanneren gir reelle tall", () => {
    expect(orgTables.size).toBeGreaterThan(190);
    expect(retrieval.entries.length).toBeGreaterThan(40);
    expect(cache.org_dependent.length).toBeGreaterThan(40);
    expect(Object.keys(logBaseline.raw_console_sites).length).toBeGreaterThan(10);
    for (const id of ["memory_retrieval", "knowledge_retrieval", "vision_retrieval", "conversation_context_retrieval"]) {
      const surface = surfaceOf(matrix, id);
      expect(live.tablesReferenced(surface.retrieval?.scan_paths ?? []).size, id).toBeGreaterThan(5);
      expect(surface.tables?.names?.length ?? 0, id).toBeGreaterThan(5);
    }
  });

  it("hver ORG_OWNED-tabell er dekket av database- og restore-flaten på klassenivå, og de eksplisitt koblede tabellene er en ekte delmengde", () => {
    const whole = matrix.surfaces.filter((s) => s.tables?.all_org_owned === true).map((s) => s.id).sort();
    expect(whole).toEqual(["db_escape", "restore"]);
    const explicit = new Set(matrix.surfaces.flatMap((s) => s.tables?.names ?? []));
    expect(explicit.size).toBeGreaterThan(40);
    for (const table of explicit) expect(orgTables.has(table), table).toBe(true);
    expect(explicit.size).toBeLessThan(orgTables.size);
  });

  it("alle koblede flater peker på registrene som finnes, og kun disse tre registrene brukes", () => {
    const used = new Set(matrix.surfaces.flatMap((s) => s.registers ?? []));
    expect([...used].sort()).toEqual(["config/security/cache-register.json", "config/security/log-sink-baseline.json", "config/security/retrieval-register.json"]);
  });

  it("filen bærer ingen e-postadresser, personnavn-felt eller hemmelighetsformer (repoet er offentlig)", () => {
    const raw = readFileSync(join(ROOT, MATRIX_PATH), "utf8");
    expect(raw).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(raw).not.toMatch(/(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{12,}|-----BEGIN|ghp_[A-Za-z0-9]{20,})/);
    expect(raw).not.toMatch(/\bhttps?:\/\//);
  });
});

describe("selvtester: skanneren som kobler tabeller til retrieval-koden ser SQL, ikke ord", () => {
  const candidates = new Set(["memory_items", "tasks", "events", "organizations"]);
  const scan = (text: string): string[] => [...tablesInSourceText("x.ts", text, candidates)].sort();

  it("FROM, JOIN, INTO og UPDATE i en streng- eller malliteral gir treff, også over flere linjer og med skjemaprefiks", () => {
    expect(scan('const q = "SELECT id FROM memory_items WHERE tenant_id = $1";')).toEqual(["memory_items"]);
    expect(scan("const q = `SELECT 1\n  FROM   public.tasks t\n  JOIN memory_items m ON m.id = t.id`;")).toEqual(["memory_items", "tasks"]);
    expect(scan('const a = "INSERT INTO tasks (id) VALUES ($1)"; const b = "UPDATE memory_items SET x = 1";')).toEqual(["memory_items", "tasks"]);
    expect(scan('const q = "select * from memory_items";')).toEqual(["memory_items"]);
  });

  it("en kommentar, en identifikator, et ord i en liste og et ikke-ORG-navn gir ingen treff", () => {
    expect(scan("// SELECT * FROM memory_items\nconst x = 1;")).toEqual([]);
    expect(scan('const words = ["events", "organizations", "tasks"];')).toEqual([]);
    expect(scan('const q = "SELECT id FROM some_other_table";')).toEqual([]);
    expect(scan("const memory_items = 1; const tasks = 2;")).toEqual([]);
  });

  it("begrensning (dokumentert): en tabell satt inn fra en variabel i SQL-en sees ikke", () => {
    expect(scan("const q = `SELECT 1 FROM ${table} WHERE tenant_id = $1`;")).toEqual([]);
  });
});

describe("selvtester: vakten feller hver av disse endringene (kontrollen over viser at uten endring er alt grønt)", () => {
  const lastSurface = (m: Matrix): MatrixSurface => m.surfaces[m.surfaces.length - 1] as MatrixSurface;

  describe("X1 format", () => {
    it("ukjent status, ukjent flatenøkkel, duplisert id, fjernet påkrevd flate og ukjent toppnøkkel", () => {
      expectProblem(problemsOf(mutated((m) => ((surfaceOf(m, "logs") as { status: string }).status = "VERIFIED"))), "X1", "ugyldig status");
      expectProblem(problemsOf(mutated((m) => ((surfaceOf(m, "logs") as unknown as Record<string, unknown>)["test"] = []))), "X1", "ukjent nøkkel test");
      expectProblem(problemsOf(mutated((m) => m.surfaces.push({ ...(surfaceOf(m, "logs") as MatrixSurface) }))), "X1", "duplisert flate logs");
      expectProblem(problemsOf(mutated((m) => (m.surfaces = m.surfaces.filter((s) => s.id !== "restore")))), "X1", "påkrevde flaten restore");
      expectProblem(problemsOf(mutated((m) => ((m as unknown as Record<string, unknown>)["extra"] = 1))), "X1", "ukjent toppnøkkel extra");
    });

    it("manglende skjema, tom proof, for kort hull-tekst og statuser som ikke er de tre", () => {
      expectProblem(problemsOf(mutated((m) => (m.schema = "jarvis.isolation-matrix/2"))), "X1", "ukjent skjema");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").proof = "kort"))), "X1", "proof mangler");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").gaps[0]!.text = "kort"))), "X1", "hull mangler tekst");
      expectProblem(problemsOf(mutated((m) => m.statuses.push("VERIFIED"))), "X1", "statuses må være");
    });

    it("runbooken: en flate som ikke er nevnt i backticks, en runbook som mangler og en matrise som peker et annet sted feller (og uten runbook-sjekken er det ingen runbook-funn)", () => {
      const runbook = live.fileText(RUNBOOK_PATH) as string;
      expect(runbook).toContain("`db_escape`");
      const withRunbook = (text: string | undefined): MatrixInputs => ({ ...live, fileText: (rel) => (rel === RUNBOOK_PATH ? text : live.fileText(rel)) });
      expectProblem(problemsOf(matrix, withRunbook(runbook.replaceAll("`db_escape`", "db_escape")), true), "X1", "nevner ikke flaten `db_escape`");
      expectProblem(problemsOf(matrix, withRunbook(undefined), true), "X1", `runbooken ${RUNBOOK_PATH} finnes ikke`);
      expectProblem(problemsOf(mutated((m) => (m.runbook = "docs/runbooks/ANNET.md")), live, true), "X1", `må peke på ${RUNBOOK_PATH}`);
      expect(problemsOf(matrix, withRunbook(undefined), false).filter((p) => p.includes("runbook"))).toEqual([]);
    });
  });

  describe("X2 testfiler", () => {
    it("en testfil som ikke finnes, ligger utenfor vitest, har feil sti eller er oppført to ganger", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("modules/core/test/finnes-ikke.test.ts"))), "X2", "finnes ikke");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("docs/runbooks/WPMC8A_SCHEMA_CLASSIFICATION.md"))), "X2", "plukker opp");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("modules/core/src/index.ts"))), "X2", "plukker opp");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("modules/core/test/../test/mc8a-baseline-ratchet.test.ts"))), "X2", "repo-relativ");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("/etc/passwd"))), "X2", "repo-relativ");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "db_escape").tests.push("modules/core/test/mc8a-baseline-ratchet.test.ts"))), "X2", "oppført to ganger");
    });

    it("en fil uten testtilfeller og en fil med betingelsesløs skip eller todo feller; en betinget skip (skipIf) gjør ikke", () => {
      const target = "modules/core/test/mc8a-baseline-ratchet.test.ts";
      const withText = (text: string): MatrixInputs => ({ ...live, fileText: (rel) => (rel === target ? text : live.fileText(rel)) });
      expectProblem(problemsOf(matrix, withText("export const x = 1;")), "X2", "ingen testtilfeller");
      expectProblem(problemsOf(matrix, withText('describe.skip("a", () => { it("b", () => {}); });')), "X2", "skip");
      expectProblem(problemsOf(matrix, withText('it("a", () => {}); it.todo("b");')), "X2", "skip");
      expectProblem(problemsOf(matrix, withText('xit("a", () => {});')), "X2", "ingen testtilfeller");
      expect(problemsOf(matrix, withText('it("a", () => {}); it.skipIf(process.platform === "win32")("b", () => {});')).filter((p) => p.startsWith("X2:"))).toEqual([]);
      expect(problemsOf(matrix, withText('it.each([1, 2])("a %s", () => {});')).filter((p) => p.startsWith("X2:"))).toEqual([]);
    });
  });

  describe("X3 statusens ærlighet", () => {
    it("PROVEN_HERMETIC med hull, PARTIAL uten hull, NOT_BUILT med tester og PROVEN_HERMETIC uten tester feller", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "restore").gaps.push({ text: "et hull som ikke er oppført fra før (tjue tegn)" }))), "X3", "restore: PROVEN_HERMETIC kan ikke ha hull");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "object_storage").gaps = []))), "X3", "object_storage: PARTIAL uten hull");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "cross_org_shares").tests = ["modules/core/test/mc8a-baseline-ratchet.test.ts"]))), "X3", "NOT_BUILT kan ikke ha tester");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "cross_org_shares").gaps = []))), "X3", "NOT_BUILT uten begrunnelse");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "restore").tests = []))), "X3", "PROVEN_HERMETIC uten en eneste test");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "object_storage").tests = []))), "X3", "PARTIAL uten en eneste test");
    });
  });

  describe("X4 retrieval", () => {
    const entry = (id: string, status = "WIRED"): { id: string; status: string } => ({ id, status });

    it("en NY retrieval-inngang uten flate feller, og en inngang som to flater krever feller", () => {
      expectProblem(problemsOf(matrix, { ...live, retrievalEntries: [...live.retrievalEntries, entry("billing:Invoices.list")] }), "X4", "billing:Invoices.list er ikke koblet til noen flate");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").retrieval!.entry_id_prefixes.push("memory:"))), "X4", "hører til flere flater");
    });

    it("en ny PARTIAL-inngang uten hull feller, og en WIRED som blir PARTIAL på en PROVEN-flate feller", () => {
      const inputs = { ...live, retrievalEntries: [...live.retrievalEntries, entry("memory:MemoryNew.list", "PARTIAL")] };
      expectProblem(problemsOf(matrix, inputs), "X4", "mangler hull med ref memory:MemoryNew.list");
      const proven = mutated((m) => {
        const s = surfaceOf(m, "memory_retrieval");
        s.status = "PROVEN_HERMETIC";
        s.gaps = [];
      });
      expectProblem(problemsOf(proven), "X4", "memory_retrieval er PROVEN_HERMETIC men memory:MemoryJsonExporter er PARTIAL");
    });

    it("et dødt prefiks, et hull som peker på et ukjent eller ikke lenger PARTIAL-inngang, og et hull på feil flate feller", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").retrieval!.entry_id_prefixes.push("nonexistent:"))), "X4", "dødt prefiks");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "memory_retrieval").gaps.push({ ref: "memory:Slettet.symbol", text: "et hull som peker på en inngang som ikke finnes lenger" }))), "X4", "ikke finnes i retrieval-registeret");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "memory_retrieval").gaps.push({ ref: "memory:MemoryRetriever.search", text: "et hull for en inngang som er WIRED (ikke lenger PARTIAL)" }))), "X4", "ikke lenger PARTIAL");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").gaps.push({ ref: "memory:MemoryJsonExporter", text: "et hull som hører til en annen flate (memory)" }))), "X4", "hører til en annen flate");
    });

    it("en ny skannerrot i registeret uten flate feller, og en scan_path som registeret ikke har feller", () => {
      expectProblem(problemsOf(matrix, { ...live, retrievalScan: { roots: [...live.retrievalScan.roots, "modules/billing/src"], files: live.retrievalScan.files } }), "X4", "skannerroten modules/billing/src");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").retrieval!.scan_paths.push("modules/ukjent/src"))), "X4", "står ikke i retrieval-registerets skannerroter");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").retrieval!.scan_paths.push("modules/memory/src"))), "X4", "tildelt flere flater");
    });
  });

  describe("X5 tabeller", () => {
    it("en NY ORG-tabell som retrieval-koden leser feller (kilden leser en tabell flaten ikke har koblet)", () => {
      const inputs: MatrixInputs = { ...live, tablesReferenced: (paths) => new Set([...live.tablesReferenced(paths), ...(paths.includes("modules/vision/src") ? ["cost_events"] : [])]) };
      expectProblem(problemsOf(matrix, inputs), "X5", "vision_retrieval: kilden leser/skriver ORG-tabellen cost_events");
    });

    it("en tabell flaten har koblet men ingen SQL nevner, en tabell som ikke finnes og en som ikke er ORG feller", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").tables!.names!.push("zzz_cost_events"))), "X5", "finnes ikke i klassifiseringen");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").tables!.names!.push("people"))), "X5", "er USER_OWNED, ikke ORG_OWNED");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").tables!.names!.push("platform_secret_registry"))), "X5", "er PLATFORM, ikke ORG_OWNED");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "vision_retrieval").tables!.names!.push("cost_events"))), "X5", "ingen SQL i modules/vision/src nevner den");
    });

    it("usortert eller duplisert liste, all_org_owned på en annen flate og manglende all_org_owned feller", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "secret_resolution").tables!.names!.reverse())), "X5", "må være sortert");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "secret_resolution").tables!.names!.push("secret_refs"))), "X5", "duplisert tabell");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").tables!.all_org_owned = true))), "X5", "all_org_owned er forbeholdt");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "restore").tables = { names: ["audit_events"] }))), "X5", "må ha tables.all_org_owned=true");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "restore").tables = { all_org_owned: true, names: ["audit_events"] }))), "X5", "kan ikke kombineres");
    });

    it("en eksplisitt kobling som ingen av flatens tester nevner er pynt og feller", () => {
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "policy_rules").tables!.names!.push("zzz_never_mentioned"))), "X5", "finnes ikke i klassifiseringen");
      const pynt = { ...live, classes: new Map([...live.classes, ["zzz_never_mentioned", "ORG_OWNED"]]) };
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "policy_rules").tables!.names!.push("zzz_never_mentioned")), pynt), "X5", "ingen av flatens tester nevner tabellen zzz_never_mentioned");
    });

    it("en retrieval-flate der skanneren ikke finner noen tabeller er blind og feller", () => {
      expectProblem(problemsOf(matrix, { ...live, tablesReferenced: () => new Set() }), "X5", "ingen ORG-tabeller funnet i kilden");
    });
  });

  describe("X6 cache", () => {
    it("en NY DEFERRED-cache uten hull, en ukjent cache-status og et hull som peker på en fjernet eller ikke lenger DEFERRED rad feller", () => {
      const row = { id: "modules/x/src/y.ts::Y.cache", status: "DEFERRED" };
      expectProblem(problemsOf(matrix, { ...live, cacheRows: [...live.cacheRows, row] }), "X6", "mangler hull med ref modules/x/src/y.ts::Y.cache");
      expectProblem(problemsOf(matrix, { ...live, cacheRows: [...live.cacheRows, { id: "modules/x/src/y.ts::Y.c2", status: "WHATEVER" }] }), "X6", "ukjent status WHATEVER");
      expectProblem(problemsOf(matrix, { ...live, cacheRows: live.cacheRows.filter((r) => !r.id.endsWith("KnowledgeSyncRunner.nextDue")) }), "X6", "ikke finnes i cache-registeret");
      expectProblem(problemsOf(matrix, { ...live, cacheRows: live.cacheRows.map((r) => (r.id.endsWith("KnowledgeSyncRunner.nextDue") ? { ...r, status: "HELPER" } : r)) }), "X6", "ikke lenger DEFERRED");
    });

    it("cache_keys som PROVEN_HERMETIC mens en cache er DEFERRED, et tomt register og et cache-hull på feil flate feller", () => {
      const proven = mutated((m) => (surfaceOf(m, "cache_keys").status = "PROVEN_HERMETIC"));
      expectProblem(problemsOf(proven), "X6", "cache_keys er PROVEN_HERMETIC");
      expectProblem(problemsOf(matrix, { ...live, cacheRows: [] }), "X6", "ingen org-avhengige rader");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "logs").gaps.push({ ref: "modules/x/src/y.ts::Y.cache", text: "et cache-hull som ligger på feil flate (logs)" }))), "X6", "hører til cache_keys");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "cache_keys").registers = []))), "X6", "registers må nevne");
    });
  });

  describe("X7 logger", () => {
    it("rå console-kall i baselinen mens logs er PROVEN_HERMETIC eller uten hull feller, og et hull for en tom baseline feller", () => {
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").status = "PROVEN_HERMETIC"))), "X7", "logs er PROVEN_HERMETIC");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").gaps = surfaceOf(m, "logs").gaps.filter((g) => g.ref === undefined)))), "X7", "mangler hull med ref");
      expectProblem(problemsOf(matrix, { ...live, logRawSites: {} }), "X7", "er ikke lenger sant");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").registers = []))), "X7", "registers må nevne");
    });
  });

  describe("X8 pinnet status og kjernebevis", () => {
    it("en endret status, et fjernet kjernebevis og en ny, upinnet flate feller (en oppgradering krever en endring i testkoden)", () => {
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "logs").status = "NOT_BUILT"))), "X8", "logs: status NOT_BUILT avviker fra den pinnede PARTIAL");
      expectProblem(problemsOf(mutated((m) => (surfaceOf(m, "restore").tests = surfaceOf(m, "restore").tests.filter((t) => !t.endsWith("mc8b-restore-flow.test.ts"))))), "X8", "kjernebeviset apps/api/test/mc8b-restore-flow.test.ts");
      expectProblem(problemsOf(mutated((m) => m.surfaces.push({ ...lastSurface(m), id: "ny_flate" }))), "X8", "flaten ny_flate er ikke pinnet");
      expectProblem(checkMatrix(mutated((m) => (m.surfaces = m.surfaces.filter((s) => s.id !== "logs"))), live, { pinned: PINNED }), "X8", "den pinnede flaten logs finnes ikke");
    });
  });

  describe("X9 registre", () => {
    it("et register som ikke finnes, har feil skjema eller er ukjent feller", () => {
      expectProblem(problemsOf(matrix, { ...live, registerSchema: (rel) => (rel.endsWith("cache-register.json") ? undefined : live.registerSchema(rel)) }), "X9", "finnes ikke");
      expectProblem(problemsOf(matrix, { ...live, registerSchema: (rel) => (rel.endsWith("cache-register.json") ? "jarvis.cache-register/9" : live.registerSchema(rel)) }), "X9", "har skjema jarvis.cache-register/9");
      expectProblem(problemsOf(mutated((m) => surfaceOf(m, "logs").registers!.push("config/security/annet.json"))), "X9", "ukjent register");
    });
  });
});
