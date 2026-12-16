import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * WP-MC6a fiksrunde 1 (D12/M4 og flyttesten): en STRUKTURELL (AST) vakt for koblingen i BEGGE prosess-inngangene. Boot-smoken (`wpmc6a-boot-smoke.test.ts`) beviser api-prosessen over HTTP, men workeren har ingen HTTP-rute, så den eneste faste beskyttelsen av at
 * `worker-main.ts` faktisk gir tilkoblingsporten til `ToolGateway` er denne vakten. Uten `...connections.gateway` i opsjonene til `new ToolGateway(...)` virker alt annet (registeret, CLI-en, pollerne), men INGEN org-revoke stopper et kall i den prosessen.
 *
 * Det vakten krever i hver inngang (`apps/api/src/main.ts` = «api», `apps/api/src/worker-main.ts` = «worker»):
 *  1. `const connections = await connectionsOrExit(<pool>, "<prosess>", ...)`: variabelen heter `connections` og prosesstypen stemmer med filen,
 *  2. HVER `new ToolGateway(...)` får `...connections.gateway` som et spredt element i det siste argumentet (opsjonsobjektet): en kommentar, et annet navn eller et annet objekt teller ikke (AST, ikke tekstsøk),
 *  3. `connections.attachCaches(standardProcessCaches({ health: <gateway-variabelen>.health ... }))` kalles ETTER konstruksjonen av gatewayen (cachene det invalideres mot er prosessens EGNE),
 *  4. `connections.start()` kalles ETTER `attachCaches` (pollerne kjører i prosessen).
 * `main.ts` gir i tillegg EV-17-kilden (`connections.connectionStatus`) til tjenestene som bruker den. Vakten er selv prøvd mot ni minnemutanter (under): hver av dem MÅ felle den. KJENT GRENSE: vakten beviser formen i kildekoden, ikke at en kjørende worker faktisk nekter et kall
 * (det beviser flyttesten mot en `ToolGateway` bygd av samme `...runtime.gateway` og boot-smoken for api); en ny `ToolGateway` i en tredje fil oppdages ikke.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

interface EntryWiring {
  /** Prosesstypen i `connectionsOrExit(<pool>, "<kind>", ...)` bundet til en variabel som heter `connections` (`null`: finnes ikke). */
  readonly kind: string | null;
  /** Antall `new ToolGateway(...)` i filen. */
  readonly gateways: number;
  /** Opsjonsobjektet (siste argument) til HVER `new ToolGateway` har et spredt `...connections.gateway` (og det finnes minst én). */
  readonly spreadInEveryGateway: boolean;
  /** `connections.attachCaches(standardProcessCaches({ health: <gateway-variabelen>.health }))` etter konstruksjonen. */
  readonly cachesAttached: boolean;
  /** `connections.start()` etter `attachCaches`. */
  readonly started: boolean;
  /** `connections.connectionStatus` er brukt (EV-17-kilden). */
  readonly usesConnectionStatus: boolean;
}

const unwrap = (node: ts.Expression): ts.Expression => {
  let cur = node;
  while (ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
  return cur;
};
const isConnectionsMember = (node: ts.Node, member: string): boolean =>
  ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "connections" && node.name.text === member;

function entryWiring(file: string, text: string): EntryWiring {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let kind: string | null = null;
  let usesConnectionStatus = false;
  const gateways: Array<{ options: ts.ObjectLiteralExpression | null; end: number; variable: string | null }> = [];
  const attaches: Array<{ pos: number; healthOwner: string | null }> = [];
  const starts: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "connections" && node.initializer !== undefined) {
      const init = unwrap(node.initializer);
      if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "connectionsOrExit") {
        const arg = init.arguments[1];
        if (arg !== undefined && ts.isStringLiteralLike(arg)) kind = arg.text;
      }
    }
    if (isConnectionsMember(node, "connectionStatus")) usesConnectionStatus = true;
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "ToolGateway") {
      const args = node.arguments ?? [];
      const last = args[args.length - 1];
      gateways.push({
        options: last !== undefined && ts.isObjectLiteralExpression(last) ? last : null, end: node.getEnd(),
        variable: ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : null
      });
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && isConnectionsMember(node.expression, node.expression.name.text)) {
      const member = node.expression.name.text;
      if (member === "start" && node.arguments.length === 0) starts.push(node.getStart(sf));
      if (member === "attachCaches") {
        const first = node.arguments[0] !== undefined ? unwrap(node.arguments[0]) : undefined;
        let healthOwner: string | null = null;
        if (first !== undefined && ts.isCallExpression(first) && ts.isIdentifier(first.expression) && first.expression.text === "standardProcessCaches") {
          const parts = first.arguments[0];
          if (parts !== undefined && ts.isObjectLiteralExpression(parts)) {
            for (const p of parts.properties) {
              if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "health" && ts.isPropertyAccessExpression(p.initializer) && p.initializer.name.text === "health" && ts.isIdentifier(p.initializer.expression)) {
                healthOwner = p.initializer.expression.text;
              }
            }
          }
        }
        attaches.push({ pos: node.getStart(sf), healthOwner });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const spreadsGateway = (options: ts.ObjectLiteralExpression | null): boolean =>
    options !== null && options.properties.some((p) => ts.isSpreadAssignment(p) && isConnectionsMember(unwrap(p.expression), "gateway"));
  const first = gateways[0];
  const cachesAttached = first !== undefined && attaches.some((a) => a.pos > first.end && a.healthOwner !== null && a.healthOwner === first.variable);
  const firstAttach = attaches.filter((a) => first !== undefined && a.pos > first.end && a.healthOwner === first.variable).map((a) => a.pos).sort((a, b) => a - b)[0];
  return {
    kind, gateways: gateways.length, spreadInEveryGateway: gateways.length > 0 && gateways.every((g) => spreadsGateway(g.options)), cachesAttached,
    started: firstAttach !== undefined && starts.some((s) => s > firstAttach), usesConnectionStatus
  };
}

const read = (name: string): string => readFileSync(join(SRC, name), "utf8");
/** Bytter ut NØYAKTIG ett treff (avviser ellers: en mutant som ikke traff er en feil i testen, ikke et bevis). */
function once(text: string, needle: string, replacement: string): string {
  const parts = text.split(needle);
  if (parts.length !== 2) throw new Error(`mutantens utgangspunkt forekommer ${parts.length - 1} ganger (må være 1): ${needle.slice(0, 60)}`);
  return `${parts[0]}${replacement}${parts[1]}`;
}

const ENTRIES = [
  { file: "main.ts", kind: "api", status: true },
  { file: "worker-main.ts", kind: "worker", status: false }
] as const;

describe("kildekoden: begge inngangene gir tilkoblingsporten til ToolGateway og kobler cacher og pollere (AST)", () => {
  for (const entry of ENTRIES) {
    it(`${entry.file}: connectionsOrExit(pool, "${entry.kind}") -> ...connections.gateway i new ToolGateway -> attachCaches(<gateway>.health) -> start()`, () => {
      const wiring = entryWiring(entry.file, read(entry.file));
      expect(wiring).toEqual({ kind: entry.kind, gateways: 1, spreadInEveryGateway: true, cachesAttached: true, started: true, usesConnectionStatus: entry.status });
    });
  }
});

describe("vakten er prøvd: hver minnemutant av de ekte filene feller den", () => {
  const SPREAD = "...connections.gateway,";
  const ATTACH = "connections.attachCaches(standardProcessCaches({ health: toolGateway.health, github: githubAuth.app }));";
  const START = "connections.start();";
  for (const entry of ENTRIES) {
    const text = read(entry.file);
    const base = entryWiring(entry.file, text);
    const mutants: Array<[string, string, Partial<typeof base>]> = [
      ["spredningen er fjernet (M4 W-07/W-08)", once(text, SPREAD, ""), { spreadInEveryGateway: false }],
      ["spredningen er kommentert ut", once(text, SPREAD, `// ${SPREAD}`), { spreadInEveryGateway: false }],
      ["feil navn (connection i stedet for connections)", once(text, SPREAD, "...connection.gateway,"), { spreadInEveryGateway: false }],
      ["en annen kjøretids gateway spres i stedet", once(text, SPREAD, "...vaultV2.gateway,"), { spreadInEveryGateway: false }],
      ["attachCaches er fjernet (W-11)", once(text, ATTACH, ""), { cachesAttached: false, started: false }],
      ["attachCaches får et annet kart enn gatewayens health", once(text, ATTACH, "connections.attachCaches(standardProcessCaches({ health: new Map<string, never>(), github: githubAuth.app }));"), { cachesAttached: false, started: false }],
      ["start er fjernet (W-09/W-12)", once(text, START, ""), { started: false }],
      ["start kommer FØR attachCaches", once(once(text, START, ""), ATTACH, `${START}\n${ATTACH}`), { started: false }],
      ["en andre ToolGateway uten spredningen", `${text}\nconst second = new ToolGateway(pool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true } });\n`, { gateways: 2, spreadInEveryGateway: false }]
    ];
    for (const [name, mutated, expected] of mutants) {
      it(`${entry.file}: ${name}`, () => {
        const wiring = entryWiring(entry.file, mutated);
        expect(wiring).not.toEqual(base);
        expect(wiring).toMatchObject(expected);
      });
    }
    it(`${entry.file}: feil prosesstype (${entry.kind === "api" ? "worker" : "api"}) endrer kind`, () => {
      const other = entry.kind === "api" ? "worker" : "api";
      const mutated = once(text, `connectionsOrExit(pool, "${entry.kind}", process.env)`, `connectionsOrExit(pool, "${other}", process.env)`);
      expect(entryWiring(entry.file, mutated).kind).toBe(other);
    });
  }
});
