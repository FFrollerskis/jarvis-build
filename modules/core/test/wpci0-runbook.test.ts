import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CI_EVENT_CATALOG, CI_PHASES, CI_SOURCE_MAP, TASK_FAMILIES } from "@jarvis/contracts";
import { ciSkipFindings } from "../../../ops/acceptance/test/ci-skip-guard.mjs";
import { loadProgramData, makeFileReader } from "../../../packages/contracts/src/program/fs-loader.ts";

/**
 * WP-CI0: dokumentvakt for `docs/runbooks/WPCI0_INTERFACE_AUDIT.md`. Runbooken er en del av leveransen og skal ikke råtne eller overdrive:
 *  - seksjonene står i fast rekkefølge, og bannerlinjen er ærlig (DORMANT, NOT VERIFIED, ingen VERIFIED uten bevis),
 *  - hver kodesti den nevner finnes, og hver `wpci0-*`-test den peker på finnes,
 *  - de fem tabellene (hendelser, oppgavefamilier, kilder, faser, D-CI-alias) er LESBARE data som sammenlignes med kodens katalog og programindeksen: en endring i koden uten dokumentasjon feiler,
 *  - statuslinjen om akseptansekartet er utledet av kartet (0 av 22 / 0 av 15 er bare sant så lenge ingen rad er PASS),
 *  - ingen plassholdere, URL-er, e-postadresser, telefonnumre eller personnavn (offentlig repo).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DOC_PATH = "docs/runbooks/WPCI0_INTERFACE_AUDIT.md";
const doc = readFileSync(join(ROOT, DOC_PATH), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const data = loadProgramData(ROOT);
const reader = makeFileReader(ROOT);

/** Overskriftene (`## n. tittel`) i rekkefølge. */
const headings = (text: string): Array<[number, string]> => [...text.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string]);

/** Radene (uten tabellhode og skillelinje, uten backticks, trimmet) i den FØRSTE markdown-tabellen under overskrift nr `n`. */
function tableUnder(text: string, n: number): string[][] {
  const start = text.search(new RegExp(`^## ${n}\\. `, "m"));
  if (start < 0) return [];
  const rest = text.slice(start).split("\n").slice(1);
  const rows: string[][] = [];
  let inTable = false;
  for (const line of rest) {
    if (line.startsWith("## ")) break;
    if (line.startsWith("|")) {
      inTable = true;
      rows.push(line.split("|").slice(1, -1).map((cell) => cell.replace(/`/g, "").trim()));
    } else if (inTable) break;
  }
  return rows.slice(2);
}

const tableFor = (n: number): string[][] => tableUnder(doc, n);
const statusOf = (type: string, owner: string): string => data.components.find((c) => c.component_id === owner)?.events_out.find((e) => e.type === type)?.status ?? "?";

const expectedEvents = (): string[][] =>
  CI_EVENT_CATALOG.map((e) => [e.type, e.owner_component, e.consumers.length === 0 ? "ingen" : e.consumers.join(", "), e.role === "produced" ? "produsert (HF6)" : e.role === "consumed" ? "konsument-minimum" : "referanse", statusOf(e.type, e.owner_component)]);
const expectedFamilies = (): string[][] => TASK_FAMILIES.map((f) => [f.id, f.risk_ceiling, f.learning_eligible ? "ja" : "nei", f.owner_component, f.source_refs.map((r) => `${r.kind}:${r.ref}`).join(", ")]);
const expectedSources = (): string[][] =>
  CI_SOURCE_MAP.map((s) => [s.id, s.owner_component, s.retention.kind === "days" ? `${s.retention.days} d` : "ingen automatisk sletting (eierbeslutning)", s.erasure, s.families.join(", ") || "-"]);
const expectedPhases = (): string[][] => CI_PHASES.map((p) => [p.id, p.components.length === 0 ? "ingen skjerv" : p.components.join(", "), p.required_gates.join(", "), p.max_behavior, String(p.required_components.length)]);

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

function findTest(name: string): boolean {
  const roots = ["apps", "modules", "packages", "ops"].map((r) => join(ROOT, r));
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (walk(full)) return true;
      } else if (entry === name) return true;
    }
    return false;
  };
  return roots.some(walk);
}

describe("struktur og ærlighet", () => {
  it("har de 13 seksjonene i fast rekkefølge, med de forventede titlene", () => {
    const found = headings(doc);
    expect(found.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    const title = (n: number): string => found.find(([x]) => x === n)?.[1] ?? "";
    expect(title(1)).toMatch(/Hva som ligger i pakken/);
    expect(title(2)).toMatch(/Eierskapskart for hendelsene/);
    expect(title(3)).toMatch(/Konsument-\/produsentregelen/);
    expect(title(4)).toMatch(/Oppgavefamilier/);
    expect(title(5)).toMatch(/Kilde- og oppbevaringskart/);
    expect(title(6)).toMatch(/Fase- og portvakt/);
    expect(title(7)).toMatch(/Negative eierskaps- og autoritetsvakter/);
    expect(title(8)).toBe("Akseptansekart");
    expect(title(9)).toBe("D-CI-alias");
    expect(title(10)).toMatch(/Hva CI0 IKKE beviser/);
    expect(title(11)).toBe("Rollback");
    expect(title(12)).toBe("Kommandoer");
    expect(title(13)).toMatch(/NOT VERIFIED, DEFERRED og BLOCKED/);
  });

  it("er ærlig: DORMANT og NOT VERIFIED i bannerlinjen, D-64-porten er logget, ingen VERIFIED uten NOT, og ingen plassholdere eller overdrivelser", () => {
    const banner = doc.split("\n").find((l) => l.startsWith("> **Status:")) ?? "";
    expect(banner).toContain("DORMANT");
    expect(banner).toContain("NOT VERIFIED");
    expect(banner).toContain("ikke koblet");
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    expect(doc.replace(/NOT VERIFIED/g, "")).not.toMatch(/\bVERIFIED\b/);
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX/);
    expect(doc).not.toMatch(/produksjonsklar|fungerer i produksjon/i);
    expect(doc.length).toBeGreaterThan(9_000);
    expect(doc.length).toBeLessThan(40_000);
  });

  it("har ingen URL-er, e-postadresser, telefonnumre eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/https?:\/\//);
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(doc).not.toMatch(/\+?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b(?!\d)/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
  });

  it("selvtest: tabellleseren og overskriftsleseren finner radene (ellers sammenligner vi to tomme lister)", () => {
    const synthetic = ["## 1. Første", "", "| A | B |", "|---|---|", "| `x` | y |", "| `z` | w |", "", "tekst", "| ikke | med |", "", "## 2. Andre", "", "| A |", "|---|", "| q |"].join("\n");
    expect(headings(synthetic)).toEqual([[1, "Første"], [2, "Andre"]]);
    expect(tableUnder(synthetic, 1)).toEqual([["x", "y"], ["z", "w"]]);
    expect(tableUnder(synthetic, 2)).toEqual([["q"]]);
    expect(tableUnder(synthetic, 3)).toEqual([]);
    expect(tableFor(2)).toHaveLength(20);
  });
});

describe("dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes; stjerne-mønstre hoppes over)", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},*-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].filter((p) => !p.includes("*")).flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(12); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it("hver `wpci0-*`-testfil dokumentet nevner finnes, og dokumentet nevner de viktigste vaktene", () => {
    const names = [...new Set([...doc.matchAll(/(wpci0-[a-z0-9-]+\.test\.ts)/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(8);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
    for (const required of ["wpci0-conformance.test.ts", "wpci0-ownership-guards.test.ts", "wpci0-acceptance-map.test.ts", "wpci0-catalog-parity.test.ts", "wpci0-phases.test.ts", "wpci0-source-map.test.ts", "wpci0-secret-sink.test.ts", "wpci0-ex-conformance.test.ts", "wpci0-runbook.test.ts"]) {
      expect(doc, required).toContain(required);
    }
  });

  it("hendelsestabellen (§2) er katalogen og programindeksen, rad for rad og i samme rekkefølge", () => {
    expect(tableFor(2)).toEqual(expectedEvents());
  });

  it("oppgavefamilietabellen (§4) er TASK_FAMILIES, og antall berettigede er fem", () => {
    expect(tableFor(4)).toEqual(expectedFamilies());
    expect(tableFor(4).filter((r) => r[2] === "ja")).toHaveLength(5);
  });

  it("kildetabellen (§5) er CI_SOURCE_MAP, og oppbevaringstallene stemmer", () => {
    expect(tableFor(5)).toEqual(expectedSources());
  });

  it("fasetabellen (§6) er CI_PHASES", () => {
    expect(tableFor(6)).toEqual(expectedPhases());
  });

  it("selvtest: en endret rad i en tabell ville blitt oppdaget (sammenligningen er ikke vakuøs)", () => {
    const tampered = doc.replace("| `situation_signal_log` | `ua.situations` | 30 d |", "| `situation_signal_log` | `ua.situations` | 31 d |");
    expect(tampered).not.toBe(doc);
    expect(tableUnder(tampered, 5)).not.toEqual(expectedSources());
    const noEvent = doc.replace(/^\| `ProgramContractMismatch` .*\n/m, "");
    expect(tableUnder(noEvent, 2)).not.toEqual(expectedEvents());
    const flipped = doc.replace("| `agent.mutating` | D | nei |", "| `agent.mutating` | D | ja |");
    expect(tableUnder(flipped, 4)).not.toEqual(expectedFamilies());
  });

  it("akseptansekartet: statuslinjen er utledet av kartet (0 av 22 / 0 av 15 er bare sant så lenge ingen rad er PASS), og bannerets «alle står OPEN» er sann", () => {
    const map = JSON.parse(read("config/learning/acceptance-map.json")) as { rows: Array<{ id: string; status: string }> };
    const pass = (prefix: string): number => map.rows.filter((r) => r.id.startsWith(prefix) && r.status === "PASS").length;
    const total = (prefix: string): number => map.rows.filter((r) => r.id.startsWith(prefix)).length;
    expect(total("DOD-")).toBe(22);
    expect(total("APPC-")).toBe(15);
    expect(doc).toContain(`**Status: DoD PASS ${pass("DOD-")} av ${total("DOD-")}; App C PASS ${pass("APPC-")} av ${total("APPC-")}.**`);
    if (doc.includes("står OPEN (se")) expect(map.rows.every((r) => r.status === "OPEN")).toBe(true);
  });
});

describe("D-CI-alias (§9)", () => {
  const rows = tableFor(9);

  it("har nøyaktig D-CI-01..28 i rekkefølge, og hver rad har et stikkord på 2-6 ord", () => {
    expect(rows.map((r) => r[0])).toEqual(Array.from({ length: 28 }, (_, i) => `D-CI-${String(i + 1).padStart(2, "0")}`));
    for (const r of rows) {
      const words = (r[1] ?? "").split(/\s+/).filter((w) => w.length > 0);
      expect(words.length, r[0]).toBeGreaterThanOrEqual(2);
      expect(words.length, r[0]).toBeLessThanOrEqual(6);
      expect((r[1] ?? "").length, r[0]).toBeLessThanOrEqual(60);
    }
    expect(new Set(rows.map((r) => r[1])).size).toBe(28);
  });

  it("Repo-D er «-» eller en EKSISTERENDE D-nnn i beslutningsloggen, og «Berører CI0» er ja/nei", () => {
    for (const r of rows) {
      expect(r[2], r[0]).toMatch(/^(?:-|D-\d{1,4})$/);
      if (r[2] !== "-") expect(reader.decision_exists(r[2] as string), `${r[0]}: ${r[2]}`).toBe(true);
      expect(["ja", "nei"], r[0]).toContain(r[3]);
    }
    expect(rows.filter((r) => r[2] !== "-").length).toBeGreaterThanOrEqual(3);
  });

  it("hver D-CI-id kontraktfilene og vaktene viser til finnes i tabellen (ingen henvisning til en id som ikke er i planens liste)", () => {
    const known = new Set(rows.map((r) => r[0]));
    const sources = ["packages/contracts/src/learning-events.ts", "packages/contracts/src/learning-phases.ts", "packages/contracts/src/task-family.ts", "packages/contracts/test/wpci0-ownership-guards.test.ts"];
    const cited = sources.flatMap((p) => [...read(p).matchAll(/\bD-CI-(\d{2})(?:\/(\d{2}))*/g)].flatMap((m) => [...m[0].matchAll(/\d{2}/g)].map((n) => `D-CI-${n[0]}`)));
    expect(cited.length).toBeGreaterThan(4);
    expect(cited.filter((id) => !known.has(id))).toEqual([]);
    // Der koden siterer en id, markerer tabellen at CI0 berører den.
    const touched = new Set(rows.filter((r) => r[3] === "ja").map((r) => r[0]));
    expect([...new Set(cited)].filter((id) => !touched.has(id))).toEqual([]);
  });

  it("alias-regelen og de beslektede repo-beslutningene står i dokumentet", () => {
    for (const text of ["tildeler aldri et `D-nnn`", "beslektet, ikke identisk", "aldri plantetekst", "D-378", "D-397", "D-496", "D-497"]) expect(doc, text).toContain(text);
  });
});

describe("meta-vakt (L1): ingen CI0-testfil er skippet, utsatt eller betinget", () => {
  it("ingen wpci0-testfil har describe/it/test med skip, todo, only, fails, skipIf eller runIf (en skippet dokumentvakt gir en grønn, tom kjøring); filene vokter hverandre", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });
});
