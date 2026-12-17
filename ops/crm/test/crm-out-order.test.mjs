// Rekkefølgen «sjekk utdatastien på nytt, så opprett mappen» (fiksrunde 1, F8; pinnet i fiksrunde 2): en NØSTET `--out` der en mellomliggende mappe byttes mot en symlenke til kilden etter planleggingen. Skjer kontrollen (`replanOutput`) først, kastes feilen før noe
// er opprettet; skjer opprettelsen (`ensureOutputDir`, `mkdir -p`) først, lages den nøstede mappen inne i kilden før kontrollen kaster. De eksisterende byttetestene bytter en mappe som allerede finnes (mkdir er da en no-op), så de kan ikke se rekkefølgen.
import * as realFs from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../crm-common.mjs";
import { main as gateMain } from "../crm-import-gate.mjs";
import { main as inventoryMain } from "../crm-inventory.mjs";
import { main as reportMain } from "../crm-report.mjs";
import { captureIo, getScanner, inventoryOf, makeWorkspace, miniCrm, snapshot, writeTree } from "./helpers.mjs";

const spaces = [];
const ws = (label) => {
  const w = makeWorkspace(label);
  spaces.push(w);
  return w;
};
afterAll(() => {
  for (const w of spaces) w.cleanup();
});

const call = async (main, argv, deps) => {
  const cap = captureIo();
  const code = await main(argv, cap.io, deps);
  return { code, out: cap.out(), err: cap.err() };
};

/** En skanner som oppfører seg som den ekte, men som ved sitt FØRSTE kall (etter at utdatastien er planlagt) bytter `<base>/a` mot en symlenke til kilden. */
function swappingScanner(real, w, state) {
  return {
    scanSecretSpans: real.scanSecretSpans,
    scanForSecrets: (text) => {
      state.calls += 1;
      if (state.calls === 1) realFs.symlinkSync(w.src, join(w.base, "a"));
      return real.scanForSecrets(text);
    }
  };
}

describe("utdatamappen sjekkes på nytt FØR den opprettes (nøstet --out, mellomliggende mappe byttet mot en symlenke til kilden)", () => {
  const cases = [
    {
      name: "gate",
      run: (w, file, deps) => call(gateMain, ["--inventory", file, "--out", join(w.base, "a", "b")], deps)
    },
    {
      name: "rapport",
      run: (w, file, deps) => call(reportMain, ["--inventory", file, "--out", join(w.base, "a", "b")], deps)
    },
    {
      name: "rapport --init-mapping",
      run: (w, file, deps) => call(reportMain, ["--inventory", file, "--out", join(w.base, "a", "b"), "--init-mapping"], deps)
    }
  ];

  for (const c of cases) {
    it(`${c.name}: ingenting opprettes i kilden, exit 2`, async () => {
      const w = ws(`out-order-${c.name.replaceAll(" ", "-").replaceAll("--", "")}`);
      writeTree(w.src, miniCrm());
      const inv = await inventoryOf(w.src);
      const file = join(w.base, "inventory.json");
      realFs.writeFileSync(file, canonicalJson(inv));
      const state = { calls: 0 };
      const scanner = swappingScanner(await getScanner(), w, state);
      const before = snapshot(w.src);
      const r = await c.run(w, file, { scanner });
      expect(state.calls, "bytte-kroken ble aldri nådd: testen sier ingenting").toBeGreaterThan(0);
      expect(r.code, r.err).toBe(2);
      expect(snapshot(w.src)).toBe(before);
      expect(realFs.existsSync(join(w.src, "b"))).toBe(false);
    });
  }

  it("inventar: ingenting opprettes i kilden, exit 2", async () => {
    const w = ws("out-order-inventory");
    writeTree(w.src, miniCrm());
    const state = { calls: 0 };
    const scanner = swappingScanner(await getScanner(), w, state);
    const before = snapshot(w.src);
    const r = await call(inventoryMain, ["--source", w.src, "--out", join(w.base, "a", "b")], { scanner });
    expect(state.calls, "bytte-kroken ble aldri nådd: testen sier ingenting").toBeGreaterThan(0);
    expect(r.code, r.err).toBe(2);
    expect(snapshot(w.src)).toBe(before);
    expect(realFs.existsSync(join(w.src, "b"))).toBe(false);
  });
});
