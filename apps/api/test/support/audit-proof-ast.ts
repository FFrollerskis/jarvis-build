import ts from "typescript";

/**
 * WP-AUTH2b (fiksrunde 1, M1): STRUKTURSJEKK for `internal_audited` (`ClassCAuditProof` i `class-c-coverage.ts`). Dette er IKKE et atferdsbevis: den sjekker at koden har formen «endring og revisjonsrad i samme transaksjonskallback»,
 * ikke at endringen faktisk skjer, treffer riktig rad eller at hver kodevei skriver revisjon (det gjør databasetestene per tjeneste). Rene funksjoner over kildetekst (ingen filtilgang) så vakten kan selvtestes med syntetiske kilder.
 *
 * Vakten ser KUN på det som kjører UBETINGET på toppnivå:
 *   - i metoden: transaksjonshjelperen (`withMemoryTransaction` fra `@jarvis/memory`, `withTenantTransaction` fra `@jarvis/core`) kalles awaited eller returneres, med en INLINE funksjon som siste argument;
 *   - i funksjonen: setninger i rekkefølge til første ubetingede `return`/`throw` (inkl. `try`- og `finally`-blokker og blokker uten skygging), men IKKE `if`/løkker/`switch`/`catch`/etikett, IKKE nøstede funksjoner/klasser,
 *     IKKE høyresiden av `&&`/`||`/`??` eller grenene i `a ? b : c` og IKKE kall som ikke awaites (`return <kall>` regnes som awaited: transaksjonshjelperen venter på resultatet);
 *   - REVISJON = awaited `writeAudit(klient, ...)` (fra `@jarvis/core`) eller `this.<hjelper>(klient, ...)` der hjelperen selv awaiter `writeAudit` på sin første parameter, begge med TRANSAKSJONSKLIENTEN (funksjonens første parameter);
 *   - ENDRING = et ANNET awaited kall med SAMME klient: `klient.query(<SQL som kan leses statisk og inneholder INSERT/UPDATE/DELETE/MERGE/TRUNCATE>)` (en ren `SELECT`, også `FOR UPDATE`, og lås-kall teller ikke) eller `this.<hjelper>(klient, ...)`
 *     der hjelperen selv har et slikt kall på sin første parameter (ett nivå; hjelper-av-hjelper følges ikke);
 *   - kreves: revisjon OG endring i SAMME transaksjonsfunksjon, i hvilken som helst rekkefølge. Unntak (`options.auditIsEffect`, eksplisitt per handling): revisjonsraden ER effekten, så endring kreves ikke.
 * Det feller: revisjon etter transaksjonen, mot en annen tilkobling (`this.pool`), uten await, i en annen eller nøstet funksjon, betinget (if/løkke/&&/switch/catch), etter en `return`, i en blokk der klienten er skygget eller omtilordnet,
 * og en transaksjon uten annen endring enn revisjonen (kun lesing, kun lås, endring via en annen tilkobling, endring i en annen transaksjon). `ok` betyr kun at formen er riktig; GRENSENE under er pinnet av `wpauth2b-internal-audit-guard.test.ts` (seksjon A4):
 * flere transaksjoner i samme metode (det holder at ÉN har endring og revisjon), tidlig `return`/`throw` i en `if` før revisjonen, SQL mot en annen tabell enn den tjenesten påstår, en svelget revisjonsfeil i `try` (Postgres avbryter da hele transaksjonen).
 */
export interface AuditProofTarget { scope: string; method: string }
export interface AuditProofOptions {
  /** Revisjonsraden ER effekten (handlingen endrer ingen annen tilstand): kun `executive.record_evolution_decision` (pinnet i vaktens test). */
  auditIsEffect?: boolean;
}
export interface AuditProofResult { ok: boolean; code: string; line: number | null }

const TRANSACTION_WRAPPERS: Readonly<Record<string, string>> = { withMemoryTransaction: "@jarvis/memory", withTenantTransaction: "@jarvis/core" };
const AUDIT_WRITER = { imported: "writeAudit", module: "@jarvis/core" } as const;
/** `UPDATE <tabell>`, `INSERT INTO`, `DELETE FROM`, `MERGE INTO` og `TRUNCATE`; kommentarer, strengliteraler, siterte navn og låsene `FOR [NO KEY] UPDATE` fjernes først. */
const MUTATING_SQL = /\b(?:insert\s+into|update\s+\w|delete\s+from|merge\s+into|truncate\b)/i;
/** Kommentarer og sitert tekst i SQL, funnet i ÉN gjennomgang (første symbol fra venstre vinner, slik en ekte tolker gjør). En doblet apostrof (`'it''s'`) blir to tilstøtende strenger, som gir samme resultat. */
const SQL_NOISE = /--[^\n]*|\/\*[\s\S]*?\*\/|'[^']*'|"[^"]*"/g;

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

/** Fjerner parenteser, `as`, `satisfies`, `!` og typeassertion rundt et uttrykk. */
function strip(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
  return current;
}

const CONDITIONAL_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken
]);

/**
 * Kall som GARANTERT kjøres og awaites når `node` evalueres. `awaited` = uttrykket selv awaites (rett under `await`, eller returneres av funksjonen). Nøstede funksjoner og klasser, høyresiden av `&&`/`||`/`??` og
 * grenene i `a ? b : c` kjører ikke nødvendigvis og ses derfor ikke; heller ikke valgfrie kall (`a?.b()`).
 */
function collectCalls(node: ts.Node, out: ts.CallExpression[], awaited: boolean): void {
  const e = ts.isExpression(node) ? strip(node) : node;
  if (ts.isFunctionLike(e) || ts.isClassLike(e)) return;
  if (ts.isAwaitExpression(e)) { collectCalls(e.expression, out, true); return; }
  if (ts.isCallExpression(e)) {
    if (awaited && !ts.isOptionalChain(e)) out.push(e);
    collectCalls(e.expression, out, false);
    for (const argument of e.arguments) collectCalls(argument, out, false);
    return;
  }
  if (ts.isBinaryExpression(e) && CONDITIONAL_OPERATORS.has(e.operatorToken.kind)) { collectCalls(e.left, out, false); return; }
  if (ts.isConditionalExpression(e)) { collectCalls(e.condition, out, false); return; }
  ts.forEachChild(e, (child) => collectCalls(child, out, false));
}

function bindingNames(name: ts.BindingName, out: string[] = []): string[] {
  if (ts.isIdentifier(name)) out.push(name.text);
  else for (const element of name.elements) if (ts.isBindingElement(element)) bindingNames(element.name, out);
  return out;
}

/** Navnene en setningsliste selv deklarerer (variabler, funksjoner, klasser). */
function declaredNames(statements: readonly ts.Statement[]): Set<string> {
  const names = new Set<string>();
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) for (const name of bindingNames(declaration.name)) names.add(name);
    else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) names.add(statement.name.text);
  }
  return names;
}

type Flow = "continues" | "ends";

/** Setninger i rekkefølge til første ubetingede `return`/`throw`. En setningsliste som selv deklarerer det vaktede navnet (skygging av klienten) ignoreres helt. */
function flowStatements(statements: readonly ts.Statement[], guarded: string | null, out: ts.CallExpression[]): Flow {
  if (guarded !== null && declaredNames(statements).has(guarded)) return "continues";
  for (const statement of statements) if (flowStatement(statement, guarded, out) === "ends") return "ends";
  return "continues";
}

function flowStatement(statement: ts.Statement, guarded: string | null, out: ts.CallExpression[]): Flow {
  if (ts.isExpressionStatement(statement)) { collectCalls(statement.expression, out, false); return "continues"; }
  if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) if (declaration.initializer !== undefined) collectCalls(declaration.initializer, out, false);
    return "continues";
  }
  if (ts.isReturnStatement(statement)) { if (statement.expression !== undefined) collectCalls(statement.expression, out, true); return "ends"; }
  if (ts.isThrowStatement(statement)) { collectCalls(statement.expression, out, false); return "ends"; }
  if (ts.isBlock(statement)) return flowStatements(statement.statements, guarded, out);
  if (ts.isTryStatement(statement)) {
    const tried = flowStatements(statement.tryBlock.statements, guarded, out);
    const finalised = statement.finallyBlock === undefined ? "continues" : flowStatements(statement.finallyBlock.statements, guarded, out);
    return tried === "ends" || finalised === "ends" ? "ends" : "continues";
  }
  return "continues"; // if/løkker/switch/etikett/funksjon/klasse: betinget eller kjører ikke, ses ikke
}

/** Awaited kall som kjører ubetinget i funksjonskroppen (et uttrykk som kropp er det samme som `return <uttrykk>`). */
function flowCalls(body: ts.ConciseBody, guarded: string | null): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  if (ts.isBlock(body)) flowStatements(body.statements, guarded, out);
  else collectCalls(body, out, true);
  return out;
}

/** Tilordnes navnet (`klient = this.pool`) et sted i funksjonen? Da er det ikke lenger transaksjonsklienten og funksjonen godtas ikke. */
function reassigns(root: ts.Node, name: string): boolean {
  let found = false;
  walk(root, (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && isIdent(strip(node.left), name)) found = true;
  });
  return found;
}

/** `const NAVN = <uttrykk>` i en omsluttende blokk eller på filens toppnivå (for SQL i en konstant). */
function constInitializer(identifier: ts.Identifier): ts.Expression | undefined {
  for (let parent: ts.Node | undefined = identifier.parent; parent !== undefined; parent = parent.parent) {
    const statements = ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isModuleBlock(parent) ? parent.statements : undefined;
    if (statements === undefined) continue;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const declaration of statement.declarationList.declarations) if (isIdent(declaration.name, identifier.text) && declaration.initializer !== undefined) return declaration.initializer;
    }
  }
  return undefined;
}

/** SQL-teksten når den kan leses statisk (literal, mal, `+`, `const`); `${...}` erstattes av `x_`. Ellers null: uleselig SQL regnes ikke som endring. */
function staticText(node: ts.Expression | undefined, depth = 0): string | null {
  if (node === undefined || depth > 4) return null;
  const e = strip(node);
  if (ts.isStringLiteralLike(e)) return e.text;
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((span) => ` x_ ${span.literal.text}`).join("");
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticText(e.left, depth + 1);
    const right = staticText(e.right, depth + 1);
    return left === null || right === null ? null : left + right;
  }
  if (ts.isIdentifier(e)) return staticText(constInitializer(e), depth + 1);
  return null;
}

/** Inneholder SQL-teksten en endrende setning (INSERT/UPDATE/DELETE/MERGE/TRUNCATE)? Lesing, `SELECT ... FOR UPDATE` og lås-kall gjør det ikke. */
export function isMutatingSql(sql: string): boolean {
  return MUTATING_SQL.test(sql.replace(SQL_NOISE, " ").replace(/\bfor\s+(?:no\s+key\s+)?update\b/gi, " "));
}

interface Context { writer: string; auditHelpers: ReadonlySet<string>; changeHelpers: ReadonlySet<string> }

const isThisMethodCall = (call: ts.CallExpression, helpers: ReadonlySet<string>): boolean =>
  ts.isPropertyAccessExpression(call.expression) && call.expression.expression.kind === ts.SyntaxKind.ThisKeyword && helpers.has(call.expression.name.text);

/** Revisjon: `writeAudit(klient, ...)` eller `this.<revisjonshjelper>(klient, ...)`. */
function isAuditCall(call: ts.CallExpression, client: string, context: Context): boolean {
  if (!isIdent(call.arguments[0], client)) return false;
  return ts.isIdentifier(call.expression) ? call.expression.text === context.writer : isThisMethodCall(call, context.auditHelpers);
}

/** Endring: `klient.query(<SQL med INSERT/UPDATE/DELETE/MERGE/TRUNCATE>)` eller `this.<endringshjelper>(klient, ...)`. */
function isChangeCall(call: ts.CallExpression, client: string, context: Context): boolean {
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && isIdent(callee.expression, client) && callee.name.text === "query") {
    const sql = staticText(call.arguments[0]);
    return sql !== null && isMutatingSql(sql);
  }
  return isIdent(call.arguments[0], client) && isThisMethodCall(call, context.changeHelpers);
}

function classify(calls: readonly ts.CallExpression[], client: string, context: Context): { audit: ts.CallExpression | null; change: ts.CallExpression | null } {
  let audit: ts.CallExpression | null = null;
  let change: ts.CallExpression | null = null;
  for (const call of calls) {
    if (audit === null && isAuditCall(call, client, context)) audit = call;
    else if (change === null && isChangeCall(call, client, context)) change = call;
  }
  return { audit, change };
}

/** Metodene i `scope` med en revisjon (`this.audit(klient, ...)`) eller en endring på sin første parameter, funnet med samme ubetingede toppnivåregler (ett nivå). */
function scopeHelpers(scope: ts.Node, writer: string): { audit: Set<string>; change: Set<string> } {
  const helpers = { audit: new Set<string>(), change: new Set<string>() };
  const bare: Context = { writer, auditHelpers: new Set(), changeHelpers: new Set() };
  walk(scope, (node) => {
    if (!ts.isMethodDeclaration(node) || node.body === undefined) return;
    const name = nameText(node.name);
    const first = node.parameters[0]?.name;
    if (name === null || first === undefined || !ts.isIdentifier(first) || reassigns(node.body, first.text)) return;
    const { audit, change } = classify(flowCalls(node.body, first.text), first.text, bare);
    if (audit !== null) helpers.audit.add(name);
    if (change !== null) helpers.change.add(name);
  });
  return helpers;
}

export function proveAuditInSameTransaction(sourceText: string, target: AuditProofTarget, fileName = "source.ts", options: AuditProofOptions = {}): AuditProofResult {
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
  const helpers = scopeHelpers(scope, writer);
  const context: Context = { writer, auditHelpers: helpers.audit, changeHelpers: helpers.change };

  let auditOnly = false;
  for (const call of flowCalls(method.body, null)) {
    if (!ts.isIdentifier(call.expression) || !wrappers.has(call.expression.text)) continue;
    const callback = call.arguments[call.arguments.length - 1];
    if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) continue;
    const client = callback.parameters[0]?.name;
    if (client === undefined || !ts.isIdentifier(client) || reassigns(callback.body, client.text)) continue;
    const { audit, change } = classify(flowCalls(callback.body, client.text), client.text, context);
    if (audit === null) continue;
    if (change === null && options.auditIsEffect !== true) { auditOnly = true; continue; }
    return { ok: true, code: "audit_in_same_transaction", line: sf.getLineAndCharacterOfPosition(audit.getStart(sf)).line + 1 };
  }
  return fail(auditOnly ? "no_change_in_transaction" : "no_audit_in_transaction");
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

/** Verdien til egenskapen `name` i et objektliteral (metodeform gir selve metoden), eller null. */
function objectMember(object: ts.ObjectLiteralExpression, name: string): ts.Node | null {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && nameText(property.name) === name) return strip(property.initializer);
    if (ts.isMethodDeclaration(property) && nameText(property.name) === name) return property;
  }
  return null;
}

/**
 * Kaller `<mapName>[<entry>].run` (en handlingstabell i stedet for en `switch`) en metode som heter `called`? Tabellen er en toppnivå-`const`, eventuelt pakket i `Object.freeze(...)`. Kun `run` i den navngitte oppføringen leses, så et kall i en
 * annen oppføring eller i en annen egenskap teller ikke.
 */
export function mapEntryCalls(sourceText: string, mapName: string, entry: string, called: string, fileName = "source.ts"): boolean {
  let table: ts.ObjectLiteralExpression | null = null;
  for (const statement of parse(sourceText, fileName).statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!isIdent(declaration.name, mapName) || declaration.initializer === undefined) continue;
      let value = strip(declaration.initializer);
      if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && isIdent(value.expression.expression, "Object") && value.expression.name.text === "freeze" && value.arguments[0] !== undefined) value = strip(value.arguments[0]);
      if (ts.isObjectLiteralExpression(value)) table = value;
    }
  }
  if (table === null) return false;
  const spec = objectMember(table, entry);
  if (spec === null || !ts.isObjectLiteralExpression(spec)) return false;
  const run = objectMember(spec, "run");
  if (run === null) return false;
  let found = false;
  walk(run, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === called) found = true;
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
