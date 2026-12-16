import ts from "typescript";

/**
 * Statisk analyse av en flytfil (test/flows/**), fra et ekte syntakstre (ikke regex): regexer lar seg lure av kommentarer, strenger, døde
 * kall og lukkinger som aldri kalles. Brukes av vakten `flows.guard.test.ts` mot de ekte filene og av `flow-rules.guard.test.ts` mot syntetiske
 * filer (positive og negative kontroller: hver regel her har en test som viser at den feller en bevisst brutt fil).
 *
 * Reglene (hver bryter gir en streng i `violations`):
 * - alle tester registreres med `flow.step/negative/tenantProbe(navn, funksjon)` som en ren setning direkte i `describe`-kroppen; ingen `it`/`test`;
 * - sluttkontrollen (`await system.assertClean()` og `expect(await system.startupFailures()).toEqual([])`) står som en setning direkte i kroppen til
 *   en flyttest (ikke i en betingelse, løkke, try eller en lukking som aldri kalles) uten et `return` eller `throw` foran;
 * - `afterAll` stopper systemet og kaller `flow.assertObligations()`; ingen `skip/only/todo`; ingen `process.env`; nøyaktig én defineFlow/defineSelfCheck.
 */

export type FlowMethod = "step" | "negative" | "tenantProbe";

export interface FlowCallFact {
  readonly method: FlowMethod;
  readonly name: string;
  readonly line: number;
}

export interface FlowFileFacts {
  /** `flow` (defineFlow("<ID>")), `selfcheck` (defineSelfCheck()) eller `none`. */
  readonly kind: "flow" | "selfcheck" | "none";
  readonly flowId: string | undefined;
  readonly calls: readonly FlowCallFact[];
  readonly counts: Readonly<Record<FlowMethod, number>>;
  readonly violations: readonly string[];
}

const FLOW_METHODS: readonly string[] = ["step", "negative", "tenantProbe"];
const BANNED_MEMBERS = new Set(["skip", "only", "todo", "skipIf", "runIf", "fails", "concurrent", "each", "for", "sequential", "shuffle"]);
const STRAY_TEST_FUNCTIONS = new Set(["it", "test", "xit", "xtest", "fit", "xdescribe", "fdescribe"]);

function isIdent(node: ts.Node | undefined, name: string): boolean {
  return node !== undefined && ts.isIdentifier(node) && node.text === name;
}

function isFunction(node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression {
  return node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/** `<obj>.<name>(...)` (også `obj?.name(...)`): returnerer objekt-uttrykket, metodenavnet og kallet, ellers undefined. */
function memberCall(node: ts.Node): { object: ts.Expression; name: string; call: ts.CallExpression } | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) return { object: callee.expression, name: callee.name.text, call: node };
  return undefined;
}

function stripOuter(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** `await system.<method>()` */
function isAwaitedSystemCall(expr: ts.Expression | undefined, method: string): boolean {
  if (expr === undefined) return false;
  const inner = stripOuter(expr);
  if (!ts.isAwaitExpression(inner)) return false;
  const call = memberCall(stripOuter(inner.expression));
  return call !== undefined && call.name === method && isIdent(call.object, "system") && call.call.arguments.length === 0;
}

/** `expect(await system.startupFailures()).toEqual([])` */
function isStartupFailuresExpectation(expr: ts.Expression): boolean {
  const outer = memberCall(stripOuter(expr));
  if (outer === undefined || outer.name !== "toEqual") return false;
  const arg = outer.call.arguments[0];
  if (outer.call.arguments.length !== 1 || arg === undefined || !ts.isArrayLiteralExpression(arg) || arg.elements.length !== 0) return false;
  const expectCall = stripOuter(outer.object);
  if (!ts.isCallExpression(expectCall) || !isIdent(expectCall.expression, "expect") || expectCall.arguments.length !== 1) return false;
  return isAwaitedSystemCall(expectCall.arguments[0], "startupFailures");
}

export function analyzeFlowFile(text: string, fileName = "x.flow.test.ts"): FlowFileFacts {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: string[] = [];
  const calls: FlowCallFact[] = [];
  const flowCallbacks: Array<ts.ArrowFunction | ts.FunctionExpression> = [];
  const defineIds: string[] = [];
  let selfCheckCalls = 0;
  let usesStartApi = false;
  let createsSystem = false;
  let insideAfterAll = 0;
  let afterAllStops = false;
  let afterAllObligations = false;

  /** Setningen står direkte i blokken til `describe(navn, () => { ... })`-lukkingen. */
  const directlyInDescribeBody = (statement: ts.Node): boolean => {
    const block = statement.parent;
    if (!ts.isBlock(block)) return false;
    const fn = block.parent;
    if (!isFunction(fn)) return false;
    const call = fn.parent;
    return ts.isCallExpression(call) && isIdent(call.expression, "describe") && call.arguments[1] === fn;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && STRAY_TEST_FUNCTIONS.has(callee.text)) violations.push(`stray_test_call:${lineOf(source, node)}`);
      if (ts.isPropertyAccessExpression(callee) && (isIdent(callee.expression, "it") || isIdent(callee.expression, "test") || isIdent(callee.expression, "describe"))) {
        violations.push(`stray_test_call:${lineOf(source, node)}`);
      }
      if (isIdent(callee, "defineFlow")) {
        const arg = node.arguments[0];
        defineIds.push(arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : "(ikke bokstavelig)");
      }
      if (isIdent(callee, "defineSelfCheck")) selfCheckCalls += 1;
      const member = memberCall(node);
      if (member !== undefined) {
        if (member.name === "create" && isIdent(member.object, "System")) createsSystem = true;
        if (member.name === "startApi") usesStartApi = true;
        if (insideAfterAll > 0 && member.name === "stop" && isIdent(member.object, "system")) afterAllStops = true;
        if (insideAfterAll > 0 && member.name === "assertObligations" && isIdent(member.object, "flow")) afterAllObligations = true;
        if (isIdent(member.object, "flow") && FLOW_METHODS.includes(member.name)) {
          const method = member.name as FlowMethod;
          const line = lineOf(source, node);
          const nameArg = node.arguments[0];
          const fnArg = node.arguments[1];
          const statement = node.parent;
          if (!ts.isExpressionStatement(statement) || statement.expression !== node) violations.push(`flow_call_not_statement:${method}:${line}`);
          else if (!directlyInDescribeBody(statement)) violations.push(`flow_call_not_in_describe_body:${method}:${line}`);
          const nameIsText = nameArg !== undefined && (ts.isStringLiteralLike(nameArg) || ts.isTemplateExpression(nameArg));
          if (!nameIsText) violations.push(`flow_call_name_not_string:${method}:${line}`);
          if (!isFunction(fnArg)) violations.push(`flow_call_needs_function:${method}:${line}`);
          else {
            flowCallbacks.push(fnArg);
            if (ts.isBlock(fnArg.body) && fnArg.body.statements.length === 0) violations.push(`flow_callback_empty:${method}:${line}`);
          }
          calls.push({ method, name: nameArg !== undefined && ts.isStringLiteralLike(nameArg) ? nameArg.text : "(beregnet)", line });
        }
      }
      if (isIdent(callee, "afterAll") && isFunction(node.arguments[0])) {
        insideAfterAll += 1;
        ts.forEachChild(node.arguments[0], visit);
        insideAfterAll -= 1;
        return;
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (isIdent(node.expression, "process") && node.name.text === "env") violations.push(`process_env:${lineOf(source, node)}`);
      const owner = node.expression;
      if (BANNED_MEMBERS.has(node.name.text) && (isIdent(owner, "it") || isIdent(owner, "test") || isIdent(owner, "describe") || isIdent(owner, "ctx") || isIdent(owner, "context"))) {
        violations.push(`banned_member:${node.name.text}:${lineOf(source, node)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // Sluttkontrollen: direkte setninger i en flyttest-kropp, uten return/throw foran.
  let assertClean = false;
  let startupFailures = false;
  for (const fn of flowCallbacks) {
    if (!ts.isBlock(fn.body)) continue;
    let ended = false;
    for (const statement of fn.body.statements) {
      if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) ended = true;
      if (!ts.isExpressionStatement(statement) || ended) continue;
      if (isAwaitedSystemCall(statement.expression, "assertClean")) assertClean = true;
      if (isStartupFailuresExpectation(statement.expression)) startupFailures = true;
    }
  }
  if (!assertClean) violations.push("missing_assert_clean_statement");
  if (!startupFailures) violations.push("missing_startup_failures_statement");
  if (!afterAllStops) violations.push("after_all_missing_system_stop");
  if (!afterAllObligations) violations.push("after_all_missing_assert_obligations");
  if (!createsSystem) violations.push("missing_system_create");
  if (!usesStartApi) violations.push("missing_start_api");

  const defineCalls = defineIds.length + selfCheckCalls;
  if (defineCalls !== 1) violations.push(`define_calls:${defineCalls}`);
  let kind: FlowFileFacts["kind"] = "none";
  let flowId: string | undefined;
  if (defineIds.length === 1 && selfCheckCalls === 0) {
    kind = "flow";
    flowId = defineIds[0];
    if (!/^[A-Z]{2}-\d{2}$/.test(flowId ?? "")) violations.push(`define_flow_id_not_literal:${flowId}`);
  } else if (selfCheckCalls === 1 && defineIds.length === 0) kind = "selfcheck";

  const counts: Record<FlowMethod, number> = { step: 0, negative: 0, tenantProbe: 0 };
  for (const call of calls) counts[call.method] += 1;
  if (counts.step + counts.negative + counts.tenantProbe === 0) violations.push("no_flow_tests");
  return { kind, flowId, calls, counts, violations };
}
