// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC2 (HF3 MC-2, D-497): EIER-CLI for organisasjonsmodellen (livssyklus, medlemskap, bakfylling, status) på NAS-en. All logikk ligger i `org-admin-cli.ts`
// (og tjenestene i @jarvis/core); denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC2_ORG_SCHEMA.md` for bruk og utrulling.
//
// Autoritet (samme argument som `provision-business-tenant-main.ts`/`enroll-ticket-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential
// (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører automatisk - hverken ved oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/org-admin.sh status --tenant tenant-eksempel
//   ops/nas/org-admin.sh lifecycle --tenant tenant-eksempel --to suspended --reason "begrunnelse" --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/org-admin-main.ts <kommando> ...
import "./normalize-env.ts";
import { MC_MEMBERSHIP_V2_SWITCH, membershipV2Enabled } from "@jarvis/contracts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { guardSwitchesOrExit } from "./guard-switches.ts";
import { ownerConfigOrExit } from "./owner.ts";
import { runOrgAdminCli } from "./org-admin-cli.ts";

// WP-SECFIX8: en skrivefeil i medlemskapsflagget stopper CLI-en (kode 2) FØR database - aldri stille «uten håndheving».
guardSwitchesOrExit(process.env, [MC_MEMBERSHIP_V2_SWITCH], 2);
// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runOrgAdminCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id, owner_tenant_id: ownerConfig.tenant_id },
    pool: adminPool,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    membershipV2: membershipV2Enabled(process.env)
  });
} finally {
  await adminPool.end();
}
