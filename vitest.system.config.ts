// SYS1a: tunge systemflyter (ekte api- og worker-prosesser mot ekte Postgres) kjøres KUN herfra:
//   pnpm test:system            (som OS-bruker postgres, se docs/runbooks/SYSTEM_FLOWS.md)
// Standard-suiten (`vitest.config.ts`) ekskluderer `modules/system/test/flows/**`; de raske vaktene i
// `modules/system/test/guard/**` kjører i standard-suiten.
import { configDefaults, defineConfig } from "vitest/config";
import base from "./vitest.config.ts";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["modules/system/test/flows/**/*.test.ts"],
    exclude: [...configDefaults.exclude],
    // Én tung bootflyt av gangen: hver testfil starter egen Postgres og egne prosesser.
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 600_000
  }
});
