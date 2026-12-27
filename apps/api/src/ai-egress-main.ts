// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC6b (HF3 §7, K8): EIER-CLI for AI-grensens register og organisasjonenes modellpolicy (kun metadata, aldri verdier, aldri leverandørkall). All logikk ligger i `ai-egress-cli.ts`; denne filen er kun prosess-inngangen.
// Se `docs/runbooks/WPMC6B_AI_EGRESS.md`.
//
// Autoritet (samme argument som `connections-main.ts`/`vault-refs-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører automatisk.
// Alle skrivende kommandoer er en DRY-RUN uten typet --confirm.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/ai-egress.sh status --tenant tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/ai-egress-main.ts <kommando> ...
import "./normalize-env.ts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { runAiEgressCli } from "./ai-egress-cli.ts";
import { ownerConfigOrExit } from "./owner.ts";

const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runAiEgressCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id, tenant_id: ownerConfig.tenant_id },
    pool: adminPool,
    env: process.env,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) }
  });
} finally {
  await adminPool.end();
}
