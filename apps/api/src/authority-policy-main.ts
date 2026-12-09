// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
//
// WP-MC7 (HF3 MC-7, D-497): EIER-CLI for authority-policyer (status, verify, template, seed, publish) på NAS-en. All logikk ligger i `authority-policy-cli.ts` (og tjenesten i @jarvis/core); denne filen er kun prosess-inngangen.
// Se `docs/runbooks/WPMC7_AUTHORITY_V2.md` for bruk og utrulling.
//
// Autoritet (samme argument som `org-admin-main.ts`/`device-trust-main.ts`, D-131): du har admin-tilgang til databasen og kjørte kommandoen selv. Ingen ny credential (SAMME admin-DB-miljø som migrasjonene), ingen rute, ingenting kjører
// automatisk - hverken ved oppstart, seed eller migrering. Alle skrivende kommandoer er en DRY-RUN uten typet --confirm.
//
// Bruk (på NAS, fra repoets rot - kjører i `migrate`-tjenesten som har admin-DB):
//   ops/nas/authority-policy.sh status --tenant tenant-eksempel
//   ops/nas/authority-policy.sh seed --tenant tenant-eksempel --kind external --reason "begrunnelse" --confirm tenant-eksempel
//
// Direkte (utvikling):
//   node --experimental-transform-types src/authority-policy-main.ts <kommando> ...
import "./normalize-env.ts";
import { readFileSync, statSync } from "node:fs";
import { AUTHORITY_POLICY_MAX_BYTES, authorityV2Mode } from "@jarvis/contracts";
import { adminConfigFromEnv, createPool } from "@jarvis/core";
import { ownerConfigOrExit } from "./owner.ts";
import { runAuthorityPolicyCli } from "./authority-policy-cli.ts";

/** En policyfil MÅ være en vanlig fil (ikke en enhet, FIFO eller katalog) og høyst `AUTHORITY_POLICY_MAX_BYTES` byte; ellers kastes en feil (CLI-en sier «kunne ikke lese policyen»). */
function readPolicyFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > AUTHORITY_POLICY_MAX_BYTES) throw new Error("not_a_regular_policy_file");
  return readFileSync(path, "utf8");
}

/** Leser stdin med et hardt tak (taket + 1 byte avslører en for stor policy uten å lese resten). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    chunks.push(buffer);
    total += buffer.length;
    if (total > AUTHORITY_POLICY_MAX_BYTES + 1) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Eier fra validert konfig (fail closed uten) - samme kilde som seed og provisjonering.
const ownerConfig = ownerConfigOrExit();
const adminPool = createPool(adminConfigFromEnv());
try {
  process.exitCode = await runAuthorityPolicyCli(process.argv.slice(2), {
    owner: { owner_person_id: ownerConfig.owner_person_id, owner_tenant_id: ownerConfig.tenant_id },
    pool: adminPool,
    io: { out: (line) => console.log(line), err: (line) => console.error(line) },
    authorityV2Mode: authorityV2Mode(process.env),
    readFile: readPolicyFile,
    readStdin
  });
} finally {
  await adminPool.end();
}
