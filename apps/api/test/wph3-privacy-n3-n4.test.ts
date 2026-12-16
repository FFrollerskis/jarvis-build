import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ControlCenterRegistry, type ControlCenterReport } from "@jarvis/executive";
import { DOC_MAX_CONCURRENT, DPIA_MAX_DOCS_PER_ROW, DPIA_MAX_ROWS, DocReader, createPrivacyCenter, parseProcessingInventory } from "../src/control-center/privacy.ts";

/**
 * WP-H3 (WPH2 N3 + N4): Personvern-senteret og dokumentleseren.
 *  N3: en duplisert dokumentsti i samme bygging ga `null` (falsk «ukjent») fra single-flight-vakten for den andre raden.
 *  N4: ingen øvre grense for antall DPIA-rader/stier (en konstruert inventarfil ga titusenvis av `exists()`-kall), og single-flight var per fil, ikke global.
 * Alt er syntetisk: en midlertidig rot med en konstruert inventarfil og en teller som erstatter filsystemkallet.
 */
const roots: string[] = [];
const newRoot = (): string => { const dir = mkdtempSync(join(tmpdir(), "jarvis-wph3-n34-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

const REL = "docs/security/PROCESSING_INVENTORY.md";
const HEAD = [
  "# Behandlingsoversikt", "**Status: UTKAST**", "- **Tabeller:** `audit_events`",
  "## 1. Datakategorier", "### Kategori", "## 2. Mottakere", "### 2a. Modellleverandører", "| a | b |", "|---|---|", "| x | y |", "### 2b. Connectorer", "| a | b |", "|---|---|", "| x | y |",
  "## 3. DPIA-triggere", "| Trigger | Eksempel | Krever | DPIA | Status |", "|---|---|---|---|---|"
];
const TAIL = ["## 4. Oppbevaring"];

function writeInventory(root: string, rows: readonly string[]): void {
  mkdirSync(join(root, "docs/security"), { recursive: true });
  writeFileSync(join(root, REL), [...HEAD, ...rows, ...TAIL].join("\n"), "utf8");
}

const OWNER: IdentityContext = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const NO_DB = { connect: async () => { throw new Error("ingen database i denne testen"); } } as never;

async function dpiaSection(root: string, docReader: DocReader) {
  const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => new Date("2026-12-16T10:00:00Z") });
  registry.register(createPrivacyCenter({ pool: NO_DB, env: {}, repoRoot: root, docReader }));
  const report = (await registry.report("privacy", OWNER)) as ControlCenterReport;
  return report.sections.find((s) => s.id === "dpia");
}

describe("N3: dupliserte dokumentstier gir ikke falsk «ukjent»", () => {
  it("to DPIA-rader (og en rad som lister samme sti to ganger) mot ÉN eksisterende fil: ingen rad står med ukjente eller manglende dokumenter, og filsystemet røres én gang per unike sti", async () => {
    const root = newRoot();
    const doc = "`docs/security/PROCESSING_INVENTORY.md`";
    writeInventory(root, [
      `| Lokasjon | e | k | ${doc} | UTKAST |`,
      `| Særlige kategorier (helse) | e | k | ${doc} | UTKAST |`,
      `| Biometri | e | k | ${doc} ${doc} | UTKAST |`
    ]);
    const calls: string[] = [];
    const reader = new DocReader({ existsOnce: async (_root, rel) => { calls.push(rel); await new Promise((r) => setTimeout(r, 5)); return true; } });
    const section = await dpiaSection(root, reader);
    const rows = (section?.items ?? []).filter((i) => i.id.startsWith("dpia:"));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.facts).toMatchObject({ unknown_documents: 0, missing_documents: 0 });
    expect(calls).toEqual(["docs/security/PROCESSING_INVENTORY.md"]);
  });

  it("DocReader.exists/read: samtidige kall for SAMME nøkkel deler utfallet (begge får svaret, ingen får `null`/timeout fra single-flight-vakten)", async () => {
    const root = newRoot();
    writeInventory(root, []);
    let existsCalls = 0;
    let readCalls = 0;
    const reader = new DocReader({
      existsOnce: async () => { existsCalls += 1; await new Promise((r) => setTimeout(r, 10)); return true; },
      readOnce: async () => { readCalls += 1; await new Promise((r) => setTimeout(r, 10)); return { kind: "ok", text: "x" }; }
    });
    expect(await Promise.all([reader.exists(root, REL), reader.exists(root, REL), reader.exists(root, REL)])).toEqual([true, true, true]);
    expect(await Promise.all([reader.read(root, REL), reader.read(root, REL)])).toEqual([{ kind: "ok", text: "x" }, { kind: "ok", text: "x" }]);
    expect(existsCalls).toBe(1);
    expect(readCalls).toBe(1);
  });

  it("delingen er begrenset til den første kallerens frist: en hengt operasjon gir `null` også for de som delte den, og neste kall rører ikke filsystemet (uendret L4-oppførsel)", async () => {
    const root = newRoot();
    let calls = 0;
    const reader = new DocReader({ timeoutMs: 20, existsOnce: () => { calls += 1; return new Promise<boolean | null>(() => undefined); } });
    expect(await Promise.all([reader.exists(root, REL), reader.exists(root, REL)])).toEqual([null, null]);
    expect(await reader.exists(root, REL)).toBeNull();
    expect(calls).toBe(1);
  });
});

describe("N4: tak på rader og stier, og en global grense for samtidige lesinger", () => {
  it("parseProcessingInventory: en konstruert fil med ti tusen rader gir høyst DPIA_MAX_ROWS rader, og meldingen sier hvor mange som ble utelatt", () => {
    const rows = Array.from({ length: 10_000 }, (_, n) => `| T${n} | e | k | \`docs/x/a-${n}.md\` | UTKAST |`);
    const parsed = parseProcessingInventory([...HEAD, ...rows, ...TAIL].join("\n"));
    expect(DPIA_MAX_ROWS).toBe(50);
    expect(parsed.dpia).toHaveLength(DPIA_MAX_ROWS);
    expect(parsed.dpia_total).toBe(10_000);
    expect(parsed.dpia_truncated).toBe(true);
  });

  it("parseProcessingInventory: en rad med mange stier (også gjentatte) får unike stier og høyst DPIA_MAX_DOCS_PER_ROW; en liten fil er ikke avkortet", () => {
    const many = Array.from({ length: 40 }, (_, n) => `\`docs/x/${n % 12}.md\``).join(" ");
    const parsed = parseProcessingInventory([...HEAD, `| Lokasjon | e | k | ${many} | UTKAST |`, `| Biometri | e | k | \`docs/y.md\` | GODKJENT |`, ...TAIL].join("\n"));
    expect(parsed.dpia[0]?.docs.length).toBeLessThanOrEqual(DPIA_MAX_DOCS_PER_ROW);
    expect(DPIA_MAX_DOCS_PER_ROW).toBe(10); // tallet runbooken oppgir; raden har 12 unike stier og kappes til 10
    expect(parsed.dpia[0]?.docs).toHaveLength(10);
    expect(new Set(parsed.dpia[0]?.docs).size).toBe(parsed.dpia[0]?.docs.length);
    expect(parsed.dpia_total).toBe(2);
    expect(parsed.dpia_truncated).toBe(false);
  });

  it("senteret: en inventarfil på titusenvis av stier gir høyst DPIA_MAX_ROWS * DPIA_MAX_DOCS_PER_ROW filsystemkall, og en ærlig rad som sier at resten ikke ble vurdert", async () => {
    const root = newRoot();
    const rows = Array.from({ length: 6_000 }, (_, n) => `| Lokasjon | e | k | \`docs/x/a-${n}.md\` | UTKAST |`);
    writeInventory(root, rows);
    let calls = 0;
    const reader = new DocReader({ existsOnce: async () => { calls += 1; return true; } });
    const section = await dpiaSection(root, reader);
    expect(calls).toBeLessThanOrEqual(DPIA_MAX_ROWS * DPIA_MAX_DOCS_PER_ROW);
    expect(calls).toBe(DPIA_MAX_ROWS);
    expect(section?.items.filter((i) => i.id.startsWith("dpia:") && i.id !== "dpia:truncated")).toHaveLength(DPIA_MAX_ROWS);
    const truncated = section?.items.find((i) => i.id === "dpia:truncated");
    expect(truncated?.status).toBe("WARN");
    expect(truncated?.facts).toMatchObject({ total_rows: 6_000, shown_rows: DPIA_MAX_ROWS, omitted_rows: 6_000 - DPIA_MAX_ROWS });
    expect(truncated?.detail_no).toContain("5950");
  });

  it("global grense: aldri flere enn `maxConcurrent` samtidige filsystemoperasjoner på tvers av filer, og alle får likevel svar", async () => {
    let active = 0;
    let peak = 0;
    const reader = new DocReader({ maxConcurrent: 2, existsOnce: async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active -= 1; return true; } });
    const paths = Array.from({ length: 12 }, (_, n) => `docs/p/${n}.md`);
    const results = await Promise.all(paths.map((p) => reader.exists("/rot", p)));
    expect(results).toEqual(paths.map(() => true));
    expect(peak).toBe(2);
  });

  it("uten et eksplisitt valg er den globale grensen DOC_MAX_CONCURRENT (3): aldri flere samtidige filsystemoperasjoner enn det", async () => {
    let active = 0;
    let peak = 0;
    const reader = new DocReader({ existsOnce: async () => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active -= 1; return true; } });
    const paths = Array.from({ length: 12 }, (_, n) => `docs/q/${n}.md`);
    expect(await Promise.all(paths.map((p) => reader.exists("/rot", p)))).toEqual(paths.map(() => true));
    expect(DOC_MAX_CONCURRENT).toBe(3);
    expect(peak).toBe(3);
  });

  it("global grense mot en hengt mount: når alle plassene holdes av hengte operasjoner, gir en NY fil `null` etter fristen uten å røre filsystemet (ingen ny fastsittende tråd)", async () => {
    let calls = 0;
    const reader = new DocReader({ maxConcurrent: 2, timeoutMs: 25, existsOnce: () => { calls += 1; return new Promise<boolean | null>(() => undefined); } });
    expect(await Promise.all([reader.exists("/rot", "docs/h/1.md"), reader.exists("/rot", "docs/h/2.md")])).toEqual([null, null]);
    expect(calls).toBe(2);
    expect(await reader.exists("/rot", "docs/h/3.md")).toBeNull();
    expect(calls).toBe(2);
  });
});
