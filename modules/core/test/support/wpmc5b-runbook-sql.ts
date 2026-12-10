import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * WP-MC5b fiksrunde 2: SQL-blokkene i runbooken (`docs/runbooks/WPMC5B_VAULT_V2.md`) er KJORT, ikke antatt: testene henter blokken ordrett herfra og kjorer den mot en ekte database, sa teksten eieren folger er den som er bevist.
 * En blokk er et kodegjerde med sprakmerket `sql` der forste linje er `-- vault-v2: <merke>`.
 */
const RUNBOOK = fileURLToPath(new URL("../../../../docs/runbooks/WPMC5B_VAULT_V2.md", import.meta.url));

/** SQL-blokken som starter med `-- vault-v2: <marker>` (ordrett, uten kodegjerdet). Feiler hvis blokken mangler eller finnes mer enn en gang. */
export function runbookSql(marker: string): string {
  const found: string[] = [];
  for (const m of readFileSync(RUNBOOK, "utf8").matchAll(/```sql\n([\s\S]*?)\n```/g)) {
    const body = m[1] as string;
    if (body.split("\n")[0]?.trim() === `-- vault-v2: ${marker}`) found.push(body);
  }
  if (found.length !== 1) throw new Error(`runbooken skal ha NOYAKTIG en SQL-blokk «-- vault-v2: ${marker}» (fant ${found.length})`);
  return found[0] as string;
}

/** Erstatter plassholderne `<tenant-id>` og `<ref-id>` (og kun disse) i en blokk. */
export function fillPlaceholders(sql: string, values: { tenant?: string; ref?: string }): string {
  return sql.split("<tenant-id>").join(values.tenant ?? "<tenant-id>").split("<ref-id>").join(values.ref ?? "<ref-id>");
}
