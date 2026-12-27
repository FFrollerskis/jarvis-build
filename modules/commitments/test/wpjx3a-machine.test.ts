import { describe, expect, it } from "vitest";
import { EVENT_TYPE_REGISTRY } from "@jarvis/contracts";
import {
  COMMAND_ACTORS,
  COMMITMENT_ACTOR_KINDS,
  COMMITMENT_CLOSED_REASONS,
  COMMITMENT_DELIVERY_OUTCOMES,
  COMMITMENT_EVENT_TYPES,
  COMMITMENT_SOURCE_KINDS,
  COMMITMENT_STATES,
  COMMITMENT_TRANSITIONS,
  CommitmentContextSchema,
  CreateCommitmentSchema,
  closureStateFor,
  decide,
  DELIVERY_STATE_BY_OUTCOME,
  DELIVERY_STATE_BY_STATE,
  isAllowedTransition,
  ItemCommandSchema,
  ListOpenSchema,
  SnoozeCommandSchema,
  SYSTEM_COMMITMENT_IDS,
  transitionTriples,
  type CommitmentCommand,
  type CommitmentState,
  COMMITMENT_EVENT_ID_FORMAT,
  COMMITMENT_ID_FORMAT
} from "@jarvis/commitments";

/**
 * WP-JX3a a1: the closed state machine against INDEPENDENT oracles (the pairs the plan allows, and a full command x state answer table), so a change in the table or in the decision code fails here even
 * though the DB CHECK is generated from the same table.
 */
const NINE: CommitmentState[] = ["pending", "scheduled", "triggered", "delivered", "acknowledged", "snoozed", "completed", "cancelled", "failed"];
/** The lawful state CHANGES (brief L2), written out on its own. */
const ALLOWED_CHANGES: Record<CommitmentState, CommitmentState[]> = {
  pending: ["scheduled", "completed", "cancelled"],
  scheduled: ["triggered", "snoozed", "failed", "completed", "cancelled"],
  triggered: ["delivered", "failed", "snoozed", "completed", "cancelled"],
  delivered: ["acknowledged", "snoozed", "scheduled", "completed", "cancelled"],
  acknowledged: ["scheduled", "snoozed", "completed", "cancelled"],
  snoozed: ["scheduled", "completed", "cancelled"],
  failed: ["scheduled", "completed", "cancelled"],
  completed: [],
  cancelled: []
};

describe("overgangstabellen (lukket)", () => {
  it("de ni tilstandene og de tjue hendelsestypene, nøyaktig", () => {
    expect([...COMMITMENT_STATES]).toEqual(NINE);
    expect([...COMMITMENT_EVENT_TYPES]).toEqual([
      "created", "scheduled", "rescheduled", "triggered", "delivered", "delivery_failed", "delivery_unknown", "acknowledged", "snoozed", "snooze_expired",
      "escalated", "caught_up", "expired", "completed", "cancelled", "source_linked", "source_closed", "source_rescheduled", "source_gone", "conflict_recorded"
    ]);
    expect(Object.keys(COMMITMENT_TRANSITIONS).sort()).toEqual([...COMMITMENT_EVENT_TYPES].sort());
  });

  it("hver trippel er enten opprettelsen, s>s eller en lovlig tilstandsendring; hver lovlig endring har minst én hendelsestype", () => {
    const seen = new Set<string>();
    for (const triple of transitionTriples()) {
      const match = /^([a-z]*)>([a-z]+):([a-z_]+)$/.exec(triple);
      expect(match, triple).not.toBeNull();
      const [, from, to, type] = match as RegExpExecArray;
      if (from === "") {
        expect([to, type], triple).toEqual(["pending", "created"]);
        continue;
      }
      if (from === to) continue;
      expect(ALLOWED_CHANGES[from as CommitmentState], triple).toContain(to);
      seen.add(`${from}>${to}`);
    }
    const wanted = Object.entries(ALLOWED_CHANGES).flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`));
    expect([...seen].sort()).toEqual(wanted.sort());
    expect(new Set(transitionTriples()).size).toBe(transitionTriples().length);
  });

  it("completed og cancelled er terminale: ingen hendelse endrer tilstand ut av dem; kilde-hendelser uten endring er lov i alle tilstander", () => {
    for (const type of COMMITMENT_EVENT_TYPES) {
      for (const from of ["completed", "cancelled"] as const) {
        for (const to of NINE) if (to !== from) expect(isAllowedTransition(from, to, type), `${from}>${to}:${type}`).toBe(false);
      }
    }
    for (const type of ["source_linked", "source_gone", "conflict_recorded"] as const) for (const state of NINE) expect(isAllowedTransition(state, state, type), `${state}:${type}`).toBe(true);
    expect(isAllowedTransition("completed", "completed", "source_rescheduled")).toBe(false);
    expect(isAllowedTransition(null, "pending", "created")).toBe(true);
    expect(isAllowedTransition(null, "completed", "completed")).toBe(false);
    expect(isAllowedTransition("pending", "pending", "created")).toBe(false);
  });

  it("eksakte hendelsestyper for kjente tilstandsskifter (positivt og negativt)", () => {
    expect(isAllowedTransition("delivered", "scheduled", "escalated")).toBe(true);
    expect(isAllowedTransition("triggered", "triggered", "delivery_unknown")).toBe(true);
    expect(isAllowedTransition("triggered", "failed", "delivery_unknown")).toBe(false);
    expect(isAllowedTransition("pending", "snoozed", "snoozed")).toBe(false);
    expect(isAllowedTransition("failed", "snoozed", "snoozed")).toBe(false);
    expect(isAllowedTransition("triggered", "scheduled", "rescheduled")).toBe(false);
    expect(isAllowedTransition("snoozed", "triggered", "triggered")).toBe(false);
  });
});

type Command = Exclude<CommitmentCommand, "create">;
/** Expected answers, rows = command, columns = the nine states in order. `to/type`, `done`, `illegal`, `terminal`. Written by hand, not derived from the code. */
const EXPECTED: Record<Command, string[]> = {
  schedule: ["scheduled/scheduled", "scheduled/rescheduled", "illegal", "scheduled/rescheduled", "scheduled/rescheduled", "scheduled/rescheduled", "terminal", "terminal", "scheduled/rescheduled"],
  mark_triggered: ["illegal", "triggered/triggered", "done", "illegal", "illegal", "illegal", "terminal", "terminal", "illegal"],
  mark_delivered: ["illegal", "illegal", "delivered/delivered", "done", "illegal", "illegal", "terminal", "terminal", "illegal"],
  mark_failed: ["illegal", "failed/delivery_failed", "failed/delivery_failed", "illegal", "illegal", "illegal", "terminal", "terminal", "done"],
  acknowledge: ["illegal", "illegal", "illegal", "acknowledged/acknowledged", "done", "illegal", "terminal", "terminal", "illegal"],
  snooze: ["illegal", "snoozed/snoozed", "snoozed/snoozed", "snoozed/snoozed", "snoozed/snoozed", "snoozed/snoozed", "terminal", "terminal", "illegal"],
  complete: ["completed/completed", "completed/completed", "completed/completed", "completed/completed", "completed/completed", "completed/completed", "done", "terminal", "completed/completed"],
  cancel: ["cancelled/cancelled", "cancelled/cancelled", "cancelled/cancelled", "cancelled/cancelled", "cancelled/cancelled", "cancelled/cancelled", "terminal", "done", "cancelled/cancelled"]
};
const DUE = "2027-01-02T10:00:00.000Z";
const OTHER = "2027-01-03T10:00:00.000Z";

const render = (command: Command, state: CommitmentState, params: { due_at?: string; until?: string }): string => {
  const decision = decide(command, { state, due_at: DUE, snoozed_until: state === "snoozed" ? DUE : null }, params);
  if (decision.kind === "apply") return `${decision.to}/${decision.event_type}`;
  if (decision.kind === "already_done") return "done";
  return decision.code === "commitment_terminal" ? "terminal" : "illegal";
};

describe("avgjørelsen per kommando og tilstand", () => {
  it("hele tabellen 8 x 9 (nytt forfall og ny utsettelsestid)", () => {
    for (const [command, row] of Object.entries(EXPECTED) as Array<[Command, string[]]>) {
      expect(NINE.map((state) => render(command, state, { due_at: OTHER, until: OTHER })), command).toEqual(row);
    }
  });

  it("samme forfall eller samme utsettelsestid er allerede gjort; en ny tid er en ny hendelse", () => {
    expect(render("schedule", "scheduled", { due_at: DUE })).toBe("done");
    expect(render("schedule", "snoozed", { due_at: DUE })).toBe("scheduled/rescheduled");
    expect(render("snooze", "snoozed", { until: DUE })).toBe("done");
    expect(render("snooze", "snoozed", { until: OTHER })).toBe("snoozed/snoozed");
    expect(render("snooze", "delivered", { until: DUE })).toBe("snoozed/snoozed");
  });

  it("egenskap: hver anvendelse er en lovlig trippel fra tilstanden den kommer fra", () => {
    for (const command of Object.keys(EXPECTED) as Command[]) {
      for (const state of NINE) {
        for (const params of [{}, { due_at: DUE, until: DUE }, { due_at: OTHER, until: OTHER }]) {
          const decision = decide(command, { state, due_at: DUE, snoozed_until: state === "snoozed" ? DUE : null }, params);
          if (decision.kind === "apply") expect(isAllowedTransition(state, decision.to, decision.event_type), `${command} ${state}`).toBe(true);
        }
      }
    }
  });

  it("hvem som får gi hvilken kommando: leveringsmerker er motorens, bekreftelse og utsettelse eierens", () => {
    const expected: Record<CommitmentCommand, string[]> = {
      create: ["owner", "system", "source_sync"],
      schedule: ["owner", "system", "source_sync"],
      mark_triggered: ["system"],
      mark_delivered: ["system"],
      mark_failed: ["system"],
      acknowledge: ["owner"],
      snooze: ["owner"],
      complete: ["owner", "source_sync"],
      cancel: ["owner", "source_sync"]
    };
    expect(Object.keys(COMMAND_ACTORS).sort()).toEqual(Object.keys(expected).sort());
    for (const command of Object.keys(expected) as CommitmentCommand[]) expect([...COMMAND_ACTORS[command]], command).toEqual(expected[command]);
    expect([...COMMITMENT_ACTOR_KINDS]).toEqual(["owner", "system", "source_sync"]);
  });
});

describe("inndata og kontekst (streng validering)", () => {
  const create = { idempotency_key: "k-1", channel: "web", memory_space_id: "business", kind: "commitment", title: "Ring tilbake" };

  it("tittel 1..300 og ikke bare blanke; ukjente felter (som actor_kind) avvises", () => {
    expect(CreateCommitmentSchema.safeParse(create).success).toBe(true);
    for (const title of ["", "   ", "x".repeat(301)]) expect(CreateCommitmentSchema.safeParse({ ...create, title }).success, JSON.stringify(title.length)).toBe(false);
    expect(CreateCommitmentSchema.safeParse({ ...create, title: "x".repeat(300) }).success).toBe(true);
    expect(CreateCommitmentSchema.safeParse({ ...create, actor_kind: "owner" }).success).toBe(false);
    expect(ItemCommandSchema.safeParse({ idempotency_key: "k", channel: "web", commitment_id: SYSTEM_COMMITMENT_IDS.commitmentId(), actor_kind: "system" }).success).toBe(false);
  });

  it("konfidens 0..1, nøkkel og id med lukket form, tidspunkt med sone", () => {
    for (const confidence of [-0.01, 1.01, Number.NaN]) expect(CreateCommitmentSchema.safeParse({ ...create, confidence }).success, String(confidence)).toBe(false);
    for (const confidence of [0, 1]) expect(CreateCommitmentSchema.safeParse({ ...create, confidence }).success).toBe(true);
    for (const idempotency_key of ["", " k", "a b", "a@b.test", "x".repeat(201)]) expect(CreateCommitmentSchema.safeParse({ ...create, idempotency_key }).success, idempotency_key.slice(0, 12)).toBe(false);
    const id = SYSTEM_COMMITMENT_IDS.commitmentId();
    const snooze = { idempotency_key: "s", channel: "watch", commitment_id: id, until: "2027-01-02T10:00:00+01:00" };
    expect(SnoozeCommandSchema.safeParse(snooze).success).toBe(true);
    expect(SnoozeCommandSchema.safeParse({ ...snooze, until: "2027-01-02 10:00" }).success).toBe(false);
    expect(SnoozeCommandSchema.safeParse({ ...snooze, commitment_id: "cmt_nope" }).success).toBe(false);
    expect(SnoozeCommandSchema.safeParse({ ...snooze, channel: "email" }).success).toBe(false);
  });

  it("listeavgrensning 1..200 med 100 som standard", () => {
    expect(ListOpenSchema.parse({}).limit).toBe(100);
    for (const limit of [0, 201, 1.5]) expect(ListOpenSchema.safeParse({ limit }).success).toBe(false);
    expect(ListOpenSchema.safeParse({ limit: 200 }).success).toBe(true);
  });

  it("konteksten krever person for eieren og holder helserommet alene", () => {
    const owner = { tenant_id: "t-1", memory_spaces: ["business"], actor_kind: "owner", actor_person_id: "p-1" };
    expect(CommitmentContextSchema.safeParse(owner).success).toBe(true);
    expect(CommitmentContextSchema.safeParse({ tenant_id: "t-1", memory_spaces: ["business"], actor_kind: "owner" }).success).toBe(false);
    expect(CommitmentContextSchema.safeParse({ tenant_id: "t-1", memory_spaces: ["business"], actor_kind: "system" }).success).toBe(true);
    expect(CommitmentContextSchema.safeParse({ ...owner, memory_spaces: [] }).success).toBe(false);
    expect(CommitmentContextSchema.safeParse({ ...owner, memory_spaces: ["health", "business"] }).success).toBe(false);
    expect(CommitmentContextSchema.safeParse({ ...owner, memory_spaces: ["health"] }).success).toBe(true);
    expect(CommitmentContextSchema.safeParse({ ...owner, tenant_id: "" }).success).toBe(false);
  });

  it("genererte id-er har formen databasen krever og gjentas ikke", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const commitment = SYSTEM_COMMITMENT_IDS.commitmentId();
      expect(commitment).toMatch(COMMITMENT_ID_FORMAT);
      expect(SYSTEM_COMMITMENT_IDS.eventId()).toMatch(COMMITMENT_EVENT_ID_FORMAT);
      ids.add(commitment);
    }
    expect(ids.size).toBe(2000);
  });
});

describe("avbildningen til læringshendelsene (låst tabell)", () => {
  it("lukkingsstatus for alle ni tilstander og lukkegrunner", () => {
    expect(NINE.map((state) => closureStateFor(state, state === "cancelled" ? "owner_cancelled" : state === "completed" ? "owner_completed" : null))).toEqual([
      "open", "open", "open", "open", "open", "delayed", "closed", "ignored", "open"
    ]);
    expect(closureStateFor("cancelled", "wrongly_created")).toBe("wrongly_created");
    expect(closureStateFor("cancelled", "duplicate")).toBe("wrongly_created");
    expect(closureStateFor("cancelled", "source_dismissed")).toBe("ignored");
  });

  it("hver verdi avbildningen kan gi er lov i produsentskjemaet (lukket: kun terminale tilstander; savnet påminnelse: kun åpne)", () => {
    for (const state of NINE) {
      for (const reason of [null, ...COMMITMENT_CLOSED_REASONS.completed, ...COMMITMENT_CLOSED_REASONS.cancelled]) {
        for (const delivery of new Set([...Object.values(DELIVERY_STATE_BY_STATE), ...Object.values(DELIVERY_STATE_BY_OUTCOME)])) {
          const type = state === "completed" || state === "cancelled" ? "CommitmentClosed" : "ReminderMissed";
          const payload = { commitment_ref: SYSTEM_COMMITMENT_IDS.commitmentId(), delivery_state: delivery, closure_state: closureStateFor(state, reason), source_ref: "commitment:x" };
          expect(EVENT_TYPE_REGISTRY.validatePayload(type, "1.0.0", payload).ok, JSON.stringify([state, reason, delivery])).toBe(true);
        }
      }
    }
    for (const kind of COMMITMENT_SOURCE_KINDS) {
      const payload = { commitment_ref: SYSTEM_COMMITMENT_IDS.commitmentId(), delivery_state: "unknown", closure_state: "closed", source_ref: `${kind}:src-1` };
      expect(EVENT_TYPE_REGISTRY.validatePayload("CommitmentClosed", "1.0.0", payload).ok, kind).toBe(true);
    }
  });

  it("leveringsstatus: kun et levert/bekreftet utgangspunkt er `delivered`, feil er `not_delivered`, ellers `unknown`", () => {
    expect(NINE.map((state) => DELIVERY_STATE_BY_STATE[state])).toEqual(["unknown", "unknown", "unknown", "delivered", "delivered", "unknown", "unknown", "unknown", "not_delivered"]);
    expect([...COMMITMENT_DELIVERY_OUTCOMES].map((o) => DELIVERY_STATE_BY_OUTCOME[o])).toEqual(["unknown", "delivered", "not_delivered", "unknown", "not_delivered", "not_delivered", "not_delivered"]);
  });
});
