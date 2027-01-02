import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Koblingsvakt for verktøymanifestets invarianter. API-et og workeren bygger manifestet av ALLE registrerte handlinger og kaller `assertManifestInvariants` (fail closed: klassegulv, ingen
 * send/betaling/sletting på en modellflate, ingen eier-eksklusive navnerom på en flate) som NESTE setning, før manifestet brukes. Selve reglene testes i `modules/tool-gateway`; her festes at
 * de faktisk kalles. Analysen leser syntakstreet (ikke tekst), og de negative kontrollene viser at den feller en utelatt, betinget, erstattet eller flyttet kontroll.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

interface Target {
  readonly file: string;
  /** Funksjonen setningene må stå direkte i (`null` = øverst i modulen). */
  readonly fn: string | null;
  /** Eksakt kildetekst for argumentene til kontrollen. */
  readonly args: readonly string[];
}

const API: Target = { file: "apps/api/src/main.ts", fn: "buildDeps", args: ["toolManifest"] };
const WORKER: Target = { file: "apps/api/src/worker-main.ts", fn: null, args: ["toolManifest", "{ ignoreUnregisteredGrants: true }"] };
const CHECK = "assertManifestInvariants";
const BUILD = "buildToolManifest";
const PACKAGE = "@jarvis/tool-gateway";

function violations(text: string, target: Target): string[] {
  const sf = ts.createSourceFile(target.file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const imported = new Set<string>();
  const calls: ts.CallExpression[] = [];
  const guarded = (name: string): boolean => name === CHECK || name === BUILD;
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && guarded(node.name.text)) {
      const from = node.parent.parent.parent.moduleSpecifier;
      if (node.propertyName === undefined && ts.isStringLiteral(from) && from.text === PACKAGE) imported.add(node.name.text);
      else out.push(`import_replaced:${node.name.text}`);
    }
    // Enhver annen binding av navnene (lokal erstatning, parameter, egen funksjon) er et brudd.
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && node.name !== undefined && ts.isIdentifier(node.name) && guarded(node.name.text)) {
      out.push(`shadowed:${node.name.text}`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === CHECK) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const name of [CHECK, BUILD]) if (!imported.has(name)) out.push(`import_missing:${name}`);
  const call = calls[0];
  if (calls.length !== 1 || call === undefined) return [...out, `calls:${calls.length}`];
  if (call.arguments.map((a) => a.getText(sf)).join("|") !== target.args.join("|")) out.push("arguments");
  const statement = call.parent;
  if (!ts.isExpressionStatement(statement)) return [...out, "not_a_statement"];
  const block = statement.parent;
  const direct = target.fn === null ? ts.isSourceFile(block) : ts.isBlock(block) && ts.isFunctionDeclaration(block.parent) && block.parent.name?.text === target.fn;
  if (!direct) return [...out, "conditional_or_nested"];
  const statements = (block as ts.SourceFile | ts.Block).statements;
  const previous = statements[statements.indexOf(statement) - 1];
  const declaration = previous !== undefined && ts.isVariableStatement(previous) && previous.declarationList.declarations.length === 1 ? previous.declarationList.declarations[0] : undefined;
  if (declaration?.name.getText(sf) !== "toolManifest" || declaration.initializer?.getText(sf) !== `${BUILD}(toolGateway.list())`) out.push("not_directly_after_build");
  return out;
}

const read = (target: Target): string => readFileSync(join(ROOT, target.file), "utf8");
const changed = (text: string, from: string, to: string): string => {
  expect(text.includes(from), `negativ kontroll: fant ikke «${from}»`).toBe(true);
  return text.replace(from, to);
};

describe("manifestkontrollen er koblet inn i begge prosesser", () => {
  it("API-et og workeren kaller den direkte etter at manifestet er bygget", () => {
    for (const target of [API, WORKER]) expect(violations(read(target), target), target.file).toEqual([]);
  });

  it("negative kontroller: en utelatt, betinget, erstattet eller flyttet kontroll feller vakten", () => {
    for (const target of [API, WORKER]) {
      const text = read(target);
      const callLine = `${CHECK}(${target.args.join(", ")});`;
      const cases: Array<[string, string, string]> = [
        ["utelatt", changed(text, callLine, ""), "calls:0"],
        ["betinget", changed(text, callLine, `if (toolManifest.length > 0) ${callLine}`), "conditional_or_nested"],
        ["flyttet", changed(text, callLine, `console.log(toolManifest.length);\n  ${callLine}`), "not_directly_after_build"],
        ["erstattet", changed(text, callLine, `const ${CHECK} = (): void => undefined;\n  ${callLine}`), `shadowed:${CHECK}`],
        ["annet argument", changed(text, callLine, `${CHECK}([]);`), "arguments"]
      ];
      for (const [name, mutated, expected] of cases) expect(violations(mutated, target), `${target.file}: ${name}`).toContain(expected);
    }
  });
});
