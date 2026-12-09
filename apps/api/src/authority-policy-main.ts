// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC7 (HF3 MC-7, D-497): EIER-CLI for authority-policyer (status, verify, template, seed, publish) på NAS-en. All logikk ligger i `authority-policy-cli.ts` (og tjenesten i @jarvis/core); denne filen er kun prosess-inngangen.
// Se `docs/runbooks/WPMC7_AUTHORITY_V2.md` for bruk og utrulling.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører
// automatisk - hverken ved oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm.
// Flagget JARVIS_MC_AUTHORITY_V2 leses ALDRI her (det settes kun i api og worker; wiringen i `authority-v2-wiring.ts` er det ENE lesestedet): CLI-en sier at modusen er ukjent her (fiks-runde 1, A-F4/B-L4).
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/authority-policy.sh status --tenant tenant-eksempel
//   ops/nas/authority-policy.sh seed --tenant tenant-eksempel --kind external --reason "begrunnelse" --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/authority-policy-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { readPolicyFile, readPolicyStream } from "./authority-policy-io.ts";
import { runAuthorityPolicyCli } from "./authority-policy-cli.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runAuthorityPolicyCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id, owner_tenant_id: ownerConfig.tenant_id },
    pool: adminPool,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    readFile: readPolicyFile,
    readStdin: () => readPolicyStream(process.stdin)
  });
} finally {
  await adminPool.end();
}
