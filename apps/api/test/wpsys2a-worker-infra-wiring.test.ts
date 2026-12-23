import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * WP-SYS2a fiksrunde 1 (F2): en STRUKTURELL (AST) vakt for infra-modusens ledning i BEGGE prosess-inngangene. Systemflyten PO-05 beviser at kill switch stanser verktøykall i både api og worker, og at `/infra/pause` og degrade stanser infra-verktøy i api-prosessen,
 * men IKKE at workeren honorerer infra-modus: en executive-jobb tilbyr aldri infra-verktøy (`DELEGATED_JOB_TOOLS`), og en coding-jobb krever Docker, så worker-siden lar seg ikke kjøre hermetisk. Uten denne vakten kan ledningen i `worker-main.ts` fjernes uten at noen test feiler
 * (to mutanter overlevde reviewen: lageret blir `undefined`, og ingen verktøy er infra-gatet). `main.ts` og `worker-main.ts` er top-level side-effekt-skript og kan ikke importeres i en test; de leses derfor som tekst og analyseres med TypeScript-parseren
 * (som `wpmc6a-fix1-entry-wiring.test.ts`), slik at en kommentar eller en streng aldri teller som ledning.
 *
 * Det vakten krever i hver inngang (`main.ts` = «api», `worker-main.ts` = «worker»; formen skal være lik, API/worker-parity):
 *  1. nøyaktig én `new InfraExecutionGate(<start>, createPgInfraModeStore(pool), ownerControlAuthority)`: modusen leses fra den DELTE tabellen (`owner_control_state`) og ikke fra en kopi i prosessen, og eierautoriteten er satt,
 *  2. nøyaktig én `new Set(INFRA_GATED_TOOL_IDS)` (den ene felles sannheten om hvilke verktøy en pause stanser) bundet til en variabel,
 *  3. HVER `new PolicyGateway({...})` får både porten (`infraGate`) og verktøylisten (`infraToolIds`) fra akkurat disse to variablene: en kommentar, et annet navn eller en annen variabel teller ikke,
 *  4. `InfraExecutionGate` og `createPgInfraModeStore` er navngitte importer fra `@jarvis/policy` og `INFRA_GATED_TOOL_IDS` fra `@jarvis/tool-gateway` (en lokal erstatning med samme navn teller ikke).
 * Vakten er selv prøvd mot minnemutanter (under): hver av dem MÅ felle den. KJENT GRENSE: vakten beviser formen i kildekoden, ikke at en kjørende worker faktisk nekter et infra-kall (api-siden bevises av flyten; lagerets delte tilstand av
 * `modules/owner-controls/test/d438-shared-infra-mode.test.ts`); en ny `PolicyGateway` i en tredje fil oppdages ikke.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const read = (name: string): string => readFileSync(join(SRC, name), "utf8");

interface InfraWiring {
  /** Antall `new InfraExecutionGate(...)` i filen. */
  readonly gates: number;
  /** Variabelen den første porten er bundet til (`null`: ingen variabel). */
  readonly gateVariable: string | null;
  /** HVER port får lageret `createPgInfraModeStore(pool)` som andre argument (den delte tabellen). */
  readonly sharedStore: boolean;
  /** HVER port får `ownerControlAuthority` som tredje argument. */
  readonly ownerAuthority: boolean;
  /** Antall `new Set(INFRA_GATED_TOOL_IDS)`. */
  readonly toolSets: number;
  /** Variabelen mengden er bundet til (`null`: ingen eller flere). */
  readonly toolSetVariable: string | null;
  /** Antall `new PolicyGateway(...)`. */
  readonly policyGateways: number;
  /** HVER `PolicyGateway` har `infraGate` fra portens variabel i opsjonsobjektet. */
  readonly gatewayGetsGate: boolean;
  /** HVER `PolicyGateway` har `infraToolIds` fra mengdens variabel i opsjonsobjektet. */
  readonly gatewayGetsToolIds: boolean;
  /** `InfraExecutionGate` og `createPgInfraModeStore` kommer fra `@jarvis/policy`, `INFRA_GATED_TOOL_IDS` fra `@jarvis/tool-gateway` (navngitte importer, ikke typeimport, ikke omdøpt). */
  readonly sharedImports: boolean;
}

const unwrap = (node: ts.Expression): ts.Expression => {
  let cur = node;
  while (ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
  return cur;
};
const identOf = (node: ts.Expression | undefined): string | null => {
  if (node === undefined) return null;
  const cur = unwrap(node);
  return ts.isIdentifier(cur) ? cur.text : null;
};
/** Navnet på `const <navn> = <node>` (gjennom parenteser og typeuttrykk); ellers `null`. */
const declaredName = (node: ts.Node): string | null => {
  let cur: ts.Node = node;
  while (cur.parent !== undefined && (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isNonNullExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))) cur = cur.parent;
  const parent = cur.parent;
  return parent !== undefined && ts.isVariableDeclaration(parent) && parent.initializer === cur && ts.isIdentifier(parent.name) ? parent.name.text : null;
};
/** Har opsjonsobjektet egenskapen `<property>` med verdien `<variable>` (`property,` eller `property: variable`)? */
const gets = (options: ts.ObjectLiteralExpression | null, property: string, variable: string | null): boolean => {
  if (options === null || variable === null) return false;
  return options.properties.some((p) =>
    (ts.isShorthandPropertyAssignment(p) && p.name.text === property && p.name.text === variable) ||
    (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === property && identOf(p.initializer) === variable)
  );
};

function infraWiring(file: string, text: string): InfraWiring {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const gates: Array<{ variable: string | null; sharedStore: boolean; ownerAuthority: boolean }> = [];
  const toolSets: Array<{ variable: string | null }> = [];
  const policies: Array<{ options: ts.ObjectLiteralExpression | null }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const args = node.arguments ?? [];
      const name = node.expression.text;
      if (name === "InfraExecutionGate") {
        const store = args[1] !== undefined ? unwrap(args[1]) : undefined;
        gates.push({
          variable: declaredName(node),
          sharedStore: store !== undefined && ts.isCallExpression(store) && identOf(store.expression) === "createPgInfraModeStore" && store.arguments.length === 1 && identOf(store.arguments[0]) === "pool",
          ownerAuthority: args.length === 3 && identOf(args[2]) === "ownerControlAuthority"
        });
      } else if (name === "Set" && args.length === 1 && identOf(args[0]) === "INFRA_GATED_TOOL_IDS") {
        toolSets.push({ variable: declaredName(node) });
      } else if (name === "PolicyGateway") {
        const first = args[0];
        policies.push({ options: args.length === 1 && first !== undefined && ts.isObjectLiteralExpression(first) ? first : null });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const imported = new Map<string, Set<string>>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    if (clause === undefined || clause.isTypeOnly || bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const names = imported.get(statement.moduleSpecifier.text) ?? new Set<string>();
    for (const element of bindings.elements) if (element.propertyName === undefined && !element.isTypeOnly) names.add(element.name.text);
    imported.set(statement.moduleSpecifier.text, names);
  }
  const gateVariable = gates[0]?.variable ?? null;
  const toolSetVariable = toolSets.length === 1 ? (toolSets[0]?.variable ?? null) : null;
  return {
    gates: gates.length,
    gateVariable,
    sharedStore: gates.length > 0 && gates.every((g) => g.sharedStore),
    ownerAuthority: gates.length > 0 && gates.every((g) => g.ownerAuthority),
    toolSets: toolSets.length,
    toolSetVariable,
    policyGateways: policies.length,
    gatewayGetsGate: policies.length > 0 && policies.every((p) => gets(p.options, "infraGate", gateVariable)),
    gatewayGetsToolIds: policies.length > 0 && policies.every((p) => gets(p.options, "infraToolIds", toolSetVariable)),
    sharedImports:
      imported.get("@jarvis/policy")?.has("InfraExecutionGate") === true && imported.get("@jarvis/policy")?.has("createPgInfraModeStore") === true &&
      imported.get("@jarvis/tool-gateway")?.has("INFRA_GATED_TOOL_IDS") === true
  };
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Bytter ut NØYAKTIG ett treff (avviser ellers: en mutant som ikke traff er en feil i testen, ikke et bevis). Strengen er tekst; en `RegExp` kan bruke `$1` i erstatningen. */
function once(text: string, needle: string | RegExp, replacement: string): string {
  const re = typeof needle === "string" ? new RegExp(escapeRegExp(needle), "g") : new RegExp(needle.source, needle.flags.includes("g") ? needle.flags : `${needle.flags}g`);
  const count = [...text.matchAll(re)].length;
  if (count !== 1) throw new Error(`mutantens utgangspunkt forekommer ${count} ganger (må være 1): ${String(needle).slice(0, 80)}`);
  return typeof needle === "string" ? text.replace(re, () => replacement) : text.replace(re, replacement);
}

const ENTRIES = [
  { file: "main.ts", process: "api" },
  { file: "worker-main.ts", process: "worker" }
] as const;

/** Formen begge inngangene har (og SKAL ha: api og worker stanses av samme pause). */
const EXPECTED: InfraWiring = {
  gates: 1, gateVariable: "infraGate", sharedStore: true, ownerAuthority: true, toolSets: 1, toolSetVariable: "infraToolIds",
  policyGateways: 1, gatewayGetsGate: true, gatewayGetsToolIds: true, sharedImports: true
};

describe("kildekoden: begge inngangene bygger infra-modus fra den delte tabellen og gater verktøyene mot den (AST)", () => {
  for (const entry of ENTRIES) {
    it(`${entry.file} (${entry.process}): InfraExecutionGate(createPgInfraModeStore(pool)) + Set(INFRA_GATED_TOOL_IDS) -> new PolicyGateway({ infraGate, infraToolIds })`, () => {
      expect(infraWiring(entry.file, read(entry.file))).toEqual(EXPECTED);
    });
  }
});

describe("vakten er prøvd: hver minnemutant av de ekte filene feller den", () => {
  const GATE = "new InfraExecutionGate(undefined, createPgInfraModeStore(pool), ownerControlAuthority)";
  const STORE = "createPgInfraModeStore(pool)";
  const SET = "new Set(INFRA_GATED_TOOL_IDS)";
  const GATE_PROP = /^([ \t]*)infraGate,\n(?=[ \t]*infraToolIds,\n)/m;
  const IDS_PROP = /^([ \t]*)infraToolIds,\n/m;
  const IDS_IMPORT = /INFRA_GATED_TOOL_IDS,/;
  const lostIds = { toolSets: 0, toolSetVariable: null, gatewayGetsToolIds: false };
  /** Mutantene bygges først INNE i hver test: er den ekte filen endret slik at en mutants utgangspunkt ikke finnes, feiler den primære testen over på sin egen sammenligning, ikke denne samlingen. */
  const mutants: Array<[string, (text: string) => string, Partial<InfraWiring>]> = [
    ["lageret er undefined (reviewens PO05-09)", (t) => once(t, STORE, "undefined"), { sharedStore: false }],
    ["lageret bygges fra en annen pool", (t) => once(t, STORE, "createPgInfraModeStore(otherPool)"), { sharedStore: false }],
    ["porten bygges uten lager og eierautoritet", (t) => once(t, GATE, "new InfraExecutionGate()"), { sharedStore: false, ownerAuthority: false }],
    ["eierautoriteten mangler", (t) => once(t, GATE, "new InfraExecutionGate(undefined, createPgInfraModeStore(pool))"), { ownerAuthority: false }],
    ["verktøymengden er tom (reviewens PO05-10)", (t) => once(t, SET, "new Set<string>()"), lostIds],
    ["verktøymengden er en egen liste og ikke den felles sannheten", (t) => once(t, SET, 'new Set(["github"])'), lostIds],
    ["PolicyGateway får ikke porten", (t) => once(t, GATE_PROP, ""), { gatewayGetsGate: false }],
    ["PolicyGateway får ikke verktøymengden", (t) => once(t, IDS_PROP, ""), { gatewayGetsToolIds: false }],
    ["porten er kommentert ut av opsjonene", (t) => once(t, GATE_PROP, "$1// infraGate,\n"), { gatewayGetsGate: false }],
    ["verktøymengden er kommentert ut av opsjonene", (t) => once(t, IDS_PROP, "$1// infraToolIds,\n"), { gatewayGetsToolIds: false }],
    ["opsjonen infraGate får en annen variabel", (t) => once(t, GATE_PROP, "$1infraGate: killSwitch,\n"), { gatewayGetsGate: false }],
    ["porten er bundet til en annen variabel enn den PolicyGateway får", (t) => once(t, "const infraGate = new InfraExecutionGate(", "const otherGate = new InfraExecutionGate("), { gateVariable: "otherGate", gatewayGetsGate: false }],
    ["en andre PolicyGateway uten porten og mengden", (t) => `${t}\nconst second = new PolicyGateway({ devices: deviceRegistry, nonces: new PgApprovalStore(pool), killSwitch });\n`, { policyGateways: 2, gatewayGetsGate: false, gatewayGetsToolIds: false }],
    ["en andre port uten delt lager", (t) => `${t}\nconst second = new InfraExecutionGate(undefined, undefined, ownerControlAuthority);\n`, { gates: 2, sharedStore: false }],
    ["den felles listen er ikke lenger importert (en lokal erstatning er mulig)", (t) => once(t, IDS_IMPORT, ""), { sharedImports: false }]
  ];
  for (const entry of ENTRIES) {
    for (const [name, mutate, expected] of mutants) {
      it(`${entry.file}: ${name}`, () => {
        const text = read(entry.file);
        const base = infraWiring(entry.file, text);
        const wiring = infraWiring(entry.file, mutate(text));
        expect(wiring).not.toEqual(base);
        expect(wiring).toMatchObject(expected);
      });
    }
  }
});
