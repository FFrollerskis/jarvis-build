// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-EV8 del b, KUN for flyttesten av utføreren: samme komposisjon som `src/release-main.ts`, men med konstitusjonskatalogen fra `EV8B_CONFIG_DIR` (repoets konstitusjon er usignert og gir alltid frys).
// Uten variabelen er katalogen repoets. Den ekte inngangen kjøres i samme test uten denne filen. Ikke noe her ligger på produksjonsflaten.
import "../../src/normalize-env.ts";
import type pg from "pg";
import { adminConfigFromEnv, assertRuntimeCredentialsConfigured, assertRuntimeRoleSafe, configFromEnv, createPool } from "@jarvis/core";
import { KillSwitch } from "@jarvis/policy";
import { errorClass } from "../../src/evolution-source.ts";
import { readRegularFile, readStreamCapped } from "../../src/expert-registry-io.ts";
import { successTaskReaderFromEnv } from "../../src/outcome-ledger-wiring.ts";
import { ownerConfigOrExit } from "../../src/owner.ts";
import { runReleaseCli } from "../../src/release-cli.ts";
import { REPO_CONSTITUTION_DIR } from "../../src/release-signals.ts";
import { createConfiguredSloReportProvider } from "../../src/slo-source.ts";

const owner = ownerConfigOrExit();
assertRuntimeCredentialsConfigured();
const pool = createPool(configFromEnv());
let admin = null as pg.Pool | null;
try {
  await assertRuntimeRoleSafe(pool);
  const killSwitch = new KillSwitch(pool);
  process.exitCode = await runReleaseCli(process.argv.slice(2), {
    owner: { owner_person_id: owner.owner_person_id, tenant_id: owner.tenant_id },
    pool,
    adminPool: () => (admin ??= createPool(adminConfigFromEnv())),
    env: process.env,
    configDir: process.env["EV8B_CONFIG_DIR"] || REPO_CONSTITUTION_DIR,
    slo: createConfiguredSloReportProvider(pool, owner.tenant_id, process.env, successTaskReaderFromEnv(pool, process.env)),
    killSwitchActive: () => killSwitch.isActiveDurable(),
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    readFile: readRegularFile,
    readStdin: (maxBytes) => readStreamCapped(process.stdin, maxBytes)
  });
} catch (error) {
  console.error(`feil: ${errorClass(error)} (meldingen gjengis ikke)`);
  process.exitCode = 3;
} finally {
  await admin?.end();
  await pool.end();
}
