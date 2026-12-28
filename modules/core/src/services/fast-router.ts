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
 * D-424: eksplisitt ønske om bakgrunnsjobb. Bestillingen må være tydelig: prefikset «bakgrunnsjobb:»/«deleger:», eller «i bakgrunnen» sammen med et verb i bydeform eller høflig «kan du …» (se `isClearOrder`).
 * Spørsmål, listeforespørsler og setninger OM bakgrunnen («hva kjører i bakgrunnen?») er ikke en bestilling. Ved tvil: ingen jobb - modellen svarer (og kan selv delegere).
 * Frasen og prefikset er definert ÉN gang (kildestrenger) og brukes både til å gjenkjenne bestillingen og til å fjerne den (`delegationRequestVariants`), så de to aldri kan komme ut av takt.
 */
const DELEGATE_PHRASE = String.raw`\bi bakgrunnen\b`;
const DELEGATE_PREFIX = String.raw`(?:bakgrunnsjobb|deleger)\s*:`;
const DELEGATE_MARK = new RegExp(`${DELEGATE_PHRASE}|^${DELEGATE_PREFIX}`, "i");
const DELEGATE_PREFIX_STRIP = new RegExp(String.raw`^\s*${DELEGATE_PREFIX}\s*`, "i");
const DELEGATE_PHRASE_ALL = new RegExp(DELEGATE_PHRASE, "gi");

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
  ["undersøk", "undersøke"], ["utarbeid", "utarbeide"], ["utfør", "utføre"], ["utform", "utforme"], ["utred", "utrede"], ["varsle", "varsle"], ["velg", "velge"], ["verifiser", "verifisere"], ["vurder", "vurdere"]
];
const IMPERATIVES: ReadonlySet<string> = new Set(ORDER_VERBS.map(([imperative]) => imperative));
const INFINITIVES: ReadonlySet<string> = new Set(ORDER_VERBS.map(([, infinitive]) => infinitive));
/** Tiltale og småord foran bestillingen («ok Jarvis, og så …»). */
const LEAD_IN: ReadonlySet<string> = new Set(["altså", "bare", "charlie", "da", "eh", "ellers", "fint", "flott", "gjerne", "hallo", "hei", "hm", "hmm", "ja", "jarvis", "jo", "men", "nå", "og", "ok", "okay", "okei", "samtidig", "så", "takk", "vennligst", "øh"]);
/** Småord mellom «kan du» og verbet («kan du være så snill å …»). */
const REQUEST_FILLER: ReadonlySet<string> = new Set(["bare", "da", "gjerne", "litt", "nå", "og", "også", "snill", "så", "vennligst", "være", "å"]);
/** Står ett av disse rett etter verbet, er det et spørsmål («gjør du …?»), en nektelse («sjekk ikke …») eller et substantiv («bruk av …»), ikke en bestilling. */
const NOT_AN_ORDER_AFTER_VERB: ReadonlySet<string> = new Set(["av", "dere", "du", "han", "hun", "ikke", "jeg", "man", "vi"]);
/** Frasen står inntil et tilstandsverb eller en bestemt flertallsform («noe som kjører i bakgrunnen», «jobbene i bakgrunnen»): meldingen handler OM bakgrunnen og bestiller ingenting. «PR-er» og «i går» er ikke tilstandsverb. */
const ABOUT_BACKGROUND = /(?<![\p{L}\p{N}-])(?:er|var|har|vært|kjører|kjørte|kjørt|kjøres|(?<!\bi )går|gått|ligger|ligget|skjer|skjedd|skjedde|jobber|står|stått|pågår|pågått|foregår|foregått|gjøres|jobbene|oppgavene|prosessene|agentene)(?:\s+(?:du|jeg|vi|det|noe|noen|nå|fortsatt|egentlig|alt|ennå|enda|lenger)){0,2}\s+i bakgrunnen(?![\p{L}\p{N}])/iu;
/** «… ikke i bakgrunnen» er en nektelse, ikke en bestilling. */
const PHRASE_NEGATED = /(?<![\p{L}\p{N}])ikke i bakgrunnen(?![\p{L}\p{N}])/iu;
/** Instruks om modellvalg foran bestillingen («Kun lokale modeller: …», «Ikke bruk betalte modeller, men …»): bestillingen står etter den. */
const MODEL_PREAMBLE = /^(?:kun|bare|ikke bruk) [^:,.?!\n]{0,60}?modell(?:er)?\s*[:,]\s*(?:(?:men|og) )?/i;

/** Er meldingen (mellomrom kollapset) en tydelig bestilling av en bakgrunnsjobb? Fail-closed: alt som er uklart gir `false`, og den intelligente banen svarer. */
function isClearOrder(flat: string): boolean {
  if (ABOUT_BACKGROUND.test(flat) || PHRASE_NEGATED.test(flat)) return false;
  const words = flat.replace(MODEL_PREAMBLE, "").replace(DELEGATE_PHRASE_ALL, " ").toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? [];
  let at = 0;
  while (LEAD_IN.has(words[at] ?? "")) at += 1;
  let polite = false;
  if (/^(?:kan|kunne|vil|gidder)$/.test(words[at] ?? "") && words[at + 1] === "du") {
    at += 2;
    polite = true;
  } else if (words[at] === "vær" && words[at + 1] === "så" && words[at + 2] === "snill") {
    at += 3;
    polite = true;
  }
  if (polite) while (REQUEST_FILLER.has(words[at] ?? "")) at += 1;
  const verb = words[at] ?? "";
  if (!IMPERATIVES.has(verb) && !(polite && INFINITIVES.has(verb))) return false;
  const rest = words.slice(at + 1);
  if (NOT_AN_ORDER_AFTER_VERB.has(rest[0] ?? "")) return false;
  return rest.some((word) => !LEAD_IN.has(word) && !REQUEST_FILLER.has(word));
}

function delegateIntent(text: string, flat: string): FastIntent | null {
  if (text.length < 15 || text.length > 2000) return null;
  if (!DELEGATE_MARK.test(text) || !(DELEGATE_PREFIX_STRIP.test(text) || isClearOrder(flat))) return null;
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
