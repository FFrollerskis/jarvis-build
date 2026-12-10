import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { lexTs } from "./support/sink-guard.ts";

/**
 * WP-MC5b K4 (strukturell vakt): INGEN kodesti i `apps|modules|packages/*\/src` bygger en hvelv-lokator eller en Infisical-sti uten a ga via miljosjekken.
 *  1. Strenger som BEGYNNER en lokator (`orgs/...`, `/orgs/...`) finnes kun i kontraktens ene bygger/validator (`packages/contracts/src/vault-v2.ts`).
 *  2. Ordet `secretPath` (leverandorens sti-parameter) finnes kun i filene som eier en leverandorgrense, og hver slik fil som BRUKER en lokator (`vaultLocatorPath(`) har en miljosjekk (`environment_mismatch`) i samme fil.
 *  3. Hver kaller av lokator-funksjonene er oppfort her (en ny kaller feller testen og ma vurderes bevisst).
 * Kommentarer og strenginnhold telles riktig (lexeren er strengbevisst; samme som K7e).
 */
const REPO = resolve(import.meta.dirname, "../../..");

interface Src { path: string; code: string; strings: string }
function sources(): Src[] {
  const out: Src[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git" || name === "dist") continue;
      const path = resolve(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.ts$/.test(name)) {
        const lexed = lexTs(readFileSync(path, "utf8"));
        out.push({ path: path.replace(`${REPO}/`, ""), code: lexed.codeOnly, strings: lexed.noComments });
      }
    }
  };
  for (const group of ["apps", "modules", "packages"]) {
    for (const pkg of readdirSync(resolve(REPO, group))) {
      const src = resolve(REPO, group, pkg, "src");
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // pakken har ingen src
      }
    }
  }
  return out;
}

const ALL = sources();
const filesWith = (pick: (s: Src) => string, re: RegExp): string[] => ALL.filter((s) => re.test(pick(s))).map((s) => s.path).sort();

describe("K4: ingen lokator- eller stibygging utenom miljosjekken", () => {
  it("vi leste kilden (vakten er ikke vakuos)", () => {
    expect(ALL.length).toBeGreaterThan(300);
    expect(ALL.some((s) => s.path === "packages/contracts/src/vault-v2.ts")).toBe(true);
  });

  it("strenger som begynner en lokator (orgs/ eller /orgs/) finnes kun i kontraktens ene bygger/validator", () => {
    expect(filesWith((s) => s.strings, /["'`]\/?orgs\//)).toEqual(["packages/contracts/src/vault-v2.ts"]);
  });

  it("`secretPath` (leverandorens sti-parameter) finnes kun i leverandorgrensene (tenant-leseren, plattform-leseren og eier-infraverktoyet som kun leser METADATA i det ene konfigurerte miljoet) og kontrakten (retur fra vaultLocatorPath)", () => {
    const allowed = [
      "modules/tool-gateway/src/infisical-org-vault.ts",
      "modules/tool-gateway/src/infisical-platform-provider.ts",
      // WP-E1: eier-eksklusivt infra-verktoy (klasse A metadata + klasse D rotate_secrets). Miljoet er prosessens ene miljo (i main.ts: `infisicalSecretProvider.environment`, bundet av vault v2 i enforce), aldri en verktoyparameter, og verdier returneres aldri.
      "modules/tool-gateway/src/infisical-tools.ts",
      "modules/tool-gateway/src/infisical-transport.ts",
      "packages/contracts/src/vault-v2.ts"
    ];
    const hits = filesWith((s) => s.code, /\bsecretPath\b/).filter((p) => !allowed.includes(p));
    expect(hits).toEqual([]);
  });

  it("hver kaller av lokator-funksjonene er kjent, og hver fil som BRUKER en lokator mot leverandoren har en miljosjekk i samme fil", () => {
    const callers = filesWith((s) => s.code, /\b(?:parseVaultLocator|buildVaultLocator|vaultLocatorPath)\s*\(/);
    // kontrakten definerer dem; resolveren validerer pa nytt ved bruk; registeret validerer ved registrering; leseren avviser feil miljo/scope FOR nettverk
    expect(callers).toEqual([
      "apps/api/src/vault-refs-cli.ts", // register-CLI-en (kun metadata, ingen leverandorkontakt): bygger lokatoren til REGISTRERING; registeret validerer den pa nytt (miljo og tenant mot raden) og resolveren/leseren sjekker den ved bruk
      "modules/core/src/testing/vault-v2.ts", // testhvelvet (kun via `@jarvis/core/testing`): bygger via kontrakten og avviser feil miljo som den ekte leseren
      "modules/core/src/vault-v2/registry.ts",
      "modules/core/src/vault-v2/resolver.ts",
      "modules/tool-gateway/src/infisical-org-vault.ts",
      "packages/contracts/src/vault-v2.ts"
    ]);
    for (const path of callers.filter((p) => p !== "packages/contracts/src/vault-v2.ts" && p !== "modules/core/src/vault-v2/registry.ts" && p !== "apps/api/src/vault-refs-cli.ts")) {
      const file = ALL.find((s) => s.path === path)!;
      // (leseren navngir feilkoden i en streng; resolveren i en objektliteral: begge i `strings`)
      expect(file.strings, `${path} mangler miljosjekken`).toMatch(/environment_mismatch/);
      expect(file.code, `${path} sammenligner ikke miljo`).toMatch(/\.environment\s*(?:!==|===)|environment\s*(?:!==|===)/);
    }
    // bare leseren bruker `vaultLocatorPath` (lokator -> leverandorsti), og den sjekker miljo og scope for den bygger noe
    expect(filesWith((s) => s.code, /\bvaultLocatorPath\s*\(/)).toEqual(["modules/tool-gateway/src/infisical-org-vault.ts", "packages/contracts/src/vault-v2.ts"]);
    const reader = ALL.find((s) => s.path === "modules/tool-gateway/src/infisical-org-vault.ts")!;
    const readFn = reader.code.slice(reader.code.indexOf("async read("));
    expect(readFn.indexOf("this.reject(")).toBeGreaterThan(-1);
    expect(readFn.indexOf("this.reject(")).toBeLessThan(readFn.indexOf("vaultLocatorPath("));
    expect(readFn.indexOf("vaultLocatorPath(")).toBeLessThan(readFn.indexOf("jsonRequest("));
  });

  it("resolveren avgjor miljo (rad og lokator) FOR identitet og hvelv: environment_mismatch star foer acquire/read i kilden", () => {
    const resolver = ALL.find((s) => s.path === "modules/core/src/vault-v2/resolver.ts")!;
    const evaluate = resolver.code.indexOf("private evaluate(");
    const read = resolver.code.indexOf("private async read(");
    expect(evaluate).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(evaluate);
    // `evaluate` (som inneholder miljosjekken) kalles FOR `read` i resolveInner
    const inner = resolver.code.slice(resolver.code.indexOf("private async resolveInner("), evaluate);
    expect(inner.indexOf("this.evaluate(")).toBeGreaterThan(-1);
    expect(inner.indexOf("this.evaluate(")).toBeLessThan(inner.indexOf("this.read("));
    // (`strings` = kilden uten kommentarer med strenginnhold intakt; posisjonene er de samme som i `code`)
    expect(resolver.strings.slice(evaluate, read)).toMatch(/environment_mismatch/);
    expect(resolver.code.slice(read)).not.toMatch(/\.environment\s*!==/);
  });

  it("den eldre InfisicalSecretProvider far kun et eksplisitt, lukket miljo via setEnvironment (aldri en ny standard)", () => {
    const gateway = ALL.find((s) => s.path === "modules/tool-gateway/src/gateway.ts")!;
    expect(gateway.code).toMatch(/setEnvironment\(environment: string\)[\s\S]{0,200}isVaultEnvironment\(environment\)/);
    // standarden for et UBUNDET miljo er uendret (INFISICAL_ENV, ellers dev): AV og observe er identiske med main
    expect(gateway.strings).toMatch(/private env = process\.env\["INFISICAL_ENV"\] \|\| "dev"/);
  });
});
