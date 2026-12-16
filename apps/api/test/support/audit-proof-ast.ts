import ts from "typescript";

/**
 * WP-AUTH2b: AST-BEVIS for `internal_audited` (`ClassCAuditProof` i `class-c-coverage.ts`). Beviser at en metode skriver revisjonsraden (`writeAudit` fra `@jarvis/core`) i SAMME transaksjon som endringen:
 *   - metoden kaller en av transaksjonshjelperne (`withMemoryTransaction` fra `@jarvis/memory`, `withTenantTransaction` fra `@jarvis/core`) med en funksjon som siste argument;
 *   - innenfor funksjonen finnes et AWAITED kall til `writeAudit(klient, ...)` (eller til en metode i samme klasse som selv awaiter `writeAudit` på sin første parameter) der første argument er TRANSAKSJONSKLIENTEN (funksjonens første parameter).
 * Det feller: revisjon etter transaksjonen, revisjon mot en annen tilkobling (`this.pool`), revisjon som ikke awaites, en hjelper som ikke bruker klienten, og import fra feil modul. Beviset gjelder strukturen, ikke at hver kodevei skriver.
 * Rene funksjoner over kildetekst (ingen filtilgang) så vakten kan selvtestes med syntetiske kilder.
 */
export interface AuditProofTarget { scope: string; method: string }
export interface AuditProofResult { ok: boolean; code: string; line: number | null }

const TRANSACTION_WRAPPERS: Readonly<Record<string, string>> = { withMemoryTransaction: "@jarvis/memory", withTenantTransaction: "@jarvis/core" };
const AUDIT_WRITER = { imported: "writeAudit", module: "@jarvis/core" } as const;

const parse = (text: string, fileName: string): ts.SourceFile => ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const fail = (code: string): AuditProofResult => ({ ok: false, code, line: null });

interface NamedImport { module: string; imported: string }

function namedImports(sf: ts.SourceFile): Map<string, NamedImport> {
  const map = new Map<string, NamedImport>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) map.set(element.name.text, { module: statement.moduleSpecifier.text, imported: (element.propertyName ?? element.name).text });
  }
  return map;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const nameText = (name: ts.PropertyName | undefined): string | null => (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null);
const isIdent = (node: ts.Node | undefined, text: string): boolean => node !== undefined && ts.isIdentifier(node) && node.text === text;

function findScope(sf: ts.SourceFile, scope: string): ts.Node | null {
  for (const statement of sf.statements) {
    if ((ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) && statement.name?.text === scope) return statement;
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === scope) return declaration;
  }
  return null;
}

/** Metoden `method` under `scope`: en klassemetode, en objektmetode (`{ async record() {} }`) eller en egenskap med funksjon som verdi. */
function findMethod(scope: ts.Node, method: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null;
  walk(scope, (node) => {
    if (found !== null) return;
    if (ts.isMethodDeclaration(node) && nameText(node.name) === method) found = node;
    else if (ts.isPropertyAssignment(node) && nameText(node.name) === method && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) found = node.initializer;
  });
  return found;
}

/** Første AWAITED kall under `root` som oppfyller `predicate` (kallet selv, så linjen kan oppgis). */
function findAwaitedCall(root: ts.Node, predicate: (call: ts.CallExpression) => boolean): ts.CallExpression | null {
  let found: ts.CallExpression | null = null;
  walk(root, (node) => {
    if (found === null && ts.isAwaitExpression(node) && ts.isCallExpression(node.expression) && predicate(node.expression)) found = node.expression;
  });
  return found;
}

/** Metodene i `scope` som selv awaiter `writeAudit(<sin første parameter>, ...)`: gyldige revisjonshjelpere (`this.audit(klient, ...)`). */
function auditHelpers(scope: ts.Node, writer: string): Set<string> {
  const helpers = new Set<string>();
  walk(scope, (node) => {
    if (!ts.isMethodDeclaration(node) || node.body === undefined) return;
    const name = nameText(node.name);
    const first = node.parameters[0]?.name;
    if (name === null || first === undefined || !ts.isIdentifier(first)) return;
    if (findAwaitedCall(node.body, (call) => isIdent(call.expression, writer) && isIdent(call.arguments[0], first.text)) !== null) helpers.add(name);
  });
  return helpers;
}

export function proveAuditInSameTransaction(sourceText: string, target: AuditProofTarget, fileName = "source.ts"): AuditProofResult {
  const sf = parse(sourceText, fileName);
  const imports = namedImports(sf);
  const writer = [...imports].find(([, v]) => v.imported === AUDIT_WRITER.imported && v.module === AUDIT_WRITER.module)?.[0];
  if (writer === undefined) return fail("write_audit_not_imported_from_core");
  const wrappers = new Set([...imports].filter(([, v]) => TRANSACTION_WRAPPERS[v.imported] === v.module).map(([local]) => local));
  if (wrappers.size === 0) return fail("transaction_wrapper_not_imported");
  const scope = findScope(sf, target.scope);
  if (scope === null) return fail("scope_not_found");
  const method = findMethod(scope, target.method);
  if (method === null || method.body === undefined) return fail("method_not_found");
  const helpers = auditHelpers(scope, writer);

  let line: number | null = null;
  walk(method.body, (node) => {
    if (line !== null || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || !wrappers.has(node.expression.text)) return;
    const callback = node.arguments[node.arguments.length - 1];
    if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return;
    const client = callback.parameters[0]?.name;
    if (client === undefined || !ts.isIdentifier(client)) return;
    const audit = findAwaitedCall(callback.body, (call) => {
      if (!isIdent(call.arguments[0], client.text)) return false;
      const callee = call.expression;
      if (ts.isIdentifier(callee)) return callee.text === writer;
      return ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword && helpers.has(callee.name.text);
    });
    if (audit !== null) line = sf.getLineAndCharacterOfPosition(audit.getStart(sf)).line + 1;
  });
  return line === null ? fail("no_audit_in_transaction") : { ok: true, code: "audit_in_same_transaction", line };
}

/** Kaller en `case "<action>":`-gren en metode/funksjon som heter `called` (`x.called(...)`)? Brukes til å bevise at handlingen faktisk går til metoden beviset gjelder. */
export function caseCalls(sourceText: string, action: string, called: string, fileName = "source.ts"): boolean {
  let found = false;
  walk(parse(sourceText, fileName), (node) => {
    if (!ts.isCaseClause(node) || !ts.isStringLiteral(node.expression) || node.expression.text !== action) return;
    walk(node, (inner) => {
      if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === called) found = true;
    });
  });
  return found;
}

/** Kaller metoden `scope.method` et kall som heter `called` (`x.called(...)`)? (Andre ledd for handlinger som går via en tjeneste.) */
export function methodCalls(sourceText: string, target: AuditProofTarget, called: string, fileName = "source.ts"): boolean {
  const scope = findScope(parse(sourceText, fileName), target.scope);
  const method = scope === null ? null : findMethod(scope, target.method);
  if (method === null || method.body === undefined) return false;
  let found = false;
  walk(method.body, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === called) found = true;
  });
  return found;
}

/** Finnes det NOEN kall til `name` (identifikator eller `x.name(...)`) i filen? Brukes til å bevise at en fil ALDRI skriver revisjonsrader. */
export function fileCalls(sourceText: string, name: string, fileName = "source.ts"): boolean {
  let found = false;
  walk(parse(sourceText, fileName), (node) => {
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if ((ts.isIdentifier(callee) && callee.text === name) || (ts.isPropertyAccessExpression(callee) && callee.name.text === name)) found = true;
  });
  return found;
}
