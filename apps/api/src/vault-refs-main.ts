// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC5b (HF3 MC-5 del b, K2/K6/K11): EIER-CLI for per-org-registeret over hemmelighetsreferanser (`secret_refs`; kun metadata, aldri verdier). All logikk ligger i `vault-refs-cli.ts`; denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC5B_VAULT_V2.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører automatisk - hverken ved
// oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm. Ingen kommando leser, skriver eller viser en hemmelighetsverdi: verdiene legger DU inn i hvelvet.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/vault-refs.sh status --tenant tenant-eksempel
//   ops/nas/vault-refs.sh register --tenant tenant-eksempel --environment prod --purpose notifications --name slack-bot --risk-class C --job-classes interactive,background_job --connector slack --credential-ref JARVIS_SLACK_BOT_TOKEN --last-rotated 2026-11-01
//
// Direkte (utvikling):
//   node --experimental-transform-types src/vault-refs-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { CONNECTOR_REGISTRY } from "@jarvis/tool-gateway";
import { ownerConfigOrExit } from "./owner.ts";
import { connectorCatalogFrom, runVaultRefsCli } from "./vault-refs-cli.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed, provisjonering, org-admin og device-trust.
const ownerConfig = ownerConfigOrExit();
const catalog = connectorCatalogFrom(CONNECTOR_REGISTRY);
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runVaultRefsCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id },
    pool: adminPool,
    env: process.env,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    knownConnectorIds: catalog.knownConnectorIds,
    connectorCredentialRefs: catalog.connectorCredentialRefs,
    reservedCredentialRefs: new Set([BUSINESS_INTERNAL_CREDENTIAL_REF])
  });
} finally {
  await adminPool.end();
}
