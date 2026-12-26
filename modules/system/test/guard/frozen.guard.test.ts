import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { readProductionSources, scanFrozenSurface, selfModificationMutators, type ScannedSource } from "../../src/frozen.ts";

/**
 * Skanneren EV-02 bruker for å vise at kodeveien til selvendring ikke finnes: prøvd mot syntetisk kildetekst (så den FEILER når en kodevei dukker opp, aldri en stille tom skanning)
 * og mot de ekte kildene (så den faktisk ser dem). At oppførselen er den samme i de ekte prosessene, bevises av flyten EV-02.
 */

const MUTATORS = ["SelfModificationService", "SelfModificationTransport", "selfModificationToolDefinitions", "HttpSelfModificationGithubClient"];
const source = (file: string, text: string): ScannedSource => ({ file, text });
const scan = (...files: ScannedSource[]) => scanFrozenSurface(files, MUTATORS);

describe("scanFrozenSurface: rene regler er lov, utførende deler gir funn", () => {
  it("en import av rene regler gir ingen funn og regnes som importør", () => {
    const result = scan(source("apps/api/src/ev0-boot.ts", 'import { ChangeLedger, isValidMinVersion, loadConstitution } from "@jarvis/self-modification";\n'));
    expect(result.findings).toEqual([]);
    expect(result.importers).toEqual(["apps/api/src/ev0-boot.ts"]);
  });

  it("importerer en fil tjenesten, transporten eller GitHub-klienten, er det et funn (også med alias, type-modifikator og flere linjer)", () => {
    const result = scan(
      source("apps/api/src/a.ts", 'import { SelfModificationService } from "@jarvis/self-modification";\n'),
      source("apps/api/src/b.ts", 'import { SelfModificationTransport as T } from "../../../modules/self-modification/src/index.ts";\n'),
      source("modules/x/src/c.ts", 'import {\n  ChangeLedger,\n  type HttpSelfModificationGithubClient,\n  selfModificationToolDefinitions\n} from "@jarvis/self-modification";\n'),
      source("modules/x/src/ok.ts", 'import { ChangeLedger } from "@jarvis/self-modification";\nimport { other } from "./other.ts";\n')
    );
    expect(result.findings).toEqual([
      "import:apps/api/src/a.ts:SelfModificationService",
      "import:apps/api/src/b.ts:SelfModificationTransport",
      "import:modules/x/src/c.ts:HttpSelfModificationGithubClient",
      "import:modules/x/src/c.ts:selfModificationToolDefinitions"
    ]);
  });

  it("namespace-import, re-eksport av alt og dynamisk import kan ikke følges navn for navn og er funn", () => {
    const result = scan(
      source("apps/api/src/ns.ts", 'import * as sm from "@jarvis/self-modification";\n'),
      source("modules/x/src/re.ts", 'export * from "@jarvis/self-modification";\n'),
      source("modules/x/src/dyn.ts", 'const mod = await import("@jarvis/self-modification");\n'),
      source("modules/x/src/req.ts", 'const mod = require("../../self-modification/src/index.ts");\n')
    );
    expect(result.findings).toEqual([
      "dynamic_import:modules/x/src/dyn.ts",
      "dynamic_import:modules/x/src/req.ts",
      "namespace_import:apps/api/src/ns.ts",
      "namespace_import:modules/x/src/re.ts"
    ]);
  });

  it("konstruksjon, verktøyregistrering og handlernøkler i api-et er funn; modulens egen kode og kommentarer er det ikke", () => {
    const result = scan(
      source("apps/api/src/main.ts", "const svc = new SelfModificationService(deps);\nnew TelegramCommandPoller(t, c, { approveSelfMod: async () => 'x', rejectSelfMod: async () => 'y' }, send);\n"),
      source("modules/x/src/reg.ts", 'const def = { tool_id: "self_modification", action: "propose_code_change" };\n'),
      source("modules/self-modification/src/service.ts", "export class SelfModificationService {}\nconst self = new SelfModificationService(deps);\n"),
      source("modules/tool-gateway/src/live-transports.ts", "approveSelfMod?(requestId: string): Promise<string>;\n"),
      source("apps/api/src/comment.ts", "// `SelfModificationService` konstrueres IKKE, og `/godkjenn` har ingen handler (selvendring er frosset).\n")
    );
    expect(result.findings).toEqual(["construct:apps/api/src/main.ts", "poller_handler:apps/api/src/main.ts", "tool_registration:modules/x/src/reg.ts"]);
  });

  it("tabellene selvendringen bruker: forespørselstabellen (også en ren lesing) og skriving til endringsregisteret er funn; lesing av endringsregisteret og modulens egen kode er det ikke", () => {
    const result = scan(
      source("apps/api/src/job-read.ts", 'await pool.query("SELECT count(*) FROM self_modification_requests");\n'),
      source("apps/api/src/job-write.ts", "await pool.query(`INSERT INTO evolution_change_ledger (change_id) VALUES ($1)`, [id]);\n"),
      source("modules/x/src/job-update.ts", 'await pool.query("update public.evolution_change_ledger SET decision = $1");\n'),
      source("modules/x/src/job-delete.ts", 'await pool.query(`DELETE FROM "evolution_change_ledger"`);\n'),
      source("apps/api/src/reader.ts", 'await pool.query("SELECT decision, count(*)::int AS n FROM evolution_change_ledger GROUP BY decision");\n'),
      source("modules/self-modification/src/service.ts", 'await pool.query("INSERT INTO self_modification_requests (request_id) VALUES ($1)");\nawait pool.query("INSERT INTO evolution_change_ledger (change_id) VALUES ($1)");\n')
    );
    expect(result.findings).toEqual([
      "ledger_write:apps/api/src/job-write.ts",
      "ledger_write:modules/x/src/job-delete.ts",
      "ledger_write:modules/x/src/job-update.ts",
      "request_table:apps/api/src/job-read.ts"
    ]);
  });
});

describe("slettingens ene unntak for forespørselstabellen", () => {
  const PLAN = "modules/erasure/src/plan.ts";
  const CATALOGUE = "modules/erasure/src/memory-data-plan.ts";
  const redaction = "await rewrite(client, mode, `UPDATE self_modification_requests SET summary = '${REDACTED_TASK_GOAL}'`, where, values);\n";
  const listed = '{ id: "self_modification_history", tables: ["self_modification_requests"], }\n';

  it("tømmingen av sammendraget og katalograden er tillatt, hver i sin fil", () => {
    expect(scan(source(PLAN, redaction), source(CATALOGUE, listed)).findings).toEqual([]);
  });

  it("alt annet er fortsatt funn: en annen kolonne, en lesing, den samme setningen i en annen fil eller en annen katalograd", () => {
    const widened = "await rewrite(client, mode, `UPDATE self_modification_requests SET summary = '${REDACTED_TASK_GOAL}', status = 'approved'`, where, values);\n";
    expect(scan(source(PLAN, widened)).findings).toEqual([`request_table:${PLAN}`]);
    expect(scan(source(PLAN, `${redaction}await client.query("SELECT summary FROM self_modification_requests");\n`)).findings).toEqual([`request_table:${PLAN}`]);
    expect(scan(source("modules/erasure/src/other.ts", redaction)).findings).toEqual(["request_table:modules/erasure/src/other.ts"]);
    expect(scan(source(CATALOGUE, redaction)).findings).toEqual([`request_table:${CATALOGUE}`]);
    expect(scan(source(PLAN, listed)).findings).toEqual([`request_table:${PLAN}`]);
    expect(scan(source(CATALOGUE, `${listed}const extra = { tables: ["self_modification_requests"] };\n`)).findings).toEqual([`request_table:${CATALOGUE}`]);
  });
});

/**
 * Avgrensningen, låst slik den er i dag: hva skanneren finner og ikke finner. Listen over det den IKKE finner er blindsonene i runbooken («Kjente hull (SYS2a)»); endres skanneren, skal denne listen og
 * runbooken endres sammen, så ingen tror den dekker mer (eller mindre) enn den gjør. Hver variant er en syntetisk kodebit i en api-fil.
 */
describe("avgrensningen: hva skanneren finner og ikke finner i dag", () => {
  const FILE = "apps/api/src/probe.ts";
  type Variant = readonly [what: string, text: string, findings: readonly string[]];

  const FOUND: readonly Variant[] = [
    ["konstruksjon", "const s = new SelfModificationService(pool);", [`construct:${FILE}`]],
    ["konstruksjon over to linjer", "const s = new\n  SelfModificationService(pool);", [`construct:${FILE}`]],
    ["navngitt import", 'import { SelfModificationService } from "@jarvis/self-modification";', [`import:${FILE}:SelfModificationService`]],
    ["navngitt import med alias", 'import { SelfModificationService as SM } from "@jarvis/self-modification";', [`import:${FILE}:SelfModificationService`]],
    ["navngitt import over flere linjer", 'import {\n  other,\n  SelfModificationService,\n} from "@jarvis/self-modification";', [`import:${FILE}:SelfModificationService`]],
    ["namespace-import", 'import * as sm from "@jarvis/self-modification";', [`namespace_import:${FILE}`]],
    ["relativ sti til en utførende fil", 'import { SelfModificationTransport } from "../../self-modification/src/transport.ts";', [`import:${FILE}:SelfModificationTransport`]],
    ["re-eksport av alt", 'export * from "@jarvis/self-modification";', [`namespace_import:${FILE}`]],
    ["navngitt re-eksport", 'export { SelfModificationService } from "@jarvis/self-modification";', [`import:${FILE}:SelfModificationService`]],
    ["dynamisk import med literal", 'const m = await import("@jarvis/self-modification");', [`dynamic_import:${FILE}`]],
    ["require med literal", 'const m = require("@jarvis/self-modification");', [`dynamic_import:${FILE}`]],
    ["verktøyregistrering", '{ tool_id: "self_modification", action: "propose" }', [`tool_registration:${FILE}`]],
    ["verktøyregistrering med enkle anførselstegn", "{ tool_id: 'self_modification' }", [`tool_registration:${FILE}`]],
    ["handlernøkkel i api-et", 'new TelegramCommandPoller(t, c, { approveSelfMod: async () => "x" }, send)', [`poller_handler:${FILE}`]]
  ];

  const NOT_FOUND: readonly Variant[] = [
    ["spesifikator satt sammen av biter", 'const m = await import("@jarvis/self-" + "modification");', []],
    ["spesifikator som mal-streng", 'const m = await import(`@jarvis/self-${"modification"}`);', []],
    ["spesifikator i en const", 'const p = "@jarvis/self-modification"; const m = await import(p);', []],
    ["konstruksjon via namespace-medlem etter en import som ikke er literal", "const m = await import(p); const s = new m.SelfModificationService(pool);", []],
    ["konstruksjon via omdøpt destrukturering etter en import som ikke er literal", "const { SelfModificationService: S } = await import(p); const s = new S(pool);", []],
    ["verktøy-id i en const", 'const ID = "self_modification"; reg({ tool_id: ID, action: "propose" })', []],
    ["verktøy-id satt sammen av biter", "reg({ tool_id: `self_${'modification'}` })", []],
    ["verktøy-id som nøkkel i anførselstegn", '{ "tool_id": "self_modification" }', []],
    ["handlernøkkel satt sammen av biter", 'const h = { ["approve" + "SelfMod"]: async () => "x" };', []]
  ];

  it.each(FOUND)("finner: %s", (_what, text, findings) => {
    expect(scan(source(FILE, text)).findings).toEqual(findings);
  });

  it.each(NOT_FOUND)("finner IKKE: %s", (_what, text, findings) => {
    expect(scan(source(FILE, text)).findings).toEqual(findings);
  });

  it("finner heller ikke en handlernøkkel utenfor apps/, og en import av rene regler er aldri et funn", () => {
    const outside = scan(source("modules/tool-gateway/src/zz.ts", 'new TelegramCommandPoller(t, c, { approveSelfMod: async () => "x" }, send)'));
    expect(outside.findings).toEqual([]);
    expect(scan(source(FILE, 'import { evaluateGates } from "@jarvis/self-modification";')).findings).toEqual([]);
  });

  it("filene skanneren aldri leser: mapper som heter test, build, generated og lignende, og endelsene cjs, cts og jsx", () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-sys-guard-frozen-"));
    try {
      for (const rel of ["seen.ts", "seen.mjs", "build/skipped.ts", "generated/skipped.ts", "fixtures/skipped.ts", "test/skipped.ts", "skipped.cjs", "skipped.cts", "skipped.jsx"]) {
        const full = join(root, "apps/a/src", rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, "const s = new SelfModificationService(pool);\n");
      }
      expect(readProductionSources(root).map((file) => file.file)).toEqual(["apps/a/src/seen.mjs", "apps/a/src/seen.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("de ekte kildene", () => {
  const files = readProductionSources();
  const mutators = selfModificationMutators();

  it("skanneren ser hele produksjonskoden, ikke tester eller avhengigheter", () => {
    const names = files.map((f) => f.file);
    expect(files.length).toBeGreaterThan(500);
    expect(names).toContain("apps/api/src/main.ts");
    expect(names).toContain("apps/api/src/worker-main.ts");
    expect(names).toContain("modules/tool-gateway/src/live-transports.ts");
    expect(names).toContain("modules/self-modification/src/service.ts");
    expect(names.filter((n) => n.includes("node_modules") || n.includes("/test/"))).toEqual([]);
  });

  it("de utførende eksportene leses fra modulen", () => {
    expect(mutators).toEqual(expect.arrayContaining(["SelfModificationService", "SelfModificationTransport", "selfModificationToolDefinitions", "HttpSelfModificationGithubClient", "ResolvingSelfModificationGithubClient"]));
    expect(mutators).not.toContain("ChangeLedger");
    expect(mutators).not.toContain("loadConstitution");
  });

  it("ingen produksjonskode utenfor modulen konstruerer tjenesten, registrerer verktøyene eller gir polleren handlere; importørene henter bare rene regler", () => {
    const result = scanFrozenSurface(files, mutators);
    expect(result.findings).toEqual([]);
    expect(result.importers).toEqual(expect.arrayContaining(["apps/api/src/ev0-boot.ts", "apps/api/src/evolution-source.ts", "apps/api/src/conversation.ts"]));
  });
});
