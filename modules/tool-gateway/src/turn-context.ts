import { sanitizeTaintSources } from "@jarvis/core";
import type { MeshToolMapping } from "./mesh-bridge.ts";
import { PASTED_INPUT_REASON, splitPastedContent } from "./pasted-content.ts";
import {
  SURFACE_LIMITS,
  SURFACE_TOOL_GRANTS,
  estimateSchemaTokens,
  type Surface,
  type SurfaceLimits
} from "./tool-manifest.ts";

/**
 * Del 3 (JARVIS-002/014/028): tilstand for ÉN samtaletur, eid av trusted lag (aldri modellen).
 *   - `taint`: settes når beslutningsgrunnlaget inneholder ubetrodd materiale (ubetrodd verktøyoutput, upålitelig kanal).
 *   - tellere + grenser per flate (kall per runde / totalt).
 * Taint kan bare gå EN vei innen en tur: en gang tainted, alltid tainted. Den er ikke en del av `IdentityContext` (som er .strict()).
 */
export class TurnTaint {
  private readonly reasonSet = new Set<string>();
  get tainted(): boolean {
    return this.reasonSet.size > 0;
  }
  get reasons(): string[] {
    return [...this.reasonSet];
  }
  mark(reason: string): void {
    this.reasonSet.add(reason);
  }
}

/**
 * WP-SECFIX5 (P3, P10): hvem SKREV teksten turen kjører på.
 *   - `owner_typed`: eieren skrev meldingen selv (web, Telegram) - eneste opprinnelse der `user_message` bærer eierens ord og kan brukes som «eierens uttrykte ønske».
 *   - `spoken`: talt tekst (STT-transkripsjon). En bevist ENHET er ikke en bevist TALER (mikrofonen står åpen; andre stemmer og opplesning kommer med): ikke eier-skrevet.
 *   - `job_prompt`: en bakgrunnsjobbs prompt - skrevet av MODELLEN i en annen tur (og kan ha vært tainted), aldri eierens ord.
 */
export type MessageOrigin = "owner_typed" | "spoken" | "job_prompt";

/**
 * WP-SECFIX29: eierens tale i DENNE turen (transkripsjonen etter tale-gatewayens ekkovakt) og alt som kan ha blitt lest opp i de siste turene (`last_reply`, se `ReadAloudMemory`). Et eget felt som KUN porten for
 * utgående oppslag (`decideTaintedRead`) leser: en transkripsjon er ikke skrevne ord og går aldri i `user_message` (som minnet bygger på) eller `message_origin`.
 */
export interface SpokenLookup {
  readonly transcript: string;
  readonly last_reply: string;
}

export interface TurnContext {
  /**
   * Eierens RÅ melding (redigert for hemmeligheter) - trusted: kommer fra grant-autentisert kanal, aldri fra modell/verktøy. WP-SECFIX5 (P3): fylt KUN når `message_origin === "owner_typed"` (eieren skrev den selv);
   * for talte turer og bakgrunnsjobber er den tom, så alt som bygger på «eierens melding» (`owner_stated`) ser at teksten IKKE er eierens ord.
   */
  user_message: string;
  /** WP-SECFIX5 (P3/P10): hvem skrev teksten turen kjører på. Utelatt (eldre/feilkoblede turer) regnes ikke som eierens ord (fail-closed i `owner_stated`). */
  message_origin: MessageOrigin;
  /** WP-SECFIX30: hele meldingens lengde, satt når den har innlimt innhold. Er den over minnegrensen, blir ingenting av turen aktivt minne: det gjenkjenningen ikke tok ut, kan også være innlimt. */
  pasted_message_chars?: number;
  /** WP-SECFIX29: settes KUN av samtalemotoren, for en talt tur med live transkripsjon (se `SpokenLookup`). */
  spoken_lookup?: SpokenLookup;
  surface: Surface;
  taint: TurnTaint;
  limits: SurfaceLimits;
  /** Samlede verktøykall så langt i turen. */
  calls: { total: number };
  /**
   * WP-N1 (fiks-runde 1, F-A2): `true` når turen er begrenset: samtalemotoren har låst den til SECRET_RESTRICTED (D-378: helse/finans, kun lokal modell) med begrenset-vakten (WP-N1-flagget) på, eller - uansett vakt, WP-SECFIX13 -
   * turen bygger på en begrenset bakgrunnsjobb. Settes KUN av trusted kode (samtalemotoren, aldri modellen/verktøyet). `MeshToolExecutor` sender `restrictedOrigin` videre til verktøykallene i en begrenset tur (denne eller `memory_floor`).
   */
  restricted?: true;
  /**
   * WP-SECFIX13 (D-378): turen har innhold som bare kan gå til lokal modell (tekst, historikk, minne eller et verktøytreff skyen ikke ville fått). Minneforslag modellen gjør med verktøyet i en slik tur lagres aldri lavere enn dette,
   * så de heller ikke går til en skymodell senere, og en bakgrunnsjobb delegert i turen får `restricted_origin`. Uavhengig av begrenset-vakten. Settes KUN av trusted kode (samtalemotoren), aldri av modellen eller verktøyet.
   */
  memory_floor?: "special";
  /**
   * WP-SECFIX16: svaret i turen bygger på data fra en tilkoblet tjeneste (et verktøykall i turen, eller et slikt svar i historikken). Lagres på svaret, så senere turer holdes på minst PRIVATE. Settes KUN av samtalemotoren.
   */
  connector_data?: true;
  /**
   * WP-SECFIX16/21: noe av det som ble sendt til modellen i turen var merket begrenset (`history_marked`), eller var en annen turs uferdige rad (`history_unsettled`). Arves av svaret, og fra WP-SECFIX27 av det modellen
   * gjør i turen: et minneforslag som ikke er eierens ord lagres strengest, og en delegert jobb får samme nivå som svaret (`history_origin`). Endrer ikke ruten. Settes KUN av samtalemotoren.
   */
  history_marked?: true;
  history_unsettled?: true;
}

/** WP-SECFIX27: hva i historikken en delegert bakgrunnsjobb bygger på (jobbkontraktens `history_origin`): merkede rader, eller en annen turs uferdige rad. Leveringen får samme nivå som turens eget svar. */
export type HistoryOrigin = "marked" | "unsettled";

/** Kanaler der selve inputen er upålitelig fra første stund (tale-transkripsjon: STT-feil, omgivelser, andres stemmer). */
const UNTRUSTED_INPUT_SURFACES: ReadonlySet<Surface> = new Set(["voice"]);

/** Hvem skrev teksten på en flate: tale er talt, bakgrunnsjobber kjører på modellskrevet prompt, alt annet (web, Telegram) skrev eieren selv. */
export function messageOriginFor(surface: Surface): MessageOrigin {
  return surface === "voice" ? "spoken" : surface === "background" ? "job_prompt" : "owner_typed";
}

export function createTurnContext(surface: Surface, userMessage: string): TurnContext {
  const taint = new TurnTaint();
  if (UNTRUSTED_INPUT_SURFACES.has(surface)) taint.mark(`untrusted_input:${surface}`);
  const message_origin = messageOriginFor(surface);
  // WP-SECFIX5 (P3): bare eierens EGNE ord går i `user_message`; talt tekst og jobbprompter er det ikke.
  // WP-SECFIX30: heller ikke innlimt innhold i en skrevet melding (e-post, sitat, dokument): turen starter ubetrodd, og bare teksten utenfor det innlimte er eierens (`splitPastedContent`).
  const split = message_origin === "owner_typed" ? splitPastedContent(userMessage) : undefined;
  if (split?.pasted === true) taint.mark(PASTED_INPUT_REASON);
  return { user_message: split?.ownText ?? "", message_origin, surface, taint, limits: SURFACE_LIMITS[surface], calls: { total: 0 }, ...(split?.pasted === true ? { pasted_message_chars: userMessage.length } : {}) };
}

/** Taint-grunnen som merker at turen starter tainted fordi historikken som sendes til modellen inneholder en merket rad (`messages.tainted`). Kildene er verktøy-id-er eller `input:<flate>`, aldri rå tekst. */
export const HISTORY_TAINT_PREFIX = "history_taint:";

/**
 * WP-SECFIX5 (P2): neste tur starter tainted når historikken som sendes til modellen inneholder en merket rad. `sources` er kildene fra de merkede radene (`taint_sources`); ugyldige former droppes (aldri rå tekst inn i en grunn),
 * og en merket rad uten gyldig kilde gir `history_taint:unknown` (turen blir tainted uansett: fail-closed). Taint kan bare gå EN vei innen en tur.
 */
export function markHistoryTaint(taint: TurnTaint, sources: ReadonlyArray<string>): void {
  const valid = sanitizeTaintSources(sources);
  if (valid.length === 0) taint.mark(`${HISTORY_TAINT_PREFIX}unknown`);
  for (const source of valid) taint.mark(`${HISTORY_TAINT_PREFIX}${source}`);
}

/**
 * WP-SECFIX5 (P1): proveniensen svaret fra denne turen skal lagres med. `undefined` = turen er ren (raden lagres umerket, NØYAKTIG som før). Ellers tainted, med kildene fra direkte ubetrodd output (`untrusted_output:<id>`),
 * historikken (`history_taint:<id>`, så taint følger samtalen) og upålitelig input (`untrusted_input:voice` -> `input:voice`). En ukjent grunn gir fortsatt en tainted tur, bare uten kilde.
 */
export function taintProvenanceOf(turn: Pick<TurnContext, "taint">): { sources: string[] } | undefined {
  if (turn.taint.tainted !== true) return undefined;
  const raw: string[] = [];
  for (const reason of turn.taint.reasons) {
    if (reason.startsWith("untrusted_output:")) raw.push(reason.replace(/^untrusted_output:/, ""));
    else if (reason.startsWith(HISTORY_TAINT_PREFIX)) raw.push(reason.replace(/^history_taint:/, ""));
    else if (reason.startsWith("untrusted_input:")) raw.push(`input:${reason.replace(/^untrusted_input:/, "")}`);
  }
  return { sources: sanitizeTaintSources(raw) };
}

/**
 * WP-SECFIX5 (P6): en LEVENDE visning av turen uten eierens ord (`JARVIS_MEMORY_AUTO_APPROVE=false`: da skal executoren aldri kunne regne noe som «eierens uttrykte ønske»). Visningen DELER alt med originalen via prototypen
 * (taint, tellere, grenser og - viktigst - en `restricted`-lås som settes ETTER at executoren er laget): den gamle kopien `{ ...turn, user_message: "" }` tok et øyeblikksbilde, så en lås satt senere i turen (jobbresultat fra en låst tur,
 * `RestrictedTurnMarker.lock`) nådde aldri executoren. `user_message` er skrivebeskyttet tom, og WP-SECFIX29: eierens tale (`spoken_lookup`) er skjult på samme måte, også når den settes etterpå.
 */
export function viewWithoutOwnerMessage(turn: TurnContext): TurnContext {
  return Object.create(turn, {
    user_message: { value: "", enumerable: true, writable: false, configurable: false },
    spoken_lookup: { value: undefined, enumerable: true, writable: false, configurable: false }
  }) as TurnContext;
}

/** Grensene for `ReadAloudMemory`: antall samtaler, antall talte turer per samtale og lengden på en turs tekst. Er en av de siste turene for lang, er det ukjent hva som ble lest opp (bekreftelse). */
export const READ_ALOUD_LIMITS = Object.freeze({ conversations: 100, turns: 3, chars: 40_000 });

/** Det som skiller en samtale fra en annen (historikken følger sesjonen). */
export interface ConversationRef {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id: string;
}

/** En talt tur: brukerraden den svarte på, alt klienten fikk (`undefined`: for langt til å huskes) og om turen ble fullført. */
interface ReadAloudTurn {
  readonly user_row: string;
  readonly text: string | undefined;
  readonly complete: boolean;
}

/**
 * WP-SECFIX29: alt de siste talte turene i en samtale sendte til klienten (hver modellrunde og merknadene, ikke bare det lagrede sluttsvaret). Alle turene som huskes regnes som lest opp, så eldre lyd som fortsatt
 * spilles er med, og teksten gjelder bare når den siste av dem er bundet til forrige brukerrad. Kun i minnet og avgrenset. Etter omstart, på en annen instans, etter en avbrutt eller ufullført tur, eller når en
 * annen tur har kommet imellom, finnes ingen passende oppføring: da teller ingen talte ord for utgående oppslag (bekreftelse).
 */
export class ReadAloudMemory {
  private readonly recent = new Map<string, ReadonlyArray<ReadAloudTurn>>();

  private keyOf(conversation: ConversationRef): string {
    return JSON.stringify([conversation.tenant_id, conversation.person_id, conversation.session_id]);
  }

  /** `userRow` er turens egen brukerrad, `text` alt klienten fikk, `complete: false` for en avbrutt eller feilet tur. Turer ut over `READ_ALOUD_LIMITS.turns` glemmes, de eldste først. */
  remember(conversation: ConversationRef, userRow: string, text: string, complete = true): void {
    const turn = { user_row: userRow, text: text.length > READ_ALOUD_LIMITS.chars ? undefined : text, complete };
    const turns = [...(this.recent.get(this.keyOf(conversation)) ?? []), turn].slice(-READ_ALOUD_LIMITS.turns);
    this.recent.delete(this.keyOf(conversation));
    this.recent.set(this.keyOf(conversation), turns);
    if (this.recent.size > READ_ALOUD_LIMITS.conversations) this.recent.delete(this.recent.keys().next().value!);
  }

  /**
   * Det som kan være lest opp rett før brukerraden `userMessageId`, eller `undefined` når det ikke kan avgjøres: forrige brukermelding i historikken er ikke den sist huskede, fullførte turens (ingen oppføring, en annen
   * rad eller en ukjent `userMessageId`), den har ikke nøyaktig ett lagret svar, eller en av de huskede turene var for lang. Ingen rader før gir tom tekst: ingenting er lest opp i samtalen.
   */
  heardBefore(conversation: ConversationRef, rows: ReadonlyArray<{ readonly message_id?: string; readonly role: string }>, userMessageId: string): string | undefined {
    const at = rows.findIndex((row) => row.message_id === userMessageId);
    if (at === 0) return "";
    let replies = 0;
    let previous = at - 1;
    for (; previous >= 0 && rows[previous]!.role !== "user"; previous -= 1) if (rows[previous]!.role === "assistant") replies += 1;
    const turns = this.recent.get(this.keyOf(conversation)) ?? [];
    const last = turns[turns.length - 1];
    if (replies !== 1 || last === undefined || !last.complete || last.user_row !== rows[previous]?.message_id) return undefined;
    const texts = turns.map((turn) => turn.text);
    return texts.includes(undefined) ? undefined : texts.join("\n");
  }
}

/**
 * WP-E1 (UA-5, JARVIS-068): driftsstatus, åpne hendelser og skyen -> KUN `executive.get_infra_status` (per verktøy, ikke hele executive-familien). Etter sammenslåingen med D4/H0/C4 har familien så mange lesinger at de
 * utkonkurrerte driftsstatusen innenfor `max_tools_per_round` når alle traff på samme familie-regex; et eget treff på nøyaktig dette verktøyet gjør utvalget både smalere og stabilt.
 */
const INFRA_STATUS_INTENT = /(åpne hendelser|hendelsesstatus|incident|driftsstatus|status på driften|infra-?status|skystatus|cloud-?status|er noe nede|hva er nede|produksjonsfeil|feilet utrulling|hvordan går det med skyen)/i;

/**
 * WP-H1/H2: per-senter lese-verktøy for kontrollsentrene - hvert med sitt EGET, smale uttrykk (kun eksplisitte senter-/statusfraser), aldri `executive`-familie-uttrykket: etter H0/C4/D4/E1 har familien så
 * mange lesinger at flere treff på samme regex utkonkurrerer hverandre innenfor `max_tools_per_round` (samme lærdom som for driftsstatusen over). «kontrollsentrene» alene gir fortsatt `get_control_center`
 * (H0, via familie-uttrykket); disse velges når eieren spør om ETT senter.
 */
// Gjennomgang L5: «avstemming» alene er flertydig (økonomisk avstemming, men også «avstemming av styret»/votering og «avstemming av forventninger») og ga en lokal tur og et verktøy uten finansgrunn. Kun finanskontekstene treffer:
// bank-/regnskaps-/konto-/betalings-/bilags-/transaksjonsavstemming («bankavstemming», «avstemming av bank»), «avstemmingsfunn» og «avstemmingskjøring». Å velge for få er trygt (eieren kan si «finanssenteret»), å velge for mange låser turen lokalt.
const FINANCE_CENTER_INTENT = /(finans-?sent(er|re)(t|et)?|finans-?kontroll|finansstatus|status (på|for) finans(en)?|finans-?nødbryter|nødbryter(en)? (for )?finans|ukjent utfall|(bank|regnskaps?|konto|betalings?|bilags?|transaksjons?)-?avstemming(en|er|ene|s)?\b|avstemming(en)? (av|mot|for) (bank|konto|regnskap|betaling|bilag|transaksjon)\w*|avstemmingsfunn|avstemmingskjøring(en|er|ene)?|betalingsintensjon(er|ene)?)/i;
const MEMORY_CENTER_INTENT = /(minne-?sent(er|re)(t|et)?|minnestatus|status (på|for) minne(t)?|karantene(n)?\b|minneforslag|proveniens|styringsjournal(en)?|beslutningslogg(en)?|slettebevis)/i;
const AGENT_CENTER_INTENT = /(agent-?sent(er|re)(t|et)?|agentstatus|status (på|for) agent(ene|er)?|kjørende (agenter|jobber)|hvilke (agenter|jobber) kjører|aktive (agenter|jobber)|nettverksomfang|worker(e|ne)? (status|kjører)|\blease(r|ne)?\b)/i;
// WP-H2: samme mønster for de fire siste sentrene. «driftsstatus» og «status på driften» står bevisst IKKE i Drift-uttrykket (de velger `get_infra_status`, INFRA_STATUS_INTENT over).
const OPERATIONS_CENTER_INTENT = /(drifts?-?sent(er|re)(t|et)?|driftskontroll|driftskapasitet|kapasitetsstatus|backup-?status|status (på|for) backup(en|ene)?|restore-?(test|øvelse|verifisering)|gjenopprettingstest|oppetid|runbook(s|er|ene)?\b|vakthund(en)?)/i;
const VALUE_CENTER_INTENT = /(verdi-?sent(er|re)(t|et)?|verdi-?kontroll|verdiløkke(r|ne)?|spart tid|bruksfrekvens)/i;
const PRIVACY_CENTER_INTENT = /(personvern-?sent(er|re)(t|et)?|personvernstatus|status (på|for) personvern(et)?|behandlingsoversikt(en)?|\bdpia(-?(er|ene))?\b|databehandler(e|ne)?)/i;
const SECURITY_CENTER_INTENT = /(sikkerhets-?sent(er|re)(t|et)?|sikkerhetsstatus|status (på|for) sikkerhet(en)?|revisjonslogg(en)?|credential-?hendelser|mistenkelig(e)? (innhold|aktivitet)|eksfiltrer(ing|t)?|injeksjonsforsøk|selvtest(en)?|golden-?suite|gull-?suite)/i;
// WP-B3 (D-475, EV-22): Evolusjon-senteret (tilleggssenter). BEVISST smalt: kun evolusjons-/endringsregister-/kostmodell-ordene. «hvordan utvikler du deg» og de rene «evolusjon»-ordene hører til hurtigbanen/`get_evolution_report`
// (EXECUTIVE_SELF_INTENT) og velger IKKE senteret; «endringsforslag» alene er et vanlig ord (avtaler, kontrakter) og står derfor ikke her. Å velge for få er trygt (eieren kan si «evolusjonssenteret»); å velge for mange låser turen lokalt.
const EVOLUTION_CENTER_INTENT = /(evolusjons-?sent(er|re)(t|et)?|evolusjons-?kontroll|evolusjonsberedskap|evolusjons-?forslag|endringsregister(et)?|kostmodell(en)?|sovende (evolusjons-?)?deler)/i;

// WP-JX4b: duplikater og sammenslåing/oppdeling. «slå sammen»/«del opp igjen» er selv handlingsordet (ACTION_VERBS har det ikke, og å legge det der ville endret utvalget for alle andre handlinger også uten flagget).
// Et sammenslåingsverb alene er for bredt («slå sammen» brukes om grener, utgifter, lys ...): det kreves et CRM-ord (kontakt, selskap, kunde, firma, bedrift, CRM) eller «duplikat» NÆR verbet, som objektet dets.
// «slå på/av/opp/ned» og «slå oss/seg sammen» er andre uttrykk. «slå» slutter på en ikke-ASCII bokstav, så `\b` duger ikke: ordgrensene er `(?<!\p{L})` og `(?!\p{L})`. Alle mellomrom er begrenset (ingen lang tilbakesporing).
const WB = String.raw`(?<!\p{L})`;
const WE = String.raw`(?!\p{L})`;
const PARTICLE = String.raw`(?:på|av|opp|ned)`;
/** Ting i hjemmet som slås av og på («lyset», «stuelyset», «TVen»): partikkelen rett etter en slik er en bryterkommando uansett hva som følger. */
const HOME_THING = String.raw`(?:\p{L}{0,12}(?:lys(?:et|ene)?|lamp(?:a|en|ene)|varme(?:n|pumpa|pumpen)?|ovn(?:en|ene)?|alarm(?:en)?|vift(?:a|en|ene))|tv(?:-?en)?|fjernsynet|radio(?:en)?|strøm(?:men)?|klimaanlegget)`;
/** Partikkelen teller rett etter verbet («slå på lyset»), løst («slå kontakten av og ...») eller etter en ting i hjemmet («slå lyset på hos ...»). Ellers er «på»/«av»/«opp» vanlige ord («kontaktene på listen», «lagt opp i dag»). «oss/seg» teller uansett. */
const OTHER_PHRASE = String.raw`${WB}(?:(?:oss|seg|meg|deg)${WE}|${PARTICLE}(?=\s*(?:[,;:]|$|(?:og|så|før|mens|sammen)${WE}))|${HOME_THING}${WE}\s{1,3}${PARTICLE}${WE})`;
/** Inntil `max` tegn i samme setning, uten uttrykkene over. */
const within = (max: number): string => String.raw`(?:(?!${OTHER_PHRASE})[^.?!\n]){0,${max}}?`;
const SLA = String.raw`${WB}(?:slå(?:r|tt|s|es)?|slo)${WE}(?!\s+(?:(?:nå|bare|gjerne|da|så|litt|først|også|deretter)\s+){0,2}${PARTICLE}${WE})`;
const SAMMEN = String.raw`${WB}sammen${WE}`;
const MERGE_VERB = String.raw`(?:${SLA}${within(60)}${SAMMEN}|${WB}sammenslå\p{L}*)`;
const CRM_NOUN = String.raw`${WB}(?:kontakt|selskap|kunde|firma|bedrift|crm)`;
const DUPLICATE = String.raw`${WB}(?:duplikat|dublett)`;
const CRM_OBJECT = String.raw`(?:${CRM_NOUN}|${DUPLICATE})`;
/** Ingenting mer enn et kort tidsuttrykk etter «sammen» (da står objektet foran verbet: «... kontakter vi bør slå sammen?»). */
const NO_OBJECT_AFTER = String.raw`(?=\s*(?:(?:i|til|nå|da|igjen|snart|her|først)${WE}[^.?!\n]{0,25})?(?:[.?!\n,:;]|$))`;
/** «del» er også «dele med noen»: bare med «opp». */
const SPLIT_VERB = String.raw`(?:${WB}(?:splitt|splitte|splitter|angre|angrer|opphev|reverser)${WE}|${WB}(?:del|dele|deler)${WE}(?=[^.?!\n]{0,40}?${WB}opp${WE}))`;
/** Alle ordene i SAMME setning (rekkefølgen er likegyldig). */
const sentenceWith = (...words: string[]): string => String.raw`(?<![^.?!\n])${words.map((w) => String.raw`(?=[^.?!\n]*?${w})`).join("")}`;
const CRM_MERGE_EXPLICIT = new RegExp([
  String.raw`${SLA}${within(60)}${CRM_OBJECT}${within(30)}${SAMMEN}`, // «slå disse to selskapene sammen»
  String.raw`${MERGE_VERB}[^.?!\n]{0,40}?${CRM_OBJECT}`, // «slå sammen de to kontaktene», «slå sammen duplikatene»
  String.raw`${CRM_OBJECT}[^.?!\n]{0,60}?${MERGE_VERB}${NO_OBJECT_AFTER}`, // «er det kontakter vi bør slå sammen?»
  sentenceWith(DUPLICATE, CRM_NOUN), // «finnes det duplikater blant selskapene»
  sentenceWith(SPLIT_VERB, `${WB}sammenslå`), // «del opp sammenslåingen», «angre sammenslåingen»
  sentenceWith(SPLIT_VERB, String.raw`${WB}opp igjen${WE}`, CRM_OBJECT) // «del opp igjen de to kontaktene»
].join("|"), "iu");
/** Kort avslutning: tidsuttrykk eller høflighet, så slutt på setningen. */
const SENTENCE_TAIL = String.raw`(?:\s+(?:nå|da|igjen|her|først|for meg|takk|er du snill)${WE}){0,2}\s*(?=[.?!\n,;:]|$)`;
/**
 * Et bart «finn duplikatene» / «finnes det noen duplikater?»: forespørselsord og substantivet, ingenting mer («duplikatene i Drive» og «duplikate filer» er ikke det). Tvetydig (kan gjelde noe annet enn CRM),
 * så verktøyene kommer i TILLEGG til det forrige meldinger peker på.
 * Alle mellomrom etter ankeret er begrenset (ankeret treffer også linjeskift: ubegrenset ville gitt kvadratisk tilbakesporing).
 */
const BARE_DUPLICATE = new RegExp(
  String.raw`(?:^|[.?!\n,])\s{0,10}(?:(?:hei|kan du|kan vi|vil du|vennligst)[ ,]{1,2})?(?:finn(?:e|es)?(?: det)?|vis(?:e)?(?: meg)?|list(?:e)?(?: opp)?|rydd(?:e)?(?: opp)?(?: i)?|sjekk(?:e)?(?: om (?:vi har|det finnes))?|har vi|er det|se etter|let etter|hent(?:e)?|gi meg)(?:\s+(?:noen|alle|eventuelle|mulige|de|disse)${WE}){0,2}\s+${WB}(?:duplikat|dublett)(?:er|ene|en)?${WE}${SENTENCE_TAIL}`,
  "iu"
);
/** Et annet sted eller en annen slags ting enn CRM-radene: nevner SAMME melding et slikt, er et bart «finn duplikatene» ikke en CRM-forespørsel («finn duplikatene, de ligger i Drive»). */
const OTHER_SOURCE = new RegExp(String.raw`${WB}(?:(?:drive|fil(?:en|er|ene)?|konto(?:en|er|ene)?|møte(?:t|r|ne)?|sang(?:en|er|ene)?|(?:bilde(?:r|ne|t)?|foto(?:s|et|ene)?)(?:(?:mappe|arkiv|bibliotek)\p{L}*)?)${WE}|google docs|dropbox|onedrive|sheets|regneark|mappe|dokument|vedlegg|e-?post|g?mail|innboks|faktura|bilag|transaksjon|betaling|utgift|kalender|hendelse|jira|linear|github|slack|notion|spilleliste)`, "iu");
/** «samme e-post/mail/fakturaadresse» er kjennetegnet på en duplikat, ikke et annet sted å lete (men «samme e-post to ganger» handler om e-poster). */
const IDENTITY_PHRASE = new RegExp(String.raw`${WB}(?:samme|lik|like|identisk|identiske)\s{1,3}(?:e-?post(?:adresse\p{L}*)?|g?mail(?:adresse\p{L}*)?|faktura-?adresse\p{L}*)${WE}(?!\s{1,3}(?:to|tre|flere)\s{1,3}ganger${WE})`, "giu");
const isBareDuplicate = (message: string): boolean => BARE_DUPLICATE.test(message) && !OTHER_SOURCE.test(message.replace(IDENTITY_PHRASE, " "));
/** En sammenslåingsforespørsel i ÉN melding (utvalgsord for sammenslåingsverktøyene). */
const isMergeRequest = (message: string): boolean => CRM_MERGE_EXPLICIT.test(message) || isBareDuplicate(message);
/** Oppfølging uten CRM-ord («slå dem sammen», «del dem opp igjen»): gjelder bare når en av eierens FORRIGE meldinger var en slik forespørsel (aldri modell-/verktøytekst). */
const CRM_MERGE_FOLLOWUP = new RegExp(String.raw`${MERGE_VERB}|${SPLIT_VERB}[^.?!\n]{0,40}?${WB}(?:opp igjen${WE}|sammenslå)`, "iu");
/** «slå dem sammen», «slå sammen de to», «slå begge sammen»: objektet er bare et pronomen, så det gjelder det eieren nettopp så. Tvetydig uten et CRM-ord i en forrige melding, og da aldri nok alene. */
const ANAPHOR = String.raw`(?:dem|de(?: to)?|disse(?: to)?|begge(?: to)?)`;
const CRM_MERGE_ANAPHORIC = new RegExp(String.raw`${SLA}\s+(?:sammen\s+${ANAPHOR}|${ANAPHOR}\s+sammen)${WE}(?:\s+til\s+(?:én|en|ett)${WE})?${SENTENCE_TAIL}`, "iu");
const CRM_NOUN_WORD = new RegExp(CRM_NOUN, "iu");
/** Registreres kun med JARVIS_CRM_IMPORT=on (uten dem er ingenting her nåbart). */
const CRM_MERGE_KEYS = ["business.list_duplicate_candidates", "business.merge_records", "business.split_merge"] as const;
const SELF_ACTION_KEYS: ReadonlySet<string> = new Set(CRM_MERGE_KEYS);
/** En sammenslåingsforespørsel trenger også oppslagene, så modellen finner radene og id-ene. */
const CRM_MERGE_LOOKUP_KEYS: ReadonlySet<string> = new Set(["business.find_contacts", "business.find_companies"]);

/** Intensjons-nøkkelord per handling. Kun handlinger som er tildelt flaten kan velges - dette er IKKE en autorisasjon, bare utvalg. */
const INTENT_KEYWORDS: Readonly<Record<string, RegExp>> = {
  "executive.get_infra_status": INFRA_STATUS_INTENT,
  "executive.get_finance_center": FINANCE_CENTER_INTENT,
  "executive.get_memory_center": MEMORY_CENTER_INTENT,
  "executive.get_agent_center": AGENT_CENTER_INTENT,
  "executive.get_operations_center": OPERATIONS_CENTER_INTENT,
  "executive.get_value_center": VALUE_CENTER_INTENT,
  "executive.get_privacy_center": PRIVACY_CENTER_INTENT,
  "executive.get_security_center": SECURITY_CENTER_INTENT,
  "executive.get_evolution_center": EVOLUTION_CENTER_INTENT,
  "email.read_inbox": /(e-?post|\bmail\b|innboks|inbox|melding|brev)/i,
  "calendar.read_events": /(kalender|møte|avtale|timeplan|calendar|schedule|\bi dag\b|dagens|\bi morgen\b)/i,
  "github.read_issues": /(github|issue|repo\b|pull request|\bpr\b|\bbug\b|kodebase)/i,
  "executive.get_capability_status": /(status|tilkobl|connector|kapabilitet|integrasjon|hva kan du|hva er koblet)/i,
  "memory.search": /(husker|husk\b|minne|sa jeg|nevnte|forrige|tidligere|hva heter|hvem er|vet du|fortalte)/i,
  "memory.propose": /(husk\b|ikke glem|lagre|noter|ta vare|remember|foreslå)/i
};
/**
 * WP-D4 (gjennomgang av PR #315, M1): AI Mesh-spørsmål til `executive.get_ai_mesh_status` («hvordan står AI-mesh-en?», «er Kimi oppe?», «hvilken modell er reserve?»). HVER gren krever samtidig modell-/leverandør-/AI-kontekst:
 * de nakne ordene `kimi`, `hermes`, `fallback` og `hvilke modeller` traff «Jeg møtte Kimi i går», «Hermes er en fin lommebok-merkevare», «Hva er en fallback i JavaScript?» og «hvilke modeller av bil bør jeg kjøpe». Utvalget valgte da
 * executive-verktøyene, turen var ikke lenger «kun minne-reserve» (`isMemoryReserveOnly`), og D-431 sendte ordinær prat til skymodellen (Sonnet). Å velge for få er trygt (modellen får minnesøk og kan be om presisering); å velge for mange koster en skytur.
 * Bevisst smalt: `svarer`/`virker` etter et navn er utelatt («Kimi svarer ikke på meldingene mine» er oftere en person enn en modell). Låst av `modules/tool-gateway/test/wpd4-ai-mesh-intent.test.ts` og `apps/api/test/wpd4-ai-mesh-intent-route.test.ts`.
 */
const AI_MESH_INTENT_PARTS: readonly string[] = [
  String.raw`\bai[-\s]?mesh|modell-?mesh`,
  // navn + modell-/API-ord: «Kimi-modellen», «Hermes API», «kimi k3», «hermes-nøkkelen»
  String.raw`\b(?:kimi|hermes)[-\s]*(?:k\d|modell(?:en|er|ene)?|api(?:et)?|nøkkel(?:en)?|endepunkt(?:et)?|leverandør(?:en)?|llm|ai)\b`,
  // navn + driftstilstand: «Kimi er oppe», «er Kimi oppe?», «fungerer Hermes?»
  String.raw`\b(?:kimi|hermes)\s+(?:er\s+)?(?:oppe|nede|tilkoblet|koblet\s+til|i\s+drift|konfigurert|aktivert)\b`,
  String.raw`\ber\s+(?:kimi|hermes)\s+(?:oppe|nede|tilkoblet|koblet\s+til|i\s+drift|konfigurert|aktivert)\b`,
  String.raw`\bfungerer\s+(?:kimi|hermes)\b|\b(?:kimi|hermes)\s+fungerer\b`,
  // modell-/leverandørstatus og -kjede: «modellstatus», «modellkjeden», «status på modellene», «reservemodell»
  String.raw`\bmodell(?:en|er|ene)?[-\s]?(?:leverandør\w*|status\w*|kjede\w*|helse\b)`,
  String.raw`status\s+(?:på|for|over)\s+(?:ai[-\s]?)?(?:modell\w*|leverandør\w*)`,
  String.raw`reserve[-\s]?(?:modell|leverandør)\w*`,
  // fallback/failover KUN sammen med modell-/leverandørord («modell-fallback», «fallback-kjeden»), aldri «fallback-plan» eller «fallback i JavaScript»
  String.raw`\b(?:modell|ai|llm|språkmodell\w*|leverandør)[-\s]?(?:fallback|failover)|\b(?:fallback|failover)[-\s]?(?:modell|kjede|leverandør|rekkefølge|mesh)\w*`,
  // lister og spørsmål om hvilke modeller Jarvis bruker: «hvilke leverandører er konfigurert?», «hvilke modeller bruker du?» (ikke «hvilke modeller av bil …»)
  String.raw`hvilke\s+(?:ai[-\s]?|llm[-\s]?|språk)?(?:modeller|leverandører)\s+(?:er\s+(?:konfigurert|koblet|tilkoblet|aktive?|oppe|nede|satt\s+opp|tilgjengelige)|brukes|bruker\s+du|har\s+du|kjører\s+du|støtter\s+du)\b`,
  String.raw`modellene\s+dine|modeller\s+du\s+(?:bruker|har|kjører|støtter)\b`,
  String.raw`(?:hvilken|hva\s+slags)\s+(?:ai[-\s]?|llm[-\s]?|språk)?modell\s+(?:er\s+du|snakker\s+jeg\s+med|bruker\s+du|kjører\s+du)\b`,
  String.raw`hvilken\s+(?:ai[-\s]?|llm[-\s]?|språk)?modell\s+(?:er|brukes)\s+(?:som\s+)?(?:reserve|reserven|primær|hoved\w*|i\s+bruk|aktiv)\b`
];
const AI_MESH_INTENT: RegExp = new RegExp(`(?:${AI_MESH_INTENT_PARTS.join("|")})`, "i");

/** EV-1 (D-412): selvdiagnose, ytelse, tjenestemål og evolusjon («hva er galt med deg», «er du treg», «hva har du lært»). WP-C4: «hva har du hjulpet meg med»/«verdirapport» -> Value Center. WP-H0: «kontrollsenter»/«hva kan jeg stoppe» -> kontrollsentrene. */
const EXECUTIVE_SELF_INTENT = /(hva er galt|hva feiler|selv-?diagnos|diagnos(er|tiser)|feil med deg|er du frisk|fungerer du|virker du|er alt (ok|greit)|hvordan går det med (deg|systemet)|hva kan du ikke|hvor bra yter|ytelse|er du treg|hvor rask|tjenestemål|\bslo\b|forverring|blitt dårligere|dataskvalitet|datakvalitet|hjulpet meg|verdirapport|value ?center|hvor mye (bruker|har jeg brukt) (jeg )?deg|bruksmetrikk|bruksstatistikk|hvor nyttig|evolusjon|utvikler du deg|forbedre deg|selvforbedring|hva har du lært|hva kan du forbedre|kontrollsent(er|re)|kontrollpanel|admin(istrasjon)?-?sent(er|re)|hva kan jeg (stoppe|pause|tilbakekalle))/i;

/**
 * D-381: intensjonsord per verktøy-id for chattens lese-nivå (norsk + engelsk). Kun UTVALG (hva modellen får se denne runden) - aldri
 * autorisasjon; hele nivået er allerede låst av `SURFACE_TOOL_GRANTS`. Uten oppføring brukes selve verktøy-id-en som nøkkelord.
 * D-389: dekker ALLE tjenester på chat-nivåene (også hjemmet, n8n/Make, Jira/Linear/Trello, HubSpot/Pipedrive, Sentry/Grafana/
 * Prometheus, Telnyx, drift/produkt/samtalegraf) med norske hverdagsord - Tobias skal slippe å kjenne tjenestenavnet.
 */
const TOOL_INTENTS: Readonly<Record<string, RegExp>> = {
  // EV-1 (D-412) + WP-C4 (verdirapport) + WP-H0 (kontrollsentrene) + WP-D4: «hva er galt med deg» -> selvdiagnose (+ de øvrige executive-lesingene), og AI Mesh-spørsmål («er Kimi oppe?») via den smale `AI_MESH_INTENT`.
  executive: new RegExp(`(?:${EXECUTIVE_SELF_INTENT.source}|${AI_MESH_INTENT.source})`, "i"),
  // D-416: delegering til bakgrunnsagent («gjør det i bakgrunnen», «undersøk», «lag en rapport», «hva er status på jobben»).
  tasks: /(bakgrunn|deleger|sub-?agent|\bagent|\bjobb(en|er)?\b|undersøk|utred|research|analyser|lag en rapport|gjør (det|dette) mens|mens jeg )/i,
  // D-421: kostnad/run-rate («hva koster du», «hvor mye har du brukt»).
  run_rate: /(hva koster (du|det)|run-?rate|hvor mye (har (du|jeg) )?(brukt|koster)|api-?regning|regningen|modellkostnad|vedlikeholdstid|connector-?vedlikehold)/i,
  // WP-D1 (UA-2): kunnskapslaget («hva står det i dokumentene/notatene/referatene om …»). BEVISST smalt: kun eksplisitte kunnskaps-/dokumentfraser, ikke enkeltordene «dokument»/«fil»/«notat»
  // som allerede velger Drive/Notion - en tilfeldig ordtreff skal ikke gi turen kunnskapsverktøyet (og dermed skyruten, for det er et ekte verktøy og ikke minne-reserven, Q-53 A).
  knowledge: /(kunnskapsbas|kunnskapslag|kunnskapsgraf|dokumentbas|obsidian|\bvault|møtereferat|\breferat(?:et|ene|er)?\b|transkrip(?:t|sjon)|(?:i|fra|blant) (?:alle )?(?:dokumentene|notatene|filene|referatene|vedleggene)(?: mine)?\b|søk(?:e)? (?:i|etter) (?:dokument|notat|fil|referat|vedlegg|kunnskap)|finn (?:i|det i|ut i) (?:dokument|notat|fil|referat|vedlegg)|står det noe om|hvilke (?:dokumenter|notater|filer|referater|vedlegg) (?:nevner|omtaler|handler om|inneholder)|hva henger sammen med|faktasjekk|kildeverifisering|verifiseringsstatus|er (?:det|dette|påstanden) (?:bekreftet|verifisert)|påstanden (?:om|at))/i,
  // WP-EX1: ekspertpakkene. BEVISST smalt (samme grunn som `knowledge`): ordet «ekspert» alene («jeg er ingen ekspert») skal aldri gi turen verktøyet.
  expert: /(ekspertpakk|fagpakk|ekspertregist|ekspertise(pakk|regist)|(?:spør|spørre|hva sier|hent|slå opp i|sjekk med) (?:en |et |den |de |en av )?[a-zæøå]{0,30}ekspert|har (?:du|vi) (?:en |noen )?[a-zæøå]{0,30}ekspert|hvilke [a-zæøå]{0,30}eksperter|expert[- ]pack)/i,
  finance_neonomics: /(bank|konto|saldo|neonomics|transaksjon|samtykke|kontoutskrift|innskudd|uttak)/i,
  finance_stripe: /(stripe|kortbetaling|refusjon)/i,
  finance_vipps: /(vipps)/i,
  finance_wallester: /(wallester|bankkort|\bkort\b|kortbruk)/i,
  finance_spend: /(utgift|abonnement|innkjøp|forbruk|\bspend\b|faste kostnader|budsjett|\bkostnad)/i,
  notion: /(notion|notat(er|ene)?\b|wiki)/i,
  slack: /(slack|kanal(en|er|ene)?\b)/i,
  discord: /(discord)/i,
  telegram: /(telegram)/i,
  drive: /(drive|dokument|\bfil(er|ene)?\b|google docs|mappe)/i,
  dropbox: /(dropbox)/i,
  onedrive: /(onedrive|one drive)/i,
  google_sheets: /(sheets|regneark|arket\b|spreadsheet)/i,
  microsoft_outlook: /(outlook|microsoft.?mail)/i,
  todoist: /(todoist|gjøremål|oppgaveliste|to-?do|huskeliste|handleliste)/i,
  trello: /(trello|\bkort(et|ene)?\b.*(board|tavle)|tavle(n|ne)?\b|board)/i,
  jira: /(jira|\bsak(er|ene)?\b|sprint|backlog|epic)/i,
  linear: /(linear\b|\bsak(er|ene)?\b|backlog)/i,
  hubspot: /(hubspot|\bcrm\b|kontakt(er|ene)?\b|\blead(s|en|ene)?\b|\bdeal(s|en|ene)?\b)/i,
  pipedrive: /(pipedrive|\bcrm\b|pipeline|\bdeal(s|en|ene)?\b|salgsmulighet)/i,
  contract: /(kontrakt|avtaler\b|fornyelse|oppsigelse|forpliktelse|bindingstid)/i,
  support: /(support|billett|ticket|kundehenvendelse|kundesak|henvendelse)/i,
  // WP-D2: «muligheten» (bestemt entall) manglet - «lukk salgsmuligheten» traff ingen verktøy; + churn/produktbruk (kundeforhold-signalene).
  business: /(forretning|selskap|bedrift|åpne saker|oppfølging|metrikk|\blead(s|en|ene)?\b|mulighet(en|er|ene)?\b|brief|churn|frafall|produktbruk|kalibrer|treffsikker|konfidens|lukk(e|et)? (saken|loopen)|risikerer vi|mister vi|miste (en |våre |noen |flere )?kund|kundeavgang|kunderisiko|produktkonto|kundekonto)/i,
  operations: /(drift|leverandør|runbook|driftsoppgave|vedlikehold)/i,
  product: /(produkt(et|er|ene)?\b|feature|funksjon(er|ene)?\b|roadmap)/i,
  conversation_graph: /(samtalegraf|hvem er .* (på|i) (slack|discord|telegram|e-?post)|identitet|kanalkobling|på tvers av kanal)/i,
  growth: /(kampanje|markedsføring|vekst|eksperiment|attribusjon|annonse)/i,
  googleads: /(google ?ads|annonse)/i,
  metaads: /(meta ?ads|facebook|instagram|annonse)/i,
  vercel: /(vercel|utrulling|deploy|produksjon(en)?\b|nettsiden|miljøvariab)/i,
  sentry: /(sentry|feillogg|exception|krasj|feil i (appen|produksjon)|stack ?trace)/i,
  grafana: /(grafana|dashbord(et|ene)?\b|dashboard)/i,
  prometheus: /(prometheus|metrikk|\bcpu\b|minnebruk|\bpromql\b|belastning)/i,
  n8n: /(n8n|arbeidsflyt|workflow|automasjon|automatisering)/i,
  make: /(\bmake\b|scenario|automasjon|automatisering|integromat)/i,
  github: /(github|issue|repo\b|pull request|\bpr\b|\bbug\b|kodebase|commit|branch|workflow run|\bci\b|pipeline)/i,
  calendar: /(kalender|møte|avtale|timeplan|calendar|schedule|\bi dag\b|dagens|\bi morgen\b|neste uke|opptatt|ledig)/i,
  email: /(e-?post|\bmail\b|innboks|inbox|melding fra|brev|vedlegg|epost)/i,
  brave_search: /(søk (på )?nett|nettsøk|websøk|google|nyheter|brave|slå opp|finn ut|hva er siste)/i,
  tavily: /(tavily|søk (på )?nett|nettsøk|nyheter|slå opp)/i,
  exa: /(\bexa\b|lignende sider|finn lignende|nettsøk)/i,
  google_maps: /(kart|adresse|koordinat|hvor ligger)/i,
  google_places: /(\bsted(er)?\b|restaurant|butikk|åpningstid|kafé|cafe|i nærheten)/i,
  google_routes: /(rute|veibeskrivelse|kjøretid|avstand|hvor lang tid.*(kjøre|dit))/i,
  spotify: /(spotify|musikk|spilles|spill (av )?|sang|låt|spilleliste|playlist)/i,
  twilio: /(twilio|\bsms\b)/i,
  telnyx: /(telnyx|\bsms\b|telefoni)/i,
  whatsapp: /(whatsapp)/i,
  "home-assistant": /(home ?assistant|hjemme(t|ts)?\b|huset|lys(et|ene)?\b|lampe|varme(n)?\b|termostat|temperatur|grader|lås(en|e|t)?\b|døra|døren|alarm(en)?\b|stua|stuen|soverom|kjøkken|gang(en)?\b|\brom(met|mene)?\b|sensor|enhet(er|ene)?\b)/i
};
/**
 * D-389: eksplisitt tjenestenavn i meldingen → hele tjenesten prioriteres innenfor budsjettet (foran tilfeldige ordtreff), så
 * «vis jira-sakene» aldri fortrenges av at «sak» også treffer Linear. Kun navn, aldri generiske ord.
 */
const SERVICE_NAMES: Readonly<Record<string, RegExp>> = {
  finance_neonomics: /neonomics/i, finance_stripe: /stripe/i, finance_vipps: /vipps/i, finance_wallester: /wallester/i,
  notion: /notion/i, slack: /slack/i, discord: /discord/i, telegram: /telegram/i, drive: /\bdrive\b|google docs/i, dropbox: /dropbox/i,
  onedrive: /onedrive|one drive/i, google_sheets: /sheets|regneark/i, microsoft_outlook: /outlook/i, todoist: /todoist/i, trello: /trello/i,
  jira: /jira/i, linear: /\blinear\b/i, hubspot: /hubspot/i, pipedrive: /pipedrive/i, vercel: /vercel/i, sentry: /sentry/i, grafana: /grafana/i,
  prometheus: /prometheus/i, n8n: /n8n/i, make: /\bmake\b|integromat/i, github: /github/i, calendar: /kalender|calendar/i,
  email: /e-?post|gmail|innboks|inbox/i, brave_search: /brave/i, tavily: /tavily/i, exa: /\bexa\b/i, google_maps: /google maps|\bkart\b/i,
  spotify: /spotify/i, twilio: /twilio/i, telnyx: /telnyx/i, whatsapp: /whatsapp/i, "home-assistant": /home ?assistant/i
};
export function namedServices(text: string): Set<string> {
  const out = new Set<string>();
  for (const [tool_id, re] of Object.entries(SERVICE_NAMES)) if (re.test(text)) out.add(tool_id);
  return out;
}
const GENERIC_SKIP = new Set(["finance", "google", "conversation", "graph", "openai"]);
const toolIntentCache = new Map<string, RegExp | null>();
function toolIntent(tool_id: string): RegExp | null {
  const known = TOOL_INTENTS[tool_id];
  if (known) return known;
  let cached = toolIntentCache.get(tool_id);
  if (cached === undefined) {
    const words = tool_id.split("_").filter((w) => w.length >= 4 && !GENERIC_SKIP.has(w));
    cached = words.length > 0 ? new RegExp(`(${words.join("|")})`, "i") : null;
    toolIntentCache.set(tool_id, cached);
  }
  return cached;
}
/** D-382: handlingsnivået velges kun når meldingen uttrykker en handling (ikke bare nevner tjenesten). */
const ACTION_VERBS = /(send|sende|opprett|lag\b|lage|legg (til|inn)|oppdater|endre|flytt|slett|fjern|arkiver|lukk|koble|kople|knytt|åpne? (igjen|på nytt)|svar\b|svare|synk|synkroniser|book|bestill|sett\b|registrer|fullfør|marker|tildel|eskaler|avbryt|kanseller|pause|gjenoppta|aktiver|deaktiver|kommenter|publiser|kjør|start|stopp|create|update|add|move|delete|remove|reply|sync|close|assign|schedule|post|slå (på|av)|skru (på|av|opp|ned)|tenn|slukk|slokk|dimm|lås (opp|døra|døren)|lås\b|spill (av )?|sett på|legg (i|til) kø|rull tilbake|promoter)/i;
/** D-382: handlingsord → handlingsnavn-prefiks, så den handlingen eieren faktisk ber om rangeres først innenfor budsjettet. */
const VERB_TO_ACTION: ReadonlyArray<[RegExp, RegExp]> = [
  [/synk|synkroniser|sync|avstem/i, /^(sync|reconcile)/],
  [/opprett|lag\b|lage|legg (til|inn)|registrer|create|add|book|bestill|ny\b/i, /^(create|add|append|record|register|ingest)/],
  [/oppdater|endre|sett\b|update|set\b|marker|tildel|assign|link|koble|kople|knytt/i, /^(update|set|assign|link|transition|rename)/],
  [/slett|fjern|arkiver|delete|remove|trash|papirkurv/i, /^(trash|delete|remove|archive)/],
  [/send|svar|kommenter|notify|reply|post|varsle|si fra/i, /^(notify|send|reply|comment|publish|dispatch)/],
  [/lukk|fullfør|close|complete|ferdig/i, /^(close|complete|resolve)/],
  [/åpne? (igjen|på nytt)|reopen|gjenoppta|resume/i, /^(reopen|resume)/],
  [/flytt|move/i, /^move/],
  [/pause|avbryt|kanseller|cancel|stopp/i, /^(pause|cancel|defer)/],
  [/eskaler|escalate/i, /^escalate/],
  [/aktiver|activate|kjør|run|start/i, /^(activate|run|rerun|start)/],
  [/deaktiver|deactivate|skru av|slå av/i, /^(deactivate|disable)/],
  // D-389: hjemmet (lys/varme/lås/alarm), musikk og utrulling.
  [/slå (på|av)|skru (på|av|opp|ned)|tenn|slukk|slokk|dimm|lys|varme|grader|termostat/i, /^(light_set|climate_set)/],
  [/lås/i, /^lock_set/],
  [/alarm/i, /^alarm_set/],
  [/spill|sett på|legg (i|til) kø|musikk/i, /^(add_to_queue|play)/],
  [/rull tilbake|rollback|promoter|promote/i, /^(rollback|promote)/]
];
function verbMatches(action: string, text: string): boolean {
  return VERB_TO_ACTION.some(([verb, prefix]) => verb.test(text) && prefix.test(action));
}
/** Finans-verktøy (`finance_*`) gjør turen SECRET_RESTRICTED (D-378: kun lokal modell) - uavhengig av hvordan meldingen er formulert. */
const RESTRICTED_TOOL_ID = /^finance(_|$)/;
/**
 * WP-H1: finansdata kan også ligge bak et `executive`-verktøy (Finans-senteret). En tur som velger det er låst lokalt (SECRET_RESTRICTED) på samme måte som `finance_*` - uansett hva meldingen sier.
 * WP-H2 (gjennomgang M2): det samme gjelder Verdi-senteret (AI-kostnad i øre; strengeste regel inntil eieren har avgjort om den kan til sky).
 * (`get_control_center` er ikke på listen: en SKYmodell får ikke finans-senteret via den heller - transporten holder det tilbake ved utførelse og bygger oversikten uten det; en lokal modell får det.)
 */
const RESTRICTED_TOOL_KEYS: ReadonlySet<string> = new Set(["executive.get_finance_center", "executive.get_value_center", "executive.get_evolution_center"]);

/**
 * Gjennomgang M2: er verktøyet LÅST i utvalget (en tur som velger det blir `SECRET_RESTRICTED`, kun lokal modell)? Brukes av invariant-testen «manifest `restricted` + modellflate => låst eller håndhevet ved utførelse».
 * NB: låsen gjelder bare når verktøyet VELGES - en modell som kaller et ikke-valgt verktøy omgår den (`MeshToolExecutor` sjekker bare flate-tildelingen), derfor er finans-senteret i tillegg håndhevet ved
 * utførelse (se `EXECUTION_GUARDED_RESTRICTED_KEYS` i `@jarvis/executive`).
 */
export function isSelectionLockedTool(toolId: string, action: string): boolean {
  return RESTRICTED_TOOL_ID.test(toolId) || RESTRICTED_TOOL_KEYS.has(`${toolId}.${action}`);
}

/**
 * D-415: småprat uten saksinnhold (hilsen, takk, språk, klokkeslett) får INGEN verktøy. En liten lokal modell kalte statusverktøy på «hei»
 * og svarte deretter med rå JSON. Kun korte meldinger som består av småprat teller; alt med tjeneste-/saksord går den vanlige veien.
 */
const SMALL_TALK = /^\s*((hei|hallo|hey|heisann|god (morgen|dag|kveld|natt)|morn|takk( for (det|hjelpen))?|tusen takk|ok(ay)?|greit|fint|supert|ja|nei|snakk norsk|snakk på norsk|på norsk|norsk|speak norwegian|bare prat|hva er klokka|hva er klokken|hvilken dag er det|hvordan går det|hvordan har du det)[\s,.!?]*)+$/i;
export function isSmallTalk(text: string): boolean {
  return text.trim().length <= 60 && SMALL_TALK.test(text);
}
/**
 * D-425: klage/metaspørsmål om samtalen selv («hvorfor svarer du på noe annet», «det var ikke det jeg spurte om») handler om forrige svar,
 * ikke om en tjeneste - ingen verktøy (og ingen arvede), så modellen ikke kaller f.eks. kostnadsverktøy fra en tidligere melding.
 */
const META_COMPLAINT = /(svarer (du )?(på )?noe annet|svarer ikke på (det|det jeg)|ikke det jeg (spurte|ba) om|snakker (du )?(om )?noe annet|hva snakker du om|hører du ikke|forstår du ikke|du svarer feil|helt feil svar)/i;
export function isMetaComplaint(text: string): boolean {
  return text.trim().length <= 120 && META_COMPLAINT.test(text);
}

const OVERVIEW = /(oversikt|hva skjer|brief|morgenbrief|hva har jeg)/i;
const OVERVIEW_KEYS = new Set(["email.read_inbox", "calendar.read_events", "github.read_issues"]);
// WP-D1: `knowledge.search` rangeres rett etter minnesøket NÅR den er valgt (smale nøkkelord) - ellers ville tjenester med mange lese-handlinger (kontrakter, forretning) fylt verktøybudsjettet først.
// WP-H2: de syv per-senter-verktøyene (kontrollsentrene) står sist: de velges KUN når deres egen, smale intensjon treffer, men da må de rangeres foran familietreff (`operations.*` treffer «drift» og fylte ellers hele
// budsjettet før `executive.get_operations_center` kom med).
const ALWAYS_PRIORITY = [
  "memory.search", "knowledge.search", "email.read_inbox", "calendar.read_events", "github.read_issues", "executive.get_capability_status", "memory.propose",
  "executive.get_finance_center", "executive.get_memory_center", "executive.get_agent_center", "executive.get_operations_center", "executive.get_value_center", "executive.get_privacy_center", "executive.get_security_center",
  // WP-B3 (D-475): tilleggssenteret Evolusjon står sist i samme gruppe (velges kun av sin egen, smale intensjon).
  "executive.get_evolution_center",
  // WP-JX4b: velges kun av sin egen, smale intensjon; uten forrang ville de ~20 forretningslesingene (utløst av «selskap») fylt hele budsjettet.
  ...CRM_MERGE_KEYS,
  // WP-EX1: ekspertoppslagene velges kun av sin egne, smale intensjon (søk før lesing), og må da komme med før familietreff fyller budsjettet. Uregistrert (flagg AV) har oppføringen ingen virkning.
  "expert.search_packs", "expert.read_pack"
];

export interface SurfaceSelection {
  selected: MeshToolMapping[];
  /** Estimert skjema-tokens for det valgte settet. */
  schema_tokens: number;
  limits: SurfaceLimits;
  /** Handlinger som ble felt bort av utvalg/grenser (diagnostikk). */
  dropped: string[];
  /** D-381: laveste sensitivitet turen MÅ ha fordi verktøyene som ble valgt eksponerer data i den klassen. */
  min_sensitivity?: "SECRET_RESTRICTED";
}

const mappingKey = (m: MeshToolMapping) => `${m.tool_id}.${m.action}`;

/** D-389: valgfri samtalekontekst for utvalget (kun eierens egne, nylige meldinger - aldri modell-/verktøytekst). */
export interface SelectionOptions {
  /**
   * Eierens siste meldinger FØR denne (nyeste sist). Tjenesten de nevnte følger med inn i denne turen, så «og den første, hva står i
   * den?» etter «vis jira-sakene» fortsatt får Jira-verktøyene. Handlingsord telles KUN fra den gjeldende meldingen (D-382).
   */
  recent_owner_messages?: ReadonlyArray<string>;
}

/**
 * Deterministisk, per-flate verktøyutvalg (INGEN LLM): 1) HARD allowlist for flaten (alt utenfor feller utvalget lukket),
 * 2) intensjonsutvalg på brukerens tekst (kun relevante verktøy, ikke hele settet), 3) grenser (antall + skjema-tokens).
 * Uten treff velges kun det billigste generelle verktøyet (`memory.search`) hvis flaten har det.
 * D-389: tjenester som er nevnt ved navn prioriteres foran tilfeldige ordtreff; tjenester fra eierens forrige meldinger følger med
 * (lavere prioritet) når den gjeldende meldingen selv ikke peker på noe.
 */
export function selectSurfaceTools(
  surface: Surface,
  text: string,
  candidates: ReadonlyArray<MeshToolMapping>,
  options: SelectionOptions = {}
): SurfaceSelection {
  const limits = SURFACE_LIMITS[surface];
  const granted = new Set(SURFACE_TOOL_GRANTS[surface].map((g) => `${g.tool_id}.${g.action}`));
  const allowed = candidates.filter((m) => granted.has(mappingKey(m)));
  // D-424: småprat får ALDRI verktøy - heller ikke arvede fra tidligere meldinger (en «hei» etter en hjemmestyring-samtale ga ellers Home Assistant-verktøyene).
  if (isSmallTalk(text)) return { selected: [], schema_tokens: 0, limits, dropped: allowed.map(mappingKey) };
  // D-425: en klage alene gir ingen verktøy, men en klage MED en egen forespørsel («… - sjekk github») bruker verktøyene forespørselen peker på.
  const complaint = isMetaComplaint(text);
  const overview = OVERVIEW.test(text);
  const wantsAction = ACTION_VERBS.test(text);
  const named = namedServices(text);
  const recentMessages = (options.recent_owner_messages ?? []).slice(-3);
  const recent = recentMessages.join("\n");
  // WP-JX4b: en sammenslåingsforespørsel (direkte, eller som oppfølging av eierens forrige) tilbyr også oppslagene - kun når sammenslåingsverktøyene finnes (flagget på).
  // Tvetydig (bart «finn duplikatene», eller «slå dem sammen» uten en sammenslåingsforespørsel før): tilbys uten å stoppe arven fra det forrige meldinger peker på.
  const explicit = CRM_MERGE_EXPLICIT.test(text) || (CRM_MERGE_FOLLOWUP.test(text) && CRM_MERGE_EXPLICIT.test(recent));
  const ambiguous = !explicit && (isBareDuplicate(text) || (CRM_MERGE_FOLLOWUP.test(text) && recentMessages.some(isBareDuplicate)) || (CRM_MERGE_ANAPHORIC.test(text) && CRM_NOUN_WORD.test(recent)));
  const merging = allowed.some((m) => SELF_ACTION_KEYS.has(mappingKey(m))) && (explicit || ambiguous);
  const hitFor = (m: MeshToolMapping, t: string): boolean => {
    const key = mappingKey(m);
    if (merging && t === text && (SELF_ACTION_KEYS.has(key) || CRM_MERGE_LOOKUP_KEYS.has(key))) return true;
    // Sammenslåing vurderes per melding: et annet sted nevnt i én tidligere melding gjelder ikke de andre.
    if (SELF_ACTION_KEYS.has(key)) return (t === text ? [text] : recentMessages).some(isMergeRequest);
    const intent = INTENT_KEYWORDS[key] ?? toolIntent(m.tool_id);
    return (intent?.test(t) ?? false) || (overview && OVERVIEW_KEYS.has(key));
  };
  const direct = new Set<string>();
  let wanted = allowed.filter((m) => {
    const hit = hitFor(m, text);
    if (hit && !(merging && ambiguous && m.tool_id === "business")) direct.add(m.tool_id);
    // D-382: handlinger kun når eieren faktisk ber om en handling - ellers kun lesing.
    return m.kind === "act" ? hit && (wantsAction || SELF_ACTION_KEYS.has(mappingKey(m))) : hit;
  });
  // D-389: oppfølgingsspørsmål uten tjenesteord arver tjenesten(e) fra eierens forrige meldinger (kun lesing + handling ved handlingsord).
  // D-425: kun når den gjeldende meldingen selv ikke peker på noe - ellers dro «sjekk github» med seg kostnads-/selvdiagnoseverktøy fra tidligere meldinger, og den lokale modellen valgte feil verktøy.
  const carried = new Set<string>();
  if (recent.length > 0 && direct.size === 0 && !complaint) {
    for (const m of allowed) {
      if (direct.has(m.tool_id) || m.tool_id === "memory" || wanted.includes(m)) continue;
      if (!hitFor(m, recent)) continue;
      if (m.kind === "act" && !wantsAction) continue;
      carried.add(m.tool_id);
      wanted.push(m);
    }
  }
  // D-415: småprat → ingen verktøy; ellers uten treff kun det billigste generelle verktøyet.
  if (wanted.length === 0 && !isSmallTalk(text) && !complaint) wanted = allowed.filter((m) => mappingKey(m) === "memory.search");
  // Rangering innenfor budsjettet: faste prioriteter → navngitt tjeneste → handlingen eieren ba om (verbtreff) → lesinger → øvrige
  // handlinger → arvet kontekst.
  const rank = (m: MeshToolMapping): number => {
    const i = ALWAYS_PRIORITY.indexOf(mappingKey(m));
    if (i !== -1) return i;
    // WP-JX4b: oppslagene rett etter sammenslåingsverktøyene (ellers fyller de andre forretningslesingene budsjettet).
    if (merging && CRM_MERGE_LOOKUP_KEYS.has(mappingKey(m))) return ALWAYS_PRIORITY.indexOf("business.split_merge") + 0.5;
    const base = m.kind === "act" ? (verbMatches(m.action, text) ? 10 : 30) : 20;
    if (named.has(m.tool_id)) return base - 5;
    if (carried.has(m.tool_id)) return base + 15;
    return base;
  };
  wanted.sort((a, b) => rank(a) - rank(b));

  const selected: MeshToolMapping[] = [];
  const dropped: string[] = allowed.filter((m) => !wanted.includes(m)).map(mappingKey);
  let tokens = 0;
  for (const m of wanted) {
    const cost = estimateSchemaTokens(m.def);
    if (selected.length >= limits.max_tools_per_round || tokens + cost > limits.max_schema_tokens) {
      dropped.push(mappingKey(m));
      continue;
    }
    selected.push(m);
    tokens += cost;
  }
  // Hard allowlist ETTER utvalget: aldri et verktøy utenfor flaten (forsvar mot en fremtidig utvalgsfeil).
  for (const m of selected) {
    if (!granted.has(mappingKey(m))) throw new Error(`surface_selection_violation:${surface}:${mappingKey(m)}`);
  }
  // WP-JX4b: sammenslåingsverktøyene gjør aldri den lokale låsen svakere. De kan skyve arvede finansverktøy ut av budsjettet, og en formulering som likner en sammenslåing kan stoppe arven: derfor teller
  // også det en sammenslåingstur ønsker (ikke bare det som fikk plass) og utvalget uten sammenslåingsverktøyene (= flagget av).
  const locks = (m: MeshToolMapping): boolean => isSelectionLockedTool(m.tool_id, m.action);
  const withoutMergeTools = candidates.filter((m) => !SELF_ACTION_KEYS.has(mappingKey(m)));
  const restricted = selected.some(locks)
    || (merging && wanted.some(locks))
    || (withoutMergeTools.length < candidates.length && selectSurfaceTools(surface, text, withoutMergeTools, options).min_sensitivity !== undefined);
  return { selected, schema_tokens: tokens, limits, dropped, ...(restricted ? { min_sensitivity: "SECRET_RESTRICTED" as const } : {}) };
}

/**
 * D-449 (Q-50, gjennomgang nr. 3): finansverktøyenes intensjonsord (D-381). Chatten låser en tur lokalt når utvalget velger et `finance_*`-verktøy (`min_sensitivity`); en delegert jobb må følge SAMME regel for
 * sin egen tekst, ellers kunne en modellskrevet prompt («finn e-poster fra banken») gå til sky selv om de samme ordene fra eieren hadde holdt turen lokal. Dette er en overmengde (superset) av utvalget
 * (ikke begrenset av verktøybudsjettet, ikke av småprat-regelen) - strengere, aldri løsere - og kjenner bare ordene i `TOOL_INTENTS` (jf. Q-52).
 */
export function financeToolIntent(text: string, options: FinanceIntentOptions = {}): boolean {
  if (Object.entries(TOOL_INTENTS).some(([toolId, intent]) => RESTRICTED_TOOL_ID.test(toolId) && intent.test(text))) return true;
  // Gjennomgang L5: er et begrenset kontrollsenter-verktøy REGISTRERT (flagget på), låser chatten en tur som velger det (`RESTRICTED_TOOL_KEYS`) - da holder senterets egne ord også en delegert jobb lokal (paritet).
  // Uten `restrictedTools` (flaggene AV, standard) er svaret nøyaktig det samme som før H1.
  return (options.restrictedTools ?? []).some((key) => RESTRICTED_TOOL_KEYS.has(key) && (INTENT_KEYWORDS[key]?.test(text) ?? false));
}

export interface FinanceIntentOptions {
  /** Verktøynøkler (`tool_id.action`) for begrensede kontrollsenter-verktøy som faktisk er registrert (senterets flagg er på). Nøkler som ikke er utvalgslåst (`isSelectionLockedTool`) ignoreres. */
  restrictedTools?: ReadonlyArray<string>;
}

const JOB_MEMORY_SPACES = ["personal", "business", "project", "health", "home", "guest", "shared"] as const;

/** WP-SECFIX13: kontraktens første gyldige minnerom. `undefined` = jobben har ikke fått noe rom, og får da ingen minnetilgang. */
export function jobMemorySpace(contract: { allowed_memory_spaces: readonly string[] }): (typeof JOB_MEMORY_SPACES)[number] | undefined {
  return contract.allowed_memory_spaces.find((s): s is (typeof JOB_MEMORY_SPACES)[number] => (JOB_MEMORY_SPACES as readonly string[]).includes(s));
}

/**
 * Del 3 (JARVIS-005/012): identiteten en delegert jobb handler med kommer fra den SIGNERTE kontrakten (som `TaskService.submit` har
 * bundet til den grant-autentiserte personen/tenanten) - aldri en fast worker-/system-identitet og aldri modellargumenter.
 * Memory space = kontraktens første tillatte rom; `session_id` er unikt per jobb. WP-SECFIX13: uten tillatt rom bærer identiteten
 * `guest` KUN fordi identiteten må ha et gyldig rom - det gir ingen tilgang: minneverktøyene tilbys ikke (`filterMeshToolsForJob`)
 * og gatewayen avviser dem for en jobb uten rommet i kontrakten.
 */
export function jobIdentityFor<T extends { memory_space_id: string; session_id: string; person_id: string; tenant_id: string }>(
  base: T,
  contract: { owner_person_id: string; tenant_id: string; task_id: string; allowed_memory_spaces: readonly string[] }
): T {
  return {
    ...base,
    person_id: contract.owner_person_id,
    tenant_id: contract.tenant_id,
    memory_space_id: jobMemorySpace(contract) ?? "guest",
    session_id: `job:${contract.task_id}`
  };
}
