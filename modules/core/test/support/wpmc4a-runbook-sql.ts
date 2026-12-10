import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";

/**
 * WP-MC4a fiks-runde 3 (N2-L1/N2-L2): SQL-en i runbooken KJØRES av testene, aldri en kopi i testen som kan glippe fra dokumentet (en endret setning i dokumentet endrer hva testen kjører). `'<tenant>'` og `'<id>'` i dokumentet blir parametre.
 * Kun testhjelper (ingen hemmeligheter, ingen faste verdier).
 */
export const RUNBOOK = fileURLToPath(new URL("../../../../docs/runbooks/WPMC4A_DEVICE_TRUST.md", import.meta.url));

export const readRunbook = (): Promise<string> => readFile(RUNBOOK, "utf8");

/** Teksten i seksjon `n` (fra overskriften til neste `## `). */
export function runbookSection(doc: string, n: number): string {
  const start = doc.search(new RegExp(`^## ${n}\\. `, "m"));
  if (start < 0) throw new Error(`runbooken har ingen seksjon ${n}`);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Steg 1 i §7 (pre-flight og oppskriften FØR 163): fra «1. **Pre-flight» til «2. **Gjennomgå enhetstypene». */
export function preflightStep(doc: string): string {
  const section = runbookSection(doc, 7);
  const start = section.indexOf("1. **Pre-flight, så oppdater**");
  const end = section.indexOf("2. **Gjennomgå enhetstypene");
  if (start < 0 || end < start) throw new Error("§7 steg 1 finnes ikke i runbooken");
  return section.slice(start, end);
}

/** Det første inline-kodespennet i teksten som starter med `prefix` (én SQL-setning på en linje). */
export function inlineSql(text: string, prefix: string): string {
  const start = text.indexOf(`\`${prefix}`);
  if (start < 0) throw new Error(`fant ingen inline-setning som starter med ${prefix}`);
  const end = text.indexOf("`", start + 1);
  return text.slice(start + 1, end);
}

/** Alle ```sql-blokker i teksten, hver som en liste av setninger (én pr linje, trimmet, uten tomme linjer). */
export function sqlBlocks(text: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (current === null) {
      if (line === "```sql") current = [];
      continue;
    }
    if (line === "```") {
      blocks.push(current);
      current = null;
      continue;
    }
    if (line !== "") current.push(line);
  }
  if (current !== null) throw new Error("en sql-blokk er ikke avsluttet");
  return blocks;
}

/** Kjører én dokumentert setning: `'<tenant>'` og `'<id>'` blir $1 og $2 (setninger uten plassholdere kjøres ordrett). */
export async function runDocumented(client: Pick<pg.PoolClient, "query">, raw: string, tenant: string, id: string): Promise<pg.QueryResult> {
  const sql = raw.replaceAll("'<tenant>'", "$1").replaceAll("'<id>'", "$2");
  return sql === raw ? client.query(sql) : client.query(sql, [tenant, id]);
}
