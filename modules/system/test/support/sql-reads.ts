import { blankSqlNoise } from "../../../../packages/contracts/src/program/sql-schema.ts";

/**
 * WP-CRIT1: hva som teller som LESING i en SQL-tekst, felles for hendelses- og tabellvakten.
 * Kommentarer blankes (utkommentert SQL beviser ingenting). En ren opprydding er ikke konsum: en setning som sletter fra tabellen uten å gi radene tilbake leser den bare for å slette
 * (`DELETE FROM t WHERE id IN (SELECT id FROM t ...)`, og funksjonen `prune_x()`). Å gi radene tilbake (`UPDATE`/`DELETE ... RETURNING kolonne`) er derimot å lese dem.
 * GRENSE: setninger deles på `;`; `RETURNING 1`/`true` regnes som telling, ikke lesing.
 */
export const withoutComments = (sql: string): string => blankSqlNoise(sql, { keepStrings: true });

export const sqlStatements = (sql: string): string[] => sql.split(";");

/** Gir setningen radene tilbake (ikke bare en teller)? */
export const returnsRows = (statement: string): boolean => /\bRETURNING\b(?!\s+(?:1|true)\b)/i.test(statement);

/** Er lesingen av `table` i denne setningen bare opprydding? */
export function isCleanupOf(statement: string, table: string): boolean {
  if (returnsRows(statement)) return false;
  return new RegExp(`\\bDELETE\\s+FROM\\s+(?:ONLY\\s+)?(?:public\\.)?"?${table}"?(?![A-Za-z0-9_])`, "i").test(statement);
}
