import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { productionDefinitions } from "./support/production-registry.ts";
import { SF6_OWNER_PERSON, SF6_OWNER_TENANT, startRig, type Rig } from "./support/secfix6-harness.ts";

/**
 * WP-SECFIX6 (R3, R4, R5, R7): eldre grant-ruter krever det søsterrutene for samme effekt krever (eier, step-up). Alle tester kjører den EKTE `createApiServer`
 * med fake grant-/identitetsoppslag (se `support/secfix6-harness.ts`) og spioner på tjenestene bak rutene: «ikke kalt» betyr at ingenting ble skrevet eller køet.
 */
const rigs: Rig[] = [];
afterAll(async () => { for (const r of rigs) await r.close(); });
const track = async (extra: Record<string, unknown>): Promise<Rig> => { const r = await startRig(extra); rigs.push(r); return r; };

/** En tilkobling som bare noterer hvilke SQL-setninger som forsøkes (alle svarer tomt), slik at en test kan si hvilke tabeller en rute rørte. */
const poolSpy = () => {
  const sql: string[] = [];
  const run = async (text: unknown): Promise<{ rows: never[]; rowCount: number }> => { sql.push(String(text)); return { rows: [], rowCount: 0 }; };
  const client = { query: vi.fn(run), release: vi.fn() };
  return { sql, connect: vi.fn(async () => client), query: vi.fn(run) };
};
const touchedRecoveryTables = (sql: readonly string[]): boolean => sql.some((text) => /infra_recovery_actions|infra_executions/.test(text));

describe("R3: /infra/resume krever step-up (pause og degrade er risikoreduserende og uendret)", () => {
  const infraGate = {
    pauseDurable: vi.fn(async () => undefined), degradeDurable: vi.fn(async () => undefined), resumeDurable: vi.fn(async () => undefined),
    statusDurable: vi.fn(async () => ({ state: { mode: "normal" } }))
  };
  let rig: Rig;
  beforeEach(async () => {
    for (const fn of Object.values(infraGate)) fn.mockClear();
    rig ??= await track({ incidents: { service: {}, deployments: {}, gateway: {}, infraGate, pool: poolSpy() } });
  });

  it("en eier-økt uten enhetssignatur får 403 step_up_required og pausen oppheves ikke", async () => {
    const r = await rig.post("/infra/resume", { grant_token: "owner-active" });
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("step_up_required");
    expect(infraGate.resumeDurable).not.toHaveBeenCalled();
  });

  it("en signert eier-økt fra en eier-kanal opphever pausen", async () => {
    const r = await rig.post("/infra/resume", { grant_token: "owner-signed" });
    expect(r.status).toBe(200);
    expect(infraGate.resumeDurable).toHaveBeenCalledWith(SF6_OWNER_PERSON);
  });

  it("en signert økt fra tale (ikke en eier-kanal) får 403 step_up_required", async () => {
    const r = await rig.post("/infra/resume", { grant_token: "owner-voice" });
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("step_up_required");
    expect(infraGate.resumeDurable).not.toHaveBeenCalled();
  });

  it("pause og degrade krever fortsatt ikke step-up (de reduserer risiko)", async () => {
    expect((await rig.post("/infra/pause", { grant_token: "owner-active", reason: "test" })).status).toBe(200);
    expect((await rig.post("/infra/degrade", { grant_token: "owner-active", reason: "test" })).status).toBe(200);
    expect(infraGate.pauseDurable).toHaveBeenCalledTimes(1);
    expect(infraGate.degradeDurable).toHaveBeenCalledTimes(1);
  });
});

describe("R4: /tasks/submit krever eier og step-up for kontrakter som kan gi ekstern effekt", () => {
  const submit = vi.fn(async (_identity: unknown, contract: { task_id: string }) => ({ ok: true as const, value: { task_id: contract.task_id } }));
  const defs = [
    { tool_id: "memory", action: "search", capability_class: "A" },
    { tool_id: "github", action: "list_branches", capability_class: "A" },
    { tool_id: "github", action: "create_pr", capability_class: "C" },
    { tool_id: "email", action: "send", capability_class: "D" }
  ];
  let rig: Rig;
  let rigNoGateway: Rig;
  beforeEach(async () => {
    submit.mockClear();
    rig ??= await track({ tasks: { submit }, executive: { gateway: { list: () => defs, get: () => undefined } } });
    rigNoGateway ??= await track({ tasks: { submit } });
  });

  const contract = (owner: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    task_id: `task-sf6-${Math.random().toString(36).slice(2, 10)}`, owner_person_id: owner, tenant_id: SF6_OWNER_TENANT, goal: "mål",
    acceptance_criteria: ["ok"], input: { data: {}, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1, ...over
  });
  const coding = (owner: string): Record<string, unknown> => contract(owner, { agent_profile: "coding", input: { data: { repo_url: "https://github.com/example/repo" }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"] });
  const tools = (owner: string, allowed: string[]): Record<string, unknown> => contract(owner, { input: { data: { tools: true, prompt: "p" }, trust_level: "internal", provenance: "test" }, allowed_tools: allowed });

  it("en kodekontrakt fra en eier-økt uten enhetssignatur får 403 step_up_required og køes ikke", async () => {
    const r = await rig.post("/tasks/submit", { grant_token: "owner-active", contract: coding(SF6_OWNER_PERSON) });
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("step_up_required");
    expect(submit).not.toHaveBeenCalled();
  });

  it("en kodekontrakt fra en annen person i eierens tenant får 403 owner_required og køes ikke", async () => {
    const r = await rig.post("/tasks/submit", { grant_token: "member-signed", contract: coding("person-sf6-member") });
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("owner_required");
    expect(submit).not.toHaveBeenCalled();
  });

  it("en kodekontrakt fra en signert eier-økt køes som før", async () => {
    const r = await rig.post("/tasks/submit", { grant_token: "owner-signed", contract: coding(SF6_OWNER_PERSON) });
    expect(r.status).toBe(200);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("en verktøykontrakt med et skrivende verktøy krever eier og step-up", async () => {
    for (const allowed of [["github"], ["github.create_pr"], ["email"], ["email.send"]]) {
      const denied = await rig.post("/tasks/submit", { grant_token: "member-signed", contract: tools("person-sf6-member", allowed) });
      expect(denied.status, allowed.join()).toBe(403);
      expect(denied.body["error"], allowed.join()).toBe("owner_required");
      const weak = await rig.post("/tasks/submit", { grant_token: "owner-active", contract: tools(SF6_OWNER_PERSON, allowed) });
      expect(weak.status, allowed.join()).toBe(403);
      expect(weak.body["error"], allowed.join()).toBe("step_up_required");
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it("en verktøykontrakt med et ukjent verktøy, eller uten verktøyregister, behandles som skrivende (feiler lukket)", async () => {
    const unknownTool = await rig.post("/tasks/submit", { grant_token: "member-signed", contract: tools("person-sf6-member", ["ukjent_verktoy"]) });
    expect(unknownTool.status).toBe(403);
    expect(unknownTool.body["error"]).toBe("owner_required");
    const noRegistry = await rigNoGateway.post("/tasks/submit", { grant_token: "member-signed", contract: tools("person-sf6-member", ["memory.search"]) });
    expect(noRegistry.status).toBe(403);
    expect(noRegistry.body["error"]).toBe("owner_required");
    expect(submit).not.toHaveBeenCalled();
  });

  it("rene analysekontrakter og verktøykontrakter med kun lesing beholder dagens krav (grant)", async () => {
    const analysis = await rig.post("/tasks/submit", { grant_token: "member-active", contract: contract("person-sf6-member") });
    expect(analysis.status).toBe(200);
    const readOnly = await rig.post("/tasks/submit", { grant_token: "member-active", contract: tools("person-sf6-member", ["memory.search", "github.list_branches"]) });
    expect(readOnly.status).toBe(200);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  // Kjøretiden (`executive.ts`) slår verktøyløkka PÅ for enhver sann `tools`-verdi, ikke bare boolsken `true`. Porten leser derfor `tools` som sannhetsverdi, likt kjøretiden: en sann, ikke-boolsk verdi gir NØYAKTIG samme port som
  // `true`, og en usann verdi (eller utelatt `tools`) gir ingen port. «Ingenting køes» betyr at spionen `submit` ikke er kalt (ingen rad i `tasks`).
  const TRUTHY_NON_BOOLEAN: readonly unknown[] = [1, "true", "yes", {}, [1]];
  const NOT_ENABLED: readonly unknown[] = [false, 0, "", null];
  const toolsValued = (owner: string, allowed: string[], value: unknown): Record<string, unknown> =>
    contract(owner, { input: { data: { tools: value, prompt: "p" }, trust_level: "internal", provenance: "test" }, allowed_tools: allowed });
  const verdict = (r: { status: number; body: Record<string, unknown> }): { status: number; error: unknown } => ({ status: r.status, error: r.body["error"] });

  it("en sann, ikke-boolsk `tools`-verdi med et skrivende eller uverifiserbart verktøy gir samme port som `true`: medlem owner_required, eier med svak økt step_up_required, ingenting køes", async () => {
    for (const allowed of [["github.create_pr"], ["ukjent_verktoy"]]) {
      const control = {
        member: verdict(await rig.post("/tasks/submit", { grant_token: "member-signed", contract: toolsValued("person-sf6-member", allowed, true) })),
        weakOwner: verdict(await rig.post("/tasks/submit", { grant_token: "owner-active", contract: toolsValued(SF6_OWNER_PERSON, allowed, true) }))
      };
      expect(control, allowed.join()).toEqual({ member: { status: 403, error: "owner_required" }, weakOwner: { status: 403, error: "step_up_required" } });
      for (const value of TRUTHY_NON_BOOLEAN) {
        const label = `${allowed.join()} / tools=${JSON.stringify(value)}`;
        const member = verdict(await rig.post("/tasks/submit", { grant_token: "member-signed", contract: toolsValued("person-sf6-member", allowed, value) }));
        const weakOwner = verdict(await rig.post("/tasks/submit", { grant_token: "owner-active", contract: toolsValued(SF6_OWNER_PERSON, allowed, value) }));
        expect(member, label).toEqual(control.member);
        expect(weakOwner, label).toEqual(control.weakOwner);
      }
    }
    expect(submit).not.toHaveBeenCalled();
  });

  it("porten er en port, ikke en sperre: en signert eier-økt får samme kontrakt køet for hver sann `tools`-verdi", async () => {
    for (const value of [true, ...TRUTHY_NON_BOOLEAN]) {
      const r = await rig.post("/tasks/submit", { grant_token: "owner-signed", contract: toolsValued(SF6_OWNER_PERSON, ["github.create_pr"], value) });
      expect(r.status, JSON.stringify(value)).toBe(200);
    }
    expect(submit).toHaveBeenCalledTimes(1 + TRUTHY_NON_BOOLEAN.length);
  });

  it("en usann `tools`-verdi (false, 0, tom tekst, null) og utelatt `tools` er ikke en verktøyjobb: ingen eier- eller step-up-port, grant er nok", async () => {
    for (const value of NOT_ENABLED) {
      const r = await rig.post("/tasks/submit", { grant_token: "member-active", contract: toolsValued("person-sf6-member", ["github.create_pr"], value) });
      expect(r.status, `tools=${JSON.stringify(value)}`).toBe(200);
    }
    const omitted = await rig.post("/tasks/submit", { grant_token: "member-active", contract: contract("person-sf6-member", { input: { data: { prompt: "p" }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github.create_pr"] }) });
    expect(omitted.status).toBe(200);
    expect(submit).toHaveBeenCalledTimes(NOT_ENABLED.length + 1);
  });

  // Et verktøyregister som kaster, eller ikke gir en liste, kan ikke bevise at allowlisten er ren lesing: porten behandler det som skrivende (som et ukjent verktøy), også for en allowlist som ellers er ren lesing.
  // Kontrollen først: med et friskt register får samme kontrakt grant-kravet alene (200).
  it("et verktøyregister som kaster, eller ikke gir en liste, gir samme port som et ukjent verktøy: medlem owner_required, eier med svak økt step_up_required, ingenting køes", async () => {
    let listing: () => unknown = () => defs;
    const brokenRig = await track({ tasks: { submit }, executive: { gateway: { list: () => listing(), get: () => undefined } } });
    const readOnly = (owner: string): Record<string, unknown> => tools(owner, ["memory.search"]);
    expect((await brokenRig.post("/tasks/submit", { grant_token: "member-active", contract: readOnly("person-sf6-member") })).status, "kontroll: friskt register").toBe(200);
    expect(submit).toHaveBeenCalledTimes(1);
    submit.mockClear();
    const broken: Array<[string, () => unknown]> = [
      ["list() kaster", () => { throw new Error("register utilgjengelig"); }],
      ["undefined", () => undefined],
      ["null", () => null],
      ["tomt objekt", () => ({})],
      ["tekst", () => "memory.search"],
      ["objekt med en egen filter()", () => ({ filter: () => [] })]
    ];
    for (const [name, list] of broken) {
      listing = list;
      const member = await brokenRig.post("/tasks/submit", { grant_token: "member-signed", contract: readOnly("person-sf6-member") });
      expect({ status: member.status, error: member.body["error"] }, name).toEqual({ status: 403, error: "owner_required" });
      const weakOwner = await brokenRig.post("/tasks/submit", { grant_token: "owner-active", contract: readOnly(SF6_OWNER_PERSON) });
      expect({ status: weakOwner.status, error: weakOwner.body["error"] }, name).toEqual({ status: 403, error: "step_up_required" });
    }
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("R5: hendelsesjournalen utleder aktør og kilde fra hvem kalleren er", () => {
  const addEvidence = vi.fn(async (_t: string, _s: string, _id: string, input: Record<string, unknown>) => ({ evidence_id: "ev-1", ...input }));
  const createDiagnosis = vi.fn(async (_t: string, _s: string, _id: string, input: Record<string, unknown>) => ({ diagnosis_id: "dg-1", ...input }));
  const transition = vi.fn(async (_t: string, _s: string, id: string, to: string, _actor: Record<string, unknown>, _input: Record<string, unknown>) => ({ incident_id: id, status: to }));
  const pool = poolSpy();
  const gateway = {
    get: (tool: string) => (tool === "docker" ? { capability_class: "D", step_up_required: true } : undefined),
    execute: vi.fn(async () => ({ ok: false as const, reason: "not_available" }))
  };
  let rig: Rig;
  beforeEach(async () => {
    addEvidence.mockClear(); createDiagnosis.mockClear(); transition.mockClear(); pool.connect.mockClear(); pool.sql.length = 0;
    rig ??= await track({ incidents: { service: { addEvidence, transition }, deployments: {}, diagnosis: { createDiagnosis }, gateway, infraGate: {}, pool } });
  });

  const evidenceBody = (token: string): Record<string, unknown> => ({ grant_token: token, incident_id: "inc-1", source_type: "owner_observation", summary: "observert", observed_at: "2026-01-01T00:00:00.000Z" });
  const diagnosisBody = (token: string, source: string): Record<string, unknown> => ({ grant_token: token, incident_id: "inc-1", conclusion: "konklusjon", source });
  const transitionBody = (token: string): Record<string, unknown> => ({ grant_token: token, incident_id: "inc-1", action: "acknowledge", reason: "tar saken" });

  it("bevis fra en annen person enn eieren avvises, og ingenting skrives", async () => {
    const r = await rig.post("/incidents/evidence/add", evidenceBody("member-signed"));
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("owner_required");
    expect(addEvidence).not.toHaveBeenCalled();
  });

  it("bevis fra eieren lagres med aktøren utledet av eierporten", async () => {
    const r = await rig.post("/incidents/evidence/add", evidenceBody("owner-signed"));
    expect(r.status).toBe(200);
    expect(addEvidence).toHaveBeenCalledTimes(1);
    expect(addEvidence.mock.calls[0]?.[3]).toMatchObject({ asserted_by: "owner" });
  });

  it("en diagnose fra en annen person enn eieren avvises uansett oppgitt kilde, og ingenting skrives", async () => {
    for (const source of ["owner", "model_assisted"]) {
      const r = await rig.post("/incidents/diagnosis/create", diagnosisBody("member-signed", source));
      expect(r.status, source).toBe(403);
      expect(r.body["error"], source).toBe("owner_required");
    }
    expect(createDiagnosis).not.toHaveBeenCalled();
  });

  it("en diagnose fra eieren lagres, og en deterministisk kilde avvises som før", async () => {
    expect((await rig.post("/incidents/diagnosis/create", diagnosisBody("owner-signed", "owner"))).status).toBe(200);
    expect(createDiagnosis).toHaveBeenCalledTimes(1);
    const bad = await rig.post("/incidents/diagnosis/create", diagnosisBody("owner-signed", "deterministic"));
    expect(bad.status).toBe(400);
    expect(createDiagnosis).toHaveBeenCalledTimes(1);
  });

  it("aktøren kan aldri oppgis i kroppen: asserted_by og actor_kind avvises som ukjent felt på alle tre skriveveiene, også fra eieren, og ingenting skrives", async () => {
    const writes: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["/incidents/evidence/add", evidenceBody("owner-signed")],
      ["/incidents/diagnosis/create", diagnosisBody("owner-signed", "owner")],
      ["/incidents/transition", transitionBody("owner-signed")]
    ];
    for (const [path, body] of writes) {
      for (const field of ["asserted_by", "actor_kind"]) {
        for (const value of ["system", "owner"]) {
          const r = await rig.post(path, { ...body, [field]: value });
          expect({ path, field, value, status: r.status, error: r.body["error"], reason: r.body["reason"] })
            .toEqual({ path, field, value, status: 400, error: "malformed_request", reason: "unknown_field" });
        }
      }
    }
    expect(addEvidence).not.toHaveBeenCalled();
    expect(createDiagnosis).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });

  it("kontroll: uten det ukjente feltet når de samme kroppene tjenestene, og aktøren er alltid eieren fra grantet", async () => {
    expect((await rig.post("/incidents/evidence/add", evidenceBody("owner-signed"))).status).toBe(200);
    expect(addEvidence.mock.calls[0]?.[3]).toMatchObject({ asserted_by: "owner" });
    expect((await rig.post("/incidents/diagnosis/create", diagnosisBody("owner-signed", "owner"))).status).toBe(200);
    expect(createDiagnosis.mock.calls[0]?.[3]).not.toHaveProperty("asserted_by");
    const moved = await rig.post("/incidents/transition", transitionBody("owner-signed"));
    expect(moved.status).toBe(200);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(transition.mock.calls[0]?.[4]).toEqual({ kind: "owner", person_id: SF6_OWNER_PERSON });
  });

  it("en livssyklus-handling fra en annen person enn eieren avvises før tilstandsmaskinen røres (porten er ikke ny, men er nå låst av en test)", async () => {
    for (const token of ["member-signed", "elsewhere-signed"]) {
      const r = await rig.post("/incidents/transition", transitionBody(token));
      expect({ token, status: r.status, error: r.body["error"] }).toEqual({ token, status: 403, error: "owner_required" });
    }
    expect(transition).not.toHaveBeenCalled();
  });

  const recoveryBody = (token: string, tool: string): Record<string, unknown> => ({ grant_token: token, tool_id: tool, action: "stop_container", idempotency_key: "recovery-key-0001", parameters: { name: "svc" } });

  it("et gjenopprettingsforsøk fra en annen person enn eieren avvises før journalen røres (ingen rad)", async () => {
    const r = await rig.post("/infra/recovery/attempt", recoveryBody("member-signed", "docker"));
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("owner_required");
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
  });

  it("et docker-gjenopprettingsforsøk fra en eier-økt uten enhetssignatur får 403 step_up_required før journalen røres", async () => {
    const r = await rig.post("/infra/recovery/attempt", recoveryBody("owner-active", "docker"));
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("step_up_required");
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
  });

  it("et docker-gjenopprettingsforsøk fra en signert eier-økt når gjenopprettingen", async () => {
    await rig.post("/infra/recovery/attempt", recoveryBody("owner-signed", "docker"));
    expect(touchedRecoveryTables(pool.sql)).toBe(true);
  });

  it("en docker-mutasjon via kjørerutinen avvises for andre enn eieren og for en eier-økt uten enhetssignatur, før journalen røres", async () => {
    const body = (token: string): Record<string, unknown> => ({ grant_token: token, target: "svc", action: "stop_container", idempotency_key: "idem-0001" });
    const other = await rig.post("/infra/execution/mutate", body("member-signed"));
    expect(other.status).toBe(403);
    expect(other.body["error"]).toBe("owner_required");
    const weak = await rig.post("/infra/execution/mutate", body("owner-active"));
    expect(weak.status).toBe(403);
    expect(weak.body["error"]).toBe("step_up_required");
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
    await rig.post("/infra/execution/mutate", body("owner-signed"));
    expect(touchedRecoveryTables(pool.sql)).toBe(true);
  });
});

describe("R8a: gjenoppretting av en permanent branch-sletting krever step-up, hentet fra den ekte verktøydefinisjonen", () => {
  // Her er `gateway.get` de REELLE produksjonsdefinisjonene (ikke en test-dobbel som påstår at kravet finnes), så ruten bare kan kreve step-up når `github.delete_branch` selv bærer `step_up_required`.
  const definitions = new Map(productionDefinitions().map((d) => [`${d.tool_id}.${d.action}`, d]));
  const pool = poolSpy();
  const gateway = { get: (tool: string, action: string) => definitions.get(`${tool}.${action}`), execute: vi.fn(async () => ({ ok: false as const, reason: "not_available" })) };
  let rig: Rig;
  beforeEach(async () => {
    pool.connect.mockClear(); pool.sql.length = 0;
    rig ??= await track({ incidents: { service: {}, deployments: {}, gateway, infraGate: {}, pool } });
  });
  const recovery = (token: string, action: string): Record<string, unknown> =>
    ({ grant_token: token, tool_id: "github", action, idempotency_key: "recovery-key-gh-0001", parameters: { repo: "acme/app", branch: "feature-x" } });

  it("definisjonen er klasse D med step_up_required (kilden til kravet)", () => {
    const def = definitions.get("github.delete_branch");
    expect(def?.capability_class).toBe("D");
    expect(def?.step_up_required).toBe(true);
  });

  it("en eier-økt uten enhetssignatur får 403 step_up_required før journalen røres", async () => {
    const r = await rig.post("/infra/recovery/attempt", recovery("owner-active", "delete_branch"));
    expect({ status: r.status, error: r.body["error"] }).toEqual({ status: 403, error: "step_up_required" });
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
  });

  it("en eier-økt fra tale (signert, men ikke en eier-kanal) får 403 step_up_required før journalen røres", async () => {
    const r = await rig.post("/infra/recovery/attempt", recovery("owner-voice", "delete_branch"));
    expect({ status: r.status, error: r.body["error"] }).toEqual({ status: 403, error: "step_up_required" });
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
  });

  it("en annen person enn eieren får 403 owner_required før journalen røres", async () => {
    const r = await rig.post("/infra/recovery/attempt", recovery("member-signed", "delete_branch"));
    expect({ status: r.status, error: r.body["error"] }).toEqual({ status: 403, error: "owner_required" });
    expect(touchedRecoveryTables(pool.sql)).toBe(false);
  });

  it("en signert eier-økt fra en eier-kanal når gjenopprettingen", async () => {
    await rig.post("/infra/recovery/attempt", recovery("owner-signed", "delete_branch"));
    expect(touchedRecoveryTables(pool.sql)).toBe(true);
  });

  it("kontroll: en handling uten step-up-krav i definisjonen (github.create_branch, klasse B) stoppes ikke av step-up på ruten", async () => {
    expect(definitions.get("github.create_branch")?.step_up_required).not.toBe(true);
    await rig.post("/infra/recovery/attempt", recovery("owner-active", "create_branch"));
    expect(touchedRecoveryTables(pool.sql)).toBe(true);
  });
});

describe("R7: å tilbakekalle en IdP-kobling krever samme step-up som å opprette den", () => {
  const revokeLink = vi.fn(async () => ({ ok: true as const, link: { link_id: "lnk-12345678", status: "revoked" } }));
  const listForPerson = vi.fn(async () => ({ ok: true as const, links: [] }));
  const oidc = {
    login: { start: vi.fn(), complete: vi.fn() }, redirectUris: ["http://127.0.0.1/cb"], cookie: { name: "sf6", path: "/", secure: false }, issuer: "https://idp.invalid",
    links: { createLink: vi.fn(), revokeLink, listForPerson, auditMalformedRequest: vi.fn(async () => undefined) }
  };
  let rig: Rig;
  beforeEach(async () => {
    revokeLink.mockClear(); listForPerson.mockClear();
    rig ??= await track({ oidc });
  });
  const revoke = (token: string): Record<string, unknown> => ({ grant_token: token, action: "revoke", link_id: "lnk-12345678", reason: "mistet enhet", confirm: "REVOKE lnk-12345678" });

  it("en eier-økt uten enhetssignatur får 403 step_up_required og koblingen røres ikke", async () => {
    const r = await rig.post("/owner/identity-links", revoke("owner-active"));
    expect(r.status).toBe(403);
    expect(r.body["error"]).toBe("step_up_required");
    expect(revokeLink).not.toHaveBeenCalled();
  });

  it("en signert eier-økt tilbakekaller koblingen", async () => {
    const r = await rig.post("/owner/identity-links", revoke("owner-signed"));
    expect(r.status).toBe(200);
    expect(revokeLink).toHaveBeenCalledTimes(1);
  });

  it("en annen person enn eieren får fortsatt 403 owner_required, og liste virker uendret med en aktiv eier-økt", async () => {
    expect((await rig.post("/owner/identity-links", revoke("member-signed"))).body["error"]).toBe("owner_required");
    const listed = await rig.post("/owner/identity-links", { grant_token: "owner-active", action: "list", target_person: SF6_OWNER_PERSON });
    expect(listed.status).toBe(200);
    expect(listForPerson).toHaveBeenCalledTimes(1);
  });
});
