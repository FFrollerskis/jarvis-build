// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { InjectionReviewer, SupportEvaluator, SupportEvidence } from "@jarvis/expert-registry";
import { deriveIndependenceKey, evaluateEvidence, normalizeOriginKey, normalizeVerificationPolicy, type ClaimEvidence } from "@jarvis/knowledge";
import { classifyContentSensitivity, maxSensitivity, type CompleteInput } from "@jarvis/model-gateway";
import type { ModelResult } from "@jarvis/provider-adapters";

/**
 * WP-EX4: de EKTE portene bak verifikasjonen av ekspertpakker (flagget `JARVIS_EXPERT_VERIFY`, lest i eier-CLI-en; støtteregelen brukes også ved levering i api-ens ekspertoppslag, `expert-lookup-wiring.ts`).
 *  - STØTTE: regelen er Q-26 fra kunnskaps-claim-maskineriet (`evaluateEvidence`, gjenbrukt uendret): minst to UAVHENGIGE kilder og en primærkilde, eller minst tre uavhengige. Uavhengighet: utgiveren er opphavet, og kilder på samme registrerbare
 *    domene, med identisk innhold (sjekksum) eller interne dokumenter (bedriftens egne og brukerens egne opplastinger: ÉN opprinnelse) slås sammen.
 *  - MODELLKONTROLL (valgfri): går KUN gjennom `ModelGateway` (ingen leverandør-SDK). Systeminstruksen er bibliotekets faste tekst; pakketeksten sendes som data i brukermeldingen. Begrenset materiale (lisensiert, internt eller snevrere scope) går kun
 *    til en lokal modell; byggerens leverandør (og søsken i samme gruppe) utelukkes, og biblioteket kontrollerer uansett hvem som faktisk svarte.
 */
export const q26SupportEvaluator: SupportEvaluator = (evidence, now) => {
  const rows: ClaimEvidence[] = [];
  for (const e of evidence) {
    const independence_key = originOf(() => deriveIndependenceKey({ source_ref: e.locator, upstream_origin: e.publisher }));
    // En kilde uten identifiserbart opphav teller aldri.
    if (independence_key === null) continue;
    rows.push({
      stance: "supports",
      independence_key,
      links: linksOf(e),
      is_primary: e.primary,
      published_at: e.published_at === null ? null : new Date(e.published_at),
      retrieved_at: new Date(e.retrieved_at),
      retracted: false
    });
  }
  const result = evaluateEvidence(rows, normalizeVerificationPolicy(), now);
  return { met: result.rule_met, reason: result.rule_met ? "ok" : result.reasons[0] ?? "rule_not_met" };
};

const originOf = (derive: () => string): string | null => {
  try {
    return derive();
  } catch {
    return null;
  }
};

/** Identiteter kilden deler med andre uavhengig av hva byggeren deklarerte. */
function linksOf(e: SupportEvidence): string[] {
  const links = [`hash:${e.checksum_sha256}`];
  if (e.kind === "company_internal" || e.kind === "user_provided") links.push("origin-group:internal");
  const locator = originOf(() => normalizeOriginKey(e.locator));
  if (locator !== null) links.push(locator);
  return links;
}

/** Leverandører i samme gruppe utelukkes sammen (samme gruppering som biblioteket, som uansett kontrollerer den faktiske leverandøren). */
const PROVIDER_GROUPS: ReadonlyArray<readonly string[]> = Object.freeze([Object.freeze(["gemini", "gemma_hosted", "gemma_local"])]);
const withSiblings = (providers: readonly string[]): string[] => [...new Set(providers.flatMap((p) => PROVIDER_GROUPS.find((g) => g.includes(p)) ?? [p]))];

const REVIEW_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["flagged"],
  properties: { flagged: { type: "array", items: { type: "integer", minimum: 0 }, maxItems: 41 } }
});

export interface ReviewerGateway {
  complete(input: CompleteInput): Promise<Pick<ModelResult, "provider" | "model" | "structured_output">>;
}

export function gatewayInjectionReviewer(input: { readonly gateway: ReviewerGateway; readonly tenant_id: string }): InjectionReviewer {
  return {
    async review(request) {
      const excluded = withSiblings(request.excluded_providers);
      const result = await input.gateway.complete({
        tenant_id: input.tenant_id,
        session_id: "cli-expert-registry",
        task_id: "expert-injection-review",
        purpose: "CRITIQUE",
        sensitivity: request.restricted ? "SECRET_RESTRICTED" : maxSensitivity("PUBLIC_OR_LOW_SENSITIVITY", classifyContentSensitivity({ texts: [request.segments] }).sensitivity),
        required_capabilities: ["structured_output"],
        ...(excluded.length === 0 ? {} : { excludeProviders: excluded }),
        timeoutMs: 60_000,
        request: { system: request.task, messages: [{ role: "user", content: request.segments }], max_tokens: 800, structured_schema: REVIEW_SCHEMA as Record<string, unknown> }
      });
      return { provider: result.provider, model: result.model, structured: result.structured_output };
    }
  };
}
