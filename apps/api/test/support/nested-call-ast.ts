import ts from "typescript";

/**
 * WP-MC7 fiks-runde 3 (D-497, dB2-1): STRUKTURELL (AST-basert, samme teknikk som `stepup-gate-ast.ts`) skanner for NØSTEDE verktøykall i kildekode.
 *
 * Hvorfor: et GJENNOMSLAG (`executive:revoke_autonomy_binding` kaller `situations:clear_autonomy_policy`) går gjennom `policy.authorize` PÅ NYTT for hvert nøstet kall. Er det nøstede kallet ikke selv en sikkerhetsbryter (eller en klasse A-lesing, som aldri nektes av klasseregler),
 * nekter en restriktiv klasse C-policy det indre kallet i `enforce`, og bremsen blir strengere enn v1. Reviewer fant nettopp det (dB2-1). Skanneren finner HVERT nøstet kall i en kilde, så en vakt kan klassifisere dem.
 *
 * Det som telles som et nøstet kall:
 *  - `<mottaker>.execute({ tool_id, action, ... })` og `<mottaker>.authorize({ toolCall: { tool_id, action, ... } })` (objekt-literal som første argument; `tool_id`/`action` leses også som utelatt-skrevet `action,`), og
 *  - `requireData(<gateway>, <identitet>, "<verktøy>", "<handling>", ...)` (lesehjelperen i `modules/executive/src/service.ts`: verktøy og handling er tredje og fjerde argument).
 * Et kall der verktøy eller handling IKKE er en bokstavelig streng telles som `literal: false` med kildeteksten som navn (da må vakten ha et begrunnet unntak). Et `execute`/`authorize`-kall mot en mottaker som heter `...gateway` eller `policy` der første argument IKKE er en objekt-literal, og et
 * `requireData`-kall uten bokstavelig verktøy og handling, havner i `unscannable` (vakten feller dem: formen kan ikke leses).
 *
 * KJENT GRENSE (dokumentert, ikke skjult): et kall via en alias for gatewayen (`const g = this.gateway; g.execute({...})`) ses som et vanlig `execute`-kall med objekt-literal (mottakernavnet spiller ingen rolle når `tool_id` finnes), men en alias som får et ikke-literal-argument kan ikke gjenkjennes.
 * Analysen er ren (ingen I/O): `scanNestedCalls` tar kildeteksten, så omgåelsene kan prøves mot den ekte koden i minnet.
 */

export type NestedVia = "execute" | "authorize" | "requireData";

export interface NestedCall {
  readonly file: string;
  readonly via: NestedVia;
  /** Verktøy-id: den bokstavelige strengen, eller kildeteksten (`literal: false`). */
  readonly tool: string;
  readonly action: string;
  /** Både verktøy og handling er bokstavelige strenger. */
  readonly literal: boolean;
  readonly line: number;
}

export interface NestedScan {
  readonly calls: NestedCall[];
  /** Kall vakten ikke kan lese (første argument er ikke en objekt-literal mot en gateway/policy, eller `requireData` uten bokstavelige navn). */
  readonly unscannable: string[];
}

const GATEWAY_RECEIVER = /(?:^|\.)(?:\w*[gG]ateway|policy)$/;

export function scanNestedCalls(file: string, text: string): NestedScan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: NestedCall[] = [];
  const unscannable: string[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const source = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, " ");

  const unwrap = (n: ts.Node): ts.Node => {
    let cur = n;
    while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isAwaitExpression(cur)) cur = cur.expression;
    return cur;
  };
  const literalOf = (n: ts.Node | undefined): string | undefined => {
    if (n === undefined) return undefined;
    const u = unwrap(n);
    return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : undefined;
  };
  const propName = (name: ts.PropertyName): string | undefined => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined);
  /** Verdien av en egenskap i en objekt-literal (`navn: verdi` og utelatt-skrevet `navn`). */
  const propOf = (obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
    for (const property of obj.properties) {
      if (ts.isPropertyAssignment(property) && propName(property.name) === name) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
    }
    return undefined;
  };
  const record = (via: NestedVia, node: ts.Node, tool: ts.Node | undefined, action: ts.Node | undefined): void => {
    const toolLiteral = literalOf(tool);
    const actionLiteral = literalOf(action);
    const literal = toolLiteral !== undefined && actionLiteral !== undefined;
    calls.push({
      file, via, line: lineOf(node), literal,
      tool: toolLiteral ?? (tool === undefined ? "?" : source(tool)),
      action: actionLiteral ?? (action === undefined ? "?" : source(action))
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "execute" || callee.name.text === "authorize")) {
        const via = callee.name.text as "execute" | "authorize";
        const first = node.arguments[0] === undefined ? undefined : unwrap(node.arguments[0]);
        const receiverIsGateway = GATEWAY_RECEIVER.test(source(callee.expression));
        if (first !== undefined && ts.isObjectLiteralExpression(first)) {
          const toolCall = propOf(first, "toolCall");
          const ids = toolCall !== undefined && ts.isObjectLiteralExpression(unwrap(toolCall)) ? (unwrap(toolCall) as ts.ObjectLiteralExpression) : first;
          const tool = propOf(ids, "tool_id");
          const action = propOf(ids, "action");
          if (tool !== undefined || action !== undefined || receiverIsGateway) record(via, node, tool, action);
        } else if (receiverIsGateway) {
          unscannable.push(`${file}:${lineOf(node)} ${source(node).slice(0, 80)}`);
        }
      } else if (ts.isIdentifier(callee) && callee.text === "requireData") {
        const tool = node.arguments[2];
        const action = node.arguments[3];
        if (literalOf(tool) !== undefined && literalOf(action) !== undefined) record("requireData", node, tool, action);
        else unscannable.push(`${file}:${lineOf(node)} ${source(node).slice(0, 80)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, unscannable };
}

/**
 * Teksten til `then`-blokken i den FØRSTE `if`-setningen hvis betingelse inneholder `conditionNeedle` (brukt til å lese en direkte rute i `server.ts` uten å tolke resten av filen). `undefined` når ingen `if` har nålen.
 */
export function ifBlockWhere(file: string, text: string, conditionNeedle: string): string | undefined {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (found !== undefined) return;
    if (ts.isIfStatement(node) && node.expression.getText(sf).includes(conditionNeedle)) {
      found = node.thenStatement.getText(sf);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export interface NestedRules {
  /** Er `<verktøy>:<handling>` en sikkerhetsbryter? */
  readonly isSwitch: (key: string) => boolean;
  /** Registerklassen til `<verktøy>:<handling>` (A-D), eller `undefined` når den ikke er registrert. */
  readonly classOf: (key: string) => string | undefined;
  /** Begrunnede unntak: `<fil>#<verktøy>:<handling>` (kilde-id-er for et kall som ikke er literal) -> hvorfor. */
  readonly exceptions: Readonly<Record<string, string>>;
}

export interface NestedClassification {
  /** `<fil>#<verktøy>:<handling>` for kall som er sikkerhetsbrytere (også når de er klasse A). */
  readonly switches: string[];
  /** Klasse A-lesinger som ikke er brytere: aldri nektet av klasseregler eller policyfeil (kun PC-1). */
  readonly reads: string[];
  /** Kall som dekkes av et begrunnet unntak. */
  readonly excepted: string[];
  /** VERKEN bryter, klasse A-lesing eller begrunnet unntak: en bryter som går gjennom dette kallet kan bli strengere enn v1. */
  readonly unclassified: string[];
  /** Et bokstavelig (verktøy, handling) som ikke finnes i registeret (en skrivefeil eller et fjernet verktøy). */
  readonly unregistered: string[];
  /** Unntaksrader ingen kall traff lenger. */
  readonly dead: string[];
}

export function classifyNestedCalls(calls: readonly NestedCall[], rules: NestedRules): NestedClassification {
  const switches = new Set<string>();
  const reads = new Set<string>();
  const excepted = new Set<string>();
  const unclassified = new Set<string>();
  const unregistered = new Set<string>();
  for (const call of calls) {
    const key = `${call.tool}:${call.action}`;
    const id = `${call.file}#${key}`;
    if (!call.literal) {
      if (Object.hasOwn(rules.exceptions, id)) excepted.add(id);
      else unclassified.add(id);
      continue;
    }
    const cls = rules.classOf(key);
    if (cls === undefined) unregistered.add(id);
    else if (rules.isSwitch(key)) switches.add(id);
    else if (cls === "A") reads.add(id);
    else if (Object.hasOwn(rules.exceptions, id)) excepted.add(id);
    else unclassified.add(id);
  }
  const sorted = (set: Set<string>): string[] => [...set].sort();
  return {
    switches: sorted(switches), reads: sorted(reads), excepted: sorted(excepted), unclassified: sorted(unclassified), unregistered: sorted(unregistered),
    dead: Object.keys(rules.exceptions).filter((id) => !excepted.has(id)).sort()
  };
}
