// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-DX1b: EIER-CLI for utboks-konsumentene (status, skip) på NAS-en. All logikk ligger i `event-consumers-cli.ts`; denne filen er kun prosess-inngangen. Se `docs/runbooks/WPDX1B_EVENT_BACKBONE.md`.
// Autoritet: du har tilgang til maskinen og kjørte kommandoen selv. CLI-en kobler til som RUNTIME-rolle (RLS gjelder), og starten feiler lukket hvis rollen omgår RLS. Kjøres i `api`-tjenesten, som har flagget og eier-id-en.
//
//   docker compose run --rm --no-deps -T api node --experimental-transform-types apps/api/src/event-consumers-main.ts status --tenant tenant-eksempel
import "./normalize-env.ts";
import { assertRuntimeCredentialsConfigured, assertRuntimeRoleSafe, configFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runEventConsumersCli } from "./event-consumers-cli.ts";

const owner = ownerConfigOrExit();
assertRuntimeCredentialsConfigured();
const pool = createPool(configFromEnv());
try {
  await assertRuntimeRoleSafe(pool);
  process.exitCode = await runEventConsumersCli(process.argv.slice(2), {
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
