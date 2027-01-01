// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MCE1 (HF4 Empire del a): EIER-CLI for sikkerhetsnivå per virksomhet. All logikk ligger i `empire-tier-cli.ts`; denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMCE_EMPIRE.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`connections-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential, ingen rute, ingenting kjører automatisk. Skrivende kommandoer er en DRY-RUN uten typet --confirm.
// Ingen kommando kan sette eller senke et nivå (det er klasse D via api).
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten):
//   ops/nas/empire-tier.sh status
//   ops/nas/empire-tier.sh reconcile --tenant tenant-eksempel
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { EMPIRE_SWITCH } from "@jarvis/empire-runtime";
import { empireConnectorCatalog } from "./empire-catalog.ts";
import { runEmpireTierCli } from "./empire-tier-cli.ts";
import { guardSwitchesOrExit } from "./guard-switches.ts";

guardSwitchesOrExit(process.env, [EMPIRE_SWITCH], 2);
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runEmpireTierCli(process.argv.slice(2), {
    pool: adminPool,
    env: process.env,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    catalog: empireConnectorCatalog()
  });
} finally {
  await adminPool.end();
}
