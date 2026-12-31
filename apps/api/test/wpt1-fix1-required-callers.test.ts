import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { ToolGateway } from "@jarvis/tool-gateway";
import { describe, expect, it } from "vitest";
import { conditionalDefinitionsStamped, productionDefinitions } from "./support/wpt1-production-definitions.ts";

/**
 * WP-T1 fiks-1 (A-M1) + WP-HARD1 (DA-2): VAKTEN mot kallere som kaller en `required`-handling UTEN idempotensnøkkel. Med `JARVIS_TOOL_REQUEST_DIGEST=enforce` avvises et slikt kall (`idempotency_key_required`) uten spor hos en kaller som ikke leser resultatet:
 * `sendTelegram` (kommandosvar og bakgrunnsjobb-varsler til eieren) falt slik bort i stillhet. Her skannes ALL produksjonskode (`apps/*`, `modules/*`, `packages/*`: `src` OG `scripts` (manuelle vertsskript), ikke `test`) med TypeScript-parseren:
 *  - `<mottaker>.execute({ tool_id, action, ... })` med BOKSTAVELIG handling (både `tool_id` og `action` er tekstliteraler) uten en nøkkel som er GARANTERT en streng: handlingens modus i produksjonsregisteret skal IKKE være `required`.
 *  - Hva som regnes som en garantert nøkkel (DA-2): en tekstliteral, en mal-streng, en konkatenering med en tekstliteral, eller `x ?? "…"`/`x || "…"`/betinget uttrykk der ALLE grener er slike. `idempotency_key: undefined|null|void 0` er ingen nøkkel. En
 *    identifikator, egenskap eller funksjonskall (`opts.idempotency_key`, `computeNotifyKey(…)`) kan være `undefined` for typesystemet og må stå i `REVIEWED_KEY_EXPRESSIONS` (med begrunnelse og antall). En valgfri nøkkel-spread
 *    (`...(key ? { idempotency_key: key } : {})`) er ALDRI en garantert nøkkel og må stå i `REVIEWED_OPTIONAL_KEY_SPREADS`.
 *  - DYNAMISK kall (verktøy/handling fra en variabel, eller et objekt med spread uten nøkkel): må stå i `REVIEWED_DYNAMIC` med begrunnelse (`keyed`/`read_only`/`caller_checked`/`no_required_in_namespace`).
 *  - `.execute(<noe som ikke er et objektliteral>)` (variabel, funksjonskall, spread) skjuler forespørselen for skanneren: må stå i `REVIEWED_NONLITERAL`. Kall med to eller flere argumenter er ikke `ToolGateway.execute` (signaturen har ÉN parameter, festet under)
 *    og hører til `ToolExecutor.execute(call, ctx)` (modellens verktøykall) eller `CommsFunnel.execute(ctx, …)`.
 *  - ALIAS: `.execute` som IKKE er kalleren selv (`const run = gw.execute`, `gw.execute.bind(gw)`, `.call`/`.apply`, `Reflect.apply(gw.execute, …)`), destrukturering `{ execute }` og `gw["execute"]` skjuler mottaker og argument: forbudt uten unntak (listen er tom).
 *  - HJELPERE som tar verktøy og handling som argumenter (`requireData`, `read`, `this.call`) skannes på samme måte som bokstavelige kall.
 * Vakten har POSITIVE KONTROLLER (siste `describe`): hver evasjonsform (A sine E1-E5 m.fl.) kjøres gjennom samme skanner og felles vurdering og MÅ felle den.
 * En NY kaller (eller en ny `required`-handling som en eksisterende dynamisk kaller kan nå) feller testen til den er gjennomgått.
 * Ikke dekket (PARTIAL, se runbook WPT1 §13): en identifikator-nøkkel er gjennomgått for hånd (skanneren kjører ikke typesjekkeren), og et kall som går gjennom en helt annen mekanisme enn `.execute` (f.eks. `eval`) er utenfor syntaksvakten.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", "test", "coverage", ".turbo"]);

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
    }
  };
  for (const group of ["apps", "modules", "packages"]) {
    for (const pkg of readdirSync(join(ROOT, group))) {
      // DA-2: også de manuelle vertsskriptene (`scripts/`): de kjører mot ekte leverandører og skal bære nøkler som produksjonskoden.
      for (const sub of ["src", "scripts"]) {
        const dir = join(ROOT, group, pkg, sub);
        try { if (statSync(dir).isDirectory()) walk(dir); } catch { /* pakken har ingen mappe med dette navnet */ }
      }
    }
  }
  return out;
}

/** Hjelpere som tar (verktøy, handling) som argumenter og kaller gatewayen: navn -> argumentposisjoner. `tool: "<literal>"` = verktøyet er fast i hjelperen. */
const HELPERS: Array<{ file: string; name: string; toolArg?: number; tool?: string; actionArg: number }> = [
  { file: "modules/executive/src/service.ts", name: "requireData", toolArg: 2, actionArg: 3 },
  { file: "modules/incidents/src/cloudflare-recovery.ts", name: "read", tool: "cloudflare", actionArg: 1 },
  { file: "modules/knowledge/src/drive-source.ts", name: "call", toolArg: 0, actionArg: 1 }
];

/** Nøkkelens form: `safe` = alltid en streng; `expr` = identifikator/egenskap/kall (kan være `undefined` for typen); `absent` = `undefined`/`null`/`void 0`; `none` = ingen `idempotency_key`-egenskap. */
type KeyShape = "safe" | "expr" | "absent" | "none";
interface Site {
  file: string; line: number; tool: string; action: string; dynamic: boolean; via: string;
  keyShape: KeyShape; keyText: string;
  /** Teksten til en valgfri nøkkel-spread (`...(c ? { idempotency_key: k } : {})`), ellers `undefined`. */
  optionalKeySpread: string | undefined;
}
interface NonLiteral { file: string; line: number; text: string }
interface Alias { file: string; line: number; kind: string; text: string }
interface Scan { sites: Site[]; nonLiterals: NonLiteral[]; aliases: Alias[]; otherArity: number }

const literal = (node: ts.Node | undefined): string | undefined => (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined);

/**
 * Er uttrykket ALLTID en nøkkelstreng (aldri `undefined`/`null`, aldri bare teksten «undefined») uten typesjekker? Ikke-tom tekstliteral, mal-streng MED litteral tekst, konkatenering med en slik side, og `??`/`||`/betinget der alle utfall er slike.
 * Review A (L3): `${maybe}`, `${o?.key}`, `'' + maybe` og `maybe + ''` er strenger, men teksten «undefined» når verdien mangler (alle kall uten verdi deler dermed nøkkelen), så de regnes IKKE som garantert nøkkel (gjennomgang kreves).
 */
function alwaysString(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return alwaysString(node.expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text.length > 0;
  if (ts.isTemplateExpression(node)) return node.head.text.length > 0 || node.templateSpans.some((span) => span.literal.text.length > 0);
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) return alwaysString(node.left) || alwaysString(node.right);
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return alwaysString(node.right);
    return false;
  }
  if (ts.isConditionalExpression(node)) return alwaysString(node.whenTrue) && alwaysString(node.whenFalse);
  return false;
}

const isAbsentValue = (node: ts.Expression): boolean => {
  const inner = ts.isParenthesizedExpression(node) ? node.expression : node;
  return (ts.isIdentifier(inner) && inner.text === "undefined") || inner.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(inner);
};

const propName = (p: ts.ObjectLiteralElementLike, sf: ts.SourceFile): string => (p.name === undefined ? "?" : ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(sf));

/** Skanner ÉN kildetekst. Ren funksjon (brukes både mot hele treet og mot positive kontroller). */
function scanSource(file: string, text: string): Scan {
  const out: Scan = { sites: [], nonLiterals: [], aliases: [], otherArity: 0 };
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const flat = (node: ts.Node): string => node.getText(sf).replace(/\s+/g, " ").slice(0, 240);
  const visit = (node: ts.Node): void => {
    // ALIAS: `.execute` som ikke er kalleren selv (bind/call/apply, tilordning, argument), destrukturering og `["execute"]`.
    if (ts.isPropertyAccessExpression(node) && node.name.text === "execute" && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
      out.aliases.push({ file, line: lineOf(node), kind: ts.isPropertyAccessExpression(node.parent) && ["bind", "call", "apply"].includes(node.parent.name.text) ? "bind_call_apply" : "reference", text: flat(node.parent) });
    }
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(sf) === "execute") out.aliases.push({ file, line: lineOf(node), kind: "destructuring", text: flat(node.parent.parent) });
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "execute") out.aliases.push({ file, line: lineOf(node), kind: "element_access", text: flat(node.parent) });

    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const first = node.arguments[0];
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "execute") {
        if (first !== undefined && ts.isObjectLiteralExpression(first)) {
          const props = new Map<string, ts.Expression>();
          let spread = false; let optionalKeySpread: string | undefined;
          for (const p of first.properties) {
            if (ts.isSpreadAssignment(p)) {
              spread = true;
              if (p.expression.getText(sf).includes("idempotency_key")) optionalKeySpread = flat(p.expression);
              continue;
            }
            props.set(propName(p, sf), ts.isPropertyAssignment(p) ? p.initializer : (p.name as ts.Identifier));
          }
          if (props.has("tool_id") || spread) {
            const tool = literal(props.get("tool_id")); const action = literal(props.get("action"));
            const key = props.get("idempotency_key");
            const keyShape: KeyShape = key === undefined ? "none" : isAbsentValue(key) ? "absent" : alwaysString(key) ? "safe" : "expr";
            out.sites.push({
              file, line: lineOf(node), tool: tool ?? `<${props.get("tool_id")?.getText(sf) ?? "none"}>`, action: action ?? `<${props.get("action")?.getText(sf) ?? "none"}>`,
              dynamic: tool === undefined || action === undefined, keyShape, keyText: key === undefined ? "" : flat(key), optionalKeySpread, via: "execute"
            });
          }
        } else if (node.arguments.length === 1) {
          out.nonLiterals.push({ file, line: lineOf(node), text: flat(node) });
        } else if (node.arguments.slice(1).some(isAbsentValue)) {
          // `(gw as any).execute(req, undefined)`: et tomt andreargument er ikke `ToolExecutor.execute(call, ctx)`/`CommsFunnel.execute(ctx, …)` (der er ctx alltid et objekt), men en måte å slippe unna ÉN-argument-regelen på (review A, L3)
          out.nonLiterals.push({ file, line: lineOf(node), text: flat(node) });
        } else {
          out.otherArity += 1; // `ToolExecutor.execute(call, ctx)` / `CommsFunnel.execute(ctx, …)`: ikke `ToolGateway.execute` (signaturen har ÉN parameter, festet i testen)
        }
      }
      const helper = HELPERS.find((h) => h.file === file && ((ts.isIdentifier(callee) && callee.text === h.name) || (ts.isPropertyAccessExpression(callee) && callee.name.text === h.name && callee.expression.kind === ts.SyntaxKind.ThisKeyword)));
      if (helper !== undefined) {
        const tool = helper.tool ?? literal(node.arguments[helper.toolArg ?? -1]); const action = literal(node.arguments[helper.actionArg]);
        out.sites.push({
          file, line: lineOf(node), tool: tool ?? `<${node.arguments[helper.toolArg ?? -1]?.getText(sf) ?? "none"}>`, action: action ?? `<${node.arguments[helper.actionArg]?.getText(sf) ?? "none"}>`,
          dynamic: tool === undefined || action === undefined, keyShape: "none", keyText: "", optionalKeySpread: undefined, via: helper.name
        });
      }
      // `Reflect.apply(gw.execute, …)` fanges allerede av «referanse»-regelen over (argumentet `gw.execute` er ikke kalleren).
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function scanAll(): Scan {
  const all: Scan = { sites: [], nonLiterals: [], aliases: [], otherArity: 0 };
  for (const path of sourceFiles()) {
    const file = relative(ROOT, path).split("\\").join("/");
    const text = readFileSync(path, "utf8");
    if (!/\bexecute\b/.test(text) && !HELPERS.some((h) => h.file === file)) continue;
    const one = scanSource(file, text);
    all.sites.push(...one.sites); all.nonLiterals.push(...one.nonLiterals); all.aliases.push(...one.aliases); all.otherArity += one.otherArity;
  }
  return all;
}

const defs = [...productionDefinitions(), ...conditionalDefinitionsStamped()];
const modeOf = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, String(d.idempotency)]));
const classOf = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, d.capability_class]));
const requiredIn = (tool: string): string[] => defs.filter((d) => d.tool_id === tool && d.idempotency === "required").map((d) => d.action);

type Guarantee = "read_only" | "caller_checked" | "no_required_in_namespace";
interface ReviewedDynamic { file: string; tool: string; action: string; count: number; guarantee: Guarantee; why: string }
/** `expr`-nøkkel: identifikator/egenskap/kall som typen sier er en ikke-valgfri `string`. Nøkkel = fil + uttrykkets tekst. */
interface ReviewedKeyExpression { file: string; expr: string; count: number; why: string }
/** Valgfri nøkkel-spread: hvorfor et kall uten nøkkel her ikke kan miste et `required`-kall i stillhet. */
interface ReviewedOptionalKeySpread { file: string; spread: string; count: number; guarantee: "mutate_gated" | "result_surfaced"; why: string }
interface ReviewedNonLiteral { file: string; text: string; count: number; why: string }
interface Reviewed { dynamic: ReviewedDynamic[]; keyExpressions: ReviewedKeyExpression[]; optionalKeySpreads: ReviewedOptionalKeySpread[]; nonLiteral: ReviewedNonLiteral[] }

/**
 * DYNAMISKE kallere UTEN nøkkel (gjennomgått 2026-12-01). `count` = antall steder i filen med akkurat denne formen; `why` sier HVORFOR et kall uten nøkkel aldri kan treffe en `required`-handling.
 * Dynamiske kall som bærer en GARANTERT nøkkel (tekst/mal/konkatenering, se over) er trygge per konstruksjon og står ikke her (mesh-bridge, vekst-utføreren, skymål-utføreren, comms, situasjonsmotoren m.fl. står i `REVIEWED_KEY_EXPRESSIONS`).
 */
const REVIEWED_DYNAMIC: ReviewedDynamic[] = [
  { file: "apps/api/src/finance-actions.ts", tool: "<request.spec.tool_id>", action: "<request.spec.checkAction>", count: 1, guarantee: "read_only", why: "forhåndssjekken (`check_submit_*`) er klasse A (ren lesing); selve betalingen går via en egen vei med nøkkel" },
  { file: "apps/api/src/main.ts", tool: "<none>", action: "<none>", count: 1, guarantee: "caller_checked", why: "klasse D-varslerens `execute: (req) => ...` videresender forespørselen fra `class-d-pipeline.ts`, som ALLTID setter `idempotency_key` (kallet der er skannet som bokstavelig og nøklet)" },
  { file: "apps/api/src/worker-main.ts", tool: "<none>", action: "<none>", count: 1, guarantee: "caller_checked", why: "samme klasse D-varsler som i main.ts (worker-prosessen)" },
  { file: "apps/api/src/personal-routes.ts", tool: "<target.entry.toolId>", action: "<target.entry.readAction>", count: 1, guarantee: "read_only", why: "kun `readAction` (klasse A-lesing av tilstand) i den personlige handlingsveien" },
  { file: "apps/api/src/server.ts", tool: "executive", action: "<action>", count: 4, guarantee: "no_required_in_namespace", why: "eierens kontrollruter (`/executive/*`): ingen executive-handling er `required`" },
  { file: "apps/api/src/server.ts", tool: "owner_controls", action: "<action>", count: 1, guarantee: "no_required_in_namespace", why: "eierruten for tilkoblinger: ingen owner_controls-handling er `required` (`set_connector_credential` er `optional`, se runbook 4.3)" },
  { file: "apps/api/src/server.ts", tool: "memory", action: "<action>", count: 1, guarantee: "no_required_in_namespace", why: "godkjenn/avvis minneforslag: ingen memory-handling er `required`" },
  { file: "apps/api/src/server.ts", tool: "governance", action: "<action>", count: 2, guarantee: "no_required_in_namespace", why: "styringsrutene: ingen governance-handling er `required`" },
  { file: "apps/api/src/server.ts", tool: "run_rate", action: "<action>", count: 1, guarantee: "no_required_in_namespace", why: "`/runrate/query|maintenance` (WP-SECFIX25: ingen tilfeldig nøkkel per forespørsel, gatewayen reserverer selv sporet): ingen run_rate-handling er `required`" },
  { file: "apps/api/src/server.ts", tool: "eval_lab", action: "<action>", count: 1, guarantee: "no_required_in_namespace", why: "eierens eval-ruter (`/evals/query|mutate`, WP-EV4): ingen eval_lab-handling er `required` (Jarvis-eid tilstand; tjenesten dedupliserer selv)" },
  { file: "apps/api/src/server.ts", tool: "<provider>", action: "<action>", count: 1, guarantee: "read_only", why: "`/infra/cloud/read`: avviser alt som ikke er klasse A (`cloud_read_not_a_read_action`) før kallet" },
  { file: "apps/api/src/server.ts", tool: "<entry.spec.toolId>", action: "<entry.op.action>", count: 1, guarantee: "read_only", why: "`/growth/read`: avviser alt som ikke er klasse A (`entry.op.risk !== \"A\"`) før kallet" },
  { file: "modules/executive/src/service.ts", tool: "<toolId>", action: "<action>", count: 1, guarantee: "read_only", why: "`requireData` brukes kun til lesinger (bokstavelige kallere skannes som hjelper og skal være klasse A)" },
  { file: "modules/incidents/src/cloudflare-recovery.ts", tool: "cloudflare", action: "<action>", count: 1, guarantee: "read_only", why: "`read()` er kun lesing (bokstavelige kallere skannes som hjelper og skal være klasse A); `write()` bærer nøkkelen" },
  { file: "modules/growth/scripts/google-ads-live.ts", tool: "googleads", action: "<action>", count: 1, guarantee: "no_required_in_namespace", why: "vertsskriptet kaller kun de fire D-83-handlingene (`ALLOWED_GOOGLE_ADS_ACTIONS`, kildevakt i `google-ads-live-lib.test.ts` §H); ingen googleads-handling er `required`" },
  { file: "modules/knowledge/src/drive-source.ts", tool: "<toolId>", action: "<action>", count: 1, guarantee: "read_only", why: "kunnskapskilden leser kun (list/les); bokstavelige kallere skannes som hjelper og skal være klasse A" },
  { file: "modules/owner-controls/src/transport.ts", tool: "<definition.live_test.tool_id>", action: "<definition.live_test.action>", count: 1, guarantee: "read_only", why: "tilkoblingstesten kjører kun `live_test`-handlingen (klasse A, lesing)" },
  { file: "modules/tool-gateway/src/connector-health-sweep.ts", tool: "<def.live_test.tool_id>", action: "<def.live_test.action>", count: 1, guarantee: "read_only", why: "helsesveipet kjører kun `live_test` (klasse A)" },
  { file: "modules/tool-gateway/src/personal/action-reconcile.ts", tool: "<domain.toolId>", action: "<domain.readAction>", count: 1, guarantee: "read_only", why: "avstemmingen bruker kun `readAction` (klasse A)" }
];

/**
 * `expr`-nøkler (WP-HARD1, DA-2): identifikator/egenskap/funksjonskall der typen er en IKKE-VALGFRI `string` (gjennomgått 2026-12-01 mot deklarasjonene). `count` = antall kall i filen med akkurat dette uttrykket.
 * En ny `expr`-nøkkel feller vakten til den er gjennomgått: en nøkkel som kan være `undefined` (valgfri parameter, `Partial<…>`, `?:`) skal IKKE inn her, men gjøres til en garantert streng (eller listes som valgfri spread med garanti).
 */
const REVIEWED_KEY_EXPRESSIONS: ReviewedKeyExpression[] = [
  { file: "apps/api/src/follow-up-push.ts", expr: "opts.idempotency_key", count: 1, why: "`notify(text, opts: { idempotency_key: string })`: påkrevd streng" },
  { file: "modules/growth/src/write/executor.ts", expr: "input.idempotency_key", count: 1, why: "`idempotency_key: string` i inndatatypen, og `typeof !== \"string\" || !KEY.test(...)` kaster før kallet (linje ~92)" },
  { file: "modules/incidents/src/cloud-execution.ts", expr: "input.idempotency_key", count: 1, why: "`idempotency_key: string` i inndatatypen (påkrevd)" },
  { file: "modules/incidents/src/infra-execution.ts", expr: "input.idempotency_key", count: 1, why: "`idempotency_key: string` i `ExecuteInfraMutationInput` (påkrevd)" },
  { file: "modules/tool-gateway/src/mesh-bridge.ts", expr: "ctx.idempotency_key", count: 1, why: "`ctx: { tenant_id; session_id?; task_id?; idempotency_key: string }`: påkrevd streng (modellens verktøykall får nøkkelen fra `toolCallIdempotencyKey`)" },
  { file: "modules/tool-gateway/src/personal/action-executor.ts", expr: "input.idempotency_key", count: 1, why: "`idempotency_key: string` i inndatatypen, og `typeof !== \"string\" || !KEY.test(...)` kaster før kallet (linje ~123)" },
  { file: "modules/situations/src/service.ts", expr: "notifyKey", count: 1, why: "`const notifyKey = computeNotifyKey(...)`: funksjonen er typet `: string`" },
  { file: "modules/situations/src/service.ts", expr: "finalIdempotencyKey", count: 1, why: "`const finalIdempotencyKey = `situation:${situationId}:${callerKey}``: mal-streng" },
  { file: "modules/situations/src/service.ts", expr: "computeNotifyKey(finalIdempotencyKey, situationId, claimOutcome.notifyMessage)", count: 1, why: "`computeNotifyKey(...): string` (mal-streng av fingeravtrykk)" },
  { file: "modules/situations/src/service.ts", expr: "key", count: 1, why: "`const key = computeInformNotifyKey(...)` (bakgrunnsavstemmingen av informasjonsmeldinger): deterministisk streng" },
  { file: "modules/situations/src/morning-summary.ts", expr: "key", count: 1, why: "`const key = morningSummaryKey(...)`: funksjonen er typet `: string` (mal-streng)" },
  { file: "modules/support/src/email-ingress.ts", expr: "replySendIdempotencyKey(ticket.ticket_id, input.idempotency_key)", count: 1, why: "`replySendIdempotencyKey(...): string`; `input.idempotency_key: string` er påkrevd i inndatatypen" },
  { file: "modules/knowledge/scripts/ua2-p1a-live.ts", expr: "idemKey", count: 2, why: "vertsskript: `const idemKey = `p1a-live-idem-${runId}``: mal-streng" }
];

/**
 * VALGFRIE nøkkel-spreads: nøkkelen er med bare når en betingelse holder. `mutate_gated`: betingelsen er «handlingen muterer», så en `required`-handling får ALLTID nøkkel. `result_surfaced`: nøkkelen kommer fra eierens egen forespørsel
 * og gatewayens avvisning (`idempotency_key_required`) returneres til eieren (aldri en kaller som kaster svaret) - A-M1-feilmodusen (stille bortfall) er der IKKE.
 */
const REVIEWED_OPTIONAL_KEY_SPREADS: ReviewedOptionalKeySpread[] = [
  { file: "apps/api/src/server.ts", spread: "(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {})", count: 1, guarantee: "result_surfaced", why: "`/growth/experiments`: eierens nøkkel (`fieldOptionalString`); en `required`-handling uten nøkkel avvises i enforce, og avvisningsgrunnen returneres i svaret (`ok: false, reason`)" },
  { file: "modules/comms/src/owner-actions.ts", spread: "(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {})", count: 1, guarantee: "result_surfaced", why: "`executeOwnerAction`: eierens nøkkel (valgfri); `result.reason` returneres til eier-ruten (`{ ok: false, status: \"failed\", reason }`), aldri svelget" },
  { file: "modules/telephony/src/owner-actions.ts", spread: "(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {})", count: 1, guarantee: "result_surfaced", why: "`executeTelephonyOwnerAction` (WP-JX5a): eierens nøkkel; `enqueue_call`/`place_call` krever den før kallet (`idempotency_key_required`), og `result.reason` returneres til eier-ruten (`{ ok: false, status: \"failed\", reason }`), aldri svelget" }
];

/** `.execute(<ikke objektliteral>)` med ÉN parameter: forespørselen bygges andre steder og er ikke synlig for skanneren. */
const REVIEWED_NONLITERAL: ReviewedNonLiteral[] = [
  { file: "modules/situations/scripts/ua10-p1-situation-sweep-live.ts", text: "super.execute(request)", count: 1, why: "diagnostisk `ObservingGateway extends ToolGateway`: `override execute(request)` videresender kallerens forespørsel UENDRET til superklassen (ingen ny forespørsel, ingen nøkkel fjernet)" },
  { file: "modules/connector-sdk/src/contract/real-transport.ts", text: "gateway.execute(exec)", count: 1, why: "`real_transport`-broen (testrigg, bare via `@jarvis/connector-sdk/testing`): `exec` bygges rett over fra kittets forespørsel og bærer `idempotency_key` uendret (utelatt når kittet utelater den, så gatewayens nøkkelkrav prøves), og hver avvisning returneres til kittet som `{ ok: false, error }`, aldri svelget" }
];

const REVIEWED: Reviewed = { dynamic: REVIEWED_DYNAMIC, keyExpressions: REVIEWED_KEY_EXPRESSIONS, optionalKeySpreads: REVIEWED_OPTIONAL_KEY_SPREADS, nonLiteral: REVIEWED_NONLITERAL };
const NO_REVIEW: Reviewed = { dynamic: [], keyExpressions: [], optionalKeySpreads: [], nonLiteral: [] };

const keyOf = (s: { file: string; tool: string; action: string }): string => `${s.file}|${s.tool}|${s.action}`;
const countBy = <T,>(items: T[], keyFn: (item: T) => string): Map<string, number> => { const m = new Map<string, number>(); for (const i of items) m.set(keyFn(i), (m.get(keyFn(i)) ?? 0) + 1); return m; };
/** Sammenligner funnet (nøkkel -> antall) mot gjennomgått (nøkkel -> antall): ugjennomgått (finnes, men ikke i listen eller feil antall) og døde oppføringer (står i listen, finnes ikke). */
function diffCounts(found: Map<string, number>, reviewed: Map<string, number>): { unreviewed: string[]; dead: string[] } {
  return {
    unreviewed: [...found].filter(([k, n]) => reviewed.get(k) !== n).map(([k, n]) => `${k} x${n}`),
    dead: [...reviewed].filter(([k]) => !found.has(k)).map(([k]) => k)
  };
}

interface Problems {
  /** Bokstavelig `required`-kall uten garantert nøkkel (ingen nøkkel, `undefined`/`null`, eller en valgfri spread uten gjennomgang). */
  requiredWithoutKey: string[];
  unknownAction: string[];
  dynamic: { unreviewed: string[]; dead: string[] };
  keyExpressions: { unreviewed: string[]; dead: string[] };
  optionalSpreads: { unreviewed: string[]; dead: string[] };
  nonLiteral: { unreviewed: string[]; dead: string[] };
  aliases: string[];
}

/** FELLES vurdering for hele treet og for de positive kontrollene (samme kode, ulik `reviewed`). */
function problemsOf(scan: Scan, reviewed: Reviewed): Problems {
  const reviewedKeyExpr = new Set(reviewed.keyExpressions.map((r) => `${r.file}|${r.expr}`));
  const reviewedSpread = new Set(reviewed.optionalKeySpreads.map((r) => `${r.file}|${r.spread}`));
  // Et kall er «nøklet» når nøkkelen er en garantert streng, eller en gjennomgått `expr`, eller (uten egen nøkkel) har en gjennomgått valgfri spread.
  const keyed = (s: Site): boolean =>
    s.keyShape === "safe" || (s.keyShape === "expr" && reviewedKeyExpr.has(`${s.file}|${s.keyText}`)) || (s.keyShape === "none" && s.optionalKeySpread !== undefined && reviewedSpread.has(`${s.file}|${s.optionalKeySpread}`));
  const literalSites = scan.sites.filter((s) => !s.dynamic);
  const exprSites = scan.sites.filter((s) => s.keyShape === "expr");
  const spreadSites = scan.sites.filter((s) => s.optionalKeySpread !== undefined);
  return {
    requiredWithoutKey: literalSites.filter((s) => !keyed(s) && s.keyShape !== "expr" && s.optionalKeySpread === undefined).filter((s) => modeOf.get(`${s.tool}.${s.action}`) === "required").map((s) => `${s.file}:${s.line} ${s.tool}.${s.action} (${s.via}; nøkkel: ${s.keyShape})`),
    unknownAction: literalSites.filter((s) => !keyed(s)).filter((s) => !modeOf.has(`${s.tool}.${s.action}`)).map((s) => `${s.file}:${s.line} ${s.tool}.${s.action}`),
    dynamic: diffCounts(countBy(scan.sites.filter((s) => s.dynamic && !keyed(s) && s.keyShape !== "expr" && s.optionalKeySpread === undefined), keyOf), new Map(reviewed.dynamic.map((r) => [keyOf(r), r.count]))),
    keyExpressions: diffCounts(countBy(exprSites, (s) => `${s.file}|${s.keyText}`), new Map(reviewed.keyExpressions.map((r) => [`${r.file}|${r.expr}`, r.count]))),
    optionalSpreads: diffCounts(countBy(spreadSites, (s) => `${s.file}|${s.optionalKeySpread}`), new Map(reviewed.optionalKeySpreads.map((r) => [`${r.file}|${r.spread}`, r.count]))),
    nonLiteral: diffCounts(countBy(scan.nonLiterals, (n) => `${n.file}|${n.text}`), new Map(reviewed.nonLiteral.map((r) => [`${r.file}|${r.text}`, r.count]))),
    aliases: scan.aliases.map((a) => `${a.file}:${a.line} ${a.kind}: ${a.text}`)
  };
}
const CLEAN: Problems = {
  requiredWithoutKey: [], unknownAction: [], dynamic: { unreviewed: [], dead: [] }, keyExpressions: { unreviewed: [], dead: [] }, optionalSpreads: { unreviewed: [], dead: [] }, nonLiteral: { unreviewed: [], dead: [] }, aliases: []
};

const scanned = scanAll();
const sites = scanned.sites;

describe("A-M1: kaller-vakten mot `required`-handlinger uten nøkkel", () => {
  it("skanneren finner kallene (ikke en tom skanning): flere hundre kall, og både bokstavelige og dynamiske, også i vertsskriptene (`scripts/`)", () => {
    expect(sites.length).toBeGreaterThan(80);
    expect(sites.some((s) => !s.dynamic)).toBe(true);
    expect(sites.some((s) => s.dynamic)).toBe(true);
    expect(sites.filter((s) => s.file === "apps/api/src/main.ts" && s.tool === "telegram" && s.action === "notify").length).toBeGreaterThanOrEqual(1);
    // WP-MC9: finansavstemmingens varsel er flyttet fra main.ts hit
    expect(sites.filter((s) => s.file === "apps/api/src/finance-alert-notifier.ts" && s.tool === "telegram" && s.action === "notify")).toHaveLength(1);
    // DA-2: vertsskriptene er med (før: `scripts/` ble aldri skannet).
    expect(sites.filter((s) => s.file.includes("/scripts/")).length).toBeGreaterThan(10);
    expect(sites.some((s) => s.file === "modules/tool-gateway/scripts/live-verify.ts" && s.tool === "telegram" && s.action === "notify")).toBe(true);
  });

  it("`ToolGateway.execute` har ÉN parameter: kall med to eller flere argumenter er `ToolExecutor.execute(call, ctx)` / `CommsFunnel.execute(...)` og skannes ikke som gateway-kall (en ny parameter feller denne testen så skannerantakelsen vurderes på nytt)", () => {
    expect(ToolGateway.prototype.execute.length).toBe(1);
    expect(scanned.otherArity).toBeGreaterThanOrEqual(10);
  });

  it("(review A, L3) `execute` er deklarert med NØYAKTIG én vanlig parameter (ingen valgfri, standardverdi eller rest: `Function.length` ser ikke de to siste)", () => {
    const sf = ts.createSourceFile("gateway.ts", readFileSync(join(ROOT, "modules/tool-gateway/src/gateway.ts"), "utf8"), ts.ScriptTarget.Latest, true);
    const methods: ts.MethodDeclaration[] = [];
    const walk = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node) && node.name?.text === "ToolGateway") for (const m of node.members) if (ts.isMethodDeclaration(m) && m.name.getText(sf) === "execute") methods.push(m);
      ts.forEachChild(node, walk);
    };
    walk(sf);
    expect(methods).toHaveLength(1);
    const params = methods[0]!.parameters;
    expect(params).toHaveLength(1);
    expect(params[0]!.questionToken, "valgfri parameter").toBeUndefined();
    expect(params[0]!.initializer, "standardverdi").toBeUndefined();
    expect(params[0]!.dotDotDotToken, "rest-parameter").toBeUndefined();
  });

  it("INGEN bokstavelig kall av en `required`-handling uten GARANTERT `idempotency_key` i produksjonskoden eller vertsskriptene (sendTelegram var det eneste før fiks-1; fem vertsskriptkall i HARD1)", () => {
    expect(problemsOf(scanned, REVIEWED).requiredWithoutKey, "et kall av en `required`-handling MÅ sende `idempotency_key` (ellers avvises det stille i enforce)").toEqual([]);
  });

  it("hvert bokstavelig kall uten nøkkel peker på en handling registeret kjenner (en feilstavet eller ikke-registrert handling er ikke «trygg»)", () => {
    // Betinget registrerte familier (flagg-styrte) står i `conditionalDefinitionsStamped`; en ny familie må legges dit (eller vurderes eksplisitt her).
    expect(problemsOf(scanned, REVIEWED).unknownAction, "legg til i registersammensetningen eller vurder kallet").toEqual([]);
  });

  it("HVERT dynamisk kall uten nøkkel er gjennomgått: ingen ny kaller uten at den står i listen (med antall), og listen har ingen døde oppføringer", () => {
    expect(problemsOf(scanned, REVIEWED).dynamic, "ny dynamisk kaller: gjennomgå at den aldri kan treffe en `required`-handling uten nøkkel, og legg den i REVIEWED_DYNAMIC").toEqual({ unreviewed: [], dead: [] });
  });

  it("`no_required_in_namespace`-påstandene stemmer mot registeret, og `read_only`-hjelperne kalles bare med klasse A-handlinger", () => {
    for (const r of REVIEWED_DYNAMIC.filter((x) => x.guarantee === "no_required_in_namespace")) expect(requiredIn(r.tool), `${r.tool}: ${r.why}`).toEqual([]);
    const helperSites = sites.filter((s) => s.via !== "execute" && !s.dynamic);
    expect(helperSites.length).toBeGreaterThan(10);
    for (const s of helperSites) {
      // Alle tre hjelperne er rene lesehjelpere: hver bokstavelig handling de kalles med er klasse A (en skrivehandling gjennom `requireData`/`read`/`call` ville gått uten nøkkel).
      expect(classOf.get(`${s.tool}.${s.action}`), `${s.file}:${s.line} ${s.tool}.${s.action} via ${s.via} skal være en lesing (klasse A)`).toBe("A");
    }
  });

  it("DA-2: hver nøkkel som ikke er en tekstliteral/mal-streng er gjennomgått (`expr`), og listen har ingen døde oppføringer", () => {
    expect(problemsOf(scanned, REVIEWED).keyExpressions, "ny `expr`-nøkkel: bekreft at typen er en IKKE-valgfri streng og legg den i REVIEWED_KEY_EXPRESSIONS (eller bruk en mal-streng)").toEqual({ unreviewed: [], dead: [] });
  });

  it("DA-2: hver valgfri nøkkel-spread er gjennomgått, og garantiene stemmer mot registeret (`mutate_gated`: run_rate-handlingene som er `required` er nettopp de som muterer)", () => {
    expect(problemsOf(scanned, REVIEWED).optionalSpreads, "ny valgfri nøkkel-spread: en `required`-handling kan miste nøkkelen i stillhet").toEqual({ unreviewed: [], dead: [] });
    // `/runrate/maintenance`: `mutate` er «ruten er vedlikeholdsruten», og den tillater KUN `RUN_RATE_MUTATE_ACTIONS`; spørreruten tillater kun `RUN_RATE_QUERY_ACTIONS`. Alle `required` run_rate-handlinger må ligge i mutasjonslisten, og ingen i spørrelisten.
    const route = readFileSync(join(ROOT, "apps/api/src/server.ts"), "utf8");
    const listOf = (name: string): string[] => {
      const m = new RegExp(`const ${name} = \\[([^\\]]*)\\] as const;`).exec(route);
      expect(m, `${name} finnes i server.ts`).not.toBeNull();
      return [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
    };
    const mutateActions = listOf("RUN_RATE_MUTATE_ACTIONS"); const queryActions = listOf("RUN_RATE_QUERY_ACTIONS");
    expect(mutateActions.length).toBeGreaterThan(0); expect(queryActions.length).toBeGreaterThan(0);
    expect(route).toContain('const mutate = url.pathname === "/runrate/maintenance";');
    expect(route).toContain("const allowed: readonly string[] = mutate ? RUN_RATE_MUTATE_ACTIONS : RUN_RATE_QUERY_ACTIONS;");
    for (const action of requiredIn("run_rate")) expect(mutateActions, `run_rate.${action} er \`required\` og må være en mutasjon (nøklet)`).toContain(action);
    for (const action of queryActions) expect(modeOf.get(`run_rate.${action}`), `run_rate.${action} (spørreruten, uten nøkkel) skal ikke være \`required\``).not.toBe("required");
  });

  it("DA-2: `.execute(<ikke objektliteral>)` er gjennomgått (forespørselen er skjult for skanneren), og ALIAS (`.execute` uten kall, bind/call/apply, destrukturering, `[\"execute\"]`) finnes ikke i det hele tatt", () => {
    const p = problemsOf(scanned, REVIEWED);
    expect(p.nonLiteral, "nytt `.execute(variabel)`: gjennomgå at forespørselen bærer garantert nøkkel (eller er en uendret videresending) og legg den i REVIEWED_NONLITERAL").toEqual({ unreviewed: [], dead: [] });
    expect(p.aliases, "alias av `execute` skjuler mottaker og argument for vakten: kall `<gateway>.execute({ ... })` direkte").toEqual([]);
  });

  it("sendTelegram (main.ts): unik nøkkel per del, resultatet leses og feil logges (kun en fast kode), og delingen kutter aldri et surrogatpar", () => {
    const main = readFileSync(join(ROOT, "apps/api/src/main.ts"), "utf8");
    const start = main.indexOf("const sendTelegram = async (text: string) => {");
    expect(start).toBeGreaterThan(0);
    const body = main.slice(start, main.indexOf("\n  };", start));
    expect(body).toContain("for (const part of splitTextForMessages(text, 3900))");
    expect(body).toContain("idempotency_key: `tg-send-${randomUUID()}`");
    // S04 (HARD1 DA-3): loggsetningen bærer KUN den faste koden og en renset årsakskode (aldri meldingsteksten, delene eller resultatdata), og er den ENESTE loggsetningen i funksjonen.
    expect(body).toContain('if (!result.ok) console.error(JSON.stringify({ msg: "telegram_send_failed", reason: result.reason.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 80) }));');
    expect([...body.matchAll(/console\.(?:error|log|warn|info|debug)\(/g)]).toHaveLength(1);
    expect(body).not.toContain("part.text }, idempotency_key: `tg-send-${text");
    expect(main).toContain('import { randomUUID } from "node:crypto";');
  });
});

/**
 * POSITIVE KONTROLLER (DA-2): hver evasjonsform fra reviewer A (E0-E5) og flere til kjøres gjennom SAMME skanner og SAMME vurdering (`problemsOf`) med TOM gjennomgangsliste. Hver MÅ felle riktig kategori;
 * de lovlige formene (garantert nøkkel, `ToolExecutor.execute(call, ctx)`) MÅ IKKE felle. Uten disse kunne en slappere skanner passert alle tester over uten at noen merket det.
 */
describe("DA-2: positive kontroller (skanneren fanger evasjonsformene)", () => {
  it("kontrollene bruker handlinger registeret kjenner: `telegram.notify` er `required`, `email.read_inbox` er en lesing", () => {
    expect(modeOf.get("telegram.notify")).toBe("required");
    expect(modeOf.get("email.read_inbox")).not.toBe("required");
    expect(modeOf.has("email.read_inbox")).toBe(true);
  });
  const REQ = (key: string): string => `await gw.execute({ identity, tool_id: "telegram", action: "notify", parameters: { message: "x" }${key} });`;
  const check = (name: string, source: string, expected: Partial<Record<keyof Problems, "nonempty">>): void => {
    it(name, () => {
      const p = problemsOf(scanSource("apps/api/src/zz-control.ts", source), NO_REVIEW);
      for (const k of Object.keys(CLEAN) as Array<keyof Problems>) {
        const empty = JSON.stringify(p[k]) === JSON.stringify(CLEAN[k]);
        if (expected[k] === "nonempty") expect(empty, `${k} skal felles: ${JSON.stringify(p[k])}`).toBe(false);
        else expect(empty, `${k} skal IKKE felles: ${JSON.stringify(p[k])}`).toBe(true);
      }
    });
  };

  // E0: vanlig kall uten nøkkel (A: felles også før).
  check("E0: bokstavelig `required`-kall uten nøkkel felles", REQ(""), { requiredWithoutKey: "nonempty" });
  check("E0b: valgfri kjetting `gw?.execute?.({...})` uten nøkkel felles", "await gw?.execute?.({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {} });", { requiredWithoutKey: "nonempty" });
  check("E0c: første argument et objektliteral selv med to argumenter felles (`gw.execute({...}, extra)` slipper ikke unna)", "await gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {} }, extra);", { requiredWithoutKey: "nonempty" });
  // E1: variabel som argument (og funksjonskall, spread, await av hjelper = E5).
  check("E1: `gw.execute(request)` (variabel) felles som ugjennomgått", "await gw.execute(request);", { nonLiteral: "nonempty" });
  check("E5: `gw.execute(buildRequest(a, b))` (kall bygget av hjelpefunksjon) felles", "await gw.execute(buildRequest(a, b));", { nonLiteral: "nonempty" });
  check("E1b (review A, L3): `(gw as any).execute(req, undefined)` / `gw.execute(req, null)` / `gw.execute(req, void 0)` (tomt andreargument for å slippe unna ÉN-argument-regelen) felles som ugjennomgått", "await (gw as any).execute(req, undefined); await gw.execute(req, null); await gw.execute(req, void 0);", { nonLiteral: "nonempty" });
  check("E1c (kontroll): `executor.execute(call, ctx)` (to ekte argumenter, en annen tjeneste) er IKKE et gateway-kall og felles ikke", "await executor.execute(call, ctx); await funnel.execute(ctx, message);", {});
  check("E5b: `gw.execute(await makeRequest())` og `gw.execute(...args)` felles", "await gw.execute(await makeRequest()); await gw.execute(...args);", { nonLiteral: "nonempty" });
  // E2: alias.
  check("E2: `const run = gw.execute;` felles som alias", "const run = gw.execute; await run({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {} });", { aliases: "nonempty" });
  check("E2b: `gw.execute.bind(gw)` felles som alias", "const run = gw.execute.bind(gw); await run(req);", { aliases: "nonempty" });
  check("E2c: `gw.execute.call(gw, {...})` og `.apply` felles som alias", "await gw.execute.call(gw, req); await gw.execute.apply(gw, [req]);", { aliases: "nonempty" });
  check("E2d: destrukturering `const { execute } = gw;` felles", "const { execute } = gw;", { aliases: "nonempty" });
  check("E2d2: omdøpende destrukturering `const { execute: run } = gw;` felles", "const { execute: run } = gw;", { aliases: "nonempty" });
  check("E2e: `gw[\"execute\"]({...})` felles som alias", "await gw[\"execute\"]({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {} });", { aliases: "nonempty" });
  check("E2f: `Reflect.apply(gw.execute, gw, [req])` felles som alias", "await Reflect.apply(gw.execute, gw, [req]);", { aliases: "nonempty" });
  // E3: nøkkel som ikke er en nøkkel.
  check("E3: `idempotency_key: undefined` felles (ikke en nøkkel)", REQ(", idempotency_key: undefined"), { requiredWithoutKey: "nonempty" });
  check("E3b: `idempotency_key: null` og `void 0` felles", REQ(", idempotency_key: null") + REQ(", idempotency_key: void 0"), { requiredWithoutKey: "nonempty" });
  check("E3c: `idempotency_key: maybeKey` (identifikator) felles som ugjennomgått `expr`", REQ(", idempotency_key: maybeKey"), { keyExpressions: "nonempty" });
  check("E3d: `idempotency_key: opts.key` og `idempotency_key: makeKey()` felles som `expr`", REQ(", idempotency_key: opts.key") + REQ(", idempotency_key: makeKey()"), { keyExpressions: "nonempty" });
  check("E3e: skyggenøkkel `{ idempotency_key }` (shorthand) felles som `expr`", REQ(", idempotency_key"), { keyExpressions: "nonempty" });
  check("E3f: `idempotency_key: x ?? y` og `x || y` (ikke-streng høyreside) felles som `expr`", REQ(", idempotency_key: x ?? y") + REQ(", idempotency_key: x || y"), { keyExpressions: "nonempty" });
  check("E3g: betinget med en ikke-streng gren (`ok ? \"a\" : maybe`, `ok ? maybe : \"a\"`) felles som `expr`", REQ(", idempotency_key: ok ? \"a\" : maybe") + REQ(", idempotency_key: ok ? maybe : \"a\""), { keyExpressions: "nonempty" });
  check("E3h: konkatenering uten tekstsiden (`a + b`) felles som `expr`", REQ(", idempotency_key: a + b"), { keyExpressions: "nonempty" });
  // (review A, L3) strenger som kan være teksten «undefined»: mal-streng uten litteral tekst, og konkatenering med KUN en tom streng
  check("E3i: `idempotency_key: `${maybe}`` (mal-streng uten litteral tekst) felles som `expr`", REQ(", idempotency_key: `${maybe}`"), { keyExpressions: "nonempty" });
  check("E3j: `idempotency_key: `${o?.key}`` felles som `expr`", REQ(", idempotency_key: `${o?.key}`"), { keyExpressions: "nonempty" });
  check("E3k: `'' + maybe` og `maybe + ''` (bare en tom streng som tekstside) felles som `expr`", REQ(", idempotency_key: '' + maybe") + REQ(", idempotency_key: maybe + ''"), { keyExpressions: "nonempty" });
  check("E3l: `x ?? `${y}`` (fallback uten litteral tekst) felles som `expr`", REQ(", idempotency_key: x ?? `${y}`"), { keyExpressions: "nonempty" });
  check("E3m: `x ?? ''` (tom fallback) og en tom streng som nøkkel felles som `expr`", REQ(", idempotency_key: x ?? ''") + REQ(", idempotency_key: ''"), { keyExpressions: "nonempty" });
  check("E3n (kontroll): mal-streng med litteral prefiks/skille, `'a' + x`, `x ?? \"fallback\"` og `${x}-${y}` er garantert streng (ingen funn)", REQ(", idempotency_key: `pre-${x}`") + REQ(", idempotency_key: 'a' + x") + REQ(", idempotency_key: x ?? \"fallback\"") + REQ(", idempotency_key: `${x}-${y}`"), {});
  // E4: valgfri nøkkel-spread.
  check("E4: `...(key ? { idempotency_key: key } : {})` felles som ugjennomgått valgfri spread", "await gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {}, ...(key ? { idempotency_key: key } : {}) });", { optionalSpreads: "nonempty" });
  check("E4b: `...(key !== undefined && { idempotency_key: key })` og `...{ idempotency_key: undefined }` felles", "await gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {}, ...(key !== undefined && { idempotency_key: key }) }); await gw.execute({ identity, tool_id: \"telegram\", action: \"notify\", parameters: {}, ...{ idempotency_key: undefined } });", { optionalSpreads: "nonempty" });
  // Dynamisk (som før).
  check("D: dynamisk verktøy/handling uten nøkkel felles som ugjennomgått", "await gw.execute({ identity, tool_id: toolId, action, parameters: {} });", { dynamic: "nonempty" });
  check("D2: spread uten nøkkel (`...req`) felles som ugjennomgått dynamisk", "await gw.execute({ ...req, parameters: {} });", { dynamic: "nonempty" });
  check("U: bokstavelig kall til en handling registeret ikke kjenner felles", "await gw.execute({ identity, tool_id: \"telegram\", action: \"notifyy\", parameters: {} });", { unknownAction: "nonempty" });
  check("U2: ukjent handling med en ugjennomgått `expr`-nøkkel felles under BEGGE kategoriene", "await gw.execute({ identity, tool_id: \"telegram\", action: \"notifyy\", parameters: {}, idempotency_key: maybeKey });", { unknownAction: "nonempty", keyExpressions: "nonempty" });

  it("alias-etikettene er presise (rapporten sier HVILKEN form som felte)", () => {
    const kinds = (source: string): string[] => scanSource("apps/api/src/zz-control.ts", source).aliases.map((a) => a.kind);
    expect(kinds("const run = gw.execute;")).toEqual(["reference"]);
    expect(kinds("const run = gw.execute.bind(gw);")).toEqual(["bind_call_apply"]);
    expect(kinds("gw.execute.call(gw, req);")).toEqual(["bind_call_apply"]);
    expect(kinds("gw.execute.apply(gw, [req]);")).toEqual(["bind_call_apply"]);
    expect(kinds("const { execute } = gw;")).toEqual(["destructuring"]);
    expect(kinds("const { execute: run } = gw;")).toEqual(["destructuring"]);
    expect(kinds("gw[\"execute\"](req);")).toEqual(["element_access"]);
  });

  // LOVLIGE former: skal IKKE felle noe.
  check("OK: tekstliteral som nøkkel", REQ(", idempotency_key: \"fixed-key\""), {});
  check("OK: mal-streng som nøkkel (`tg-send-${randomUUID()}`)", REQ(", idempotency_key: `tg-send-${randomUUID()}`"), {});
  check("OK: konkatenering `\"a-\" + id`, `x ?? \"fallback\"`, `x || `t-${n}``, betinget med to strenger", REQ(", idempotency_key: \"a-\" + id") + REQ(", idempotency_key: x ?? \"fallback\"") + REQ(", idempotency_key: x || `t-${n}`") + REQ(", idempotency_key: ok ? \"a\" : `b-${n}`"), {});
  check("OK: `as string`-/parentes-pakket mal-streng", REQ(", idempotency_key: (`k-${n}` as string)"), {});
  check("OK: `ToolExecutor.execute(call, ctx)` (to argumenter) er ikke et gateway-kall", "const out = await inner.execute(call, ctx); await executor.execute(call(\"sms\", args), ctx); await funnel.execute(ctx, parsed, credential);", {});
  check("OK: en `execute`-egenskap som DEFINERES (executor-objekt, grensesnitt) er ikke et alias", "const wrapped = { execute: async (call, ctx) => inner.execute(call, ctx) }; class X { execute(request) { return 1; } }", {});
  check("OK: kall til en lesehandling uten nøkkel (klasse A) er lov", "await gw.execute({ identity, tool_id: \"email\", action: \"read_inbox\", parameters: {} });", {});
});

/**
 * KONTROLLER AV GJENNOMGANGSLISTENE (DA-2): selve vurderingen (`problemsOf`) må telle riktig. Eksakt antall = ingen funn; for få eller for mange i listen = `unreviewed`; en oppføring uten tilsvarende kall = `dead`;
 * en gjennomgått `expr`-nøkkel/valgfri spread gjør et `required`-kall lovlig. Uten dette kunne en slappere `diffCounts`/`keyed` passert alle tester over.
 */
describe("DA-2: gjennomgangslistene teller riktig", () => {
  const FILE = "apps/api/src/zz-control.ts";
  const run = (source: string, reviewed: Reviewed): Problems => problemsOf(scanSource(FILE, source), reviewed);
  const REQ = (key: string): string => `await gw.execute({ identity, tool_id: "telegram", action: "notify", parameters: { message: "x" }${key} });`;
  const none = { unreviewed: [], dead: [] };

  it("dynamiske kall: eksakt antall = ingen funn; 2 funnet mot 1 gjennomgått og 1 funnet mot 2 gjennomgått = `unreviewed`; oppføring uten kall = `dead`", () => {
    const DYN = "await gw.execute({ identity, tool_id: toolId, action, parameters: {} });";
    const dyn = (count: number): Reviewed => ({ ...NO_REVIEW, dynamic: [{ file: FILE, tool: "<toolId>", action: "<action>", count, guarantee: "read_only", why: "kontroll" }] });
    expect(run(DYN, dyn(1)).dynamic).toEqual(none);
    expect(run(DYN + DYN, dyn(2)).dynamic).toEqual(none);
    expect(run(DYN + DYN, dyn(1)).dynamic.unreviewed).toHaveLength(1);
    expect(run(DYN, dyn(2)).dynamic.unreviewed).toHaveLength(1);
    expect(run("const x = 1;", dyn(1)).dynamic.dead).toHaveLength(1);
    expect(run(DYN, NO_REVIEW).dynamic.unreviewed).toHaveLength(1);
  });

  it("`expr`-nøkkel: en gjennomgått nøkkel gjør `required`-kallet lovlig; feil antall = `unreviewed`; oppføring uten kall = `dead`; en annen fil er ikke gjennomgått", () => {
    const key = (count: number, file = FILE): Reviewed => ({ ...NO_REVIEW, keyExpressions: [{ file, expr: "maybeKey", count, why: "kontroll" }] });
    const SRC = REQ(", idempotency_key: maybeKey");
    expect(run(SRC, key(1))).toEqual(CLEAN);
    expect(run(SRC + SRC, key(2))).toEqual(CLEAN);
    expect(run(SRC + SRC, key(1)).keyExpressions.unreviewed).toHaveLength(1);
    expect(run(SRC, key(2)).keyExpressions.unreviewed).toHaveLength(1);
    expect(run("const x = 1;", key(1)).keyExpressions.dead).toHaveLength(1);
    expect(run(SRC, key(1, "apps/api/src/annen.ts")).keyExpressions.unreviewed).toHaveLength(1);
  });

  it("valgfri nøkkel-spread: en gjennomgått spread er lovlig; feil antall = `unreviewed`; oppføring uten kall = `dead`", () => {
    const SPREAD = "(key ? { idempotency_key: key } : {})";
    const spread = (count: number): Reviewed => ({ ...NO_REVIEW, optionalKeySpreads: [{ file: FILE, spread: SPREAD, count, guarantee: "result_surfaced", why: "kontroll" }] });
    const SRC = `await gw.execute({ identity, tool_id: "telegram", action: "notify", parameters: {}, ...${SPREAD} });`;
    expect(run(SRC, spread(1))).toEqual(CLEAN);
    expect(run(SRC + SRC, spread(1)).optionalSpreads.unreviewed).toHaveLength(1);
    expect(run(SRC, spread(2)).optionalSpreads.unreviewed).toHaveLength(1);
    expect(run("const x = 1;", spread(1)).optionalSpreads.dead).toHaveLength(1);
    expect(run(SRC, NO_REVIEW).optionalSpreads.unreviewed).toHaveLength(1);
  });

  it("ikke-literal `.execute(...)`: en gjennomgått videresending er lovlig; feil antall = `unreviewed`; oppføring uten kall = `dead`", () => {
    const nl = (count: number): Reviewed => ({ ...NO_REVIEW, nonLiteral: [{ file: FILE, text: "super.execute(request)", count, why: "kontroll" }] });
    const SRC = "class G extends ToolGateway { override execute(request) { return super.execute(request); } }";
    expect(run(SRC, nl(1)).nonLiteral).toEqual(none);
    expect(run(SRC, nl(2)).nonLiteral.unreviewed).toHaveLength(1);
    expect(run(SRC + SRC, nl(1)).nonLiteral.unreviewed).toHaveLength(1);
    expect(run("const x = 1;", nl(1)).nonLiteral.dead).toHaveLength(1);
    expect(run(SRC, NO_REVIEW).nonLiteral.unreviewed).toHaveLength(1);
  });

  it("en gjennomgått `expr`-nøkkel eller valgfri spread gjør også et DYNAMISK kall og et kall til en UKJENT handling lovlige (nøklet); uten gjennomgang felles de", () => {
    const key: Reviewed = { ...NO_REVIEW, keyExpressions: [{ file: FILE, expr: "maybeKey", count: 1, why: "kontroll" }] };
    const DYNKEY = "await gw.execute({ identity, tool_id: toolId, action, parameters: {}, idempotency_key: maybeKey });";
    expect(run(DYNKEY, key)).toEqual(CLEAN);
    expect(run(DYNKEY, NO_REVIEW).keyExpressions.unreviewed).toHaveLength(1);
    const UNKNOWN = "await gw.execute({ identity, tool_id: \"telegram\", action: \"notifyy\", parameters: {}, idempotency_key: maybeKey });";
    expect(run(UNKNOWN, key)).toEqual(CLEAN);
    expect(run(UNKNOWN, NO_REVIEW).unknownAction).toHaveLength(1);
    const SPREAD = "(key ? { idempotency_key: key } : {})";
    const spread: Reviewed = { ...NO_REVIEW, optionalKeySpreads: [{ file: FILE, spread: SPREAD, count: 1, guarantee: "result_surfaced", why: "kontroll" }] };
    const UNKNOWN_SPREAD = `await gw.execute({ identity, tool_id: "telegram", action: "notifyy", parameters: {}, ...${SPREAD} });`;
    expect(run(UNKNOWN_SPREAD, spread)).toEqual(CLEAN);
    expect(run(UNKNOWN_SPREAD, NO_REVIEW).unknownAction).toHaveLength(1);
    const DYN_SPREAD = `await gw.execute({ identity, tool_id: toolId, action, parameters: {}, ...${SPREAD} });`;
    expect(run(DYN_SPREAD, spread)).toEqual(CLEAN);
    expect(run(DYN_SPREAD, NO_REVIEW).dynamic.unreviewed).toHaveLength(0); // en spread med nøkkel er aldri «dynamisk uten nøkkel»: den fanges som valgfri spread
    expect(run(DYN_SPREAD, NO_REVIEW).optionalSpreads.unreviewed).toHaveLength(1);
  });

  it("bokstavelig `required`-kall: nøkkelformene `safe` (lovlig), `none`/`absent` (felles), og et kall med nøkkel i en ANNEN fil av det gjennomgåtte uttrykket er ikke gjennomgått", () => {
    expect(run(REQ(", idempotency_key: `k-${n}`"), NO_REVIEW)).toEqual(CLEAN);
    expect(run(REQ(""), NO_REVIEW).requiredWithoutKey).toHaveLength(1);
    expect(run(REQ(", idempotency_key: undefined"), NO_REVIEW).requiredWithoutKey).toHaveLength(1);
    expect(run(REQ(", idempotency_key: maybeKey"), NO_REVIEW).keyExpressions.unreviewed).toHaveLength(1);
  });
});
