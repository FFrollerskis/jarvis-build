// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC5b (HF3 MC-5 del b, K7, VT6): EIER-CLI for det SANITERTE EKSPORT-GATET (prod -> staging). All logikk ligger i `sanitized-export-cli.ts` (og reglene i `@jarvis/core`, `vault-v2/export`); denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC5B_VAULT_V2.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører automatisk. Eksport leser kun fra prod
// (JARVIS_ENV=prod, READ ONLY), innlasting skriver kun i staging (JARVIS_ENV=staging); begge er en DRY-RUN uten typet --confirm. Saltet til pseudonymene lages her per kjøring og kan ikke oppgis utenfra. Eksportfilen går til STDOUT; oppsummering og feil til STDERR.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/sanitized-export.sh allowlist
//   ops/nas/sanitized-export.sh export --tenant tenant-eksempel --target-environment staging                          # tørrkjøring
//   ops/nas/sanitized-export.sh export --tenant tenant-eksempel --target-environment staging --confirm tenant-eksempel --out eksport.json
//   ops/nas/sanitized-export.sh import --in eksport.json [--confirm exp_...]                                         # i staging-miljøet
//
// Direkte (utvikling):
//   node --experimental-transform-types src/sanitized-export-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runSanitizedExportCli } from "./sanitized-export-cli.ts";

/** All inndata fra stdin (kun import); aldri blokkerende når stdin er en terminal uten data (en feil gir tom streng og avvises som ugyldig fil). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// Eier fra validert konfig (fail closed uten) - samme kilde som seed, provisjonering, org-admin og device-trust.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runSanitizedExportCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id },
    pool: adminPool,
    env: process.env,
    // stdout er KUN eksportfilen; alt annet (oppsummering, feil) går til stderr
    io: { out: (line) => console.error(line), err: (line) => console.error(line), artifact: (text) => { process.stdout.write(text); } },
    readInput: readStdin
  });
} finally {
  await adminPool.end();
}
