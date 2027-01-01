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
