import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AI_EGRESS_TOOL_ACTIONS, AI_SPEECH_PROCESSORS } from "@jarvis/contracts";

/**
 * WP-MC6b, STRUKTURVAKTEN for AI-grensen: alle steder i produksjonskode (og operatørskript) der data kan gå til en modell-/AI-leverandør er kartlagt her, med begrunnelse. Et NYTT kallsted - en ny leverandørvert, en ny
 * adapterkonstruksjon (også gjennom alias eller underklasse), en indirekte innlasting (`import()`, `require`, re-eksport), et nytt direkte adapterkall, en ny `ModelGateway`/`ToolGateway`-komposisjon uten porten eller et
 * leverandør-SDK - gjør testen rød til det er vurdert og står her. Analysen går på TypeScript-AST-en (kommentarer teller ikke, og ingen naive tekstfjernere). Siste test er vaktens SELVTEST: hver omvei skal gi funn.
 */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const NOT_SOURCE = /\.d\.[cm]?ts$|\.test\.[cm]?[jt]sx?$/;

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (SOURCE.test(name) && !NOT_SOURCE.test(name)) out.push(path);
    }
  };
  for (const root of ["apps", "modules", "packages"]) {
    for (const pkg of readdirSync(join(REPO, root))) {
      // Testpakken `system` (systemtestenes falske leverandørverden: den TAR IMOT kall, den sender ingen) er ikke produksjonskode; verter og fake-modell der er ikke kallsteder.
      if (pkg === "system") continue;
      for (const sub of ["src", "scripts"]) {
        const dir = join(REPO, root, pkg, sub);
        try {
          if (statSync(dir).isDirectory()) walk(dir);
        } catch {
          // pakken har ikke mappen
        }
      }
    }
  }
  return out.sort();
}

interface Parsed {
  file: string;
  ast: ts.SourceFile;
}
const parse = (file: string, text: string): Parsed => ({ file, ast: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) });
const PARSED: Parsed[] = sources().map((path) => parse(relative(REPO, path).split("\\").join("/"), readFileSync(path, "utf8")));

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

/** Tekst i strenger og maler (ikke i kommentarer). */
function literalTexts(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return node.text;
  return null;
}

const count = (into: Record<string, number>, key: string): void => {
  into[key] = (into[key] ?? 0) + 1;
};

// --- oppløsning av navn: en omdøping skal ikke skjule hva som brukes ------------------------------------------------

const ALIASES = new WeakMap<ts.SourceFile, Map<string, string>>();
/** Lokalt navn -> opprinnelig navn: `import { A as B }`, `const B = A` / `const B = ns.A` og `const { A: B } = …`. */
function aliasesOf(ast: ts.SourceFile): Map<string, string> {
  const cached = ALIASES.get(ast);
  if (cached !== undefined) return cached;
  const map = new Map<string, string>();
  const alias = (local: string, original: string): void => {
    if (/^[A-Z]/.test(original) || original === "createCodingHandler") map.set(local, original);
  };
  visit(ast, (node) => {
    if (ts.isImportSpecifier(node) && node.propertyName !== undefined) alias(node.name.text, node.propertyName.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.initializer)) alias(node.name.text, map.get(node.initializer.text) ?? node.initializer.text);
      else if (ts.isPropertyAccessExpression(node.initializer)) alias(node.name.text, node.initializer.name.text);
    }
    if (ts.isBindingElement(node) && node.propertyName !== undefined && ts.isIdentifier(node.propertyName) && ts.isIdentifier(node.name)) alias(node.name.text, node.propertyName.text);
  });
  ALIASES.set(ast, map);
  return map;
}

function nameOf(aliases: Map<string, string>, expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return aliases.get(expr.text) ?? expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) return nameOf(aliases, expr.expression);
  return null;
}

/** Lokale navn bundet til en modelladapter (klasse/grensesnitt) fra provider-adapters. */
function adapterBindings(ast: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  visit(ast, (node) => {
    if (!ts.isImportDeclaration(node) || !fromAdapters(node.moduleSpecifier)) return;
    const bindings = node.importClause?.namedBindings;
    if (bindings === undefined || ts.isNamespaceImport(bindings)) return;
    for (const e of bindings.elements) if ((e.propertyName ?? e.name).text.endsWith("Adapter")) out.add(e.name.text);
  });
  return out;
}

const fromAdapters = (node: ts.Node | undefined): boolean => node !== undefined && ts.isStringLiteralLike(node) && node.text.includes("provider-adapters");

// --- klasser, konstruksjoner og underklasser --------------------------------------------------------------------------

const AI_INTERFACES = new Set(["ModelProviderAdapter", "MessagesRelayAdapter", "SttAdapter", "TtsAdapter", "EmbeddingProvider", "AudioTranscriber", "CodingAgentAdapter"]);
const GATEWAYS = new Set(["ModelGateway", "ToolGateway"]);

const className = (node: ts.ClassLikeDeclaration): string => node.name?.text ?? (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : "(anonym)");
const heritage = (node: ts.ClassLikeDeclaration, token: ts.SyntaxKind): ts.Expression[] => (node.heritageClauses ?? []).filter((c) => c.token === token).flatMap((c) => c.types.map((t) => t.expression));

/** Alle navn i et `extends`-uttrykk (også gjennom mixin-kall), med aliaser løst opp. */
function baseNames(aliases: Map<string, string>, expr: ts.Expression): string[] {
  const out: string[] = [];
  visit(expr, (n) => {
    if (ts.isIdentifier(n)) out.push(aliases.get(n.text) ?? n.text);
  });
  return out;
}

/** Alle AI-klasser: implementerer et AI-grensesnitt eller arver (også indirekte) en slik klasse. */
function aiClasses(parsed: Parsed[]): Set<string> {
  const classes = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { ast } of parsed) {
      const aliases = aliasesOf(ast);
      visit(ast, (node) => {
        if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
        const name = className(node);
        if (classes.has(name)) return;
        const implementsAi = [...heritage(node, ts.SyntaxKind.ImplementsKeyword), ...heritage(node, ts.SyntaxKind.ExtendsKeyword)].some((e) => AI_INTERFACES.has(nameOf(aliases, e) ?? ""));
        const extendsAi = heritage(node, ts.SyntaxKind.ExtendsKeyword).some((e) => baseNames(aliases, e).some((b) => classes.has(b)));
        if (implementsAi || extendsAi) {
          classes.add(name);
          grew = true;
        }
      });
    }
  }
  return classes;
}

/** Antall `new` per klasse og fil: en ekstra konstruksjon i en alt listet fil skal også gi funn. */
function constructions(parsed: Parsed[], classes: Set<string>): Record<string, Record<string, number>> {
  const made: Record<string, Record<string, number>> = {};
  for (const { file, ast } of parsed) {
    const aliases = aliasesOf(ast);
    visit(ast, (node) => {
      if (!ts.isNewExpression(node)) return;
      const name = nameOf(aliases, node.expression);
      if (name !== null && classes.has(name)) count((made[name] ??= {}), file);
    });
  }
  return Object.fromEntries(Object.entries(made).sort());
}

/** Underklasser av en AI-klasse (`classes`) eller av en gateway: en underklasse kan omgå porten uten å synes i konstruksjonslisten over. */
function subclasses(parsed: Parsed[], classes: Set<string>): string[] {
  const out: string[] = [];
  for (const { file, ast } of parsed) {
    const aliases = aliasesOf(ast);
    visit(ast, (node) => {
      if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
      for (const expr of heritage(node, ts.SyntaxKind.ExtendsKeyword)) {
        for (const base of baseNames(aliases, expr)) if (classes.has(base) || GATEWAYS.has(base)) out.push(`${file} ${className(node)} extends ${base}`);
      }
    });
  }
  return out.sort();
}

// --- innlasting av adaptere --------------------------------------------------------------------------------------------

/** Filer som importerer en modelladapter statisk (navnerom eller et importert navn som slutter på `Adapter`, uansett hva det heter lokalt). */
function adapterImporters(parsed: Parsed[]): string[] {
  const found = new Set<string>();
  for (const { file, ast } of parsed) {
    visit(ast, (node) => {
      if (!ts.isImportDeclaration(node) || !fromAdapters(node.moduleSpecifier)) return;
      const bindings = node.importClause?.namedBindings;
      if (bindings === undefined) return;
      if (ts.isNamespaceImport(bindings) || bindings.elements.some((e) => (e.propertyName ?? e.name).text.endsWith("Adapter"))) found.add(file);
    });
  }
  return [...found].sort();
}

/** Alt som får tak i en adapter UTEN en statisk import: `import()`, `require`/`createRequire`, `import x = require` og re-eksport (som ville gjort adapteren tilgjengelig for andre filer). */
function indirectAdapterLoads(parsed: Parsed[]): string[] {
  const found = new Set<string>();
  for (const { file, ast } of parsed) {
    const bound = adapterBindings(ast);
    const add = (form: string): void => void found.add(`${file} ${form}`);
    visit(ast, (node) => {
      if (ts.isCallExpression(node) && node.arguments.some(fromAdapters)) add("innlasting");
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && fromAdapters(node.moduleReference.expression)) add("innlasting");
      if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
        if (fromAdapters(node.moduleSpecifier)) add("re-eksport");
        else if (node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && node.exportClause.elements.some((e) => !e.isTypeOnly && bound.has((e.propertyName ?? e.name).text))) add("re-eksport");
      }
      if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression) && bound.has(node.expression.text)) add("re-eksport");
      if (ts.isVariableStatement(node) && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true) {
        if (node.declarationList.declarations.some((d) => d.initializer !== undefined && ts.isIdentifier(d.initializer) && bound.has(d.initializer.text))) add("re-eksport");
      }
    });
  }
  return [...found].sort();
}

/** `import()` med et uttrykk (ikke en fast streng) kan laste hva som helst: hver fil står på lista. */
function computedImports(parsed: Parsed[]): string[] {
  const found = new Set<string>();
  for (const { file, ast } of parsed) {
    visit(ast, (node) => {
      if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
      const target = node.arguments[0];
      if (target === undefined || !ts.isStringLiteralLike(target)) found.add(file);
    });
  }
  return [...found].sort();
}

const SDK = /^(openai|@anthropic-ai\/|@google\/(?:generative-ai|genai)|@google-cloud\/aiplatform|@deepgram\/|elevenlabs|cohere-ai|@mistralai\/|groq-sdk|replicate|@huggingface\/|ollama$|ai$|@ai-sdk\/)/;

function sdkLoads(parsed: Parsed[]): string[] {
  const found: string[] = [];
  for (const { file, ast } of parsed) {
    const hit = (node: ts.Node | undefined): void => {
      if (node !== undefined && ts.isStringLiteralLike(node) && SDK.test(node.text)) found.push(`${file} ${node.text}`);
    };
    visit(ast, (node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) hit(node.moduleSpecifier);
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) hit(node.moduleReference.expression);
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) hit(node.arguments[0]);
    });
  }
  return found.sort();
}

/** Hver `new ModelGateway`/`new ToolGateway`/`createCodingHandler` (også omdøpt) med argumentteksten. */
function compositions(parsed: Parsed[]): Array<{ site: string; args: string }> {
  const out: Array<{ site: string; args: string }> = [];
  for (const { file, ast } of parsed) {
    const aliases = aliasesOf(ast);
    visit(ast, (node) => {
      if (!ts.isNewExpression(node) && !ts.isCallExpression(node)) return;
      const name = nameOf(aliases, node.expression);
      const isNew = ts.isNewExpression(node) && name !== null && GATEWAYS.has(name);
      const isHandler = ts.isCallExpression(node) && name === "createCodingHandler";
      if (!isNew && !isHandler) return;
      out.push({ site: `${file} ${name}`, args: (node.arguments ?? ts.factory.createNodeArray()).map((a) => a.getText(ast)).join(",") });
    });
  }
  return out;
}

/** Direkte adapterkall (`complete`/`stream` på noe som heter en adapter eller leverandør, og `relayMessages`): antall per fil og metode. */
function directCalls(parsed: Parsed[]): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { file, ast } of parsed) {
    visit(ast, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const target = node.expression.expression.getText(ast);
      if (method === "relayMessages" || ((method === "complete" || method === "stream") && /(adapters?|providers?)(\[[^\]]*\])?!?$/i.test(target))) count(found, `${file} ${method}`);
    });
  }
  return found;
}

const AI_VENDOR_HOSTS = /(api\.openai\.com|openai\.azure\.com|api\.anthropic\.com|api\.moonshot\.(?:ai|cn)|inference-api\.nousresearch\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|api\.deepgram\.com|api\.elevenlabs\.io|api\.dev\.runwayml\.com|api\.klingai\.com|(?:api|platform)\.higgsfield\.ai|api\.mistral\.ai|api\.cohere\.(?:com|ai)|api\.groq\.com|openrouter\.ai|api\.together\.(?:xyz|ai)|api\.replicate\.com|fal\.run|api\.stability\.ai|api\.x\.ai|api\.deepseek\.com|api\.perplexity\.ai|bedrock[a-z-]*\.[a-z0-9-]+\.amazonaws\.com|huggingface\.co|(?:speech|vision|translate|translation|texttospeech|language|documentai)\.googleapis\.com|cognitiveservices\.azure\.com|(?:transcribe|polly|textract|comprehend)[a-z-]*\.[a-z0-9-]+\.amazonaws\.com)/g;

const LIVE = (file: string): boolean => file.includes("/scripts/");

describe("AI-grensen: alle kallsteder er kartlagt", () => {
  it("leverandørverter står bare i de kjente filene, like mange ganger som sist vurdert", () => {
    const found: Record<string, number> = {};
    for (const { file, ast } of PARSED) {
      visit(ast, (node) => {
        const text = literalTexts(node);
        if (text === null) return;
        for (const match of text.matchAll(AI_VENDOR_HOSTS)) count(found, `${file} ${match[0]}`);
      });
    }
    expect(found).toEqual({
      // Kontrollsenterets katalog over API-versjoner (bevis-strenger, ingen kall).
      "apps/api/src/control-center/integration.ts api.openai.com": 1,
      // Tale: eksterne adaptere pakkes av `guardSttEgress`/`guardTtsEgress` (kun OpenAI komponeres; Deepgram/ElevenLabs konstrueres aldri, se under).
      "apps/voice-gateway/src/stt.ts api.openai.com": 1,
      "apps/voice-gateway/src/stt.ts api.deepgram.com": 2,
      "apps/voice-gateway/src/tts.ts api.openai.com": 1,
      "apps/voice-gateway/src/tts.ts api.elevenlabs.io": 1,
      // `OpenAiEmbedding` finnes, men konstrueres aldri (faktoryen gir kun lokale) - se testen under.
      "modules/memory/src/embedding.ts api.openai.com": 1,
      // Medieverktøy: bare nåbare via `ToolGateway.execute`, som kjører porten for handlingene i `AI_EGRESS_TOOL_ACTIONS`. (`api.openai.com/v1/models` er ren lesing uten innhold.)
      "modules/tool-gateway/src/live-transports.ts api.openai.com": 2,
      "modules/tool-gateway/src/live-transports.ts api.dev.runwayml.com": 1,
      "modules/tool-gateway/src/live-transports.ts api.klingai.com": 1,
      "modules/tool-gateway/src/live-transports.ts generativelanguage.googleapis.com": 1,
      "modules/tool-gateway/src/live-transports.ts api.higgsfield.ai": 1,
      // Modelladaptere: kalles kun av `ModelGateway` (porten) og jobbreléet (porten).
      "packages/provider-adapters/src/anthropic.ts api.anthropic.com": 1,
      "packages/provider-adapters/src/gemini.ts generativelanguage.googleapis.com": 1,
      "packages/provider-adapters/src/gemma.ts generativelanguage.googleapis.com": 1,
      "packages/provider-adapters/src/hermes.ts inference-api.nousresearch.com": 1,
      "packages/provider-adapters/src/kimi.ts api.moonshot.ai": 1,
      "packages/provider-adapters/src/openai.ts api.openai.com": 1,
      // Operatørskript (manuelle live-prøver med syntetisk innhold, ikke i drift).
      "modules/model-gateway/scripts/bo10-live.ts api.anthropic.com": 1,
      "modules/model-gateway/scripts/bo9-live.ts api.openai.com": 1
    });
  });

  it("modell-/tale-/embedding-klasser konstrueres bare på de kjente stedene og like mange ganger, og ingen klasse arver en av dem", () => {
    const classes = aiClasses(PARSED);
    for (const name of ["OpenAiAdapter", "AnthropicAdapter", "OpenAiStt", "OpenAiTts", "OpenAiEmbedding", "ClaudeCodeAgent"]) expect(classes, name).toContain(name);
    const sorted = constructions(PARSED, classes);
    const once = (...files: string[]): Record<string, number> => Object.fromEntries(files.map((file) => [file, 1]));
    const PROD = once("apps/api/src/main.ts", "apps/api/src/worker-main.ts");
    // Produksjonsstedene (uten operatørskript): adapterne til ModelGateway komponeres kun i api/worker; tale kun i voice-gateway; ingen `OpenAiEmbedding`, Deepgram eller ElevenLabs.
    const production = Object.fromEntries(
      Object.entries(sorted)
        .map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([f]) => !LIVE(f)))] as const)
        .filter(([, v]) => Object.keys(v).length > 0)
    );
    expect(production).toEqual({
      AnthropicAdapter: PROD,
      ClaudeCodeAgent: once("apps/api/src/worker-main.ts"),
      FailoverStt: once("apps/voice-gateway/src/failover.ts"),
      FailoverTts: once("apps/voice-gateway/src/failover.ts"),
      FakeTts: once("apps/voice-gateway/src/adapter-selection.ts"),
      GeminiAdapter: PROD,
      GemmaHostedAdapter: PROD,
      HermesAdapter: PROD,
      KimiAdapter: PROD,
      LocalHashEmbedding: once("modules/memory/src/embedding.ts"),
      // api og worker: den lokale tekstmodellen og verktøymodellen (to hver); api-ens synsmodell ligger i vision-runtime.
      LocalOpenAiCompatibleAdapter: { "apps/api/src/main.ts": 2, "apps/api/src/vision-runtime.ts": 1, "apps/api/src/worker-main.ts": 2 },
      LocalPiperTts: once("apps/voice-gateway/src/main.ts"),
      LocalWhisperStt: once("apps/voice-gateway/src/main.ts"),
      MarkerStt: once("apps/voice-gateway/src/adapter-selection.ts"),
      OllamaAdapter: PROD,
      OllamaEmbedding: once("modules/memory/src/embedding.ts"),
      OpenAiAdapter: PROD,
      OpenAiStt: once("apps/voice-gateway/src/main.ts"),
      OpenAiTts: once("apps/voice-gateway/src/main.ts"),
      RemoteWhisperStt: once("apps/voice-gateway/src/main.ts"),
      // Live-røyktestens innpakning av allerede konstruerte adaptere (ikke en ny leverandør).
      TripwireAdapter: once("modules/model-gateway/src/mesh-smoke.ts")
    });
    expect(sorted["OpenAiEmbedding"]).toBeUndefined();
    expect(sorted["DeepgramStt"]).toBeUndefined();
    expect(sorted["DeepgramStreamingStt"]).toBeUndefined();
    expect(sorted["ElevenLabsTts"]).toBeUndefined();
    // En underklasse kunne gitt et nytt kallsted under et annet navn; gateway-underklasser omgår komposisjonskravet under.
    expect(subclasses(PARSED.filter(({ file }) => !LIVE(file)), classes)).toEqual([]);
  });

  it("bare de kjente filene får tak i en modelladapter (klasse eller grensesnitt fra provider-adapters), og bare med statisk import", () => {
    const own = PARSED.filter(({ file }) => !file.startsWith("packages/provider-adapters/"));
    expect(adapterImporters(own.filter(({ file }) => !LIVE(file)))).toEqual([
      "apps/api/src/main.ts",
      "apps/api/src/vision-runtime.ts", // kun den lokale synsmodellen, med egen streng URL-vakt (kamerabilder går gjennom ModelGateway)
      "apps/api/src/worker-main.ts",
      "modules/model-gateway/src/job-relay.ts",
      "modules/model-gateway/src/mesh-smoke.ts",
      "modules/model-gateway/src/model-gateway.ts"
    ]);
    // Operatørskript (manuell hostkjøring som laster alt etter `.env`): den eneste indirekte innlastingen.
    expect(indirectAdapterLoads(own)).toEqual(["modules/knowledge/scripts/ua2-p1b-a-host-run.ts innlasting"]);
    // `import()` av et beregnet navn: kun skriptet som laster en oppgitt fil.
    expect(computedImports(PARSED)).toEqual(["modules/connector-sdk/scripts/report.ts"]);
  });

  it("adaptere kalles direkte bare av ModelGateway, jobbreléet og live-røyktesten, like mange ganger som sist vurdert", () => {
    expect(directCalls(PARSED)).toEqual({
      // Operatørskript (manuelle live-prøver med syntetisk innhold, ikke i drift).
      "modules/model-gateway/scripts/d106-live-verify.ts complete": 1,
      "modules/model-gateway/scripts/model-bakeoff-live.ts complete": 1,
      "modules/model-gateway/src/job-relay.ts relayMessages": 1,
      "modules/model-gateway/src/mesh-smoke.ts complete": 1,
      "modules/model-gateway/src/mesh-smoke.ts stream": 1,
      // Tre `complete`: ikke-strømmende reserve for strømmen, vanlig kall og ett nytt forsøk - alle innenfor kandidatløkken der porten har spurt.
      "modules/model-gateway/src/model-gateway.ts complete": 3,
      "modules/model-gateway/src/model-gateway.ts stream": 1
    });
  });

  it("hver `new ModelGateway`/`new ToolGateway`/`createCodingHandler` i apps/*/src har porten (`aiEgress.options`)", () => {
    const production = PARSED.filter(({ file }) => (file.startsWith("apps/") || /^modules\/[^/]+\/src\//.test(file)) && !LIVE(file));
    const sites = compositions(production);
    for (const { site, args } of sites) expect(args, site).toContain("...aiEgress.options");
    expect(sites.map((s) => s.site).sort()).toEqual([
      "apps/api/src/main.ts ModelGateway",
      "apps/api/src/main.ts ToolGateway",
      "apps/api/src/worker-main.ts ModelGateway",
      "apps/api/src/worker-main.ts ToolGateway",
      "apps/api/src/worker-main.ts createCodingHandler"
    ]);
  });

  it("ingen leverandør-SDK importeres (regel 3): all AI-trafikk går gjennom egne adaptere", () => {
    expect(sdkLoads(PARSED)).toEqual([]);
  });

  it("registrene dekker det kartlagte: medieverktøyene og talebehandlerne har hver en leverandør i registeret (migrasjon 183)", () => {
    const seed = readFileSync(join(REPO, "modules/core/src/db/migrations/183_ai_provider_registry_seed.sql"), "utf8");
    for (const a of AI_EGRESS_TOOL_ACTIONS) expect(seed, `${a.provider_id}/${a.service}`).toMatch(new RegExp(`\\('${a.provider_id}',\\s+'${a.service}'`));
    for (const p of Object.values(AI_SPEECH_PROCESSORS)) expect(seed, `${p.provider_id}/${p.service}`).toMatch(new RegExp(`\\('${p.provider_id}',\\s+'${p.service}'`));
  });

  it("selvtest: omdøping, underklasse, indirekte innlasting, re-eksport og omdøpt gateway gir hver sine funn", () => {
    const probe = (name: string, code: string): Parsed => parse(`apps/probe/src/${name}.ts`, code);
    const alias = probe("alias", 'import { OpenAiAdapter as Llm } from "@jarvis/provider-adapters";\nexport const a = new Llm({});');
    const local = probe("variable", 'import { KimiAdapter } from "@jarvis/provider-adapters";\nconst K = KimiAdapter;\nexport const k = new K({});');
    const sub = probe("subclass", 'import { AnthropicAdapter as Base } from "@jarvis/provider-adapters";\nclass Local extends Base {}\nclass Deeper extends Local {}\nexport const b = new Deeper({});');
    const viaInterface = probe("interface", 'import type { ModelProviderAdapter as Port } from "@jarvis/provider-adapters";\nclass Own implements Port {}\nexport const o = new Own();');
    const dynamic = probe("dynamic", 'export async function f() { const mod = await import("@jarvis/provider-adapters"); return new mod.GeminiAdapter({}); }');
    const loader = probe("require", 'const load = createRequire(import.meta.url);\nexport const r = load("@jarvis/provider-adapters");');
    const computed = probe("computed", "export const g = (name: string) => import(name);");
    const forward = probe("forward", 'export { OpenAiAdapter } from "@jarvis/provider-adapters";');
    const again = probe("again", 'import { HermesAdapter } from "@jarvis/provider-adapters";\nexport { HermesAdapter as Mine };');
    const assigned = probe("assigned", 'import { OllamaAdapter } from "@jarvis/provider-adapters";\nexport const Fallback = OllamaAdapter;');
    const router = probe("router", 'import { ModelGateway as Router } from "@jarvis/model-gateway";\nexport const r = new Router({});\nclass Own extends Router {}');
    const sdk = probe("sdk", 'export const s = () => import("openai");');
    const twice = probe("twice", 'import { OpenAiAdapter } from "@jarvis/provider-adapters";\nexport const a = new OpenAiAdapter();\nexport const b = () => new OpenAiAdapter().complete();\nexport const c = (adapter: any) => { adapter.complete(); adapter.complete(); };');
    const classes = aiClasses([...PARSED, alias, local, sub, viaInterface]);

    expect(constructions([twice], classes)).toEqual({ OpenAiAdapter: { "apps/probe/src/twice.ts": 2 } });
    expect(directCalls([twice])).toEqual({ "apps/probe/src/twice.ts complete": 2 });
    expect(constructions([alias], classes)).toEqual({ OpenAiAdapter: { "apps/probe/src/alias.ts": 1 } });
    expect(constructions([local], classes)).toEqual({ KimiAdapter: { "apps/probe/src/variable.ts": 1 } });
    expect(constructions([sub], classes)).toEqual({ Deeper: { "apps/probe/src/subclass.ts": 1 } });
    expect(subclasses([sub], classes)).toEqual(["apps/probe/src/subclass.ts Deeper extends Local", "apps/probe/src/subclass.ts Local extends AnthropicAdapter"]);
    expect(constructions([viaInterface], classes)).toEqual({ Own: { "apps/probe/src/interface.ts": 1 } });
    expect(constructions([dynamic], classes)).toEqual({ GeminiAdapter: { "apps/probe/src/dynamic.ts": 1 } });
    expect(adapterImporters([alias, sub])).toEqual(["apps/probe/src/alias.ts", "apps/probe/src/subclass.ts"]);
    expect(indirectAdapterLoads([dynamic, loader, forward, again, assigned])).toEqual([
      "apps/probe/src/again.ts re-eksport",
      "apps/probe/src/assigned.ts re-eksport",
      "apps/probe/src/dynamic.ts innlasting",
      "apps/probe/src/forward.ts re-eksport",
      "apps/probe/src/require.ts innlasting"
    ]);
    expect(computedImports([computed])).toEqual(["apps/probe/src/computed.ts"]);
    expect(compositions([router]).map((s) => s.site)).toEqual(["apps/probe/src/router.ts ModelGateway"]);
    expect(subclasses([router], classes)).toEqual(["apps/probe/src/router.ts Own extends ModelGateway"]);
    expect(sdkLoads([sdk])).toEqual(["apps/probe/src/sdk.ts openai"]);
  });
});
