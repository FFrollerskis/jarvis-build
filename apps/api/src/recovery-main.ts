// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC4b (HF3 MC-4 del b, D-496/D-497): EIER-CLI for recovery, gjenopprettingskontakter og succession på NAS-en. All logikk ligger i `recovery-cli.ts` (og tjenestene i @jarvis/core); denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md`.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Godkjenning, fullføring, aktivering av succession og capabilities skrives KUN her (runtime-rollen har kun SELECT). Alle skrivende kommandoer er en DRY-RUN uten
// typet --confirm. CLI-en kjører i `api`-tjenesten (varslene sendes over samme kanal som api, og kontaktverdiene leses fra samme hemmelighetsleverandør); admin-legitimasjonen gis KUN til denne ene kjøringen av `ops/nas/recovery.sh` (aldri i compose-filen).
//
// Bruk (på NAS, fra repoets rot):
//   ops/nas/recovery.sh status --tenant tenant-eksempel
//   ops/nas/recovery.sh succession-simulate --tenant tenant-eksempel --subject person-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/recovery-main.ts <kommando> ...
import "./normalize-env.ts";
import { readFileSync } from "node:fs";
import { deviceTrustMode, recoveryMode } from "@jarvis/contracts";
import { DeviceTrustService, RecoveryAdminService, SuccessionService, adminConfigFromEnv, configFromEnv, createPool } from "@jarvis/core";
import { EnvSecretProvider, FallbackSecretProvider, InfisicalSecretProvider } from "@jarvis/tool-gateway";
import { ownerConfigOrExit } from "./owner.ts";
import { RecoveryConfigError, UnavailableIdentityRecoveryPort, assertRecoveryConfig, composeRecovery } from "./recovery-wiring.ts";
import { runRecoveryCli } from "./recovery-cli.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    chunks.push(buffer);
    total += buffer.length;
    if (total > 20_000) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

const command = process.argv[2];
const env = process.env;
// Skrivende kommandoer krever at recovery er PÅ og gyldig konfigurert (samme regler som api); `status` kan alltid leses.
if (command !== "status" && command !== "succession-status") {
  try {
    assertRecoveryConfig(env);
    if (recoveryMode(env) !== "on") throw new RecoveryConfigError(["recovery_not_enabled"]);
  } catch (err) {
    console.error(`recovery er ikke slått på eller er ugyldig konfigurert: ${err instanceof RecoveryConfigError ? err.problems.join(",") : "ukjent"} (JARVIS_MC_RECOVERY=on; docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)`);
    process.exit(2);
  }
}
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
const pool = createPool(configFromEnv());
try {
  const trustMode = deviceTrustMode(env);
  const trust = new DeviceTrustService(pool, { mode: trustMode === "off" ? "observe" : trustMode });
  // Samme kjede som api for hemmeligheter: Infisical først, så miljø.
  const secretProvider = new FallbackSecretProvider(new InfisicalSecretProvider(), new EnvSecretProvider());
  const composed = composeRecovery({ pool, env, trust, secretProvider });
  const admin = new RecoveryAdminService({ adminPool, runtime: composed.service, identity: new UnavailableIdentityRecoveryPort(), signals: composed.signals, trustPolicy: trust.policy });
  const succession = new SuccessionService({ adminPool, runtime: composed.service, recoveryEnabled: recoveryMode(env) === "on", trustPolicy: trust.policy });
  process.exitCode = await runRecoveryCli(process.argv.slice(2), {
    adminPool,
    recovery: composed.service,
    admin,
    succession,
    contacts: composed.contacts,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    readStdin,
    readFile: (path) => readFileSync(path, "utf8"),
    actor_ref: `person:${ownerConfig.owner_person_id}`
  });
} finally {
  await pool.end();
  await adminPool.end();
}
