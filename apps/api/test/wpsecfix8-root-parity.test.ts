import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * WP-SECFIX8 (H4, F6 LOW-3): PARITET mellom de to komposisjonsrøttene (`main.ts` = api, `worker-main.ts` = worker). Finanslåsen (`financeExecutionLock`) sto kun i api: en bakgrunnsjobb som vant kø-racet i workeren kunne kalle
 * finansverktøy mot en skymodell. Denne vakten leser begge filene med TypeScript-parseren (en kommentar eller streng teller aldri) og krever:
 *  1. hver `ToolGateway`-opsjon api setter (også i en betinget spredning), setter workeren med SAMME tekst, eller opsjonen står på `GATEWAY_EXCEPTIONS` med begrunnelse; omvendt finnes hver opsjon workeren setter også i api (`WORKER_ONLY_EXCEPTIONS`),
 *  2. ingen annen fil i `apps/api/src` konstruerer en `ToolGateway`,
 *  3. hver `MeshToolExecutor` i begge røttene får en `turn` (flate, taint, grenser) og `guards` med `manifest` og `confirmations`; unionen av guard-nøklene er lik i begge røttene,
 *  4. en `MeshToolExecutor` i en tredje fil er kun den navngitte gullkontrollen.
 * Vakten er selv prøvd mot minnemutanter under: hver av dem MÅ felle den. KJENT GRENSE: den beviser formen i kildekoden; atferden til låsen (nekt for sky, tillat lokal) bevises av `wpn1b-model-scope.test.ts` og gateway-testene.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const read = (name: string): string => readFileSync(join(SRC, name), "utf8");

/** Opsjoner api setter, men ikke workeren, MED begrunnelse. Tom i dag: en ny oppføring må begrunnes her. */
const GATEWAY_EXCEPTIONS: Readonly<Record<string, string>> = {};

/** Omvendt: opsjoner workeren setter, men ikke api, MED begrunnelse. Tom i dag. */
const WORKER_ONLY_EXCEPTIONS: Readonly<Record<string, string>> = {};

/** `guards`-nøkler bare api setter, MED begrunnelse. Gjelder KUN så lenge HVER worker-konstruksjon har `jobContract` (verifisert i vakten under). */
const GUARD_API_ONLY_EXCEPTIONS: Readonly<Record<string, string>> = {
  resolveTarget: "WP-WIRE-FIN: oppslaget av eierens egen betalingsintensjon fra chatten; kroken kjører aldri når `jobContract` er satt, og workeren bygger bare jobbexecutorer",
  describeCard: "WP-JX4b: tilleggsopplysninger på sammenslåingskortet; sammenslåingsverktøyene finnes kun på web_chat, kroken kjører aldri når `jobContract` er satt, og workeren bygger bare jobbexecutorer"
};

/** `new MeshToolExecutor` utenfor røttene. */
const EXECUTOR_EXCEPTIONS: Readonly<Record<string, string>> = {
  "golden-suite.ts": "gullkontrollen av taint-porten: stub-gateway og stub-bekreftelsesport, ingen prosess, ingen nettverk; bekreftelsene utelates bevisst i den negative grenen"
};

interface Entry {
  readonly key: string;
  /** Verdi- eller spredningsteksten, mellomromsnormalisert. */
  readonly text: string;
}

interface Construction {
  readonly args: number;
  readonly entries: readonly Entry[];
  /** Spredninger og egenskaper vakten ikke kan lese. */
  readonly unreadable: readonly string[];
  /** Kun for MeshToolExecutor: teksten til argument 5 (turn). */
  readonly turn: string | undefined;
}

const unwrap = (node: ts.Expression): ts.Expression => {
  let cur = node;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
  return cur;
};

const propName = (name: ts.PropertyName | undefined): string | undefined => (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined);

/** Funksjonen som setter klasse D-pipelinen og credential-bindingen (beskyttet fil); nøklene leses fra returobjektet, aldri skrevet av her. */
const WIRING = "securityGatewayOptions";
const WIRING_KEYS: readonly string[] | null = (() => {
  const sf = ts.createSourceFile("security-gateway-wiring.ts", read("security-gateway-wiring.ts"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let keys: string[] | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === WIRING) {
      const last = node.body?.statements.at(-1);
      if (last !== undefined && ts.isReturnStatement(last) && last.expression !== undefined && ts.isObjectLiteralExpression(last.expression)) {
        const names = last.expression.properties.map((p) => (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null));
        if (names.every((n): n is string => n !== null)) keys = names;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
})();

/** Alle nøkler en objekt-literal kan sette, med teksten som setter dem. */
function entriesOf(object: ts.ObjectLiteralExpression, sf: ts.SourceFile): { entries: Entry[]; unreadable: string[] } {
  const text = (n: ts.Node): string => n.getText(sf).replace(/\s+/g, " ");
  const entries: Entry[] = [];
  const unreadable: string[] = [];
  /** Nøklene i en spredt objekt-literal (begge grener av en betinget spredning), med HELE spredningens tekst. */
  const spreadKeys = (expression: ts.Expression, whole: string): string[] | null => {
    const e = unwrap(expression);
    if (ts.isObjectLiteralExpression(e)) return e.properties.flatMap((p) => (ts.isSpreadAssignment(p) ? [`...${text(p.expression)}`] : [propName(p.name) ?? `?${text(p)}`]));
    if (ts.isConditionalExpression(e)) {
      const yes = spreadKeys(e.whenTrue, whole);
      const no = spreadKeys(e.whenFalse, whole);
      return yes === null || no === null ? null : [...yes, ...no];
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return spreadKeys(e.right, whole);
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return [`...${text(e)}`];
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === WIRING) return WIRING_KEYS === null ? null : [...WIRING_KEYS];
    return null;
  };
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const keys = spreadKeys(property.expression, text(property.expression));
      if (keys === null) unreadable.push(text(property));
      else for (const key of keys) entries.push({ key, text: text(property.expression) });
    } else if (ts.isPropertyAssignment(property) && propName(property.name) !== undefined) {
      entries.push({ key: propName(property.name)!, text: text(property.initializer) });
    } else if (ts.isShorthandPropertyAssignment(property)) {
      entries.push({ key: property.name.text, text: property.name.text });
    } else {
      unreadable.push(text(property));
    }
  }
  return { entries, unreadable };
}

/** Hver `new <navn>(...)` i kilden. `objectArg` = hvilket argument (0-basert) som er opsjonsobjektet. */
function constructions(file: string, source: string, name: string, objectArg: number, turnArg?: number): Construction[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: Construction[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      const args = node.arguments ?? ts.factory.createNodeArray<ts.Expression>();
      const object = args[objectArg] === undefined ? undefined : unwrap(args[objectArg]!);
      const read = object !== undefined && ts.isObjectLiteralExpression(object) ? entriesOf(object, sf) : { entries: [], unreadable: [object === undefined ? "(mangler)" : object.getText(sf)] };
      const turn = turnArg === undefined ? undefined : args[turnArg]?.getText(sf).replace(/\s+/g, " ");
      found.push({ args: args.length, ...read, turn });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

// ToolGateway(pool, policy, secrets, ownerControls, infisical, OPSJONER); MeshToolExecutor(gateway, identitet, maksTegn, verktøy, TURN, GUARDS).
const gatewayOf = (source: string, file: string): Construction[] => constructions(file, source, "ToolGateway", 5);
const executorsOf = (source: string, file: string): Construction[] => constructions(file, source, "MeshToolExecutor", 5, 4);

/** Feilene i opsjonsparitet mellom api og worker (tom liste = paritet). */
function gatewayFindings(api: string, worker: string): string[] {
  const findings: string[] = [];
  const a = gatewayOf(api, "main.ts");
  const w = gatewayOf(worker, "worker-main.ts");
  if (a.length !== 1 || w.length !== 1) return [`forventet nøyaktig én ToolGateway per rot (api ${a.length}, worker ${w.length})`];
  for (const [label, c] of [["api", a[0]!], ["worker", w[0]!]] as const) {
    if (c.args !== 6) findings.push(`${label}: ToolGateway har ${c.args} argumenter (forventet 6)`);
    for (const bad of c.unreadable) findings.push(`${label}: vakten kan ikke lese ${bad}`);
  }
  const workerEntries = new Map(w[0]!.entries.map((e) => [e.key, e.text]));
  const apiKeys = new Set(a[0]!.entries.map((e) => e.key));
  for (const entry of a[0]!.entries) {
    if (GATEWAY_EXCEPTIONS[entry.key] !== undefined) continue;
    if (!workerEntries.has(entry.key)) findings.push(`${entry.key}: settes i api, ikke i worker`);
    else if (workerEntries.get(entry.key) !== entry.text) findings.push(`${entry.key}: ulik tekst (api «${entry.text}», worker «${workerEntries.get(entry.key)}»)`);
  }
  for (const key of Object.keys(GATEWAY_EXCEPTIONS)) {
    if (!apiKeys.has(key) || workerEntries.has(key)) findings.push(`${key}: foreldet unntak`);
  }
  for (const key of workerEntries.keys()) {
    if (WORKER_ONLY_EXCEPTIONS[key] === undefined && !apiKeys.has(key)) findings.push(`${key}: settes i worker, ikke i api`);
  }
  for (const key of Object.keys(WORKER_ONLY_EXCEPTIONS)) {
    if (apiKeys.has(key) || !workerEntries.has(key)) findings.push(`${key}: foreldet unntak`);
  }
  return findings;
}

/** Feilene i `MeshToolExecutor`-ledningen i de to røttene. */
function executorFindings(api: string, worker: string): string[] {
  const findings: string[] = [];
  const guardKeys: Record<string, Set<string>> = {};
  for (const [label, source, file] of [["api", api, "main.ts"], ["worker", worker, "worker-main.ts"]] as const) {
    const all = executorsOf(source, file);
    if (all.length === 0) findings.push(`${label}: ingen MeshToolExecutor`);
    guardKeys[label] = new Set(all.flatMap((c) => c.entries.map((e) => e.key)));
    for (const [i, c] of all.entries()) {
      const at = `${label}#${i + 1}`;
      if (c.args !== 6) findings.push(`${at}: ${c.args} argumenter (forventet 6, med turn og guards)`);
      if (c.turn === undefined || c.turn === "undefined") findings.push(`${at}: uten turn`);
      for (const bad of c.unreadable) findings.push(`${at}: vakten kan ikke lese ${bad}`);
      const keys = new Set(c.entries.map((e) => e.key));
      for (const required of ["manifest", "confirmations"]) if (!keys.has(required)) findings.push(`${at}: guards uten ${required}`);
    }
  }
  const workerOnlyJobs = executorsOf(worker, "worker-main.ts").every((c) => c.entries.some((e) => e.key === "jobContract"));
  for (const key of guardKeys["api"] ?? []) {
    if (guardKeys["worker"]?.has(key) || (GUARD_API_ONLY_EXCEPTIONS[key] !== undefined && workerOnlyJobs)) continue;
    findings.push(`guards.${key}: brukes i api, ikke i worker`);
  }
  for (const key of Object.keys(GUARD_API_ONLY_EXCEPTIONS)) {
    if (!guardKeys["api"]?.has(key) || guardKeys["worker"]?.has(key)) findings.push(`guards.${key}: foreldet unntak`);
  }
  for (const key of guardKeys["worker"] ?? []) if (!guardKeys["api"]?.has(key)) findings.push(`guards.${key}: brukes i worker, ikke i api`);
  return findings;
}

const MAIN = read("main.ts");
const WORKER = read("worker-main.ts");

describe("paritet: ToolGateway-opsjonene og MeshToolExecutor-vernene er like i api og worker", () => {
  it("ToolGateway: hver opsjon api setter, setter workeren (samme tekst), eller den står på unntakslisten med begrunnelse", () => {
    expect(gatewayFindings(MAIN, WORKER)).toEqual([]);
    expect(gatewayOf(MAIN, "main.ts")[0]!.entries.map((e) => e.key)).toContain("financeExecutionLock");
  });

  it("MeshToolExecutor: hver konstruksjon i begge røttene har turn og guards (manifest + confirmations), og guard-nøklene er like", () => {
    expect(executorFindings(MAIN, WORKER)).toEqual([]);
  });

  it("ingen annen fil i apps/api/src konstruerer ToolGateway, og MeshToolExecutor utenfor røttene er kun den navngitte gullkontrollen", () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
    const gateways: string[] = [];
    const executors: string[] = [];
    for (const path of walk(SRC)) {
      const file = relative(SRC, path);
      const source = readFileSync(path, "utf8");
      if (gatewayOf(source, file).length > 0) gateways.push(file);
      if (executorsOf(source, file).length > 0) executors.push(file);
    }
    expect(gateways.sort()).toEqual(["main.ts", "worker-main.ts"]);
    expect(executors.filter((f) => f !== "main.ts" && f !== "worker-main.ts")).toEqual(Object.keys(EXECUTOR_EXCEPTIONS));
  });
});

describe("vakten er selv prøvd: hver minnemutant MÅ felle den", () => {
  const swap = (source: string, from: string | RegExp, to: string): string => {
    const out = source.replace(from, to);
    expect(out, `mutanten traff ikke: ${String(from)}`).not.toBe(source);
    return out;
  };
  const LOCK_LINE = /\n[ \t]*\.\.\.\(restrictedContextGuard\.enabled \? \{ financeExecutionLock: FINANCE_EXECUTION_LOCK \} : \{\}\),/;
  const WIRING_LINE = /\n[ \t]*\.\.\.securityGatewayOptions\([^\n]*/;

  it("koblingen leses fra den beskyttede filen: klasse D-pipelinen og credential-bindingen", () => {
    expect(WIRING_KEYS).toEqual(["classDPipeline", "credentialBinding", "ledgerReservationBinding"]);
    expect(gatewayOf(MAIN, "main.ts")[0]!.entries.map((e) => e.key)).toEqual(expect.arrayContaining(["classDPipeline", "credentialBinding", "ledgerReservationBinding"]));
  });

  it.each<[string, (w: string) => string]>([
    ["finanslåsen fjernet i worker", (w) => swap(w, LOCK_LINE, "")],
    ["finanslåsen alltid av i worker", (w) => swap(w, "restrictedContextGuard.enabled ? { financeExecutionLock", "false ? { financeExecutionLock")],
    ["finanslåsen kun en kommentar i worker", (w) => swap(w, LOCK_LINE, "\n  // financeExecutionLock: FINANCE_EXECUTION_LOCK,")],
    ["klasse D-valget endret i worker", (w) => swap(w, "classD: authorityV2.classD", "classD: {}")],
    ["eier-tenantene i bindingen endret i worker", (w) => swap(w, "owner_tenants: ownerTenants })", "owner_tenants: [] })")],
    ["klasse D-pipelinen og credential-bindingen fjernet i worker", (w) => swap(w, WIRING_LINE, "")],
    ["klasse C-opsjonene fjernet i worker", (w) => swap(w, /\n[ \t]*\.\.\.classCWiring\.options,?/, "")]
  ])("gateway: %s", (_label, mutate) => {
    expect(gatewayFindings(MAIN, mutate(WORKER))).not.toEqual([]);
  });

  it("gateway: en ny opsjon bare i api blir et funn", () => {
    expect(gatewayFindings(swap(MAIN, "...classCWiring.options", "...classCWiring.options,\n    ny: 1"), WORKER)).toEqual(["ny: settes i api, ikke i worker"]);
  });

  it("gateway: en ny opsjon bare i worker blir et funn", () => {
    expect(gatewayFindings(MAIN, swap(WORKER, "...classCWiring.options", "...classCWiring.options,\n  ny: 1"))).toEqual(["ny: settes i worker, ikke i api"]);
  });

  it.each<[string, (a: string) => string]>([
    ["klasse D-pipelinen og credential-bindingen fjernet i api (bare worker har dem)", (a) => swap(a, WIRING_LINE, "")],
    ["klasse C-opsjonene fjernet i api (bare worker har dem)", (a) => swap(a, /\n[ \t]*\.\.\.classCWiring\.options,?/, "")]
  ])("gateway: %s", (_label, mutate) => {
    expect(gatewayFindings(mutate(MAIN), WORKER)).not.toEqual([]);
  });

  it.each<[string, (w: string) => string]>([
    ["workerens jobbexecutor uten confirmations", (w) => swap(w, "confirmations: new ConfirmationStore(pool, undefined, companyLock.promptGuard), ", "")],
    ["uten manifest", (w) => swap(w, "{ manifest: toolManifest, confirmations", "{ confirmations")],
    ["uten jobbkontrakt (union-regelen)", (w) => swap(w, ", jobContract: task.contract }", " }")],
    ["uten turn", (w) => swap(w, /createTurnContext\("background", String\(\(task\.contract\.input\.data as \{ prompt\?: unknown \}\)\["prompt"\] \?\? ""\)\),/, "undefined,")]
  ])("executor: %s", (_label, mutate) => {
    expect(executorFindings(MAIN, mutate(WORKER))).not.toEqual([]);
  });

  it("executor: unntaket for `resolveTarget` faller når workeren får en konstruksjon uten jobbkontrakt, og er foreldet når workeren får kroken eller api mister den", () => {
    expect(executorFindings(MAIN, swap(WORKER, ", jobContract: task.contract }", " }"))).toContain("guards.resolveTarget: brukes i api, ikke i worker");
    expect(executorFindings(MAIN, swap(WORKER, "{ manifest: toolManifest, confirmations", "{ resolveTarget: oppslag, manifest: toolManifest, confirmations"))).toContain("guards.resolveTarget: foreldet unntak");
    expect(executorFindings(swap(MAIN, "{ resolveTarget: resolveOwnerIntentTarget }", "{}"), WORKER)).toContain("guards.resolveTarget: foreldet unntak");
    expect(executorFindings(swap(MAIN, "{ resolveTarget: resolveOwnerIntentTarget }", "{ resolveTarget: resolveOwnerIntentTarget, ny: 1 }"), WORKER)).toEqual(["guards.ny: brukes i api, ikke i worker"]);
  });

  it("executor: en guard-nøkkel bare i worker blir et funn", () => {
    expect(executorFindings(MAIN, swap(WORKER, "{ manifest: toolManifest, confirmations", "{ ekstra: 1, manifest: toolManifest, confirmations"))).toEqual(["guards.ekstra: brukes i worker, ikke i api"]);
  });
});
