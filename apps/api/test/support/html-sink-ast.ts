import ts from "typescript";

/**
 * WP-SECFIX2 (W1, revisjon F8 LOW-1): STRUKTURELL (AST-basert, samme teknikk som `stepup-gate-ast.ts`) skanner for HTML-innsettingspunkter i nettsidenes skript.
 *
 * Hvorfor: de statiske sidene bærer enhetsnøkkelen. Alt som settes inn som HTML (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, ...) må derfor enten være en konstant eller gå gjennom `escapeHtml`. Revisjonen fant tre
 * innsettinger som gikk utenom (et tallfelt i tekst OG attributt, en rå reserveverdi i et `||`-uttrykk, og et rått SVG-oppslag på en server-id). Ingen var utnyttbare i dag, men en senere endring kunne gjort dem det; denne skanneren
 * feller en NY slik innsetting i stedet for å stole på at neste leser ser den.
 *
 * Hva skanneren gjør (rene funksjoner, ingen I/O; `scanScript` tar kildeteksten, så omgåelsene kan prøves mot den ekte koden i minnet):
 *  1. Finner hvert innsettingspunkt: `X.innerHTML = / += / ||= / &&= / ??=`, `X.outerHTML = …`, `X.srcdoc = …`, objektegenskaper med de navnene (også med strengnøkkel og beregnet nøkkel som lar seg avgjøre statisk), `insertAdjacentHTML(pos, v)`,
 *     `document.write/writeln(...)`, `createContextualFragment(v)`, `setHTMLUnsafe(v)`, `setAttribute("srcdoc", v)`, `parseFromString(v, …)` (DOMParser: noder derfra adopteres/importeres senere, så parsingen er innsettingspunktet),
 *     `execCommand("insertHTML", false, v)`, og skriving via en nøkkel som lar seg avgjøre statisk (`el["innerHTML"] = v`, `const KEY = "innerHTML"; el[KEY] = v`, `el["inner" + "HTML"] = v`) samt destrukturerende tilordning til en slik egenskap.
 *  2. Går gjennom verdiuttrykket og samler «atomene» som IKKE er bevist trygge. Trygt er: bokstavelige strenger/tall/booleans, `escapeHtml(...)`, tallkonverteringer (`Number(...)`, `Math.*`, `parseInt/parseFloat`, `.length`, `.toFixed`),
 *     sammenligninger/boolsk logikk (verdien settes ikke inn), betingelsen i `a ? b : c` (kun grenene settes inn), lokale variabler hvis HVER tilordning er trygg (`const priority = escapeHtml(...)`, `html += ...`), funksjoner i samme fil hvis
 *     HVER `return` er trygg, `arr.map(cb).join("")` hvis `cb` kun returnerer trygge verdier, elementene i en bokstavelig liste (INKLUDERT det som legges til senere: `push`/`unshift`/`splice`/`fill`, `liste[i] = v`, `liste = liste.concat(v)`),
 *     og oppslag i en bokstavelig tabell (verdiene er konstanter uansett nøkkel).
 *     Alt annet (en parameter, `item.reason`, `kr.progress_percent`, et kall til en ukjent funksjon, `tabell[x] || x`, en destrukturerende tilordning eller en løkke-tilordning til en variabel som settes inn) er et atom som MÅ stå på den
 *     navngitte listen over rene konstanter/tall i vakten, ellers feiler den.
 *  3. Samler oppslag i bokstavelige tabeller med en ikke-bokstavelig nøkkel (`TABELL[server.id]`): de må være vokta av `Object.hasOwn` i samme funksjon (en nøkkel som `constructor` gir ellers en funksjon, ikke en verdi).
 *  4. Samler forbudte former (`eval`, `new Function`, `setTimeout("...")`).
 *
 * KJENTE GRENSER (dokumentert, ikke skjult; vakten er en snubletråd, ikke et bevis): skriving via en egenskapsnøkkel som først er kjent ved kjøring (`el[navn] = v` der navnet kommer fra data, eller en `let` som bygges opp), via
 * `Reflect.set`/`Object.defineProperty`/`Object.assign` med en dynamisk nøkkel, indirekte `eval` (`(0, eval)(v)`, `window["ev" + "al"](v)`), dynamisk opprettede script-elementer og `javascript:`-lenker ses ikke; `.replace(re, fn)`-baserte HTML-bygg er kun
 * dekket for de funksjonene som står på listen over betrodde renderere (`renderRich`), og vakten sjekker at de HTML-escaper hele inndataen FØRST. Skanneren erstatter ikke CSP (`script-src 'nonce-…'`), men fjerner grunnen til å stole på den alene.
 */

export type SinkKind =
  | "innerHTML" | "outerHTML" | "srcdoc" | "insertAdjacentHTML" | "document.write" | "createContextualFragment" | "setHTMLUnsafe" | "parseFromString" | "execCommand";

export interface Atom {
  /** Kildeteksten til operanden (whitespace slått sammen). */
  readonly text: string;
  readonly line: number;
  /** Nærmeste navngitte funksjon rundt operanden (`<top>` på toppnivå). */
  readonly scope: string;
  readonly why: string;
}

export interface Sink {
  readonly kind: SinkKind;
  readonly line: number;
  readonly scope: string;
  readonly expr: string;
  readonly atoms: Atom[];
}

export interface Lookup {
  readonly table: string;
  readonly key: string;
  readonly line: number;
  readonly scope: string;
  /** `Object.hasOwn(<tabell>, <nøkkel>)` står i samme funksjon. */
  readonly guarded: boolean;
  /** Oppslaget ligger i veien til et HTML-innsettingspunkt (verdien ender som HTML). */
  readonly inSink: boolean;
}

export interface ScriptScan {
  readonly sinks: Sink[];
  readonly forbidden: { readonly what: string; readonly line: number }[];
  /** ALLE oppslag i bokstavelige tabeller (`TABELL[nøkkel]`) med en ikke-bokstavelig nøkkel, vokta eller ikke. */
  readonly lookups: Lookup[];
}

export interface ScanOptions {
  /** Funksjoner som er HTML-renderere som escaper inndataen selv (sjekkes strukturelt av vakten): et kall til dem regnes som trygt. */
  readonly trustedRenderers?: readonly string[];
}

const SINK_PROPS: ReadonlySet<string> = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const NUMERIC_CALLS: ReadonlySet<string> = new Set(["Number", "parseInt", "parseFloat", "Boolean", "isNaN", "isFinite"]);
const STRING_PRESERVING: ReadonlySet<string> = new Set(["toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "slice", "substring", "substr", "padStart", "padEnd", "repeat", "normalize", "toLocaleUpperCase", "toLocaleLowerCase"]);
const ARRAY_PRESERVING: ReadonlySet<string> = new Set(["filter", "slice", "sort", "reverse", "concat", "flat"]);
const DATE_FORMATTERS: ReadonlySet<string> = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString", "toISOString", "toDateString", "toTimeString", "toUTCString"]);
/** Tilordningsoperatorer som setter verdien på høyresiden inn i målet: `=`, `+=` og de logiske `||=`, `&&=` og `??=`. */
const VALUE_ASSIGNMENTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken
]);

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function scanScript(file: string, text: string, options: ScanOptions = {}): ScriptScan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const trusted = new Set(options.trustedRenderers ?? []);
  const sinks: Sink[] = [];
  const forbidden: { what: string; line: number }[] = [];
  const sinkLookupNodes = new Set<ts.Node>();
  const memo = new Map<ts.Node, Atom[] | "pending">();
  /** Egen hukommelse for lister (en liste leses som liste, ikke som en verdi), så et selvrefererende `rader = rader.concat(x)` ikke går i ring. */
  const arrayMemo = new Map<ts.Node, Atom[] | "pending">();

  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const textOf = (n: ts.Node): string => normalise(n.getText(sf));
  const skip = (n: ts.Expression): ts.Expression => {
    let cur: ts.Expression = n;
    while (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
    return cur;
  };

  const scopeOf = (n: ts.Node): string => {
    let cur: ts.Node | undefined = n;
    while (cur) {
      if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
      if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) return cur.parent.name.text;
      cur = cur.parent;
    }
    return "<top>";
  };

  const atom = (n: ts.Node, why: string): Atom => ({ text: textOf(n), line: lineOf(n), scope: scopeOf(n), why });

  /* ------------------------------ navneoppslag ------------------------------ */
  type Binding =
    | { readonly kind: "var"; readonly decl: ts.VariableDeclaration; readonly scope: ts.Node; readonly isConst: boolean; readonly top: boolean }
    | { readonly kind: "param"; readonly param: ts.ParameterDeclaration; readonly fn: ts.SignatureDeclaration }
    | { readonly kind: "function"; readonly fn: ts.FunctionDeclaration }
    | { readonly kind: "loop"; readonly decl: ts.VariableDeclaration }
    | { readonly kind: "opaque" };

  const bindingNames = (name: ts.BindingName, out: string[]): void => {
    if (ts.isIdentifier(name)) { out.push(name.text); return; }
    for (const el of name.elements) if (ts.isBindingElement(el)) bindingNames(el.name, out);
  };

  const declsIn = (statements: readonly ts.Statement[], name: string, scope: ts.Node): Binding | null => {
    for (const st of statements) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const names: string[] = [];
          bindingNames(d.name, names);
          if (!names.includes(name)) continue;
          if (!ts.isIdentifier(d.name)) return { kind: "opaque" };
          const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
          return { kind: "var", decl: d, scope, isConst, top: ts.isSourceFile(scope) };
        }
      } else if (ts.isFunctionDeclaration(st) && st.name?.text === name) {
        return { kind: "function", fn: st };
      }
    }
    return null;
  };

  const resolve = (id: ts.Identifier): Binding | null => {
    const name = id.text;
    let cur: ts.Node | undefined = id.parent;
    let child: ts.Node = id;
    while (cur) {
      if (ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
        for (const p of cur.parameters) {
          const names: string[] = [];
          bindingNames(p.name, names);
          if (names.includes(name)) return ts.isIdentifier(p.name) ? { kind: "param", param: p, fn: cur } : { kind: "opaque" };
        }
        if ((ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) && cur.name?.text === name && ts.isFunctionDeclaration(cur)) return { kind: "function", fn: cur };
      }
      if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
        const b = declsIn(cur.statements, name, cur);
        if (b) return b;
      } else if (ts.isCaseBlock(cur)) {
        for (const clause of cur.clauses) { const b = declsIn(clause.statements, name, cur); if (b) return b; }
      } else if ((ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur)) && cur.initializer && ts.isVariableDeclarationList(cur.initializer) && child === cur.statement) {
        for (const d of cur.initializer.declarations) {
          const names: string[] = [];
          bindingNames(d.name, names);
          if (names.includes(name)) return ts.isForStatement(cur) ? { kind: "var", decl: d, scope: cur, isConst: false, top: false } : { kind: "loop", decl: d };
        }
      } else if (ts.isCatchClause(cur) && cur.variableDeclaration) {
        const names: string[] = [];
        bindingNames(cur.variableDeclaration.name, names);
        if (names.includes(name)) return { kind: "opaque" };
      }
      child = cur;
      cur = cur.parent;
    }
    return null;
  };

  /** Tilordninger `x = E` / `x += E` / `x ||= E` / `x &&= E` / `x ??= E` til en lokal variabel i hele dens skop. */
  const assignmentsTo = (b: Extract<Binding, { kind: "var" }>, name: string): ts.Expression[] => {
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.left.text === name && VALUE_ASSIGNMENTS.has(n.operatorToken.kind)) out.push(n.right);
      ts.forEachChild(n, visit);
    };
    visit(b.scope);
    return out;
  };

  /** Navnene (identifikatorene) en destrukturerende tilordning, `({ a: x, b } = v)` eller `[x, ...y] = v`, skriver til. Egenskapstilganger (`el.x`) er ikke variabler og tas ikke med. */
  const patternTargetNames = (pattern: ts.Expression, out: Set<string>): void => {
    const p = skip(pattern);
    if (ts.isIdentifier(p)) { out.add(p.text); return; }
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) { patternTargetNames(p.left, out); return; } // standardverdi: `{ a: x = 1 }`
    if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) { patternTargetNames(p.expression, out); return; }
    if (ts.isArrayLiteralExpression(p)) { for (const el of p.elements) patternTargetNames(el, out); return; }
    if (ts.isObjectLiteralExpression(p)) {
      for (const prop of p.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) out.add(prop.name.text);
        else if (ts.isPropertyAssignment(prop)) patternTargetNames(prop.initializer, out);
        else if (ts.isSpreadAssignment(prop)) patternTargetNames(prop.expression, out);
      }
    }
  };

  /**
   * Skrivinger til en variabel som ikke er en vanlig tilordning og derfor ikke kan leses som «verdien er E»: en destrukturerende tilordning (`({ v: x } = data)`, `[x] = rows`) og en løkke-tilordning (`for (x of rows)`, `for (x in obj)`).
   * Hver av dem er et atom (ikke bevist trygt), siden verdien kommer fra høyresiden/listen slik den er ved kjøring.
   */
  const opaqueWritesTo = (b: Extract<Binding, { kind: "var" }>, name: string): Atom[] => {
    const out: Atom[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const l = skip(n.left);
        if (ts.isObjectLiteralExpression(l) || ts.isArrayLiteralExpression(l)) {
          const names = new Set<string>();
          patternTargetNames(l, names);
          if (names.has(name)) out.push(atom(n, "destrukturerende tilordning til en variabel som settes inn"));
        }
      } else if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) {
        const names = new Set<string>();
        patternTargetNames(n.initializer, names);
        if (names.has(name)) out.push(atom(n.expression, "løkke-tilordning til en variabel som settes inn"));
      }
      ts.forEachChild(n, visit);
    };
    visit(b.scope);
    return out;
  };

  /* ------------------------------ konstante tabeller ------------------------------ */
  const isLiteralOnly = (e: ts.Expression, seen = new Set<ts.Node>()): boolean => {
    const n = skip(e);
    if (seen.has(n)) return true;
    seen.add(n);
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword || n.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isTemplateExpression(n)) return false;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return isLiteralOnly(n.left, seen) && isLiteralOnly(n.right, seen);
    if (ts.isArrayLiteralExpression(n)) return n.elements.every((el) => !ts.isSpreadElement(el) && isLiteralOnly(el, seen));
    if (ts.isObjectLiteralExpression(n)) return n.properties.every((p) => ts.isPropertyAssignment(p) && isLiteralOnly(p.initializer, seen));
    if (ts.isIdentifier(n)) {
      const b = resolve(n);
      return !!b && b.kind === "var" && b.isConst && b.top && !!b.decl.initializer && isLiteralOnly(b.decl.initializer, seen);
    }
    return false;
  };

  /**
   * Navn som skrives til eller mutertes et sted i skriptet (`T[x] = …`, `T.x = …`, `delete T[x]`, `T.push(…)`, `Object.assign(T, …)`): en slik «tabell» er et register med kjøretidsverdier, ikke en konstant.
   * Konservativt på navn (ikke skop): et navn som mutertes noe sted regnes aldri som konstant.
   */
  const mutated = new Set<string>();
  {
    const baseName = (e: ts.Expression): string | null => {
      let c = skip(e);
      while (ts.isPropertyAccessExpression(c) || ts.isElementAccessExpression(c)) c = skip(c.expression);
      return ts.isIdentifier(c) ? c.text : null;
    };
    const mutators = new Set(["push", "unshift", "splice", "fill", "pop", "shift", "copyWithin"]);
    const collect = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const l = skip(n.left);
        if (ts.isPropertyAccessExpression(l) || ts.isElementAccessExpression(l)) { const b = baseName(l); if (b) mutated.add(b); }
      } else if (ts.isDeleteExpression(n)) {
        const b = baseName(n.expression); if (b) mutated.add(b);
      } else if (ts.isCallExpression(n)) {
        const c = skip(n.expression);
        if (ts.isPropertyAccessExpression(c) && mutators.has(c.name.text)) { const b = baseName(c.expression); if (b) mutated.add(b); }
        if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "Object" && (c.name.text === "assign" || c.name.text === "defineProperty") && n.arguments[0]) {
          const b = baseName(n.arguments[0]); if (b) mutated.add(b);
        }
      }
      ts.forEachChild(n, collect);
    };
    collect(sf);
  }

  /** Er `id` en `const` (i hvilket som helst skop) hvis verdi er en bokstavelig liste som aldri endres? */
  const constantList = (id: ts.Identifier): boolean => {
    const b = resolve(id);
    if (!b || b.kind !== "var" || !b.isConst || mutated.has(id.text) || !b.decl.initializer) return false;
    const init = skip(b.decl.initializer);
    return ts.isArrayLiteralExpression(init) && init.elements.length > 0 && isLiteralOnly(init);
  };

  /** Er `id` en toppnivå-`const` som er en bokstavelig, ikke-tom, aldri mutert tabell (objekt-literal) eller liste? */
  const literalTable = (id: ts.Identifier): ts.ObjectLiteralExpression | ts.ArrayLiteralExpression | null => {
    const b = resolve(id);
    if (!b || b.kind !== "var" || !b.isConst || !b.top || !b.decl.initializer || mutated.has(id.text)) return null;
    const init = skip(b.decl.initializer);
    if (ts.isObjectLiteralExpression(init) && init.properties.length === 0) return null;
    if (ts.isArrayLiteralExpression(init) && init.elements.length === 0) return null;
    if ((ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) && isLiteralOnly(init)) return init;
    return null;
  };

  /**
   * De mulige strengverdiene til et uttrykk når de lar seg avgjøre statisk: bokstaver, en `const` med en slik verdi, `+` av slike, en mal uten ukjente innsatte verdier og `a ? "x" : "y"`. `null` når verdien først er kjent ved kjøring
   * (da ser skanneren ikke hvilken egenskap som skrives; se «Kjente grenser»).
   */
  const staticStrings = (e: ts.Expression, depth = 0): string[] | null => {
    if (depth > 8) return null;
    const n = skip(e);
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return [n.text];
    if (ts.isTemplateExpression(n)) {
      let acc: string[] = [n.head.text];
      for (const span of n.templateSpans) {
        const values = staticStrings(span.expression, depth + 1);
        if (values === null) return null;
        acc = acc.flatMap((prefix) => values.map((v) => `${prefix}${v}${span.literal.text}`));
        if (acc.length > 64) return null;
      }
      return acc;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticStrings(n.left, depth + 1);
      const right = staticStrings(n.right, depth + 1);
      if (left === null || right === null || left.length * right.length > 64) return null;
      return left.flatMap((l) => right.map((r) => `${l}${r}`));
    }
    if (ts.isConditionalExpression(n)) {
      const whenTrue = staticStrings(n.whenTrue, depth + 1);
      const whenFalse = staticStrings(n.whenFalse, depth + 1);
      return whenTrue !== null && whenFalse !== null ? [...whenTrue, ...whenFalse] : null;
    }
    if (ts.isIdentifier(n)) {
      const b = resolve(n);
      if (b?.kind === "var" && b.isConst && b.decl.initializer && !mutated.has(n.text)) return staticStrings(b.decl.initializer, depth + 1);
    }
    return null;
  };

  /** Innsettings-egenskapene (`innerHTML`, `outerHTML`, `srcdoc`) et uttrykk som nøkkel kan peke på, når nøkkelen lar seg avgjøre statisk. */
  const sinkNamesOfKey = (key: ts.Expression): SinkKind[] => (staticStrings(key) ?? []).filter((s): s is SinkKind => SINK_PROPS.has(s));

  /** Innsettings-egenskapen et skrivemål (`el.innerHTML`, `el["innerHTML"]`, `el[KEY]`) peker på; tom når målet ikke er en slik egenskap. */
  const sinkNamesOfTarget = (target: ts.Expression): SinkKind[] => {
    const t = skip(target);
    if (ts.isPropertyAccessExpression(t)) return SINK_PROPS.has(t.name.text) ? [t.name.text as SinkKind] : [];
    if (ts.isElementAccessExpression(t)) return sinkNamesOfKey(t.argumentExpression);
    return [];
  };

  /** Egenskapsnavnene en objektliteral-egenskap kan ha: identifikator, streng, tall eller en beregnet nøkkel som lar seg avgjøre statisk. */
  const propertyNameStrings = (name: ts.PropertyName): string[] => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return [name.text];
    if (ts.isComputedPropertyName(name)) return staticStrings(name.expression) ?? [];
    return [];
  };

  /* ------------------------------ atomer ------------------------------ */
  const enclosingFunction = (n: ts.Node): ts.Node => {
    let cur: ts.Node | undefined = n.parent;
    while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) cur = cur.parent;
    return cur ?? sf;
  };

  /** Står `Object.hasOwn(<tabell>, <nøkkel>)` (eller `Object.prototype.hasOwnProperty.call(...)`) med EKSAKT samme tabell og nøkkeltekst i funksjonen? */
  const hasOwnGuard = (table: string, key: string, within: ts.Node): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(n)) {
        const c = skip(n.expression);
        const isHasOwn = ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "Object" && c.name.text === "hasOwn";
        const isLegacy = ts.isPropertyAccessExpression(c) && c.name.text === "call" && /hasOwnProperty$/.test(textOf(c.expression));
        const [first, second] = n.arguments;
        if ((isHasOwn || isLegacy) && first && second && textOf(first) === table && textOf(second) === key) { found = true; return; }
      }
      ts.forEachChild(n, visit);
    };
    visit(within);
    return found;
  };

  const returnsOf = (fn: ts.SignatureDeclaration): ts.Expression[] => {
    const out: ts.Expression[] = [];
    const body = (fn as ts.FunctionLikeDeclaration).body;
    if (!body) return out;
    if (!ts.isBlock(body)) { out.push(body); return out; }
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionLike(n) && n !== fn) return;
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(body);
    return out;
  };

  const memoisedIn = (store: Map<ts.Node, Atom[] | "pending">, key: ts.Node, compute: () => Atom[]): Atom[] => {
    const hit = store.get(key);
    if (hit === "pending") return [];
    if (hit) return hit;
    store.set(key, "pending");
    const value = compute();
    store.set(key, value);
    return value;
  };

  const memoised = (key: ts.Node, compute: () => Atom[]): Atom[] => memoisedIn(memo, key, compute);

  const flat = (list: readonly ts.Expression[]): Atom[] => list.flatMap((e) => atomsOf(e));

  const functionAtoms = (fn: ts.SignatureDeclaration): Atom[] => memoised(fn, () => flat(returnsOf(fn)));

  const callbackAtoms = (cb: ts.Expression): Atom[] => {
    const c = skip(cb);
    if (ts.isIdentifier(c)) {
      if (c.text === "escapeHtml" || trusted.has(c.text)) return [];
      const b = resolve(c);
      if (b?.kind === "function") return functionAtoms(b.fn);
      if (b?.kind === "var" && b.decl.initializer) {
        const init = skip(b.decl.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return functionAtoms(init);
      }
      return [atom(c, "tilbakekall som ikke kan leses")];
    }
    if (ts.isArrowFunction(c) || ts.isFunctionExpression(c)) return functionAtoms(c);
    return [atom(c, "tilbakekall som ikke kan leses")];
  };

  /** Atomene til verdiene som legges inn i en liste (`push(a, b)`, `concat(x)`, `splice(i, n, a)`, `[a, ...b]`): en spredning (`...b`) legger inn elementene i `b`. */
  const elementAtoms = (args: readonly ts.Expression[]): Atom[] => args.flatMap((arg) => (ts.isSpreadElement(arg) ? arrayAtoms(arg.expression) : atomsOf(arg)));

  const isNamed = (e: ts.Expression, name: string): boolean => {
    const s = skip(e);
    return ts.isIdentifier(s) && s.text === name;
  };

  /**
   * Verdiene som legges inn i en lokal liste ETTER at den er opprettet: `liste.push(v)`, `liste.unshift(v)`, `liste.fill(v)`, `liste.splice(i, n, v)` og `liste[i] = v` (også `liste[liste.length] = v`). De blir med i atomene til listen, slik at en rå verdi som
   * legges inn med `push` ikke slipper forbi bare fordi den bokstavelige startlisten er tom. Navnebasert innenfor variabelens skop (en skygget variabel med samme navn gir høyst et ekstra funn, aldri et glippet).
   */
  const arrayMutationAtoms = (b: Extract<Binding, { kind: "var" }>, name: string): Atom[] => {
    const out: Atom[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = skip(n.expression);
        if (ts.isPropertyAccessExpression(callee) && isNamed(callee.expression, name)) {
          const m = callee.name.text;
          if (m === "push" || m === "unshift") out.push(...elementAtoms(n.arguments));
          else if (m === "fill") out.push(...elementAtoms(n.arguments.slice(0, 1)));
          else if (m === "splice") out.push(...elementAtoms(n.arguments.slice(2)));
        }
      } else if (ts.isBinaryExpression(n) && VALUE_ASSIGNMENTS.has(n.operatorToken.kind)) {
        const l = skip(n.left);
        if (ts.isElementAccessExpression(l) && isNamed(l.expression, name)) out.push(...atomsOf(n.right));
      }
      ts.forEachChild(n, visit);
    };
    visit(b.scope);
    return out;
  };

  /** Atomene til en liste (array) som settes inn via `.join(...)` eller `+`. */
  const arrayAtoms = (arr: ts.Expression): Atom[] => {
    const a = skip(arr);
    if (ts.isArrayLiteralExpression(a)) return elementAtoms(a.elements);
    if (ts.isCallExpression(a)) {
      const callee = skip(a.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        if (m === "map" && a.arguments[0]) return callbackAtoms(a.arguments[0]);
        if (ARRAY_PRESERVING.has(m)) return [...arrayAtoms(callee.expression), ...(m === "concat" ? elementAtoms(a.arguments) : [])];
      }
    }
    if (ts.isIdentifier(a)) {
      const b = resolve(a);
      if (b?.kind === "var" && b.decl.initializer) {
        const init = b.decl.initializer;
        return memoisedIn(arrayMemo, b.decl, () => [
          ...arrayAtoms(init),
          ...assignmentsTo(b, a.text).flatMap((rhs) => arrayAtoms(rhs)),
          ...arrayMutationAtoms(b, a.text),
          ...opaqueWritesTo(b, a.text)
        ]);
      }
    }
    return [atom(a, "liste som ikke kan leses")];
  };

  /** Er en `.map`-parameter et element i en bokstavelig liste (`statuses.map((st) => …)`)? */
  const paramIsConstantElement = (p: ts.ParameterDeclaration, fn: ts.SignatureDeclaration): boolean => {
    if (fn.parameters[0] !== p) return false;
    const call = fn.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== fn) return false;
    const callee = skip(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !["map", "forEach", "filter", "flatMap"].includes(callee.name.text)) return false;
    const recv = skip(callee.expression);
    if (ts.isArrayLiteralExpression(recv)) return isLiteralOnly(recv);
    if (ts.isIdentifier(recv)) return constantList(recv);
    // Object.keys(TABELL).map(...)
    if (ts.isCallExpression(recv)) {
      const rc = skip(recv.expression);
      const arg = recv.arguments[0];
      if (ts.isPropertyAccessExpression(rc) && ts.isIdentifier(rc.expression) && rc.expression.text === "Object" && rc.name.text === "keys" && arg && ts.isIdentifier(skip(arg))) return literalTable(skip(arg) as ts.Identifier) !== null;
    }
    return false;
  };

  const identAtoms = (id: ts.Identifier): Atom[] => {
    if (id.text === "undefined" || id.text === "NaN" || id.text === "Infinity") return [];
    const b = resolve(id);
    if (!b) return [atom(id, "ukjent/global identifikator")];
    switch (b.kind) {
      case "function": return [];
      case "opaque": return [atom(id, "destrukturert/fanget verdi")];
      case "loop": {
        const loop = b.decl.parent.parent;
        if ((ts.isForOfStatement(loop) || ts.isForInStatement(loop))) {
          const src = skip(loop.expression);
          if (ts.isForOfStatement(loop) && ((ts.isArrayLiteralExpression(src) && isLiteralOnly(src)) || (ts.isIdentifier(src) && constantList(src)))) return [];
        }
        return [atom(id, "løkkevariabel over en liste som ikke er en bokstavelig konstant")];
      }
      case "param": return paramIsConstantElement(b.param, b.fn) ? [] : [atom(id, "parameter: verdien er kun kjent i kallstedet")];
      case "var": {
        return memoised(b.decl, () => {
          const out: Atom[] = [];
          if (b.decl.initializer) out.push(...atomsOf(b.decl.initializer));
          out.push(...flat(assignmentsTo(b, id.text)));
          out.push(...arrayMutationAtoms(b, id.text));
          out.push(...opaqueWritesTo(b, id.text));
          return out;
        });
      }
    }
  };

  const memberAtoms = (n: ts.PropertyAccessExpression | ts.ElementAccessExpression): Atom[] => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "length") return [];
    // rot-identifikator for tabell-/konstant-sjekken
    let root: ts.Expression = n;
    const elems: ts.ElementAccessExpression[] = [];
    while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
      if (ts.isElementAccessExpression(root)) elems.push(root);
      root = skip(root.expression);
    }
    if (ts.isIdentifier(root)) {
      if (["Math", "Number"].includes(root.text) && !resolve(root)) return [];
      if (literalTable(root)) {
        // oppslag i en bokstavelig tabell: verdien er en konstant uansett nøkkel. Dynamiske nøkler registreres for Object.hasOwn-kravet.
        for (const el of elems) sinkLookupNodes.add(el);
        return [];
      }
    }
    return [atom(n, "verdi fra data (ikke bevist konstant eller escapet)")];
  };

  const callAtoms = (c: ts.CallExpression): Atom[] => {
    const callee = skip(c.expression);
    if (ts.isIdentifier(callee)) {
      const name = callee.text;
      if (name === "escapeHtml" || trusted.has(name)) return [];
      if (NUMERIC_CALLS.has(name)) return [];
      if (name === "String") return c.arguments[0] ? atomsOf(c.arguments[0]) : [];
      const b = resolve(callee);
      if (b?.kind === "function") return functionAtoms(b.fn);
      if (b?.kind === "var" && b.decl.initializer) {
        const init = skip(b.decl.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return functionAtoms(init);
      }
      return [atom(c, "kall til en funksjon som ikke kan leses")];
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const m = callee.name.text;
      const recv = skip(callee.expression);
      if (ts.isIdentifier(recv) && (recv.text === "Math" || recv.text === "Number") && !resolve(recv)) return [];
      if (m === "toFixed") return [];
      if (m === "concat") return [...arrayAtoms(recv), ...elementAtoms(c.arguments)];
      if (m === "join") {
        const sep = c.arguments[0] ? skip(c.arguments[0]) : undefined;
        if (sep && !ts.isStringLiteralLike(sep)) return [atom(sep, "join-skilletegn er ikke en bokstavelig streng")];
        return arrayAtoms(recv);
      }
      if (m === "map" && c.arguments[0]) return callbackAtoms(c.arguments[0]);
      if (ARRAY_PRESERVING.has(m)) return arrayAtoms(recv);
      if (STRING_PRESERVING.has(m)) return atomsOf(recv);
      if (DATE_FORMATTERS.has(m) && ts.isNewExpression(recv) && ts.isIdentifier(skip(recv.expression)) && (skip(recv.expression) as ts.Identifier).text === "Date") return [];
      if ((m === "replace" || m === "replaceAll") && c.arguments[1]) return [...atomsOf(recv), ...(ts.isStringLiteralLike(skip(c.arguments[1])) ? [] : callbackAtoms(c.arguments[1]))];
    }
    return [atom(c, "kall som ikke kan leses (resultatet er ikke bevist trygt)")];
  };

  function atomsOf(e: ts.Expression): Atom[] {
    const n = skip(e);
    if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || ts.isRegularExpressionLiteral(n) || ts.isBigIntLiteral(n)) return [];
    if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword || n.kind === ts.SyntaxKind.NullKeyword) return [];
    if (ts.isIdentifier(n)) return identAtoms(n);
    if (ts.isTemplateExpression(n)) return n.templateSpans.flatMap((s) => atomsOf(s.expression));
    if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n) || ts.isTypeOfExpression(n) || ts.isVoidExpression(n) || ts.isDeleteExpression(n)) return [];
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (
        op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken ||
        op === ts.SyntaxKind.PlusEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken
      ) return [...atomsOf(n.left), ...atomsOf(n.right)];
      // venstresiden er falsy når den slipper gjennom: false/0/""/null/undefined bærer ikke markup
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken) return atomsOf(n.right);
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) return atomsOf(n.right);
      return []; // sammenligninger, aritmetikk og bitoperasjoner gir tall/boolsk
    }
    if (ts.isConditionalExpression(n)) return [...atomsOf(n.whenTrue), ...atomsOf(n.whenFalse)];
    if (ts.isCallExpression(n)) return callAtoms(n);
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return memberAtoms(n);
    if (ts.isArrayLiteralExpression(n)) return arrayAtoms(n);
    if (ts.isObjectLiteralExpression(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return []; // «[object Object]» / funksjonstekst: ikke styrbart innhold
    if (ts.isNewExpression(n) && ts.isIdentifier(skip(n.expression)) && ["Date", "Set", "Map"].includes((skip(n.expression) as ts.Identifier).text)) return [];
    if (ts.isAwaitExpression(n)) return [atom(n, "await-verdi (data)")];
    return [atom(n, "uttrykk som ikke kan leses")];
  }

  /* ------------------------------ innsettingspunkter ------------------------------ */
  const addSink = (kind: SinkKind, node: ts.Node, values: readonly ts.Expression[], valueAtoms: (e: ts.Expression) => Atom[] = atomsOf): void => {
    sinks.push({ kind, line: lineOf(node), scope: scopeOf(node), expr: values.map(textOf).join(", "), atoms: values.flatMap((v) => valueAtoms(v)) });
  };

  /**
   * Verdiene en destrukturerende tilordning henter ut: for en bokstavelig kilde (`{ v: x }`, eller en `const` med en slik verdi) er det innholdet i kilden, ellers atomene til kilden slik den står (en parameter eller en global er ikke bevist trygg).
   * (`atomsOf` på et objekt gir ingen atomer, siden `String(objekt)` ikke har styrbart innhold; ved destrukturering er det derimot egenskapene som kommer ut.)
   */
  const destructuredAtoms = (src: ts.Expression, depth = 0): Atom[] => {
    const s = skip(src);
    if (ts.isObjectLiteralExpression(s)) {
      return s.properties.flatMap((p) => {
        if (ts.isPropertyAssignment(p)) return atomsOf(p.initializer);
        if (ts.isShorthandPropertyAssignment(p)) return atomsOf(p.name);
        if (ts.isSpreadAssignment(p)) return depth < 4 ? destructuredAtoms(p.expression, depth + 1) : [atom(p, "spredning som ikke kan leses")];
        return [];
      });
    }
    if (ts.isIdentifier(s) && depth < 4) {
      const b = resolve(s);
      if (b?.kind === "var" && b.isConst && b.decl.initializer && ts.isObjectLiteralExpression(skip(b.decl.initializer)) && !mutated.has(s.text)) return destructuredAtoms(b.decl.initializer, depth + 1);
    }
    return atomsOf(s);
  };

  /** Innsettings-egenskapene en destrukturerende mål-mønster skriver til (`({ v: el.innerHTML } = data)`, `[el.innerHTML] = rader`, `for (el.innerHTML of rader)`). Variabler og andre egenskaper er ikke innsettingspunkter. */
  const patternSinkKinds = (pattern: ts.Expression, out: SinkKind[] = []): SinkKind[] => {
    const p = skip(pattern);
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return patternSinkKinds(p.left, out); // standardverdi: `{ v: el.innerHTML = "" }`
    if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) return patternSinkKinds(p.expression, out);
    if (ts.isArrayLiteralExpression(p)) { for (const el of p.elements) patternSinkKinds(el, out); return out; }
    if (ts.isObjectLiteralExpression(p)) {
      for (const prop of p.properties) {
        if (ts.isPropertyAssignment(prop)) patternSinkKinds(prop.initializer, out);
        else if (ts.isSpreadAssignment(prop)) patternSinkKinds(prop.expression, out);
      }
      return out;
    }
    out.push(...sinkNamesOfTarget(p));
    return out;
  };

  /** `execCommand("insertHTML", false, v)` setter inn HTML; andre kommandoer (`copy`, `insertText`) gjør det ikke. En kommando som ikke lar seg avgjøre statisk regnes som innsetting (konservativt). */
  const insertsHtmlCommand = (command: ts.Expression | undefined): boolean => {
    const names = command ? staticStrings(command) : null;
    return names === null || names.some((c) => c.toLowerCase() === "inserthtml");
  };

  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && VALUE_ASSIGNMENTS.has(n.operatorToken.kind)) {
      const l = skip(n.left);
      if (n.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isObjectLiteralExpression(l) || ts.isArrayLiteralExpression(l))) {
        for (const kind of patternSinkKinds(l)) addSink(kind, n, [n.right], destructuredAtoms);
      } else {
        for (const kind of sinkNamesOfTarget(l)) addSink(kind, n, [n.right]);
      }
    } else if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) {
      for (const kind of patternSinkKinds(n.initializer)) addSink(kind, n, [n.expression], destructuredAtoms);
    } else if (ts.isPropertyAssignment(n)) {
      for (const name of propertyNameStrings(n.name)) if (SINK_PROPS.has(name)) addSink(name as SinkKind, n, [n.initializer]);
    } else if (ts.isShorthandPropertyAssignment(n) && SINK_PROPS.has(n.name.text)) {
      addSink(n.name.text as SinkKind, n, [n.name]);
    } else if (ts.isCallExpression(n)) {
      const callee = skip(n.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        const recv = skip(callee.expression);
        const arg = (i: number): readonly ts.Expression[] => (n.arguments[i] ? [n.arguments[i] as ts.Expression] : []);
        if (m === "insertAdjacentHTML") addSink("insertAdjacentHTML", n, arg(1));
        else if (m === "createContextualFragment") addSink("createContextualFragment", n, arg(0));
        else if (m === "setHTMLUnsafe") addSink("setHTMLUnsafe", n, arg(0));
        else if (m === "parseFromString") addSink("parseFromString", n, arg(0));
        else if (m === "execCommand" && insertsHtmlCommand(n.arguments[0])) addSink("execCommand", n, arg(2));
        else if ((m === "write" || m === "writeln") && ts.isIdentifier(recv) && recv.text === "document") addSink("document.write", n, [...n.arguments]);
        else if (m === "setAttribute" && n.arguments[0] && (staticStrings(n.arguments[0]) ?? []).some((name) => name.toLowerCase() === "srcdoc")) addSink("srcdoc", n, arg(1));
      } else if (ts.isIdentifier(callee)) {
        if (callee.text === "eval" || callee.text === "Function") forbidden.push({ what: `${callee.text}(...)`, line: lineOf(n) });
        if ((callee.text === "setTimeout" || callee.text === "setInterval") && n.arguments[0]) {
          const first = skip(n.arguments[0]);
          if (!ts.isArrowFunction(first) && !ts.isFunctionExpression(first) && !ts.isIdentifier(first) && !ts.isPropertyAccessExpression(first)) forbidden.push({ what: `${callee.text}(<ikke en funksjon>)`, line: lineOf(n) });
        }
      }
    } else if (ts.isNewExpression(n) && ts.isIdentifier(skip(n.expression)) && (skip(n.expression) as ts.Identifier).text === "Function") {
      forbidden.push({ what: "new Function(...)", line: lineOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  // Alle oppslag `TABELL[nøkkel]` i en bokstavelig objekt-tabell med en ikke-bokstavelig nøkkel, uavhengig av om de når et innsettingspunkt.
  const lookups: Lookup[] = [];
  const findLookups = (n: ts.Node): void => {
    if (ts.isElementAccessExpression(n)) {
      const base = skip(n.expression);
      const key = skip(n.argumentExpression);
      if (ts.isIdentifier(base) && !ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key)) {
        const table = literalTable(base);
        if (table && ts.isObjectLiteralExpression(table)) {
          lookups.push({
            table: base.text,
            key: textOf(key),
            line: lineOf(n),
            scope: scopeOf(n),
            guarded: hasOwnGuard(base.text, textOf(key), enclosingFunction(n)),
            inSink: sinkLookupNodes.has(n)
          });
        }
      }
    }
    ts.forEachChild(n, findLookups);
  };
  findLookups(sf);

  return { sinks, forbidden, lookups };
}

/**
 * Kildeteksten til toppnivå-deklarasjonene (`function x`, `const x = …`) med de gitte navnene i et skript, i kildens rekkefølge. Brukes for å kjøre den EKTE koden (ikke en kopi) i en vm-kontekst.
 * Kaster hvis et navn mangler, så en omdøpt eller fjernet funksjon ikke gir en stille, tom test.
 */
export function declarationSources(text: string, names: readonly string[]): string[] {
  const sf = ts.createSourceFile("declarations.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const out: string[] = [];
  const found = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && names.includes(st.name.text)) {
      out.push(st.getText(sf));
      found.add(st.name.text);
    } else if (ts.isVariableStatement(st)) {
      const hit = st.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) && names.includes(d.name.text) ? [d.name.text] : []));
      if (hit.length > 0) {
        out.push(st.getText(sf));
        for (const n of hit) found.add(n);
      }
    }
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length > 0) throw new Error(`declarationSources: mangler ${missing.join(", ")}`);
  return out;
}

/**
 * Henter ut innholdet i alle innebygde `<script>`-blokker (uten `src`) i en HTML-fil, med linjenummer for første linje i hver blokk.
 * Tomme blokker og plassholderen for delte skript (`<!--JARVIS_DEVICE_KEY_SCRIPT-->`) hoppes over.
 */
export function inlineScripts(html: string): { readonly text: string; readonly firstLine: number }[] {
  const out: { text: string; firstLine: number }[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const attrs = m[1] ?? "";
    if (/\bsrc\s*=/.test(attrs)) continue;
    const body = m[2] ?? "";
    if (body.trim() === "") continue;
    const start = m.index + m[0].indexOf(">") + 1;
    out.push({ text: body, firstLine: html.slice(0, start).split("\n").length });
  }
  return out;
}
