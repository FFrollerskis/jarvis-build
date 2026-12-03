// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC5a (K3/K5/K9): EIER-INITIERT plattform-CLI for hemmelighetsregisteret (kun metadata) og platform-vault. Hele logikken ligger i `platform-secrets-cli.ts`; denne filen er kun prosess-inngangen.
// Autoritet (samme argument som `provision-business-tenant-main.ts`, D-131): du kjører kommandoen selv på din egen maskin; ingenting kjører automatisk (hverken ved oppstart, seed eller migrering).
// DORMANT: uten JARVIS_PLATFORM_VAULT=on gjør CLI-en ingenting. Ingen kommando leser, skriver eller viser en hemmelighetsverdi.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har plattformnøklene):
//   ops/nas/platform-secrets.sh status
//   ops/nas/platform-secrets.sh seed --environment prod                  # tørrkjøring
//   ops/nas/platform-secrets.sh seed --environment prod --confirm prod
//   ops/nas/platform-secrets.sh stale --json > stale.json                # rapport til EV-17 (kontrakt; koblingen er DEFERRED)
//
// Direkte (utvikling):
//   node --experimental-transform-types src/platform-secrets-main.ts <kommando> [argumenter]
import "./normalize-env.ts";
import { randomUUID } from "node:crypto";
import { runPlatformSecretsCli } from "./platform-secrets-cli.ts";
import { openPlatformRuntime } from "./platform-secrets-runtime.ts";

process.exitCode = await runPlatformSecretsCli(
  process.argv.slice(2),
  { env: process.env, open: (env) => openPlatformRuntime(env), now: () => new Date(), sessionId: () => `cli-${randomUUID()}` },
  { out: (line) => console.log(line), err: (line) => console.error(line) }
);
