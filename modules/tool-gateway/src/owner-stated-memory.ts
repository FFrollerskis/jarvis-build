import type { MemorySpace } from "@jarvis/contracts";
import { containsSecret } from "@jarvis/core";
import { itemSensitivity, neutralSubject, ownerSupport, ownerTextSupports, type ItemSensitivity } from "@jarvis/memory";

/**
 * D-369: DETERMINISTISK avgjørelse (ingen LLM) av om et modellforslag til minne (`memory.propose`) er noe EIEREN selv uttrykkelig
 * ba om i DENNE samtaleturen. Er det det, kan forslaget godkjennes automatisk (eieren har allerede gitt «godkjenningen» i selve
 * meldingen - ingen kunstig ekstra sperre for eier, D-41). Er det IKKE det (modellen har selv funnet på det, eller innholdet stammer
 * fra et verktøyresultat/e-post/web), forblir det i karantene og krever manuell godkjenning i dashbordet (regel 7).
 *
 * Alle tre må holde (fail closed ved tvil):
 *   1. eierens melding inneholder en eksplisitt «husk»-intensjon utenfor sitater (sitert tekst og linjer som starter med «>» er andres ord),
 *   2. meldingen er kort (en innlimt e-post/dokument kan ikke «bære» et forslag gjennom automatikken),
 *   3. forslagets innhold er dekket av eierens egne ord (de fleste betydningsbærende ord finnes i meldingen) og er kort.
 * Innhold som modellen har hentet fra en ubetrodd kilde finnes per definisjon ikke i eierens melding og feiler dermed (3).
 *
 * Avgjørelsen er OM forslaget blir betrodd, ikke HVA som lagres (se `ownerStatedMemory`).
 */
const MAX_USER_MESSAGE_CHARS = 600;
const MAX_CONTENT_CHARS = 400;

const INTENT = /(^|[^\p{L}])(husk|husk\s+at|husk\s+dette|ikke\s+glem|ikke\s+glemme|lagre|ta\s+vare\s+på|noter(\s+deg)?|remember|don'?t\s+forget|keep\s+in\s+mind|note\s+that)([^\p{L}]|$)/iu;

/** Tegn uten synlig form (samme mengde som støttekontrollen fjerner fra eierens tekst): de lagres ikke, så minnet er det eieren ser. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Styretegn utenom tabulator og linjeskift (skrivelaget avviser dem). */
const CONTROL_CHARS = /[^\P{Cc}\t\n\r]/gu;
/** Linjer som starter med «>» (sitert tekst i e-post og chat). */
const QUOTED_LINE = /^[^\S\r\n\u2028\u2029]*>.*$/gmu;
/**
 * Tekst i anførselstegn: «…», »…«, “…”, „…“, "…", '…' og ‘…’. Et anførselstegn rett etter en bokstav eller et tall er en apostrof eller et tommetegn, ikke en åpning.
 * Et uavsluttet «, “ eller " regnes til slutten av meldingen (tvil gir karantene); et enkelt, uavsluttet ' er en apostrof.
 */
const QUOTED_SPAN = /«[^»]*(?:»|$)|»[^»«]*«|“[^”]*(?:”|$)|„[^“”]*(?:[“”]|$)|(?<![\p{L}\p{N}])["”][^"”]*(?:["”]|$)|(?<![\p{L}\p{N}])'(?:[^']|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])‘(?:[^’]|’(?=[\p{L}\p{N}]))*’(?![\p{L}\p{N}])/gu;

/** Det av meldingen som er eierens egne ord: intensjonen må stå her. */
const unquoted = (message: string): string => message.replace(UNSEEN, "").replace(QUOTED_LINE, "").replace(QUOTED_SPAN, " ");

/**
 * WP-SECFIX5 (P4a): støttekravet (antall OG andel av betydningsbærende ord, pluss konkrete verdier) bor nå i `@jarvis/memory` (`ownerTextSupports`) og deles med samtaleuttrekkets
 * sporbarhetssperre; denne funksjonen legger til det som er særegent for `memory.propose`: «husk»-intensjonen, kort melding og kort innhold.
 * I en tainted tur (eller når taint-tilstanden er ukjent - fail-closed) kreves ALLE ord i eierens ord, nektelser begge veier og hvert tall, tegn og tallord skrevet av eieren;
 * kun `tainted: false` gir det vanlige andelskravet. Emnet avgjør aldri godkjenningen (se `ownerStatedSubject`).
 */
export function ownerStatesMemory(userMessage: string | undefined, subject: string, content: string, turn: { tainted?: boolean | undefined } = {}): boolean {
  if (typeof userMessage !== "string" || userMessage.trim().length === 0 || userMessage.length > MAX_USER_MESSAGE_CHARS) return false;
  if (typeof content !== "string" || content.trim().length === 0 || content.length > MAX_CONTENT_CHARS) return false;
  if (typeof subject !== "string" || subject.trim().length === 0) return false;
  if (!INTENT.test(unquoted(userMessage))) return false;
  return ownerTextSupports(content, userMessage, undefined, { requireAll: turn.tainted !== false });
}

/**
 * Emnet et godkjent forslag lagres under. I en tainted tur (eller med ukjent taint) brukes modellens emne ALDRI: det er en nøytral nøkkel avledet av det
 * LAGREDE innholdet, så modellen verken kan velge hvilket faktum som overskrives eller sette sammen eierens ord til noe eieren ikke sa. I en ren tur
 * beholdes modellens emne når verdiene i det er eierens. Emnet lagres og vises sammen med minnet.
 */
export function ownerStatedSubject(userMessage: string, subject: string, content: string, turn: { tainted?: boolean | undefined } = {}): string {
  if (turn.tainted !== false) return neutralSubject(content);
  return ownerSupport(userMessage).field(subject) ? subject : neutralSubject(content);
}

/** Eierens melding slik den lagres ordrett: `undefined` når den er tom, lengre enn innholdsgrensen eller bærer en kjent hemmelighet. */
function verbatimMessage(userMessage: string): string | undefined {
  const text = userMessage.replace(UNSEEN, "").replace(CONTROL_CHARS, " ").trim();
  return text.length === 0 || text.length > MAX_CONTENT_CHARS || containsSecret(text) ? undefined : text;
}

export interface OwnerStatedMemory {
  subject: string;
  content: string;
  /** Nivået minnet aldri lagres lavere enn: regnet av det modellen OPPRINNELIG foreslo (D-378). */
  sensitivity_floor: ItemSensitivity;
}

/**
 * Det som lagres som betrodd minne, eller `undefined` (da går modellens forslag til karantene, som ethvert annet).
 *
 * I en tainted tur (eller med ukjent taint) lagres ALDRI modellens tekst eller emne som betrodd minne: innholdet er eierens egen melding, ordrett, og emnet
 * avledes av den. En ren tur lagrer modellens tekst og emne (etter kontrollen over). Av modellens øvrige felt beholdes bare typen (et fast sett verdier).
 * Følsomheten regnes også av modellens opprinnelige emne og innhold, så et helse- eller økonomiemne ikke forsvinner når teksten eller emnet byttes.
 */
export function ownerStatedMemory(
  userMessage: string | undefined,
  space: MemorySpace,
  subject: string,
  content: string,
  turn: { tainted?: boolean | undefined } = {}
): OwnerStatedMemory | undefined {
  if (!ownerStatesMemory(userMessage, subject, content, turn)) return undefined;
  const stored = turn.tainted === false ? content : verbatimMessage(userMessage!);
  if (stored === undefined) return undefined;
  return {
    subject: ownerStatedSubject(userMessage!, subject, stored, turn),
    content: stored,
    // Emnet er ikke begrenset før gatewayens skjema: klipp det, så klassifiseringen (NFKC) har en fast øvre grense.
    sensitivity_floor: itemSensitivity(space, { subject: subject.slice(0, 400), content })
  };
}
