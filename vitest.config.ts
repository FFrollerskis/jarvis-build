import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@jarvis/contracts": fileURLToPath(new URL("./packages/contracts/src/index.ts", import.meta.url)),
      "@jarvis/policy": fileURLToPath(new URL("./modules/policy/src/index.ts", import.meta.url)),
      // Subpath-aliaset MAA staa foer "@jarvis/core": Vite matcher ogsaa prefiks,
      // saa den brede noekkelen ville ellers skrevet om "@jarvis/core/testing"
      // til ".../src/index.ts/testing".
      "@jarvis/core/testing": fileURLToPath(new URL("./modules/core/src/testing/index.ts", import.meta.url)),
      "@jarvis/core": fileURLToPath(new URL("./modules/core/src/index.ts", import.meta.url)),
      "@jarvis/tasks": fileURLToPath(new URL("./modules/tasks/src/index.ts", import.meta.url)),
      "@jarvis/model-gateway": fileURLToPath(new URL("./modules/model-gateway/src/index.ts", import.meta.url)),
      "@jarvis/provider-adapters": fileURLToPath(new URL("./packages/provider-adapters/src/index.ts", import.meta.url)),
      "@jarvis/tool-gateway": fileURLToPath(new URL("./modules/tool-gateway/src/index.ts", import.meta.url)),
      "@jarvis/memory": fileURLToPath(new URL("./modules/memory/src/index.ts", import.meta.url)),
      // WP-JX7a: kunnskapshull (egen modul; deler aldri tabell eller sti med kunnskapsmodulen).
      "@jarvis/knowledge-gap": fileURLToPath(new URL("./modules/knowledge-gap/src/index.ts", import.meta.url)),
      "@jarvis/knowledge": fileURLToPath(new URL("./modules/knowledge/src/index.ts", import.meta.url)),
      // WP-MCE1: navnene deler prefiks; det lengste står først.
      "@jarvis/empire-runtime": fileURLToPath(new URL("./modules/empire-runtime/src/index.ts", import.meta.url)),
      "@jarvis/empire": fileURLToPath(new URL("./modules/empire/src/index.ts", import.meta.url)),
      "@jarvis/watchdog": fileURLToPath(new URL("./modules/watchdog/src/index.ts", import.meta.url)),
      "@jarvis/erasure": fileURLToPath(new URL("./modules/erasure/src/index.ts", import.meta.url)),
      "@jarvis/business": fileURLToPath(new URL("./modules/business/src/index.ts", import.meta.url)),
      "@jarvis/conversation-graph": fileURLToPath(new URL("./modules/conversation-graph/src/index.ts", import.meta.url)),
      "@jarvis/expertise": fileURLToPath(new URL("./modules/expertise/src/index.ts", import.meta.url)),
      // WP-EV18: subpath-aliaset MAA staa foer det brede (samme grunn som `@jarvis/core/testing`): skrive-flaten `./writer` er en egen inngang, og lese-flaten `.` eksporterer den aldri.
      "@jarvis/capability-registry/writer": fileURLToPath(new URL("./modules/capability-registry/src/writer.ts", import.meta.url)),
      "@jarvis/capability-registry": fileURLToPath(new URL("./modules/capability-registry/src/index.ts", import.meta.url)),
      "@jarvis/commitments": fileURLToPath(new URL("./modules/commitments/src/index.ts", import.meta.url)),
      "@jarvis/telephony": fileURLToPath(new URL("./modules/telephony/src/index.ts", import.meta.url)),
      "@jarvis/diagnostics": fileURLToPath(new URL("./modules/diagnostics/src/index.ts", import.meta.url)),
      // WP-EX0b: samme regel som over (`./writer` foer det brede aliaset). WP-EX1: `./usage` (kun bruksregisteret) likeså.
      "@jarvis/expert-registry/writer": fileURLToPath(new URL("./modules/expert-registry/src/writer.ts", import.meta.url)),
      "@jarvis/expert-registry/usage": fileURLToPath(new URL("./modules/expert-registry/src/usage.ts", import.meta.url)),
      "@jarvis/expert-registry": fileURLToPath(new URL("./modules/expert-registry/src/index.ts", import.meta.url)),
      // WP-EV11: samme regel som over: skrive-flaten `./writer` er en egen inngang og MAA staa foer det brede aliaset.
      "@jarvis/outcome-ledger/writer": fileURLToPath(new URL("./modules/outcome-ledger/src/writer.ts", import.meta.url)),
      "@jarvis/outcome-ledger": fileURLToPath(new URL("./modules/outcome-ledger/src/index.ts", import.meta.url))
    }
  },
  test: {
    env: {
      // Remediering del 1 (JARVIS-052): claude-worker er frosset i produksjon; worker-testene
      // driver den ekte entrypointen og trenger eksplisitt opphevelse. En egen test beviser
      // at den er frosset UTEN denne verdien.
      JARVIS_CLAUDE_WORKER_UNFREEZE: "remediation-part-9-reviewed"
    },
    include: [
      "{apps,packages,modules}/*/test/**/*.test.ts",
      // Ikke-produkt infrastruktur (D-126): worker/supervisor-kilden i ops/ er
      // ren .mjs uten byggesteg, fordi den kjøres direkte av node på hosten.
      "ops/*/test/**/*.test.mjs"
    ],
    // SYS1a: de tunge systemflytene (ekte api-/worker-prosesser) kjøres kun med `pnpm test:system`
    // (vitest.system.config.ts); de raske vaktene i modules/system/test/guard/** går i denne suiten.
    exclude: [...configDefaults.exclude, "modules/system/test/flows/**"],
    // Databasetester kjører mot ekte embedded PostgreSQL - oppstart tar tid,
    // og flere testfiler starter hver sin instans: kjør filene sekvensielt.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 240_000
  }
});
