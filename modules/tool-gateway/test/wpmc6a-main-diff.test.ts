import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { additiveOnlyProblems, lineDiff, mainBase, modifiedFilesSince, showAtBase } from "./support/additive-diff.ts";

/**
 * WP-MC6a: differensialvakt mot LITERAL main. Pakken berører eksisterende flater (Tool Gateway, EV-17, kjerne- og kontrakt-barrels, sikkerhetskopiliste, oppstart). Flagg AV skal være byte-/atferdslikt main, og det beviser denne vakten på kildenivå:
 *  A. selve diff-verktøyet (LCS på linjer) er testet på syntetiske filer, så vakten aldri er vakuum.
 *  B. `gateway.ts` og `tool-failure.ts` skiller seg fra `git show <flettebase>:<fil>` KUN ved tilføyde, MERKEDE blokker om tilkoblinger (`WP-MC6a`): ingen linje er slettet eller endret, så hver kjørt kodevei med flagg AV er den samme som på main.
 *  C. i ALLE eksisterende kildefiler (`modules|packages|apps/*\/src/**\/*.ts`) er pakkens endringer rene tilføyelser (ingen slettede linjer).
 * Flettebasen er `git merge-base HEAD origin/main`: etter at main er flettet inn sammenlignes det mot main slik den er NÅ. Uten git/referanse (grunn klon) hoppes B og C over med en melding (aldri en stille bestått).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const lines = (text: string): string[] => text.split("\n");

describe("A: diff-verktøyet", () => {
  const base = ["a", "b", "c", "d", "e"];

  it("lik fil: ingen forskjeller; ren tilføyelse i en merket blokk: ingen problemer", () => {
    expect(lineDiff(base, base)).toEqual({ removed: [], added_blocks: [] });
    const current = ["a", "b", "// WP-MC6a: tilkoblinger", "const connections = 1;", "c", "d", "e"];
    const diff = lineDiff(base, current);
    expect(diff.removed).toEqual([]);
    expect(diff.added_blocks).toEqual([{ at_line: 3, lines: ["// WP-MC6a: tilkoblinger", "const connections = 1;"] }]);
    expect(additiveOnlyProblems(diff, { marker: "WP-MC6a", topic: /connection/i })).toEqual([]);
  });

  it("en slettet eller endret linje er alltid et problem (en endring er sletting + tilføyelse)", () => {
    expect(additiveOnlyProblems(lineDiff(base, ["a", "c", "d", "e"]), { marker: "WP-MC6a", topic: /connection/i }).map((p) => p.kind)).toEqual(["removed_line"]);
    const changed = additiveOnlyProblems(lineDiff(base, ["a", "b", "C", "d", "e"]), { marker: "WP-MC6a", topic: /connection/i });
    expect(changed.map((p) => p.kind).sort()).toEqual(["removed_line", "unmarked_block"]);
    expect(changed.find((p) => p.kind === "removed_line")).toMatchObject({ at_line: 3, sample: "c" });
  });

  it("en umerket eller urelatert blokk avvises; en tillatt importlinje trenger ikke merke", () => {
    const unmarked = additiveOnlyProblems(lineDiff(base, ["a", "b", "const connections = 1;", "c", "d", "e"]), { marker: "WP-MC6a", topic: /connection/i });
    expect(unmarked).toEqual([{ kind: "unmarked_block", at_line: 3, sample: "const connections = 1;" }]);
    const unrelated = additiveOnlyProblems(lineDiff(base, ["a", "// WP-MC6a", "const x = 1;", "b", "c", "d", "e"]), { marker: "WP-MC6a", topic: /connection/i });
    expect(unrelated.map((p) => p.kind)).toEqual(["unrelated_block"]);
    const importLine = 'import { connectionDenial } from "./connection-gate.ts";';
    const allowed = additiveOnlyProblems(lineDiff(base, [importLine, ...base]), { marker: "WP-MC6a", topic: /connection/i, allowedLine: /^import \{ connectionDenial \} from "\.\/connection-gate\.ts";$/ });
    expect(allowed).toEqual([]);
    expect(additiveOnlyProblems(lineDiff(base, [importLine, ...base]), { marker: "WP-MC6a", topic: /connection/i }).map((p) => p.kind)).toEqual(["unmarked_block"]);
  });

  it("flere blokker og lange filer: posisjonene er riktige og det går raskt (2000 linjer)", () => {
    const big = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const current = [...big.slice(0, 30), "// WP-MC6a connections", "x connection", ...big.slice(30, 1500), "// WP-MC6a connections 2", "y connection", ...big.slice(1500)];
    const started = Date.now();
    const diff = lineDiff(big, current);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(diff.removed).toEqual([]);
    expect(diff.added_blocks.map((b) => b.at_line)).toEqual([31, 1503]);
    expect(additiveOnlyProblems(diff, { marker: "WP-MC6a", topic: /connection/i })).toEqual([]);
  });
});

describe("B og C: mot literal main", () => {
  const base = mainBase(ROOT);

  it("gateway.ts og tool-failure.ts: KUN tilføyde, merkede blokker om tilkoblinger (ingen slettet eller endret linje)", (ctx) => {
    if (base === null) return ctx.skip();
    for (const path of ["modules/tool-gateway/src/gateway.ts", "modules/tool-gateway/src/tool-failure.ts"]) {
      const mainText = showAtBase(ROOT, base, path);
      expect(mainText, `git show ${base}:${path}`).not.toBeNull();
      const current = readFileSync(resolve(ROOT, path), "utf8");
      const diff = lineDiff(lines(mainText as string), lines(current));
      const problems = additiveOnlyProblems(diff, { marker: "WP-MC6a", topic: /connection/i, allowedLine: /^import \{ connectionDenial, type ConnectionGate \} from "\.\/connection-gate\.ts";$/ });
      expect(problems, path).toEqual([]);
      if (path.endsWith("gateway.ts")) {
        // hver tilføyd blokk i gatewayen står bak en sjekk på `connections` (eller er typen/importen): ingen ubetinget ny kode
        const addedText = diff.added_blocks.map((b) => b.lines.join("\n")).join("\n");
        expect(addedText).toContain("this.options?.connections !== undefined");
        expect(diff.added_blocks.length).toBeGreaterThanOrEqual(3);
      }
    }
  });

  /**
   * Unntakene er KUN filer der en endring av en eksisterende linje er uunngåelig, med et tak på antall slettede linjer (taket kan aldri vokse stille) og en begrunnelse. EV-17-seksjonen (`credentialsSection`) legger tilkoblingsstatus oppå samme vurdering som alder:
   * de eksisterende linjene for tilstand, attention-linje, sammendrag og kilde utvides. Differensialet for den er IKKE kildediffen men baselinen tatt opp fra main (`apps/api/test/wpmc6a-evolution-connection-status.test.ts`: hele seksjonen er NØYAKTIG lik main uten kilde/uten rader).
   */
  const ALLOWED_MODIFIED: Readonly<Record<string, { readonly max_deleted: number; readonly why: string }>> = {
    "apps/api/src/evolution-source.ts": { max_deleted: 5, why: "EV-17: tilkoblingsstatus oppå målt alder; differensial via baseline-fixture fra main" }
  };

  it("alle eksisterende kildefiler er endret kun ved tilføyelser (ingen slettede linjer), unntatt de navngitte med tak", (ctx) => {
    if (base === null) return ctx.skip();
    const files = modifiedFilesSince(ROOT, base).filter((f) => /^(modules|packages|apps)\/[^/]+\/src\/.+\.ts$/.test(f.path));
    const withDeletions = files.filter((f) => f.deleted > (ALLOWED_MODIFIED[f.path]?.max_deleted ?? 0)).map((f) => `${f.path}: -${f.deleted}`);
    expect(withDeletions).toEqual([]);
    // en kontroll av at vakten faktisk ser filer (pakken endrer eksisterende kilde), og at unntakslisten ikke er foreldet
    expect(files.length).toBeGreaterThan(0);
    for (const path of Object.keys(ALLOWED_MODIFIED)) expect(files.some((f) => f.path === path && f.deleted > 0), `unntaket ${path} er ikke lenger i bruk`).toBe(true);
  });
});
