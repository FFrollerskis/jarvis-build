// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC10 (HF3 MC-10, D-497) del a: EIER-CLI for org-budsjetter (show, publish, retire) på NAS-en. All logikk ligger i `finance-budget-cli.ts` (og admin-operasjonene i @jarvis/finance); denne filen er kun prosess-inngangen.
// Se `docs/runbooks/WPMC10_FINANCE_ORG.md` for bruk og utrulling.
//
// Autoritet (samme argument som `org-admin-main.ts`/`authority-policy-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører
// automatisk. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm. Flagget JARVIS_MC_FINANCE_ORG leses ALDRI her (det settes kun i api og worker; wiringen i `finance-org-wiring.ts` er det ENE lesestedet).
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/finance-budget.sh show --tenant tenant-eksempel
//   ops/nas/finance-budget.sh publish --tenant tenant-eksempel --budget drift --period month --currency NOK --hard 5000000 --provider neonomics --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/finance-budget-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runFinanceBudgetCli } from "./finance-budget-cli.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runFinanceBudgetCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id },
    pool: adminPool,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
} finally {
  await adminPool.end();
}
