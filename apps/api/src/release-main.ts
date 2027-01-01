// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-EV8 del a (HF2 §15): EIER-CLI for utgivelsesregisteret (status, plan, advance, record deploy|rollback|manifest) på NAS-en. All logikk ligger i `release-cli.ts`; denne filen er kun prosess-inngangen.
// Se `ops/nas/release.sh` og `docs/runbooks/WPEV8_RELEASE_PLANE.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`authority-policy-main.ts`, D-131): du har tilgang til maskinen og kjørte kommandoen selv. Ingenting kjører automatisk; dette er IKKE api, worker, en rute, et
// modellverktøy eller en jobb. All lesing går med RUNTIME-rollen (RLS gjelder); admin-forbindelsen åpnes KUN ved en bekreftet skriving (runtime har bare SELECT på release-tabellene).
//
// Tjenestemålene (SLO) i frys-signalene komponeres av den SAMME funksjonen som api-et bruker: med `JARVIS_EV_SLO_EXTENDED=on` teller et brudd på et utvidet mål også her. Variablene den trenger
// (`JARVIS_EV_SLO_EXTENDED`, `JARVIS_WORKER_REGISTRY`, `JARVIS_EV_OUTCOME_LEDGER`) videresendes derfor til `migrate`-containeren (`infra/local/service-env.mjs`).
//
// Direkte (utvikling):
//   node --experimental-transform-types src/release-main.ts <kommando> ...
import "./normalize-env.ts";
import type pg from "pg";
import { adminConfigFromEnv, assertRuntimeCredentialsConfigured, assertRuntimeRoleSafe, configFromEnv, createPool } from "@jarvis/core";
import { KillSwitch } from "@jarvis/policy";
import { errorClass } from "./evolution-source.ts";
import { readRegularFile, readStreamCapped } from "./expert-registry-io.ts";
import { successTaskReaderFromEnv } from "./outcome-ledger-wiring.ts";
import { ownerConfigOrExit } from "./owner.ts";
import { runReleaseCli } from "./release-cli.ts";
import { REPO_CONSTITUTION_DIR } from "./release-signals.ts";
import { createConfiguredSloReportProvider } from "./slo-source.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const owner = ownerConfigOrExit();
// Fail closed FØR tilkobling forsøkes: manglende runtime-bruker eller samme bruker som admin stopper starten.
assertRuntimeCredentialsConfigured();
const pool = createPool(configFromEnv());
// `as`: tilordningen skjer i `adminPool`-lukkingen, og uten den innsnevrer kompilatoren variabelen til `null` i `finally`.
let admin = null as pg.Pool | null;
try {
  await assertRuntimeRoleSafe(pool);
  const killSwitch = new KillSwitch(pool);
  process.exitCode = await runReleaseCli(process.argv.slice(2), {
    owner: { owner_person_id: owner.owner_person_id, tenant_id: owner.tenant_id },
    pool,
    adminPool: () => (admin ??= createPool(adminConfigFromEnv())),
    env: process.env,
    configDir: REPO_CONSTITUTION_DIR,
    slo: createConfiguredSloReportProvider(pool, owner.tenant_id, process.env, successTaskReaderFromEnv(pool, process.env)),
    killSwitchActive: () => killSwitch.isActiveDurable(),
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    readFile: readRegularFile,
    readStdin: (maxBytes) => readStreamCapped(process.stdin, maxBytes)
  });
} catch (error) {
  // Kun klasse og kode: en tilkoblings- eller driverfeil kan bære adresse, bruker eller verdier i meldingen. Unntaket er rollevakten, hvis melding er forfattet og kun bærer rollenavn og to flagg.
  const authored = error instanceof Error && error.message.startsWith("runtime_db_role_unsafe:") ? error.message : null;
  console.error(authored ?? `feil: ${errorClass(error)} (meldingen gjengis ikke)`);
  process.exitCode = 3;
} finally {
  await admin?.end();
  await pool.end();
}
