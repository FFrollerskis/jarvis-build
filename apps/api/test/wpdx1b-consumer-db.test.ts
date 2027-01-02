// WP-DX1b del a: konsumenten `ci.experience-ledger`, vakthundsjekken og eierens kommandolinje mot ekte Postgres (ingen prosesser startes; flyten gjennom main.ts og worker står i systemharnessens wpdx1b-flow.test.ts).
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { legacySpanToW3c, legacyTraceToW3c, type JobContract } from "@jarvis/contracts";
import { appendEventV2, consumeEvents, createPool, EventWriter, readConsumerCursor, readConsumerLag, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { runExperienceProjection } from "@jarvis/learning";
import { PgTaskQueue } from "@jarvis/tasks";
import { MemoryAlertSink, Watchdog } from "@jarvis/watchdog";
import { createTaskEventHooks, EXPERIENCE_CONSUMER_ID } from "../src/event-backbone.ts";
import { eventConsumerHealthCheck } from "../src/event-consumer-health.ts";
import { createEventConsumers, EVENT_CONSUMER_INTERVAL_MS, EVENT_CONSUMER_RETRY_BASE_MS, retryDelayMs, retryDue, type EventConsumers } from "../src/event-consumers.ts";
import { runEventConsumersCli } from "../src/event-consumers-cli.ts";
import { createExperienceLedger, createExperiencePorts, experienceRetentionWindows, type ExperienceLedger } from "../src/experience-ledger-wiring.ts";

/** Hver test får sin EGEN tenant (og en annen ved siden av): `events` er append-only, så tester deler aldri logg. */
const TENANTS = Array.from({ length: 30 }, (_, i) => `tenant-cons-${String(i + 1).padStart(2, "0")}`);
let next = 0;
let T = "";
let OTHER = "";
const OWNER = "person-cons-owner";
const OUTSIDER = "person-uten-medlemskap";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;
const brake = { on: false, unreadable: false };
const killSwitch = { isActiveDurable: async () => { if (brake.unreadable) throw new Error("ulesbar"); return brake.on; } };
const lines: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx1b-cons-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx1b_cons LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_dx1b_cons");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier'), ($2, 'Utenfor')", [OWNER, OUTSIDER]);
  for (const tenant of TENANTS) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  }
  app = createPool({ ...base, user: "jarvis_dx1b_cons", password: "pw2" });
  queue = new PgTaskQueue(app, createTaskEventHooks({ ownerTenants: TENANTS, log: () => undefined }));
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const freshTenant = (): string => {
  const tenant = TENANTS[next];
  if (tenant === undefined) throw new Error("for få testtenanter");
  next += 1;
  return tenant;
};

beforeEach(() => {
  brake.on = false;
  brake.unreadable = false;
  lines.length = 0;
  T = freshTenant();
  OTHER = freshTenant();
});

const contract = (tenant: string): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: tenant, goal: "Planlegg hagearbeidet til helgen", acceptance_criteria: ["fullfører"],
  input: { data: {}, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive",
  model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
});

/** En fullført jobb (hendelsen skrives av køen i samme transaksjon). */
async function finishedJob(tenant = T): Promise<string> {
  const plain = new PgTaskQueue(app);
  const job = contract(tenant);
  await plain.enqueue(tenant, job);
  const workerId = `w-${randomUUID()}`;
  for (;;) {
    const row = await plain.claimNext(workerId, 60, ["executive"]);
    if (row === null) throw new Error("claim_failed");
    if (row.task_id !== job.task_id) {
      await plain.complete(row.tenant_id, row.task_id, workerId, {});
      continue;
    }
    expect(await queue.complete(tenant, job.task_id, workerId, {})).toBe(true);
    return job.task_id;
  }
}

/** En gyldig hendelse av en annen type enn de som vekker. */
async function otherEvent(tenant = T): Promise<string> {
  const id = randomUUID();
  await appendEventV2(app, {
    event_id: id, event_type: "CapabilityStateChanged", payload_schema_version: "1.0.0", trace_id: legacyTraceToW3c(id), span_id: legacySpanToW3c(id), tenant_id: tenant,
    actor_ref: "service:ev.capability-registry", source_system: "ev.capability-registry", task_id: "task-annet", occurred_at: new Date().toISOString(), dedupe_key: `test:${id}`, trust_level: "internal",
    payload: { capability: "test" }
  });
  return id;
}

/** En rad som ikke stemmer med sin egen digest (endret eller ødelagt rad): leveringen blokkerer. Kun admin kan skrive en slik rad. */
async function poison(tenant = T): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO events (event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at,
        envelope_version, trace_id, span_id, observed_at, payload_schema_version, actor_ref, component_id, content_digest)
     VALUES ($1, $2, $3, NULL, NULL, 'task-gift', 'core.tasks', 'TaskCompleted', 'internal', $4::jsonb, now(), 2, $5, $6, now(), '1.0.0', 'service:core.tasks', 'core.tasks', $7)`,
    [id, `gift:${id}`, tenant, JSON.stringify({ task_family: "UNKNOWN", outcome: "UNKNOWN", outcome_ref: { kind: "task", id: "task-gift" }, risk_class: "D", completed_at: new Date().toISOString() }), "a".repeat(32), "b".repeat(16), "0".repeat(64)]
  );
  return id;
}

/** En eldre (v1) rad med gitt alder: `events` kan ikke endres, så alderen må settes når raden skrives. */
async function oldEvent(tenant: string, ageMs: number): Promise<void> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO events (event_id, idempotency_key, tenant_id, source, type, trust_level, payload, occurred_at, recorded_at)
     VALUES ($1, $2, $3, 'test', 'council_result', 'internal', '{}'::jsonb, now(), now() - make_interval(secs => $4))`,
    [id, `gammel:${id}`, tenant, ageMs / 1000]
  );
}

const cursor = () => readConsumerCursor(app, T, EXPERIENCE_CONSUMER_ID);
const fakeLedger = () => {
  const kick = vi.fn(async () => undefined);
  return { kick, ledger: { projector: { kick } } as unknown as ExperienceLedger };
};
const consumersOf = (ledger: ExperienceLedger | undefined, extra: { env?: Record<string, string>; now?: () => number } = {}): EventConsumers => {
  const built = createEventConsumers({
    pool: app, env: extra.env ?? { JARVIS_EVENT_BACKBONE: "on" }, killSwitch, tenantId: T, ledger, log: (line) => lines.push(line),
    ...(extra.now !== undefined ? { now: extra.now } : {})
  });
  if (built === undefined) throw new Error("konsumenten ble ikke bygget");
  return built;
};
/** Delene av utskriften testene leser. */
interface CliOutput {
  dry_run?: boolean;
  skipped: { event_id: string };
  consumers: Array<{ blocked: { attempts: number; error_class: string } | null }>;
}
const cli = async (argv: string[], env: Record<string, string> = { JARVIS_EVENT_BACKBONE: "on" }, owner = OWNER) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runEventConsumersCli(argv, { pool: app, env, owner: { owner_person_id: owner }, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
  return { code, out, err, json: out.length > 0 ? (JSON.parse(out[0] as string) as CliOutput) : undefined };
};
const auditRows = async (type: string) => (await admin.query("SELECT person_id, reason, payload FROM audit_events WHERE type = $1 AND tenant_id = $2 ORDER BY audit_id DESC", [type, T])).rows;

describe("portene: begge flaggene", () => {
  it("uten `JARVIS_EVENT_BACKBONE=on` bygges ingenting; uten erfaringsregisteret startes ingen konsument (kun en logglinje); ukjent verdi kaster uten å gjengi verdien", () => {
    const { ledger } = fakeLedger();
    for (const env of [{}, { JARVIS_EVENT_BACKBONE: "" }, { JARVIS_EVENT_BACKBONE: "off" }]) {
      expect(createEventConsumers({ pool: app, env, killSwitch, tenantId: T, ledger, log: (l) => lines.push(l) })).toBeUndefined();
    }
    expect(lines).toEqual([]);
    expect(createEventConsumers({ pool: app, env: { JARVIS_EVENT_BACKBONE: "on" }, killSwitch, tenantId: T, ledger: undefined, log: (l) => lines.push(l) })).toBeUndefined();
    expect(lines).toEqual([{ msg: "event_consumers_idle", reason: "experience_ledger_off" }]);
    for (const value of ["1", "true", "ON", " on", "hemmelig-verdi"]) {
      expect(() => createEventConsumers({ pool: app, env: { JARVIS_EVENT_BACKBONE: value }, killSwitch, tenantId: T, ledger })).toThrow(/^event_backbone_flag_invalid/);
    }
    expect(() => createEventConsumers({ pool: app, env: { JARVIS_EVENT_BACKBONE: "hemmelig-verdi" }, killSwitch, tenantId: T, ledger })).not.toThrow(/hemmelig-verdi/);
  });

  it("å bygge uten å starte gjør ingenting: ingen markør og ingen timer", async () => {
    const { ledger, kick } = fakeLedger();
    await finishedJob();
    consumersOf(ledger);
    expect(await cursor()).toBeNull();
    expect(kick).not.toHaveBeenCalled();
  });
});

describe("levering og vekking", () => {
  it("TaskCompleted kvitteres, markøren flyttes til hendelsen og prosjektoren vekkes én gang for hele partiet; en ny runde uten nytt vekker ingen", async () => {
    const { ledger, kick } = fakeLedger();
    await finishedJob();
    await finishedJob();
    const consumers = consumersOf(ledger);
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(1);
    const last = (await admin.query("SELECT tx_id::text AS tx, seq::text AS seq FROM events WHERE tenant_id = $1 ORDER BY tx_id DESC, seq DESC LIMIT 1", [T])).rows[0];
    expect((await cursor())?.position).toEqual({ tx_id: last.tx, seq: last.seq });
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("CorrectionReceived vekker også; andre typer kvitteres uten vekking", async () => {
    const { ledger, kick } = fakeLedger();
    const consumers = consumersOf(ledger);
    await otherEvent();
    await consumers.loop.tick();
    expect(kick).not.toHaveBeenCalled();
    expect((await readConsumerLag(app, T, EXPERIENCE_CONSUMER_ID)).pending).toBe(0);
    const id = randomUUID();
    await appendEventV2(app, {
      event_id: id, event_type: "CorrectionReceived", payload_schema_version: "1.0.0", trace_id: legacyTraceToW3c(id), span_id: legacySpanToW3c(id), tenant_id: T,
      actor_ref: `user:${OWNER}`, source_system: "ci.experience-ledger", task_id: "task-annet", occurred_at: new Date().toISOString(), dedupe_key: `test:${id}`, trust_level: "trusted",
      payload: { experience_ref: { kind: "experience", id: "exp_00000000000000000000000000000000" }, correction_scope: "person", confirmation: "confirmed", corrected_at: new Date().toISOString() }
    });
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("eldre v1-rader i loggen (rådet) leses oppgradert ved første oppstart: kvitteres uten vekking og blokkerer ikke", async () => {
    const { ledger, kick } = fakeLedger();
    await new EventWriter(app).append({
      event_id: randomUUID(), idempotency_key: `council-${randomUUID()}:council_result`, occurred_at: new Date().toISOString(), source: "ai_council", type: "council_result", tenant_id: T,
      trust_level: "internal", payload: { summary: "syntetisk" }
    });
    await consumersOf(ledger).loop.tick();
    expect(kick).not.toHaveBeenCalled();
    const lag = await readConsumerLag(app, T, EXPERIENCE_CONSUMER_ID);
    expect([lag.pending, lag.cursor?.blocked]).toEqual([0, null]);
  });

  it("en annen tenants hendelser leveres aldri: markøren er kun eierens, og den andre tenantens ligger urørt", async () => {
    const { ledger, kick } = fakeLedger();
    await finishedJob(OTHER);
    await consumersOf(ledger).loop.tick();
    expect(kick).not.toHaveBeenCalled();
    expect((await admin.query("SELECT tenant_id FROM event_consumer_cursors WHERE tenant_id = ANY($1)", [[T, OTHER]])).rows).toEqual([{ tenant_id: T }]);
    expect((await readConsumerLag(app, OTHER, EXPERIENCE_CONSUMER_ID)).pending).toBe(1);
  });

  it("nødbremsen på eller ulesbar: ingen levering; av igjen: hendelsen tas", async () => {
    const { ledger, kick } = fakeLedger();
    await finishedJob();
    const consumers = consumersOf(ledger);
    brake.on = true;
    await consumers.loop.tick();
    brake.on = false;
    brake.unreadable = true;
    await consumers.loop.tick();
    expect(await cursor()).toBeNull();
    expect(kick).not.toHaveBeenCalled();
    brake.unreadable = false;
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(1);
  });

  it("med det ekte erfaringsregisteret finnes erfaringen rett etter runden, og samtidige prosjektorrunder (femminuttersløkken i en annen prosess) gir nøyaktig én erfaring pr jobb", async () => {
    const ledger = createExperienceLedger({ pool: app, env: { JARVIS_CI_EXPERIENCE: "true" }, gateway: { get: () => undefined }, killSwitch, tenantId: T, log: () => undefined });
    if (ledger === undefined) throw new Error("registeret mangler");
    const jobs = [await finishedJob(), await finishedJob(), await finishedJob()];
    const consumers = consumersOf(ledger);
    const other = { pool: app, tenantId: T, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}), contentVerdicts: new Map() };
    await Promise.all([consumers.loop.tick(), runExperienceProjection(other), runExperienceProjection(other)]);
    await consumers.loop.tick();
    for (const taskId of jobs) {
      expect((await admin.query("SELECT count(*)::int AS n FROM ci_experiences WHERE tenant_id = $1 AND task_id = $2 AND source_id = 'tasks'", [T, taskId])).rows[0].n, taskId).toBe(1);
    }
    expect(lines.filter((l) => l["msg"] !== "event_consumers_started")).toEqual([]);
  });
});

describe("blokkering, nye forsøk og vakthunden", () => {
  it("retryDelayMs: 15 s, så dobbelt, med tak på en time pr steg; retryDue venter til forfall (uleselig tidspunkt gir forsøk); runden går hvert 15. sekund", () => {
    expect(EVENT_CONSUMER_INTERVAL_MS).toBe(15_000);
    expect([0, 1, 2, 3].map(retryDelayMs)).toEqual([0, 15_000, 45_000, 105_000]);
    expect(retryDelayMs(12) - retryDelayMs(11)).toBe(3_600_000);
    expect(retryDelayMs(13) - retryDelayMs(12)).toBe(3_600_000);
    const at = "2027-01-02T10:00:00.000000Z";
    const t0 = Date.parse(at);
    expect(retryDue({ attempts: 2, blocked_at: at }, t0 + 44_999)).toBe(false);
    expect(retryDue({ attempts: 2, blocked_at: at }, t0 + 45_000)).toBe(true);
    expect(retryDue({ attempts: 9, blocked_at: "" }, t0)).toBe(true);
  });

  it("en uleselig hendelse blokkerer: markøren står, senere hendelser venter, det logges én gang pr forsøk, nye forsøk kun ved forfall, og det som alt ER levert vekker likevel", async () => {
    const { ledger, kick } = fakeLedger();
    await finishedJob();
    const bad = await poison();
    await finishedJob();
    let clock = Date.now();
    const consumers = consumersOf(ledger, { now: () => clock });
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(1);
    const first = (await cursor())!;
    expect(first.blocked).toMatchObject({ event_id: bad, attempts: 1, error_class: "stored_row_invalid:digest_mismatch" });
    await consumers.loop.tick();
    await consumers.loop.tick();
    expect((await cursor())!.blocked!.attempts).toBe(1);
    expect(lines.filter((l) => l["msg"] === "event_consumer_blocked")).toEqual([
      { msg: "event_consumer_blocked", consumer: EXPERIENCE_CONSUMER_ID, event_id: bad, attempts: 1, error_class: "stored_row_invalid:digest_mismatch" }
    ]);
    clock = Date.parse(first.blocked!.blocked_at) + EVENT_CONSUMER_RETRY_BASE_MS;
    await consumers.loop.tick();
    expect((await cursor())!.blocked!.attempts).toBe(2);
    expect((await readConsumerLag(app, T, EXPERIENCE_CONSUMER_ID)).pending).toBe(2);
    expect((await cursor())!.position).toEqual(first.position);
  });

  it("vakthunden: ok uten markør og etter tømming; blokkert varsler med STABIL melding (ingen nytt varsel ved neste forsøk); etterslep over en time og xid-regresjon varsler", async () => {
    const check = eventConsumerHealthCheck(app, T);
    await finishedJob();
    expect((await check.run()).ok).toBe(true);
    const { ledger } = fakeLedger();
    let clock = Date.now();
    const consumers = consumersOf(ledger, { now: () => clock });
    await consumers.loop.tick();
    expect((await check.run()).ok).toBe(true);

    const bad = await poison();
    await consumers.loop.tick();
    const sink = new MemoryAlertSink();
    const watchdog = new Watchdog(sink, { isActiveDurable: async () => false } as never);
    watchdog.register(check);
    await watchdog.tick();
    const blockedAt = Date.parse((await cursor())!.blocked!.blocked_at);
    clock = blockedAt + EVENT_CONSUMER_RETRY_BASE_MS;
    await consumers.loop.tick();
    await watchdog.tick();
    expect(sink.alerts).toHaveLength(1);
    expect(sink.alerts[0]).toMatchObject({ check: "event_consumer_lag", severity: "warning", runbook: "docs/runbooks/WPDX1B_EVENT_BACKBONE.md" });
    expect(sink.alerts[0]!.message).toContain(bad);

    // Etterslep: en ny tenant med markør og en gammel, ikke-levert hendelse (hendelser kan ikke endres, så alderen settes ved innsettingen).
    // Grensen er 60 minutter (ordren): tallene skrives ut, så en endret konstant feller testen.
    for (const [age, ok] of [[61 * 60_000, false], [59 * 60_000, true]] as const) {
      const tenant = freshTenant();
      await consumeEvents(app, tenant, EXPERIENCE_CONSUMER_ID, async () => undefined);
      await oldEvent(tenant, age);
      const result = await eventConsumerHealthCheck(app, tenant).run();
      expect(result.ok, String(age)).toBe(ok);
      if (!ok) expect(result).toMatchObject({ severity: "warning", message: expect.stringContaining("60 minutter") });
    }

    await admin.query("UPDATE event_consumer_cursors SET last_tx = '999999999999'::xid8 WHERE tenant_id = $1", [T]);
    expect(await check.run()).toMatchObject({ ok: false, severity: "critical", message: expect.stringContaining("xid-regresjon") });
  });
});

describe("eierens kommandolinje", () => {
  it("status viser flagg, forsinkelse og blokkering (kun id-er, tall og koder); ukjent flaggverdi vises som invalid", async () => {
    await finishedJob();
    const idle = await cli(["status", "--tenant", T]);
    expect(idle.code).toBe(0);
    expect(idle.json).toMatchObject({ flag: "on", tenant: T, consumers: [{ consumer: EXPERIENCE_CONSUMER_ID, started: false, blocked: null, pending: 1, pending_capped: false, xid_regression: false }] });
    expect((await cli(["status", "--tenant", T], {})).json).toMatchObject({ flag: "off" });
    expect((await cli(["status", "--tenant", T], { JARVIS_EVENT_BACKBONE: "ja" })).json).toMatchObject({ flag: "invalid" });
    await poison();
    await consumersOf(fakeLedger().ledger).loop.tick();
    const blocked = await cli(["status", "--tenant", T]);
    expect(blocked.json!.consumers[0]!.blocked).toMatchObject({ attempts: 1, error_class: "stored_row_invalid:digest_mismatch" });
    expect(blocked.out.join("\n")).not.toMatch(/hagearbeidet|task-gift/);
  });

  it("bruksfeil gir 2: ukjent kommando, manglende eller dublerte flagg, ukjent konsument, for lang begrunnelse", async () => {
    const id = randomUUID();
    const base = ["skip", "--tenant", T, "--consumer", EXPERIENCE_CONSUMER_ID, "--event-id", id, "--reason", "test"];
    for (const argv of [[], ["purge"], ["status"], ["status", "--tenant"], ["status", "--tenant", T, "--tenant", T], ["status", "--tenant", T, "--x", "1"], base.slice(0, -2), [...base.slice(0, -1), "x".repeat(501)]]) {
      expect((await cli(argv)).code, argv.join(" ")).toBe(2);
    }
    expect((await cli(["skip", "--tenant", T, "--consumer", "annen.konsument", "--event-id", id, "--reason", "test"])).code).toBe(2);
  });

  it("skip: avvises uten blokkering, for feil hendelse og for en person uten medlemskap; uten (riktig) --confirm er det en tørrkjøring; med --confirm hoppes kun den hendelsen og auditeres med eieren", async () => {
    const nothing = await cli(["skip", "--tenant", T, "--consumer", EXPERIENCE_CONSUMER_ID, "--event-id", randomUUID(), "--reason", "test"]);
    expect([nothing.code, nothing.err[0]]).toEqual([4, "nektet: konsumenten står ikke blokkert på denne hendelsen (se status)"]);
    await finishedJob();
    const bad = await poison();
    const taskId = await finishedJob();
    const { ledger, kick } = fakeLedger();
    const consumers = consumersOf(ledger);
    await consumers.loop.tick();
    const skip = (extra: string[] = [], owner = OWNER, eventId = bad) =>
      cli(["skip", "--tenant", T, "--consumer", EXPERIENCE_CONSUMER_ID, "--event-id", eventId, "--reason", "ødelagt rad, sjekket i databasen", ...extra], undefined, owner);
    expect((await skip([], OWNER, randomUUID())).code).toBe(4);
    const outsider = await skip(["--confirm", bad], OUTSIDER);
    expect([outsider.code, outsider.err[0]]).toEqual([4, "nektet: eierens person-id er ikke medlem i denne tenanten"]);
    for (const extra of [[], ["--confirm", randomUUID()]]) {
      const dry = await skip(extra);
      expect([dry.code, dry.json?.dry_run]).toEqual([0, true]);
    }
    const secret = await cli(["skip", "--tenant", T, "--consumer", EXPERIENCE_CONSUMER_ID, "--event-id", bad, "--reason", `nøkkel ${["sk", "ant", "api03", "A".repeat(40)].join("-")}`, "--confirm", bad]);
    expect([secret.code, secret.err[0]]).toEqual([4, "nektet: payload_secret_detected"]);
    expect(await auditRows("event.consumer_skipped")).toEqual([]);
    expect((await cursor())!.blocked!.event_id).toBe(bad);

    const done = await skip(["--confirm", bad.toUpperCase()]);
    expect([done.code, done.json?.skipped.event_id]).toEqual([0, bad]);
    const [audit] = await auditRows("event.consumer_skipped");
    expect(audit.person_id).toBe(OWNER);
    expect(audit.reason).toBe("ødelagt rad, sjekket i databasen");
    expect(audit.payload).toMatchObject({ consumer_id: EXPERIENCE_CONSUMER_ID, event_id: bad, error_class: "stored_row_invalid:digest_mismatch" });
    expect((await cursor())!.blocked).toBeNull();
    await consumers.loop.tick();
    expect(kick).toHaveBeenCalledTimes(2);
    expect((await readConsumerLag(app, T, EXPERIENCE_CONSUMER_ID)).pending).toBe(0);
    expect(taskId).toBeTruthy();
    expect((await skip(["--confirm", bad])).code).toBe(4);
  });
});
