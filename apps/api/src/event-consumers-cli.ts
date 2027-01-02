// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { EventOutboxError, OUTBOX_LAG_COUNT_CAP, readConsumerLag, skipBlockedEvent, withTenantTransaction } from "@jarvis/core";
import { EXPERIENCE_CONSUMER_ID, parseEventBackboneFlag } from "./event-backbone.ts";

/**
 * WP-DX1b: eierens kommandolinje for utboks-konsumentene. `status` leser forsinkelse og blokkering; `skip` hopper AUDITERT over nøyaktig den hendelsen konsumenten står blokkert på (eneste vei forbi, ingen auto-hopp).
 * Hopp er en tørrkjøring uten `--confirm <event-id>`, og krever at eierens person-id er medlem i tenanten (utboksen kontrollerer ikke det selv: JARVIS-133 c). Ingen innhold fra hendelsene skrives ut, kun id-er, tall og koder.
 */
export const EVENT_CONSUMERS_CLI_USAGE = "bruk: event-consumers status --tenant <id> | event-consumers skip --tenant <id> --consumer <id> --event-id <uuid> --reason <tekst> [--confirm <event-id>]";

const CONSUMERS: readonly string[] = Object.freeze([EXPERIENCE_CONSUMER_ID]);
const FLAGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  status: ["tenant"],
  skip: ["tenant", "consumer", "event-id", "reason", "confirm"]
});
const REQUIRED: Readonly<Record<string, readonly string[]>> = Object.freeze({
  status: ["tenant"],
  skip: ["tenant", "consumer", "event-id", "reason"]
});
const MEMBER_SQL = "SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2";

export interface EventConsumersCliDeps {
  pool: pg.Pool;
  env: Readonly<Record<string, string | undefined>>;
  owner: { owner_person_id: string };
  io: { out(line: string): void; err(line: string): void };
}

function parseArgs(argv: readonly string[]): { command: string; flags: Record<string, string> } | undefined {
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(FLAGS, command) || rest.length % 2 !== 0) return undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i] as string;
    const value = rest[i + 1] as string;
    const key = name.startsWith("--") ? name.slice(2) : "";
    if (!(FLAGS[command] as readonly string[]).includes(key) || Object.hasOwn(flags, key) || value.length === 0 || value.length > (key === "reason" ? 500 : 200)) return undefined;
    flags[key] = value;
  }
  return (REQUIRED[command] as readonly string[]).every((key) => flags[key] !== undefined) ? { command, flags } : undefined;
}

function flagState(env: Readonly<Record<string, string | undefined>>): "on" | "off" | "invalid" {
  try {
    return parseEventBackboneFlag(env) ? "on" : "off";
  } catch {
    return "invalid";
  }
}

async function consumerStatus(pool: pg.Pool, tenantId: string, consumer: string): Promise<Record<string, unknown>> {
  const lag = await readConsumerLag(pool, tenantId, consumer);
  return {
    consumer,
    started: lag.cursor !== null,
    position: lag.cursor?.position ?? null,
    updated_at: lag.cursor?.updated_at ?? null,
    blocked: lag.cursor?.blocked ?? null,
    pending: lag.pending,
    pending_capped: lag.pending >= OUTBOX_LAG_COUNT_CAP,
    oldest_pending_age_s: lag.oldest_pending_age_ms === null ? null : Math.max(0, Math.round(lag.oldest_pending_age_ms / 1000)),
    xid_regression: lag.xid_regression
  };
}

/** Exit-koder: 0 ok (også tørrkjøring), 2 bruksfeil, 4 nektet eller ikke funnet. Databasefeil forplanter seg til kalleren, som aldri viser meldingen. */
export async function runEventConsumersCli(argv: readonly string[], deps: EventConsumersCliDeps): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === undefined) {
    deps.io.err(EVENT_CONSUMERS_CLI_USAGE);
    return 2;
  }
  const { command, flags } = parsed;
  const tenantId = flags["tenant"] as string;
  const print = (value: unknown): void => deps.io.out(JSON.stringify(value));

  try {
    if (command === "status") {
      const consumers: Record<string, unknown>[] = [];
      for (const consumer of CONSUMERS) consumers.push(await consumerStatus(deps.pool, tenantId, consumer));
      print({ flag: flagState(deps.env), tenant: tenantId, consumers });
      return 0;
    }

    const consumer = flags["consumer"] as string;
    const eventId = (flags["event-id"] as string).toLowerCase();
    if (!CONSUMERS.includes(consumer)) {
      deps.io.err(`ukjent konsument; kjente: ${CONSUMERS.join(", ")}`);
      return 2;
    }
    const member = await withTenantTransaction(deps.pool, tenantId, (client) => client.query(MEMBER_SQL, [deps.owner.owner_person_id, tenantId]));
    if ((member.rowCount ?? 0) === 0) {
      deps.io.err("nektet: eierens person-id er ikke medlem i denne tenanten");
      return 4;
    }
    const lag = await readConsumerLag(deps.pool, tenantId, consumer);
    const blocked = lag.cursor?.blocked ?? null;
    if (blocked === null || blocked.event_id !== eventId) {
      deps.io.err("nektet: konsumenten står ikke blokkert på denne hendelsen (se status)");
      return 4;
    }
    if (flags["confirm"]?.toLowerCase() !== eventId) {
      print({ dry_run: true, would_skip: { consumer, event_id: eventId, attempts: blocked.attempts, error_class: blocked.error_class } });
      deps.io.err(`dry-run: legg til --confirm ${eventId} for å hoppe over hendelsen (kan ikke angres)`);
      return 0;
    }
    const result = await skipBlockedEvent(deps.pool, tenantId, consumer, {
      event_id: eventId, reason: flags["reason"] as string, actor: { tenant_id: tenantId, person_id: deps.owner.owner_person_id }
    });
    if (result.status === "busy") {
      deps.io.err("opptatt: konsumenten kjører akkurat nå; prøv igjen");
      return 4;
    }
    print({ skipped: { consumer, event_id: result.event_id, attempts: result.attempts, error_class: result.error_class, position: result.position } });
    return 0;
  } catch (err) {
    // Utboksens egne avslag er lukkede koder; alt annet går videre (driverfeil vises aldri med melding).
    if (err instanceof EventOutboxError) {
      deps.io.err(`nektet: ${err.reason}`);
      return 4;
    }
    throw err;
  }
}
