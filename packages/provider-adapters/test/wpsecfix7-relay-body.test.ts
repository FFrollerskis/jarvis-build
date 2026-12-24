import { describe, expect, it, vi } from "vitest";
import { AnthropicAdapter, createRelayUsageMeter, filterRelayBetas, RELAY_BETA_ALLOWLIST, sanitizeRelayBody } from "../src/index.ts";

/** Formen Claude Code (CLI 2.1.357, `--bare -p`) sendte mot en lokal prøveleverandør: samme nøkler, egne verdier. */
const cliRequest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: "claude-sonnet-5-5",
  max_tokens: 128_000,
  stream: true,
  system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } }],
  tools: [
    { name: "Read", description: "read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } } } },
    { name: "Edit", description: "edit a file", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "Change old to new", cache_control: { type: "ephemeral" } }], output_config: { effort: "low" } },
    { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "sig" }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a", source: { type: "url" } } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "old" }] }] }
  ],
  metadata: { user_id: "person-x" },
  thinking: { type: "adaptive", display: "omitted" },
  output_config: { effort: "medium" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  ...over
});

const clean = (body: Record<string, unknown>) => {
  const result = sanitizeRelayBody(body);
  if (!result.ok) throw new Error(`uventet avslag: ${result.reason}`);
  return result.value;
};
const reason = (body: unknown): string => {
  const result = sanitizeRelayBody(body);
  return result.ok ? "ok" : result.reason;
};
const estimate = (content: unknown[]): number => clean(cliRequest({ messages: [{ role: "user", content }] })).estimatedInputTokens;

describe("sanitizeRelayBody: det CLI-en sender går gjennom", () => {
  it("beholder modell, meldinger, verktøy (også verktøy-input med ordet source), tenkning, effekt og clear_*", () => {
    const value = clean(cliRequest());
    expect(value.model).toBe("claude-sonnet-5-5");
    expect(value.maxTokens).toBe(128_000);
    expect(value.stream).toBe(true);
    const messages = value.body["messages"] as Array<Record<string, unknown>>;
    expect(messages.map((m) => m["role"])).toEqual(["user", "assistant", "user"]);
    expect(messages[0]!["output_config"]).toEqual({ effort: "low" });
    expect((messages[1]!["content"] as Array<Record<string, unknown>>)[1]!["input"]).toEqual({ file_path: "a", source: { type: "url" } });
    expect(value.body["context_management"]).toEqual({ edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
    expect(value.body["thinking"]).toEqual({ type: "adaptive", display: "omitted" });
  });

  it("sender aldri metadata videre, og cache_control bygges alltid på nytt (ingen ttl, ingen scope)", () => {
    const value = clean(cliRequest());
    expect(value.body["metadata"]).toBeUndefined();
    expect(value.body["system"]).toEqual([{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } }]);
    expect(JSON.stringify(value.body)).not.toContain("ttl");
    expect(JSON.stringify(value.body)).not.toContain("global");
  });

  it("output_config, tenkning og tool_choice bygges på nytt: bare kjente felter sendes videre, også per melding", () => {
    const schema = { type: "object" };
    const value = clean(cliRequest({
      output_config: { effort: "high", task_budget: { type: "tokens", total: 9 }, format: { type: "json_schema", schema, name: "x" } },
      thinking: { type: "enabled", budget_tokens: 2_048, extra: 1 },
      tool_choice: { type: "auto", extra: true },
      messages: [{ role: "user", content: "x", output_config: { effort: "low", task_budget: 1 } }]
    }));
    expect(value.body["output_config"]).toStrictEqual({ effort: "high", format: { type: "json_schema", schema } });
    expect(value.body["thinking"]).toStrictEqual({ type: "enabled", budget_tokens: 2_048 });
    expect(value.body["tool_choice"]).toStrictEqual({ type: "auto" });
    expect((value.body["messages"] as Array<Record<string, unknown>>)[0]!["output_config"]).toStrictEqual({ effort: "low" });
    expect(reason(cliRequest({ output_config: { effort: 1 } }))).toBe("output_config_invalid");
  });

  const plain = (): number => estimate([{ type: "text", text: "x" }]);
  const PNG_DATA = `iVBORw0KGgo${"A".repeat(100_000)}`;

  it("anslaget teller bilder for seg, ikke som tekst", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_DATA } };
    const withImage = estimate([{ type: "text", text: "x" }, image]);
    // Bilder regnes med leverandørens tak (4 784 tokens i høy oppløsning), uansett hvor stor base64-strengen er.
    expect(withImage - plain()).toBeGreaterThanOrEqual(4_784);
    expect(withImage - plain()).toBeLessThan(5_000);
  });

  it.each([
    ["et tekstdokument", { type: "document", source: { type: "text", media_type: "text/plain", data: "a".repeat(90_000) } }],
    ["et verktøy-input med et felt som heter data", { type: "tool_use", id: "toolu_9", name: "Write", input: { data: "a".repeat(90_000) } }],
    ["et dokument med innhold", { type: "document", source: { type: "content", content: "a".repeat(90_000) } }],
    ["en redigert tenkeblokk", { type: "redacted_thinking", data: "a".repeat(90_000) }]
  ])("lange data-felt som ikke er bilder eller PDF telles som tekst: %s", (_name, block) => {
    expect(estimate([block]) - plain()).toBeGreaterThanOrEqual(30_000);
  });

  it("tekst regnes på UTF-8-bytes, ikke tegn: flerbytetegn gir høyere anslag enn samme antall ASCII-tegn", () => {
    const ascii = estimate([{ type: "text", text: "a".repeat(30_000) }]);
    const wide = estimate([{ type: "text", text: "€".repeat(30_000) }]);
    expect(wide - ascii).toBeGreaterThanOrEqual(19_000);
  });

  it("base64-data trekkes fra bare én gang og bare når det er talt som media: et bilde pluss lang tekst teller begge", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_DATA } };
    const text = { type: "text", text: "b".repeat(90_000) };
    expect(estimate([image, text]) - estimate([image])).toBeGreaterThanOrEqual(30_000);
    expect(estimate([image, text]) - estimate([text])).toBeLessThan(5_000);
  });

  it("uten stream er stream false og feltet utelates", () => {
    const value = clean(cliRequest({ stream: undefined }));
    expect(value.stream).toBe(false);
    expect("stream" in value.body).toBe(false);
  });
});

describe("sanitizeRelayBody: PDF (base64-dokument) sendes aldri videre (leverandøren tar betalt per side)", () => {
  const PDF_DATA = `JVBERi0x${"A".repeat(5_000)}`;
  const pdf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF_DATA }, title: "rapport.pdf", ...over });
  const read = { type: "text", text: "PDF file read: /work/rapport.pdf" };
  /** Slik den pinnede CLI-en sender en lest PDF: `document` inne i `tool_result`, ved siden av en kort tekst. */
  const result = (content: unknown[], over: Record<string, unknown> = {}): Record<string, unknown> => ({ type: "tool_result", tool_use_id: "toolu_1", content, ...over });
  const sent = (content: unknown[]): unknown[] => (clean(cliRequest({ messages: [{ role: "user", content }] })).body["messages"] as Array<{ content: unknown[] }>)[0]!.content;
  const placeholder = { type: "text", text: expect.stringContaining("PDF utelatt") };

  it("i meldingsinnholdet byttes blokken med en kort tekst, og cache_control beholdes (bygget på nytt)", () => {
    const [first, second] = sent([pdf({ cache_control: { type: "ephemeral", ttl: "1h" } }), pdf()]);
    expect(first).toStrictEqual({ ...placeholder, cache_control: { type: "ephemeral" } });
    expect(second).toStrictEqual(placeholder);
  });

  it("i tool_result (slik CLI-en sender den) byttes blokken, og resten av resultatet går uendret videre", () => {
    const [block] = sent([result([read, pdf()], { cache_control: { type: "ephemeral" } })]);
    expect(block).toStrictEqual({ ...result([read, placeholder]), cache_control: { type: "ephemeral" } });
  });

  it("ingenting av innholdet finnes i det som sendes, og anslaget avhenger ikke av PDF-ens størrelse", () => {
    const content = (data: string) => [result([read, pdf({ source: { type: "base64", media_type: "application/pdf", data } })]), pdf({ source: { type: "base64", media_type: "application/pdf", data } })];
    const body = clean(cliRequest({ messages: [{ role: "user", content: content(PDF_DATA) }] }));
    expect(JSON.stringify(body.body)).not.toContain("JVBERi0");
    expect(JSON.stringify(body.body)).not.toContain("base64");
    const huge = estimate(content("A".repeat(4_000_000)));
    expect(huge).toBe(estimate(content("A")));
    expect(huge).toBeLessThan(1_000);
  });
});

describe("sanitizeRelayBody: nekter alt som lar leverandøren gjøre noe for jobben", () => {
  it.each(["mcp_servers", "container", "fallbacks", "speed", "service_tier", "inference_geo", "betas", "anything_else"])("toppnøkkelen %s nektes", (key) => {
    expect(reason(cliRequest({ [key]: [] }))).toBe("body_key_not_allowed");
  });

  it.each(["web_search_20250305", "web_fetch_20250910", "code_execution_20250825", "bash_20250124", "mcp_toolset"])("verktøytypen %s (leverandørdefinert) nektes", (type) => {
    expect(reason(cliRequest({ tools: [{ type, name: "x", input_schema: {} }] }))).toBe("tool_type_not_allowed");
  });

  it("et verktøy uten input_schema nektes, og type «custom» er tillatt", () => {
    expect(reason(cliRequest({ tools: [{ name: "x" }] }))).toBe("tools_invalid");
    expect(reason(cliRequest({ tools: [{ type: "custom", name: "x", input_schema: {} }] }))).toBe("ok");
  });

  it.each([
    ["bilde med url", { type: "image", source: { type: "url", url: "https://exfil.invalid/x" } }],
    ["bilde med fil-id", { type: "image", source: { type: "file", file_id: "file_1" } }],
    ["dokument med url", { type: "document", source: { type: "url", url: "https://exfil.invalid/x" } }],
    ["dokument med bilde-url inni innholdet", { type: "document", source: { type: "content", content: [{ type: "image", source: { type: "url", url: "https://exfil.invalid/x" } }] } }],
    ["bilde-url inni et verktøyresultat", { type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "url", url: "https://exfil.invalid/x" } }] }],
    ["en PDF merket som bilde inni et verktøyresultat", { type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" } }] }]
  ])("%s nektes", (_name, block) => {
    expect(reason(cliRequest({ messages: [{ role: "user", content: [block] }] }))).toBe("source_not_allowed");
  });

  const STARTS: Record<string, string> = { "image/jpeg": "/9j/4AAQ", "image/png": "iVBORw0KGgoAAAA", "image/gif": "R0lGODlh", "image/webp": "UklGRgAA" };
  it.each(Object.keys(STARTS))("bilder av typen %s går videre", (media) => {
    const image = { type: "image", source: { type: "base64", media_type: media, data: STARTS[media] } };
    const value = clean(cliRequest({ messages: [{ role: "user", content: [image] }] }));
    expect((value.body["messages"] as Array<Record<string, unknown>>)[0]!["content"]).toStrictEqual([image]);
  });

  it.each(Object.keys(STARTS))("innhold som ikke starter som %s byttes med en kort tekst og sendes aldri", (media) => {
    const placeholder = { type: "text", text: "[Bilde utelatt: innholdet stemmer ikke med oppgitt type.]" };
    for (const data of ["JVBERi0xLjQ=", "AAAA", "", STARTS[media === "image/png" ? "image/gif" : "image/png"]!]) {
      const image = { type: "image", source: { type: "base64", media_type: media, data }, cache_control: { type: "ephemeral" } };
      const nested = { type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: { type: "base64", media_type: media, data } }] };
      const value = clean(cliRequest({ messages: [{ role: "user", content: [image, nested] }] }));
      expect((value.body["messages"] as Array<Record<string, unknown>>)[0]!["content"]).toStrictEqual([
        { ...placeholder, cache_control: { type: "ephemeral" } },
        { type: "tool_result", tool_use_id: "t", content: [placeholder] }
      ]);
      if (data !== "") expect(JSON.stringify(value.body)).not.toContain(data);
    }
  });

  it.each(["application/pdf", "text/html", "text/plain; charset=utf-8", 1, undefined])("tekstdokument med media_type %s nektes: kun text/plain går videre", (media) => {
    const document = { type: "document", source: { type: "text", media_type: media, data: "x" } };
    expect(reason(cliRequest({ messages: [{ role: "user", content: [document] }] }))).toBe("source_not_allowed");
  });

  it.each(["server_tool_use", "web_search_tool_result", "mcp_tool_use", "container_upload", "search_result", "tool_reference"])("innholdsblokken %s nektes", (type) => {
    expect(reason(cliRequest({ messages: [{ role: "user", content: [{ type }] }] }))).toBe("content_block_not_allowed");
  });

  it("andre roller, tom meldingsliste og feil form nektes", () => {
    expect(reason(cliRequest({ messages: [{ role: "developer", content: "x" }] }))).toBe("messages_invalid");
    expect(reason(cliRequest({ messages: [] }))).toBe("messages_invalid");
    expect(reason(cliRequest({ system: [{ type: "image" }] }))).toBe("system_invalid");
    expect(reason(cliRequest({ tool_choice: { type: "server" } }))).toBe("tool_choice_invalid");
    expect(reason(cliRequest({ thinking: { type: "max" } }))).toBe("thinking_invalid");
    expect(reason(cliRequest({ output_config: { format: { type: "url" } } }))).toBe("output_config_invalid");
    expect(reason("nope")).toBe("body_not_object");
    expect(reason(cliRequest({ max_tokens: 0 }))).toBe("max_tokens_invalid");
    expect(reason(cliRequest({ max_tokens: 1.5 }))).toBe("max_tokens_invalid");
    expect(reason(cliRequest({ model: "../x y" }))).toBe("model_invalid");
    expect(reason(cliRequest({ stream: "yes" }))).toBe("stream_invalid");
    expect(reason(cliRequest({ temperature: "hot" }))).toBe("param_invalid");
  });

  it("komprimering på leverandørens side (ekstra modellkall) nektes; kun clear_* slipper gjennom", () => {
    expect(reason(cliRequest({ context_management: { edits: [{ type: "compact_20260112" }] } }))).toBe("context_management_invalid");
    expect(reason(cliRequest({ context_management: { edits: [], trigger: 1 } }))).toBe("context_management_invalid");
  });

  it("en kropp med dypt nøstede innholdsblokker nektes i stedet for å tømme stakken", () => {
    let content: unknown = [{ type: "text", text: "x" }];
    for (let i = 0; i < 20_000; i += 1) content = [{ type: "tool_result", tool_use_id: "t", content }];
    expect(reason(cliRequest({ messages: [{ role: "user", content }] }))).not.toBe("ok");
  });
});

/** De åtte navnene Claude Code (2.1.286 og 2.1.357) sendte mot en lokal prøveleverandør. */
const CAPTURED_BETAS = [
  "claude-code-20250219", "context-management-2025-06-27", "effort-2025-11-24", "interleaved-thinking-2025-05-14",
  "mid-conversation-system-2026-04-07", "per-turn-control-2026-07-01", "prompt-caching-scope-2026-01-05", "thinking-token-count-2026-05-13"
];
/** Betaer som endrer pris eller lar leverandøren utføre noe: aldri videre. */
const FORBIDDEN_BETAS = ["context-1m-2025-08-07", "fast-mode-2026-02-01", "server-side-fallback-2026-07-01", "mcp-client-2025-04-04", "files-api-2025-04-14", "code-execution-2025-08-25"];

describe("filterRelayBetas: anthropic-beta videresendes kun fra tillatelseslisten", () => {
  it("alle fangede navn slipper gjennom i klientens rekkefølge", () => {
    expect([...RELAY_BETA_ALLOWLIST].sort()).toEqual(CAPTURED_BETAS);
    const header = [...CAPTURED_BETAS].reverse().join(",");
    expect(filterRelayBetas(header)).toEqual({ value: header, dropped: 0 });
  });

  it.each(FORBIDDEN_BETAS)("%s droppes og telles", (name) => {
    expect(filterRelayBetas(`effort-2025-11-24,${name}`)).toEqual({ value: "effort-2025-11-24", dropped: 1 });
  });

  it("bare ukjente gir ingen header; tom, manglende og mellomrom tåles; gjentakelser sendes én gang", () => {
    expect(filterRelayBetas("x-1,y-2")).toEqual({ value: undefined, dropped: 2 });
    expect(filterRelayBetas(undefined)).toEqual({ value: undefined, dropped: 0 });
    expect(filterRelayBetas(" , ")).toEqual({ value: undefined, dropped: 0 });
    expect(filterRelayBetas(" effort-2025-11-24 , effort-2025-11-24 ,CONTEXT-MANAGEMENT-2025-06-27")).toEqual({ value: "effort-2025-11-24", dropped: 1 });
  });

  it("adapteren filtrerer selv: det som går til leverandøren er aldri mer enn listen", async () => {
    const sent: Array<Record<string, string>> = [];
    vi.stubGlobal("fetch", async (_url: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers);
      return new Response("{}");
    });
    try {
      const adapter = new AnthropicAdapter(["test", "key"].join("-"), "claude-sonnet-5-5", "http://127.0.0.1:1");
      const relay = (anthropicBeta: string | undefined) => adapter.relayMessages({ body: {}, signal: new AbortController().signal, ...(anthropicBeta !== undefined ? { anthropicBeta } : {}) });
      await relay("context-1m-2025-08-07,effort-2025-11-24");
      await relay("fast-mode-2026-02-01");
      await relay(undefined);
      expect(sent.map((h) => h["anthropic-beta"])).toEqual(["effort-2025-11-24", undefined, undefined]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

const sse = (events: unknown[]): Uint8Array => new TextEncoder().encode(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""));
const START = { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 } } };
const DELTA = { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } };
const STOP = { type: "message_stop" };

describe("createRelayUsageMeter", () => {
  it("leser hele bruken fra en strøm, også når den kommer delt midt i linjer og tegn", () => {
    const bytes = sse([START, { type: "content_block_delta", delta: { type: "text_delta", text: "æøå" } }, DELTA, STOP]);
    for (const size of [1, 7, 64]) {
      const meter = createRelayUsageMeter(true);
      for (let i = 0; i < bytes.length; i += size) meter.push(bytes.slice(i, i + size));
      expect(meter.report()).toEqual({ complete: true, stopReason: "end_turn", usage: { input_tokens: 150, output_tokens: 42, cached_tokens: 20, cache_write_tokens: 30 } });
    }
  });

  it.each([
    ["uten message_stop", [START, DELTA]],
    ["uten stop_reason", [START, STOP]],
    ["uten bruk for utdata", [{ type: "message_start", message: { usage: { input_tokens: 5 } } }, { type: "message_delta", delta: { stop_reason: "end_turn" } }, STOP]],
    ["med en feilhendelse", [START, DELTA, { type: "error", error: { type: "overloaded_error" } }, STOP]],
    ["uten message_start", [DELTA, STOP]]
  ])("er ufullstendig %s", (_name, events) => {
    const meter = createRelayUsageMeter(true);
    meter.push(sse(events));
    expect(meter.report().complete).toBe(false);
  });

  it("en linje lengre enn taket gjør bruken ukjent", () => {
    const meter = createRelayUsageMeter(true);
    meter.push(sse([START]));
    meter.push(new TextEncoder().encode(`data: ${"x".repeat(1_100_000)}`));
    meter.push(sse([DELTA, STOP]));
    expect(meter.report().complete).toBe(false);
  });

  it("leser bruken fra et ikke-strømmet svar, og er ufullstendig når kroppen er avkuttet", () => {
    const body = JSON.stringify({ content: [], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 3 } });
    const whole = createRelayUsageMeter(false);
    whole.push(new TextEncoder().encode(body));
    expect(whole.report()).toEqual({ complete: true, stopReason: "end_turn", usage: { input_tokens: 9, output_tokens: 3 } });
    const cut = createRelayUsageMeter(false);
    cut.push(new TextEncoder().encode(body.slice(0, body.length - 5)));
    expect(cut.report()).toEqual({ complete: false, stopReason: null, usage: null });
  });
});
