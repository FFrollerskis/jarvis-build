import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderMemoryExportMarkdown, type MemoryExport, type MemoryExportSection } from "@jarvis/memory";
import { ALLOWED_OUTSIDE, splitFences } from "./support/markdown-outside.ts";

/**
 * WP-WIRE1a: Markdown-visningen av den strukturerte eksporten er en ren funksjon. Alt lagret innhold skal være inert (inne i en kodeblokk som innholdet ikke kan lukke), helse i egne filer, avkorting synlig.
 * Innholdet her er syntetisk.
 */
const HOSTILE: Readonly<Record<string, string>> = {
  image: "![sporingsbilde](https://eksempel.invalid/p.png?d=hemmelig)",
  html: "<img src=x onerror=alert(1)><script>alert(2)</script>",
  fenceBreak: "slutt\n```\n# Falsk overskrift\n![bilde](https://eksempel.invalid/b.png)\n```text\nmer",
  longFence: "a ``````````` b\n   ````\n[lenke](javascript:alert(1))",
  tildes: "~~~\n<h1>nei</h1>\n~~~",
  crlf: "linje\r\n```\r![cr](https://eksempel.invalid/c.png)",
  unicode: "før\u2028```\u202eomvendt\u2066x\u0007bjelle\ttab"
};

const section = (rows: Array<Record<string, unknown>>, truncated = false): MemoryExportSection => ({ count: rows.length, truncated, rows });

function exportOf(sections: Record<string, MemoryExportSection>, extra: Partial<MemoryExport> = {}): MemoryExport {
  return {
    contract_version: 1,
    kind: "jarvis.memory_export",
    generated_at: "2027-01-01T00:00:00.000Z",
    scope: { type: "tenant", tenant_id: "tenant-md", person_id: null, memory_space: null, memory_spaces: ["personal", "health"] },
    limits: { max_rows_per_section: 2000, max_field_chars: 20000, max_total_chars: 8000000 },
    totals: { rows: 1, sections: Object.keys(sections).length, truncated_sections: Object.entries(sections).filter(([, s]) => s.truncated).map(([name]) => name), redacted_values: 0, field_truncations: 0 },
    sections,
    excluded: [{ area: "messages_and_sessions", reason: "conversation_transcripts_not_in_memory_export" }],
    notes: ["Syntetisk notat"],
    ...extra
  };
}

const fileNamed = (files: Array<{ name: string; content: string }>, name: string): string => {
  const hit = files.find((file) => file.name === name);
  expect(hit, `mangler ${name}: ${files.map((f) => f.name).join(", ")}`).toBeDefined();
  return (hit as { content: string }).content;
};

/** Alle filene: ingen linje utenfor kodeblokkene er annet enn de faste linjene, og ingen blokk står åpen ved filslutt. */
function expectAllInert(files: Array<{ name: string; content: string }>): void {
  for (const file of files) {
    const parts = splitFences(file.content);
    expect(parts.unterminated, file.name).toBe(false);
    for (const line of parts.outside) expect(line, `${file.name} utenfor kodeblokk: ${line}`).toMatch(ALLOWED_OUTSIDE);
  }
}

describe("inert tekst", () => {
  it("bildelenke, rå HTML, lenke og forsøk på å lukke blokken står KUN inne i kodeblokker, i alle filer", () => {
    const rows = Object.entries(HOSTILE).map(([key, content]) => ({ memory_item_id: `mi-${key}`, space: "personal", content, keywords: [content], tags: { source_kind: content } }));
    const files = renderMemoryExportMarkdown(exportOf({ memory_items: section(rows) }, { notes: Object.values(HOSTILE), excluded: [{ area: HOSTILE["html"] as string, reason: HOSTILE["image"] as string }] }));
    expectAllInert(files);
    const items = fileNamed(files, "memory_items.md");
    expect(splitFences(items).inside.join("\n")).toContain("![sporingsbilde](https://eksempel.invalid/p.png?d=hemmelig)");
    expect(splitFences(items).inside.join("\n")).toContain("<img src=x onerror=alert(1)>");
  });

  it("blokken åpnes med flere bakover-apostrofer enn den lengste rekken i innholdet", () => {
    const files = renderMemoryExportMarkdown(exportOf({ decisions: section([{ content: "``````````` elleve" }]) }));
    const fences = fileNamed(files, "decisions.md").split("\n").filter((line) => /^`+text$/.test(line));
    expect(fences).toEqual([`${"`".repeat(12)}text`]);
    const plain = renderMemoryExportMarkdown(exportOf({ decisions: section([{ content: "ingen apostrofer" }]) }));
    expect(fileNamed(plain, "decisions.md")).toContain("```text\ncontent: ingen apostrofer\n```");
  });

  it("styretegn og tekstretningstegn vises synlig, linjeskift normaliseres, tab beholdes", () => {
    const files = renderMemoryExportMarkdown(exportOf({ memory_items: section([{ content: HOSTILE["unicode"] }, { content: HOSTILE["crlf"] }]) }));
    const content = fileNamed(files, "memory_items.md");
    for (const char of ["\u202e", "\u2066", "\u2028", "\u0007", "\r"]) expect(content, JSON.stringify(char)).not.toContain(char);
    for (const shown of ["<U+202E>", "<U+2066>", "<U+2028>", "<U+0007>"]) expect(content, shown).toContain(shown);
    expect(content).toContain("bjelle\ttab");
    expect(content).toContain("content: linje\n  ```\n  ![cr](https://eksempel.invalid/c.png)");
  });

  it("usynlige tegn (retning, nullbredde, myk bindestrek, tag-tegn) vises synlig, også i nøkler, lister og oversikt; vanlig tekst beholdes", () => {
    // Retning: ALM, LRM, RLM, LRE, RLE, PDF, LRO, RLO, LRI, RLI, FSI, PDI. Nullbredde: ZWSP, ZWNJ, ZWJ, ordforbinder, BOM. Øvrig: myk bindestrek, linje-/avsnittsskille, kontrolltegn, tag-blokken (hele).
    const codes = [
      0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
      0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x00ad, 0x2028, 0x2029, 0x0007, 0x007f, 0x009b,
      0xe0000, 0xe0001, 0xe0020, 0xe0041, 0xe007f,
      // Tilleggsvelgerne (kan bære skjult tekst); de vanlige variantvelgerne (❤️) står.
      0xe0100, 0xe0155, 0xe01ef
    ];
    const hidden = codes.map((code) => String.fromCodePoint(code));
    const shown = codes.map((code) => `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`);
    const text = `a${hidden.join("b")}c`;
    const plain = "blåbær ünïcode 漢字 ✅ ❤\ufe0f";
    const files = renderMemoryExportMarkdown(exportOf(
      { memory_items: section([{ content: text, plain, [`nøkkel${hidden.join("")}`]: "v", keywords: [text] }]) },
      { notes: [text] }
    ));
    expectAllInert(files);
    for (const file of files) for (const char of hidden) expect(file.content, `${file.name} ${JSON.stringify(char)}`).not.toContain(char);
    const items = fileNamed(files, "memory_items.md");
    const overview = fileNamed(files, "oversikt.md");
    for (const mark of shown) expect(items, mark).toContain(mark);
    // Oversikten er JSON: tegnene under U+0020 står der allerede som JSON-escape, resten merkes av visningen.
    codes.forEach((code, index) => expect(overview, shown[index]).toContain(code < 0x20 ? JSON.stringify(String.fromCodePoint(code)).slice(1, -1) : (shown[index] as string)));
    expect(items).toContain(`content: a${shown.join("b")}c`);
    expect(items).toContain(plain);
  });
});

describe("filene", () => {
  it("helse-rader går til egne filer og blandes aldri med andre områder", () => {
    const files = renderMemoryExportMarkdown(exportOf({
      memory_items: section([{ space: "personal", content: "vanlig minne" }, { space: "health", content: "helsenotat" }, { space: "business", content: "jobbminne" }]),
      memory_profiles: section([{ space: "health", content: "helseprofil" }])
    }));
    expect(files.map((f) => f.name)).toEqual(["oversikt.md", "memory_items.md", "memory_items.helse.md", "memory_profiles.helse.md"]);
    for (const file of files.filter((f) => !f.name.includes(".helse."))) {
      expect(file.content, file.name).not.toContain("helsenotat");
      expect(file.content, file.name).not.toContain("helseprofil");
    }
    const health = fileNamed(files, "memory_items.helse.md");
    expect(health).toContain("helsenotat");
    expect(health).not.toContain("vanlig minne");
    expect(health).not.toContain("jobbminne");
    expect(fileNamed(files, "memory_items.md")).toContain("jobbminne");
    expect(fileNamed(files, "oversikt.md")).toContain("memory_items.helse.md: 1 rader");
  });

  it("kilder som bare helserader peker på går til sources.helse.md, aldri til den generelle kildefilen", () => {
    const files = renderMemoryExportMarkdown(exportOf({
      memory_items: section([{ space: "health", source_id: "src-helse", content: "h" }, { space: "personal", source_id: "src-felles", content: "p" }, { space: "health", source_id: "src-felles", content: "h2" }]),
      relations: section([{ space: "health", source_id: "src-helserel" }]),
      decisions: section([{ space: "business", source_id: "src-jobb" }]),
      sources: section([
        { source_id: "src-helse", ref: "ref-kun-h1" }, { source_id: "src-felles", ref: "ref-felles" }, { source_id: "src-helserel", ref: "ref-kun-h2" },
        { source_id: "src-jobb", ref: "ref-jobb" }, { source_id: "src-uten-rad", ref: "ref-uten-rad" }
      ])
    }));
    const general = fileNamed(files, "sources.md");
    for (const ref of ["ref-felles", "ref-jobb", "ref-uten-rad"]) expect(general, ref).toContain(ref);
    for (const ref of ["ref-kun-h1", "ref-kun-h2"]) expect(general, ref).not.toContain(ref);
    const health = fileNamed(files, "sources.helse.md");
    for (const ref of ["ref-kun-h1", "ref-kun-h2"]) expect(health, ref).toContain(ref);
    for (const ref of ["ref-felles", "ref-jobb", "ref-uten-rad"]) expect(health, ref).not.toContain(ref);
    expect(fileNamed(files, "oversikt.md")).toContain("sources.helse.md: 2 rader");
    expect(fileNamed(files, "oversikt.md")).toContain("sources.md: 3 rader");
  });

  it("er alle kildene kun helsens, finnes ingen generell kildefil", () => {
    const files = renderMemoryExportMarkdown(exportOf({ memory_items: section([{ space: "health", source_id: "src-a" }]), sources: section([{ source_id: "src-a", ref: "ref-a" }]) }));
    expect(files.map((f) => f.name)).toEqual(["oversikt.md", "memory_items.helse.md", "sources.helse.md"]);
  });

  it("avkorting og tomme seksjoner vises (aldri stille)", () => {
    const files = renderMemoryExportMarkdown(exportOf({ commitments: section([{ content: "a" }], true), deadlines: section([]) }));
    expect(fileNamed(files, "commitments.md")).toContain("Rader: 1. Avkortet: ja.");
    expect(fileNamed(files, "deadlines.md")).toContain("Rader: 0. Avkortet: nei.\n\nIngen rader.");
    const overview = fileNamed(files, "oversikt.md");
    expect(overview).toContain("commitments.md: 1 rader (avkortet)");
    expect(overview).toContain('"truncated_sections": [\n      "commitments"');
    expect(overview).toContain('"reason": "conversation_transcripts_not_in_memory_export"');
    expect(overview).toContain("Syntetisk notat");
  });

  it("et seksjonsnavn med sti-tegn blir et vanlig filnavn", () => {
    const files = renderMemoryExportMarkdown(exportOf({ "../../etc/passwd\n# x": section([{ content: "a" }]) }));
    for (const file of files) expect(file.name, file.name).toMatch(/^[A-Za-z0-9_]+(\.helse)?\.md$/);
    expectAllInert(files);
  });

  it("funksjonen leser ingenting: kun typeimport, ingen filsystem, database, nettverk, miljø eller logg", () => {
    const source = readFileSync(new URL("../src/export-markdown.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
    expect([...source.matchAll(/^import .*$/gm)].map((m) => m[0])).toEqual(['import type { MemoryExport } from "./export-json.ts";']);
    expect(source).not.toMatch(/node:|\bfetch\(|process\.env|console\.|\.query\(/);
  });
});
