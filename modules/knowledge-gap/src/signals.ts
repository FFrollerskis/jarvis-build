// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { createHash } from "node:crypto";
import { parseCiEventFromEnvelope, type DataSensitivity, type KnowledgeNeededEvent } from "@jarvis/contracts";
import { knowledgeSourceSubjectDigest, type DetectorThresholds, type GapFact } from "./detector.ts";
import { GAP_SPACES, type GapClient } from "./types.ts";

/**
 * WP-JX7a: SIGNALENE. Leser KUN rader Jarvis allerede har (hendelsesloggen, verktøyledgeren, jobbene og kunnskapskildenes synk-tilstand) og gjør dem om til fakta. Ingen tekst fra en kilde forlater denne filen:
 * jobbmål, parametre, resultater, feilmeldinger og filstier leses aldri inn i et faktum (sensitiviteten til en jobb avgjøres av en port som får kontrakten i flukt, og kontrakten lagres aldri).
 *
 * Signaler som IKKE finnes ennå (DEFERRED): gjentatte spørsmål, kommende møter, mål, nye produkter og metrikk-tillit.
 */
export const KNOWLEDGE_NEEDED_EVENT_TYPE = "KnowledgeNeeded";

export interface SignalPorts {
  /** `undefined` = ukjent verktøy (da lagres ingenting om det). */
  toolSensitivity(toolId: string, action: string): DataSensitivity | undefined;
  /** `undefined` = kan ikke bestemmes. Får kontrakten i flukt; lagrer den aldri. */
  taskSensitivity(contract: unknown): DataSensitivity | undefined;
}

/**
 * Øvre grense for antall rader per kilde per runde. Hendelsene leses ELDSTE først (ingen kan skyve et ventende signal bak seg), og kun betrodde hendelser i tillatte rom teller mot grensen. Treffer en kilde
 * grensen, meldes det i rapporten (`truncated`): aldri en stille avkorting.
 */
export interface SignalLimits {
  readonly events: number;
  readonly tool_failures: number;
  readonly task_failures: number;
  readonly sources: number;
}

export const DEFAULT_SIGNAL_LIMITS: SignalLimits = Object.freeze({ events: 10_000, tool_failures: 10_000, task_failures: 10_000, sources: 10_000 });

export interface GatheredSignals {
  readonly facts: GapFact[];
  /** Rader som ikke lot seg lese som det signalet de utgir seg for (teller i rapporten, lagres aldri). */
  readonly invalid: number;
  /** Antall kilder som traff sin grense i denne runden. */
  readonly truncated: number;
}

const hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);

/** Samme regel som erfaringsregisteret: helse eller gjesterom i lista vinner (utelates), ellers det mest private rommet; tom eller ukjent liste er ukjent. */
const SPACE_PRIORITY: readonly string[] = Object.freeze(["personal", "home", "shared", "project", "business"]);
export function spaceOfContract(spaces: unknown): string | null {
  if (!Array.isArray(spaces)) return null;
  if (spaces.includes("health")) return "health";
  if (spaces.includes("guest")) return "guest";
  return SPACE_PRIORITY.find((s) => spaces.includes(s)) ?? null;
}

interface ContractRead {
  readonly erased?: unknown;
  readonly agent_profile?: unknown;
  readonly allowed_memory_spaces?: unknown;
}
const contractOf = (value: unknown): ContractRead => (typeof value === "object" && value !== null ? (value as ContractRead) : {});

interface EventRow {
  event_id: string;
  idempotency_key: string;
  person_id: string | null;
  session_id: string | null;
  task_id: string | null;
  source: string | null;
  trust_level: string | null;
  payload: unknown;
  payload_ref: unknown;
  payload_schema_version: string | null;
  actor_ref: string | null;
  memory_space_id: string | null;
  occurred_at: Date;
  recorded_at: Date;
}

async function knowledgeNeededFacts(client: GapClient, tenantId: string, window: { since: Date; until: Date }, limit: number): Promise<GatheredSignals> {
  // Tillit og rom filtreres allerede her (detektoren avviser dem også): ubetrodd støy kan aldri fylle grensen og skyve et betrodd signal ut.
  const { rows } = await client.query<EventRow>(
    `SELECT e.event_id, e.idempotency_key, e.person_id, e.session_id, e.task_id, e.source, e.trust_level, e.payload, e.payload_ref, e.payload_schema_version, e.actor_ref, e.memory_space_id, e.occurred_at, e.recorded_at
       FROM events e
      WHERE e.tenant_id = $1 AND e.type = $2 AND e.envelope_version = 2 AND e.recorded_at >= $3 AND e.recorded_at <= $4
        AND e.trust_level IN ('trusted', 'internal') AND e.memory_space_id = ANY ($6::text[])
        AND NOT EXISTS (SELECT 1 FROM knowledge_gap_requests g
                         WHERE g.tenant_id = e.tenant_id AND g.source_digest = encode(sha256(convert_to('knowledge_needed_event' || chr(10) || e.event_id::text, 'UTF8')), 'hex'))
      ORDER BY e.recorded_at, e.event_id
      LIMIT $5`,
    [tenantId, KNOWLEDGE_NEEDED_EVENT_TYPE, window.since, window.until, limit, [...GAP_SPACES]]
  );
  const facts: GapFact[] = [];
  let invalid = 0;
  for (const row of rows) {
    const parsed = parseCiEventFromEnvelope({
      event_id: row.event_id,
      event_type: KNOWLEDGE_NEEDED_EVENT_TYPE,
      payload_schema_version: row.payload_schema_version ?? "",
      tenant_id: tenantId,
      ...(row.memory_space_id === null ? {} : { memory_space_id: row.memory_space_id }),
      ...(row.actor_ref === null ? {} : { actor_ref: row.actor_ref }),
      ...(row.task_id === null ? {} : { task_id: row.task_id }),
      ...(row.session_id === null ? {} : { session_id: row.session_id }),
      ...(row.source === null ? {} : { source_system: row.source }),
      ...(row.trust_level === null ? {} : { trust_level: row.trust_level }),
      occurred_at: row.occurred_at.toISOString(),
      dedupe_key: row.idempotency_key,
      payload: row.payload,
      ...(row.payload_ref === null ? {} : { payload_ref: row.payload_ref })
    });
    if (!parsed.ok || parsed.type !== KNOWLEDGE_NEEDED_EVENT_TYPE) {
      invalid += 1;
      continue;
    }
    const event = parsed.view as unknown as KnowledgeNeededEvent;
    facts.push({
      kind: "knowledge_needed",
      signal_id: row.event_id,
      trust_level: row.trust_level,
      space: row.memory_space_id,
      person_id: row.person_id,
      task_id: row.task_id,
      session_id: row.session_id,
      at_ms: row.recorded_at.getTime(),
      question_ref: event.question_ref,
      trigger: event.trigger,
      impact: event.impact,
      urgency: event.urgency
    });
  }
  return { facts, invalid, truncated: rows.length >= limit ? 1 : 0 };
}

interface ToolRow {
  idempotency_key: string;
  tool_id: string;
  action: string;
  executed_at: Date;
  actor_person_id: string | null;
  actor_session_id: string | null;
  task_id: string | null;
  owner_person_id: string | null;
  contract: unknown;
}

/**
 * Årsakene gatewayen skriver når den FRIGIR en reservasjon uten å ha kalt leverandøren (brems, policy, tilkobling eller forhåndssjekk på nytt, unntak før kallet). Det er ingen verktøyfeil, så de teller ikke.
 * Rader eieren har avgjort (`resolved_at`) teller heller ikke: avgjørelsen flytter `executed_at`, så en gammel feil ville ellers sett fersk ut.
 */
const NEVER_SENT_REASONS = "^(recheck_|rearm_|pre_invoke_error$|class_c_preflight_missing$)";

/**
 * Verktøyfeil = FEILEDE rader i ledgeren. Gatewayen fører kun SKRIVEKALL (klasse B-D) der: et feilet lesekall (klasse A) gir aldri en rad, og derfor aldri et hull. Minneområdet kommer fra jobben, så et skrivekall uten jobb (chat, tale)
 * har ukjent område og utelates i detektoren.
 */
async function toolFailureFacts(client: GapClient, tenantId: string, window: { since: Date; until: Date }, limit: number, ports: SignalPorts): Promise<GatheredSignals> {
  const { rows } = await client.query<ToolRow>(
    `SELECT x.idempotency_key, x.tool_id, x.action, x.executed_at, x.actor_person_id, x.actor_session_id, x.task_id, k.owner_person_id, k.contract
       FROM tool_executions x
       LEFT JOIN tasks k ON k.tenant_id = x.tenant_id AND k.task_id = x.task_id
      WHERE x.tenant_id = $1 AND x.status = 'failed' AND x.resolved_at IS NULL AND coalesce(x.postcondition_reason, '') !~ $5 AND x.executed_at >= $2 AND x.executed_at <= $3
      ORDER BY x.executed_at DESC, x.idempotency_key
      LIMIT $4`,
    [tenantId, window.since, window.until, limit, NEVER_SENT_REASONS]
  );
  const facts: GapFact[] = [];
  for (const row of rows) {
    const contract = contractOf(row.contract);
    if (contract.erased === true) continue;
    facts.push({
      kind: "tool_failure",
      // En idempotensnøkkel settes av kalleren og kan bære fritekst: kun digesten går videre.
      signal_id: `x_${hex(row.idempotency_key)}`,
      space: spaceOfContract(contract.allowed_memory_spaces),
      // Et jobbsteg kan kjøre som «system»: da tilhører feilen jobbens eier (og personsletting treffer den).
      person_id: row.actor_person_id === null || row.actor_person_id === "system" ? row.owner_person_id : row.actor_person_id,
      task_id: row.task_id,
      session_id: row.actor_session_id,
      at_ms: row.executed_at.getTime(),
      tool_id: row.tool_id,
      action: row.action,
      tool_sensitivity: ports.toolSensitivity(row.tool_id, row.action),
      task_sensitivity: row.task_id === null ? undefined : ports.taskSensitivity(row.contract)
    });
  }
  return { facts, invalid: 0, truncated: rows.length >= limit ? 1 : 0 };
}

interface TaskRow {
  task_id: string;
  owner_person_id: string | null;
  at: Date;
  contract: unknown;
}

async function taskFailureFacts(client: GapClient, tenantId: string, window: { since: Date; until: Date }, limit: number, ports: SignalPorts): Promise<GatheredSignals> {
  const { rows } = await client.query<TaskRow>(
    `SELECT t.task_id, t.owner_person_id, coalesce(t.finished_at, t.created_at) AS at, t.contract
       FROM tasks t
      WHERE t.tenant_id = $1 AND t.status = 'failed' AND coalesce(t.finished_at, t.created_at) >= $2 AND coalesce(t.finished_at, t.created_at) <= $3
      ORDER BY coalesce(t.finished_at, t.created_at) DESC, t.task_id
      LIMIT $4`,
    [tenantId, window.since, window.until, limit]
  );
  const facts: GapFact[] = [];
  for (const row of rows) {
    const contract = contractOf(row.contract);
    if (contract.erased === true) continue;
    facts.push({
      kind: "task_failure",
      signal_id: row.task_id,
      space: spaceOfContract(contract.allowed_memory_spaces),
      person_id: row.owner_person_id,
      task_id: row.task_id,
      session_id: null,
      at_ms: row.at.getTime(),
      agent_profile: typeof contract.agent_profile === "string" ? contract.agent_profile : null,
      task_sensitivity: ports.taskSensitivity(row.contract)
    });
  }
  return { facts, invalid: 0, truncated: rows.length >= limit ? 1 : 0 };
}

interface SourceRow {
  memory_space_id: string;
  source_type: string;
  source_instance_id: string;
  state_kind: string;
  state_key: string;
  invalidated_at: Date | null;
  watermark_at: Date | null;
}

async function knowledgeSourceFacts(client: GapClient, tenantId: string, staleBefore: Date, limit: number): Promise<GatheredSignals> {
  // RLS (restriktiv rompolicy) skjuler allerede helse og gjesterom for `GAP_SPACES`-konteksten; detektoren avviser dem uansett.
  const { rows } = await client.query<SourceRow>(
    `SELECT memory_space_id, source_type, source_instance_id, state_kind, state_key, invalidated_at, watermark_at
       FROM knowledge_sync_state
      WHERE tenant_id = $1 AND memory_space_id = ANY ($2::text[]) AND (invalidated_at IS NOT NULL OR (state_kind = 'listing_watermark' AND watermark_at IS NOT NULL AND watermark_at <= $3))
      ORDER BY updated_at DESC, memory_space_id, source_type, source_instance_id, state_kind, state_key
      LIMIT $4`,
    [tenantId, [...GAP_SPACES], staleBefore, limit]
  );
  const facts: GapFact[] = [];
  for (const row of rows) {
    const invalidated = row.invalidated_at !== null;
    const at = invalidated ? (row.invalidated_at as Date) : (row.watermark_at as Date);
    facts.push({
      kind: "knowledge_source",
      signal_id: `ks_${hex(JSON.stringify([row.memory_space_id, knowledgeSourceSubjectDigest(row.source_type, row.source_instance_id), row.state_kind, row.state_key, at.getTime()]))}`,
      space: row.memory_space_id,
      person_id: null,
      task_id: null,
      session_id: null,
      at_ms: at.getTime(),
      source_type: row.source_type,
      source_instance_id: row.source_instance_id,
      state: invalidated ? "invalidated" : "stale"
    });
  }
  return { facts, invalid: 0, truncated: rows.length >= limit ? 1 : 0 };
}

/** Alle signalene for én runde. Kalleren holder transaksjonen med tenant- og romkontekst. */
export async function gatherSignals(
  client: GapClient,
  tenantId: string,
  opts: { readonly now_ms: number; readonly thresholds: DetectorThresholds; readonly ports: SignalPorts; readonly limits?: SignalLimits }
): Promise<GatheredSignals> {
  const limits = opts.limits ?? DEFAULT_SIGNAL_LIMITS;
  const { thresholds, now_ms: now } = opts;
  const until = new Date(now + thresholds.clock_skew_ms);
  const since = (windowMs: number): { since: Date; until: Date } => ({ since: new Date(now - windowMs), until });
  const groups = [
    await knowledgeNeededFacts(client, tenantId, since(thresholds.event_window_ms), limits.events),
    await toolFailureFacts(client, tenantId, since(thresholds.tool_failure_window_ms), limits.tool_failures, opts.ports),
    await taskFailureFacts(client, tenantId, since(thresholds.task_failure_window_ms), limits.task_failures, opts.ports),
    await knowledgeSourceFacts(client, tenantId, new Date(now - thresholds.stale_after_ms), limits.sources)
  ];
  return { facts: groups.flatMap((g) => g.facts), invalid: groups.reduce((n, g) => n + g.invalid, 0), truncated: groups.reduce((n, g) => n + g.truncated, 0) };
}
