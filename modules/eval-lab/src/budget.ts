import { computeAdaptiveRetryMaxTokens, costOre, type PricingTable, type TokenRate } from "@jarvis/model-gateway";

/**
 * WP-EV4: kostnadsporten før hvert modellkall. Anslaget er med vilje for HØYT: ett token er minst én byte, hele prompten prises som skriving til prompt-cache (dyreste innsats-sats), og det regnes med gatewayens
 * verste kjede (to forsøk mot samme leverandør ved forbigående feil, pluss ett utvidet forsøk ved avkortet tomt svar). Priser er bare de EKSPLISITTE radene: standardsatsen for ukjente leverandører brukes aldri.
 */
const MAX_ATTEMPTS = 3;
const PROMPT_OVERHEAD_BYTES = 128;

export const explicitRate = (table: PricingTable, provider: string, model: string): TokenRate | undefined => table.rates[`${provider}:${model}`] ?? table.rates[provider];

/** En rad på 0 øre er en kjent gratis vei (lokal eller gratis-tier); alt annet er betalt. */
export const isFreeRate = (rate: TokenRate): boolean => rate.input_per_1k_ore === 0 && rate.output_per_1k_ore === 0;

export function estimateCallOre(table: PricingTable, provider: string, model: string, prompt: string, maxTokens: number): number {
  const inputTokens = Buffer.byteLength(prompt, "utf8") + PROMPT_OVERHEAD_BYTES;
  const retryCeiling = computeAdaptiveRetryMaxTokens({ text: "", provider, model, usage: { input_tokens: 0, output_tokens: maxTokens } }, { max_tokens: maxTokens });
  const outputTokens = maxTokens * (MAX_ATTEMPTS - 1) + retryCeiling;
  return costOre(table, provider, model, { input_tokens: inputTokens * MAX_ATTEMPTS, output_tokens: outputTokens, cache_write_tokens: inputTokens * MAX_ATTEMPTS });
}

export const nokToOre = (nok: number): number => Math.round(nok * 100);
export const oreToNok = (ore: number): number => Math.round(ore) / 100;
