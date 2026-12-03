// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC13a K6 (DV7): EIER-KOMMANDO som tester den uavhengige varslingskanalen. All logikk ligger i `security-channel-selftest-cli.ts`; denne filen er kun prosess-inngangen. Ingenting kjører automatisk (hverken ved oppstart, seed eller
// migrering), og kommandoen har ingen databasetilgang. Se `docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md`.
//
// Bruk (på NAS, fra repoets rot - kjører i `api`-tjenesten, som har kanalens miljø):
//   ops/nas/security-channel-selftest.sh status                      # er kanalen konfigurert? (sender ingenting)
//   ops/nas/security-channel-selftest.sh send                        # tørrkjøring
//   ops/nas/security-channel-selftest.sh send --confirm send-test    # sender ÉT testvarsel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/security-channel-selftest-main.ts <kommando> [--confirm send-test]
import "./normalize-env.ts";
import { createSelfTestSecretProvider } from "./security-alert-channel.ts";
import { runSecurityChannelSelfTestCli } from "./security-channel-selftest-cli.ts";

process.exitCode = await runSecurityChannelSelfTestCli(process.argv.slice(2), {
  env: process.env,
  secretProvider: createSelfTestSecretProvider(),
  io: { out: (line) => console.log(line), err: (line) => console.error(line) }
});
