import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, CARD_HIDDEN_MARKER, cardWouldRedact, describeBoundCall, sanitizeParameterValue } from "@jarvis/core";
import { containsNumberWord, ownerTextSupports } from "@jarvis/memory";
import { unquoted } from "./owner-stated-memory.ts";
import type { SpokenLookup } from "./turn-context.ts";

/**
 * WP-SECFIX29 (SECURITY_MODEL §2): i en tur med ubetrodd innhold er et lesekall som sender modellvalgt tekst til en tredjepart som ikke alt har dataene, en utgående handling.
 * Denne filen avgjør det deterministisk (ingen LLM):
 *  - hvert leseverktøy på en modellflate er klassifisert i `READ_EGRESS` (strukturelt låst av `apps/api/test/secfix29-read-egress-guard.test.ts`; en ukjent lesing krever bekreftelse), og
 *  - et slikt kall går uten bekreftelse bare når teksten består av eierens egne ord (samme strenge regel som minneforslag i en slik tur): skrevne ord, eller transkripsjonen av eierens tale i gjeldende tur med
 *    strengere vilkår (`spokenWordsOnly`). Da sendes EIERENS ord - i eierens rekkefølge og skrivemåte - ikke modellens tekst, og tallene modellen valgte sendes ikke. Ellers: bundet eierbekreftelse som viser
 *    nøyaktig det som sendes (`MeshToolExecutor`).
 *
 * `third_party`   teksten når en tjeneste utenfor eierens egne data (søk, kart, steder, ruter).
 * `owner_service` eierens egen tilkoblede tjeneste, som alt har innholdet. Uendret.
 * `local`         lesing av Jarvis' egne data; ingen modellvalgt tekst forlater maskinen. Uendret.
 */
export type ReadEgress = "third_party" | "owner_service" | "local";

export interface ReadEgressEntry {
  readonly egress: ReadEgress;
  readonly why: string;
}

const classed = (egress: ReadEgress, why: string, tool_id: string, actions: string): Array<[string, ReadEgressEntry]> =>
  actions.split(" ").map((action) => [`${tool_id}.${action}`, Object.freeze({ egress, why })]);

const SEARCH = "søkeord sendes til en ekstern søketjeneste, som ikke har innholdet fra før";
const MAPS = "adresse, sted eller rutepunkter sendes til en ekstern karttjeneste, som ikke har innholdet fra før";
const own = (what: string): string => `eierens egen ${what}: tjenesten har innholdet fra før`;
const configured = (what: string): string => `eierens egen ${what} på en adresse eieren har satt: tjenesten har innholdet fra før`;
const LOCAL = "leser Jarvis' egne data; ingen modellvalgt tekst sendes ut av maskinen";
// Manifestet merker finans-navnerommene `network: none` (per navnerom), men disse to kaller leverandøren direkte - uten modellvalgte parametre.
const PROVIDER_WITHOUT_PARAMETERS = "eierens egen betalings- eller bankleverandør kalles direkte, uten modellvalgt tekst";

export const READ_EGRESS: Readonly<Record<string, ReadEgressEntry>> = Object.freeze(Object.fromEntries([
  // Tredjeparts oppslag (teksten eller adressen forlater eierens egne data).
  ...classed("third_party", SEARCH, "brave_search", "news_search web_search"),
  ...classed("third_party", SEARCH, "tavily", "news_search web_search"),
  ...classed("third_party", SEARCH, "exa", "find_similar web_search"),
  ...classed("third_party", MAPS, "google_maps", "geocode reverse_geocode"),
  ...classed("third_party", MAPS, "google_places", "get_place_details search_places"),
  ...classed("third_party", MAPS, "google_routes", "get_directions get_distance_matrix"),
  // Eierens egne tilkoblede tjenester.
  ...classed("owner_service", own("e-postkonto"), "email", "list_messages read_attachment read_inbox"),
  ...classed("owner_service", own("e-postkonto"), "microsoft_outlook", "list_messages"),
  ...classed("owner_service", own("kalender"), "calendar", "list_events read_events"),
  ...classed("owner_service", own("fillagring"), "drive", "get_metadata list_files read_document read_permissions"),
  ...classed("owner_service", own("fillagring"), "dropbox", "download_file list_folder"),
  ...classed("owner_service", own("fillagring"), "onedrive", "list_folder"),
  ...classed("owner_service", own("regneark"), "google_sheets", "list_sheets read_range"),
  ...classed("owner_service", own("notatsamling"), "notion", "search"),
  ...classed("owner_service", own("kodekonto (kallet er låst til det konfigurerte repoet)"), "github", "get_branch get_commit get_pull_request list_branches list_pull_requests list_workflow_jobs list_workflow_runs read_issues read_repo_meta"),
  ...classed("owner_service", own("meldingskonto"), "slack", "get_bot_info list_channels read_channel_history"),
  ...classed("owner_service", own("meldingskonto"), "discord", "get_bot_info list_channels read_channel_history"),
  ...classed("owner_service", own("meldingskonto"), "telegram", "get_bot_info"),
  ...classed("owner_service", own("meldingskonto"), "whatsapp", "get_phone_number_info"),
  ...classed("owner_service", own("telefonikonto"), "twilio", "get_account_info read_messages"),
  ...classed("owner_service", own("telefonikonto"), "telnyx", "get_account_info"),
  ...classed("owner_service", own("oppgaveliste"), "todoist", "get_task list_tasks"),
  ...classed("owner_service", own("tavle"), "trello", "get_card list_boards list_cards"),
  ...classed("owner_service", configured("saksliste"), "jira", "get_issue list_transitions search_issues"),
  ...classed("owner_service", own("saksliste"), "linear", "get_issue list_issues list_teams"),
  ...classed("owner_service", own("kundedatabase"), "hubspot", "get_object list_objects search_objects"),
  ...classed("owner_service", configured("kundedatabase"), "pipedrive", "get_object list_objects search_objects"),
  ...classed("owner_service", own("feillogg"), "sentry", "get_issue list_issues list_projects"),
  ...classed("owner_service", configured("overvåking"), "grafana", "get_dashboard search_dashboards"),
  ...classed("owner_service", configured("overvåking"), "prometheus", "query query_range"),
  ...classed("owner_service", own("driftskonto"), "vercel", "list_env list_projects read_deployment read_deployments"),
  ...classed("owner_service", configured("automasjonsflyt"), "n8n", "list_workflows"),
  ...classed("owner_service", configured("automasjonsflyt"), "make", "get_current_user"),
  ...classed("owner_service", own("musikkonto"), "spotify", "get_currently_playing"),
  ...classed("owner_service", configured("hjemmestyring"), "home-assistant", "list_states read_state"),
  ...classed("owner_service", own("annonsekonto"), "googleads", "list_campaigns"),
  ...classed("owner_service", own("annonsekonto"), "metaads", "list_campaigns"),
  ...classed("owner_service", configured("kortleverandørkonto"), "finance_wallester", "get_card get_provider_balance get_spend_policy list_authorizations list_card_transactions list_cards"),
  ...classed("owner_service", PROVIDER_WITHOUT_PARAMETERS, "finance_neonomics", "list_banks"),
  ...classed("owner_service", PROVIDER_WITHOUT_PARAMETERS, "finance_stripe", "get_balance"),
  // Jarvis' egne data.
  ...classed("local", LOCAL, "business", "explain_score find_companies find_contacts get_attention_queue get_business_brief get_calibration_report get_churn_overview get_customer_overview get_lead_score get_opportunity_score list_duplicate_candidates list_open_loops list_overdue_followups rank_leads rank_opportunities read_company_timeline read_metrics read_open_loop"),
  ...classed("local", LOCAL, "contract", "cancellable_now due_obligations get_contract get_current_version list_by_company list_contracts list_events list_obligations list_versions overdue_obligations search_contracts upcoming_renewals upcoming_termination_deadlines"),
  ...classed("local", LOCAL, "conversation_graph", "list_channel_links read_cross_channel_attention read_cross_channel_commitment_view read_cross_channel_commitments read_identity read_identity_timeline resolve_effective_identity resolve_identity"),
  ...classed("local", LOCAL, "executive", "get_ai_mesh_status get_attention_item get_attention_queue get_capability_status get_connector_status get_control_center get_control_surface_status get_delegation_board get_evolution_report get_infra_status get_self_diagnosis get_slo_report get_value_report"),
  ...classed("local", LOCAL, "executive", "get_agent_center get_evolution_center get_finance_center get_memory_center get_operations_center get_privacy_center get_security_center get_value_center"),
  ...classed("local", LOCAL, "expert", "read_pack search_packs"),
  ...classed("local", LOCAL, "finance_neonomics", "get_consent list_balances list_bank_accounts list_bank_transactions list_consents"),
  ...classed("local", LOCAL, "finance_spend", "get_procurement_item get_recurring_commitment get_spend_record list_procurement_items list_recurring_commitments list_spend_records list_unresolved_spend_anomalies"),
  ...classed("local", LOCAL, "finance_stripe", "get_webhook_event list_refunds"),
  ...classed("local", LOCAL, "finance_vipps", "get_webhook_event list_captures list_refunds"),
  ...classed("local", LOCAL, "growth", "campaign_performance get_campaign get_experiment list_action_recommendations list_attributions list_by_company list_campaign_tracking_tags list_campaigns list_events list_execution_commands list_experiments list_marketing_observations list_spend_events resolve_campaign_from_tracking search_campaigns"),
  ...classed("local", "lokal indeksering og søk (bare lokal embedding, en sky-leverandør avvises ved oppstart)", "knowledge", "get_claim_status search"),
  ...classed("local", "lokal indeksering og søk (bare lokal embedding, en sky-leverandør avvises ved oppstart)", "memory", "search"),
  ...classed("local", LOCAL, "operations", "get_runbook get_task get_vendor list_by_vendor list_runbooks list_task_events list_tasks list_vendors search_tasks"),
  ...classed("local", LOCAL, "product", "get_item list_by_company list_events list_items search_items"),
  ...classed("local", LOCAL, "run_rate", "get_cost_overview list_connector_maintenance"),
  ...classed("local", LOCAL, "support", "get_ticket list_events list_tickets search_tickets"),
  ...classed("local", LOCAL, "tasks", "get_task_status")
]));

/** Klassen for en lesing (`tool_id.action`). `undefined` = ikke klassifisert. */
export function readEgressOf(key: string): ReadEgress | undefined {
  return Object.hasOwn(READ_EGRESS, key) ? READ_EGRESS[key]!.egress : undefined;
}

// Samme grenser som minneforslag i en tur med ubetrodd innhold (kort melding, kort tekst).
const MAX_OWNER_MESSAGE_CHARS = 600;
const MAX_VALUE_CHARS = 400;
const MAX_INFLECTION = 3;
const LEADING = /^[("'«“‘„[{¿¡]+/u;
const TRAILING = /[)\]}"'»”’.,;:!?…]$/u;
const LETTERS = /^\p{L}+$/u;

const occurrences = (text: string, char: string): number => text.split(char).length - 1;

/** Tegnsettingen til slutt fjernes ett tegn om gangen; en `)` som hører til en `(` i samme ord, beholdes (lenker som `.../Alfa_(beta)`). */
function withoutTrailingPunctuation(token: string): string {
  let out = token;
  while (TRAILING.test(out) && !(out.endsWith(")") && occurrences(out, "(") >= occurrences(out, ")"))) out = out.slice(0, -1);
  return out;
}

const tokens = (text: string): string[] => text.split(/\s+/u).map((token) => withoutTrailingPunctuation(token.replace(LEADING, ""))).filter((token) => token.length > 0);

/** Sammenligningsform (NFKC, små bokstaver; en lenke uten avsluttende skråstrek). Brukes bare til å finne eierens ord - det som sendes er eierens egen skrivemåte. */
function comparable(token: string): string {
  const lower = token.normalize("NFKC").toLocaleLowerCase("nb");
  return lower.includes("://") ? lower.replace(/\/+$/u, "") : lower;
}

/** `exact`: samme ord. `form`: bøyning av samme ord (bare rene bokstavord). Tall, lenker og adresser må være like. */
function sameWord(a: string, b: string): "exact" | "form" | null {
  const x = comparable(a);
  const y = comparable(b);
  if (x === y) return "exact";
  if (!LETTERS.test(x) || !LETTERS.test(y)) return null;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 3 && long.length - short.length <= MAX_INFLECTION && long.startsWith(short) ? "form" : null;
}

/**
 * Teksten bygd om til eierens egne ord, eller `undefined` når den bruker noe annet (da kreves bekreftelse). Regelen er den samme som for minneforslag i en tur med ubetrodd innhold (`requireAll`), og sitert
 * tekst og siterte linjer er andres ord. Det som returneres er eierens egne ord, slik eieren skrev dem og i eierens rekkefølge.
 */
export function ownerWordsOnly(value: string, ownerMessage: string | undefined): string | undefined {
  if (ownerMessage === undefined || ownerMessage.length > MAX_OWNER_MESSAGE_CHARS || value.length > MAX_VALUE_CHARS) return undefined;
  const owned = unquoted(ownerMessage);
  if (!ownerTextSupports(value, owned, undefined, { requireAll: true })) return undefined;
  const words = tokens(owned);
  const picked = new Array<boolean>(words.length).fill(false);
  for (const word of tokens(value)) {
    let hit = words.findIndex((candidate, i) => !picked[i] && sameWord(word, candidate) === "exact");
    if (hit < 0) hit = words.findIndex((candidate, i) => !picked[i] && sameWord(word, candidate) !== null);
    // Samme ord to ganger: det er alt valgt, og det gir ikke noe nytt å sende.
    if (hit < 0) hit = words.findIndex((candidate) => sameWord(word, candidate) !== null);
    if (hit < 0) return undefined;
    picked[hit] = true;
  }
  const sent = words.filter((_, i) => picked[i]);
  return sent.length > 0 ? sent.join(" ") : undefined;
}

// WP-SECFIX29: transkripsjon er et svakere bevis enn skrevne ord (feiltolkning, andre stemmer, opplesning, ekko). Sifre, lenker, adresser og stier teller aldri fra tale ...
const NEVER_FROM_SPEECH = /[\p{N}@/\\]|\p{L}\.\p{L}/u;
// ... og heller ikke ord som kan ha blitt lest opp i de siste turene. Småordene står i nesten hvert svar og bærer ikke innhold, så de regnes ikke.
// «var», «alle», «har», «skal» og «han» mangler med vilje: etter foldingen er de like innholdsord («vår», «allé», «hår», «skål», «hån»).
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  [
    "og i på en et ei er det den de til for med om av som å at fra ved eller men ikke the a an of in on and or for is with",
    "jeg du hun vi dere dem meg deg seg oss henne hennes deres min din mitt ditt selv denne dette disse noe noen ingen alt her der nå også etter ut opp",
    "hva hvor hvordan hvorfor når hvem hvilken hvilket hvilke kan kunne vil skulle må burde hadde vært blir ble blitt bli",
    "you he she we they me them him my your his its our their what where when why how which whom whose this that these those there here was were been had did does could would shall should"
  ]
    .join(" ")
    .split(" ")
);
const contentParts = (text: string): string[] => text.normalize("NFKC").toLocaleLowerCase("nb").split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0 && !FUNCTION_WORDS.has(part));
// Det tale-gatewayen ikke leser opp (`sanitizeForSpeech`) deler ikke et ord i det eieren hører: først usynlige tegn (også U+FE0F) og emoji, så formatering, lenkesyntaks og adresser.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Extended_Pictographic}]/gu;
const MARKUP = /```[a-z0-9]*\n?|\[|\]\([^)]*\)|https?:\/\/\S+|[*_`~]/giu;
const asRead = (text: string): string => text.normalize("NFKC").replace(UNSEEN, "").replace(MARKUP, "");
// Ordene både slik de står og slik de leses, så et ord aldri faller ut av sammenligningen ved at to slås sammen.
const comparedParts = (text: string): string[] => [...new Set([...contentParts(text), ...contentParts(asRead(text))])];

// I tillegg en grovere sammenligningsform for begge sider, så orddeling, tall og tegn inne i et ord ikke skiller det som ble lest opp fra det talegjenkjenningen skriver: uten aksenter og andre kombinasjonstegn,
// med ø som o (så «Göteborg», «Gøteborg» og «Goteborg» teller likt; æ beholdes, ellers ga «været» kort etter «var»), med bokstaver fra andre alfabeter som ser ut som latinske byttet ut, delt på alt som ikke er en
// bokstav - og sammenlignet som enheter (hvert ord og hver sammenskriving av to og tre naboord).
/** Kyrilliske og greske bokstaver (kodepunkter) som ser ut som den latinske bokstaven foran. */
const LOOK_ALIKES: Readonly<Record<string, ReadonlyArray<number>>> = {
  a: [0x410, 0x430, 0x391, 0x3b1], b: [0x412, 0x432, 0x42c, 0x44c, 0x392, 0x3b2], c: [0x421, 0x441], d: [0x500, 0x501], e: [0x415, 0x435, 0x395, 0x3b5], h: [0x41d, 0x43d, 0x4ba, 0x4bb, 0x397],
  i: [0x406, 0x456, 0x399, 0x3b9], j: [0x408, 0x458, 0x3f3], k: [0x41a, 0x43a, 0x39a, 0x3ba], l: [0x4c0, 0x4cf], m: [0x41c, 0x43c, 0x39c], n: [0x39d, 0x3b7], o: [0x41e, 0x43e, 0x39f, 0x3bf],
  p: [0x420, 0x440, 0x3a1, 0x3c1], q: [0x51a, 0x51b], r: [0x433], s: [0x405, 0x455], t: [0x422, 0x442, 0x3a4, 0x3c4], u: [0x3bc, 0x3c5], v: [0x474, 0x475, 0x3bd], w: [0x51c, 0x51d, 0x3c9],
  x: [0x425, 0x445, 0x3a7, 0x3c7], y: [0x423, 0x443, 0x4ae, 0x4af, 0x3a5, 0x3b3], z: [0x396]
};
const LATIN_FOR: ReadonlyMap<string, string> = new Map(Object.entries(LOOK_ALIKES).flatMap(([latin, points]) => points.map((point): [string, string] => [String.fromCodePoint(point), latin])));
const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[\p{Script=Cyrillic}\p{Script=Greek}]/gu, (letter) => LATIN_FOR.get(letter) ?? letter).toLocaleLowerCase("nb").replace(/ø/gu, "o");
/** Alt som ikke er en bokstav skiller, og det gjør også modifikatorbokstaver (apostrofer og lignende) og usynlige fylltegn. */
const BETWEEN_WORDS = /[\P{L}\p{Lm}\p{Default_Ignorable_Code_Point}]+/u;
const FOLDED_FUNCTION_WORDS: ReadonlySet<string> = new Set([...FUNCTION_WORDS].map(fold));

const wordsOf = (text: string): string[] => fold(text).split(BETWEEN_WORDS).filter((word) => word.length > 0);
/** Ordene slik de står og slik de leses. */
const wordListsOf = (text: string): string[][] => [wordsOf(text), wordsOf(asRead(text))];

const isSmall = (word: string): boolean => FOLDED_FUNCTION_WORDS.has(word);
/** Alle naboord-følger av lengdene `sizes`. */
const runsOf = (words: ReadonlyArray<string>, sizes: ReadonlyArray<number>): string[][] =>
  words.flatMap((_, at) => sizes.filter((size) => at + size <= words.length).map((size) => words.slice(at, at + size)));

/** Hvert ord og hver sammenskriving av to og tre naboord; en enhet som bare består av småord bærer ikke innhold og regnes ikke. */
const unitsOf = (words: ReadonlyArray<string>): string[] => runsOf(words, [1, 2, 3]).filter((run) => !run.every(isSmall)).map((run) => run.join(""));
const comparedUnits = (wordLists: ReadonlyArray<ReadonlyArray<string>>): string[] => [...new Set(wordLists.flatMap(unitsOf))];

/** Sammenskrivingene av to og tre småord. De er ikke enheter, men kan være ett ord som er delt: «An-na», eller «vil de» for «Vilde». */
const smallJoinsOf = (words: ReadonlyArray<string>): string[] => runsOf(words, [2, 3]).filter((run) => run.every(isSmall)).map((run) => run.join(""));

/**
 * Sant når en småordsammenskriving på den ene siden er en enhet på den andre, eller samme ord bøyd (`sameWord`, aldri delstreng). Bøyning regnes bare mot enkeltord: mot sammenskrivinger ville vanlige
 * fraser gitt treff («er det» hos eieren mot «er det så» i svaret).
 */
function splitWord(joins: ReadonlyArray<string>, units: ReadonlyArray<string>, wordLists: ReadonlyArray<ReadonlyArray<string>>): boolean {
  const whole = new Set(units);
  const single = [...new Set(wordLists.flat())].filter((word) => !isSmall(word));
  return [...new Set(joins)].some((join) => whole.has(join) || single.some((word) => sameWord(join, word) !== null));
}

/** Sant når en av enhetene er fire eller flere naboord skrevet sammen (to og tre er alt enheter), for eksempel et ord som er lest opp stavet bokstav for bokstav. */
function spelledOut(units: ReadonlyArray<string>, words: ReadonlyArray<string>): boolean {
  const boundary = new Map<number, number>(); // plassen i den sammenskrevne teksten -> ordnummeret som begynner der (og slutten)
  let length = 0;
  words.forEach((word, at) => { boundary.set(length, at); length += word.length; });
  boundary.set(length, words.length);
  const text = words.join("");
  return units.some((unit) => {
    if (unit.length < 4) return false; // fire ord er minst fire tegn
    for (let from = text.indexOf(unit); from >= 0; from = text.indexOf(unit, from + 1)) {
      const first = boundary.get(from);
      const after = boundary.get(from + unit.length);
      if (first !== undefined && after !== undefined && after - first >= 4) return true;
    }
    return false;
  });
}

/** Fra så mange tegn teller det at en enhet står inne i en annen; kortere enheter må være samme ord eller en bøyning av det. */
const MIN_INSIDE = 4;

/** Alle sammenhengende biter av enheten på minst `MIN_INSIDE` tegn, også hele enheten. */
function piecesOf(unit: string): string[] {
  const pieces: string[] = [];
  for (let from = 0; from + MIN_INSIDE <= unit.length; from += 1) for (let to = from + MIN_INSIDE; to <= unit.length; to += 1) pieces.push(unit.slice(from, to));
  return pieces;
}

/** Sant når en enhet hos eieren og en i det opplest er samme ord eller en bøyning av det, eller - fra `MIN_INSIDE` tegn - den ene står inne i den andre. */
function overlaps(said: ReadonlyArray<string>, heard: ReadonlyArray<string>): boolean {
  const whole = new Set(heard);
  const joined = heard.join(" "); // enhetene er bare bokstaver, så et treff kan aldri gå over en grense
  const short = heard.filter((unit) => unit.length < MIN_INSIDE);
  return said.some((unit) =>
    unit.length < MIN_INSIDE
      ? heard.some((other) => sameWord(unit, other) !== null)
      : joined.includes(unit) || piecesOf(unit).some((piece) => whole.has(piece)) || short.some((other) => sameWord(unit, other) !== null)
  );
}

/**
 * Som `ownerWordsOnly`, men for transkripsjonen av eierens tale i gjeldende tur. Kravene er strengere: ingen sifre eller tallord, ingen lenker, e-postadresser eller stier, og ingen ord (heller ikke bøyd, delt,
 * slått sammen eller inne i et annet ord) fra det som kan ha blitt lest opp i de siste turene (`last_reply`). `undefined` = bekreftelse.
 */
export function spokenWordsOnly(value: string, spoken: SpokenLookup | undefined): string | undefined {
  if (spoken === undefined) return undefined;
  const words = ownerWordsOnly(value, spoken.transcript);
  if (words === undefined || NEVER_FROM_SPEECH.test(words) || containsNumberWord(words)) return undefined;
  const heard = comparedParts(spoken.last_reply);
  const saidWords = wordListsOf(words);
  const said = comparedUnits(saidWords);
  const saidJoins = saidWords.flatMap(smallJoinsOf);
  const heardWords = wordListsOf(spoken.last_reply);
  const heardUnits = comparedUnits(heardWords);
  const readAloud =
    comparedParts(words).some((part) => heard.some((other) => sameWord(part, other) !== null)) ||
    overlaps(said, heardUnits) ||
    splitWord(saidJoins, heardUnits, heardWords) ||
    splitWord(heardWords.flatMap(smallJoinsOf), said, saidWords) ||
    heardWords.some((list) => spelledOut([...said, ...saidJoins], list));
  return readAloud ? undefined : words;
}

/**
 * WP-SECFIX29: det kortet viser er det som sendes. Hver tekst (også nøstet, og feltnavnene) renses HER med `sanitizeParameterValue` (linjeskift og doble mellomrom blir ett, `()<>[]` og backtick blir borte), og den rensede teksten er den som
 * bindes, vises på kortet (som gjengir den tro, WP-SECFIX31) og senere sendes. `undefined` = hemmelighetsskanneren gjenkjenner noe i råverdien, kortet ville skjult noe i det rensede settet (godkjenningen ville da sendt en verdi uten at
 * eieren så den), eller kortet kan ikke vise det rensede settet i det hele tatt: ingenting sendes og det lages ikke noe kort.
 */
export function asShownOnCard(parameters: Record<string, JsonValue>): Record<string, JsonValue> | undefined {
  let hidden = false;
  const text = (value: string, max: number): string => {
    if (cardWouldRedact(value)) hidden = true;
    return sanitizeParameterValue(value, max);
  };
  const walk = (value: JsonValue): JsonValue => {
    if (typeof value === "string") return text(value, BOUND_DETAIL_MAX_CHARS + 1);
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([name, item]) => [text(name, 80), walk(item as JsonValue)]));
    return value;
  };
  const shown = walk(parameters) as Record<string, JsonValue>;
  if (hidden) return undefined;
  // Kortet har flere regler enn rensingen (hemmelighetsnøkler, egne lesinger av oppdelte verdier): skjuler det noe, eller kan det ikke vise alt, sendes ingenting.
  const card = describeBoundCall(shown);
  return card.ok && card.detail.search(CARD_HIDDEN_MARKER) === -1 ? shown : undefined;
}

export type TaintedReadDecision =
  /** Ikke et utgående oppslag (eller ingenting modellvalgt sendes): parameterne er uendret. */
  | { readonly kind: "send" }
  /** Uten bekreftelse, men bare eierens egne ord sendes. */
  | { readonly kind: "owner_words"; readonly parameters: Record<string, JsonValue> }
  /** Bundet eierbekreftelse før noe sendes. */
  | { readonly kind: "confirm" };

/** Kalles av `MeshToolExecutor` for lesinger i en tur med ubetrodd innhold. */
export function decideTaintedRead(input: {
  /** `tool_id.action`. */
  key: string;
  parameters: Record<string, JsonValue>;
  /** Eierens skrevne melding i turen (kun `message_origin === "owner_typed"`), ellers `undefined`. */
  ownerMessage: string | undefined;
  /** Eierens tale i turen (kun `message_origin === "spoken"`, live transkripsjon), ellers `undefined`. Se `spokenWordsOnly`. */
  spoken?: SpokenLookup | undefined;
  /** Felt trusted lag binder fra identiteten (aldri modellvalgt). */
  boundFields?: ReadonlyArray<string>;
}): TaintedReadDecision {
  const egress = readEgressOf(input.key);
  if (egress === "owner_service" || egress === "local") return { kind: "send" };
  const bound = new Set(input.boundFields ?? []);
  const chosen = Object.entries(input.parameters).filter(([name, value]) => !bound.has(name) && value !== undefined && value !== null && value !== "");
  if (chosen.length === 0) return { kind: "send" };
  if (egress === undefined) return { kind: "confirm" };
  const parameters: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(input.parameters)) if (bound.has(name)) parameters[name] = value;
  let texts = 0;
  for (const [name, value] of chosen) {
    // Antall og brytere er modellvalgte og sendes ikke uten bekreftelse (leverandørens standard gjelder).
    if (typeof value === "number" || typeof value === "boolean") continue;
    if (typeof value !== "string") return { kind: "confirm" };
    const words = ownerWordsOnly(value, input.ownerMessage) ?? spokenWordsOnly(value, input.spoken);
    if (words === undefined) return { kind: "confirm" };
    parameters[name] = words;
    texts += 1;
  }
  return texts > 0 ? { kind: "owner_words", parameters } : { kind: "confirm" };
}
