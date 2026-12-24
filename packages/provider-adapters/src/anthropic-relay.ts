/**
 * WP-SECFIX7 (M3/M4): den leverandørspesifikke halvdelen av jobbreléet (Anthropic Messages API). Ren kode uten nettverk:
 *  - `sanitizeRelayBody`: forespørselen fra en kodejobb er ubetrodd. Alt som sendes videre bygges på nytt fra en tillatelsesliste (nekt som standard), så en kompromittert agent ikke kan be leverandøren om å gjøre
 *    noe på vegne av jobben (verktøy på leverandørens side, fjerne MCP-servere, henting fra URL eller fil-id), velge annen pris/tjenesteklasse eller sende egne metadata.
 *  - `createRelayUsageMeter`: leser tokenbruken ut av svaret mens det strømmes videre, så forbruket kan bokføres.
 * HTTP-kallet og nøkkelen ligger i `AnthropicAdapter.relayMessages` - denne filen ser aldri en nøkkel.
 */
import { anthropicUsage } from "./anthropic.ts";
import { SSE_MAX_LINE_CHARS, type ModelUsage } from "./types.ts";

export type RelayBodyRefusal =
  | "body_not_object" | "body_key_not_allowed" | "model_invalid" | "max_tokens_invalid" | "stream_invalid" | "messages_invalid" | "content_block_not_allowed" | "source_not_allowed"
  | "system_invalid" | "tools_invalid" | "tool_type_not_allowed" | "tool_choice_invalid" | "thinking_invalid" | "output_config_invalid" | "context_management_invalid" | "param_invalid" | "body_too_deep";

export interface SanitizedRelayBody {
  /** Ny kropp bygget fra tillatelseslisten - det som faktisk sendes. */
  body: Record<string, unknown>;
  model: string;
  maxTokens: number;
  stream: boolean;
  /** Konservativt anslag til reservasjonen før kallet: tekst som UTF-8-byte/3 og bilder med leverandørens tak. Base64-dokumenter (PDF) sendes ikke videre og koster derfor bare teksten som står i stedet. */
  estimatedInputTokens: number;
}

export type RelaySanitizeResult = { ok: true; value: SanitizedRelayBody } | { ok: false; reason: RelayBodyRefusal };

const TOP_KEYS: ReadonlySet<string> = new Set([
  "model", "messages", "system", "tools", "tool_choice", "max_tokens", "stream", "thinking", "output_config", "context_management", "metadata", "temperature", "stop_sequences", "top_p", "top_k"
]);
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const MAX_MESSAGES = 10_000;
const MAX_TOOLS = 256;
const MAX_DEPTH = 8;
/** Leverandørens tak for ett bilde i høy oppløsning (4 784 tokens), rundet opp: større bilder skaleres ned. */
const IMAGE_TOKENS = 4_800;
/**
 * Står i stedet for et base64-dokument (PDF). Leverandøren tar betalt per side, og sidetallet kan ikke utledes av størrelsen, så en liten fil kunne kostet mange ganger reservasjonen: innholdet sendes aldri videre.
 */
const PDF_PLACEHOLDER = "[PDF utelatt: PDF-innhold sendes ikke gjennom modellreléet.]";
const MISLABELLED_IMAGE_PLACEHOLDER = "[Bilde utelatt: innholdet stemmer ikke med oppgitt type.]";
/**
 * Bildetypene leverandøren godtar, med base64-starten filformatet alltid har. En annen type (f.eks. PDF merket som «bilde») nektes; en tillatt type med annet innhold byttes med en kort tekst, så ingen annen fil går videre som «bilde».
 */
const IMAGE_PREFIXES: ReadonlyMap<string, string> = new Map([["image/jpeg", "/9j/"], ["image/png", "iVBORw0KGgo"], ["image/gif", "R0lGOD"], ["image/webp", "UklGR"]]);

type Obj = Record<string, unknown>;
class Refused extends Error {
  constructor(readonly reason: RelayBodyRefusal) { super(reason); }
}
const refuse = (reason: RelayBodyRefusal): never => { throw new Refused(reason); };
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown, reason: RelayBodyRefusal): string => (typeof value === "string" ? value : refuse(reason));

/**
 * Fylles under gjennomgangen: `media` er tokens for bilder, `binaryChars` er base64-tegnene som ER talt der (og derfor trekkes fra teksten).
 * Andre lange `data`-felt (verktøy-input, tekstdokumenter, redigerte tenkeblokker) er tekst og teller som tekst.
 */
interface Tally { media: number; binaryChars: number }

/** `cache_control` bygges alltid på nytt: kun kortvarig cache (5 min), aldri `ttl`/`scope` (priser og deling vi ikke regner med). */
function cacheControl(block: Obj): Obj {
  return block["cache_control"] === undefined ? {} : { cache_control: { type: "ephemeral" } };
}

function source(value: unknown, kind: "image" | "document", tally: Tally, depth: number): Obj {
  if (!isObj(value)) return refuse("source_not_allowed");
  const type = value["type"];
  if (kind === "image" && type === "base64") {
    const data = str(value["data"], "source_not_allowed");
    const media = str(value["media_type"], "source_not_allowed");
    const prefix = IMAGE_PREFIXES.get(media);
    if (prefix === undefined || !data.startsWith(prefix)) return refuse("source_not_allowed");
    tally.media += IMAGE_TOKENS;
    tally.binaryChars += data.length;
    return { type, media_type: media, data };
  }
  if (kind === "document" && type === "text") {
    if (value["media_type"] !== "text/plain") return refuse("source_not_allowed");
    return { type, media_type: "text/plain", data: str(value["data"], "source_not_allowed") };
  }
  if (kind === "document" && type === "content") {
    const content = value["content"];
    return { type, content: typeof content === "string" ? content : blocks(content, ["text", "image"], tally, depth + 1) };
  }
  // `url` og `file` ville fått leverandøren til å hente noe på jobbens vegne - aldri.
  return refuse("source_not_allowed");
}

/** Base64-bilde av en tillatt type hvis innhold ikke begynner slik formatet gjør. */
function isMislabelledImage(source: unknown): boolean {
  if (!isObj(source) || source["type"] !== "base64" || typeof source["media_type"] !== "string" || typeof source["data"] !== "string") return false;
  const prefix = IMAGE_PREFIXES.get(source["media_type"]);
  return prefix !== undefined && !source["data"].startsWith(prefix);
}

function block(value: unknown, allowed: readonly string[], tally: Tally, depth: number): Obj {
  if (depth > MAX_DEPTH) return refuse("body_too_deep");
  if (!isObj(value)) return refuse("messages_invalid");
  const type = value["type"];
  if (typeof type !== "string" || !allowed.includes(type)) return refuse("content_block_not_allowed");
  switch (type) {
    case "text":
      return { type, text: str(value["text"], "messages_invalid"), ...(Array.isArray(value["citations"]) ? { citations: value["citations"] } : {}), ...cacheControl(value) };
    case "image":
      // Bilde merket som en tillatt type, men med annet innhold (f.eks. en JPEG merket PNG i en notatbok): byttes med en kort tekst, som PDF. Innholdet går aldri videre, og kjøringen stopper ikke.
      if (isMislabelledImage(value["source"])) return { type: "text", text: MISLABELLED_IMAGE_PLACEHOLDER, ...cacheControl(value) };
      return { type, source: source(value["source"], "image", tally, depth), ...cacheControl(value) };
    case "document":
      // PDF (base64): blokken byttes med en kort tekst, i meldingsinnhold og i verktøyresultater. `text`- og `content`-kilder går videre; `url`/`file` nektes under.
      if (isObj(value["source"]) && value["source"]["type"] === "base64") return { type: "text", text: PDF_PLACEHOLDER, ...cacheControl(value) };
      return {
        type, source: source(value["source"], "document", tally, depth),
        ...(typeof value["title"] === "string" ? { title: value["title"] } : {}), ...(typeof value["context"] === "string" ? { context: value["context"] } : {}),
        ...(isObj(value["citations"]) ? { citations: { enabled: value["citations"]["enabled"] === true } } : {}), ...cacheControl(value)
      };
    case "tool_use":
      return { type, id: str(value["id"], "messages_invalid"), name: str(value["name"], "messages_invalid"), input: isObj(value["input"]) ? value["input"] : refuse("messages_invalid"), ...cacheControl(value) };
    case "tool_result": {
      const content = value["content"];
      return {
        type, tool_use_id: str(value["tool_use_id"], "messages_invalid"),
        ...(content === undefined ? {} : { content: typeof content === "string" ? content : blocks(content, ["text", "image", "document"], tally, depth + 1) }),
        ...(value["is_error"] === true ? { is_error: true } : {}), ...cacheControl(value)
      };
    }
    case "thinking":
      return { type, thinking: str(value["thinking"], "messages_invalid"), signature: str(value["signature"], "messages_invalid") };
    case "redacted_thinking":
      return { type, data: str(value["data"], "messages_invalid") };
    default:
      return refuse("content_block_not_allowed");
  }
}

function blocks(value: unknown, allowed: readonly string[], tally: Tally, depth: number): Obj[] {
  if (!Array.isArray(value)) return refuse("messages_invalid");
  return value.map((entry) => block(entry, allowed, tally, depth));
}

const MESSAGE_BLOCKS = ["text", "image", "document", "tool_use", "tool_result", "thinking", "redacted_thinking"] as const;

function messages(value: unknown, tally: Tally): Obj[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) return refuse("messages_invalid");
  return value.map((message) => {
    if (!isObj(message)) return refuse("messages_invalid");
    const role = message["role"];
    if (role !== "user" && role !== "assistant" && role !== "system") return refuse("messages_invalid");
    const content = message["content"];
    // Claude Code (CLI 2.1.357, beta `per-turn-control`) setter `output_config` også per melding: kun `effort` følger med.
    const turn = message["output_config"];
    return {
      role, content: typeof content === "string" ? content : blocks(content, MESSAGE_BLOCKS, tally, 0),
      ...(isObj(turn) && typeof turn["effort"] === "string" ? { output_config: { effort: turn["effort"] } } : {})
    };
  });
}

function system(value: unknown): string | Obj[] {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return refuse("system_invalid");
  return value.map((entry) => {
    if (!isObj(entry) || entry["type"] !== "text") return refuse("system_invalid");
    return { type: "text", text: str(entry["text"], "system_invalid"), ...cacheControl(entry) };
  });
}

function tools(value: unknown): Obj[] {
  if (!Array.isArray(value) || value.length > MAX_TOOLS) return refuse("tools_invalid");
  return value.map((tool) => {
    if (!isObj(tool)) return refuse("tools_invalid");
    // Kun klientverktøy (utført i sandboxen): et `type`-felt betyr at leverandøren definerer eller utfører verktøyet (web_search, web_fetch, code_execution, ...).
    if (tool["type"] !== undefined && tool["type"] !== "custom") return refuse("tool_type_not_allowed");
    const schema = tool["input_schema"];
    if (!isObj(schema)) return refuse("tools_invalid");
    return { name: str(tool["name"], "tools_invalid"), ...(typeof tool["description"] === "string" ? { description: tool["description"] } : {}), input_schema: schema, ...cacheControl(tool) };
  });
}

function toolChoice(value: unknown): Obj {
  if (!isObj(value)) return refuse("tool_choice_invalid");
  const type = value["type"];
  if (type !== "auto" && type !== "any" && type !== "tool" && type !== "none") return refuse("tool_choice_invalid");
  return { type, ...(type === "tool" ? { name: str(value["name"], "tool_choice_invalid") } : {}), ...(typeof value["disable_parallel_tool_use"] === "boolean" ? { disable_parallel_tool_use: value["disable_parallel_tool_use"] } : {}) };
}

function thinking(value: unknown): Obj {
  if (!isObj(value)) return refuse("thinking_invalid");
  const type = value["type"];
  if (type !== "enabled" && type !== "adaptive" && type !== "disabled") return refuse("thinking_invalid");
  const budget = value["budget_tokens"];
  if (budget !== undefined && (!Number.isInteger(budget) || (budget as number) < 1)) return refuse("thinking_invalid");
  return { type, ...(type === "enabled" && budget !== undefined ? { budget_tokens: budget } : {}), ...(typeof value["display"] === "string" ? { display: value["display"] } : {}) };
}

function outputConfig(value: unknown): Obj {
  if (!isObj(value)) return refuse("output_config_invalid");
  const effort = value["effort"];
  const format = value["format"];
  if (effort !== undefined && typeof effort !== "string") return refuse("output_config_invalid");
  if (format !== undefined && (!isObj(format) || format["type"] !== "json_schema" || !isObj(format["schema"]))) return refuse("output_config_invalid");
  return { ...(effort !== undefined ? { effort } : {}), ...(format !== undefined ? { format: { type: "json_schema", schema: (format as Obj)["schema"] } } : {}) };
}

/** Kun opprydding på leverandørens side (`clear_*`); `compact_*` ville startet egne, ekstra modellkall. */
function contextManagement(value: unknown): Obj {
  if (!isObj(value) || !Array.isArray(value["edits"]) || Object.keys(value).some((key) => key !== "edits")) return refuse("context_management_invalid");
  return {
    edits: (value["edits"] as unknown[]).map((edit) => {
      if (!isObj(edit) || typeof edit["type"] !== "string" || !/^clear_[a-z0-9_]{1,60}$/.test(edit["type"])) return refuse("context_management_invalid");
      return edit;
    })
  };
}

const finite = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : refuse("param_invalid"));

function build(raw: Obj): SanitizedRelayBody {
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) refuse("body_key_not_allowed");
  const model = raw["model"];
  if (typeof model !== "string" || !MODEL_NAME.test(model)) refuse("model_invalid");
  const maxTokens = raw["max_tokens"];
  if (!Number.isInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > 1_000_000) refuse("max_tokens_invalid");
  if (raw["stream"] !== undefined && typeof raw["stream"] !== "boolean") refuse("stream_invalid");
  const tally: Tally = { media: 0, binaryChars: 0 };
  const out: Obj = { model, max_tokens: maxTokens, messages: messages(raw["messages"], tally) };
  if (raw["system"] !== undefined) out["system"] = system(raw["system"]);
  if (raw["tools"] !== undefined) out["tools"] = tools(raw["tools"]);
  if (raw["tool_choice"] !== undefined) out["tool_choice"] = toolChoice(raw["tool_choice"]);
  if (raw["stream"] !== undefined) out["stream"] = raw["stream"];
  if (raw["thinking"] !== undefined) out["thinking"] = thinking(raw["thinking"]);
  if (raw["output_config"] !== undefined) out["output_config"] = outputConfig(raw["output_config"]);
  if (raw["context_management"] !== undefined) out["context_management"] = contextManagement(raw["context_management"]);
  if (raw["temperature"] !== undefined) out["temperature"] = finite(raw["temperature"]);
  if (raw["top_p"] !== undefined) out["top_p"] = finite(raw["top_p"]);
  if (raw["top_k"] !== undefined) out["top_k"] = finite(raw["top_k"]);
  if (raw["stop_sequences"] !== undefined) {
    const stops = raw["stop_sequences"];
    if (!Array.isArray(stops) || stops.length > 16 || stops.some((stop) => typeof stop !== "string")) refuse("param_invalid");
    out["stop_sequences"] = stops;
  }
  // `metadata` sendes aldri videre (CLI-en legger en bruker-id der; leverandøren trenger den ikke).
  // Tekst-tokens: bytene av hele kroppen som sendes, minus base64-tegnene som er talt som media over (base64 er ASCII: ett tegn er minst én byte, så vi trekker aldri fra mer enn de fyller).
  const textBytes = Buffer.byteLength(JSON.stringify(out), "utf8") - tally.binaryChars;
  return { body: out, model: model as string, maxTokens: maxTokens as number, stream: raw["stream"] === true, estimatedInputTokens: Math.ceil(textBytes / 3) + tally.media };
}

/** Bygger kroppen som sendes videre, eller nekter med en årsakskode. Kaster aldri. */
export function sanitizeRelayBody(raw: unknown): RelaySanitizeResult {
  if (!isObj(raw)) return { ok: false, reason: "body_not_object" };
  try {
    return { ok: true, value: build(raw) };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.reason };
    return { ok: false, reason: "messages_invalid" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tokenbruk fra svaret
// ---------------------------------------------------------------------------------------------------------------------

export interface RelayUsageReport {
  /** `true` kun når hele svaret er sett og tokenbruken er kjent. */
  complete: boolean;
  usage: ModelUsage | null;
  stopReason: string | null;
}

export interface RelayUsageMeter {
  push(chunk: Uint8Array): void;
  report(): RelayUsageReport;
}

interface RawUsage { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown }
const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** Siste kjente verdi per felt (`message_delta` kan bære kumulative tall). */
function merge(into: { input?: number; output?: number; read?: number; write?: number }, raw: unknown): void {
  if (!isObj(raw)) return;
  const u = raw as RawUsage;
  const input = count(u.input_tokens);
  const output = count(u.output_tokens);
  const read = count(u.cache_read_input_tokens);
  const write = count(u.cache_creation_input_tokens);
  if (input !== undefined) into.input = input;
  if (output !== undefined) into.output = output;
  if (read !== undefined) into.read = read;
  if (write !== undefined) into.write = write;
}

/** Størst mulig ikke-strømmet svar vi leser bruken fra; lengre = ukjent bruk (reservasjonen bokføres). */
const MAX_JSON_BYTES = 8 * 1024 * 1024;

export function createRelayUsageMeter(stream: boolean): RelayUsageMeter {
  const decoder = new TextDecoder();
  const seen: { input?: number; output?: number; read?: number; write?: number } = {};
  let stopReason: string | null = null;
  let ended = false;
  let broken = false;
  let line = "";
  let json = "";

  const onData = (data: string): void => {
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObj(event)) return;
    if (event["type"] === "message_start" && isObj(event["message"])) merge(seen, event["message"]["usage"]);
    else if (event["type"] === "message_delta") {
      merge(seen, event["usage"]);
      const delta = event["delta"];
      if (isObj(delta) && typeof delta["stop_reason"] === "string") stopReason = delta["stop_reason"];
    } else if (event["type"] === "message_stop") ended = true;
    else if (event["type"] === "error") broken = true;
  };

  return {
    push(chunk) {
      if (broken) return;
      const text = decoder.decode(chunk, { stream: true });
      if (!stream) {
        json += text;
        if (json.length > MAX_JSON_BYTES) { broken = true; json = ""; }
        return;
      }
      let start = 0;
      for (let at = text.indexOf("\n", start); at >= 0; at = text.indexOf("\n", start)) {
        const whole = (line + text.slice(start, at)).replace(/\r$/, "");
        line = "";
        start = at + 1;
        if (whole.startsWith("data:")) onData(whole.slice(5).trim());
      }
      line += text.slice(start);
      if (line.length > SSE_MAX_LINE_CHARS) { broken = true; line = ""; }
    },
    report() {
      if (!stream && !broken && !ended) {
        try {
          const body = JSON.parse(json) as unknown;
          if (isObj(body)) {
            merge(seen, body["usage"]);
            if (typeof body["stop_reason"] === "string") stopReason = body["stop_reason"];
            ended = true;
          }
        } catch {
          // Ufullstendig kropp: bruken er ukjent.
        }
      }
      const known = seen.input !== undefined && seen.output !== undefined;
      const usage = seen.input === undefined ? null : anthropicUsage({
        input_tokens: seen.input, output_tokens: seen.output ?? 0,
        ...(seen.read !== undefined ? { cache_read_input_tokens: seen.read } : {}), ...(seen.write !== undefined ? { cache_creation_input_tokens: seen.write } : {})
      });
      return { complete: !broken && ended && known && stopReason !== null, usage, stopReason };
    }
  };
}
