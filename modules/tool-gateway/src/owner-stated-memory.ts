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
/** Linjer som starter med «>», «|» eller «›» (sitert tekst i e-post og chat); et blankt punktskrifttegn (U+2800) regnes som mellomrom. */
const QUOTED_LINE = /^(?:[^\S\r\n\u2028\u2029]|\u2800)*[>＞|｜›].*$/gmu;
/** Styretegn som skiller linjer (loddrett tabulator, sideskift, U+001C-U+001E, U+0085): de blir linjeskift, ikke mellomrom, så en sitert linje etter dem fortsatt kjennes igjen. */
const LINE_BREAK_CONTROLS = "\u000B\u000C\u001C\u001D\u001E\u0085";
/**
 * Et sitat som åpnes og lukkes med en apostrof. En apostrof rett etter en bokstav eller et tall er ingen åpning; rett foran en bokstav eller et tall er den inne i ordet («don't»), og en genitiv etter s, x eller z
 * («Lars' bil») er inne i sitatet når det lukkes senere uten en ny åpning imellom.
 */
const apostropheSpan = (open: string, close: string): string =>
  `(?<![\\p{L}\\p{N}])${open}(?:[^${close}]|${close}(?=[\\p{L}\\p{N}])|(?<=[sxzSXZ])${close}(?![\\p{L}\\p{N}])(?=(?:[^${open}${close}]|(?<=[\\p{L}\\p{N}])${close})*${close}(?![\\p{L}\\p{N}])))*${close}(?![\\p{L}\\p{N}])`;
/**
 * Tekst i anførselstegn (alle vanlige former og kodesnutter i backticks). Et anførselstegn som ikke kan være en apostrof, regnes til slutten av meldingen når det ikke lukkes (tvil gir karantene);
 * en enslig, uavsluttet apostrof er bare en apostrof. Backtick-gruppa lukkes av samme antall backticks (kodeblokker).
 */
const QUOTED_SPAN = new RegExp([
  "«[^»]*(?:»|$)", "»[^»«]*«", "‹[^›]*(?:›|$)", "›[^›‹]*‹",
  "“[^”]*(?:”|$)", "„[^“”]*(?:[“”]|$)", "‟[^”‟]*(?:[”‟]|$)", "‚[^‘]*(?:‘|$)", "‛[^’‛]*(?:[’‛]|$)",
  "「[^」]*(?:」|$)", "『[^』]*(?:』|$)", "｢[^｣]*(?:｣|$)", "❛[^❜]*(?:❜|$)", "❝[^❞]*(?:❞|$)", "〝[^〞〟]*(?:[〞〟]|$)", "＂[^＂]*(?:＂|$)",
  "《[^》]*(?:》|$)", "[〈\u2329][^〉\u232A]*(?:[〉\u232A]|$)", "❮[^❯]*(?:❯|$)", "❬[^❭]*(?:❭|$)", "❰[^❱]*(?:❱|$)", "⟨[^⟩]*(?:⟩|$)", "⟪[^⟫]*(?:⟫|$)", "﹁[^﹂]*(?:﹂|$)", "﹃[^﹄]*(?:﹄|$)",
  "⹂[^“”‟]*(?:[“”‟]|$)", "<<[\\s\\S]*?(?:>>|$)", "｀[^｀]*(?:｀|$)",
  "(`+)(?:(?!\\1)[\\s\\S])*(?:\\1|$)",
  "(?<![\\p{L}\\p{N}])[\"”][^\"”]*(?:[\"”]|$)",
  apostropheSpan("'", "'"), apostropheSpan("‘", "’"), apostropheSpan("‘", "‘"), apostropheSpan("’", "’"), apostropheSpan("＇", "＇"), apostropheSpan("´", "´")
].join("|"), "gu");

/** Treffene byttes ut med mellomrom, så alle andre tegn beholder plassen sin. */
const blank = (text: string, pattern: RegExp): string => text.replace(pattern, (match) => " ".repeat(match.length));

/**
 * Det av meldingen som er eierens egne ord: intensjonen må stå her. Usynlige tegn og styretegn kan ikke flytte et «>» bort fra linjestarten.
 * To lesninger, og et tegn er eierens bare når begge lar det stå: (1) sitat-spennene regnes i hele meldingen, så et sitat som åpnes på en sitert linje, også dekker fortsettelsen;
 * (2) de siterte linjene fjernes først, så et anførselstegn på en av dem ikke parer seg bort med et senere.
 * WP-SECFIX29: brukes også av `read-egress.ts` (eierens ord i et oppslag som sendes ut).
 */
export const unquoted = (message: string): string => {
  const text = message.replace(UNSEEN, "").replace(CONTROL_CHARS, (control) => (LINE_BREAK_CONTROLS.includes(control) ? "\n" : " "));
  const spans = blank(text, QUOTED_SPAN);
  const lines = blank(blank(text, QUOTED_LINE), QUOTED_SPAN);
  return Array.from({ length: text.length }, (_, i) => (spans[i] === lines[i] ? spans[i] : " ")).join("");
};

/**
 * WP-SECFIX5 (P4a): støttekravet (antall OG andel av betydningsbærende ord, pluss konkrete verdier) bor nå i `@jarvis/memory` (`ownerTextSupports`) og deles med samtaleuttrekkets
 * sporbarhetssperre; denne funksjonen legger til det som er særegent for `memory.propose`: «husk»-intensjonen, kort melding og kort innhold.
 * I en tainted tur (eller når taint-tilstanden er ukjent - fail-closed) kreves ALLE ord i eierens ord, nektelser begge veier og hvert tall, tegn og tallord skrevet av eieren;
 * kun `tainted: false` gir det vanlige andelskravet. Emnet avgjør aldri godkjenningen (se `ownerStatedSubject`).
 * WP-SECFIX30: i en melding med innlimt innhold måles lengdegrensen på HELE meldingen (`pasted_message_chars`), ikke bare på eierens del av den.
 */
export function ownerStatesMemory(userMessage: string | undefined, subject: string, content: string, turn: { tainted?: boolean | undefined; pasted_message_chars?: number | undefined } = {}): boolean {
  if (typeof userMessage !== "string" || userMessage.trim().length === 0 || userMessage.length > MAX_USER_MESSAGE_CHARS) return false;
  if ((turn.pasted_message_chars ?? 0) > MAX_USER_MESSAGE_CHARS) return false;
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
  turn: { tainted?: boolean | undefined; pasted_message_chars?: number | undefined } = {}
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
