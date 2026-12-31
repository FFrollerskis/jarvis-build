import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { flagName, loadFlows, type FlowRow } from "../../src/flows.ts";
import { REPO_ROOT, SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { SERVICE_ENV } from "../../src/profile.ts";
import { VENDOR_REGISTRARS } from "../../src/world/vendors/index.ts";
import { analyzeFlowFile } from "../support/flow-file-rules.ts";

/**
 * RATCHET for flytregisteret (`config/system/flows.json`): de PINNEDE verdiene står her, i TESTKODEN (samme mønster som baseline-ratchetene i
 * modules/core), ikke i registerfilen. Registeret validerer seg selv, men den som endrer det kunne ellers senke ambisjonen i samme diff
 * (slette en rad, nedgradere en P1, fjerne klasse D-merket, flytte en `planned`-rad til `blocked_external`, eller sette `tenantProbe: false`)
 * uten at noe ble rødt.
 *
 * Tallene er NØYAKTIGE (`toBe`/`toEqual`), ikke `<=`: å FULLFØRE en flyt (planned -> tested, med testfil og `defineFlow`) MÅ senke `plannedMax`
 * (og `p1PlannedMax` for en P1) i samme commit, og en forbedret rad (en ny negativ test/tenant-probe) MÅ fjernes fra ID-listene under. Da blir ikke
 * luft stående igjen som plass for en senere regresjon, og en sidelengs endring (ett flagg opp på en rad, ett ned på en annen: samme antall)
 * fanges, fordi listene er ID-er og digesten dekker alle flaggene. En endring oppover, eller i matrisen, er en synlig, bevisst endring i diffen
 * som lead/arkitekten MÅ godkjenne; endre ikke verdiene uten eksplisitt godkjenning. Flytfilene under test/flows/** ligger utenfor standard-suiten
 * (tunge), så vakten under leser dem som syntakstrær (`test/support/flow-file-rules.ts`).
 */
const PINNED = {
  totalRows: 82,
  /** SHA-256 over de sorterte linjene `<id>|<prioritet>|<D>|<N>|<T>` (D = klasse D, N = har negativ test, T = har tenant-probe, `-` ellers). */
  rowsDigest: "cef5c5d3a3de4626ee560d8f671ddd80aae8361c3d39f7ae68956743876f1d2c",
  /** Antall `planned`-rader (nøyaktig): en ferdig flyt blir `tested` og senker tallet, i samme commit. */
  plannedMax: 44,
  /** P1-flyter som fortsatt er `planned` (nøyaktig). */
  p1PlannedMax: 7,
  /** Kun disse kan stå som `blocked_external` (krever ytre handling, med begrunnelse i `note`). */
  blockedExternalIds: ["MC-07", "VO-02"],
  /** Disse har en ekte flytfil og kan aldri nedgraderes; listen er NØYAKTIG settet av `tested`-rader. */
  testedIds: ["CH-01", "CH-02", "CH-03", "CH-07", "CO-01", "CO-02", "CO-04", "CO-05", "EV-02", "FI-01", "FI-02", "FI-04", "MC-01", "MC-02", "MC-03", "MC-04", "ME-01", "ME-03", "ME-04", "ME-05", "ME-06", "OP-01", "OP-02", "OP-03", "OP-05", "OP-07", "PO-01","PO-02", "PO-03", "PO-04", "PO-05", "PO-06", "PO-07", "UI-04", "UI-05", "XX-01"],
  /** `planned`-rader med delbevis (`partialProof`): NØYAKTIG disse har en flytfil uten å være `tested` (radtittelen dekker mer enn det som er koblet). */
  partialProofIds: ["CO-03", "CO-07", "FI-03", "KN-01", "ME-02", "OP-04", "OP-06", "PE-01", "XX-02", "XX-03", "XX-04"],
  /** Flyter uten kryss-tenant-probe (hver med forklaring i `note`) og flyter uten negativ test: NØYAKTIG disse radene (kan bare bli færre). */
  noTenantProbeIds: ["EV-02", "EV-03", "EV-04", "MC-09", "OP-01", "OP-03", "OP-06", "OP-08", "OP-09", "OP-14", "OP-15", "UI-02", "VO-02", "XX-01", "XX-02", "XX-04"],
  noNegativeIds: ["BZ-01", "EV-03", "EV-04", "GR-02", "MC-09", "ME-04", "PE-03", "SI-02", "SI-03", "UI-02", "VI-02", "VO-02"],
  /** Harnessens selvkontroll er den eneste flytfilen som ikke hører til en rad i matrisen (matrisen er planens flyter og er lukket). */
  selfCheckFile: "modules/system/test/flows/core/sys-selfcheck.flow.test.ts"
};

/** Forkortelsen i flytmatrisen (`fakes`) -> leverandør-id i FakeWorld. En tested flyt kan bare bruke fakes som finnes. */
const IMPLEMENTED_FAKES: Readonly<Record<string, string>> = { M: "model", TG: "telegram", GM: "google", GH: "github", ST: "stripe", SL: "slack", TW: "twilio", HA: "homeassistant", WS: "brave", HB: "heartbeat" };

const FLOWS_DIR = join(SYSTEM_PKG_DIR, "test", "flows");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}

/** Tekst uten linje- og blokkommentarer (naiv; kun for flagg-sjekken under, der en kommentar som nevner et flagg ikke skal telle). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/\s.*$/gm, "");
}

interface FlowFile {
  readonly path: string;
  readonly rel: string;
  readonly raw: string;
  readonly code: string;
}

function flowFiles(): FlowFile[] {
  if (!existsSync(FLOWS_DIR)) return [];
  return walk(FLOWS_DIR).map((path) => {
    const raw = readFileSync(path, "utf8");
    return { path, rel: relative(REPO_ROOT, path), raw, code: code(raw) };
  });
}

const rows = loadFlows().flows;
const byStatus = (status: FlowRow["status"]): FlowRow[] => rows.filter((r) => r.status === status);
const idsOf = (list: readonly FlowRow[]): string[] => list.map((r) => r.id).sort();

describe("flytregisteret: ratchet (kan bare bli bedre, og fremgang må pinnes)", () => {
  it("matrisen er lukket: 82 rader med fast id, prioritet, klasse D-merke og negativ-/tenant-probe-merke", () => {
    expect(rows).toHaveLength(PINNED.totalRows);
    const lines = rows.map((r) => `${r.id}|${r.priority}|${r.classD ? "D" : "-"}|${r.negative ? "N" : "-"}|${r.tenantProbe ? "T" : "-"}`).sort();
    const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
    expect(digest, "matrisen over systemflyter er endret (rad lagt til/fjernet, prioritet, klasse D, negativ-eller tenant-probe-merke endret): krever eksplisitt godkjenning, oppdater PINNED i denne filen").toBe(PINNED.rowsDigest);
  });

  it("planned er nøyaktig det pinnede tallet (kan bare gå ned, og fremgang må senke pinnen), tested er nøyaktig de pinnede, blocked_external kun de to kjente", () => {
    expect(byStatus("planned").length, "antall planned-flyter endret seg: å fullføre en flyt MÅ senke plannedMax i samme commit").toBe(PINNED.plannedMax);
    expect(byStatus("planned").filter((r) => r.priority === "P1").length, "antall planned P1-flyter endret seg: senk p1PlannedMax").toBe(PINNED.p1PlannedMax);
    expect(idsOf(byStatus("blocked_external"))).toEqual([...PINNED.blockedExternalIds].sort());
    expect(idsOf(byStatus("tested")), "settet av tested-flyter endret seg: legg den nye flyten til i testedIds (og senk plannedMax)").toEqual([...PINNED.testedIds].sort());
    expect(byStatus("tested").length + byStatus("planned").length + byStatus("blocked_external").length).toBe(rows.length);
    expect(idsOf(rows.filter((r) => r.partialProof)), "settet av planned-rader med delbevis endret seg: krever eksplisitt godkjenning").toEqual([...PINNED.partialProofIds].sort());
  });

  it("flyter uten tenant-probe og flyter uten negativ test er nøyaktig de pinnede ID-ene (en sidelengs bytte mellom to rader fanges)", () => {
    expect(idsOf(rows.filter((r) => !r.tenantProbe)), "settet av flyter uten tenant-probe endret seg: en forbedring fjernes fra noTenantProbeIds, en forverring er forbudt").toEqual([...PINNED.noTenantProbeIds].sort());
    expect(idsOf(rows.filter((r) => !r.negative)), "settet av flyter uten negativ test endret seg: en forbedring fjernes fra noNegativeIds, en forverring er forbudt").toEqual([...PINNED.noNegativeIds].sort());
  });

  it("hver rad har tenantProbe satt eksplisitt, og klasse D krever negativ test", () => {
    for (const row of rows) {
      expect(typeof row.tenantProbe, row.id).toBe("boolean");
      if (row.classD) expect(row.negative, `${row.id} er klasse D og må ha en negativ test`).toBe(true);
      if (!row.tenantProbe) expect(row.note, `${row.id} har ingen tenant-probe: forklar hvorfor i note`).toBeDefined();
    }
  });

  it("alle flaggnavn i registeret finnes i SERVICE_ENV for api eller worker (ingen oppdiktede flagg)", () => {
    const known = new Set([...SERVICE_ENV.api, ...SERVICE_ENV.worker]);
    for (const row of rows) for (const entry of row.flagsOn) expect(known.has(flagName(entry)), `${row.id}: ${flagName(entry)} står ikke i SERVICE_ENV`).toBe(true);
  });

  it("en tested flyt (og et delbevis) bruker bare fakes som finnes som registrert leverandør, og hver registrert leverandør har en forkortelse", () => {
    const registered = Object.keys(VENDOR_REGISTRARS);
    for (const row of rows.filter((r) => r.status === "tested" || r.partialProof)) {
      for (const fake of row.fakes) {
        const vendor = IMPLEMENTED_FAKES[fake];
        expect(vendor, `${row.id}: fake ${fake} finnes ikke ennå`).toBeDefined();
        expect(registered, `${row.id}: leverandør ${String(vendor)} er ikke registrert`).toContain(vendor);
      }
    }
    expect(Object.values(IMPLEMENTED_FAKES).sort()).toEqual(registered.sort());
  });
});

describe("flytfilene (test/flows/**) følger registeret (syntakstre, ikke regex)", () => {
  const files = flowFiles();
  const testedIds = byStatus("tested").map((r) => r.id);
  const fileIds = [...testedIds, ...rows.filter((r) => r.partialProof).map((r) => r.id)];
  const analyzed = files.map((file) => ({ file, facts: analyzeFlowFile(file.raw, file.rel) }));

  it("hver fil er en `<id>.flow.test.ts` med nøyaktig én defineFlow-literal (eller selvkontrollen), og hver tested rad (og hvert delbevis) har nøyaktig én fil", () => {
    const defined = new Map<string, string[]>();
    const selfChecks: string[] = [];
    for (const { file, facts } of analyzed) {
      expect(file.rel, `${file.rel}: kun *.flow.test.ts under test/flows (hjelpekode hører hjemme i src/ eller test/support/)`).toMatch(/\.flow\.test\.ts$/);
      if (facts.kind === "selfcheck") {
        selfChecks.push(file.rel);
        continue;
      }
      expect(facts.kind, `${file.rel}: nøyaktig én defineFlow("<ID>") med bokstavelig id`).toBe("flow");
      const id = facts.flowId as string;
      expect(file.rel.endsWith(`/${id.toLowerCase()}.flow.test.ts`), `${file.rel}: filnavnet skal være ${id.toLowerCase()}.flow.test.ts`).toBe(true);
      defined.set(id, [...(defined.get(id) ?? []), file.rel]);
    }
    for (const id of fileIds) expect(defined.get(id), `${id} er «tested» eller delbevist men har ingen flytfil`).toHaveLength(1);
    for (const id of defined.keys()) expect(fileIds, `${id} har en flytfil men raden er verken «tested» eller delbevist`).toContain(id);
    expect(selfChecks, "harnessens selvkontroll: nøyaktig én fil, på den pinnede stien").toEqual([PINNED.selfCheckFile]);
  });

  it("ingen regelbrudd i noen flytfil: alle tester via flow.*, sluttkontrollen som setning i en flyttest, afterAll stopper og kaller assertObligations", () => {
    for (const { file, facts } of analyzed) expect(facts.violations, `${file.rel}`).toEqual([]);
  });

  it("raden styrer forpliktelsene: negativ test og tenant-probe finnes i filen når raden krever dem (selvkontrollen krever begge)", () => {
    for (const { file, facts } of analyzed) {
      if (facts.kind === "selfcheck") {
        expect(facts.counts.negative, `${file.rel}: selvkontrollen krever flow.negative(`).toBeGreaterThan(0);
        expect(facts.counts.tenantProbe, `${file.rel}: selvkontrollen krever flow.tenantProbe(`).toBeGreaterThan(0);
        continue;
      }
      const row = rows.find((r) => r.id === facts.flowId) as FlowRow;
      if (row.negative) expect(facts.counts.negative, `${file.rel}: ${row.id} krever flow.negative(`).toBeGreaterThan(0);
      if (row.tenantProbe) expect(facts.counts.tenantProbe, `${file.rel}: ${row.id} krever flow.tenantProbe(`).toBeGreaterThan(0);
    }
  });

  it("flaggene en flytfil setter er deklarert i radens flagsOn", () => {
    for (const { file, facts } of analyzed) {
      if (facts.kind !== "flow") continue;
      const row = rows.find((r) => r.id === facts.flowId) as FlowRow;
      const declared = new Set(row.flagsOn.map(flagName));
      const used = new Set<string>(file.code.match(/\bJARVIS_[A-Z0-9_]+\b/g) ?? []);
      for (const block of file.code.matchAll(/\bflags:\s*\{([^}]*)\}/g)) for (const key of (block[1] as string).matchAll(/(?:^|[,{\s])([A-Z][A-Z0-9_]+)\s*:/g)) used.add(key[1] as string);
      for (const name of used) expect(declared.has(name), `${file.rel}: flagget ${name} står ikke i flagsOn for ${row.id}`).toBe(true);
    }
  });
});

describe("konfigurasjonen holder de tunge flytene utenfor standard-suiten", () => {
  const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

  it("vitest.config.ts ekskluderer flytfilene, og vitest.system.config.ts er eneste vei inn (én fil om gangen)", () => {
    expect(read("vitest.config.ts")).toMatch(/exclude:\s*\[[^\]]*"modules\/system\/test\/flows\/\*\*"/);
    const system = read("vitest.system.config.ts");
    expect(system).toMatch(/include:\s*\["modules\/system\/test\/flows\/\*\*\/\*\.test\.ts"\]/);
    expect(system).toMatch(/fileParallelism:\s*false/);
  });

  it("rot-skriptet test:system peker på systemkonfigurasjonen med én worker", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(scripts["test:system"]).toMatch(/--config vitest\.system\.config\.ts/);
    expect(scripts["test:system"]).toMatch(/--maxWorkers=1/);
  });
});
