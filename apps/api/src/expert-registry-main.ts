// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-EX0b (HF4 EX-0 del b): EIER-CLI for ekspertregisteret (status, list, show, verify, import, export, eval-register, request-publish, publish, record-check, recall, route) på NAS-en. All logikk ligger i `expert-registry-cli.ts`; denne filen er kun
// prosess-inngangen og bygger de ekte portene (`expert-registry-wiring.ts`: konstitusjon, modellkatalog og autoritet). Se `docs/runbooks/WPEX0B_EXPERT_REGISTRY.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`/`authority-policy-main.ts`, D-131): du har tilgang til maskinen og kjørte kommandoen selv. Ingenting kjører automatisk, og dette er IKKE api, worker, en rute, et
// modellverktøy eller en jobb. Til forskjell fra authority-policy kjører CLI-en med RUNTIME-rollen (NOSUPERUSER NOBYPASSRLS: RLS, minnerom-policyene og triggerne i migrasjon 190 gjelder): starten feiler lukket hvis rollen omgår RLS.
// Flagget JARVIS_EXPERTISE leses KUN i CLI-logikken (skrivende kommandoer unntatt recall nektes når det er av; ugyldig verdi nektes), aldri i api eller worker.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har runtime-rollens påloggingsopplysninger; utkast på stdin og eksport på stdout, ingen volummontering):
//   ops/nas/expert-registry.sh status --tenant tenant-eksempel
//   ops/nas/expert-registry.sh import --tenant tenant-eksempel --stdin < utkast.json                                   # dry-run
//   ops/nas/expert-registry.sh import --tenant tenant-eksempel --stdin --confirm tenant-eksempel < utkast.json
//   ops/nas/expert-registry.sh export --tenant tenant-eksempel --version exv1_<64 hex> --stdout --confirm tenant-eksempel > pakke.json
//
// Direkte (utvikling):
//   node --experimental-transform-types src/expert-registry-main.ts <kommando> ...
import "./normalize-env.ts";
import { assertRuntimeCredentialsConfigured, assertRuntimeRoleSafe, configFromEnv, createPool } from "@jarvis/core";
import { systemClock } from "@jarvis/expert-registry";
import { ownerConfigOrExit } from "./owner.ts";
import { openNewFile, readRegularFile, readStreamCapped } from "./expert-registry-io.ts";
import { describeUnexpectedError, runExpertRegistryCli } from "./expert-registry-cli.ts";
import { expertRegistryPorts } from "./expert-registry-wiring.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const owner = ownerConfigOrExit();
// Fail closed FØR tilkobling forsøkes: manglende runtime-bruker eller samme bruker som admin stopper starten (meldingen er forfattet og bærer kun variabelnavn).
assertRuntimeCredentialsConfigured();
const pool = createPool(configFromEnv());
try {
  await assertRuntimeRoleSafe(pool);
  process.exitCode = await runExpertRegistryCli(process.argv.slice(2), {
    owner: { owner_person_id: owner.owner_person_id },
    pool,
    env: process.env,
    clock: systemClock,
    // årsaker til nekt fra konstitusjon og autoritet (kun lukkede koder og id-er) går til stderr
    ports: expertRegistryPorts({ pool, env: process.env, owner_person_id: owner.owner_person_id, clock: systemClock, log: (line) => console.error(JSON.stringify(line)) }),
    io: {
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      raw: (text) => {
        process.stdout.write(text);
      }
    },
    readFile: readRegularFile,
    readStdin: (maxBytes) => readStreamCapped(process.stdin, maxBytes),
    openNewFile
  });
} catch (error) {
  // Kun navn og kode: en tilkoblings- eller driverfeil kan bære adresse, bruker eller verdier i meldingen. Unntaket er rollevakten, hvis melding er forfattet og kun bærer rollenavn og to flagg.
  const authored = error instanceof Error && error.message.startsWith("runtime_db_role_unsafe:") ? error.message : null;
  console.error(authored ?? `feil: ${describeUnexpectedError(error)} (meldingen gjengis ikke)`);
  process.exitCode = 3;
} finally {
  await pool.end();
}
