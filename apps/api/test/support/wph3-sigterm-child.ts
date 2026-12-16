// WP-H3 fiksrunde 1 (review A-M1): barneprosess for `wph3-sigterm-real-process.test.ts`. EKTE prosess og EKTE signaler (ingen mock av Node): de to ekte nedstengingsinstallatørene (policy-journalens og worker-registerets)
// installeres på `process` akkurat som `main.ts`/`worker-main.ts` gjør, men med falske, TIDSBESTEMTE sink/handle slik at rekkefølgen mellom dem er deterministisk (ingen database).
// Argumenter: <utfil> <journal-utskriving-ms> <registerstopp-ms> <modus: both | audit | registry>. Hver hendelse skrives som «<tid> <navn>» i utfilen.
import { appendFileSync } from "node:fs";
import { installPolicyAuditDrain } from "@jarvis/core";
import { installWorkerRegistryDrain } from "../../src/worker-registry-wiring.ts";

const [out, auditMs, registryMs, mode] = process.argv.slice(2) as [string, string, string, string];
const stamp = (name: string): void => appendFileSync(out, `${Date.now()} ${name}\n`);

// Hvert kall til `process.kill` (det en installatør bruker for å sende signalet på nytt) loggføres før det utføres.
const realKill = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number): true => {
  stamp(`kill:${String(signal)}`);
  return realKill(pid, signal) as true;
}) as typeof process.kill;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sink = {
  async drain(timeoutMs: number): Promise<{ remaining: number }> {
    stamp(`audit_drain_start:${timeoutMs}`);
    await sleep(Number(auditMs));
    stamp("audit_drain_done"); // = køens rader er skrevet
    return { remaining: 0 };
  },
  close(): void {
    stamp("audit_close");
  }
};
const handle = {
  async stop(): Promise<boolean> {
    stamp("registry_stop_start");
    await sleep(Number(registryMs));
    stamp("registry_stop_done"); // = siste slag (status stopping) er skrevet
    return true;
  }
};

if (mode === "both" || mode === "audit") installPolicyAuditDrain(sink as never);
if (mode === "both" || mode === "registry") installWorkerRegistryDrain(handle as never);
setInterval(() => undefined, 1_000); // holder prosessen i live, som en ekte tjeneste
console.log("ready");
