/**
 * WP-SECFIX5 (F3-2, P4a): ÉN felles sjekk av om et stykke minneinnhold er dekket av eierens EGNE ord. `memory.propose` (D-369,
 * `ownerStatesMemory` i verktøylaget) og samtaleuttrekkets sporbarhetssperre (D-428, `tracesToOwnerText`) bruker NØYAKTIG denne
 * funksjonen, så de to veiene til automatisk, betrodd minne stiller samme krav: både ANTALL og ANDEL av innholdets betydningsbærende
 * ord må stå i eierens ord. Før dette holdt ETT delt ord for uttrekket, så en kandidat som delte bare «leverandør» med eierens ytring
 * (men bar et kontonummer ingen hadde sagt) ble lagret som betrodd, aktivt minne.
 *
 * Deterministisk (ingen LLM), fail-closed: ingen betydningsbærende ord i innholdet gir `false` (det finnes ingenting eieren kan ha
 * sagt). Avhengighetsretningen: `@jarvis/tool-gateway` avhenger av `@jarvis/memory`, ikke omvendt, så funksjonen bor her og
 * `ownerStatesMemory` kaller den.
 */
export const MIN_SUPPORT_RATIO = 0.6;
export const MIN_SUPPORTED_TOKENS = 2;

const STOPWORDS: ReadonlySet<string> = new Set([
  "og", "som", "har", "det", "den", "det", "til", "med", "for", "ikke", "men", "eller", "han", "hun", "jeg", "meg", "min", "mitt", "mine",
  "the", "and", "that", "with", "has", "have", "for", "his", "her", "are", "was", "this", "tobias", "bruker", "eieren"
]);

function tokens(text: string, extraFiller?: ReadonlySet<string>): string[] {
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !STOPWORDS.has(t) && extraFiller?.has(t) !== true);
}

/** Enkel prefiks-«stamme» så bøyning (barn/barna, liker/likte) ikke gir falske avslag. */
const stem = (t: string): string => t.slice(0, Math.min(t.length, 5));

/**
 * Sant når innholdets betydningsbærende ord (>= 3 tegn, ikke fyllord) er dekket av eierens tekst: minst `MIN_SUPPORTED_TOKENS` av dem
 * OG minst `MIN_SUPPORT_RATIO` av alle. `extraFiller` er ekstra fyllord som ikke skal telle som betydningsbærende i innholdet
 * (uttrekkets «brukeren»/«samtalen»-formuleringer); uten den er oppførselen NØYAKTIG den `ownerStatesMemory` alltid har hatt.
 */
export function ownerTextSupports(content: string, ownerText: string, extraFiller?: ReadonlySet<string>): boolean {
  if (typeof content !== "string" || typeof ownerText !== "string") return false;
  const contentTokens = tokens(content, extraFiller);
  if (contentTokens.length === 0) return false;
  const ownerStems = new Set(tokens(ownerText).map(stem));
  const supported = contentTokens.filter((t) => ownerStems.has(stem(t))).length;
  return supported >= MIN_SUPPORTED_TOKENS && supported / contentTokens.length >= MIN_SUPPORT_RATIO;
}
