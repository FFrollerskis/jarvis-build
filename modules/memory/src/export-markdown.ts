// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { MemoryExport } from "./export-json.ts";

/**
 * WP-WIRE1a: Markdown-VISNING av den strukturerte eksporten (`MemoryExport`, `export-json.ts`). Ren funksjon: ingen lesing av databasen, disk eller nettverk, og ingen egne regler for tilgang. Hemmelighetsskanning,
 * tak, avkorting og helse-isolasjon er avgjort av eksportøren og ruten; visningen legger ingenting til og tar ingenting bort (`truncated` står synlig i hver fil).
 *
 * ALL LAGRET TEKST ER INERT: hver verdi står inne i en kodeblokk med flere bakover-apostrofer enn den lengste rekken i blokkens innhold, så bildelenker, rå HTML, lenker og forsøk på å lukke blokken aldri tolkes.
 * Styretegn, tekstretningstegn og andre usynlige tegn (nullbredde, myk bindestrek, tag-tegn) vises som `<U+XXXX>`. Utenfor kodeblokkene står kun faste ord, tall og seksjonsnavnene (sanert til filnavn).
 * `health` står aldri i samme fil som andre områder: rader med `space: health` går til `<seksjon>.helse.md`, og kilder (de har ingen egen område-kolonne) som KUN helserader peker på går til `sources.helse.md`.
 */
export interface MemoryMarkdownFile {
  name: string;
  content: string;
}

/**
 * Styretegn (unntatt tab og linjeskift), alle formattegn (`Cf`: tekstretning, nullbredde, myk bindestrek, BOM, tag-tegn), linjeskiftlignende tegn, hele tag-blokken (U+E0000-U+E007F, også de ledige plassene) og tilleggsvelgerne
 * (U+E0100-U+E01EF): de kan ellers skjule, snu eller smugle inn tekst for den som leser filen (et menneske eller en modell). De vanlige variantvelgerne (U+FE00-U+FE0F, f.eks. emoji) står.
 */
const HIDDEN_CHARS = /(?![\t\n])(?:[\p{Cc}\p{Cf}\u2028\u2029\u{e0000}-\u{e007f}]|[\u{e0100}-\u{e01ef}])/gu;

const visible = (text: string): string =>
  text.replace(/\r\n?/g, "\n").replace(HIDDEN_CHARS, (char) => `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`);

/** En kodeblokk lukkes kun av en rekke bakover-apostrofer minst like lang som den som åpnet den: blokken får derfor alltid én mer enn den lengste rekken i innholdet (minst tre). */
function fenced(body: string): string {
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}

/** Tekst står som den er (flere linjer rykkes inn under feltnavnet); alt annet som kompakt JSON. */
const valueText = (value: unknown): string => visible(typeof value === "string" ? value : JSON.stringify(value ?? null)).replace(/\n/g, "\n  ");

const rowBlock = (row: Readonly<Record<string, unknown>>): string =>
  fenced(Object.entries(row).map(([key, value]) => `${visible(key)}: ${valueText(value)}`).join("\n"));

const fileBase = (section: string): string => section.replace(/[^a-z0-9_]/gi, "_").slice(0, 64) || "seksjon";

function sectionFile(base: string, rows: ReadonlyArray<Record<string, unknown>>, truncated: boolean): MemoryMarkdownFile {
  const parts = [`# ${base}`, `Rader: ${rows.length}. Avkortet: ${truncated ? "ja" : "nei"}.`];
  rows.forEach((row, index) => parts.push(`## Rad ${index + 1}`, rowBlock(row)));
  if (rows.length === 0) parts.push("Ingen rader.");
  return { name: `${base}.md`, content: `${parts.join("\n\n")}\n` };
}

/** Kilde-id-ene som bare helserader peker på. En kilde som også pekes på av en annen rad (eller av ingen) hører til den generelle kildefilen. */
function healthOnlySources(data: MemoryExport): ReadonlySet<string> {
  const health = new Set<string>();
  const other = new Set<string>();
  for (const [section, value] of Object.entries(data.sections)) {
    if (section === "sources") continue;
    for (const row of value.rows) {
      const id = row["source_id"];
      if (typeof id === "string") (row["space"] === "health" ? health : other).add(id);
    }
  }
  return new Set([...health].filter((id) => !other.has(id)));
}

/** Én oversiktsfil (`oversikt.md`: omfang, tak, tellere, utelatte områder og filliste) og én fil per seksjon (helse i egne filer). */
export function renderMemoryExportMarkdown(data: MemoryExport): MemoryMarkdownFile[] {
  const files: MemoryMarkdownFile[] = [];
  const listing: string[] = [];
  const add = (base: string, rows: ReadonlyArray<Record<string, unknown>>, truncated: boolean): void => {
    files.push(sectionFile(base, rows, truncated));
    listing.push(`${base}.md: ${rows.length} rader${truncated ? " (avkortet)" : ""}`);
  };
  const healthSources = healthOnlySources(data);
  for (const [section, value] of Object.entries(data.sections)) {
    const base = fileBase(section);
    const isHealth = (row: Readonly<Record<string, unknown>>): boolean =>
      section === "sources" ? typeof row["source_id"] === "string" && healthSources.has(row["source_id"]) : row["space"] === "health";
    const health = value.rows.filter(isHealth);
    const rest = value.rows.filter((row) => !isHealth(row));
    if (rest.length > 0 || health.length === 0) add(base, rest, value.truncated);
    if (health.length > 0) add(`${base}.helse`, health, value.truncated);
  }
  const meta = {
    generated_at: data.generated_at, contract_version: data.contract_version, scope: data.scope, limits: data.limits, totals: data.totals, excluded: data.excluded, notes: data.notes
  };
  const overview = [
    "# Minne-eksport",
    "Enveis visning av den strukturerte eksporten (aldri en skrivekilde). All lagret tekst står i kodeblokker og tolkes ikke av en Markdown-leser.",
    fenced(visible(JSON.stringify(meta, null, 2))),
    "## Filer",
    fenced(listing.join("\n"))
  ];
  return [{ name: "oversikt.md", content: `${overview.join("\n\n")}\n` }, ...files];
}
