// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC4a (HF3 MC-4 del a, D-497): EIER-CLI for device trust på NAS-en (enhetsoversikt, eier-nedgradering/-gjenoppretting, «logg ut alle enheter»). All logikk ligger i `device-trust-cli.ts` (og tjenestene i @jarvis/core og
// @jarvis/owner-controls); denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC4A_DEVICE_TRUST.md` for bruk og utrulling.
//
// Autoritet (samme argument som `org-admin-main.ts`/`enroll-ticket-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører
// automatisk - hverken ved oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/device-trust.sh status --tenant tenant-eksempel
//   ops/nas/device-trust.sh revoke-all --tenant tenant-eksempel --scope person --person person-eksempel --reason "begrunnelse" --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/device-trust-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runDeviceTrustCli } from "./device-trust-cli.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed, provisjonering og org-admin.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runDeviceTrustCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id, owner_tenant_id: ownerConfig.tenant_id },
    pool: adminPool,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
} finally {
  await adminPool.end();
}
