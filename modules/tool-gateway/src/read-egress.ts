import type { JsonValue } from "@jarvis/contracts";
import { BOUND_DETAIL_MAX_CHARS, cardWouldRedact, sanitizeParameterValue } from "@jarvis/core";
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
  ...classed("local", LOCAL, "business", "explain_score find_companies find_contacts get_attention_queue get_business_brief get_calibration_report get_churn_overview get_customer_overview get_lead_score get_opportunity_score list_open_loops list_overdue_followups rank_leads rank_opportunities read_company_timeline read_metrics read_open_loop"),
  ...classed("local", LOCAL, "contract", "cancellable_now due_obligations get_contract get_current_version list_by_company list_contracts list_events list_obligations list_versions overdue_obligations search_contracts upcoming_renewals upcoming_termination_deadlines"),
  ...classed("local", LOCAL, "conversation_graph", "list_channel_links read_cross_channel_attention read_cross_channel_commitment_view read_cross_channel_commitments read_identity read_identity_timeline resolve_effective_identity resolve_identity"),
  ...classed("local", LOCAL, "executive", "get_ai_mesh_status get_attention_item get_attention_queue get_capability_status get_connector_status get_control_center get_control_surface_status get_delegation_board get_evolution_report get_infra_status get_self_diagnosis get_slo_report get_value_report"),
  ...classed("local", LOCAL, "executive", "get_agent_center get_evolution_center get_finance_center get_memory_center get_operations_center get_privacy_center get_security_center get_value_center"),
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
// ... og heller ikke ord som kan ha blitt lest opp i forrige tur. Småordene står i nesten hvert svar og bærer ikke innhold, så de regnes ikke.
const FUNCTION_WORDS: ReadonlySet<string> = new Set("og i på en et ei er det den de til for med om av som å at fra ved eller men ikke the a an of in on and or for is with".split(" "));
const contentParts = (text: string): string[] => text.normalize("NFKC").toLocaleLowerCase("nb").split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0 && !FUNCTION_WORDS.has(part));
// Det tale-gatewayen ikke leser opp (`sanitizeForSpeech`) deler ikke et ord i det eieren hører: først usynlige tegn (også U+FE0F) og emoji, så formatering, lenkesyntaks og adresser.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Extended_Pictographic}]/gu;
const MARKUP = /```[a-z0-9]*\n?|\[|\]\([^)]*\)|https?:\/\/\S+|[*_`~]/giu;
const asRead = (text: string): string => text.normalize("NFKC").replace(UNSEEN, "").replace(MARKUP, "");
// Ordene både slik de står og slik de leses, så et ord aldri faller ut av sammenligningen ved at to slås sammen.
const comparedParts = (text: string): string[] => [...new Set([...contentParts(text), ...contentParts(asRead(text))])];

/**
 * Som `ownerWordsOnly`, men for transkripsjonen av eierens tale i gjeldende tur. Kravene er strengere: ingen sifre eller tallord, ingen lenker, e-postadresser eller stier, og ingen ord (heller ikke bøyd) fra
 * det som kan ha blitt lest opp i forrige tur (`last_reply`). `undefined` = bekreftelse.
 */
export function spokenWordsOnly(value: string, spoken: SpokenLookup | undefined): string | undefined {
  if (spoken === undefined) return undefined;
  const words = ownerWordsOnly(value, spoken.transcript);
  if (words === undefined || NEVER_FROM_SPEECH.test(words) || containsNumberWord(words)) return undefined;
  const heard = comparedParts(spoken.last_reply);
  return comparedParts(words).some((part) => heard.some((other) => sameWord(part, other) !== null)) ? undefined : words;
}

/**
 * WP-SECFIX29: det kortet viser er det som sendes. Hver tekst (også nøstet, og feltnavnene) får NØYAKTIG kortets rensing (`sanitizeParameterValue`: linjeskift og doble mellomrom blir ett, `()<>[]` og backtick blir borte), og den rensede
 * teksten er den som bindes og senere sendes. `undefined` = kortet ville skjult noe som hemmelighetsskanneren gjenkjenner (godkjenningen ville da sendt verdien uten at eieren så den): ingenting sendes og det lages ikke noe kort.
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
  return hidden ? undefined : shown;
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
