import ts from "typescript";

/**
 * WP-SECFIX2 (W1, revisjon F8 LOW-1): STRUKTURELL (AST-basert, samme teknikk som `stepup-gate-ast.ts`) skanner for HTML-innsettingspunkter i nettsidenes skript.
 *
 * Hvorfor: de statiske sidene bærer enhetsnøkkelen. Alt som settes inn som HTML (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, ...) må derfor enten være en konstant eller gå gjennom `escapeHtml`. Revisjonen fant tre
 * innsettinger som gikk utenom (et tallfelt i tekst OG attributt, en rå reserveverdi i et `||`-uttrykk, og et rått SVG-oppslag på en server-id). Ingen var utnyttbare i dag, men en senere endring kunne gjort dem det; denne skanneren
 * feller en NY slik innsetting i stedet for å stole på at neste leser ser den.
 *
 * Hva skanneren gjør (rene funksjoner, ingen I/O; `scanScript` tar kildeteksten, så omgåelsene kan prøves mot den ekte koden i minnet):
 *  1. Finner hvert innsettingspunkt: `X.innerHTML = / +=`, `X.outerHTML = / +=`, `X.srcdoc =`, objektegenskaper med de navnene, `insertAdjacentHTML(pos, v)`, `document.write/writeln(...)`, `createContextualFragment(v)`, `setHTMLUnsafe(v)`
 *     og `setAttribute("srcdoc", v)`.
 *  2. Går gjennom verdiuttrykket og samler «atomene» som IKKE er bevist trygge. Trygt er: bokstavelige strenger/tall/booleans, `escapeHtml(...)`, tallkonverteringer (`Number(...)`, `Math.*`, `parseInt/parseFloat`, `.length`, `.toFixed`),
 *     sammenligninger/boolsk logikk (verdien settes ikke inn), betingelsen i `a ? b : c` (kun grenene settes inn), lokale variabler hvis HVER tilordning er trygg (`const priority = escapeHtml(...)`, `html += ...`), funksjoner i samme fil hvis
 *     HVER `return` er trygg, `arr.map(cb).join("")` hvis `cb` kun returnerer trygge verdier, elementene i en bokstavelig liste, og oppslag i en bokstavelig tabell (verdiene er konstanter uansett nøkkel).
 *     Alt annet (en parameter, `item.reason`, `kr.progress_percent`, et kall til en ukjent funksjon, `tabell[x] || x`) er et atom som MÅ stå på den navngitte listen over rene konstanter/tall i vakten, ellers feiler den.
 *  3. Samler oppslag i bokstavelige tabeller med en ikke-bokstavelig nøkkel (`TABELL[server.id]`): de må være vokta av `Object.hasOwn` i samme funksjon (en nøkkel som `constructor` gir ellers en funksjon, ikke en verdi).
 *  4. Samler forbudte former (`eval`, `new Function`, `setTimeout("...")`).
 *
 * KJENTE GRENSER (dokumentert, ikke skjult): skriving via en beregnet egenskapsnøkkel (`el[navn] = v` der navnet først er kjent ved kjøring) og via `Reflect.set`/`Object.assign` med en dynamisk nøkkel ses ikke; `.replace(re, fn)`-baserte HTML-bygg er kun
 * dekket for de funksjonene som står på listen over betrodde renderere (`renderRich`), og vakten sjekker at de HTML-escaper hele inndataen FØRST. Skanneren erstatter ikke CSP (`script-src 'nonce-…'`), men fjerner grunnen til å stole på den alene.
 */

export type SinkKind = "innerHTML" | "outerHTML" | "srcdoc" | "insertAdjacentHTML" | "document.write" | "createContextualFragment" | "setHTMLUnsafe";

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

  /** Tilordninger `x = E` / `x += E` til en lokal variabel i hele dens skop. */
  const assignmentsTo = (b: Extract<Binding, { kind: "var" }>, name: string): ts.Expression[] => {
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.left.text === name &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)) out.push(n.right);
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

  const memoised = (key: ts.Node, compute: () => Atom[]): Atom[] => {
    const hit = memo.get(key);
    if (hit === "pending") return [];
    if (hit) return hit;
    memo.set(key, "pending");
    const value = compute();
    memo.set(key, value);
    return value;
  };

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

  /** Atomene til en liste (array) som settes inn via `.join(...)` eller `+`. */
  const arrayAtoms = (arr: ts.Expression): Atom[] => {
    const a = skip(arr);
    if (ts.isArrayLiteralExpression(a)) return a.elements.flatMap((el) => (ts.isSpreadElement(el) ? arrayAtoms(el.expression) : atomsOf(el)));
    if (ts.isCallExpression(a)) {
      const callee = skip(a.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        if (m === "map" && a.arguments[0]) return callbackAtoms(a.arguments[0]);
        if (ARRAY_PRESERVING.has(m)) return arrayAtoms(callee.expression);
      }
    }
    if (ts.isIdentifier(a)) {
      const b = resolve(a);
      if (b?.kind === "var" && b.decl.initializer) return arrayAtoms(b.decl.initializer);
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
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return [...atomsOf(n.left), ...atomsOf(n.right)];
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return atomsOf(n.right); // venstresiden er falsy når den slipper gjennom: false/0/""/null/undefined bærer ikke markup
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
  const addSink = (kind: SinkKind, node: ts.Node, values: readonly ts.Expression[]): void => {
    sinks.push({ kind, line: lineOf(node), scope: scopeOf(node), expr: values.map(textOf).join(", "), atoms: values.flatMap((v) => atomsOf(v)) });
  };

  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)) {
      const l = skip(n.left);
      const prop = ts.isPropertyAccessExpression(l) ? l.name.text : ts.isElementAccessExpression(l) && ts.isStringLiteralLike(skip(l.argumentExpression)) ? (skip(l.argumentExpression) as ts.StringLiteralLike).text : null;
      if (prop && SINK_PROPS.has(prop)) addSink(prop as SinkKind, n, [n.right]);
    } else if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isIdentifier(n.name) && SINK_PROPS.has(n.name.text)) {
      addSink(n.name.text as SinkKind, n, [ts.isPropertyAssignment(n) ? n.initializer : n.name]);
    } else if (ts.isCallExpression(n)) {
      const callee = skip(n.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const m = callee.name.text;
        const recv = skip(callee.expression);
        const arg = (i: number): readonly ts.Expression[] => (n.arguments[i] ? [n.arguments[i] as ts.Expression] : []);
        if (m === "insertAdjacentHTML") addSink("insertAdjacentHTML", n, arg(1));
        else if (m === "createContextualFragment") addSink("createContextualFragment", n, arg(0));
        else if (m === "setHTMLUnsafe") addSink("setHTMLUnsafe", n, arg(0));
        else if ((m === "write" || m === "writeln") && ts.isIdentifier(recv) && recv.text === "document") addSink("document.write", n, [...n.arguments]);
        else if (m === "setAttribute" && n.arguments[0] && ts.isStringLiteralLike(skip(n.arguments[0])) && (skip(n.arguments[0]) as ts.StringLiteralLike).text.toLowerCase() === "srcdoc") addSink("srcdoc", n, arg(1));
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
