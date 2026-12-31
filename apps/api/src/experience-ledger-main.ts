// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-CI1a: EIER-CLI for erfaringsregisteret (status, list, show, forget, purge) på NAS-en. All logikk ligger i `experience-ledger-cli.ts`; denne filen er kun prosess-inngangen. Se `docs/runbooks/WPCI1A_EXPERIENCE_LEDGER.md`.
// Autoritet: du har tilgang til maskinen og kjørte kommandoen selv. CLI-en kobler til som RUNTIME-rolle (RLS og triggerne i migrasjon 255 gjelder), og starten feiler lukket hvis rollen omgår RLS.
//
//   ops/nas/experience-ledger.sh status --tenant tenant-eksempel
import "./normalize-env.ts";
import { assertRuntimeCredentialsConfigured, assertRuntimeRoleSafe, configFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runExperienceLedgerCli } from "./experience-ledger-cli.ts";

const owner = ownerConfigOrExit();
assertRuntimeCredentialsConfigured();
const pool = createPool(configFromEnv());
try {
  await assertRuntimeRoleSafe(pool);
  process.exitCode = await runExperienceLedgerCli(process.argv.slice(2), {
    pool,
    env: process.env,
    owner: { owner_person_id: owner.owner_person_id },
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
} catch (error) {
  // Kun navn og kode: en driverfeil kan bære adresse, bruker eller verdier i meldingen. Rollevaktens melding er forfattet og bærer kun rollenavn og to flagg.
  const authored = error instanceof Error && error.message.startsWith("runtime_db_role_unsafe:") ? error.message : null;
  const code = (error as { code?: unknown } | null)?.code;
  console.error(authored ?? `feil: ${error instanceof Error ? error.name : "ukjent"}${typeof code === "string" ? ` (${code.slice(0, 10)})` : ""} - meldingen gjengis ikke`);
  process.exitCode = 3;
} finally {
  await pool.end();
}
