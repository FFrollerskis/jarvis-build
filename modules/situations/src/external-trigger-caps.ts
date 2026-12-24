import { clipUtf16Safe } from "@jarvis/core";

/**
 * WP-SECFIX9 (R-HIGH): tak på det EKSTERNE parter kan utløse i Situation Engine. Rene konstanter og rene funksjoner (ingen I/O, ingen database) - all SQL og all levering ligger i `service.ts`, så hele regelsettet
 * kan leses og testes uten Postgres.
 *
 * Bakgrunn: en ekstern avsender (en e-post, et bankoppslag) kan i dag styre HVOR MANGE «Jarvis foreslår handling»-varsler eieren får (ett per støttesak), HVA de sier (emnet siteres ordrett), og HVOR MANGE autonome
 * handlinger en eier-binding utfører (ingen grense). Tre regler lukker det, alle i deterministisk kode (aldri prompt):
 *  1. Avsendertak: høyst `MAX_SENDER_NOTICES_PER_DAY` enkeltvarsler per avsender-bøtte og `MAX_EXTERNAL_NOTICES_PER_DAY` totalt for eksternt utløste forslag per UTC-døgn; resten samles i ETT samlevarsel med antall
 *     (aldri stille droppet: situasjonene står i køen). Infra og alt som ikke er avsenderstyrt påvirkes ikke.
 *  2. Døgntak per auto-ACT-binding (`DEFAULT_MAX_ACTS_PER_DAY`, eierens egen verdi på bindingen) og et tak per sveip (`MAX_AUTO_ACT_PER_SWEEP`); et nådd tak gir ETT eiervarsel og stopper bindingen resten av døgnet (fail-closed).
 *  3. Eksternt sitert tekst i varselet er EN linje uten kontroll-/formattegn og kuttes til `EXTERNAL_EXCERPT_MAX_CHARS` tegn.
 * Døgn = UTC-kalenderdøgn (som den daglige sveipen): grensen kan gi inntil dobbelt tak over en midnattsgrense (dokumentert i runbooken).
 */

/** Standard døgntak per auto-ACT-binding (speiler `DEFAULT 10` på `situation_autonomy_policies.max_acts_per_day`, 305; låst av en test). */
export const DEFAULT_MAX_ACTS_PER_DAY = 10;
/** Øvre grense eieren kan sette på `max_acts_per_day` (speiler DB-CHECK-en i 305). */
export const MAX_ACTS_PER_DAY_LIMIT = 500;
/** Høyst så mange auto-ACT-forsøk (claims) per sveip og (tenant, rom), uansett antall bindinger. */
export const MAX_AUTO_ACT_PER_SWEEP = 25;
/** SQL-`LIMIT` på kandidatutvalget til auto-ACT: utvalget er aldri ubegrenset (eldst først). */
export const AUTO_ACT_SCAN_LIMIT = 200;

/** Enkeltvarsler per avsender-bøtte og UTC-døgn for eksternt utløste forslag. */
export const MAX_SENDER_NOTICES_PER_DAY = 3;
/** Enkeltvarsler totalt for ALLE avsenderstyrte forslag per UTC-døgn (avsender-bøtten er grov: en tak over alle bøtter stopper også en spredning over mange kontakter). */
export const MAX_EXTERNAL_NOTICES_PER_DAY = 10;
/** Samlevarsler per UTC-døgn og (tenant, rom): flere enn dette blir stående som `held` til neste døgn (aldri tapt, aldri ubegrenset). */
export const MAX_HELD_SUMMARIES_PER_DAY = 3;
/** Høyst så mange tegn av en avsenderstyrt tekst i et varsel (alt over kuttes med «…»). */
export const EXTERNAL_EXCERPT_MAX_CHARS = 80;

/** Etter så mange minutter uten `act_result` regnes en claim som hengende, og eieren varsles (ingen automatisk gjenutførelse). */
export const STUCK_ACT_NOTICE_AFTER_MINUTES = 30;
/** Høyst så mange varsler om hengende claims (sendeforsøk, vellykket eller ikke) per leveringssyklus og (tenant, rom): en krasj som etterlater mange claims kan ikke fylle eierens Telegram. Ingen samlemelding: claims over grensen står i køen (ett varsel per claim) og tas i neste syklus; en rad som ikke sendes automatisk på nytt (verken `succeeded` eller `failed`) bruker ingen plass. */
export const MAX_STUCK_ACT_NOTICES_PER_CYCLE = 5;

// Regel for de tre eiervarslene (samlevarsel, taksvarsel, hengende claim): teksten er en REN FUNKSJON av det nøkkelen i `tool_executions` er bundet til, så et nytt forsøk alltid sender nøyaktig samme forespørsel.
// Ellers avviser ToolGateway forsøket med `idempotency_key_reuse_mismatch` når `JARVIS_TOOL_REQUEST_DIGEST=enforce`, og varselet kommer aldri. Derfor ingen løpende tellinger, gjeldende tak, klokkeslett eller alder i teksten.

/** Prefiks på nøkkelen til samlevarselet mot `tool_executions` (selve nøkkelen er bundet til mengden situasjoner/anker, se `deliverHeldSummary`). */
export const HELD_SUMMARY_KEY_PREFIX = "situation-held-summary:";
export const AUTO_ACT_CAP_KEY_PREFIX = "situation-autoact-cap:";
export const STUCK_ACT_KEY_PREFIX = "situation-stuck-act:";

/**
 * Tegn som aldri skal stå i en sitert, ubetrodd tekst, bestemt av Unicode-egenskaper og ikke av en håndskrevet liste (en liste blir alltid utdatert): kontrolltegn (Cc: C0/C1), formattegn (Cf: null-bredde, retningsstyring, myk bindestrek, arabiske/syriske tallformat, tag-tegn m.fl.),
 * linje- og avsnittsskille (Zl/Zp) og alle «standard-ignorerbare» kodepunkt (Default_Ignorable_Code_Point: bl.a. hangul-fyllere, variasjonsvelgere, kombinerende grafemforbinder og reserverte kodepunkt i de ignorerbare blokkene). Vanlige blanke (Zs, tabulator osv.) fanges av `\s`-sjekken i `toSingleLine`.
 * De blir til ett mellomrom. Kjent kosmetisk virkning: ZWJ og variasjonsvelgere fjernes også, så en sammensatt emoji deles i enkeltsymboler; teksten er en sitert, ubetrodd kant og skal ikke bære skjulte tegn.
 */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** U+2800 (blankt blindeskrift-mønster) ser blankt ut, men er et symbol (So) og dermed verken kontroll-, format-, blankt eller standard-ignorerbart: det tas med som eneste enkelttegn. */
const BRAILLE_PATTERN_BLANK = 0x2800;

function isControlOrFormat(cp: number, ch: string): boolean {
  return cp === BRAILLE_PATTERN_BLANK || CONTROL_OR_FORMAT.test(ch);
}

/**
 * Ubetrodd tekst -> EN linje: alle linjeskift, tabulatorer, kontroll-/formattegn, usynlige (standard-ignorerbare) tegn og alle slags blanke (inkludert smale/brede mellomrom og U+2800) blir ett vanlig mellomrom, gjentatte mellomrom slås sammen, og kantene trimmes.
 * Rekkefølgen bevares; ingen tegn legges til. En avsender kan dermed ikke lage en ny «linje» i varselet som ser ut som Jarvis' egne ord.
 */
export function toSingleLine(text: string): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isControlOrFormat(cp, ch) || /\s/u.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) out += " ";
    pendingSpace = false;
    out += ch;
  }
  return out;
}

/** Kutt til høyst `maxChars` UTF-16-enheter inkludert «…» (aldri midt i et surrogatpar). Ingen kutting når teksten er innenfor. */
export function clipExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${clipUtf16Safe(text, Math.max(0, maxChars - 1))}…`;
}

/** Domenenavn/skopnøkler i våre egne meldinger er Jarvis' egne identifikatorer, men renses likevel (bokstaver, tall, `_-:.`; kuttet): en uventet verdi kan aldri bære fritekst inn i en melding. */
export function safeLabel(value: string, max = 40): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.:-]/g, "_");
  return cleaned.length === 0 ? "ukjent" : cleaned.slice(0, max);
}

export interface HeldSummaryPart {
  domain: string;
  count: number;
}

/** Samlevarselet for eksternt utløste forslag som ikke fikk et eget varsel: KUN Jarvis' egne ord, antall per domene og domenenavn - ingen avsendertekst.
 * Alle tall kommer fra de holdte forslagene, altså fra mengden nøkkelen er bundet til (en situasjons domene er uforanderlig); ingen andre tellinger. */
export function buildHeldSummaryMessage(parts: readonly HeldSummaryPart[]): string {
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  const perDomain = [...parts].sort((a, b) => a.domain.localeCompare(b.domain)).map((p) => `${safeLabel(p.domain)}: ${p.count}`).join(", ");
  return `Jarvis har samlet ${total} forslag fra eksterne avsendere i køen uten å varsle hvert enkelt (${perDomain}). Åpne situasjonskøen for å se dem.`;
}

/** Eiervarselet når en auto-ACT-binding har nådd døgntaket: KUN Jarvis' egne ord og identifikatorer. ÉN gang per binding og døgn.
 * Varselet kan leveres en senere dag (pauset domene, feilet sending), så teksten navngir vinduets UTC-dato (`windowDay`, `YYYY-MM-DD`) og lover aldri noe om «resten av døgnet».
 * Alt i teksten (domene, skop, verktøy.handling, dato) står i nøkkelen. Antall og tak står IKKE i teksten: eieren kan endre taket, og flere forsøk kan bli talt, mellom to sendeforsøk. De leses på bindingen. */
export function buildAutoActCapMessage(domain: string, scopeKey: string, toolId: string, action: string, windowDay: string): string {
  const scope = scopeKey === "*" ? "" : ` (${safeLabel(scopeKey, 100)})`;
  return `Jarvis stoppet automatiske handlinger i domenet ${safeLabel(domain)}${scope} for døgnet ${safeLabel(windowDay, 10)} (UTC): døgntaket ble nådd for ${safeLabel(toolId)}.${safeLabel(action)}. Forslagene som ikke ble utført, ble stående i køen. Eieren ser antall og gjeldende tak på bindingen og kan endre det der (krever step-up).`;
}

/** Eiervarselet om en claim som henger etter en krasj midt i en ACT. Ingenting kjøres på nytt automatisk.
 * `minutes` er den faste terskelen (`STUCK_ACT_NOTICE_AFTER_MINUTES`), aldri claimens faktiske alder: nøkkelen er bundet til situasjonen og claimen, så teksten må være den samme ved hvert forsøk. */
export function buildStuckActMessage(situationId: string, domain: string, minutes: number): string {
  return `Jarvis har en handling som henger: situasjon ${safeLabel(situationId, 80)} (domene ${safeLabel(domain)}) har vært claimet i over ${minutes} minutter uten resultat. Ingenting kjøres på nytt automatisk. Eieren kan frigjøre claimen (release_stuck_act_claim) når det ikke finnes bevis for en utført handling.`;
}
