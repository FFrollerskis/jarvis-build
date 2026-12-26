// Gjenanvender slettinger i en database gjenopprettet UTENFOR BackupService (fra en databasedump). Kjøres ETTER `migrate` (som stopper for en ny base) og FØR appen startes mot basen (docs/DATA_ERASURE.md §8). Exit 0 = gjennomført,
// registrert i revisjonsloggen og basen registrert; alt annet = gjenopprettingen er IKKE fullført og ingenting er endret.
//
//   node --experimental-transform-types modules/watchdog/scripts/reapply-erasures.ts --ledger-db <database> | --ledger-backup <mappe> | --no-newer-ledger
//
// --ledger-db      en database med NYERE slettejournal enn den gjenopprettede (den gamle basen, eller en nyere dump lastet til en kladdebase på samme server). Kilden må inneholde basens nyeste revisjonsrad og være nyere
// --ledger-backup  mappen til en nyere logisk sikkerhetskopi
// --no-newer-ledger  uttrykkelig: det finnes ingen nyere journal (slettinger gjort etter dumpen kan da ha kommet tilbake)
//
// Miljø: JARVIS_DB_HOST/PORT/NAME (målbasen) og JARVIS_DB_ADMIN_USER/PASSWORD (samme som `migrate`).
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { reapplyErasuresToRestoredDatabase, RestoreLedgerCheckError, type ErasureLedgerSource } from "../src/restore-erasure.ts";

const [flag, value, ...rest] = process.argv.slice(2);
function usage(): never {
  console.error("bruk: reapply-erasures.ts --ledger-db <database> | --ledger-backup <mappe> | --no-newer-ledger");
  process.exit(2);
}

const config = adminConfigFromEnv();
let ledgerPool: ReturnType<typeof createPool> | undefined;
let source: ErasureLedgerSource;
if (flag === "--ledger-db" && value && rest.length === 0) {
  // Målbasen selv har ikke noe nyere enn det den allerede inneholder.
  if (value === config.database) usage();
  ledgerPool = createPool({ ...config, database: value });
  source = { kind: "database", pool: ledgerPool };
} else if (flag === "--ledger-backup" && value && rest.length === 0) {
  source = { kind: "backup", dir: value };
} else if (flag === "--no-newer-ledger" && value === undefined) {
  source = { kind: "none" };
} else {
  usage();
}

const target = createPool(config);
try {
  const report = await reapplyErasuresToRestoredDatabase(target, source);
  console.log(JSON.stringify({ msg: "restore_erasures_reapplied", ...report }));
} catch (err) {
  const message = err instanceof Error ? err.message : "";
  const code = (err as { code?: unknown }).code;
  // Kun feilkoder: en databasefeil kan inneholde verdier fra radene.
  console.error(JSON.stringify({ msg: "restore_erasure_reapply_failed", reason: /^restore_[a-z_]+$/.test(message) ? message : "unexpected_error", ...(typeof code === "string" ? { code } : {}), ...(err instanceof RestoreLedgerCheckError ? err.freshness : {}) }));
  process.exitCode = 1;
} finally {
  await target.end();
  await ledgerPool?.end();
}
