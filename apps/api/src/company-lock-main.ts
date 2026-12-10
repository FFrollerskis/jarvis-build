// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC4b (HF3 MC-4 del b, D-496/D-497): EIER-CLI for Company Lock på NAS-en (tier og lock-policy). All logikk ligger i `company-lock-cli.ts` (og tjenesten i @jarvis/core); denne filen er kun prosess-inngangen. Se `docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md`.
//
// Autoritet (samme argument som `authority-policy-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute. Skrivende kommandoer er en DRY-RUN uten typet --confirm.
// Flagget JARVIS_MC_COMPANY_LOCK leses ALDRI her (det settes kun i api og worker).
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/company-lock.sh status --tenant tenant-eksempel
//   ops/nas/company-lock.sh set-tier --tenant tenant-eksempel --tier elevated --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/company-lock-main.ts <kommando> ...
import "./normalize-env.ts";
import { readFileSync, statSync } from "node:fs";
import { CompanyLockAdminService, adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runCompanyLockCli } from "./company-lock-cli.ts";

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

function readPolicyFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 16_384) throw new Error("not_a_regular_policy_file");
  return readFileSync(path, "utf8");
}

const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runCompanyLockCli(process.argv.slice(2), {
    admin: new CompanyLockAdminService({ adminPool }),
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    readStdin,
    readFile: readPolicyFile,
    actor_ref: `person:${ownerConfig.owner_person_id}`
  });
} finally {
  await adminPool.end();
}
