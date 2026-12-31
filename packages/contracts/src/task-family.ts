import { MemorySpaceSchema } from "./identity.ts";
import { CI_EVENT_CATALOG, CI_RISK_CLASSES, CI_SITUATION_STAGES, type RiskClass } from "./learning-events.ts";
import { DataSensitivitySchema } from "./model.ts";

/**
 * WP-CI0 (HF6 CI-0, H6-CI00, E2 #7 og #6, D-378): BASELINE-OPPGAVEFAMILIER og KILDE-/OPPBEVARINGSKARTET. DORMANT: rene data og rene funksjoner, ingen I/O, ingen kobling. Importerer aldri `src/program/*`.
 *
 * OPPGAVEFAMILIEN er en LITEN, LUKKET og bevisst utvidbar liste utledet av produsentene som FINNES i repoet (planlagte jobber, agentprofiler, verktøyutførelser klasse A/B, samtaleturer, situasjonsvurderinger, hendelser, og
 * forpliktelser som kommer med JX). `classifyTaskFamily` er ren og deterministisk, og `UNKNOWN` er et gyldig svar: en fakta-kombinasjon uten regel gir `UNKNOWN`, aldri en gjetning. En ny familie, en ny jobb eller en ny kilde krever en
 * bevisst endring HER og en eier-beslutning (en test fester antall, id-er og hvilke som er læringsberettiget).
 *
 * `learning_eligible` er STANDARD false og true KUN for familier med risikotak A (les/observer) som er løftet eksplisitt. Helse, økonomi, gjesterom og SECRET_RESTRICTED (D-378) er ALLTID false, også når familien ellers er berettiget.
 * FAKTAENE ER OBLIGATORISKE PER KILDE (`TASK_FAMILY_REQUIRED_FACTS`): en kilde som utelater eller feiltyper et påkrevd faktum (sensitivitet, minneområde, begrenset-flagg, verktøy og handling) gir aldri læring (`facts_missing`, med navnene i `missing_facts`).
 * Ingen kildetabell har en sensitivitetskolonne, og flere mangler minneområde: faktaene er PRODUSENTENS plikt å levere (kildekartets `fact_model` sier per kilde og fakta hvor de kommer fra), og en produsent som ikke kan levere dem får ingen læring (lukket feil), aldri en antakelse.
 *
 * KILDEKARTET sier, for hver kilde HF6 kan lese: hvilke kolonner som er scope, refs, features (tillatt å lese), og hvilke som er rått innhold (aldri kopiert), dagens oppbevaring og sletteflate. Regelen er alltid den samme: CI lagrer stabile refs og
 * lukkede features (enum/tall/tid), ALDRI rå nyttelast; en lukket, avledet feature (f.eks. agentprofilen) kan regnes ut fra en rå kolonne i flukt, men den rå verdien lagres aldri. Kolonner som ikke står på listene er IKKE lesbare (standard avslag).
 * Oppbevaringsvinduene er dagens, ikke en anbefaling: å sette dem er en eierbeslutning (E2 #6). At kartet stemmer med migrasjoner, programindeks, oppbevaringskoden og sletteplanen er repo-tester (`modules/core/test/wpci0-source-map.test.ts`).
 */

export const UNKNOWN_TASK_FAMILY = "UNKNOWN" as const;

export const TASK_FAMILY_IDS = Object.freeze([
  "scheduled.briefing",
  "scheduled.maintenance",
  "agent.readonly",
  "agent.mutating",
  "tool.read",
  "tool.write_reversible",
  "conversation.turn",
  "situation.omission",
  "incident.lifecycle",
  "commitment.tracking"
] as const);
export type TaskFamilyId = (typeof TASK_FAMILY_IDS)[number];

/** Hvor en families erfaringer kommer fra: en tabell i programindeksen, en hendelse i katalogen, eller en EKSPLISITT planlagt komponent (finnes ikke som bygd ennå). */
export type TaskFamilySourceRef = { readonly kind: "table"; readonly ref: string } | { readonly kind: "event"; readonly ref: string } | { readonly kind: "planned"; readonly ref: string };

export interface TaskFamilyDef {
  readonly id: TaskFamilyId;
  readonly title_no: string;
  readonly source_refs: readonly TaskFamilySourceRef[];
  /** Høyeste handlingsklasse (A-D) oppgaver i familien kan involvere. */
  readonly risk_ceiling: RiskClass;
  /** STANDARD false. true kun for familier med risikotak A som er løftet eksplisitt. */
  readonly learning_eligible: boolean;
  /** Komponenten (programindeksen) som eier kilden. */
  readonly owner_component: string;
  readonly rationale_no: string;
}

const table = (ref: string): TaskFamilySourceRef => Object.freeze({ kind: "table", ref });
const event = (ref: string): TaskFamilySourceRef => Object.freeze({ kind: "event", ref });
const planned = (ref: string): TaskFamilySourceRef => Object.freeze({ kind: "planned", ref });
const family = (def: TaskFamilyDef): TaskFamilyDef => Object.freeze({ ...def, source_refs: Object.freeze([...def.source_refs]) });

export const TASK_FAMILIES: readonly TaskFamilyDef[] = Object.freeze([
  family({
    id: "scheduled.briefing",
    title_no: "Planlagt oppsummering",
    source_refs: [table("scheduler_state")],
    risk_ceiling: "A",
    learning_eligible: true,
    owner_component: "core.tool-gateway",
    rationale_no: "Daglig og ukentlig oppsummering settes sammen av kilder uten egne virkninger; leveringen er en egen verktøyutførelse."
  }),
  family({
    id: "scheduled.maintenance",
    title_no: "Planlagt vedlikehold og synkronisering",
    source_refs: [table("scheduler_state")],
    risk_ceiling: "B",
    learning_eligible: false,
    owner_component: "core.tool-gateway",
    rationale_no: "Opprydding, synkronisering og avstemming (også økonomijobber) er drift, ikke ferdigheter å lære; økonomi er alltid utelatt."
  }),
  family({
    id: "agent.readonly",
    title_no: "Agentoppgave uten endringer (forskning og verifisering)",
    source_refs: [table("tasks")],
    risk_ceiling: "A",
    learning_eligible: true,
    owner_component: "core.tasks",
    rationale_no: "Forsker- og verifiserer-profilene leser og vurderer, de endrer ingenting."
  }),
  family({
    id: "agent.mutating",
    title_no: "Agentoppgave som kan endre (koding og executive)",
    source_refs: [table("tasks")],
    risk_ceiling: "D",
    learning_eligible: false,
    owner_component: "core.tasks",
    rationale_no: "Kode- og executive-profilen kan utføre handlinger opp til klasse D; ingen læring før eieren har løftet familien."
  }),
  family({
    id: "tool.read",
    title_no: "Verktøyutførelse, klasse A (lesing)",
    source_refs: [table("tool_executions")],
    risk_ceiling: "A",
    learning_eligible: true,
    owner_component: "core.tool-gateway",
    rationale_no: "Klasse A har ingen virkninger utover å lese."
  }),
  family({
    id: "tool.write_reversible",
    title_no: "Verktøyutførelse, klasse B (reversibel skriving)",
    source_refs: [table("tool_executions")],
    risk_ceiling: "B",
    learning_eligible: false,
    owner_component: "core.tool-gateway",
    rationale_no: "Klasse B endrer tilstand; ingen læring før eieren har løftet familien. Klasse C og D er utenfor baselinen (UNKNOWN)."
  }),
  family({
    id: "conversation.turn",
    title_no: "Samtaletur",
    source_refs: [table("messages"), event("CorrectionReceived")],
    risk_ceiling: "A",
    learning_eligible: true,
    owner_component: "core.conversation",
    rationale_no: "Selve turen har ingen virkninger; korrigeringer i samme økt er førsteklasses erfaring. Begrenset innhold er alltid utelatt."
  }),
  family({
    id: "situation.omission",
    title_no: "Situasjonsvurdering uten handling",
    source_refs: [table("situation_signal_log"), event("ObservationDeferred")],
    risk_ceiling: "A",
    learning_eligible: true,
    owner_component: "ua.situations",
    rationale_no: "Trinnene ignorer, husk, informer og foreslå er vurderinger uten handling; handlingstrinnene er utenfor baselinen (UNKNOWN)."
  }),
  family({
    id: "incident.lifecycle",
    title_no: "Hendelse fra oppdagelse til gjenoppretting",
    source_refs: [table("incidents"), event("IncidentOpened")],
    risk_ceiling: "D",
    learning_eligible: false,
    owner_component: "ua.incidents",
    rationale_no: "Gjenoppretting kan bruke klasse C og D; hendelseslæring hører til en senere fase og krever diagnoseindeksen."
  }),
  family({
    id: "commitment.tracking",
    title_no: "Forpliktelse og påminnelse",
    source_refs: [planned("jx.commitments"), event("CommitmentClosed"), event("ReminderMissed")],
    risk_ceiling: "B",
    learning_eligible: false,
    owner_component: "jx.commitments",
    rationale_no: "Forpliktelsessannheten eies av JX og finnes ikke ennå; de lokale tabellene i andre moduler er ikke den kanoniske kilden."
  })
]);

const FAMILY_BY_ID: ReadonlyMap<string, TaskFamilyDef> = new Map(TASK_FAMILIES.map((f) => [f.id, f]));

/** Familiedefinisjonen for en id (Map-oppslag: `constructor`/`__proto__` er aldri familier), ellers undefined. */
export function taskFamilyDef(id: unknown): TaskFamilyDef | undefined {
  return typeof id === "string" ? FAMILY_BY_ID.get(id) : undefined;
}

/**
 * En familie slik en produsent oppgir den (åpen, ID-trygg etikett) til den lukkede listen. Kun et EKSAKT treff gir en familie; alt annet er `UNKNOWN` (ingen fuzzy matching, ingen gjetting).
 */
export function normalizeTaskFamily(label: unknown): TaskFamilyId | typeof UNKNOWN_TASK_FAMILY {
  const def = taskFamilyDef(label);
  return def === undefined ? UNKNOWN_TASK_FAMILY : def.id;
}

// ------------------------------------------------------------------ klassifisering

/** Planlagte jobber (DailyScheduler i `apps/api/src/main.ts`, pluss standardjobben). Hver jobb står i NØYAKTIG én liste; en repo-test sjekker at listene er alle jobbene i main.ts og ingen flere. */
export const BRIEFING_JOBS: readonly string[] = Object.freeze(["daily-brief", "business-weekly-brief"]);
/** Økonomijobber: ALLTID utelatt fra læring (D-378), uansett familie. En delmengde av vedlikeholdsjobbene. */
export const FINANCE_JOBS: readonly string[] = Object.freeze(["finance-reconcile-sweep", "finance-spend-integrity-sweep", "neonomics-sweep", "stripe-payment-sync", "vipps-payment-sync", "wallester-sweep"]);
export const MAINTENANCE_JOBS: readonly string[] = Object.freeze([
  "business-events-sync",
  "business-open-loop-sweep",
  "business-scoring-recalc",
  "connector-health-sweep",
  "conversation-graph-sync",
  "evolution-outcome-ledger-sweep",
  "evolution-radar-sweep",
  ...FINANCE_JOBS,
  "growth-action-recommendation-sweep",
  "health-retention-sweep",
  "location-retention-sweep",
  "memory-profile-sweep",
  "memory-reembed-sweep",
  "memory-resensitize-sweep",
  "memory-retention-sweep",
  "operational-retention-sweep",
  "policy-decision-retention-sweep",
  "situation-sweep",
  "support-inbox-sync",
  "tool-ledger-reconcile",
  "vision-maintenance-sweep",
  "vision-retention-sweep"
].sort());
/** Jobber som berører helsedata (utelatt fra læring). */
export const HEALTH_JOBS: readonly string[] = Object.freeze(["health-retention-sweep"]);

/** Agentprofilene (`AgentProfileSchema` i job.ts) fordelt på de to agentfamiliene. */
export const READONLY_AGENT_PROFILES: readonly string[] = Object.freeze(["research", "verifier"]);
export const MUTATING_AGENT_PROFILES: readonly string[] = Object.freeze(["coding", "executive"]);

/** Situasjonsmotorens trinn uten handling (baselinen). De øvrige trinnene (act, act_notify, escalate) er utenfor baselinen. */
export const OMISSION_STAGES: readonly string[] = Object.freeze(["ignore", "remember", "inform", "suggest"]);

/** Minneområder som alltid er utelatt fra læring (helse og gjesterom). */
export const LEARNING_EXCLUDED_SPACES: readonly string[] = Object.freeze(["health", "guest"]);
/**
 * Verktøy-ID-prefikser som alltid er utelatt fra læring (D-378: helse og økonomi). Et prefiks treffer verktøy-ID-en selv og alt som starter med prefikset fulgt av et tegn som ikke er bokstav eller siffer (`finance`, `finance_spend`,
 * `finance-x`, `finance.x`), uavhengig av store/små bokstaver; `finances` og `financial_news` treffer ikke. `finance` speiler verktøygatewayens utvalgslås (`isSelectionLockedTool`, paritetstest i `modules/tool-gateway/test`); `health` er
 * BEVISST strengere enn gatewayen (D-378 nevner helse, men det finnes ikke et verktøy med den ID-en i manifestet i dag: den dagen det kommer, er det utelatt her fra første dag).
 */
export const LEARNING_EXCLUDED_TOOL_PREFIXES: readonly string[] = Object.freeze(["finance", "health"]);
/** De tre kontrollsenter-handlingene verktøygatewayen låser lokalt (økonomi, AI-kostnad, evolusjonens kostmodell): `verktøy.handling`, sortert. Speiler `RESTRICTED_TOOL_KEYS` i `turn-context.ts` (paritetstest). */
export const LEARNING_EXCLUDED_TOOL_KEYS: readonly string[] = Object.freeze(["executive.get_evolution_center", "executive.get_finance_center", "executive.get_value_center"]);
/** Verktøy-ID og handlingsnavn slik registeret skriver dem: ASCII, første tegn bokstav eller siffer, maks 64. Alt annet (blank, punktum, Unicode, lange strenger) er ikke et registrert verktøy og gir `facts_missing`. */
export const CI_TOOL_TOKEN_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type TaskFamilySource = "scheduler_job" | "agent_task" | "tool_execution" | "conversation_turn" | "situation_assessment" | "incident" | "commitment";
export const TASK_FAMILY_SOURCES: readonly TaskFamilySource[] = Object.freeze(["scheduler_job", "agent_task", "tool_execution", "conversation_turn", "situation_assessment", "incident", "commitment"]);

/** Fakta kilden oppgir om en erfaring. Hvilke som er PÅKREVD avhenger av kilden (`TASK_FAMILY_REQUIRED_FACTS`); et påkrevd faktum som mangler eller har feil type gir aldri læring, og en ukjent kombinasjon gir `UNKNOWN`, aldri en antakelse. */
export interface TaskFamilyFacts {
  readonly source?: unknown;
  /** `scheduler_job`: jobbnavnet. */
  readonly job_name?: unknown;
  /** `agent_task`: agentprofilen. */
  readonly agent_profile?: unknown;
  /** `tool_execution`: handlingsklassen A-D. */
  readonly action_class?: unknown;
  /** `tool_execution`: verktøy-ID (`finance_*` og `health_*` er utelatt fra læring). */
  readonly tool_name?: unknown;
  /** `tool_execution`: handlingsnavnet (trengs for å skille de begrensede kontrollsenter-handlingene fra resten av `executive`). */
  readonly action?: unknown;
  /** `situation_assessment`: trinnet etter vurderingen (`stage_after`). */
  readonly situation_stage?: unknown;
  /** Minneområdet erfaringen hører til (regel 4: alt er merket med område). PÅKREVD for alle kilder. */
  readonly memory_space?: unknown;
  /** Høyeste sensitivitet i materialet erfaringen peker på. PÅKREVD for alle kilder: et manglende eller ugyldig svar gir ikke læring. */
  readonly data_sensitivity?: unknown;
  /** `messages.restricted`. PÅKREVD for `conversation_turn`. */
  readonly restricted?: unknown;
}

export type TaskFamilyFactName = "job_name" | "agent_profile" | "action_class" | "tool_name" | "action" | "situation_stage" | "memory_space" | "data_sensitivity" | "restricted";
const TASK_FAMILY_FACT_NAMES: readonly TaskFamilyFactName[] = Object.freeze(["job_name", "agent_profile", "action_class", "tool_name", "action", "situation_stage", "memory_space", "data_sensitivity", "restricted"]);

const requiredFacts = (...names: TaskFamilyFactName[]): readonly TaskFamilyFactName[] => Object.freeze([...names].sort());

/**
 * HVILKE FAKTA KILDEN MÅ LEVERE (F2). Alle kilder: sensitivitet og minneområde (regel 4 og D-378). Familiedefinerende fakta (jobbnavn, agentprofil, handlingsklasse, trinn) og verktøy og handling for verktøyutførelser; `restricted` for samtaleturer
 * (`messages.restricted`). Et påkrevd faktum som er utelatt eller har feil type gir `facts_missing` (og navnet i `missing_facts`), aldri læring. En kilde som ikke kan levere et faktum, får ingen læring fra de erfaringene før produsenten kan.
 * Kildekartets `fact_model` sier hvor hvert faktum kommer fra (kolonne, utledet i flukt, lukket liste eller produsentens plikt).
 */
export const TASK_FAMILY_REQUIRED_FACTS: Readonly<Record<TaskFamilySource, readonly TaskFamilyFactName[]>> = Object.freeze({
  scheduler_job: requiredFacts("job_name", "data_sensitivity", "memory_space"),
  agent_task: requiredFacts("agent_profile", "data_sensitivity", "memory_space"),
  tool_execution: requiredFacts("action_class", "tool_name", "action", "data_sensitivity", "memory_space"),
  conversation_turn: requiredFacts("data_sensitivity", "memory_space", "restricted"),
  situation_assessment: requiredFacts("situation_stage", "data_sensitivity", "memory_space"),
  incident: requiredFacts("data_sensitivity", "memory_space"),
  commitment: requiredFacts("data_sensitivity", "memory_space")
});
/** En ukjent eller manglende kilde har ingen liste: sensitiviteten alene er alltid påkrevd (uten den er svaret aldri læring). */
const UNIVERSAL_REQUIRED_FACTS: readonly TaskFamilyFactName[] = requiredFacts("data_sensitivity");

export type TaskFamilyReason =
  | "baseline_rule"
  | "invalid_facts"
  | "unknown_source"
  | "unknown_job"
  | "unknown_agent_profile"
  | "unknown_action_class"
  | "risk_above_baseline"
  | "unknown_stage"
  | "stage_outside_baseline";

/** Hvorfor erfaringen ikke er læringsberettiget (tom = berettiget). `facts_missing` = et påkrevd faktum mangler eller har feil type (navnene står i `missing_facts`). */
export type LearningBlock = "unknown_family" | "family_not_eligible" | "restricted_space" | "unknown_space" | "restricted_sensitivity" | "sensitivity_unknown" | "restricted_flag" | "restricted_domain" | "facts_missing";

export interface TaskFamilyDecision {
  readonly task_family: TaskFamilyId | typeof UNKNOWN_TASK_FAMILY;
  readonly reason: TaskFamilyReason;
  readonly risk_ceiling: RiskClass | null;
  readonly learning_eligible: boolean;
  readonly learning_blocks: readonly LearningBlock[];
  /** Påkrevde fakta som mangler eller har feil type (sortert; tom når `facts_missing` ikke er blant blokkeringene). Gjengir aldri verdier. */
  readonly missing_facts: readonly TaskFamilyFactName[];
}

const has = (list: readonly string[], value: unknown): boolean => typeof value === "string" && list.includes(value);

/** Er verktøyet (og handlingen, når den er kjent) i økonomi- eller helsedomenet? Normaliserer (NFKC, små bokstaver) slik at en forkledning med fullbredde-tegn heller ikke slipper gjennom. Kun de første tegnene leses. */
function isRestrictedTool(tool: unknown, action: unknown): boolean {
  if (typeof tool !== "string") return false;
  const head = tool.slice(0, 80).normalize("NFKC").toLowerCase();
  for (const prefix of LEARNING_EXCLUDED_TOOL_PREFIXES) {
    if (head.startsWith(prefix) && !/[a-z0-9]/.test(head.charAt(prefix.length))) return true;
  }
  if (typeof action !== "string") return false;
  return LEARNING_EXCLUDED_TOOL_KEYS.includes(`${head}.${action.slice(0, 80).normalize("NFKC").toLowerCase()}`);
}

/** Fakta leses ÉN gang hver (en getter som endrer svar mellom to lesninger kan ikke lure vurderingen), og kun som EGNE egenskaper (arvede egenskaper og forurenset prototype gir ikke fakta). */
function snapshotFacts(facts: object): TaskFamilyFacts {
  const out: Record<string, unknown> = {};
  for (const key of ["source", ...TASK_FAMILY_FACT_NAMES]) {
    if (Object.prototype.hasOwnProperty.call(facts, key)) out[key] = (facts as Record<string, unknown>)[key];
  }
  return out;
}

function gateOf(snap: TaskFamilyFacts, def: TaskFamilyDef | undefined, required: readonly TaskFamilyFactName[]): { blocks: LearningBlock[]; missing: TaskFamilyFactName[] } {
  const blocks: LearningBlock[] = [];
  const missing = new Set<TaskFamilyFactName>();
  const need = (name: TaskFamilyFactName): boolean => required.includes(name);
  if (def === undefined) blocks.push("unknown_family");
  else if (!def.learning_eligible) blocks.push("family_not_eligible");

  // Minneområde: utelatt = mangler (når påkrevd); til stede men ugyldig = unknown_space; helse/gjest = restricted_space.
  if (snap.memory_space === undefined) {
    if (need("memory_space")) missing.add("memory_space");
  } else if (!MemorySpaceSchema.safeParse(snap.memory_space).success) blocks.push("unknown_space");
  else if (has(LEARNING_EXCLUDED_SPACES, snap.memory_space)) blocks.push("restricted_space");

  // Sensitivitet er påkrevd for alle kilder (og for en ukjent kilde, `UNIVERSAL_REQUIRED_FACTS`): utelatt = mangler; til stede men ugyldig = sensitivity_unknown; SECRET_RESTRICTED = restricted_sensitivity.
  if (snap.data_sensitivity === undefined) {
    if (need("data_sensitivity")) missing.add("data_sensitivity");
  } else {
    const sensitivity = DataSensitivitySchema.safeParse(snap.data_sensitivity);
    if (!sensitivity.success) blocks.push("sensitivity_unknown");
    else if (sensitivity.data === "SECRET_RESTRICTED") blocks.push("restricted_sensitivity");
  }

  // Begrenset-flagget: utelatt = mangler (når påkrevd); alt annet enn false (true eller feil type) = restricted_flag.
  if (snap.restricted === undefined) {
    if (need("restricted")) missing.add("restricted");
  } else if (snap.restricted !== false) blocks.push("restricted_flag");

  // Verktøy og handling: utelatt = mangler (når påkrevd); til stede men feil type eller form (matrise, objekt, blank, punktum, Unicode) = mangler, også når kilden ikke krever dem.
  for (const [name, value] of [["tool_name", snap.tool_name], ["action", snap.action]] as const) {
    if (value === undefined) {
      if (need(name)) missing.add(name);
    } else if (typeof value !== "string" || !CI_TOOL_TOKEN_FORMAT.test(value)) missing.add(name);
  }
  // Familiedefinerende fakta: utelatt eller feil type = mangler (en streng som ikke er på listene gir UNKNOWN med egen årsak, ikke «mangler»).
  for (const [name, value] of [["job_name", snap.job_name], ["agent_profile", snap.agent_profile], ["action_class", snap.action_class], ["situation_stage", snap.situation_stage]] as const) {
    if (need(name) && typeof value !== "string") missing.add(name);
  }

  if (isRestrictedTool(snap.tool_name, snap.action) || has(FINANCE_JOBS, snap.job_name) || has(HEALTH_JOBS, snap.job_name)) blocks.push("restricted_domain");
  if (missing.size > 0) blocks.push("facts_missing");
  return { blocks, missing: [...missing].sort() };
}

function decide(familyId: TaskFamilyId | undefined, reason: TaskFamilyReason, snap: TaskFamilyFacts): TaskFamilyDecision {
  const def = familyId === undefined ? undefined : FAMILY_BY_ID.get(familyId);
  const source = typeof snap.source === "string" && Object.prototype.hasOwnProperty.call(TASK_FAMILY_REQUIRED_FACTS, snap.source) ? (snap.source as TaskFamilySource) : undefined;
  const { blocks, missing } = gateOf(snap, def, source === undefined ? UNIVERSAL_REQUIRED_FACTS : TASK_FAMILY_REQUIRED_FACTS[source]);
  return Object.freeze({
    task_family: def === undefined ? UNKNOWN_TASK_FAMILY : def.id,
    reason,
    risk_ceiling: def === undefined ? null : def.risk_ceiling,
    learning_eligible: blocks.length === 0,
    learning_blocks: Object.freeze(blocks),
    missing_facts: Object.freeze(missing)
  });
}

/**
 * Klassifiserer en erfaring til en baseline-oppgavefamilie. Ren og deterministisk (samme fakta gir samme svar), kaster aldri, og gjetter aldri: uten en regel er svaret `UNKNOWN` med en stabil årsakskode.
 * `learning_eligible` er true KUN hvis familien er berettiget, ALLE påkrevde fakta for kilden er oppgitt med riktig type (`TASK_FAMILY_REQUIRED_FACTS`), og ingen begrensning gjelder (helse/gjesterom, SECRET_RESTRICTED, begrenset-flagg,
 * økonomi-/helseverktøy og -jobber). Hvert faktum leses én gang, og kun som en egen egenskap.
 */
export function classifyTaskFamily(facts: unknown): TaskFamilyDecision {
  if (typeof facts !== "object" || facts === null || Array.isArray(facts)) return decide(undefined, "invalid_facts", {});
  let f: TaskFamilyFacts;
  try {
    // En første lesing av `source` (verdien brukes ikke) fanger fiendtlige objekter (getter eller proxy som kaster) som invalid_facts, som før; selve vurderingen bruker kun øyeblikksbildet under.
    void (facts as TaskFamilyFacts).source;
    f = snapshotFacts(facts);
  } catch {
    // Fakta med en getter som kaster er aldri en gyldig kilde.
    return decide(undefined, "invalid_facts", {});
  }
  try {
    switch (f.source) {
      case "scheduler_job":
        if (has(BRIEFING_JOBS, f.job_name)) return decide("scheduled.briefing", "baseline_rule", f);
        if (has(MAINTENANCE_JOBS, f.job_name)) return decide("scheduled.maintenance", "baseline_rule", f);
        return decide(undefined, "unknown_job", f);
      case "agent_task":
        if (has(READONLY_AGENT_PROFILES, f.agent_profile)) return decide("agent.readonly", "baseline_rule", f);
        if (has(MUTATING_AGENT_PROFILES, f.agent_profile)) return decide("agent.mutating", "baseline_rule", f);
        return decide(undefined, "unknown_agent_profile", f);
      case "tool_execution":
        if (f.action_class === "A") return decide("tool.read", "baseline_rule", f);
        if (f.action_class === "B") return decide("tool.write_reversible", "baseline_rule", f);
        if (f.action_class === "C" || f.action_class === "D") return decide(undefined, "risk_above_baseline", f);
        return decide(undefined, "unknown_action_class", f);
      case "conversation_turn":
        return decide("conversation.turn", "baseline_rule", f);
      case "situation_assessment":
        if (has(OMISSION_STAGES, f.situation_stage)) return decide("situation.omission", "baseline_rule", f);
        if (has(CI_SITUATION_STAGES, f.situation_stage)) return decide(undefined, "stage_outside_baseline", f);
        return decide(undefined, "unknown_stage", f);
      case "incident":
        return decide("incident.lifecycle", "baseline_rule", f);
      case "commitment":
        return decide("commitment.tracking", "baseline_rule", f);
      default:
        return decide(undefined, "unknown_source", f);
    }
  } catch {
    return decide(undefined, "invalid_facts", {});
  }
}

// ------------------------------------------------------------------ kilde- og oppbevaringskart (K5)

export type SourceRetention = { readonly kind: "days"; readonly days: number; readonly basis_no: string } | { readonly kind: "none_owner_decision"; readonly basis_no: string };

/** Sletteflaten i dag: `plan_row` = en rad i `modules/erasure/src/plan.ts`; `cascade` = følger en plan-rad via FK; `append_only_debt` og `operational_debt` = ført som kjent gjeld i d395-dekningsvakten; `not_tenant_scoped`; `planned` = finnes ikke ennå. */
export type SourceErasure = "plan_row" | "cascade" | "append_only_debt" | "operational_debt" | "not_tenant_scoped" | "planned";

/**
 * Hvor et faktum kommer fra for en kilde: `column` = en kolonne i kildetabellen (navnet i `column`); `derived_in_flight` = regnes ut i flukt fra en RÅ kolonne (`column`) og lagres aldri; `static_map` = følger av en lukket liste i koden
 * (ingen kolonne, ingen I/O); `producer_supplied` = finnes IKKE i kilden: produsenten (CI1a) MÅ levere det fra konteksten (konvolutten, sesjonen, klassifisering i flukt), og uten det er erfaringen ikke læringsberettiget (`facts_missing`).
 */
export type FactOrigin = "column" | "derived_in_flight" | "static_map" | "producer_supplied";

export interface FactOriginDef {
  readonly origin: FactOrigin;
  /** Kolonnen faktumet leses fra (`column`) eller regnes ut fra (`derived_in_flight`, en rå kolonne); utelatt ellers. */
  readonly column?: string;
  readonly note_no: string;
}

/** Faktamodellen for en kilde (F2): hvilken `classifyTaskFamily`-kilde den leses som, hvilke fakta den MÅ levere (`TASK_FAMILY_REQUIRED_FACTS`), og hvor hvert påkrevd faktum kommer fra. */
export interface SourceFactModel {
  /** Kilden slik `classifyTaskFamily` kjenner den (`facts.source`), eller `null` for en tabell som bare er transport (hendelsesloggen: erfaringen klassifiseres via kilden hendelsen peker på). */
  readonly task_family_source: TaskFamilySource | null;
  /** NØYAKTIG de påkrevde faktaene (`TASK_FAMILY_REQUIRED_FACTS[task_family_source]`; tom for en transporttabell), hvert med opprinnelse. */
  readonly origins: Readonly<Partial<Record<TaskFamilyFactName, FactOriginDef>>>;
  readonly note_no: string;
}

export interface CiSourceDef {
  readonly id: string;
  readonly kind: "table" | "planned";
  /** Tabellnavn (kind=table) eller komponent-id (kind=planned). */
  readonly ref: string;
  readonly owner_component: string;
  readonly families: readonly TaskFamilyId[];
  /** Hvor faktaene `classifyTaskFamily` krever kommer fra for denne kilden (F2). Hver kilde har en modell, også transporttabellen. */
  readonly fact_model: SourceFactModel;
  /** Kolonner som bærer scope (tenant, minneområde, person, økt, oppgave). Tom = kilden er ikke tenant-skopet. */
  readonly scope_columns: readonly string[];
  /** Stabile identifikatorer HF6 kan lagre som refs. */
  readonly ref_columns: readonly string[];
  /** Lukkede features (enum/tall/tid) HF6 kan lese og lagre. */
  readonly feature_columns: readonly string[];
  /** Kolonner med rått innhold: verdien lagres ALDRI i `ci_*` (en lukket, avledet feature kan regnes ut i flukt). */
  readonly raw_columns: readonly string[];
  readonly retention: SourceRetention;
  readonly erasure: SourceErasure;
  /** Reglen som gjelder alle kilder: HF6 kopierer aldri rå nyttelast. */
  readonly copy_rule: "refs_and_features_only";
}

const freezeList = (items: readonly string[]): readonly string[] => Object.freeze([...items]);
const fact = (origin: FactOrigin, note_no: string, column?: string): FactOriginDef => Object.freeze(column === undefined ? { origin, note_no } : { origin, column, note_no });
const factModel = (task_family_source: TaskFamilySource | null, origins: Partial<Record<TaskFamilyFactName, FactOriginDef>>, note_no: string): SourceFactModel =>
  Object.freeze({ task_family_source, origins: Object.freeze({ ...origins }), note_no });
const source = (def: CiSourceDef): CiSourceDef =>
  Object.freeze({ ...def, families: freezeList(def.families) as readonly TaskFamilyId[], scope_columns: freezeList(def.scope_columns), ref_columns: freezeList(def.ref_columns), feature_columns: freezeList(def.feature_columns), raw_columns: freezeList(def.raw_columns) });

/** Sensitivitet og minneområde finnes ikke som kolonner i noen kilde som mangler dem; teksten er felles så alle kildene sier det samme om hva en produsent som ikke kan, får (ingen læring). */
const NO_SENSITIVITY_COLUMN = "Ingen sensitivitetskolonne i kilden. Produsenten må levere den høyeste sensitiviteten i materialet erfaringen peker på (klassifisert i flukt; helse og økonomi er SECRET_RESTRICTED, D-378); kan den ikke det, er erfaringen ikke læringsberettiget.";

export const CI_SOURCE_MAP: readonly CiSourceDef[] = Object.freeze([
  source({
    id: "tool_executions",
    kind: "table",
    ref: "tool_executions",
    owner_component: "core.tool-gateway",
    families: ["tool.read", "tool.write_reversible"],
    fact_model: factModel(
      "tool_execution",
      {
        action_class: fact("static_map", "Ingen kolonne: handlingsklassen A-D følger av verktøyregisteret for (tool_id, action). Produsenten må levere den; uten den er familien UNKNOWN."),
        tool_name: fact("column", "Verktøy-ID-en. Økonomi- og helseverktøy og de tre begrensede kontrollsenter-handlingene gir restricted_domain (paritet med verktøygatewayens utvalgslås er testet).", "tool_id"),
        action: fact("column", "Handlingsnavnet. Trengs for å skille de begrensede kontrollsenter-handlingene fra resten av executive.", "action"),
        data_sensitivity: fact("producer_supplied", NO_SENSITIVITY_COLUMN),
        memory_space: fact("producer_supplied", "Ingen kolonne for minneområde (tabellen har bare tenant). Produsenten må levere området kallet ble utført i (hendelsens konvolutt); ellers er erfaringen ikke læringsberettiget.")
      },
      "Driftsrader uten minneområde og sensitivitet: to av fem fakta er produsentens plikt. PARTIAL: verktøygatewayen fører bare klasse B-D (klasse A skriver ingen rad), så familien tool.read oppstår ikke fra denne kilden; en egen lesekilde er DEFERRED."
    ),
    // WP-SECFIX25 (migrasjon 319): aktør og oppgave er scope; `keyless_*` (avtrykk av parametrene og blokkmerket) leses aldri (standard avslag).
    scope_columns: ["tenant_id", "actor_person_id", "actor_session_id", "task_id"],
    ref_columns: ["idempotency_key", "request_digest", "resolved_by", "trace_id"],
    feature_columns: ["tool_id", "action", "status", "executed_at", "status_before_reconcile", "reconciled_at", "resolved_at", "actor_kind"],
    raw_columns: ["before_state", "after_state", "postcondition_reason", "external_id", "reconcile_basis", "resolution"],
    retention: { kind: "days", days: 180, basis_no: "Oppryddingsfunksjonen for driftsrader sletter ferdige rader etter 180 dager (gulv 30); rader med ukjent utfall slettes aldri." },
    erasure: "append_only_debt",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "messages",
    kind: "table",
    ref: "messages",
    owner_component: "core.conversation",
    families: ["conversation.turn"],
    fact_model: factModel(
      "conversation_turn",
      {
        data_sensitivity: fact(
          "producer_supplied",
          "Ingen sensitivitetskolonne. Produsenten klassifiserer innholdet i flukt med samme klassifisering som samtalemotoren bruker (D-378). Kolonnen restricted er IKKE nok alene: den settes bare når beskyttelsesflagget er på, så false beviser ikke at innholdet er ubegrenset."
        ),
        memory_space: fact("producer_supplied", "Ingen kolonne for minneområde (hverken messages eller sessions har det). Produsenten må levere området turen hørte til; ellers er erfaringen ikke læringsberettiget."),
        restricted: fact("column", "Kolonnen restricted (en-veis: en begrenset melding blir aldri ubegrenset igjen). Standard false.", "restricted")
      },
      "Samtaleturer: sensitivitet og minneområde er produsentens plikt; restricted leses fra kolonnen."
    ),
    scope_columns: ["tenant_id", "session_id"],
    ref_columns: ["message_id"],
    feature_columns: ["role", "created_at", "restricted"],
    raw_columns: ["content"],
    retention: { kind: "none_owner_decision", basis_no: "Ingen oppryddingsjobb; slettes bare gjennom sletteplanen. Oppbevaringsvindu er en eierbeslutning." },
    erasure: "plan_row",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "situation_signal_log",
    kind: "table",
    ref: "situation_signal_log",
    owner_component: "ua.situations",
    families: ["situation.omission"],
    fact_model: factModel(
      "situation_assessment",
      {
        situation_stage: fact("column", "Kolonnen stage_after (CHECK-listen i migrasjon 139).", "stage_after"),
        data_sensitivity: fact("producer_supplied", NO_SENSITIVITY_COLUMN),
        memory_space: fact("column", "Kolonnen memory_space_id (samme ordforråd som minneområdene).", "memory_space_id")
      },
      "Signalloggen har trinn og minneområde som kolonner; sensitiviteten er produsentens plikt (signalets fakta er rå JSON)."
    ),
    scope_columns: ["tenant_id", "memory_space_id", "person_id", "task_id", "session_id"],
    ref_columns: ["signal_id", "situation_id", "subscription_id"],
    feature_columns: ["source", "event_type", "domain", "outcome", "stage_after", "priority", "notified", "occurred_at", "recorded_at"],
    raw_columns: ["facts", "source_ref", "detection_key"],
    retention: { kind: "days", days: 30, basis_no: "Standard 30 dager (JARVIS_SITUATION_LOG_RETENTION_DAYS, 7 til 365): HF6 må lagre stabile refs og features før raden forsvinner." },
    erasure: "plan_row",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "incidents",
    kind: "table",
    ref: "incidents",
    owner_component: "ua.incidents",
    families: ["incident.lifecycle"],
    fact_model: factModel(
      "incident",
      {
        data_sensitivity: fact("producer_supplied", NO_SENSITIVITY_COLUMN),
        memory_space: fact("column", "Kolonnen memory_space_id.", "memory_space_id")
      },
      "Hendelser har minneområde som kolonne; sensitiviteten er produsentens plikt."
    ),
    scope_columns: ["tenant_id", "memory_space_id"],
    ref_columns: ["incident_id", "correlation_id", "owner_person_id"],
    feature_columns: ["status", "severity", "source_kind", "opened_at", "resolved_at", "occurrence_count", "last_seen_at"],
    raw_columns: ["title", "dedupe_key"],
    retention: { kind: "none_owner_decision", basis_no: "Ingen oppryddingsjobb; hendelsesdomenet er kanonisk og HF6 legger refs, ikke en kopi. Oppbevaringsvindu er en eierbeslutning." },
    erasure: "plan_row",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "scheduler_state",
    kind: "table",
    ref: "scheduler_state",
    owner_component: "core.tool-gateway",
    families: ["scheduled.briefing", "scheduled.maintenance"],
    fact_model: factModel(
      "scheduler_job",
      {
        job_name: fact("column", "Kolonnen job_name.", "job_name"),
        data_sensitivity: fact("producer_supplied", "Ingen sensitivitetskolonne, og oppsummeringsjobbene leser e-post, kalender og lignende. Produsenten må levere den høyeste sensitiviteten i det jobben leste; ellers er erfaringen ikke læringsberettiget."),
        memory_space: fact(
          "producer_supplied",
          "Tabellen er global (ingen tenant, ingen minneområde). Produsenten må levere både scope og området jobbkjøringen hørte til; ellers er erfaringen verken skopet eller læringsberettiget."
        )
      },
      "Global driftstilstand: bare jobbnavnet kommer fra kilden."
    ),
    scope_columns: [],
    ref_columns: [],
    feature_columns: ["job_name", "run_date", "attempts", "claimed_at", "completed_at", "retry_after"],
    raw_columns: ["last_error"],
    retention: { kind: "days", days: 90, basis_no: "Oppryddingsfunksjonen for driftsrader sletter ferdige dager etter 90 dager; en uavsluttet dag slettes aldri." },
    erasure: "not_tenant_scoped",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "tasks",
    kind: "table",
    ref: "tasks",
    owner_component: "core.tasks",
    families: ["agent.readonly", "agent.mutating"],
    fact_model: factModel(
      "agent_task",
      {
        agent_profile: fact("derived_in_flight", "Profilen ligger i den rå kontrakten (contract.agent_profile) og regnes ut som en lukket feature i flukt; kontrakten lagres aldri.", "contract"),
        data_sensitivity: fact(
          "producer_supplied",
          "Ingen sensitivitetskolonne. Den rå kontrakten har tillatte verktøy og områder som produsenten kan klassifisere ut fra i flukt: en jobb med økonomi- eller helseverktøy, eller med helse- eller gjesteområde, er SECRET_RESTRICTED."
        ),
        memory_space: fact(
          "derived_in_flight",
          "Området regnes ut i flukt fra contract.allowed_memory_spaces: tillater kontrakten helse eller gjest, leveres det området (da blokkeres læring); ellers leveres området erfaringen skopes til (CI1a avgjør regelen for flere områder); en tom liste gir ikke et faktum.",
          "contract"
        )
      },
      "Agentoppgaver: profil og område regnes ut fra den rå kontrakten i flukt; sensitiviteten er produsentens plikt."
    ),
    scope_columns: ["tenant_id", "owner_person_id"],
    ref_columns: ["task_id", "worker_id"],
    feature_columns: ["status", "created_at", "attempts", "claimed_at", "finished_at", "delivered_at", "not_before", "cancel_requested"],
    raw_columns: ["goal", "contract", "result", "checkpoint", "last_error"],
    retention: { kind: "none_owner_decision", basis_no: "Ingen oppryddingsjobb. Agentprofilen ligger i den rå kontrakten og kan regnes ut som en lukket feature i flukt, uten å lagre kontrakten." },
    erasure: "plan_row",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "events",
    kind: "table",
    ref: "events",
    owner_component: "core.ledgers",
    families: [],
    fact_model: factModel(
      null,
      {},
      "Hendelsesloggen er transport, ikke en oppgavekilde: TaskCompleted og CorrectionReceived klassifiseres via kilden hendelsen peker på (payload_ref). Raden har memory_space_id og trust_level, men ingen sensitivitet (nyttelasten er rå)."
    ),
    scope_columns: ["tenant_id", "memory_space_id", "person_id", "session_id", "task_id"],
    ref_columns: ["event_id", "idempotency_key", "trace_id", "span_id", "parent_span_id", "causal_parent_event_id", "payload_ref", "actor_ref", "content_digest", "component_id"],
    feature_columns: ["type", "trust_level", "occurred_at", "recorded_at", "observed_at", "payload_schema_version", "envelope_version"],
    raw_columns: ["payload"],
    retention: { kind: "none_owner_decision", basis_no: "Hendelsesloggen er append-only og beholdes; oppbevaringsvindu er en eierbeslutning. Her ligger TaskCompleted og CorrectionReceived (utboks)." },
    erasure: "append_only_debt",
    copy_rule: "refs_and_features_only"
  }),
  source({
    id: "jx_commitments",
    kind: "planned",
    ref: "jx.commitments",
    owner_component: "jx.commitments",
    families: ["commitment.tracking"],
    fact_model: factModel(
      "commitment",
      {
        data_sensitivity: fact("producer_supplied", "Kilden finnes ikke ennå. JX-3 eier forpliktelsene og må levere sensitiviteten; uten den er erfaringen ikke læringsberettiget."),
        memory_space: fact("producer_supplied", "Kilden finnes ikke ennå. JX-3 må levere minneområdet forpliktelsen hører til; uten det er erfaringen ikke læringsberettiget.")
      },
      "Planlagt kilde: alle faktaene er produsentens plikt til JX-3 leverer dem."
    ),
    scope_columns: [],
    ref_columns: [],
    feature_columns: [],
    raw_columns: [],
    retention: { kind: "none_owner_decision", basis_no: "Finnes ikke ennå: JX-3 eier forpliktelsessannheten; HF6 leser hendelsene CommitmentClosed og ReminderMissed." },
    erasure: "planned",
    copy_rule: "refs_and_features_only"
  })
]);

const SOURCE_BY_ID: ReadonlyMap<string, CiSourceDef> = new Map(CI_SOURCE_MAP.map((s) => [s.id, s]));

/** Kildedefinisjonen for en id (Map-oppslag), ellers undefined. */
export function ciSourceDef(id: unknown): CiSourceDef | undefined {
  return typeof id === "string" ? SOURCE_BY_ID.get(id) : undefined;
}

/**
 * Hva HF6 TILLATES å lese fra en kolonne i en kilde: scope, ref eller feature. Rå kolonner og kolonner som ikke står på listene er avvist (standard avslag). Ren; kaster aldri.
 */
export function mayReadColumn(sourceId: unknown, column: unknown): "scope" | "ref" | "feature" | null {
  const def = ciSourceDef(sourceId);
  if (def === undefined || typeof column !== "string") return null;
  if (def.raw_columns.includes(column)) return null;
  if (def.scope_columns.includes(column)) return "scope";
  if (def.ref_columns.includes(column)) return "ref";
  if (def.feature_columns.includes(column)) return "feature";
  return null;
}

/** Hendelsestypene en families kilder peker på finnes i hendelseskatalogen (hjelper for repo-testene). */
export function familyEventRefs(def: TaskFamilyDef): readonly string[] {
  const known = new Set<string>(CI_EVENT_CATALOG.map((e) => e.type));
  return def.source_refs.filter((r) => r.kind === "event" && known.has(r.ref)).map((r) => r.ref);
}

/** Risikotakene er A-D (hjelper for repo-testene). */
export const TASK_FAMILY_RISK_CEILINGS: readonly RiskClass[] = CI_RISK_CLASSES;
