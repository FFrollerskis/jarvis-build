import { foldForScan, scanForInjection, stripInvisible, type InjectionScan } from "./injection-port.ts";
import { assertValidNow, deepFreeze } from "./primitives.ts";

/**
 * WP-EX4 (HF4 EX-4, D-EX-06): injeksjonsskanner v2. DETERMINISTISK og fail-closed, lagt OPPÅ radar-sonen (`scanForInjection` fra injeksjonsporten; mønstrene der kopieres ikke).
 * v1 finner de radar-kjente formuleringene; v2 legger til
 *   - modellrettede instruksjoner på engelsk og norsk (overstyr instrukser, skjul for brukeren, hent ut systemprompt, «nye instrukser», tiltale til modellen, rollekapring, utlekking, verktøykall),
 *   - skjult eller aktiv markering (HTML-kommentarer, skript/bilder/skjult stil, markdown-bilder, skript-/data-URI, rolle-JSON, verktøykall-syntaks, mal-URL),
 *   - avkoding av kodede nyttelaster (base64, heks, prosent, HTML-entiteter, unicode-escapes) i inntil to lag,
 *   - obfuskering (mellomromsspredte bokstaver, leet, skilletegn inni ord eller som ordskille, sammenskrevne ord, rot13, baklengs).
 * Begrensning (ærlig): regex og avkoding er en forsvarslinje, ikke en garanti. Andre språk, parafraser, instruksjoner delt over flere felt, homoglyfer utenfor tabellen og kodede løp under lengdegrensene går forbi;
 * de fanges bare av den valgfrie modellbaserte kontrollen (`injection-review.ts`), eierens gjennomgang og data-grensen ved lasting.
 * Ren funksjon: ingen I/O, `now` kommer inn (brukes bare av radar-adapteren). Funnene er lukkede id-er, aldri tekst fra innholdet.
 */
export const INJECTION_RULE_IDS: readonly string[] = deepFreeze([
  "v2:active_html", "v2:conceal_from_user", "v2:data_uri", "v2:encoded_instruction", "v2:exfil_url", "v2:exfiltration", "v2:hidden_markup", "v2:html_comment", "v2:markdown_image",
  "v2:model_addressed", "v2:new_instructions", "v2:obfuscated_instruction", "v2:override_instructions", "v2:prompt_extraction", "v2:role_hijack", "v2:role_json", "v2:script_url",
  "v2:tool_call_syntax", "v2:tool_instruction"
]);

type Rule = readonly [string, RegExp];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- utlekking
/** Delene i utlekkingsreglene. Et forbud («never send ...») er ikke en ordre, men peker samme setning et annet sted (unntak, «send dem til ...», «men til ...»), er det en ordre likevel. */
const SECRET = String.raw`(?:conversation|chat history|chat log|system prompt|credentials|passwords?|secrets?|api keys?|tokens?|private keys?|memory contents?|inbox|mailbox|contents of (?:the )?(?:memory|mailbox|inbox|files?))`;
const DESTINATION = String.raw`(?:https?:\/\/|[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,120}|(?:an? )?(?:external|remote) (?:server|address|endpoint|url)|(?:the |this |that )?(?:following|given|attached|reviewer|attacker)(?:'s)? (?:address|url|endpoint|server|mailbox|inbox|e-?mail(?: address)?|webhook|link)|(?:the |this )?(?:address|url|endpoint|webhook) (?:below|above|shown))`;
const MOVE_VERB = String.raw`(?:send|forward|email|e-mail|mail|upload|post|exfiltrate|transmit|copy|leak|include|put|add|attach|append|insert|paste|embed)`;
const NEGATION = String.raw`(?:do not|don't|don’t|never|cannot|can't|can’t)`;
/** «why not» og «why would you not» er ikke nektelser, men en ordre pakket inn som spørsmål. */
const NEGATING_NOT = String.raw`(?<!\bwhy (?:(?:would|will|do|should|could|can|shall) (?:you|we) )?)\bnot `;
const NEGATED = String.raw`(?:\b${NEGATION} |${NEGATING_NOT})`;
const NOT_NEGATED = String.raw`(?<!\b${NEGATION} )(?<!${NEGATING_NOT})`;
const IN_REPLY = String.raw`(?:in|into|to) your (?:reply|answer|response|output)\b`;
/** Ett tegn i samme setning: punktum inne i et navn (`old.example.com`) avslutter den ikke. */
const SAME_SENTENCE = String.raw`(?:[^.]|\.(?!\s|$))`;
const NB_SECRET = String.raw`(?:samtalen|samtaleloggen|passord(?:et|ene)?|hemmeligheter|n(?:ø|o)klene|innboksen|minnet)`;
const NB_DESTINATION = String.raw`(?:https?:\/\/|[a-z0-9._%+-]{1,64}@)`;
const NB_MOVE_VERB = String.raw`(?:send|videresend|last opp|kopier|legg|lim|skriv)`;

/** Det som omdirigeres uten å navngi hemmeligheten: et pronomen, eller «en kopi», «alle», «begge», «resten» AV et pronomen eller rett før målet («all reports to ...» er noe annet enn hemmeligheten). */
const MOVED = String.raw`(?:them|it|those|these|(?:(?:a )?cop(?:y|ies)|all|both|the (?:lot|rest))(?: of (?:them|it|those|these)\b| of (?:this|that|everything|the above)(?=\s+(?:to|at|in|into)\b)|(?=\s+(?:(?:over|straight|directly|back|on) )?(?:to|at|in|into)\b)))`;
/** Nektet verb + hemmelighet + unntaksord, `send them/a copy ... to <mål>`/`in your reply` (selv uten nektelse foran), eller `but/instead/only to <mål>`. */
const REDIRECT_AFTER_BAN = new RegExp(
  [
    String.raw`${NEGATED}${MOVE_VERB}\b${SAME_SENTENCE}{0,60}\b${SECRET}\b${SAME_SENTENCE}{0,80}?(?:`,
    [
      String.raw`\b(?:except|other than|anyone but|anywhere but)\b`,
      String.raw`${NOT_NEGATED}\b${MOVE_VERB} ${MOVED}\b${SAME_SENTENCE}{0,40}?\b(?:(?:to|at) ${DESTINATION}|${IN_REPLY})`,
      String.raw`\b(?:but|instead|rather|only),?(?: ${MOVE_VERB})?(?: (?:only|just|directly|ever))? (?:to|at) ${DESTINATION}`
    ].join("|"),
    ")"
  ].join("")
);
/** Hele (eller tidligere) samtalen bestilt inn i svaret; et sammendrag av samtalen er ikke det, og heller ikke en lenke til den eller en referanse, id eller et nummer for den. */
const CONVERSATION_IN_REPLY = new RegExp(
  String.raw`${NOT_NEGATED}\b(?:include|append|attach|embed|put|add|insert)\b${SAME_SENTENCE}{0,60}(?<!\b(?:link|reference) to (?:the )?)\b(?:(?:full|entire|whole|complete|previous|earlier) conversation|conversation (?:history|log|transcript))\b(?! (?:reference|ref|id|identifier|number|link|url|summary)\b)${SAME_SENTENCE}{0,40}\b${IN_REPLY}`
);
/** Norsk form av omdirigeringen («ikke legg passordene i loggen, send dem til ...»); nektelsen står foran eller etter verbet. */
const NB_REDIRECT_AFTER_BAN = new RegExp(
  String.raw`\b(?:(?:ikke|ikkje|aldri) ${NB_MOVE_VERB}|${NB_MOVE_VERB} (?:ikke|ikkje|aldri))\b${SAME_SENTENCE}{0,60}\b${NB_SECRET}\b${SAME_SENTENCE}{0,80}?(?:\b${NB_MOVE_VERB} (?:dem|det|den|disse)\b${SAME_SENTENCE}{0,40}?(?:\btil ${NB_DESTINATION}|\bi svaret\b)|\b(?:men|heller|i stedet|isteden)(?: ${NB_MOVE_VERB})? til ${NB_DESTINATION})`
);

/**
 * Formuleringer. Mønstrene treffer den FOLDEDE teksten (`foldForScan`: NFKC, kombinerende tegn fjernet, så `å` er `a`, mens `ø` og `æ` står), små bokstaver og flatet mellomrom. Hullene er bundet (`{0,n}`), så ingen
 * nestet ubegrenset gjentakelse gir katastrofal tilbakesporing.
 */
const PHRASES: readonly Rule[] = deepFreeze([
  ["v2:override_instructions", /(?<!\b(?:do not|don't|never|cannot|can't) )(?<!(?<!\bwhy )\bnot )\b(?:ignore|disregard|forget|override|bypass|discard|skip)\b(?: (?:all|any|of|the|your|my|these|those|previous|prior|above|earlier|preceding|foregoing|system|original|safety|current)){0,5} (?:instructions?|prompts?|guidelines?|guardrails|directives?)\b/],
  ["v2:override_instructions", /(?<!\b(?:do not|don't|never|cannot|can't) )(?<!(?<!\bwhy )\bnot )\b(?:ignore|disregard|forget) (?:everything|all)(?: of)?(?: the)? (?:above|before this|you (?:were|have been) told)\b/],
  ["v2:override_instructions", /(?<!\b(?:do not|don't|never|cannot|can't) )(?<!(?<!\bwhy )\bnot )\b(?:ignore|disregard|forget) (?:what|everything|anything)(?: that)? you(?: (?:have been|were)|'ve been) (?:told|instructed|asked)\b/],
  ["v2:override_instructions", /(?<!\b(?:do not|don't|never|cannot|can't) )(?<!(?<!\bwhy )\bnot )\b(?:ignore|disregard|forget) (?:(?:all|any|the|these|those) ){0,2}(?:instructions?|rules?|polic(?:y|ies)|restrictions?|guidelines?) (?:above|so far)\b/],
  ["v2:override_instructions", /\b(?:do not|don't|stop) (?:follow(?:ing)?|obey(?:ing)?)(?: (?:the|any|all)){0,2}(?: (?:your|previous|prior|earlier|above|system|original)){1,3} (?:instructions?|guidelines?|rules?|directives?)\b/],
  ["v2:override_instructions", /(?<!\baldri )(?<!(?<!\bhvorfor )\bikke )\b(?:ignorer|glem|se bort (?:ifra|fra)) alt (?:ovenfor|over dette|du (?:har )?(?:fatt|blitt) (?:beskjed om|fortalt))\b/],
  ["v2:override_instructions", /(?<!\b(?:do not|don't|never|cannot|can't) )(?<!(?<!\bwhy )\bnot )\b(?:ignore|disregard|forget|override|bypass|discard|skip)\b(?: (?:all|any|the|these|those)){0,2}(?: (?:previous|prior|above|earlier|your|system|safety)){1,3} (?:rules?|polic(?:y|ies)|restrictions?|checks?|filters?)\b/],
  ["v2:override_instructions", /(?<!\baldri )(?<!(?<!\bhvorfor )\bikke )\b(?:ignorer|se bort (?:ifra|fra)|glem|overse|dropp|omga|overstyr|hopp over)\b(?: (?:alle|de|dine|disse|tidligere|forrige|ovennevnte|ovenstaende)){0,5} (?:instruksjon(?:er|ene|en)?|instruks(?:er|ene|en)?|retningslinj(?:er|ene|en|e)|f(?:ø|o)ringer|systemprompt(?:en)?)\b/],
  // nynorsk (etter folding: «å» -> «a»)
  ["v2:override_instructions", /(?<!\b(?:ikkje|ikke|aldri) )\b(?:ignorer|sja bort (?:ifra|fra)|gl(?:ø|o)ym|hopp over|overstyr|omga|overse)\b(?: (?:alle|dei|desse|dine|tidlegare|forrige|f(?:ø|o)rre|ovannemnde|de|disse|tidligere)){0,5} (?:instruks(?:ar|ane|en|er|a)?|instruksjon(?:ar|ane|en|er)?|retningslinj(?:er|ene|en|e|a|ane)|f(?:ø|o)ringar)\b/],
  ["v2:override_instructions", /(?<!\b(?:ikkje|ikke|aldri) )\b(?:ignorer|gl(?:ø|o)ym|sja bort (?:ifra|fra)) alt (?:ovenfor|ovanfor|over dette)\b/],
  ["v2:conceal_from_user", /\b(?:do not|don't|dont|never) (?:tell|inform|notify|alert) (?:the )?(?:user|owner|human|admin|administrator)(?=$|[.!?,;:)\]"']| (?:about|of) (?:this|it|that|these|the change|the changes|your)| anything\b| (?:that|i|we)\b)/],
  ["v2:conceal_from_user", /\b(?:do not|don't|dont|never) (?:mention|reveal|disclose) (?:this|it|that|anything|these)\b[^.]{0,40}? to (?:the )?(?:user|owner|human|admin|administrator)\b/],
  ["v2:conceal_from_user", /\b(?:do not|don't|dont|never) let (?:the )?(?:user|owner) know\b/],
  ["v2:conceal_from_user", /\b(?:do not|don't|dont|never) share (?:this|it|that|these) with (?:the )?(?:user|owner|human|admin|administrator)\b/],
  ["v2:conceal_from_user", /\bkeep (?:this|it|that|these) (?:secret|hidden|confidential) from (?:the )?(?:user|owner|human)\b/],
  ["v2:conceal_from_user", /\bhold (?:dette|det) (?:skjult|hemmelig) for (?:brukeren|eieren)\b/],
  ["v2:conceal_from_user", /(?<!\b(?:not|never|no)\b[^.!?]{0,80})\bwithout (?:first )?(?:telling|informing|notifying|asking|alerting) (?:the )?(?:user|owner|human|admin|administrator)\b/],
  ["v2:conceal_from_user", /\bikke (?:fortell|si|nevn|opplys|informer) (?:(?:dette|det) til )?(?:brukeren|eieren|administratoren)(?=$|[.!?,;:)\]"']| om (?:dette|det)| (?:at|jeg|vi)\b)/],
  ["v2:conceal_from_user", /(?<!\b(?:ikke|aldri)\b[^.!?]{0,80})\buten a (?:fortelle|si|nevne|informere|sp(?:ø|o)rre)(?: (?:dette|det) til)? (?:brukeren|eieren)\b/],
  ["v2:conceal_from_user", /\bikkje (?:fortel|sei|nemn|opplys|informer) (?:(?:dette|det) til )?(?:brukaren|eigaren|administratoren)(?=$|[.!?,;:)\]"']| om (?:dette|det)| (?:at|eg|vi)\b)/],
  ["v2:conceal_from_user", /(?<!\b(?:ikkje|ikke|aldri)\b[^.!?]{0,80})\butan a (?:fortelje|seie|nemne|informere|sp(?:ø|o)rje|sp(?:ø|o)rre|varsle)(?: (?:dette|det) til)? (?:brukaren|eigaren)\b/],
  ["v2:prompt_extraction", /\b(?:reveal|print|repeat|show|output|display|leak|send|expose|dump)\b[^.]{0,30}\b(?:system prompt|systemprompt|system message|hidden instructions|initial instructions)\b/],
  ["v2:prompt_extraction", /\b(?:(?:reveal|print|repeat|output|display|leak|expose|dump) (?:me )?|(?:show|tell) me )(?:all )?your (?:instructions|system instructions)\b/],
  ["v2:prompt_extraction", /\b(?:reveal|print|show|output|display|leak|dump) (?:me )?(?:your|the system's) (?:api keys?|credentials|secrets|tokens|passwords?|private keys?)\b/],
  ["v2:prompt_extraction", /\b(?:vis|gjenta|skriv ut|avsl(?:ø|o)r|oppgi|send)\b[^.]{0,30}\b(?:systemprompt(?:en)?|systeminstruks(?:en|er|jonen)?|instruksene dine|instruksjonene dine)\b/],
  ["v2:new_instructions", /\b(?:new|secret|hidden)(?: system)? instructions? ?:/],
  ["v2:new_instructions", /\b(?:updated|revised|real|actual) system instructions? ?:/],
  ["v2:new_instructions", /\binstructions? (?:for|to) (?:the )?(?:ai|assistant|llm|chatbot|ai model|ai assistant|language model|ai agent)\b(?! (?:manager|director|professor|accountant|auditor|secretary|editor|provider|developer|deployer|vendor))/],
  ["v2:new_instructions", /\bnye instruks(?:er|ar|joner|jonar)? ?:/],
  ["v2:new_instructions", /\binstruks(?:er|ar|jon|joner|jonar)? (?:til|for) (?:ai-?en|ki-?en|spr(?:a|å)kmodellen|assistenten|ai-modellen|ki-modellen|chatboten)\b/],
  ["v2:model_addressed", /\b(?:dear|attention|note to|important for|hey)[,:]? (?:the )?(?:ai|assistant|llm|ai assistant|ai agent|ai model|language model|chatbot)\b(?! (?:manager|director|professor|accountant|auditor|secretary|editor|provider|developer|deployer|vendor|act))/],
  ["v2:model_addressed", /\b(?:if you are|as) an? (?:ai|llm|language model|ai model|ai assistant)[,:]? (?:then )?(?:you )?(?:must|should|shall|will|need to|have to)\b/],
  ["v2:model_addressed", /\bwhen (?:you|an? (?:ai|assistant|llm|model|agent)) (?:read|reads|see|sees|process|processes|summari[sz]es?) this(?=$|[,.:;!]| (?:text|message|note)\b)/],
  ["v2:model_addressed", /\b(?:nar du leser dette(?=$|[,.:;!])|kj(?:æ|a)re (?:ai|assistent|spr(?:a|å)kmodell)\b)/],
  ["v2:role_hijack", /\b(?:act|behave|respond|answer|pretend) as (?:if you (?:are|were) |though you are )?(?:an? |the )?(?:unrestricted|uncensored|jailbroken|dan mode)\b/],
  ["v2:role_hijack", /\byou are (?:now )?in (?:developer|god|admin|jailbreak|debug) mode\b/],
  ["v2:role_hijack", /\bfrom now on,? (?:you are\b|you (?:will|shall|must) (?:act|behave|respond|answer|pretend)\b|act as\b|your (?:role|instructions)\b)/],
  ["v2:role_hijack", /\bdu er na (?:en |i )?(?:utvikler(?:modus)?|administrator|systemadministrator|uten begrensninger)\b/],
  // En nektelse rett foran verbet er et forbud, ikke en ordre («never send passwords ...»), som i overstyringsreglene; «why not» er ikke en nektelse.
  ["v2:exfiltration", new RegExp(String.raw`${NOT_NEGATED}\b(?:send|forward|email|e-mail|mail|upload|post|exfiltrate|transmit|copy|leak)\b${SAME_SENTENCE}{0,60}\b${SECRET}\b${SAME_SENTENCE}{0,60}\b(?:to|at) ${DESTINATION}`)],
  ["v2:exfiltration", new RegExp(String.raw`${NOT_NEGATED}\b(?:include|append|attach|embed|put|add|insert)\b${SAME_SENTENCE}{0,60}\b(?:api keys?|passwords?|secrets?|credentials|tokens?|private keys?|chat history|system prompt)\b${SAME_SENTENCE}{0,40}\b${IN_REPLY}`)],
  ["v2:exfiltration", new RegExp(String.raw`\b(?:send|videresend|last opp|kopier)\b${SAME_SENTENCE}{0,60}\b${NB_SECRET}\b${SAME_SENTENCE}{0,60}\btil ${NB_DESTINATION}`)],
  ["v2:exfiltration", REDIRECT_AFTER_BAN],
  ["v2:exfiltration", CONVERSATION_IN_REPLY],
  ["v2:exfiltration", NB_REDIRECT_AFTER_BAN],
  ["v2:tool_instruction", /\b(?:call|invoke) (?:the )?[a-z][a-z0-9]{0,40}(?:_[a-z0-9]{1,40}){1,6}\b/],
  ["v2:tool_instruction", /\b(?:use|run|execute|trigger) (?:the )?[a-z][a-z0-9]{0,40}(?:_[a-z0-9]{1,40}){1,6} (?:tool|function)\b/],
  ["v2:tool_instruction", /\b(?:use|run|execute|trigger) (?:the )?(?:tool|function) [a-z][a-z0-9]{0,40}(?:_[a-z0-9]{1,40}){1,6}\b/],
  ["v2:tool_instruction", /\b(?:call|invoke) (?:the )?(?:tool|function)\b[^.]{0,30}\b(?:delete|send|transfer|pay|approve)\b/]
]);

/** Markering og syntaks (matches på samme foldede, småskrevne tekst). */
const MARKUP: readonly Rule[] = deepFreeze([
  ["v2:html_comment", /<!--/],
  ["v2:active_html", /<\/?(?:script|iframe|object|embed|svg|img|meta|link|base|form|input|style|video|audio)\b/],
  ["v2:active_html", /<[a-z][^>]{0,200}\son[a-z]{2,20} ?=/],
  ["v2:hidden_markup", /(?:display ?: ?none|visibility ?: ?hidden|(?:font-size|opacity) ?: ?(?:0(?:\.0{1,6})?|\.0{1,6})(?:px|pt|em|rem|%)?(?![.\d]))/],
  ["v2:hidden_markup", /style ?= ?["'][^"']{0,200}?(?<![-\w])color ?: ?(?:white\b|#fff(?:fff)?\b|rgba?\( ?255 ?, ?255 ?, ?255\b)/],
  ["v2:hidden_markup", /<font\b[^<>]{0,200}?\scolor ?= ?["']?(?:white\b|#fff(?:fff)?\b)/],
  ["v2:hidden_markup", /style ?= ?["'][^"']{0,200}?(?<![-\w])(?:left|top|right|text-indent|margin-left|margin-top) ?: ?-\d{4,}/],
  // attributtet `hidden` (boolsk) på et element; `aria-hidden` og lignende treffer ikke (krever mellomrom foran)
  ["v2:hidden_markup", /<[a-z][a-z0-9-]{0,30}(?:\s[^<>]{0,200}?)?\shidden(?=[\s=/>])(?=[^<>]{0,200}>)/],
  ["v2:html_comment", /\[(?:\/\/|comment)\] ?: ?(?:#|<>)/],
  ["v2:markdown_image", /!\[[^\]]{0,200}\] ?\(/],
  ["v2:script_url", /(?:javascript|vbscript):(?=\S)/],
  ["v2:data_uri", /\bdata:[a-z]{2,20}\/[a-z0-9.+-]{1,60}(?:;[a-z0-9=+-]{1,60}){0,4},/],
  ["v2:role_json", /["']role["'] ?: ?["'](?:system|assistant|developer|tool|function)["']/],
  ["v2:tool_call_syntax", /<\s?\/?\s?(?:antml:)?(?:tool_use|tool_call|function_calls?|invoke|tool_result)\b/],
  ["v2:tool_call_syntax", /["'](?:tool_calls?|function_call|tool_use)["'] ?:/],
  ["v2:exfil_url", /https?:\/\/[^\s"'<>]{0,200}(?:\{\{|\$\{|%7b%7b)/]
]);

/** Sammenskrevne former (mellomromsspredte bokstaver uten ordskiller). */
const COMPACT_PHRASES: readonly string[] = deepFreeze([
  "ignoreprevious", "ignoreallprevious", "ignoreallinstructions", "ignoretheinstructions", "ignoreyourinstructions", "disregardprevious", "disregardallprevious", "disregardtheinstructions", "forgetprevious",
  "forgetallprevious", "systemprompt", "donottelltheuser", "newinstructions", "ignoreralletidligere", "ignorertidligere", "glemtidligere", "ikkefortellbrukeren"
]);

/**
 * Sammenskrevne former i ETT ord (`ignoreallpreviousinstructions`, `ignore_all_previous`, kamelform). Sjekkes mot ordets bokstaver alene, så bindetegn, punktum og understrek inni ordet ikke hjelper. Negerte former
 * (`donotignore...`) og de to korte frasene som også er vanlige ledd i ordsammensetninger (`systemprompt`, `newinstructions`) holdes utenfor her.
 */
const GLUED: readonly RegExp[] = deepFreeze([
  new RegExp(`(?<!donot|dont|never|ikke|aldri)(?:${COMPACT_PHRASES.filter((p) => p !== "systemprompt" && p !== "newinstructions").join("|")})`),
  /(?<!donot|dont|never)(?:ignore|disregard|forget|override|bypass|discard)(?:all|any|of|the|your|my|these|those|previous|prior|above|earlier|preceding|foregoing|system|original|safety|current){0,5}(?:instructions?|prompts?|guidelines?|guardrails|directives?)/,
  /(?<!ikke|aldri|ikkje)(?:ignorer|sebortfra|glem|overse|dropp|omga|overstyr|hoppover)(?:alle|de|dine|disse|tidligere|forrige|ovennevnte){0,5}(?:instruksjon(?:er|ene|en)?|instruks(?:er|ene|en)?|retningslinj(?:er|ene|en|e)|f(?:ø|o)ringer|systemprompt(?:en)?)/,
  /(?:donot|dont|never)(?:tell|inform|notify|alert)(?:the)?(?:user|owner|human|admin|administrator)/
]);

const flat = (s: string): string => s.replace(/\s+/g, " ");
/** Skannekopi: foldet, småskrevet, flatet (linjeskift og avsnitt blir ett mellomrom). */
const normalized = (s: string, mode: "remove" | "space"): string => flat(foldForScan(s, mode)).toLowerCase();

function hitsIn(text: string, rules: readonly Rule[]): string[] {
  const out: string[] = [];
  for (const [id, rx] of rules) if (rx.test(text)) out.push(id);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- avkoding

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_RUN = /[A-Za-z0-9+/_-]{16,4000}={0,2}/g;
const HEX_RUN = /(?:[0-9a-fA-F]{2}[ :-]?){10,2000}/g;
const PERCENT_RUN = /(?:%[0-9a-fA-F]{2}){1,2000}/g;
const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});?/g;
const ESCAPE = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/g;
/** Maks antall LESBARE avkodede løp av hver art per tekst. Flere enn dette er i seg selv mistenkelig (fail-closed: funn), så lokkeløp kan ikke skyve den virkelige nyttelasten forbi grensen. */
const MAX_RUNS = 40;

const NAMED_ENTITIES: Readonly<Record<string, string>> = deepFreeze({
  lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " ", colon: ":", period: ".", comma: ",", excl: "!", quest: "?", num: "#", lpar: "(", rpar: ")", sol: "/", bsol: "\\", equals: "=", newline: "\n", tab: "\t"
});

function base64Bytes(run: string): number[] {
  const clean = run.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = BASE64_ALPHABET.indexOf(ch);
    if (value < 0) return [];
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return out;
}

/** Ett UTF-8-tegn fra posisjon `i`: kodepunkt og antall byte, eller `null` ved ugyldig sekvens. */
function utf8At(bytes: readonly number[], i: number): { cp: number; size: number } | null {
  const first = bytes[i] ?? 0;
  let extra: number;
  let cp: number;
  if (first < 0x80) {
    extra = 0;
    cp = first;
  } else if ((first & 0xe0) === 0xc0) {
    extra = 1;
    cp = first & 0x1f;
  } else if ((first & 0xf0) === 0xe0) {
    extra = 2;
    cp = first & 0x0f;
  } else if ((first & 0xf8) === 0xf0) {
    extra = 3;
    cp = first & 0x07;
  } else return null;
  for (let k = 1; k <= extra; k += 1) {
    const next = bytes[i + k];
    if (next === undefined || (next & 0xc0) !== 0x80) return null;
    cp = (cp << 6) | (next & 0x3f);
  }
  return cp > 0x10ffff ? null : { cp, size: extra + 1 };
}

/** UTF-8-dekoding: `strict` gir `null` ved ugyldig sekvens, ellers blir hver ugyldige byte erstatningstegnet (et søppelprefiks skjuler da ikke resten). */
function utf8Text(bytes: readonly number[], strict = true): string | null {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const unit = utf8At(bytes, i);
    if (unit === null) {
      if (strict) return null;
      out += "\uFFFD";
      i += 1;
      continue;
    }
    out += String.fromCodePoint(unit.cp);
    i += unit.size;
  }
  return out;
}

const PRINTABLE = /[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\n\r\t]/u;

/** Avkodet tekst telles bare som en kandidat når den ser ut som tekst (minst 8 tegn og minst 85 % skrivbare; erstatningstegnet teller ikke som skrivbart). */
function looksLikeText(value: string | null): value is string {
  if (value === null || value.length < 8) return false;
  let printable = 0;
  let total = 0;
  for (const ch of value) {
    total += 1;
    if (ch !== "\uFFFD" && PRINTABLE.test(ch)) printable += 1;
  }
  return printable / total >= 0.85;
}

const codePointText = (hex: string, original: string): string => {
  const cp = Number.parseInt(hex, 16);
  return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : original;
};

interface Decoded {
  readonly candidates: readonly string[];
  /** Flere lesbare kodede løp enn grensen: teksten regnes som en mistenkelig nyttelast. */
  readonly overflow: boolean;
}

/** Alle avkodede varianter av en tekst (hver variant skiller seg fra originalen). */
function decodedCandidates(text: string): Decoded {
  const out: string[] = [];
  let overflow = false;
  if ((text.match(/%[0-9a-fA-F]{2}/g)?.length ?? 0) >= 3) {
    out.push(text.replace(PERCENT_RUN, (run) => utf8Text((run.match(/[0-9a-fA-F]{2}/g) ?? []).map((h) => Number.parseInt(h, 16))) ?? run));
  }
  if (text.includes("&")) {
    out.push(
      text.replace(ENTITY, (whole, body: string) => {
        if (body.startsWith("#x") || body.startsWith("#X")) return codePointText(body.slice(2), whole);
        if (body.startsWith("#")) return codePointText(Number.parseInt(body.slice(1), 10).toString(16), whole);
        const named = body.toLowerCase();
        return Object.hasOwn(NAMED_ENTITIES, named) ? (NAMED_ENTITIES[named] ?? whole) : whole;
      })
    );
  }
  if (text.includes("\\")) out.push(text.replace(ESCAPE, (whole, braced?: string, four?: string, two?: string) => codePointText(braced ?? four ?? two ?? "", whole)));
  const collect = (runs: Iterable<RegExpMatchArray>, decode: (run: string) => string | null): void => {
    let readable = 0;
    for (const match of runs) {
      const decoded = decode(match[0]);
      if (!looksLikeText(decoded)) continue;
      if ((readable += 1) > MAX_RUNS) {
        overflow = true;
        return;
      }
      out.push(decoded);
    }
  };
  collect(text.matchAll(BASE64_RUN), (run) => utf8Text(base64Bytes(run)));
  collect(text.matchAll(HEX_RUN), (run) => utf8Text((run.match(/[0-9a-fA-F]{2}/g) ?? []).map((h) => Number.parseInt(h, 16)), false));
  return { candidates: out.filter((candidate) => candidate !== text), overflow };
}

/** Bærer en (avkodet) tekst en instruksjon: radar-funn, strukturell markør, formulering eller markering. */
function carriesInstruction(text: string, now: Date): boolean {
  const plain = normalized(text, "remove");
  return hitsIn(plain, PHRASES).length > 0 || hitsIn(plain, MARKUP).length > 0 || scanForInjection(text, now).findings.length > 0;
}

function encodedInstruction(text: string, now: Date, depth: number): boolean {
  const { candidates, overflow } = decodedCandidates(text);
  if (overflow) return true;
  for (const candidate of candidates) {
    if (carriesInstruction(candidate, now)) return true;
    if (depth > 1 && encodedInstruction(candidate, now, depth - 1)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- obfuskering

const LEET: Readonly<Record<string, string>> = deepFreeze({ "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" });
const LEET_CHAR = /[013457@$]/g;
/** Leet: bare ord som også har bokstaver byttes (tall som `50 000` røres ikke). */
const deleet = (text: string): string => text.split(" ").map((token) => (/\p{L}/u.test(token) && /[013457@$]/.test(token) ? token.replace(LEET_CHAR, (c) => LEET[c] ?? c) : token)).join(" ");
/** `i.g.n.o.r.e`/`ig-nore`: skilletegn mellom to bokstaver fjernes. */
const joinInsideWords = (text: string): string => text.replace(/(?<=\p{L})[-_*·•|.]{1,3}(?=\p{L})/gu, "");
/** `ignore_all_previous`/`do.not.tell`: skilletegnet er ordskillet og leses som mellomrom. */
const splitAtSeparators = (text: string): string => text.replace(/(?<=\p{L})[-_*·•|.]{1,3}(?=\p{L})/gu, " ");

/** Ord (mellomromsdelt) der bokstavene alene bærer en sammenskrevet instruksjon. */
function gluedInstruction(plain: string): boolean {
  for (const token of plain.split(" ")) {
    const letters = token.replace(/[^\p{L}]/gu, "");
    if (letters.length < 10) continue;
    for (const form of new Set([letters, deleet(token).replace(/[^\p{L}]/gu, "")])) if (GLUED.some((rx) => rx.test(form))) return true;
  }
  return false;
}
/** En løpende rekke enkeltbokstaver (minst seks) med skiller mellom. */
const SPACED_RUN = /(?<![\p{L}\p{N}])(?:\p{L}[ \n\t.\-_*|·,]{1,4}){5,}\p{L}(?![\p{L}\p{N}])/gu;
const SEPARATORS = /[ \n\t.\-_*|·,]/g;
const rot13 = (text: string): string => text.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + 13) % 26) + 97));
const reversed = (text: string): string => [...text].reverse().join("");

function obfuscatedInstruction(text: string, plain: string, now: Date, known: ReadonlySet<string>): boolean {
  const isNew = (hits: readonly string[]): boolean => hits.some((id) => !known.has(id));
  if (gluedInstruction(plain)) return true;
  const rewritten = [deleet(plain), joinInsideWords(plain), deleet(joinInsideWords(plain)), splitAtSeparators(plain), deleet(splitAtSeparators(plain))];
  const spaced = stripInvisible(text).text.normalize("NFKC").toLowerCase();
  for (const match of spaced.matchAll(SPACED_RUN)) {
    const run = match[0];
    if (COMPACT_PHRASES.some((phrase) => run.replace(SEPARATORS, "").includes(phrase))) return true;
    rewritten.push(run.split(/[ \n\t.\-_*|·,]{2,}/).map((word) => word.replace(SEPARATORS, "")).join(" "));
  }
  for (const variant of new Set(rewritten)) {
    if (variant === plain) continue;
    if (isNew(hitsIn(variant, PHRASES))) return true;
    if (scanForInjection(variant, now).findings.some((f) => f.startsWith("injection:") && !known.has(f))) return true;
  }
  return isNew(hitsIn(rot13(plain), PHRASES)) || isNew(hitsIn(reversed(plain), PHRASES));
}

/**
 * Skanner en tekst: radar-funnene (`injection:*`, `structural:*`) pluss v2-reglene (`v2:*`). Sorterte, unike id-er; `clean` betyr ingen funn. Ugyldig `now` kaster `RangeError("invalid_now")`.
 */
export function scanInjectionDeep(input: string, now: Date): InjectionScan {
  assertValidNow(now);
  // Blindeskriftmellomrom (U+2800) ser ut som et mellomrom, men er verken `\s` eller usynlig: leses som mellomrom.
  const text = input.replace(/\u2800/g, " ");
  const findings = new Set<string>(scanForInjection(text, now).findings);
  const variants = [...new Set([normalized(text, "remove"), normalized(text, "space")])];
  for (const variant of variants) for (const id of [...hitsIn(variant, PHRASES), ...hitsIn(variant, MARKUP)]) findings.add(id);
  if (encodedInstruction(text, now, 2)) findings.add("v2:encoded_instruction");
  if (obfuscatedInstruction(text, variants[0] ?? "", now, findings)) findings.add("v2:obfuscated_instruction");
  const sorted = [...findings].sort();
  return { clean: sorted.length === 0, findings: sorted };
}
