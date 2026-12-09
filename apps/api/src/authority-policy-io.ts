// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { readFileSync, statSync } from "node:fs";
import { AUTHORITY_POLICY_MAX_BYTES } from "@jarvis/contracts";

/**
 * WP-MC7 (fiks-runde 1, B-L6/L13): filgrensesnittet til policy-CLI-en, skilt ut av prosess-inngangen (`authority-policy-main.ts` kjører ved import og kan ikke testes) slik at grensene kan bevises. En policyfil MÅ være en VANLIG fil (ikke en enhet, en FIFO eller en katalog:
 * en lesing av `/dev/zero` eller en FIFO kunne hengt prosessen eller fylt minnet) og høyst `AUTHORITY_POLICY_MAX_BYTES` byte; ellers kastes en feil som CLI-en gjør om til «kunne ikke lese policyen» (aldri stien eller systemfeilen i klartekst).
 */
export function readPolicyFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > AUTHORITY_POLICY_MAX_BYTES) throw new Error("not_a_regular_policy_file");
  return readFileSync(path, "utf8");
}

/** Leser en strøm (stdin) med et hardt tak: taket + 1 byte avslører en for stor policy uten å lese resten. */
export async function readPolicyStream(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    chunks.push(buffer);
    total += buffer.length;
    if (total > AUTHORITY_POLICY_MAX_BYTES + 1) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}
