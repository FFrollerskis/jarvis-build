// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC6a (HF3 MC-6 del a, K8): EIER-CLI for tilkoblingsregisteret (`service_connections`) og provider-verifiseringene (`provider_verifications`; kun metadata, aldri verdier, aldri leverandørkall). All logikk ligger i `connections-cli.ts`; denne filen er kun prosess-inngangen.
// Se `docs/runbooks/WPMC6A_CONNECTIONS.md`.
//
// Autoritet (samme argument som `vault-refs-main.ts`/`org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører automatisk - hverken ved
// oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm. Ingen kommando leser, skriver eller viser en hemmelighetsverdi, og ingen kommando kaller en leverandør.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/connections.sh status --tenant tenant-eksempel
//   ops/nas/connections.sh register --tenant tenant-eksempel --environment prod --mode organization_owned --connector slack --label support_inbox --data-class BUSINESS_CONFIDENTIAL
//
// Direkte (utvikling):
//   node --experimental-transform-types src/connections-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { EMPIRE_SWITCH } from "@jarvis/empire-runtime";
import { connectorCatalogFromRegistry } from "./connections-catalog.ts";
import { runConnectionsCli } from "./connections-cli.ts";
import { empireConnectorCatalog } from "./empire-catalog.ts";
import { reconcileAfterConnectionCommand } from "./empire-tier-cli.ts";
import { guardSwitchesOrExit } from "./guard-switches.ts";
import { ownerConfigOrExit } from "./owner.ts";

// Eier fra validert konfig (fail closed uten) - samme kilde som seed, provisjonering, org-admin, device-trust og vault-refs.
const ownerConfig = ownerConfigOrExit();
guardSwitchesOrExit(process.env, [EMPIRE_SWITCH], 2);
const adminPool = createPool(adminConfigFromEnv());
try {
  const argv = process.argv.slice(2);
  const io = { out: (line: string) => console.log(line), err: (line: string) => console.error(line) };
  const exitCode = await runConnectionsCli(argv, {
    owner: { owner_person_id: ownerConfig.owner_person_id },
    pool: adminPool,
    env: process.env,
    io,
    catalog: connectorCatalogFromRegistry()
  });
  process.exitCode = exitCode;
  // WP-MCE1: en utført tilkoblingsendring avstemmer sikkerhetsnivået til virksomheten (kun JARVIS_EMPIRE=on; AV = ingenting).
  await reconcileAfterConnectionCommand({ argv, exitCode, env: process.env, pool: adminPool, io, catalog: empireConnectorCatalog });
} finally {
  await adminPool.end();
}
