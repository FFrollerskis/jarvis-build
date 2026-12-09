import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CI_TOOL_TOKEN_FORMAT, LEARNING_EXCLUDED_TOOL_KEYS, LEARNING_EXCLUDED_TOOL_PREFIXES, classifyTaskFamily } from "@jarvis/contracts";
import { ciSkipFindings } from "../../../ops/acceptance/test/ci-skip-guard.mjs";
import { CHAT_ACT_TIER } from "../src/chat-act-tier.ts";
import { CHAT_DELEGATE_TIER } from "../src/chat-delegate-tier.ts";
import { CHAT_READ_TIER } from "../src/chat-read-tier.ts";
import type { ToolDefinition } from "../src/gateway.ts";
import { homeAssistantTools } from "../src/home-assistant.ts";
import { UnconfiguredHttpTransport, firstWaveTools } from "../src/integrations.ts";
import { SURFACES, SURFACE_TOOL_GRANTS, buildToolManifest, type ToolManifest, type ToolManifestEntry } from "../src/tool-manifest.ts";
import { isSelectionLockedTool } from "../src/turn-context.ts";

/**
 * WP-CI0 fiks-runde 1 (F3): PARITET mellom læringslagets økonomi-/helseprediktat (`classifyTaskFamily`, D-378) og verktøygatewayens utvalgslås (`isSelectionLockedTool`) og manifestets `restricted`-sensitivitet.
 * CI0-koden kan ikke importere verktøygatewayen (K7b), så listen i `task-family.ts` er en KOPI: denne testen (en testfil er ikke læringskode) er det som holder kopien lik originalen, i begge retninger:
 *  - FREMOVER: hvert (verktøy, handling) i verktøymanifestet der utvalgslåsen er sann (eller sensitiviteten er `restricted`) gir en `restricted_domain`-blokk fra `classifyTaskFamily` (ingen økonomi-/senterhandling kan bli læring),
 *  - BAKOVER: hver oppføring i CI0-listene finnes i gatewayen og er låst der (ingen spøkelsesoppføringer), og de to kildelistene i gatewayen (`RESTRICTED_TOOL_KEYS`, `SENSITIVITY_OVERRIDES`) er nøyaktig de CI0 kopierer,
 *  - SKJEMAET: hvert ekte verktøynavn og hver handling består CI0s navnform (ellers ville et lovlig verktøy stilltiende blitt `facts_missing`), og INGEN ordinær handling blir feilaktig blokkert.
 * Universet er verktøygatewayens EGET register (førstebølgen, hjemmeautomasjon) pluss hvert (verktøy, handling) som flatene og nivålistene navngir (kontrollsentrene ligger i `@jarvis/executive`, men er navngitt i nivålistene her).
 * Selvtesten viser at detektoren hadde felt den gamle, prefiks-baserte regelen.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const keyOf = (e: { tool_id: string; action: string }): string => `${e.tool_id}.${e.action}`;

const stub = (tool_id: string, action: string): ToolDefinition => ({
  tool_id,
  action,
  description: "syntetisk stubb for paritetstesten (kun navnene brukes)",
  input_schema: z.object({}).strict() as unknown as ToolDefinition["input_schema"],
  capability_class: "A",
  scopes: [],
  reversible: true,
  rollback_procedure: "ingen (stubb)",
  idempotent_external: true,
  timeout_ms: 1000,
  rate_limit_per_minute: 1,
  credential_ref: "",
  output_trust: "untrusted",
  transport: new UnconfiguredHttpTransport(tool_id)
});

/** Alle (verktøy, handling) verktøygatewayen kjenner: de ekte definisjonene pluss de som BARE står i flate- og nivålistene (stubber får samme utledning av sensitivitet, siden den avhenger av navnene). */
function universe(): { manifest: ToolManifest; entries: ToolManifestEntry[]; stubbed: string[] } {
  const real = [...firstWaveTools(), ...homeAssistantTools({ invoke: async () => ({}) })];
  const have = new Set(real.map(keyOf));
  const named = new Map<string, { tool_id: string; action: string }>();
  for (const g of [...CHAT_READ_TIER, ...CHAT_ACT_TIER, ...CHAT_DELEGATE_TIER, ...SURFACES.flatMap((s) => SURFACE_TOOL_GRANTS[s])]) named.set(keyOf(g), { tool_id: g.tool_id, action: g.action });
  const stubs = [...named.values()].filter((g) => !have.has(keyOf(g))).map((g) => stub(g.tool_id, g.action));
  const manifest = buildToolManifest([...real, ...stubs]);
  return { manifest, entries: [...manifest.values()], stubbed: stubs.map(keyOf) };
}

const factsFor = (e: { tool_id: string; action: string; risk: string }): Record<string, unknown> => ({
  source: "tool_execution",
  action_class: e.risk,
  tool_name: e.tool_id,
  action: e.action,
  data_sensitivity: "PRIVATE",
  memory_space: "personal"
});

type Classifier = (facts: Record<string, unknown>) => { learning_blocks: readonly string[] };
const production: Classifier = (facts) => classifyTaskFamily(facts);
/** Den GAMLE regelen (kun verktøynavn, prefiks `finance`/`health`, ingen handling): selvtestens bevis på at detektoren ville felt F3. */
const legacy: Classifier = (facts) => ({ learning_blocks: /^(?:finance|health)(?:_|$)/i.test(String(facts["tool_name"])) ? ["restricted_domain"] : [] });

/** Alle låste/begrensede oppføringer som IKKE gir en `restricted_domain`-blokk hos klassifisereren. */
const parityGaps = (entries: readonly ToolManifestEntry[], classifier: Classifier): string[] =>
  entries.filter((e) => isSelectionLockedTool(e.tool_id, e.action) || e.sensitivity === "restricted").filter((e) => !classifier(factsFor(e)).learning_blocks.includes("restricted_domain")).map(keyOf).sort();

describe("universet: verktøygatewayens eget register og navnene i flate- og nivålistene", () => {
  const u = universe();
  it("er ikke tomt, har økonomiverktøyene (flere finance_*-navnerom) og de tre kontrollsenter-handlingene, og de fleste oppføringene er ekte definisjoner", () => {
    expect(u.entries.length).toBeGreaterThan(300);
    const finance = u.entries.filter((e) => /^finance(_|$)/.test(e.tool_id));
    expect(new Set(finance.map((e) => e.tool_id)).size).toBeGreaterThanOrEqual(5);
    expect(finance.length).toBeGreaterThan(20);
    for (const key of LEARNING_EXCLUDED_TOOL_KEYS) expect(u.manifest.has(key), key).toBe(true);
    // Kontrollsentrene (`@jarvis/executive`) er kun navngitt her: de er stubber med samme sensitivitetsutledning som de ekte definisjonene.
    expect(u.stubbed.length).toBeGreaterThan(0);
    expect(u.stubbed.length).toBeLessThan(u.entries.length / 2);
    for (const key of LEARNING_EXCLUDED_TOOL_KEYS) expect(u.stubbed, key).toContain(key);
  });
});

describe("FREMOVER: hvert låst eller restricted (verktøy, handling) gir restricted_domain hos classifyTaskFamily", () => {
  const u = universe();
  const locked = u.entries.filter((e) => isSelectionLockedTool(e.tool_id, e.action) || e.sensitivity === "restricted");

  it("ingen gap: alle låste og begrensede oppføringer i manifestet blokkeres, uansett handlingsklasse A-D (og de blir aldri læring)", () => {
    expect(locked.length).toBeGreaterThan(25);
    expect(parityGaps(u.entries, production)).toEqual([]);
    for (const e of locked) {
      const d = classifyTaskFamily(factsFor(e));
      expect(d.learning_eligible, keyOf(e)).toBe(false);
      expect(d.learning_blocks, keyOf(e)).toContain("restricted_domain");
    }
    // De låste oppføringene dekker alle fire handlingsklasser eller et bredt utvalg (ellers er forutsetningen «uansett klasse» ikke prøvd).
    expect(new Set(locked.map((e) => e.risk)).size).toBeGreaterThanOrEqual(2);
  });

  it("utvalgslåsen og manifestets restricted-sensitivitet er SAMME mengde for de ekte navnene (avvik her er noe CI0 og gatewayen må avgjøre sammen)", () => {
    const byLock = u.entries.filter((e) => isSelectionLockedTool(e.tool_id, e.action)).map(keyOf).sort();
    const bySensitivity = u.entries.filter((e) => e.sensitivity === "restricted").map(keyOf).sort();
    expect(byLock).toEqual(bySensitivity);
  });

  it("selvtest: den GAMLE prefiks-regelen (uten handling) ville latt de tre kontrollsenter-handlingene slippe gjennom, og detektoren fanger det; produksjonsregelen har null gap", () => {
    expect(parityGaps(u.entries, legacy)).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS]);
    expect(parityGaps(u.entries, production)).toEqual([]);
    // En klassifisering som ignorerer handlingen faller også gjennom på nøyaktig de tre.
    const noAction: Classifier = (facts) => classifyTaskFamily({ ...facts, action: "get_capability_status" });
    expect(parityGaps(u.entries, noAction)).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS]);
  });

  it("reviewerens repro: {tool_execution, klasse A, executive} uten handling blokkeres, og med en kontrollsenter-handling er svaret restricted_domain", () => {
    const base = { source: "tool_execution", action_class: "A", tool_name: "executive", data_sensitivity: "PRIVATE", memory_space: "personal" };
    expect(classifyTaskFamily(base)).toMatchObject({ learning_eligible: false, learning_blocks: ["facts_missing"], missing_facts: ["action"] });
    for (const key of LEARNING_EXCLUDED_TOOL_KEYS) expect(classifyTaskFamily({ ...base, action: key.split(".")[1] }).learning_blocks, key).toEqual(["restricted_domain"]);
    expect(classifyTaskFamily({ ...base, action: "get_capability_status" }).learning_eligible).toBe(true);
  });
});

describe("BAKOVER: ingen spøkelsesoppføringer, og CI0-listene er nøyaktig det gatewayen låser", () => {
  const u = universe();
  const lockedKeys = u.entries.filter((e) => isSelectionLockedTool(e.tool_id, e.action));

  it("hver eksakte nøkkel i CI0 finnes i manifestet, er låst i utvalget og er restricted i manifestet", () => {
    for (const key of LEARNING_EXCLUDED_TOOL_KEYS) {
      const [tool, action] = key.split(".") as [string, string];
      expect(isSelectionLockedTool(tool, action), key).toBe(true);
      expect(u.manifest.get(key)?.sensitivity, key).toBe("restricted");
    }
  });

  it("de låste oppføringene er nøyaktig finance-navnerommene pluss CI0s eksakte nøkler (ingen låst nøkkel mangler i CI0, ingen er overflødig)", () => {
    const executive = lockedKeys.filter((e) => !/^finance(_|$)/.test(e.tool_id)).map(keyOf).sort();
    expect(executive).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS]);
    expect(lockedKeys.filter((e) => /^finance(_|$)/.test(e.tool_id)).length).toBeGreaterThan(20);
  });

  it("hvert CI0-prefiks er enten speilet i gatewayen (finance: minst ett låst verktøy, og ALLE verktøy med prefikset er låst) eller en BEVISST ekstra-streng oppføring uten verktøy i manifestet (health)", () => {
    const EXTRA = ["health"];
    for (const prefix of LEARNING_EXCLUDED_TOOL_PREFIXES) {
      const matching = u.entries.filter((e) => new RegExp(`^${prefix}(?![a-z0-9])`, "i").test(e.tool_id));
      if (EXTRA.includes(prefix)) {
        // Finnes det en gang et helseverktøy i manifestet, må noen avgjøre om gatewayen låser det (D-378) FØR dette passerer: testen feller med vilje.
        expect(matching.map(keyOf), `et ${prefix}-verktøy finnes nå i manifestet: avgjør låsen i gatewayen og oppdater paritetstesten`).toEqual([]);
      } else {
        expect(matching.length, prefix).toBeGreaterThan(0);
        for (const e of matching) expect(isSelectionLockedTool(e.tool_id, e.action), keyOf(e)).toBe(true);
      }
    }
    expect([...LEARNING_EXCLUDED_TOOL_PREFIXES]).toEqual(["finance", ...EXTRA]);
  });

  it("kildeparitet: RESTRICTED_TOOL_KEYS i turn-context.ts og restricted-overstyringene i tool-manifest.ts er nøyaktig CI0s eksakte nøkler (fanger en ny begrenset handling som ennå ikke står i noen flate- eller nivåliste)", () => {
    const read = (path: string): ts.SourceFile => ts.createSourceFile(path, readFileSync(join(ROOT, path), "utf8"), ts.ScriptTarget.Latest, true);
    const turnContext = read("modules/tool-gateway/src/turn-context.ts");
    const manifestSource = read("modules/tool-gateway/src/tool-manifest.ts");
    const find = (source: ts.SourceFile, name: string): ts.Expression | undefined => {
      let found: ts.Expression | undefined;
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer !== undefined) found = node.initializer;
        ts.forEachChild(node, visit);
      };
      visit(source);
      return found;
    };
    // RESTRICTED_TOOL_KEYS = new Set(["a.b", ...])
    const setInit = find(turnContext, "RESTRICTED_TOOL_KEYS");
    expect(setInit !== undefined && ts.isNewExpression(setInit), "RESTRICTED_TOOL_KEYS er ikke lenger en `new Set([...])`: oppdater paritetstesten").toBe(true);
    const literal = (setInit as ts.NewExpression).arguments?.[0];
    expect(literal !== undefined && ts.isArrayLiteralExpression(literal)).toBe(true);
    const sourceKeys = (literal as ts.ArrayLiteralExpression).elements.map((el) => (ts.isStringLiteral(el) ? el.text : "(uttrykk)")).sort();
    expect(sourceKeys).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS]);
    // SENSITIVITY_OVERRIDES: { [k("executive", "get_finance_center")]: "restricted", ... }
    const overrides = find(manifestSource, "SENSITIVITY_OVERRIDES");
    expect(overrides !== undefined && ts.isObjectLiteralExpression(overrides), "SENSITIVITY_OVERRIDES er ikke lenger en objektliteral: oppdater paritetstesten").toBe(true);
    const restricted: string[] = [];
    for (const prop of (overrides as ts.ObjectLiteralExpression).properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.initializer) || prop.initializer.text !== "restricted") continue;
      const name = prop.name;
      expect(ts.isComputedPropertyName(name) && ts.isCallExpression(name.expression) && name.expression.arguments.length === 2, "ukjent nøkkelform i SENSITIVITY_OVERRIDES").toBe(true);
      const args = ((name as ts.ComputedPropertyName).expression as ts.CallExpression).arguments;
      restricted.push(args.map((a) => (ts.isStringLiteral(a) ? a.text : "(uttrykk)")).join("."));
    }
    expect(restricted.sort()).toEqual([...LEARNING_EXCLUDED_TOOL_KEYS]);
    // Prefikset: begge regulære uttrykkene er finance-navnerommet, og CI0s finance-prefiks har samme form.
    const lock = find(turnContext, "RESTRICTED_TOOL_ID");
    expect(lock !== undefined && ts.isRegularExpressionLiteral(lock) ? lock.text : "").toBe("/^finance(_|$)/");
    const namespaces = find(manifestSource, "FINANCIAL_NAMESPACES");
    expect(namespaces !== undefined && ts.isRegularExpressionLiteral(namespaces) ? namespaces.text : "").toBe("/^(finance|finance_[a-z]+)$/");
  });

  it("selvtest: kildeparitetens utleser ser en ny nøkkel (en AST-lesing av en syntetisk kilde med fire nøkler gir fire)", () => {
    const source = ts.createSourceFile("x.ts", 'const RESTRICTED_TOOL_KEYS = new Set(["a.b", "c.d", "e.f", "g.h"]);', ts.ScriptTarget.Latest, true);
    let count = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) count = (node.arguments?.[0] as ts.ArrayLiteralExpression).elements.length;
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(count).toBe(4);
  });
});

describe("SKJEMAET: ekte verktøynavn består CI0s form, og ordinære handlinger blokkeres ikke feilaktig", () => {
  const u = universe();

  it("hvert verktøynavn og hver handling i manifestet består navneformen (ellers ville et lovlig verktøy stilltiende blitt facts_missing)", () => {
    const bad = u.entries.filter((e) => !CI_TOOL_TOKEN_FORMAT.test(e.tool_id) || !CI_TOOL_TOKEN_FORMAT.test(e.action)).map(keyOf);
    expect(bad).toEqual([]);
    expect(Math.max(...u.entries.map((e) => Math.max(e.tool_id.length, e.action.length)))).toBeLessThanOrEqual(64);
  });

  it("ingen ordinær (ikke låst, ikke restricted) klasse A-handling blir blokkert av domeneregelen eller av manglende fakta: de er læringsberettigede når de øvrige faktaene er gode", () => {
    const ordinary = u.entries.filter((e) => e.risk === "A" && !isSelectionLockedTool(e.tool_id, e.action) && e.sensitivity !== "restricted");
    expect(ordinary.length).toBeGreaterThan(150);
    const wronglyBlocked = ordinary.filter((e) => classifyTaskFamily(factsFor(e)).learning_blocks.length > 0).map(keyOf);
    expect(wronglyBlocked).toEqual([]);
  });

  it("alle ikke-låste oppføringer unngår domeneblokken uansett klasse (classifyTaskFamily er ikke strengere enn gatewayen på de ekte navnene, bortsett fra den dokumenterte health-ekstra)", () => {
    const others = u.entries.filter((e) => !isSelectionLockedTool(e.tool_id, e.action) && e.sensitivity !== "restricted");
    const blocked = others.filter((e) => classifyTaskFamily(factsFor(e)).learning_blocks.includes("restricted_domain")).map(keyOf);
    expect(blocked).toEqual([]);
  });
});

describe("meta-vakt (L1): ingen CI0-testfil er skippet, utsatt eller betinget", () => {
  it("ingen wpci0-testfil har describe/it/test med skip, todo, only, fails, skipIf eller runIf (en skippet paritetsvakt gir en grønn, tom kjøring); filene vokter hverandre", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });
});
