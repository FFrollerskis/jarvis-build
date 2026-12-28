/**
 * Fast Router v1 (CANONICAL_SPEC §4): deterministisk intentmatch i ren kode.
 * Kjente kommandoer skal ALDRI trenge en stor LLM - de rutes hit på
 * millisekunder. Rask bane hopper over LLM-en, aldri over Policy Gateway.
 */
export type FastIntent =
  | { kind: "system_status" }
  /** EV-1 (D-412): «hva er galt med deg» - kildebelagt selvdiagnose via Policy Gateway (aldri LLM). */
  | { kind: "self_diagnosis" }
  /** EV-2 (D-417): «hvor bra yter du» - SLO/forverring/dataskvalitet via Policy Gateway (aldri LLM). */
  | { kind: "slo_report" }
  /** WP-B (D-452): «hvordan utvikler du deg» - evolusjonsportene (EV-0…EV-23) i observasjonsmodus via Policy Gateway (aldri LLM). */
  | { kind: "evolution_report" }
  /** D-424: «hva koster du» - run-rate fra cost_events via Policy Gateway (aldri LLM). */
  | { kind: "cost_report" }
  /** WP-C4: «hva har du hjulpet meg med»/«verdi»/«bruk» - Value Center (bruk per verdiløkke, kun tall) via Policy Gateway (aldri LLM). */
  | { kind: "value_report" }
  /** D-424: «… i bakgrunnen» - eierens egen melding legges som bakgrunnsjobb via Policy Gateway; en svak lokal modell skal ikke måtte velge verktøy. */
  | { kind: "delegate_background"; prompt: string }
  | { kind: "task_status"; task_id: string }
  | { kind: "create_task"; goal: string }
  | { kind: "cancel_task"; task_id: string }
  | { kind: "help" }
  /**
   * WP-SECFIX5b: eierens «ny samtale» (kontekstgrense). Eksakt, forankret kommando - aldri midt i en setning og aldri som spørsmål. Treffet alene gjør ingenting: samtalemotoren setter grensen KUN for tekst eieren
   * selv har skrevet (ikke tale, bakgrunnsjobb eller en annen person), og ingen verktøy kan utføre den.
   */
  | { kind: "new_conversation" }
  /** Stedsbevisst: rommet kommer fra identitetskonteksten (site_id/room_id), aldri fra teksten alene. */
  | { kind: "home_light"; on: boolean };

const PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => FastIntent]> = [
  [/^(status|systemstatus)\s*$/i, () => ({ kind: "system_status" })],
  [
    /^(?:hva er galt(?: med deg)?(?: nå| akkurat nå)?|hva feiler(?: det)?(?: på deg)?|er du frisk|selv-?diagnose|diagnos(?:er|ér) deg|what'?s wrong(?: with you)?)\s*[?!.]*\s*$/i,
    () => ({ kind: "self_diagnosis" })
  ],
  [
    /^(?:hvor (?:bra|rask) yter du|er du treg|ytelse|ytelsesstatus|slo|tjenestemål|har noe blitt dårligere|dataskvalitet|datakvalitet)\s*[?!.]*\s*$/i,
    () => ({ kind: "slo_report" })
  ],
  [
    /^(?:hvordan utvikler du deg|hvordan går det med utviklingen din|evolusjon(?:srapport|sstatus|sportene)?|evolusjonsporter|hva kan du forbedre(?: hos deg selv)?|hva har du lært|selvforbedring(?:srapport)?|self-?improvement)\s*[?!.]*\s*$/i,
    () => ({ kind: "evolution_report" })
  ],
  [
    /^(?:hva koster (?:du|det)(?: meg)?(?: nå| i måneden| per måned| å kjøre deg)?|hvor mye (?:har du|har jeg|har det) (?:kostet|brukt)(?: .*)?|run-?rate|kostnad(?:er)?|api-?regning(?:en)?|regningen)\s*[?!.]*\s*$/i,
    () => ({ kind: "cost_report" })
  ],
  [
    // WP-C4: hele meldingen må være spørsmålet (ankret) - setninger som bare nevner «verdi»/«bruk» («verdi av bilen min», «bruk av tid») går til den intelligente banen.
    /^(?:hva har du (?:hjulpet meg med|gjort for meg|levert)(?: (?:hittil|så langt|i det siste|denne uken|siste uke|i uka|i måneden|siste måned))?|hvor mye bruker (?:jeg )?deg|hvor nyttig er du|verdi(?:-?rapport|-?senter)?|value ?center|bruk(?:s(?:statistikk|metrikk))?|min bruk)\s*[?!.]*\s*$/i,
    () => ({ kind: "value_report" })
  ],
  [/^jobbstatus\s+(\S+)\s*$/i, (m) => ({ kind: "task_status", task_id: m[1] as string })],
  [/^opprett\s+jobb:?\s+(.+)$/i, (m) => ({ kind: "create_task", goal: (m[1] as string).trim() })],
  [/^avbryt\s+jobb\s+(\S+)\s*$/i, (m) => ({ kind: "cancel_task", task_id: m[1] as string })],
  [/^(hjelp|help)\s*$/i, () => ({ kind: "help" })],
  [/^(?:ny samtale|start samtalen på nytt|nullstill samtalen|new conversation)\s*[.!]*\s*$/i, () => ({ kind: "new_conversation" })],
  [/^(?:skru|slå) (på|av) lyset(?: her)?\s*$/i, (m) => ({ kind: "home_light", on: (m[1] as string).toLowerCase() === "på" })]
];

export const FAST_ROUTE_PATTERNS: readonly RegExp[] = PATTERNS.map(([pattern]) => pattern);

/**
 * L4 (gjennomgang av PR #312): hurtigbanen kjører SYNKRONT på hendelsesløkken for hver innkommende melding. Mønstre som ender i `\s*[?!.]*\s*$` (to tilstøtende kvantorer over mellomrom) og `\s+(.+)$` bruker O(n²) tid når
 * meldingen har et langt mellomromsløp og så et tegn som ikke passer: «verdi» + 32 000 mellomrom + «x» blokkerte hendelsesløkken i 2,5 s (også de eldre mønstrene: `kostnad` 1,9 s). Forsvaret er todelt og gjelder HELE klassen (også
 * mønstre som legges til senere), ikke bare det ene mønsteret:
 *   1. en melding på over 2 000 tegn er aldri en hurtigkommando (ingen kjent kommando er så lang) og går til den intelligente banen uten at noe regulært uttrykk kjøres,
 *   2. før matching kollapses hvert mellomromsløp til ÉN tegn (`" "`, eller `"\n"` når løpet inneholder et linjeskift, slik at ankrene `.`/`$` oppfører seg som før) - ingen kvantor kan da få mer enn ett mellomrom å jobbe med.
 * Normale meldinger oppfører seg som før; eneste forskjell er at flere mellomrom/tabulatorer mellom ordene i en kommando nå også gjenkjennes («hva  er galt med deg»).
 */
export const FAST_ROUTE_MAX_CHARS = 2_000;

/** Hvert mellomromsløp (inkl. tabulator, NBSP og Unicode-mellomrom) blir ETT tegn: `"\n"` hvis løpet inneholder et linjeskift, ellers `" "`. Lineær tid. */
function collapseWhitespaceRuns(text: string): string {
  return text.replace(/\s+/g, (run) => (/[\n\r\u2028\u2029]/.test(run) ? "\n" : " "));
}

/**
 * D-424: eksplisitt ønske om bakgrunnsjobb. Bestillingen må være tydelig: prefikset «bakgrunnsjobb:»/«deleger:», eller «i bakgrunnen» i en bestilling (verb i bydeform eller høflig «kan du …», se `isClearOrder`).
 * Spørsmål, forespørsler om å få noe fortalt eller listet og setninger OM bakgrunnen («hva kjører i bakgrunnen?») er ikke en bestilling. Ved tvil: ingen jobb - modellen svarer (og kan selv delegere).
 * Frasen og prefikset er definert ÉN gang (kildestrenger) og brukes både til å gjenkjenne bestillingen og til å fjerne den (`delegationRequestVariants`), så de to aldri kan komme ut av takt.
 */
const DELEGATE_PHRASE = String.raw`\bi bakgrunnen\b`;
const DELEGATE_PREFIX = String.raw`(?:bakgrunnsjobb|deleger)\s*:`;
const DELEGATE_MARK = new RegExp(`${DELEGATE_PHRASE}|^${DELEGATE_PREFIX}`, "i");
const DELEGATE_PREFIX_STRIP = new RegExp(String.raw`^\s*${DELEGATE_PREFIX}\s*`, "i");
const DELEGATE_PHRASE_ALL = new RegExp(DELEGATE_PHRASE, "gi");
/** Meldinger som åpner slik er spørsmål uansett hva som følger. */
const QUESTION_START = /^(?:hvorfor|hvordan|hvem|når|hva er|er det|er den|er jobben|kjører)\b/i;

/** Verb i bydeform og infinitiv i par (så formene ikke kommer ut av takt). «vis» og «liste» er med vilje utelatt: å få noe vist eller listet er å be om et svar, ikke å bestille en jobb. */
const ORDER_VERBS: ReadonlyArray<readonly [imperative: string, infinitive: string]> = [
  ["analyser", "analysere"], ["arkiver", "arkivere"], ["avbryt", "avbryte"], ["be", "be"], ["bearbeid", "bearbeide"], ["beregn", "beregne"], ["beskriv", "beskrive"], ["bestill", "bestille"], ["bla", "bla"], ["book", "booke"],
  ["bruk", "bruke"], ["bygg", "bygge"], ["dobbeltsjekk", "dobbeltsjekke"], ["dokumenter", "dokumentere"], ["filtrer", "filtrere"], ["finkjem", "finkjemme"], ["finn", "finne"], ["fiks", "fikse"], ["flytt", "flytte"],
  ["forbered", "forberede"], ["foreslå", "foreslå"], ["forklar", "forklare"], ["fortell", "fortelle"], ["fortsett", "fortsette"], ["fyll", "fylle"], ["få", "få"], ["følg", "følge"], ["generer", "generere"], ["gi", "gi"],
  ["gjennomfør", "gjennomføre"], ["gjennomgå", "gjennomgå"], ["gjør", "gjøre"], ["grav", "grave"], ["grupper", "gruppere"], ["gå", "gå"], ["hent", "hente"], ["hjelp", "hjelpe"], ["hold", "holde"], ["jobb", "jobbe"],
  ["kartlegg", "kartlegge"], ["kategoriser", "kategorisere"], ["kjør", "kjøre"], ["kontroller", "kontrollere"], ["kopier", "kopiere"], ["kvalitetssikre", "kvalitetssikre"], ["lag", "lage"], ["lagre", "lagre"], ["last", "laste"],
  ["legg", "legge"], ["les", "lese"], ["let", "lete"], ["meld", "melde"], ["merk", "merke"], ["minn", "minne"], ["noter", "notere"], ["oppdater", "oppdatere"], ["opprett", "opprette"], ["oppsummer", "oppsummere"],
  ["ordne", "ordne"], ["organiser", "organisere"], ["oversett", "oversette"], ["overfør", "overføre"], ["overvåk", "overvåke"], ["planlegg", "planlegge"], ["prioriter", "prioritere"], ["prøv", "prøve"], ["rapporter", "rapportere"],
  ["registrer", "registrere"], ["regn", "regne"], ["research", "research"], ["rett", "rette"], ["rydd", "rydde"], ["sammenlign", "sammenligne"], ["sammenlikn", "sammenlikne"], ["sammenstill", "sammenstille"], ["samle", "samle"],
  ["scan", "scanne"], ["se", "se"], ["send", "sende"], ["sett", "sette"], ["sjekk", "sjekke"], ["skaff", "skaffe"], ["skann", "skanne"], ["skriv", "skrive"], ["slett", "slette"], ["sorter", "sortere"], ["spør", "spørre"],
  ["start", "starte"], ["stopp", "stoppe"], ["summer", "summere"], ["svar", "svare"], ["synkroniser", "synkronisere"], ["søk", "søke"], ["ta", "ta"], ["tell", "telle"], ["tenk", "tenke"], ["test", "teste"], ["tolk", "tolke"],
  ["undersøk", "undersøke"], ["utarbeid", "utarbeide"], ["utfør", "utføre"], ["utform", "utforme"], ["utred", "utrede"], ["varsle", "varsle"], ["velg", "velge"], ["verifiser", "verifisere"], ["vurder", "vurdere"],
  ["eksporter", "eksportere"], ["evaluer", "evaluere"], ["feilsøk", "feilsøke"], ["formater", "formatere"], ["fullfør", "fullføre"], ["gjenopprett", "gjenopprette"], ["gransk", "granske"], ["importer", "importere"],
  ["inspiser", "inspisere"], ["installer", "installere"], ["klargjør", "klargjøre"], ["konfigurer", "konfigurere"], ["konverter", "konvertere"], ["migrer", "migrere"], ["oppgrader", "oppgradere"], ["optimaliser", "optimalisere"],
  ["publiser", "publisere"], ["ranger", "rangere"], ["rediger", "redigere"], ["reparer", "reparere"], ["reserver", "reservere"], ["revider", "revidere"], ["sikkerhetskopier", "sikkerhetskopiere"], ["valider", "validere"],
  // nynorsk
  ["fortel", "fortelje"], ["gje", "gje"], ["gjer", "gjere"], ["rekn", "rekne"], ["samanlikn", "samanlikne"], ["set", "setje"], ["sjå", "sjå"]
];
const IMPERATIVES: ReadonlySet<string> = new Set(ORDER_VERBS.map(([imperative]) => imperative));
const INFINITIVES: ReadonlySet<string> = new Set(ORDER_VERBS.map(([, infinitive]) => infinitive));
/** Småord uten eget innhold: de gjør ikke et verb til en bestilling («kjør nå i bakgrunnen»). */
const FILLER_WORDS: ReadonlySet<string> = new Set(["altså", "bare", "charlie", "da", "eh", "ellers", "fint", "flott", "gjerne", "hallo", "hei", "hm", "hmm", "ja", "jarvis", "jo", "men", "nå", "og", "ok", "okay", "okei", "samtidig", "så", "takk", "vennligst", "øh"]);
/** Tiltale og småord foran bestillingen («ok Jarvis, og så …», «God morgen, …»). */
const LEAD_IN: ReadonlySet<string> = new Set([...FILLER_WORDS, "ah", "akkurat", "bra", "deretter", "dessuten", "etterpå", "fantastisk", "forresten", "først", "glimrende", "god", "greit", "halla", "heisann", "herlig", "hør", "kult", "kveld", "morgen", "morn", "nei", "nydelig", "oi", "okey", "oki", "også", "perfekt", "skjønner", "strålende", "supert", "topp", "yo", "å"]);
/** Småord mellom «kan du» og verbet («kan du være så snill å …»). */
const REQUEST_FILLER: ReadonlySet<string> = new Set(["bare", "da", "gjerne", "litt", "nå", "og", "også", "snill", "så", "vennligst", "være", "å"]);
/** Står ett av disse rett etter verbet, er det et spørsmål («gjør du …?»), en nektelse («sjekk ikke …») eller et substantiv («bruk av …»), ikke en bestilling. */
const NOT_AN_ORDER_AFTER_VERB: ReadonlySet<string> = new Set(["av", "dere", "du", "eg", "han", "hun", "ikke", "ikkje", "jeg", "man", "me", "vi"]);
/** Ord som alene ikke sier hva som skal gjøres («gjør noe»). */
const EMPTY_OBJECTS: ReadonlySet<string> = new Set(["noe", "noen", "noko", "nokon"]);
/** Det eneste en setning med frasen kan inneholde når bestillingen står i en ANNEN setning («… . Gjør det i bakgrunnen», «I bakgrunnen, takk.»). */
const MODIFIER_WORDS: ReadonlySet<string> = new Set([...FILLER_WORDS, ...REQUEST_FILLER, "alt", "den", "det", "dette", "dem", "du", "er", "gjøre", "gjør", "ha", "heller", "helst", "jeg", "kan", "kjør", "kjøre", "med", "sammen", "ta", "vil"]);
/** Verb som ber om å få noe fortalt eller forklart: «fortell meg …», eller med spørreord, er det et spørsmål. */
const TELL_VERBS: ReadonlySet<string> = new Set(["forklar", "forklare", "fortel", "fortelje", "fortell", "fortelle"]);
const UPDATE_VERBS: ReadonlySet<string> = new Set(["oppdater", "oppdatere"]);
const LIST_VERBS: ReadonlySet<string> = new Set(["gi", "gje"]);
const LIST_NOUNS: ReadonlySet<string> = new Set(["liste", "lista", "listen", "oppdatering", "oppdateringen", "oversikt", "oversikta", "oversikten", "status", "statusen", "statusoppdatering"]);
/** Verb som arbeider PÅ objekter: bare disse kan bestille noe om «oppgavene i bakgrunnen»; å sjekke, finne eller stoppe dem handler om jobbene som alt kjører. */
const WORKS_ON_OBJECTS: ReadonlySet<string> = new Set([
  "analyser", "analysere", "arkiver", "arkivere", "dokumenter", "dokumentere", "eksporter", "eksportere", "evaluer", "evaluere", "gjennomgå", "kategoriser", "kategorisere", "merk", "merke", "oppdater", "oppdatere",
  "oppsummer", "oppsummere", "organiser", "organisere", "prioriter", "prioritere", "sorter", "sortere", "synkroniser", "synkronisere", "vurder", "vurdere"
]);
/** «kan du ikke gjøre det …» uten spørsmålstegn leses som et forbud for disse. */
const PROHIBITION_VERBS: ReadonlySet<string> = new Set(["avbryte", "gjøre", "gjere", "holde", "jobbe", "kjøre", "starte", "stoppe", "ta"]);
/** Forkortelser der punktum ikke avslutter setningen. */
const ABBREVIATIONS: ReadonlySet<string> = new Set(["bl.a", "ca", "dr", "dvs", "evt", "f.eks", "fr", "hr", "iht", "jf", "kl", "m.m", "mht", "nr", "o.l", "osv", "pga", "prof", "st"]);
/** Gap mellom et ord og frasen («kjører det nå i bakgrunnen»). */
const PHRASE_GAP = String.raw`(?:\s+(?:du|jeg|vi|det|noe|noen|nå|fortsatt|egentlig|alt|ennå|enda|lenger)){0,2}\s+i bakgrunnen(?![\p{L}\p{N}])`;
/** Frasen står inntil et tilstandsverb («noe som kjører i bakgrunnen»): meldingen handler OM bakgrunnen og bestiller ingenting. «PR-er» og «i går» er ikke tilstandsverb. */
const ABOUT_BACKGROUND = new RegExp(String.raw`(?<![\p{L}\p{N}-])(?:er|var|har|vært|kjører|kjørte|kjørt|kjøres|køyrer|køyrde|køyrt|(?<!\bi )går|gående|gått|ligg|ligger|ligget|skjer|skjedd|skjedde|jobbar|jobber|står|stått|pågår|pågående|pågått|foregår|foregått|gjøres|feilar)${PHRASE_GAP}`, "iu");
/** Bestemte flertallsformer inntil frasen viser til jobbene som alt kjører (se `WORKS_ON_OBJECTS`). */
const DEFINITE_BACKGROUND = new RegExp(String.raw`(?<![\p{L}\p{N}-])(?:agentane|agentene|jobbane|jobbene|oppgavene|oppgåvene|prosessane|prosessene)${PHRASE_GAP}`, "iu");
/** Frasen etterfulgt av et verb er en setning om det som står der («jobben i bakgrunnen feilet»); «er du snill» er høflighet. */
const STATEMENT_AFTER_PHRASE = /(?<![\p{L}\p{N}])i bakgrunnen\s+(?!er du (?:snill|grei))(?:blir|ble|er|feila|feilar|feiler|feilet|gikk|går|hang|har|henger|køyrer|kjører|kjørte|krasja|krasjet|pågikk|pågår|ser|stoppa|stopper|stoppet|var|vart|vert)(?![\p{L}\p{N}])/iu;
/** «… ikke i bakgrunnen» er en nektelse, ikke en bestilling. */
const PHRASE_NEGATED = /(?<![\p{L}\p{N}])(?:ikke|ikkje) i bakgrunnen(?![\p{L}\p{N}])/iu;
/** Spørreord med verbet rett etter er spørsmålsstilling («hvem er …», «hva skjedde»); «hva som skjer» og «hvor mye jeg har» er leddsetninger og treffer ikke. */
const QUESTION_ORDER = String.raw`(?:hva|hvem|hvor|hvordan|hvorfor|hvilken|hvilke|hvilket|når|kva|kven|kvar|korleis|kvifor)(?:\s+(?:mye|mange|lenge|langt|ofte|lang tid))?\s+(?:er|var|har|hadde|ble|blir|vart|vert|skjer|skjedde|kan|kunne|skal|skulle|vil|ville|går|gikk|tar|tok|koster|kostet|gjør|gjorde|gjer|står|kjører|kjørte|køyrer|ligger|ligg)(?![\p{L}\p{N}])`;
const DIRECT_QUESTION = new RegExp(String.raw`(?<![\p{L}\p{N}-])${QUESTION_ORDER}`, "iu");
/** Spørsmål som eget ledd (etter komma, kolon, tankestrek eller linjeskift). */
const CLAUSE_QUESTION = new RegExp(String.raw`(?:[,:;\n]|\s[-–—])\s*${QUESTION_ORDER}`, "iu");
/** «hva du gjør / har gående …» spør om det assistenten selv holder på med. */
const ASKS_ABOUT_ACTIVITY = /(?<![\p{L}\p{N}-])(?:hva|kva)\s+(?:du|dere|den)\s+(?:gjør|gjer|driver med|holder på med|har gående|har på gang|jobber med|jobbar med|kjører|køyrer)(?![\p{L}\p{N}])/iu;
/** «gjør den noe …» spør om noe blir gjort. */
const DOES_ANYTHING = /(?<![\p{L}\p{N}])(?:gjør|gjer|spør)\s+(?:den|det|de|noen|nokon|noe|noko)\s+(?:noe|noen|noko|nokon)(?![\p{L}\p{N}])/iu;
const QUESTION_WORD = /(?<![\p{L}\p{N}-])(?:hva|hvem|hvor|hvordan|hvorfor|hvilken|hvilke|hvilket|hvilka|hvorvidt|når|kva|kven|kvar|korleis|kvifor|om (?:du|den|det|de))(?![\p{L}\p{N}])/iu;
/** Slutter meldingen med et høflig spørsmål («… kan du …?», «…, er du snill?»), er spørsmålstegnet en del av bestillingen. */
const POLITE_QUESTION = /(?<![\p{L}\p{N}])(?:(?:kan|kunne|vil|gidder) du(?![\p{L}\p{N}])[^.!?;\n]*|er du (?:snill|grei)|vær så snill[^.!?;\n]*)\?[^\p{L}\p{N}]*$/iu;
/** Instruks om modellvalg foran bestillingen («Kun lokale modeller: …», «Ikke bruk betalte modeller, men …»): bestillingen står etter den. */
const MODEL_PREAMBLE = /^(?:kun|bare|ikke bruk) [^:,.?!\n]{0,60}?modell(?:er)?\s*[:,]\s*(?:(?:men|og) )?/i;

/** Setningene i en melding, så bestillingen også kan stå i setning to: skilletegn foran en ny bokstav, og linjeskift der neste linje selv begynner som en bestilling. */
function splitSentences(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  // (?<![.!?;]): et treff starter bare der tegnrekken starter, så en lang rekke uten ny setning etter seg leses én gang.
  for (const match of text.matchAll(/(?<![.!?;])[.!?;]+(?=\s+\p{L})/gu)) {
    const at = match.index ?? 0;
    if (match[0] === "." && ABBREVIATIONS.has((/[\p{L}.]*$/u.exec(text.slice(Math.max(0, at - 6), at))?.[0] ?? "").toLowerCase())) continue;
    parts.push(text.slice(start, at));
    start = at + match[0].length;
  }
  parts.push(text.slice(start));
  return parts.flatMap((part) => {
    const sentences: string[] = [];
    for (const line of part.split("\n")) {
      if (sentences.length > 0 && !readOrder(line)) sentences[sentences.length - 1] += `\n${line}`;
      else sentences.push(line);
    }
    return sentences.filter((sentence) => sentence.trim() !== "");
  });
}

/** Ordene (og komma/utropstegn, for tiltalen) i en setning, uten frasen. */
function tokensOf(sentence: string): string[] {
  return sentence.replace(DELEGATE_PHRASE_ALL, " ").toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*|[,!]/gu) ?? [];
}
const isPunctuation = (token: string | undefined): boolean => token === "," || token === "!";
const wordsOf = (sentence: string): string[] => tokensOf(sentence).filter((token) => !isPunctuation(token));

interface OrderSentence {
  readonly verb: string;
  readonly polite: boolean;
  readonly negated: boolean;
  readonly rest: readonly string[];
}

/** Er setningen bygd som en bestilling (tiltale, ev. «kan du», så et verb)? */
function readOrder(sentence: string): OrderSentence | null {
  const tokens = tokensOf(sentence);
  let at = 0;
  while (LEAD_IN.has(tokens[at] ?? "") || isPunctuation(tokens[at]) || (tokens[at] === "du" && isPunctuation(tokens[at + 1]))) at += 1;
  let polite = false;
  let negated = false;
  if (/^(?:kan|kunne|vil|gidder)$/.test(tokens[at] ?? "") && tokens[at + 1] === "du") {
    at += 2;
    polite = true;
    if (tokens[at] === "ikke" || tokens[at] === "ikkje") {
      at += 1;
      negated = true;
    }
  } else if (tokens[at] === "vær" && tokens[at + 1] === "så" && tokens[at + 2] === "snill") {
    at += 3;
    polite = true;
  }
  if (polite) while (REQUEST_FILLER.has(tokens[at] ?? "") || isPunctuation(tokens[at])) at += 1;
  const verb = tokens[at] ?? "";
  if (!IMPERATIVES.has(verb) && !(polite && INFINITIVES.has(verb))) return null;
  const rest = tokens.slice(at + 1).filter((token) => !isPunctuation(token));
  if (NOT_AN_ORDER_AFTER_VERB.has(rest[0] ?? "")) return null;
  return { verb, polite, negated, rest };
}

/** Ber setningen om et svar (spørsmål, forklaring, liste, status) i stedet for en utført jobb? */
function asksForAnswer(order: OrderSentence, sentence: string): boolean {
  // Et spørreordsledd rett etter verbet («beregn hvor lang tid tar det», «finn ut hva …») er det bestillingen skal finne ut; ellers er det et spørsmål.
  if (CLAUSE_QUESTION.test(sentence) || DIRECT_QUESTION.test(order.rest.slice(order.rest[0] === "ut" ? 2 : 1).join(" "))) return true;
  if (ASKS_ABOUT_ACTIVITY.test(sentence) || DOES_ANYTHING.test(sentence)) return true;
  const first = order.rest[0] ?? "";
  const toSpeaker = first === "meg" || first === "oss";
  if (TELL_VERBS.has(order.verb) && (toSpeaker || QUESTION_WORD.test(sentence))) return true;
  if (UPDATE_VERBS.has(order.verb) && toSpeaker) return true;
  if (!LIST_VERBS.has(order.verb)) return false;
  let at = toSpeaker ? 1 : 0;
  if (["ei", "eit", "ein", "en", "et"].includes(order.rest[at] ?? "")) at += 1;
  return LIST_NOUNS.has(order.rest[at] ?? "") || LIST_NOUNS.has(order.rest[at + 1] ?? "");
}

/** Slutter meldingen med «?» (etter eventuelle tegn og symboler)? Lineær tid. */
function endsWithQuestionMark(text: string): boolean {
  for (let at = text.length - 1; at >= 0 && !/[\p{L}\p{N}]/u.test(text[at]!); at -= 1) if (text[at] === "?") return true;
  return false;
}

/** Sier ordet noe om hva som skal gjøres? */
const isContent = (word: string): boolean => !FILLER_WORDS.has(word) && !REQUEST_FILLER.has(word) && !EMPTY_OBJECTS.has(word);

/** Er meldingen (mellomrom kollapset) en tydelig bestilling av en bakgrunnsjobb? Fail-closed: alt som er uklart gir `false`, og den intelligente banen svarer. Alt som gjelder hele meldingen regnes én gang (lineær tid). */
function isClearOrder(flat: string): boolean {
  if (ABOUT_BACKGROUND.test(flat) || PHRASE_NEGATED.test(flat) || STATEMENT_AFTER_PHRASE.test(flat)) return false;
  const sentences = splitSentences(flat.replace(MODEL_PREAMBLE, ""));
  const orders = sentences.map(readOrder);
  const words = sentences.map(wordsOf);
  const questioned = endsWithQuestionMark(flat);
  const politeEnding = questioned && POLITE_QUESTION.test(flat);
  const aboutRunningJobs = DEFINITE_BACKGROUND.test(flat);
  /** `contentLater[i]`: har en setning etter nummer `i` et innhold? Regnet bakfra, så hver setning leses én gang. */
  const contentLater = new Array<boolean>(sentences.length).fill(false);
  for (let index = sentences.length - 2; index >= 0; index -= 1) contentLater[index] = contentLater[index + 1]! || words[index + 1]!.some(isContent);
  /** Er setning nummer `index` en bestilling som kan utføres? */
  const canRun = (index: number): boolean => {
    const order = orders[index];
    if (!order || asksForAnswer(order, sentences[index]!)) return false;
    if (questioned && !order.polite && !politeEnding) return false;
    if (order.negated && !questioned && PROHIBITION_VERBS.has(order.verb)) return false;
    if (aboutRunningJobs && !WORKS_ON_OBJECTS.has(order.verb) && !(order.verb === "gå" && order.rest[0] === "gjennom")) return false;
    // bestillingen må ha et innhold utover småord (i denne eller senere setninger)
    return order.rest.some(isContent) || contentLater[index]!;
  };
  const actionable = sentences.map((_, index) => canRun(index));
  const anyActionable = actionable.includes(true);
  // Frasen må stå i en bestilling, eller i en ren henvisning til en bestilling i en annen setning.
  return sentences.some((sentence, index) => sentence.search(DELEGATE_PHRASE_ALL) >= 0 && (actionable[index] || (anyActionable && words[index]!.every((word) => MODIFIER_WORDS.has(word)))));
}

function delegateIntent(text: string, flat: string): FastIntent | null {
  if (text.length < 15 || text.length > 2000) return null;
  if (!DELEGATE_MARK.test(text) || !(DELEGATE_PREFIX_STRIP.test(text) || (!QUESTION_START.test(text) && isClearOrder(flat)))) return null;
  const prompt = text.replace(DELEGATE_PREFIX_STRIP, "").trim();
  return prompt.length >= 10 ? { kind: "delegate_background", prompt } : null;
}

/**
 * D-449 (Q-50, gjennomgang nr. 4): hurtigbanen «… i bakgrunnen» skal vurderes som om eieren hadde skrevet forespørselen som vanlig chat, dvs. UTEN delegeringsfrasen/-prefikset. Hvilken tekst chatten da
 * ville sett avhenger av mellomrommet rundt frasen (et linjeskift kan avgjøre om et verktøymønster med `.*` treffer; frasen midt i «bruk i bakgrunnen bare lokale modeller» deler en ruteinstruksjon),
 * så ALLE rimelige fjerninger returneres og kalleren lar den strengeste vinne: (1) meldingen slik den står, (2) frasen fjernet sammen med mellomrommet FØR den, (3) frasen fjernet sammen med
 * mellomrommet ETTER den, (4) frasen erstattet med ett mellomrom og alt mellomrom slått sammen. Prefikset («bakgrunnsjobb:», «deleger:») fjernes i (2)-(4). Tomme varianter og duplikater utelates.
 */
export function delegationRequestVariants(input: string): string[] {
  const withoutPrefix = input.replace(DELEGATE_PREFIX_STRIP, "");
  const phrase = (before: string, after: string): RegExp => new RegExp(`${before}${DELEGATE_PHRASE}${after}`, "gi");
  const variants = [
    input,
    withoutPrefix.replace(phrase(String.raw`\s*`, ""), "").trim(),
    withoutPrefix.replace(phrase("", String.raw`\s*`), "").trim(),
    withoutPrefix.replace(phrase("", ""), " ").replace(/\s+/g, " ").trim()
  ];
  return [...new Set(variants.filter((variant) => variant.trim().length > 0))];
}

/** Fyllord som kan stå før eller etter en TALT bestilling uten å flytte frasen bort fra kanten av setningen («ok Jarvis, kan du ...», «..., takk»). */
const SPOKEN_FILLER = /^(?:ok|okei|okay|ja|jo|eh|øh|hm+|altså|så|hei|hallo|jarvis|charlie|kan|du|vil|vennligst|snill|takk|da|nå|please|er|gjerne|bare|for|meg|om|hvis|når)$/;
const SPOKEN_AT_START = /^i bakgrunnen(?![\p{L}\p{N}])/u;
const SPOKEN_AT_END = /(?<![\p{L}\p{N}])i bakgrunnen$/u;

/**
 * WP-SECFIX5: talt tekst hurtigrutes bare til bakgrunnsjobb når bestillingen står FØRST eller SIST (etter fyllord). Frasen midt i en setning («det går musikk i bakgrunnen mens vi spiser») er vanlig samtale og går til en modelltur.
 * Prefiksene («deleger:») står per definisjon først. Skrevet tekst påvirkes ikke (kalleren bruker denne kun for tale).
 */
export function spokenDelegationAtEdge(input: string): boolean {
  if (DELEGATE_PREFIX_STRIP.test(input)) return true;
  const words = input.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  let from = 0;
  let to = words.length;
  while (from < to && SPOKEN_FILLER.test(words[from]!)) from += 1;
  while (to > from && SPOKEN_FILLER.test(words[to - 1]!)) to -= 1;
  const core = words.slice(from, to).join(" ");
  return SPOKEN_AT_START.test(core) || SPOKEN_AT_END.test(core);
}

/** WP-SECFIX30: står delegeringsfrasen (eller prefikset) i teksten? Brukes på eierens egne ord, så en frase i innlimt innhold ikke regnes som en bestilling. */
export function mentionsDelegation(input: string): boolean {
  return DELEGATE_MARK.test(input);
}

/** null = ingen kjent kommando; gå til intelligent bane (LLM). */
export function fastRoute(input: string): FastIntent | null {
  // L4: lengdetak og mellomrom-normalisering FØR noe regulært uttrykk kjøres (se `FAST_ROUTE_MAX_CHARS`). Delegeringen leser den opprinnelige teksten (D-449: eierens egne ord, ordrett).
  if (typeof input !== "string" || input.length > FAST_ROUTE_MAX_CHARS) return null;
  const text = input.trim();
  const flat = collapseWhitespaceRuns(text);
  for (const [pattern, build] of PATTERNS) {
    const match = flat.match(pattern);
    if (match) {
      return build(match);
    }
  }
  return delegateIntent(text, flat);
}
