import { describe, expect, it, vi } from "vitest";
import type { IdentityContext, JobContract, JsonValue } from "@jarvis/contracts";
import { TaskService } from "@jarvis/tasks";

/**
 * WP-SECFIX6 (R9, R10): `TaskService` avviser en delegert identitet ved innsending/opprettelse, og `get` leser kun egne jobber (eieren leser alle i egen tenant). Ingen DB: pool, kø og policy er spioner,
 * så «ikke kalt» betyr at ingenting ble køet, og identiteten bygges her i testen (aldri hentet fra en rute).
 */
const TENANT = "tenant-sf6-tasks";
const OWNER = "person-sf6-task-owner";
const MEMBER = "person-sf6-task-member";
const OTHER = "person-sf6-task-other";

const identity = (person: string, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: TENANT, memory_space_id: "personal", session_id: `sess-${person}`, device_id: "dev-sf6", channel: "web", auth_strength: "signed", ...extra
});
const delegated = (person: string): IdentityContext => identity(person, { delegation_id: "dlg-sf6-0001" });

const contractFor = (person: string): JobContract => ({
  task_id: `task-sf6-${person}`, owner_person_id: person, tenant_id: TENANT, goal: "mål", acceptance_criteria: ["ok"],
  input: { data: {}, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [],
  agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
});

function rig(opts: { owners?: Record<string, string>; withOwnerOf?: boolean; isOwner?: (identity: IdentityContext) => boolean } = {}) {
  const sql: string[] = [];
  const run = async (text: unknown) => { sql.push(String(text)); return { rows: [], rowCount: 0 }; };
  const client = { query: vi.fn(run), release: vi.fn() };
  const pool = { connect: vi.fn(async () => client), query: vi.fn(run) };
  const owners = opts.owners ?? {};
  const view = (id: string) => ({ task_id: id, goal: "mål", status: "completed" as const, result: { svar: "ok" }, cancel_requested: false, attempts: 1, last_error: null });
  const queue = {
    enqueue: vi.fn(async () => undefined),
    get: vi.fn(async (_tenant: string, id: string) => (id in owners ? view(id) : null)),
    ...(opts.withOwnerOf === false ? {} : { ownerOf: vi.fn(async (_tenant: string, id: string) => owners[id] ?? null) })
  };
  const policy = { authorize: vi.fn(async () => ({ decision: "ALLOW" as const, reason: "ok" })) };
  const service = new TaskService(pool as never, queue as never, policy as never, opts.isOwner ? { mayReadAllTasks: opts.isOwner } : {});
  return { service, queue, policy, sql };
}

describe("R9: en delegert identitet kan ikke opprette eller sende inn jobber", () => {
  it("create avviser en delegert identitet uten å spørre policyen eller legge noe i køen", async () => {
    const { service, queue, policy } = rig();
    expect(await service.create(delegated(OWNER), "et mål")).toEqual({ ok: false, reason: "delegated_submit_denied" });
    expect(policy.authorize).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("submit avviser en delegert identitet også med en gyldig kontrakt, og ingenting køes", async () => {
    const { service, queue, policy } = rig();
    expect(await service.submit(delegated(OWNER), contractFor(OWNER))).toEqual({ ok: false, reason: "delegated_submit_denied" });
    expect(policy.authorize).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("samme kall uten delegasjon går gjennom (kontroll)", async () => {
    const { service, queue } = rig();
    expect((await service.submit(identity(OWNER), contractFor(OWNER))).ok).toBe(true);
    expect((await service.create(identity(OWNER), "et mål")).ok).toBe(true);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
  });
});

describe("R10: get leser kun egne jobber, og eieren leser alle i egen tenant", () => {
  const owners = { "task-own": MEMBER, "task-foreign": OTHER };

  it("en person leser sin egen jobb", async () => {
    const { service } = rig({ owners });
    const result = await service.get(identity(MEMBER), "task-own");
    expect(result.ok).toBe(true);
  });

  it("en annen persons jobb gir samme svar som en jobb som ikke finnes (ingen måte å spørre om eksistens)", async () => {
    const { service } = rig({ owners });
    const foreign = await service.get(identity(MEMBER), "task-foreign");
    const missing = await service.get(identity(MEMBER), "task-finnes-ikke");
    expect(foreign).toEqual({ ok: false, reason: "task_not_found" });
    expect(missing).toEqual(foreign);
  });

  it("eieren (porten svarer ja) leser en annen persons jobb i egen tenant", async () => {
    const { service } = rig({ owners, isOwner: (who) => who.person_id === OWNER && who.delegation_id === undefined });
    expect((await service.get(identity(OWNER), "task-foreign")).ok).toBe(true);
    expect((await service.get(identity(MEMBER), "task-foreign")).ok).toBe(false);
  });

  it("en delegert eieridentitet leser ikke andres jobber når porten nekter den", async () => {
    const { service } = rig({ owners, isOwner: (who) => who.person_id === OWNER && who.delegation_id === undefined });
    expect(await service.get(delegated(OWNER), "task-foreign")).toEqual({ ok: false, reason: "task_not_found" });
  });

  it("uten eierport er det kun egne jobber som leses, også for en person som ellers er eieren", async () => {
    const { service } = rig({ owners });
    expect((await service.get(identity(OWNER), "task-foreign")).ok).toBe(false);
  });

  it("en kø som ikke kan oppgi eieren, feiler lukket for alle utenom eieren", async () => {
    const { service } = rig({ owners, withOwnerOf: false, isOwner: (who) => who.person_id === OWNER });
    expect(await service.get(identity(MEMBER), "task-own")).toEqual({ ok: false, reason: "task_not_found" });
    expect((await service.get(identity(OWNER), "task-own")).ok).toBe(true);
  });

  it("kun et svar som er nøyaktig `true` åpner for andres jobber: en sannhetsverdi som ikke er `true` er «nei», og en port som kaster er «nei»", async () => {
    const answers: unknown[] = [1, "true", "yes", {}, [true], 1n, undefined, null, false, 0, ""];
    for (const answer of answers) {
      const { service } = rig({ owners, isOwner: (() => answer) as never });
      const label = `${typeof answer}:${String(answer)}`;
      expect(await service.get(identity(OWNER), "task-foreign"), label).toEqual({ ok: false, reason: "task_not_found" });
    }
    const throwing = rig({ owners, isOwner: () => { throw new Error("eierporten er nede"); } });
    expect(await throwing.service.get(identity(OWNER), "task-foreign")).toEqual({ ok: false, reason: "task_not_found" });
    expect((await throwing.service.get(identity(MEMBER), "task-own")).ok, "en port som kaster stenger ikke for egne jobber").toBe(true);
    // kontroll: samme oppsett med nøyaktig `true` åpner
    const open = rig({ owners, isOwner: () => true });
    expect((await open.service.get(identity(OWNER), "task-foreign")).ok).toBe(true);
  });

  it("policyavslaget kommer før noe leses", async () => {
    const { service, queue, policy } = rig({ owners });
    policy.authorize.mockResolvedValueOnce({ decision: "DENY" as never, reason: "action_not_permitted" });
    expect(await service.get(identity(MEMBER), "task-own")).toEqual({ ok: false, reason: "action_not_permitted" });
    expect(queue.get).not.toHaveBeenCalled();
  });
});

/**
 * R4 (verktøyjobb): kjøretiden (`apps/api/src/executive.ts`) slår verktøyløkka på for enhver SANN `tools`-verdi. `TaskService.submit` leser `tools` likt (sannhetsverdi), så enhver sann verdi er en verktøyjobb som MÅ ha en
 * eksplisitt allowlist og en ikke-ubetrodd kontrakt; usanne verdier og utelatt `tools` er ikke en verktøyjobb. Samme verdisett gjennom alle tre lag står i `apps/api/test/secfix6-tools-predicate.test.ts`.
 */
describe("R4: `tools` leses som sannhetsverdi (likt kjøretiden), ikke bare som boolsken true", () => {
  const TRUTHY: readonly unknown[] = [true, 1, "true", "yes", {}, [1]];
  const NOT_ENABLED: readonly unknown[] = [false, 0, "", null];
  const toolsContract = (person: string, value: unknown, over: Partial<JobContract> = {}): JobContract => {
    const base = contractFor(person);
    return { ...base, input: { ...base.input, data: { prompt: "p", tools: value as JsonValue } }, ...over };
  };

  it("enhver sann `tools`-verdi uten allowlist avvises med job_tools_require_allowlist, før policyen og uten at noe køes", async () => {
    for (const value of TRUTHY) {
      const { service, queue, policy } = rig();
      expect(await service.submit(identity(OWNER), toolsContract(OWNER, value)), `tools=${JSON.stringify(value)}`).toEqual({ ok: false, reason: "job_tools_require_allowlist" });
      expect(policy.authorize, `tools=${JSON.stringify(value)}`).not.toHaveBeenCalled();
      expect(queue.enqueue, `tools=${JSON.stringify(value)}`).not.toHaveBeenCalled();
    }
  });

  it("enhver sann `tools`-verdi på en ubetrodd kontrakt (selv med allowlist) avvises med job_tools_untrusted_contract, og ingenting køes", async () => {
    for (const value of TRUTHY) {
      const { service, queue } = rig();
      const untrusted = toolsContract(OWNER, value, { allowed_tools: ["calendar.read_events"] });
      untrusted.input = { ...untrusted.input, trust_level: "untrusted" };
      expect(await service.submit(identity(OWNER), untrusted), `tools=${JSON.stringify(value)}`).toEqual({ ok: false, reason: "job_tools_untrusted_contract" });
      expect(queue.enqueue, `tools=${JSON.stringify(value)}`).not.toHaveBeenCalled();
    }
  });

  it("en usann `tools`-verdi (false, 0, tom tekst, null) og utelatt `tools` er ikke en verktøyjobb: samme kontrakt uten allowlist køes", async () => {
    for (const value of NOT_ENABLED) {
      const { service, queue } = rig();
      expect((await service.submit(identity(OWNER), toolsContract(OWNER, value))).ok, `tools=${JSON.stringify(value)}`).toBe(true);
      expect(queue.enqueue, `tools=${JSON.stringify(value)}`).toHaveBeenCalledTimes(1);
    }
    const { service, queue } = rig();
    const omitted = contractFor(OWNER);
    omitted.input = { ...omitted.input, data: { prompt: "p" } };
    expect((await service.submit(identity(OWNER), omitted)).ok).toBe(true);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it("kontroll: en sann `tools`-verdi med allowlist på en ikke-ubetrodd kontrakt køes (avvisningen gjelder kun manglende allowlist og ubetrodd innhold)", async () => {
    for (const value of TRUTHY) {
      const { service, queue } = rig();
      expect((await service.submit(identity(OWNER), toolsContract(OWNER, value, { allowed_tools: ["calendar.read_events"] }))).ok, `tools=${JSON.stringify(value)}`).toBe(true);
      expect(queue.enqueue, `tools=${JSON.stringify(value)}`).toHaveBeenCalledTimes(1);
    }
  });
});
