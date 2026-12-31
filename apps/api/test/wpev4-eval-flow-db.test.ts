import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DEFAULT_PRICING, MemoryTraceSink, ModelGateway, type PricingTable } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult } from "@jarvis/provider-adapters";
import { applyIdempotencyDecisions, ToolGateway } from "@jarvis/tool-gateway";
import { createApiServer, type ApiDeps } from "../src/server.ts";
import { evalLabWiringOrExit } from "../src/eval-lab-wiring.ts";
import { securityGatewayOptions } from "../src/security-gateway-wiring.ts";

/**
 * WP-EV4 FLYT (flagget PÅ): eierens HTTP-kall -> server -> ToolGateway -> PolicyGateway -> eval-tjenesten -> Postgres (app-rolle, RLS) -> ModelGateway -> falsk leverandør (ingen nettverkskall).
 * Beviser at kjeden virker fra eierens handling til rapport, blind A/B og merking, og at andre enn eieren, svake økter, bremsen og manglende budsjett stopper den.
 */
const T = "tenant-ev4-flow";
const T_OTHER = "tenant-ev4-other";
const OWNER = "person-ev4-owner";
const SECOND = "person-ev4-second";
/** Kjøringens sensitive oppgave: denne teksten skal aldri nå sky-leverandøren. */
const SENSITIVE_TEXT = "Intern marginliste for nettbutikken: hva er summen av 40 og 2?";

class Provider implements ModelProviderAdapter {
  readonly calls: ModelRequest[] = [];
  readonly model: string;
  onCall: (() => void) | undefined;
  constructor(readonly name: string) {
    this.model = `${name}-model`;
  }
  available(): boolean {
    return true;
  }
  async complete(request: ModelRequest): Promise<ModelResult> {
    this.calls.push(request);
    this.onCall?.();
    const prompt = String(request.messages.at(-1)?.content ?? "");
    const text = prompt.includes("2+2") ? "4" : prompt.includes("40 og 2") ? "42" : "et svar uten fasit";
    return { text, usage: { input_tokens: 40, output_tokens: 20 }, provider: this.name, model: request.model ?? this.model, finish_reason: "stop", latency_ms: 7 };
  }
  prompts(): string[] {
    return this.calls.map((c) => String(c.messages.at(-1)?.content ?? ""));
  }
}

const PRICING: PricingTable = {
  ...DEFAULT_PRICING,
  version: "test",
  rates: {
    ...DEFAULT_PRICING.rates,
    ollama: { input_per_1k_ore: 0, output_per_1k_ore: 0, pricing_mode: "LOCAL" },
    anthropic: { input_per_1k_ore: 100, output_per_1k_ore: 200, pricing_mode: "PAID" }
  }
};

type Grant = { person_id: string; tenant_id: string; channel: string; auth_strength: string; session_id: string; memory_space: string; device_id: string };
const grants = new Map<string, Grant>();
const grant = (over: Partial<Grant> = {}): Grant => ({ person_id: OWNER, tenant_id: T, channel: "web", auth_strength: "signed", session_id: "s-owner", memory_space: "business", device_id: "web-owner", ...over });
const OWNER_GATE = (identity: IdentityContext): boolean => identity.person_id === OWNER && identity.tenant_id === T && identity.delegation_id === undefined;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let url = "";
let urlOpenGate = "";
let urlDormant = "";
const closers: Array<() => Promise<void>> = [];
const local = new Provider("local_llm");
const cloud = new Provider("anthropic");
const killSwitch = new KillSwitch();
const brake = { on: false, unreadable: false, frozen: new Set<string>(), frozenAsked: [] as string[] };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev4f-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_ev4f LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_ev4f");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','EV4','business'), ('${T_OTHER}','EV4b','business');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner'), ('${SECOND}','Second');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}'), ('${OWNER}','${T_OTHER}'), ('${SECOND}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_ev4f", password: "pw2" });

  const models = new ModelGateway({
    pool: app,
    trace: new MemoryTraceSink(),
    providers: [local, cloud],
    pricing: PRICING,
    maxCallsPerMinute: 10_000,
    budget: { warn_ore: 100_000_000, approval_ore: 200_000_000, hard_limit_ore: 300_000_000, spend_approved: false }
  });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, authority: { owner_person_id: OWNER, owner_tenants: [T] } });
  const gateway = new ToolGateway(app, policy, { name: "test", get: async () => "intern-test-nokkel" }, undefined, undefined, securityGatewayOptions({ classD: {}, owner_person_id: OWNER, owner_tenants: [T] }));
  const wiring = evalLabWiringOrExit({ JARVIS_EV_EVAL_RUNS: "on" }, {
    pool: app,
    models,
    pricing: PRICING,
    owner: { person_id: OWNER, tenant_ids: [T] },
    braked: async () => {
      if (brake.unreadable) throw new Error("bremsen kan ikke leses");
      return brake.on;
    },
    frozen: async (toolId) => {
      brake.frozenAsked.push(toolId);
      return brake.frozen.has(toolId);
    }
  });
  for (const tool of applyIdempotencyDecisions(wiring.tools)) gateway.register(tool);

  grants.set("owner", grant());
  grants.set("owner-active", grant({ auth_strength: "active", channel: "api", session_id: "s-active" }));
  grants.set("owner-telegram", grant({ channel: "telegram", session_id: "s-tg" }));
  grants.set("owner-other-tenant", grant({ tenant_id: T_OTHER, session_id: "s-other" }));
  grants.set("second", grant({ person_id: SECOND, session_id: "s-second", device_id: "web-second" }));
  grants.set("delegate", grant({ session_id: "s-delegate" }));
  const deps = (over: Partial<ApiDeps>): ApiDeps =>
    ({
      grants: { verify: async (token: string) => (grants.has(token) ? { ok: true, grant: grants.get(token) } : { ok: false, reason: "grant_invalid" }) },
      identity: {
        resolveIdentity: async ({ memory_space, ...i }: Record<string, string>) => ({ ok: true, identity: { ...i, memory_space_id: memory_space, ...(i["session_id"] === "s-delegate" ? { delegation_id: "dlg-1" } : {}) } })
      },
      owner: { tenant_id: T, person_id: OWNER },
      ownerGate: OWNER_GATE,
      incidents: { pool: app },
      evalLab: { gateway },
      ...over
    }) as unknown as ApiDeps;
  const listen = async (serverDeps: ApiDeps): Promise<string> => {
    const server = createApiServer(serverDeps);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  url = await listen(deps({}));
  // En server med en for åpen eier-port: verktøyet (gateway og transport) må nekte selv.
  urlOpenGate = await listen(deps({ ownerGate: () => true }));
  urlDormant = await listen(deps({ evalLab: undefined } as unknown as Partial<ApiDeps>));
}, 240_000);

afterAll(async () => {
  for (const c of closers) await c();
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- testens svar-JSON er bevisst løst typet
type Json = Record<string, any>;
async function call(route: "query" | "mutate", action: string, parameters: Json = {}, token = "owner", base = url): Promise<{ status: number; body: Json; cache: string | null }> {
  const res = await fetch(`${base}/evals/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: token, action, parameters }) });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json, cache: res.headers.get("cache-control") };
}
async function ok(route: "query" | "mutate", action: string, parameters: Json = {}): Promise<Json> {
  const res = await call(route, action, parameters);
  expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body["data"] as Json;
}
const requestId = (): string => `req-${randomUUID()}`;
const resultCount = async (): Promise<number> => Number((await admin.query("SELECT count(*)::int AS n FROM eval_results")).rows[0].n);

describe("dormant og avvisninger", () => {
  it("uten `deps.evalLab` finnes ingen av rutene (404)", async () => {
    for (const route of ["query", "mutate"] as const) {
      const res = await call(route, route === "query" ? "list_tasks" : "set_budget", {}, "owner", urlDormant);
      expect(res.status, route).toBe(404);
    }
  });

  it("ukjent grant, delegat, annen person og annen tenant får ingenting, og svaret sier aldri hva som finnes", async () => {
    expect((await call("query", "list_tasks", {}, "ukjent")).body["error"]).toBe("identity_denied");
    for (const token of ["delegate", "second", "owner-other-tenant"]) {
      for (const [route, action] of [["query", "list_tasks"], ["mutate", "create_task"]] as const) {
        const res = await call(route, action, {}, token);
        expect([res.status, res.body["error"]], `${token} ${action}`).toEqual([403, "owner_required"]);
      }
    }
  });

  it("selv med en for åpen rute-port nekter gatewayen (owner_only) delegat, annen person og annen tenant", async () => {
    for (const token of ["delegate", "second", "owner-other-tenant"]) {
      const res = await call("query", "list_tasks", {}, token, urlOpenGate);
      expect([res.status, res.body["error"], res.body["reason"]], token).toEqual([403, "tool_denied", "owner_only"]);
    }
  });

  it("skriving krever signert eier-økt: `active`/api og Telegram får step_up_required, lesing virker", async () => {
    for (const token of ["owner-active", "owner-telegram"]) {
      const res = await call("mutate", "set_budget", { per_run_nok: 1, per_day_nok: 1 }, token);
      expect([res.status, res.body["error"]], token).toEqual([403, "step_up_required"]);
      expect((await call("query", "get_budget", {}, token)).status, token).toBe(200);
    }
    expect(await ok("query", "get_budget")).toMatchObject({ configured: false });
  });

  it("feil rute, ukjent handling, identitetsfelt og ugyldige parametre avvises uten å skrive", async () => {
    for (const [route, action] of [["query", "set_budget"], ["query", "run_suite"], ["mutate", "list_tasks"], ["mutate", "slett_alt"]] as const) {
      const res = await call(route, action);
      expect([res.status, res.body["reason"]], `${route} ${action}`).toEqual([400, "action_not_allowed"]);
    }
    const spoof = await fetch(`${url}/evals/mutate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "owner", action: "set_budget", parameters: {}, person_id: SECOND }) });
    expect(spoof.status).toBe(400);
    const invalid = await call("mutate", "create_task", { task_key: "x", category: "reasoning", prompt: "Hva er 2+2?", tenant_id: T_OTHER });
    expect(invalid.status).toBe(403);
    expect((await ok("query", "list_tasks"))["tasks"]).toEqual([]);
  });
});

describe("eierens flyt: oppgaver -> budsjett -> kjøring -> rapport -> blind A/B -> merking", () => {
  let cloudRun = "";
  let localRun = "";

  it("eieren legger inn oppgaver; uten oppgitt sensitivitet er oppgaven hemmelig og ikke sky-egnet", async () => {
    const math = await ok("mutate", "create_task", { task_key: "regn-enkelt", category: "reasoning", prompt: "Hva er 2+2? Svar kun med tallet.", checks: [{ kind: "number", value: 4 }], sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" });
    expect(math).toMatchObject({ suite_version: 1, cloud_eligible: true });
    const secret = await ok("mutate", "create_task", { task_key: "marg-intern", category: "business", prompt: SENSITIVE_TEXT, checks: [{ kind: "number", value: 42 }] });
    expect(secret).toMatchObject({ suite_version: 2, sensitivity: "SECRET_RESTRICTED", cloud_eligible: false });
    const free = await ok("mutate", "create_task", { task_key: "fri-tekst", category: "norwegian", prompt: "Skriv en hyggelig setning om norsk høst.", requires_human: true, sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" });
    expect(free).toMatchObject({ suite_version: 3 });
    const tasks = (await ok("query", "list_tasks"))["tasks"] as Json[];
    expect(tasks.map((t) => [t["task_key"], t["cloud_eligible"]])).toEqual([["regn-enkelt", true], ["marg-intern", false], ["fri-tekst", true]]);
  });

  it("en hemmelighet i en oppgave avvises (ingen ny versjon)", async () => {
    const secretLike = ["sk", "ant", "api03", "Q".repeat(12), "7".repeat(12), "z".repeat(16)].join("-");
    const res = await call("mutate", "create_task", { task_key: "lekk", category: "coding", prompt: `Bruk nøkkelen ${secretLike} i skriptet` });
    expect(res.status).toBe(403);
    expect(res.body["reason"]).toContain("secret_detected");
    expect((await ok("query", "list_tasks"))["suite_version"]).toBe(3);
  });

  it("uten budsjett kjøres ingen betalt modell, og ingenting sendes til sky-leverandøren", async () => {
    const res = await call("mutate", "run_suite", { request_id: requestId(), provider: "anthropic" });
    expect([res.status, res.body["reason"]]).toEqual([403, "tool_failed:budget_not_set"]);
    expect(cloud.calls).toHaveLength(0);
  });

  it("med budsjett kjøres sky-modellen mot de offentlige oppgavene; den sensitive oppgaven går aldri til skyen", async () => {
    expect(await ok("mutate", "set_budget", { per_run_nok: 50, per_day_nok: 100 })).toMatchObject({ configured: true, per_run_nok: 50, per_day_nok: 100 });
    const run = await ok("mutate", "run_suite", { request_id: requestId(), provider: "anthropic" });
    expect(run).toMatchObject({ status: "completed", locality: "cloud", paid: true, tasks_total: 3, tasks_done: 3 });
    expect(run["counts"]).toMatchObject({ pass: 1, needs_human: 1, skipped: 1 });
    expect(run["cost_nok"]).toBeGreaterThan(0);
    cloudRun = String(run["run_id"]);
    expect(cloud.prompts().sort()).toEqual(["Hva er 2+2? Svar kun med tallet.", "Skriv en hyggelig setning om norsk høst."]);
    expect(JSON.stringify(cloud.calls)).not.toContain("marginliste");
    expect((await ok("query", "get_budget"))["spent_today_nok"]).toBe(run["cost_nok"]);
  });

  it("den lokale modellen får også den sensitive oppgaven, uten kostnad", async () => {
    const run = await ok("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    expect(run).toMatchObject({ status: "completed", locality: "local", paid: false, cost_nok: 0 });
    expect(run["counts"]).toMatchObject({ pass: 2, needs_human: 1 });
    expect(local.prompts()).toContain(SENSITIVE_TEXT);
    localRun = String(run["run_id"]);
    expect(((await ok("query", "list_runs"))["runs"] as Json[]).map((r) => r["run_id"])).toContain(localRun);
  });

  it("samme request_id gir samme kjøring uten nye kall", async () => {
    const id = requestId();
    const first = await ok("mutate", "run_suite", { request_id: id, provider: "local_llm" });
    const calls = local.calls.length;
    const second = await ok("mutate", "run_suite", { request_id: id, provider: "local_llm" });
    expect(second["run_id"]).toBe(first["run_id"]);
    expect(local.calls).toHaveLength(calls);
  });

  it("budsjettet stopper en kjøring FØR kallet (delvis, ingen ny sky-forespørsel)", async () => {
    await ok("mutate", "set_budget", { per_run_nok: 0.01, per_day_nok: 100 });
    const calls = cloud.calls.length;
    const run = await ok("mutate", "run_suite", { request_id: requestId(), provider: "anthropic" });
    expect(run).toMatchObject({ status: "partial", stop_reason: "budget_run", cost_nok: 0 });
    expect(cloud.calls).toHaveLength(calls);
    await ok("mutate", "set_budget", { per_run_nok: 50, per_day_nok: 100 });
  });

  it("bremsen i en pågående kjøring stopper før neste modellkall, og frysen spørres for `eval_lab`", async () => {
    const calls = local.calls.length;
    local.onCall = () => {
      brake.on = true;
    };
    const run = await ok("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    local.onCall = undefined;
    brake.on = false;
    expect(run).toMatchObject({ status: "partial", stop_reason: "brake_active", tasks_done: 1 });
    expect(local.calls).toHaveLength(calls + 1);
    brake.frozen.add("eval_lab");
    const frozenRun = await ok("mutate", "continue_run", { run_id: run["run_id"] });
    brake.frozen.delete("eval_lab");
    expect(frozenRun).toMatchObject({ status: "partial", stop_reason: "brake_active", tasks_done: 1 });
    expect(local.calls).toHaveLength(calls + 1);
    expect(new Set(brake.frozenAsked)).toEqual(new Set(["eval_lab"]));
    // Kan bremsen ikke leses, kjøres det ikke (koblingen svelger aldri feilen).
    brake.unreadable = true;
    const blind = await ok("mutate", "continue_run", { run_id: run["run_id"] });
    brake.unreadable = false;
    expect(blind).toMatchObject({ status: "partial", stop_reason: "brake_active", tasks_done: 1 });
    expect(local.calls).toHaveLength(calls + 1);
    expect(await ok("mutate", "continue_run", { run_id: run["run_id"] })).toMatchObject({ status: "completed", tasks_done: 3 });
  });

  it("nødbremsen i gatewayen nekter både lesing og skriving, og ingen rad skrives", async () => {
    const before = await resultCount();
    killSwitch.activate("wpev4-test");
    try {
      for (const [route, action, parameters] of [["query", "list_runs", {}], ["mutate", "run_suite", { request_id: requestId(), provider: "local_llm" }]] as const) {
        const res = await call(route, action, parameters);
        expect([res.status, res.body["reason"]], action).toEqual([403, "kill_switch_active"]);
      }
    } finally {
      killSwitch.deactivate();
    }
    expect(await resultCount()).toBe(before);
  });

  it("blind A/B: svarene vises som X og Y uten opphav, dommen skrives én gang og avslører så hvem som var kandidaten", async () => {
    const opened = await ok("mutate", "open_comparison", { current_run_id: cloudRun, candidate_run_id: localRun, candidate_author: "agent" });
    const comparisonId = String(opened["comparison_id"]);
    const pairs = opened["pairs"] as Json[];
    expect(pairs.map((p) => p["task_key"]).sort()).toEqual(["fri-tekst", "regn-enkelt"]);
    for (const text of ["anthropic", "local_llm", cloudRun, localRun]) expect(JSON.stringify(opened)).not.toContain(text);
    const hidden = await ok("query", "get_report", { run_id: cloudRun });
    expect(hidden["metrics"]).toBeNull();
    expect(hidden["per_task_hidden"]).toBe("blind_comparison_open");
    expect(hidden["counts"]).toBeNull();
    const choices = pairs.map((p) => ({ task_key: p["task_key"], preferred: "tie" }));
    const verdict = await ok("mutate", "record_verdict", { comparison_id: comparisonId, choices });
    expect(verdict["status"]).toBe("judged");
    expect((verdict["mapping"] as Json[]).every((m) => m["candidate_side"] === "X" || m["candidate_side"] === "Y")).toBe(true);
    const again = await call("mutate", "record_verdict", { comparison_id: comparisonId, choices });
    expect([again.status, again.body["reason"]]).toEqual([403, "tool_failed:already_judged"]);
    expect((await ok("query", "get_comparison", { comparison_id: comparisonId }))["status"]).toBe("judged");
  });

  it("en ufullstendig kjøring nektes uten accept_incomplete; med den varsles det i API-svaret, og dommen blir aldri bestått", async () => {
    const complete = await ok("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    local.onCall = () => {
      brake.on = true;
    };
    const partial = await ok("mutate", "run_suite", { request_id: requestId(), provider: "local_llm" });
    local.onCall = undefined;
    brake.on = false;
    expect([complete["status"], partial["status"]]).toEqual(["completed", "partial"]);
    const ids = { current_run_id: complete["run_id"], candidate_run_id: partial["run_id"], candidate_author: "external" };
    const comparisons = async (): Promise<number> => Number((await admin.query("SELECT count(*) AS n FROM eval_comparisons WHERE tenant_id = $1", [T])).rows[0].n);
    const before = await comparisons();
    const refused = await call("mutate", "open_comparison", ids);
    expect([refused.status, refused.body["reason"]]).toEqual([403, "tool_failed:run_incomplete"]);
    expect(await comparisons()).toBe(before);
    const opened = await ok("mutate", "open_comparison", { ...ids, accept_incomplete: true });
    expect(opened["incomplete_runs"]).toEqual(["candidate"]);
    const comparisonId = String(opened["comparison_id"]);
    expect((await ok("query", "get_comparison", { comparison_id: comparisonId }))["incomplete_runs"]).toEqual(["candidate"]);
    const verdict = await ok("mutate", "record_verdict", { comparison_id: comparisonId, choices: (opened["pairs"] as Json[]).map((p) => ({ task_key: p["task_key"], preferred: "tie" })) });
    expect(verdict["conclusion"]).toBe("insufficient_data");
  });

  it("merking: fasit og menneskelig vurdering lagres med hvem og når, og rapporten teller vurderingen", async () => {
    const reference = await ok("mutate", "record_label", { kind: "reference_answer", task_key: "fri-tekst", answer: "Høsten farger bjørka gul." });
    expect(reference["task_key"]).toBe("fri-tekst");
    const before = await ok("query", "get_report", { run_id: localRun });
    expect(before["counts"]).toMatchObject({ pass: 2, needs_human: 1 });
    await ok("mutate", "record_label", { kind: "assessment", task_key: "fri-tekst", run_id: localRun, score: 1 });
    const after = await ok("query", "get_report", { run_id: localRun });
    expect(after["counts"]).toMatchObject({ pass: 3 });
    expect(after["metrics"]).not.toBeNull();
    const { rows } = await admin.query("SELECT actor_person_id, created_at, source FROM eval_labels WHERE kind = 'assessment' AND tenant_id = $1", [T]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_person_id: OWNER, source: "owner_tool" });
    expect(rows[0].created_at).toBeInstanceOf(Date);
    const suite = await ok("query", "get_suite");
    expect(JSON.stringify(suite)).toContain("Høsten farger bjørka gul.");
  });

  it("eieren tar ÉN ferdig jobb inn (uklassifisert = hemmelig); en annen persons jobb avvises", async () => {
    const seed = async (taskId: string, person: string): Promise<void> => {
      const goal = "Oppsummer ukens salgstall for butikken";
      await admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, contract) VALUES ($1, $2, $3, $4, $5::jsonb)", [taskId, T, person, goal, JSON.stringify({ goal, allowed_memory_spaces: ["business"], input: { data: { prompt: "Skriv en kort tekst om sykkelservice" } } })]);
    };
    await seed("tsk_ev4_mine", OWNER);
    await seed("tsk_ev4_other", SECOND);
    const taken = await ok("mutate", "intake_task", { task_id: "tsk_ev4_mine", task_key: "fra-jobb", category: "business", requires_human: true });
    expect(taken).toMatchObject({ sensitivity: "SECRET_RESTRICTED", cloud_eligible: false });
    const denied = await call("mutate", "intake_task", { task_id: "tsk_ev4_other", task_key: "fra-annen", category: "business" });
    expect([denied.status, denied.body["reason"]]).toEqual([403, "tool_failed:task_not_found:source_job"]);
  });

  it("endre og pensjonere: en svekkelse krever eierens godkjenning og begrunnelse", async () => {
    const weaker = await call("mutate", "revise_task", { task_key: "regn-enkelt", checks: [] });
    expect([weaker.status, String(weaker.body["reason"]).startsWith("tool_failed:weakening_not_approved")]).toEqual([403, true]);
    const retired = await call("mutate", "retire_task", { task_key: "fri-tekst", approve_weakening: false, reason: "test" });
    expect([retired.status, String(retired.body["reason"]).startsWith("tool_failed:weakening_not_approved")]).toEqual([403, true]);
    expect(await ok("mutate", "retire_task", { task_key: "fri-tekst", approve_weakening: true, reason: "flyttet til egen suite" })).toMatchObject({ retired: true });
    expect(((await ok("query", "list_tasks"))["tasks"] as Json[]).map((t) => t["task_key"])).not.toContain("fri-tekst");
  });

  it("rapporten har kvalitet, feilrate, forsinkelse, tokens, kostnad i NOK og budsjett, uten å lagres i mellomlager", async () => {
    const res = await call("query", "get_report", { run_id: cloudRun });
    expect(res.cache).toBe("no-store");
    const report = res.body["data"] as Json;
    expect(report["metrics"]).not.toBeNull();
    expect(report["input_tokens"]).toBe(80);
    expect(report["output_tokens"]).toBe(40);
    expect(report["budget"]).toMatchObject({ configured: true });
    expect(report["cost_ore"]).toBeGreaterThan(0);
  });

  it("revisjonssporet viser eierens kjøring som verktøykall med handlingen, aldri oppgaveteksten eller modellsvaret", async () => {
    const { rows } = await admin.query("SELECT type, decision, person_id, action, payload FROM audit_events WHERE tenant_id = $1 AND tool_id = 'eval_lab'", [T]);
    expect(rows.some((r) => r.person_id === OWNER && r.action === "run_suite" && r.decision === "ALLOW")).toBe(true);
    expect(rows.some((r) => r.person_id === SECOND && r.decision === "DENY")).toBe(true);
    for (const text of ["marginliste", "Hva er 2+2", "hyggelig setning", "bjørka"]) expect(JSON.stringify(rows), text).not.toContain(text);
  });
});
