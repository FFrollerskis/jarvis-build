import ts from "typescript";
import { blankSqlNoise } from "../../../../packages/contracts/src/program/sql-schema.ts";

/**
 * WP-CRIT1: hva som teller som LESING i en SQL-tekst, felles for hendelses- og tabellvakten.
 * Teksten er hele strengen eller malen (`sqlStrings`), ikke hver maldel for seg. Kommentarer blankes (utkommentert SQL beviser ingenting).
 * En ren opprydding er ikke konsum: en setning som sletter fra tabellen uten å gi radene tilbake leser den bare for å slette
 * (`DELETE FROM t WHERE id IN (SELECT id FROM t ...)`, og funksjonen `prune_x()`). Å gi radene tilbake (`UPDATE`/`DELETE ... RETURNING kolonne`) er derimot å lese dem.
 * GRENSE: setninger deles på `;`; `RETURNING 1`/`true` regnes som telling, ikke lesing.
 */

/** Alle strenger og maler i en TS-fil; hver `${...}` blir ` ? `, så en mal leses som én tekst og navn satt inn dynamisk ikke gjettes. */
export function sqlStrings(rel: string, text: string): string[] {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text + node.templateSpans.map((s) => ` ? ${s.literal.text}`).join(""));
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export const withoutComments = (sql: string): string => blankSqlNoise(sql, { keepStrings: true });

export const sqlStatements = (sql: string): string[] => sql.split(";");

/** Gir setningen radene tilbake (ikke bare en teller)? */
export const returnsRows = (statement: string): boolean => /\bRETURNING\b(?!\s+(?:1|true)\b)/i.test(statement);

/** Er lesingen av `table` i denne setningen bare opprydding? */
export function isCleanupOf(statement: string, table: string): boolean {
  if (returnsRows(statement)) return false;
  return new RegExp(`\\bDELETE\\s+FROM\\s+(?:ONLY\\s+)?(?:public\\.)?"?${table}"?(?![A-Za-z0-9_])`, "i").test(statement);
}
