import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, sourceFilesUnder } from "./mc8b-retrieval-scan.ts";
import type { Register } from "./mc8b-retrieval-register.ts";

/**
 * WP-MC8b fiksrunde 1 (F1b): KILDEVAKT for STANDARDKOBLINGEN. Vakten (`RetrievalGuard`) er koblet inn ved at hver tjenestes konstruktør bygger `options.guard ?? RetrievalGuard.forPool(pool)`:
 * sammensetningsrøttene (`apps/api/src/main.ts`, `worker-main.ts`) sender ALDRI et `guard`-valg (de er bevisst urørt), så den virkelige koblingen er dette uttrykket. En refaktor som bytter det mot en
 * passthrough, `new RetrievalGuard()` (kun konsollsink, ingen revisjonsrad) eller fjerner det, må derfor felle en test. Rene funksjoner over kildetekst, så selvtestene kan mate dem med mutert tekst.
 */
export const DEFAULT_GUARD_EXPRESSION = /^\s*this\.guard\s*=\s*options\.guard\s*\?\?\s*RetrievalGuard\.forPool\(pool\);\s*$/;
const GUARD_ASSIGNMENT = /\bthis\.guard\s*=/;

/** Filer der guarden sendes inn som parameter fra en tjeneste (funksjonsform, ingen konstruktør): kallerne må sende `this.guard`. */
export const FUNCTION_FORM: Record<string, { callers: string; calls: string[] }> = {
  "modules/knowledge/src/entity-graph.ts": { callers: "modules/knowledge/src/retriever.ts", calls: ["documentsMentioning", "loadEntitiesForDocuments"] }
};

/** Tjenestene som kompisisjonsrøttene bygger (klassenavn i registerets WIRED-filer); et `guard`-valg i et kall til en av dem er forbudt i røttene. */
export const COMPOSITION_ROOTS = ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"] as const;

export function wiredServiceFiles(register: Register): string[] {
  return [...new Set(register.entries.filter((e) => e.status === "WIRED" && e.kind !== "tool").map((e) => e.file))].sort();
}

export type SourceReader = (file: string) => string;
export const diskReader: SourceReader = (file) => readFileSync(join(ROOT, file), "utf8");

export function classNamesIn(text: string): string[] {
  return [...text.matchAll(/\bexport\s+class\s+([A-Za-z0-9_]+)/g)].map((m) => m[1] as string);
}

/** Alle brudd mot regelen «hver tjenestekonstruktør har `options.guard ?? RetrievalGuard.forPool(pool)`, og røttene sender aldri et guard-valg» (tom liste = grønt). */
export function checkRetrievalWiring(register: Register, read: SourceReader = diskReader): string[] {
  const problems: string[] = [];
  const services = new Map<string, string[]>();
  for (const file of wiredServiceFiles(register)) {
    const text = read(file);
    if (FUNCTION_FORM[file] !== undefined) {
      const { callers, calls } = FUNCTION_FORM[file] as { callers: string; calls: string[] };
      const callerText = read(callers);
      for (const fn of calls) {
        const sites = [...callerText.matchAll(new RegExp(`\\b${fn}\\(([^;]*?)\\);`, "g"))];
        if (sites.length === 0) problems.push(`W1: ${callers} kaller ikke ${fn} (funksjonsformen er ikke koblet)`);
        for (const site of sites) if (!/\bthis\.guard\s*\)?\s*$/.test((site[1] as string).trimEnd())) problems.push(`W1: ${callers}: kallet til ${fn} sender ikke \`this.guard\` som siste argument`);
      }
      continue;
    }
    const assignments = text.split("\n").filter((line) => GUARD_ASSIGNMENT.test(line));
    if (assignments.length === 0) problems.push(`W2: ${file} er WIRED i registeret, men har ingen \`this.guard =\`-tilordning`);
    for (const line of assignments) {
      if (!DEFAULT_GUARD_EXPRESSION.test(line)) problems.push(`W3: ${file}: guard-tilordningen er ikke \`options.guard ?? RetrievalGuard.forPool(pool)\`: ${line.trim()}`);
    }
    if (!/\bguard\?:\s*RetrievalGuard\b/.test(text)) problems.push(`W4: ${file}: ingen \`guard?: RetrievalGuard\`-valg (standardkoblingen kan ikke overstyres av tester)`);
    services.set(file, classNamesIn(text));
  }
  // Alle kjernekallere av forPool står i en WIRED-fil (ingen skjult tredje vei til en annen sink).
  for (const file of [...new Set([...register.scan.roots.flatMap((r) => sourceFilesUnder(r)), ...register.scan.files])]) {
    const text = read(file);
    if (/\bRetrievalGuard\.forPool\(/.test(text) && !services.has(file)) problems.push(`W5: ${file} bruker RetrievalGuard.forPool men er ikke en WIRED rad i registeret`);
  }
  // Sammensetningsrøttene sender aldri et guard-valg og kjenner ikke vakten.
  const names = [...services.values()].flat();
  for (const root of COMPOSITION_ROOTS) {
    const text = read(root);
    if (/RetrievalGuard|retrieval-guard/.test(text)) problems.push(`W6: ${root} nevner RetrievalGuard (røttene skal ikke velge vakt; standardkoblingen gjør det)`);
    for (const name of names) {
      for (const m of text.matchAll(new RegExp(`new\\s+${name}\\(([^;]*?)\\)\\s*[;,)]`, "gs"))) {
        if (/\bguard\b/.test(m[1] as string)) problems.push(`W7: ${root}: new ${name}(...) sender et guard-valg`);
      }
    }
  }
  return problems;
}
