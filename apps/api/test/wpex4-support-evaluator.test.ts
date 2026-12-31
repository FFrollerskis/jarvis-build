import { describe, expect, it } from "vitest";
import type { CompleteInput } from "@jarvis/model-gateway";
import { gatewayInjectionReviewer, q26SupportEvaluator } from "../src/expert-verification.ts";

/** WP-EX4: uavhengighetsregelen (Q-26 gjenbrukt) og adapteren for modellkontrollen, hver for seg. Ingen nettverk, ingen database. */
type Evidence = Parameters<typeof q26SupportEvaluator>[0][number];
const NOW = new Date("2026-12-01T12:00:00.000Z");
const source = (over: Partial<Evidence> = {}): Evidence => ({
  source_id: "src-a",
  primary: true,
  kind: "official_primary",
  publisher: "Example Authority",
  locator: "https://example.org/a",
  checksum_sha256: "a".repeat(64),
  published_at: "2025-01-01",
  retrieved_at: "2026-11-01T00:00:00.000Z",
  ...over
});
const second = (over: Partial<Evidence> = {}): Evidence => source({ source_id: "src-b", primary: false, kind: "standard_body", publisher: "Example Standards Body", locator: "https://example.net/b", checksum_sha256: "b".repeat(64), ...over });
const third = (over: Partial<Evidence> = {}): Evidence => second({ source_id: "src-c", publisher: "Example Institute", locator: "https://example.com/c", checksum_sha256: "c".repeat(64), ...over });
const met = (evidence: Evidence[]): boolean => q26SupportEvaluator(evidence, NOW).met;

describe("q26SupportEvaluator", () => {
  it("to uavhengige kilder med en primærkilde holder; tre uten primærkilde holder; færre gjør ikke", () => {
    expect(met([source(), second()])).toBe(true);
    expect(met([second(), third()])).toBe(false);
    expect(met([second(), third(), source({ primary: false, publisher: "Example Board", locator: "https://example.edu/d", checksum_sha256: "d".repeat(64) })])).toBe(true);
    expect(q26SupportEvaluator([source()], NOW)).toEqual({ met: false, reason: "too_few_independent_sources" });
    expect(q26SupportEvaluator([], NOW)).toEqual({ met: false, reason: "no_counted_support" });
  });

  it.each<[string, Evidence]>([
    ["samme utgiver", second({ publisher: "Example Authority" })],
    ["samme registrerbare domene", second({ locator: "https://www.example.org/other" })],
    ["identisk innhold", second({ checksum_sha256: "a".repeat(64) })]
  ])("to kopier av samme opphav (%s) teller som én", (_name, copy) => {
    expect(met([source(), copy])).toBe(false);
  });

  it("interne dokumenter og egne opplastinger har én opprinnelse (kan ikke bekrefte hverandre)", () => {
    const internal = (id: string, checksum: string, kind: Evidence["kind"] = "company_internal"): Evidence =>
      source({ source_id: id, kind, publisher: null, locator: `internal:${id}`, checksum_sha256: checksum.repeat(64), published_at: null });
    expect(met([internal("one", "a"), internal("two", "b")])).toBe(false);
    expect(met([internal("one", "a"), internal("two", "b", "user_provided")])).toBe(false);
    // et internt dokument pluss en uavhengig offentlig kilde teller som to
    expect(met([internal("one", "a"), second()])).toBe(true);
  });
});

describe("gatewayInjectionReviewer", () => {
  const capture = async (request: { excluded_providers: string[]; restricted: boolean; segments?: string }): Promise<CompleteInput> => {
    const calls: CompleteInput[] = [];
    const reviewer = gatewayInjectionReviewer({
      tenant_id: "tenant-a",
      gateway: {
        complete: async (input) => {
          calls.push(input);
          return { provider: "scripted", model: "m", structured_output: { flagged: [] } };
        }
      }
    });
    const response = await reviewer.review({ task: "TASK", segments: request.segments ?? '[{"i":0,"text":"plain text"}]', excluded_providers: request.excluded_providers, restricted: request.restricted });
    expect(response).toEqual({ provider: "scripted", model: "m", structured: { flagged: [] } });
    return calls[0] as CompleteInput;
  };

  it("sender instruksen som system og segmentene som data, med krav om strukturert svar", async () => {
    const input = await capture({ excluded_providers: [], restricted: false });
    expect(input).toMatchObject({ tenant_id: "tenant-a", purpose: "CRITIQUE", required_capabilities: ["structured_output"], sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", task_id: "expert-injection-review" });
    expect(input.request.system).toBe("TASK");
    expect(input.request.messages).toEqual([{ role: "user", content: '[{"i":0,"text":"plain text"}]' }]);
    expect(input).not.toHaveProperty("excludeProviders");
  });

  it("begrenset materiale sendes kun som SECRET_RESTRICTED (lokal modell)", async () => {
    expect((await capture({ excluded_providers: [], restricted: true })).sensitivity).toBe("SECRET_RESTRICTED");
  });

  it("segmentenes eget innhold hever følsomheten selv når pakken ikke er begrenset", async () => {
    const levelOf = async (text: string): Promise<string | undefined> => (await capture({ excluded_providers: [], restricted: false, segments: JSON.stringify([{ i: 0, text }]) })).sensitivity;
    expect(await levelOf("Kunden har en avtale med oss.")).toBe("BUSINESS_CONFIDENTIAL");
    expect(await levelOf("Vedlagt ligger en lønnsslipp.")).toBe("SECRET_RESTRICTED");
  });

  it("utelukker byggerens leverandør og hele leverandørgruppen", async () => {
    expect((await capture({ excluded_providers: ["anthropic"], restricted: false })).excludeProviders).toEqual(["anthropic"]);
    expect((await capture({ excluded_providers: ["gemini", "openai"], restricted: false })).excludeProviders).toEqual(["gemini", "gemma_hosted", "gemma_local", "openai"]);
    expect((await capture({ excluded_providers: ["gemma_local"], restricted: false })).excludeProviders).toEqual(["gemini", "gemma_hosted", "gemma_local"]);
  });
});
