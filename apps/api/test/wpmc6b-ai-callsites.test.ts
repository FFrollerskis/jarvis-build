import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AI_EGRESS_TOOL_ACTIONS, AI_SPEECH_PROCESSORS } from "@jarvis/contracts";

/**
 * WP-MC6b, STRUKTURVAKTEN for AI-grensen: alle steder i produksjonskode (og operatørskript) der data kan gå til en modell-/AI-leverandør er kartlagt her, med begrunnelse. Et NYTT kallsted - en ny leverandørvert, en ny
 * adapterkonstruksjon, et nytt direkte adapterkall, en ny `ModelGateway`/`ToolGateway`-komposisjon uten porten eller et leverandør-SDK - gjør testen rød til det er vurdert og står her. Analysen går på TypeScript-AST-en
 * (kommentarer teller ikke, og ingen naive tekstfjernere).
 */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts")) out.push(path);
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
const PARSED: Parsed[] = sources().map((path) => {
  const file = relative(REPO, path).split("\\").join("/");
  return { file, ast: ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true) };
});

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

const AI_VENDOR_HOSTS = /(api\.openai\.com|openai\.azure\.com|api\.anthropic\.com|api\.moonshot\.(?:ai|cn)|inference-api\.nousresearch\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|api\.deepgram\.com|api\.elevenlabs\.io|api\.dev\.runwayml\.com|api\.klingai\.com|(?:api|platform)\.higgsfield\.ai|api\.mistral\.ai|api\.cohere\.(?:com|ai)|api\.groq\.com|openrouter\.ai|api\.together\.(?:xyz|ai)|api\.replicate\.com|fal\.run|api\.stability\.ai|api\.x\.ai|api\.deepseek\.com|api\.perplexity\.ai|bedrock[a-z-]*\.[a-z0-9-]+\.amazonaws\.com|huggingface\.co|(?:speech|vision|translate|translation|texttospeech|language|documentai)\.googleapis\.com|cognitiveservices\.azure\.com|(?:transcribe|polly|textract|comprehend)[a-z-]*\.[a-z0-9-]+\.amazonaws\.com)/g;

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

  it("modell-/tale-/embedding-klasser konstrueres bare på de kjente stedene", () => {
    const AI_INTERFACES = new Set(["ModelProviderAdapter", "MessagesRelayAdapter", "SttAdapter", "TtsAdapter", "EmbeddingProvider", "AudioTranscriber", "CodingAgentAdapter"]);
    const classes = new Set<string>();
    for (const { ast } of PARSED) {
      visit(ast, (node) => {
        if (!ts.isClassDeclaration(node) || node.name === undefined) return;
        const heritage = (node.heritageClauses ?? []).flatMap((c) => c.types.map((t) => t.expression.getText(ast)));
        if (heritage.some((h) => AI_INTERFACES.has(h))) classes.add(node.name.text);
      });
    }
    for (const name of ["OpenAiAdapter", "AnthropicAdapter", "OpenAiStt", "OpenAiTts", "OpenAiEmbedding", "ClaudeCodeAgent"]) expect(classes, name).toContain(name);
    const made: Record<string, string[]> = {};
    for (const { file, ast } of PARSED) {
      visit(ast, (node) => {
        if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || !classes.has(node.expression.text)) return;
        (made[node.expression.text] ??= []).push(file);
      });
    }
    const sorted = Object.fromEntries(Object.entries(made).sort().map(([k, v]) => [k, [...new Set(v)].sort()]));
    const PROD = ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"];
    const LIVE = (file: string): boolean => file.includes("/scripts/");
    // Produksjonsstedene (uten operatørskript): adapterne til ModelGateway komponeres kun i api/worker; tale kun i voice-gateway; ingen `OpenAiEmbedding`, Deepgram eller ElevenLabs.
    const production = Object.fromEntries(Object.entries(sorted).map(([k, v]) => [k, v.filter((f) => !LIVE(f))]).filter(([, v]) => (v as string[]).length > 0));
    expect(production).toEqual({
      AnthropicAdapter: PROD,
      ClaudeCodeAgent: ["apps/api/src/worker-main.ts"],
      FailoverStt: ["apps/voice-gateway/src/failover.ts"],
      FailoverTts: ["apps/voice-gateway/src/failover.ts"],
      FakeTts: ["apps/voice-gateway/src/adapter-selection.ts"],
      GeminiAdapter: PROD,
      GemmaHostedAdapter: PROD,
      HermesAdapter: PROD,
      KimiAdapter: PROD,
      LocalHashEmbedding: ["modules/memory/src/embedding.ts"],
      LocalOpenAiCompatibleAdapter: ["apps/api/src/main.ts", "apps/api/src/vision-runtime.ts", "apps/api/src/worker-main.ts"],
      LocalPiperTts: ["apps/voice-gateway/src/main.ts"],
      LocalWhisperStt: ["apps/voice-gateway/src/main.ts"],
      MarkerStt: ["apps/voice-gateway/src/adapter-selection.ts"],
      OllamaAdapter: PROD,
      OllamaEmbedding: ["modules/memory/src/embedding.ts"],
      OpenAiAdapter: PROD,
      OpenAiStt: ["apps/voice-gateway/src/main.ts"],
      OpenAiTts: ["apps/voice-gateway/src/main.ts"],
      RemoteWhisperStt: ["apps/voice-gateway/src/main.ts"],
      // Live-røyktestens innpakning av allerede konstruerte adaptere (ikke en ny leverandør).
      TripwireAdapter: ["modules/model-gateway/src/mesh-smoke.ts"]
    });
    expect(sorted["OpenAiEmbedding"]).toBeUndefined();
    expect(sorted["DeepgramStt"]).toBeUndefined();
    expect(sorted["DeepgramStreamingStt"]).toBeUndefined();
    expect(sorted["ElevenLabsTts"]).toBeUndefined();
  });

  it("bare de kjente filene får tak i en modelladapter (klasse eller grensesnitt fra provider-adapters): en ny fil må vurderes her", () => {
    const found = new Set<string>();
    for (const { file, ast } of PARSED) {
      if (file.startsWith("packages/provider-adapters/") || file.includes("/scripts/")) continue;
      visit(ast, (node) => {
        if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.includes("provider-adapters")) return;
        const bindings = node.importClause?.namedBindings;
        if (bindings === undefined) return;
        if (ts.isNamespaceImport(bindings) || bindings.elements.some((e) => e.name.text.endsWith("Adapter"))) found.add(file);
      });
    }
    expect([...found].sort()).toEqual([
      "apps/api/src/main.ts",
      "apps/api/src/vision-runtime.ts", // kun den lokale synsmodellen, med egen streng URL-vakt (kamerabilder går gjennom ModelGateway)
      "apps/api/src/worker-main.ts",
      "modules/model-gateway/src/job-relay.ts",
      "modules/model-gateway/src/mesh-smoke.ts",
      "modules/model-gateway/src/model-gateway.ts"
    ]);
  });

  it("adaptere kalles direkte bare av ModelGateway, jobbreléet og live-røyktesten", () => {
    const found = new Set<string>();
    for (const { file, ast } of PARSED) {
      visit(ast, (node) => {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        const method = node.expression.name.text;
        const target = node.expression.expression.getText(ast);
        if (method === "relayMessages" || ((method === "complete" || method === "stream") && /(adapters?|providers?)(\[[^\]]*\])?!?$/i.test(target))) found.add(`${file} ${method}`);
      });
    }
    expect([...found].sort()).toEqual([
      // Operatørskript (manuelle live-prøver med syntetisk innhold, ikke i drift).
      "modules/model-gateway/scripts/d106-live-verify.ts complete",
      "modules/model-gateway/scripts/model-bakeoff-live.ts complete",
      "modules/model-gateway/src/job-relay.ts relayMessages",
      "modules/model-gateway/src/mesh-smoke.ts complete",
      "modules/model-gateway/src/mesh-smoke.ts stream",
      "modules/model-gateway/src/model-gateway.ts complete",
      "modules/model-gateway/src/model-gateway.ts stream"
    ]);
  });

  it("hver `new ModelGateway`/`new ToolGateway`/`createCodingHandler` i apps/*/src har porten (`aiEgress.options`)", () => {
    const sites: string[] = [];
    for (const { file, ast } of PARSED) {
      if (!file.startsWith("apps/") && !/^modules\/[^/]+\/src\//.test(file)) continue;
      if (file.includes("/scripts/")) continue;
      visit(ast, (node) => {
        const isNew = ts.isNewExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === "ModelGateway" || node.expression.text === "ToolGateway");
        const isHandler = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "createCodingHandler";
        if (!isNew && !isHandler) return;
        const args = (node as ts.NewExpression | ts.CallExpression).arguments ?? ts.factory.createNodeArray();
        const text = args.map((a) => a.getText(ast)).join(",");
        const name = (node as ts.NewExpression | ts.CallExpression).expression.getText(ast);
        expect(text, `${file}: ${name}`).toContain("...aiEgress.options");
        sites.push(`${file} ${name}`);
      });
    }
    expect(sites.sort()).toEqual([
      "apps/api/src/main.ts ModelGateway",
      "apps/api/src/main.ts ToolGateway",
      "apps/api/src/worker-main.ts ModelGateway",
      "apps/api/src/worker-main.ts ToolGateway",
      "apps/api/src/worker-main.ts createCodingHandler"
    ]);
  });

  it("ingen leverandør-SDK importeres (regel 3): all AI-trafikk går gjennom egne adaptere", () => {
    const SDK = /^(openai|@anthropic-ai\/|@google\/(?:generative-ai|genai)|@google-cloud\/aiplatform|@deepgram\/|elevenlabs|cohere-ai|@mistralai\/|groq-sdk|replicate|@huggingface\/|ollama$|ai$|@ai-sdk\/)/;
    const found: string[] = [];
    for (const { file, ast } of PARSED) {
      visit(ast, (node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier) && SDK.test(node.moduleSpecifier.text)) found.push(`${file} ${node.moduleSpecifier.text}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("registrene dekker det kartlagte: medieverktøyene og talebehandlerne har hver en leverandør i registeret (migrasjon 183)", () => {
    const seed = readFileSync(join(REPO, "modules/core/src/db/migrations/183_ai_provider_registry_seed.sql"), "utf8");
    for (const a of AI_EGRESS_TOOL_ACTIONS) expect(seed, `${a.provider_id}/${a.service}`).toMatch(new RegExp(`\\('${a.provider_id}',\\s+'${a.service}'`));
    for (const p of Object.values(AI_SPEECH_PROCESSORS)) expect(seed, `${p.provider_id}/${p.service}`).toMatch(new RegExp(`\\('${p.provider_id}',\\s+'${p.service}'`));
  });
});
