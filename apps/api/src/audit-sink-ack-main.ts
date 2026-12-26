// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC13b: EIERENS KVITTERING for sjekkpunktsinken. En ny eller tapt sink er ikke kvittert: worker skriver da ingenting dit og varsler. Denne CLI-en verifiserer alle tenanter mot databasen og sinken, viser brudd,
// sinkadvarsler og hva som mangler, og skriver (kun med --confirm) de manglende sjekkpunktene og kvitteringen. Kjøres som SAMME OS-bruker som worker (filene er 0600) med samme miljø (runtime-rollen).
//
// Bruk: node --experimental-transform-types src/audit-sink-ack-main.ts [--confirm] [--accept-violations]  (det siste godtar både brudd og sinkadvarsler)
// Kode 0 = kjørt (uten --confirm: kun visning); 1 = noe stopper (brudd, sinkadvarsel eller feil); 2 = konfigurasjonsfeil.
import { ownerConfigOrExit } from "./owner.ts";
import { AUDIT_CHECKPOINT_DIR_ENV, FileCheckpointSink, acknowledgeCheckpointSink, assertRuntimeRoleSafe, configFromEnv, createPool, errorCode } from "@jarvis/core";

const owner = ownerConfigOrExit();
const dir = process.env[AUDIT_CHECKPOINT_DIR_ENV];
if (dir === undefined || !dir.startsWith("/")) {
  console.error(`${AUDIT_CHECKPOINT_DIR_ENV} må være en absolutt mappe`);
  process.exit(2);
}
const apply = process.argv.includes("--confirm");
const acceptViolations = process.argv.includes("--accept-violations");
process.env["JARVIS_PROCESS"] ??= "cli";

const pool = createPool(configFromEnv());
try {
  await assertRuntimeRoleSafe(pool);
  const result = await acknowledgeCheckpointSink(pool, new FileCheckpointSink(dir), { apply, acceptViolations, personId: owner.owner_person_id });
  console.log(JSON.stringify({ msg: "audit_sink_acknowledgement", ...result }));
  if (!apply) console.log("Ingenting er skrevet. Kjør igjen med --confirm for å kvittere og fylle sinken.");
  else if (!result.blocked && !result.applied) console.log("Ingenting å gjøre: sinken er alt kvittert og komplett.");
  if (result.blocked) console.log("Stoppet: se violations/warnings/errors. Brudd og sinkadvarsler godtas kun eksplisitt med --accept-violations (etter at de er undersøkt).");
  process.exitCode = result.blocked ? 1 : 0;
} catch (err) {
  console.error(JSON.stringify({ msg: "audit_sink_acknowledgement_failed", code: errorCode(err) }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
