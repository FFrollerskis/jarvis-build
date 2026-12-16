import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { flagName, loadFlows, type FlowRow } from "../../src/flows.ts";
import { REPO_ROOT, SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { SERVICE_ENV } from "../../src/profile.ts";
import { VENDOR_REGISTRARS } from "../../src/world/vendors/index.ts";

/**
 * RATCHET for flytregisteret (`config/system/flows.json`): de PINNEDE tallene står her, i TESTKODEN (samme mønster som baseline-ratchetene i
 * modules/core), ikke i registerfilen. Registeret validerer seg selv, men den som endrer det kunne ellers senke ambisjonen i samme diff
 * (slette en rad, nedgradere en P1, fjerne klasse D-merket, flytte en `planned`-rad til `blocked_external`, eller sette `tenantProbe: false`)
 * uten at noe ble rødt.
 *
 * Verdiene under er ØVRE GRENSER eller delmengder: å FULLFØRE en flyt (planned -> tested, med testfil og `defineFlow`) trenger ingen endring her.
 * Å endre et tall oppover, eller matrisen (digesten), er en synlig, bevisst endring i diffen som lead/arkitekten MÅ godkjenne; endre dem ikke
 * uten eksplisitt godkjenning. Flytfilene under test/flows/** ligger utenfor standard-suiten (tunge), så vakten under leser dem som tekst.
 */
const PINNED = {
  totalRows: 76,
  /** SHA-256 over de sorterte linjene `<id>|<prioritet>|<D = klasse D, - = ellers>`: en lagt-til/fjernet rad, endret prioritet eller klasse D gir en ny digest. */
  rowsDigest: "691b601a5a6d6a9671985dd7cef8e43d431e2a658f9d50f5294286aec5bc736c",
  /** `planned` kan bare gå ned (en ferdig flyt blir `tested`). */
  plannedMax: 71,
  /** P1-flyter som fortsatt er `planned`: kan bare gå ned. */
  p1PlannedMax: 23,
  /** Kun disse kan stå som `blocked_external` (krever ytre handling, med begrunnelse i `note`); et tak i tillegg så ingen `planned` kan gjemmes her. */
  blockedExternalIds: ["MC-07", "VO-02"],
  /** Disse har en ekte flytfil og kan aldri nedgraderes. `tested` kan bare vokse. */
  testedIds: ["CH-01", "CH-02", "XX-01"],
  /** Flyter uten kryss-tenant-probe (hver med forklaring i `note`) og flyter uten negativ test: kan bare gå ned. */
  noTenantProbeMax: 12,
  noNegativeMax: 17
};

/** Forkortelsen i flytmatrisen (`fakes`) -> leverandør-id i FakeWorld. En tested flyt kan bare bruke fakes som finnes. */
const IMPLEMENTED_FAKES: Readonly<Record<string, string>> = { M: "model", TG: "telegram" };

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

/** Tekst uten linje- og blokkommentarer (naiv, nok til å se at et kall faktisk står i koden og ikke bare i en kommentar). */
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

describe("flytregisteret: ratchet (kan bare bli bedre)", () => {
  it("matrisen er lukket: 76 rader med fast id, prioritet og klasse D-merke", () => {
    expect(rows).toHaveLength(PINNED.totalRows);
    const lines = rows.map((r) => `${r.id}|${r.priority}|${r.classD ? "D" : "-"}`).sort();
    const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
    expect(digest, "matrisen over systemflyter er endret (rad lagt til/fjernet, prioritet eller klasse D endret): krever eksplisitt godkjenning, oppdater PINNED i denne filen").toBe(PINNED.rowsDigest);
  });

  it("planned kan bare gå ned og tested bare opp; blocked_external er kun de to kjente", () => {
    expect(byStatus("planned").length).toBeLessThanOrEqual(PINNED.plannedMax);
    expect(byStatus("planned").filter((r) => r.priority === "P1").length).toBeLessThanOrEqual(PINNED.p1PlannedMax);
    for (const row of byStatus("blocked_external")) expect(PINNED.blockedExternalIds, `${row.id} kan ikke flyttes til blocked_external uten godkjenning`).toContain(row.id);
    for (const id of PINNED.testedIds) expect(rows.find((r) => r.id === id)?.status, `${id} er nedgradert fra tested`).toBe("tested");
    expect(byStatus("tested").length + byStatus("planned").length + byStatus("blocked_external").length).toBe(rows.length);
  });

  it("antall flyter uten tenant-probe eller uten negativ test kan bare gå ned", () => {
    expect(rows.filter((r) => !r.tenantProbe).length).toBeLessThanOrEqual(PINNED.noTenantProbeMax);
    expect(rows.filter((r) => !r.negative).length).toBeLessThanOrEqual(PINNED.noNegativeMax);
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

  it("en tested flyt bruker bare fakes som finnes som registrert leverandør, og hver registrert leverandør har en forkortelse", () => {
    const registered = Object.keys(VENDOR_REGISTRARS);
    for (const row of byStatus("tested")) {
      for (const fake of row.fakes) {
        const vendor = IMPLEMENTED_FAKES[fake];
        expect(vendor, `${row.id}: fake ${fake} finnes ikke ennå`).toBeDefined();
        expect(registered, `${row.id}: leverandør ${String(vendor)} er ikke registrert`).toContain(vendor);
      }
    }
    expect(Object.values(IMPLEMENTED_FAKES).sort()).toEqual(registered.sort());
  });
});

describe("flytfilene (test/flows/**) følger registeret", () => {
  const files = flowFiles();
  const testedIds = byStatus("tested").map((r) => r.id);

  it("hver fil er en `<id>.flow.test.ts` med nøyaktig én defineFlow-literal, og hver tested rad har nøyaktig én fil", () => {
    const defined = new Map<string, string[]>();
    for (const file of files) {
      expect(file.rel, `${file.rel}: kun *.flow.test.ts under test/flows (hjelpekode hører hjemme i src/ eller test/support/)`).toMatch(/\.flow\.test\.ts$/);
      expect(file.code.match(/\bdefineFlow\(/g)?.length ?? 0, `${file.rel}: nøyaktig én defineFlow(...)`).toBe(1);
      const match = /const flow = defineFlow\("([A-Z]{2}-\d{2})"\);/.exec(file.code);
      expect(match, `${file.rel}: «const flow = defineFlow("<ID>");» med bokstavelig id`).not.toBeNull();
      const id = match?.[1] as string;
      expect(file.rel.endsWith(`/${id.toLowerCase()}.flow.test.ts`), `${file.rel}: filnavnet skal være ${id.toLowerCase()}.flow.test.ts`).toBe(true);
      defined.set(id, [...(defined.get(id) ?? []), file.rel]);
    }
    for (const id of testedIds) expect(defined.get(id), `${id} er «tested» men har ingen flytfil`).toHaveLength(1);
    for (const id of defined.keys()) expect(testedIds, `${id} har en flytfil men raden er ikke «tested»`).toContain(id);
  });

  it("ingen hoppet over, fokusert, todo eller betinget test i flytfilene", () => {
    const banned = /\b(?:it|test|describe)\.(?:skip|todo|only|skipIf|runIf|fails|concurrent|each|for)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\bctx\.skip\b|\bcontext\.skip\b|\.skip\s*\(/;
    for (const file of files) expect(banned.test(file.raw), `${file.rel}: skip/only/todo/skipIf/runIf er forbudt i flytfiler`).toBe(false);
  });

  it("hver test i en flytfil er navngitt via flow.step/negative/tenantProbe (id i navnet, forpliktelsene telles)", () => {
    for (const file of files) {
      const stray = file.code.match(/\b(?:it|test)\s*\((?!\s*flow\.(?:step|negative|tenantProbe)\()/g);
      expect(stray, `${file.rel}: it(...)/test(...) uten flow.step/negative/tenantProbe`).toBeNull();
      expect(file.code, `${file.rel}: minst ett flow.step(`).toMatch(/\bflow\.step\(/);
    }
  });

  it("hver flytfil starter det ekte systemet, stopper det, tar sluttkontrollen og kaller assertObligations", () => {
    for (const file of files) {
      expect(file.code, `${file.rel}: System.create(`).toMatch(/\bSystem\.create\(/);
      expect(file.code, `${file.rel}: startApi(`).toMatch(/\.startApi\(/);
      expect(file.code, `${file.rel}: await system.stop() i afterAll`).toMatch(/afterAll\([\s\S]*\bawait\s+system\??\.stop\(\)/);
      expect(file.code, `${file.rel}: await system.assertClean() (ingen uventet egress, ingen hemmeligheter i logg)`).toMatch(/\bawait\s+system\.assertClean\(\)/);
      expect(file.code, `${file.rel}: await system.startupFailures() er tom`).toMatch(/expect\(await system\.startupFailures\(\)\)\.toEqual\(\[\]\)/);
      expect(file.code, `${file.rel}: flow.assertObligations() i afterAll`).toMatch(/afterAll\([\s\S]*\bflow\.assertObligations\(\)/);
    }
  });

  it("raden styrer forpliktelsene: negativ test og tenant-probe finnes i filen når raden krever dem", () => {
    for (const file of files) {
      const id = /defineFlow\("([A-Z]{2}-\d{2})"\)/.exec(file.code)?.[1];
      const row = rows.find((r) => r.id === id) as FlowRow;
      if (row.negative) expect(file.code, `${file.rel}: ${row.id} krever flow.negative(`).toMatch(/\bflow\.negative\(/);
      if (row.tenantProbe) expect(file.code, `${file.rel}: ${row.id} krever flow.tenantProbe(`).toMatch(/\bflow\.tenantProbe\(/);
    }
  });

  it("flaggene en flytfil setter er deklarert i radens flagsOn, og filen rører aldri process.env", () => {
    for (const file of files) {
      const id = /defineFlow\("([A-Z]{2}-\d{2})"\)/.exec(file.code)?.[1];
      const row = rows.find((r) => r.id === id) as FlowRow;
      const declared = new Set(row.flagsOn.map(flagName));
      const used = new Set<string>(file.code.match(/\bJARVIS_[A-Z0-9_]+\b/g) ?? []);
      for (const block of file.code.matchAll(/\bflags:\s*\{([^}]*)\}/g)) for (const key of (block[1] as string).matchAll(/(?:^|[,{\s])([A-Z][A-Z0-9_]+)\s*:/g)) used.add(key[1] as string);
      for (const name of used) expect(declared.has(name), `${file.rel}: flagget ${name} står ikke i flagsOn for ${row.id}`).toBe(true);
      expect(/\bprocess\.env\b/.test(file.code), `${file.rel}: ingen process.env i en flytfil (ingen omgåelsesvariabler, L4)`).toBe(false);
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
