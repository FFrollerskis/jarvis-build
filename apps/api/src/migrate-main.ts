// One-shot migrasjonskjøring (BO-07): kjøres som egen compose-tjeneste FØR api/worker
// starter (service_completed_successfully) slik at flere instanser aldri kappløper
// om skjemaet. Avslutter med kode 0 kun når alle migrasjoner er på plass.
// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// Q-21 (2026-08-15): kjører med ADMIN-config (CREATE ROLE/ALTER TABLE...ENABLE RLS/
// CREATE EXTENSION krever admin-privilegier) - ALDRI runtime-config. Bootstrapper i
// samme kjøring den ekte runtime-LOGIN-rollen api/worker skal koble til med, slik at
// de aldri trenger/kan falle tilbake til admin-tilkoblingen.
import "./normalize-env.ts";
import { DatabaseNotRegisteredError, adminConfigFromEnv, configFromEnv, createPool, ensureRuntimeRole, planMigrations, requireRegisteredDatabase, runMigrations } from "@jarvis/core";
import { MIGRATE_GUARD_SWITCHES, guardModesOrExit, guardSwitchesOrExit, migrateGuardModes } from "./guard-switches.ts";
import { ownerConfigOrExit } from "./owner.ts";
import { bootstrapPlatformRole } from "./platform-vault-wiring.ts";
import { seedOwner } from "./seed.ts";

// WP-SECFIX8 (H2): en skrivefeil i en boolsk vernebryter stopper jobben FØR database og migreringer (f.eks. `JARVIS_MIGRATE_PLAN_ONLY=True` skal aldri kjøre den ekte migreringen).
guardSwitchesOrExit(process.env, MIGRATE_GUARD_SWITCHES, 1);
// WP-SECFIX8 (H3): oppstartslinjen for bryterne migrate får. En rad lest som `invalid` stopper jobben FØR database og migreringer (api og worker nekter den samme verdien).
const guardModes = migrateGuardModes(process.env);
console.log(JSON.stringify({ msg: "guard_switch_modes", process: "migrate", modes: guardModes }));
guardModesOrExit(guardModes, 1);
// Remediering del 2 (JARVIS-065): eier-identiteten seedes fra validert konfig (fail closed uten) - ingen defaults.
const owner = ownerConfigOrExit();

const resolvedAdminConfig = adminConfigFromEnv();
// Q-21 HOST RECOVERY #2 (2026-08-15): grunnsannhets-diagnostikk - hvilken rolle
// prosessen FAKTISK forsøker å koble til med, FØR migrasjoner kjøres. Skrives av
// migrate-PROSESSEN selv (ikke antatt av host-scriptet som starter containeren) -
// eneste pålitelige måte å avgjøre om en Docker/Compose-miljøvariabel-tvetydighet
// ga migrate en annen bruker enn den host-scriptet beregnet. Aldri passordet.
console.log(`migrate_effective_db_user=${resolvedAdminConfig.user}`);

const adminPool = createPool(resolvedAdminConfig);

async function migrateAndBootstrap(): Promise<void> {
  const applied = await runMigrations(adminPool);
  console.log(JSON.stringify({ msg: "migrations_applied", count: applied.length, files: applied }));
  // WP-SECFIX23: en base gjenopprettet til en ny klynge/database stopper her (api og worker venter på denne jobben), FØR noe seedes eller tjenestene startes mot gjenopprettede data.
  try {
    console.log(JSON.stringify({ msg: "database_registration", state: await requireRegisteredDatabase(adminPool) }));
  } catch (err) {
    if (!(err instanceof DatabaseNotRegisteredError)) throw err;
    console.error(JSON.stringify({
      msg: "restored_database_not_registered",
      action_no: "Basen er ikke den som sist ble migrert (ny klynge eller database). Gjenanvend slettingene før tjenestene startes: modules/watchdog/scripts/reapply-erasures.ts (docs/DATA_ERASURE.md §8)."
    }));
    process.exitCode = 1;
    return;
  }
  // Owner-seed (BO-08 + D-30 voice-device): idempotent, delt funksjon (testes
  // direkte) - fjerner det manuelle one-time-SQL-steget fra BO-07.
  await seedOwner(adminPool, owner);

  const runtime = configFromEnv();
  const adminUser = process.env["JARVIS_DB_ADMIN_USER"] ?? "postgres";
  if (runtime.user && runtime.password && runtime.user !== adminUser) {
    const result = await ensureRuntimeRole(adminPool, { user: runtime.user, password: runtime.password });
    console.log(JSON.stringify({ msg: "runtime_role_ensured", role: result.role, created: result.created }));
  } else {
    // Fail-closed i api/worker (assertRuntimeCredentialsConfigured) fanger dette ved
    // oppstart - her logges det kun som synlig varsel, migrasjonen skal ikke stoppe
    // (en fersk .env uten runtime-credentials ennå skal fortsatt kunne migreres).
    console.log(
      JSON.stringify({
        msg: "runtime_role_bootstrap_skipped",
        reason: "JARVIS_DB_USER/JARVIS_DB_PASSWORD ikke satt til en distinkt runtime-rolle - se Q-21 i docs/OPEN_QUESTIONS.md"
      })
    );
  }

  // WP-MC5a (K8): plattformens egen DB-rolle - kun med plattformbryteren på (se platform-vault-wiring.ts; AV = ingenting skjer og ingenting leses). Aldri passordet i loggen.
  const platformRole = await bootstrapPlatformRole(adminPool, process.env);
  if (platformRole !== null) console.log(JSON.stringify(platformRole));

  console.log(JSON.stringify({ msg: "migrations_complete", owner_seed: "ensured" }));
}

try {
  // D-395 (JARVIS-075): `--plan` (eller JARVIS_MIGRATE_PLAN_ONLY=true) er skrivebeskyttet - viser hva som VILLE blitt anvendt, hvilke anvendte
  // filer som er endret og hvilke databaserader koden ikke kjenner. Kjøres FØR backup/anvendelse; exit 2 hvis en anvendt fil er endret.
  if (process.argv.includes("--plan") || process.env["JARVIS_MIGRATE_PLAN_ONLY"] === "true") {
    const plan = await planMigrations(adminPool);
    console.log(JSON.stringify({ msg: "migration_plan", ...plan }));
    process.exitCode = plan.checksum_mismatches.length > 0 ? 2 : 0;
  } else {
    await migrateAndBootstrap();
  }
} finally {
  await adminPool.end();
}
