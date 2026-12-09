import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC4a fiks-runde 1 og 2: dokumentvakt for tallene i runbook §11 (fiks-rundenes egne mutanter) og for at hver `wpmc4a-fix<N>-*`-test runbooken peker på finnes (og at hver slik test på disk er nevnt). Tallene råtner ellers: gruppene skal summere til totalen,
 * og «drept + ekvivalent» skal være totalen. Byggerens egen mutanttabell (126) vaktes av `wpmc4a-runbook`; denne vakten rører den ikke. Fiks-runde 2 har sin egen blokk med samme form.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC4A_DEVICE_TRUST.md"), "utf8");
const TEST_ROOTS = ["modules/core/test", "modules/owner-controls/test", "apps/api/test", "packages/contracts/test"];

function section11(): string {
  const start = doc.search(/^## 11\. /m);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Blokken til fiks-runde `round`: fra overskriften `**Fiks-runde N:` til neste fiks-runde-overskrift (eller slutten av §11). */
function roundBlock(text: string, round: number): string {
  const start = text.indexOf(`**Fiks-runde ${round}:`);
  expect(start, `§11 har en blokk for fiks-runde ${round}`).toBeGreaterThanOrEqual(0);
  const after = text.slice(start + 3);
  const next = after.search(/\*\*Fiks-runde \d+:/);
  return next < 0 ? text.slice(start) : text.slice(start, start + 3 + next);
}

for (const round of [1, 2]) {
  describe(`runbook §11: fiks-runde ${round}-mutantene`, () => {
    const block = roundBlock(section11(), round);
    const total = Number(new RegExp(`\\*\\*Fiks-runde ${round}: (\\d+) egne mutanter`).exec(block)?.[1]);

    it("gruppene (punktlisten) summerer til det oppgitte totale antallet", () => {
      expect(total).toBeGreaterThanOrEqual(round === 1 ? 40 : 10);
      const groups = block.split("\n").filter((l) => l.startsWith("- ")).map((l) => Number(/: (\d+)$/.exec(l.trim())?.[1]));
      expect(groups.length).toBeGreaterThanOrEqual(4);
      for (const n of groups) expect(Number.isInteger(n) && n > 0).toBe(true);
      expect(groups.reduce((a, b) => a + b, 0)).toBe(total);
    });

    it("utfallet er konsistent: første kjøring (drept + overlevende) og sluttstatus (drept + ekvivalent) er begge totalen, og hver overlevende er et forklart testhull eller ekvivalent", () => {
      const first = /\*\*(\d+) ble drept i første kjøring og (\d+) overlevde\.\*\*/.exec(block);
      expect(Number(first?.[1]) + Number(first?.[2])).toBe(total);
      const final = new RegExp(`\\*\\*Sluttstatus for fiks-runde ${round}: (\\d+) drept, (\\d+) ekvivalent, 0 overlevende uforklart\\.\\*\\*`).exec(block);
      expect(Number(final?.[1]) + Number(final?.[2])).toBe(total);
      const equivalent = Number(final?.[2]);
      expect(Number(first?.[2]) - equivalent).toBeGreaterThanOrEqual(0);
      if (equivalent > 0) expect(block).toMatch(/EKVIVALENT/);
      if (Number(first?.[2]) - equivalent > 0) expect(block).toMatch(/TESTHULL/);
    });
  });
}

describe("runbook: testene", () => {
  it("hver `wpmc4a-fix<N>-*`-test runbooken nevner finnes, og hver slik testfil på disk er nevnt i runbooken", () => {
    const named = new Set([...doc.matchAll(/`(wpmc4a-fix\d+-[a-z0-9-]+)`/g)].map((m) => m[1] as string));
    expect(named.size).toBeGreaterThanOrEqual(21);
    for (const name of named) expect(TEST_ROOTS.some((r) => existsSync(join(ROOT, r, `${name}.test.ts`))), `${name} finnes`).toBe(true);
    const onDisk = new Set<string>();
    for (const r of TEST_ROOTS) {
      for (const f of readdirSync(join(ROOT, r))) {
        const m = /^(wpmc4a-fix\d+-[a-z0-9-]+)\.test\.ts$/.exec(f);
        if (m !== null) onDisk.add(m[1] as string);
      }
    }
    expect(onDisk.size).toBeGreaterThanOrEqual(21);
    for (const name of onDisk) expect(named.has(name), `${name} er nevnt i runbooken`).toBe(true);
  });
});
