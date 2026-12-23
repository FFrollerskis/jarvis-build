import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF, BusinessService } from "@jarvis/business";
import { WEBHOOK_SECRET_REFS, type WebhookRequest } from "@jarvis/comms";
import type { IdentityContext, JobContract, JsonValue } from "@jarvis/contracts";
import { ConversationGraphService } from "@jarvis/conversation-graph";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { ArtifactStore, InProcessWorker, PgTaskQueue, createCodingHandler, withSecretRedaction, type CodingAgentAdapter, type Sandbox, type SandboxRunner } from "@jarvis/tasks";
import { ToolGateway, revocationAwareSecrets, type ToolDefinition, type ToolResult, type ToolTransport } from "@jarvis/tool-gateway";
import { buildCommsRuntime } from "../src/comms-wiring.ts";
import { ownerControlTargetResolvers } from "../src/owner-control-targets.ts";
import { createModelKeyBlockedCheck, createOwnerControlsService, createProviderPauseSourceFromPool } from "../src/provider-pause.ts";
import { productionClassCUniverse } from "./support/class-c-universe.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX3 FLYT OG KOBLING (BUILDER_COMMON §7): eierens stoppkontroller gjennom den EKTE sammensetningen, uten omstart, i to «prosesser» (api og worker: hver sin KillSwitch/OwnerControls/PolicyGateway/ToolGateway over ÉN delt
 * embedded Postgres, slik api- og worker-prosessen deler `owner_control_state` i drift):
 *  - eieren frys/tilbakekaller via det EKTE `owner_controls`-verktøyet (`ownerControlsToolDefinitions` + `OwnerControlsTransport` + `createOwnerControlsService` + `ownerControlTargetResolvers`, samme fabrikker som main.ts bruker);
 *  - neste verktøykall (api OG worker), neste webhook (`buildCommsRuntime`, den EKTE comms-fabrikken) og neste kodejobb (`createCodingHandler` + `InProcessWorker` + `PgTaskQueue`) stoppes;
 *  - avviste mål (ukjent frys-mål, ukjent ref) gir en synlig feilkode i svaret og skriver ingenting.
 * Kun leverandørgrensen er byttet ut (tellende transporter, en sandbox som teller `create`). Hermetisk (embedded Postgres + falske leverandører): NOT VERIFIED mot en ekte leverandør, mot de to separate prosessene eller mot NAS.
 */
const OWNER = "person-owner";
const TENANT = "tenant-a";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-secfix3-flow", device_id: "dev-pc", channel: "web", auth_strength: "active" };
const universe = productionClassCUniverse();
const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
const NOW = Math.floor(Date.now() / 1000);

/** Verdier bygges ved kjøring (aldri en leverandørformet literal i kilden). */
const SLACK_SECRET = `flow-${randomBytes(12).toString("hex")}`;
const MODEL_KEY = `k${randomBytes(12).toString("hex")}`;
const baseProvider = {
  name: "flow-base",
  get: async (ref: string): Promise<string | null> => (ref === WEBHOOK_SECRET_REFS.slack ? SLACK_SECRET : ref === "ANTHROPIC_API_KEY" ? MODEL_KEY : `flow-value-for-${ref}`)
};

class Counting implements ToolTransport {
  calls = 0;
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls += 1;
    return { data: { ok: true } };
  }
}

/** En produksjonsdefinisjon fra det EKTE verktøyregisteret, kun byttet i leverandørgrensen (tellende transport), skjemaet (åpent) og rate-grensen. credential_ref og alle stoppkontroller er produksjonens egne. */
function vendorProbe(toolId: string, action: string): { def: ToolDefinition; transport: Counting } {
  const base = universe.find((d) => d.tool_id === toolId && d.action === action);
  if (base === undefined) throw new Error(`mangler ${toolId}.${action} i verktøyregisteret`);
  const transport = new Counting();
  const rest: Record<string, unknown> = { ...base };
  delete rest["parameterAuthorizer"]; // parameterautoriseringen er ikke en stoppkontroll (og krever ekte parametre)
  return { def: { ...rest, input_schema: passthroughSchema, transport, rate_limit_per_minute: 1_000_000 } as unknown as ToolDefinition, transport };
}

interface Proc { controls: OwnerControls; policy: PolicyGateway; secrets: ReturnType<typeof revocationAwareSecrets>; gateway: ToolGateway }

let db: H0Db;
let api: Proc;
let worker: Proc;
let counter = 0;
const email = vendorProbe("email", "list_messages");
const dropbox = vendorProbe("dropbox", "list_folder");

/** Én «prosess»: samme sammensetning som main.ts/worker-main.ts (egen KillSwitch + OwnerControls + PolicyGateway + revokasjonsbevisst leser + ToolGateway), delt Postgres. */
async function startProcess(): Promise<Proc> {
  const authority = { owner_person_id: OWNER };
  const killSwitch = new KillSwitch(db.appPool, authority);
  await killSwitch.restore();
  const controls = new OwnerControls(killSwitch, db.appPool, authority);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, controls, authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
  const secrets = revocationAwareSecrets(baseProvider, controls, { exemptRefs: [BUSINESS_INTERNAL_CREDENTIAL_REF] });
  const gateway = new ToolGateway(db.appPool, policy, secrets, controls);
  gateway.register(email.def);
  gateway.register(dropbox.def);
  return { controls, policy, secrets, gateway };
}

async function reaches(proc: Proc, probe: { def: ToolDefinition; transport: Counting }): Promise<{ reached: boolean; reason: string | null }> {
  const before = probe.transport.calls;
  const result = await proc.gateway.execute({ identity, tool_id: probe.def.tool_id, action: probe.def.action, parameters: {}, idempotency_key: `k-flow-${(counter += 1)}` });
  return { reached: probe.transport.calls > before, reason: result.ok ? null : result.reason };
}

/** Eierens kall til det EKTE `owner_controls`-verktøyet gjennom api-gatewayen (policy, rate limit, frys-/tilbakekallssjekk og transport som i drift). */
function ownerCall(action: string, parameters: Record<string, JsonValue> = {}): Promise<ToolResult> {
  return api.gateway.execute({ identity, tool_id: "owner_controls", action, parameters, idempotency_key: `k-flow-${(counter += 1)}` });
}
function appliedOf(result: ToolResult): Record<string, JsonValue> {
  if (!result.ok) throw new Error(`forventet ok, fikk ${result.reason}`);
  return (result.data as Record<string, Record<string, JsonValue>>)["applied"] as Record<string, JsonValue>;
}
const reasonOf = (result: ToolResult): string => (result.ok ? "ok" : result.reason);
const frozenList = async (): Promise<string[]> => (await api.controls.listFrozenConnectorsDurable()).map((r) => r.connector_id).sort();
const revokedList = async (): Promise<string[]> => (await api.controls.listRevokedCredentialsDurable()).map((r) => r.credential_ref).sort();

// ----- kodejobb: sandboxen teller `create` og kaster (ingen ekte sandbox trengs: det som måles er om jobben NÅR sandboxen) -----
class CountingRunner implements SandboxRunner {
  readonly name = "secfix3-flow-runner";
  created = 0;
  async create(): Promise<Sandbox> {
    this.created += 1;
    throw new Error("sandbox_reached");
  }
}
const idleAgent: CodingAgentAdapter = { name: "secfix3-flow-agent", modify: async () => "ingen endring" };
const runner = new CountingRunner();
let queue: PgTaskQueue;
let codingWorker: InProcessWorker;
let modelKeyReads = 0;

function codingContract(): JobContract {
  const taskId = `task-secfix3-flow-${randomUUID().slice(0, 8)}`;
  return {
    task_id: taskId, owner_person_id: OWNER, tenant_id: TENANT, goal: "secfix3 flyt", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: "https://github.com/example-org/secfix3-flow.git" }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
}
async function runCodingJob(): Promise<{ status: string; error: string | null; created: number; keyReads: number }> {
  const contract = codingContract();
  await queue.enqueue(TENANT, contract);
  expect(await codingWorker.tick()).toBe(contract.task_id);
  const view = await queue.get(TENANT, contract.task_id);
  return { status: view?.status ?? "missing", error: view?.last_error ?? null, created: runner.created, keyReads: modelKeyReads };
}

beforeAll(async () => {
  db = await startH0Db("secfix3flow");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  api = await startProcess();
  worker = await startProcess();
  // api: det EKTE eierverktøyet, samme kjede som main.ts (createOwnerControlsService + ownerControlTargetResolvers over verktøyregisteret).
  const killSwitch = api.controls.killSwitch;
  const service = createOwnerControlsService(killSwitch, api.controls, undefined, ownerControlTargetResolvers({ tools: () => api.gateway.list(), env: {} }));
  for (const def of ownerControlsToolDefinitions(new OwnerControlsTransport(service, api.gateway))) api.gateway.register({ ...def, rate_limit_per_minute: 10_000 });
  // worker: kodejobben, samme sammensetning som worker-main.ts (modellnøkkel-sjekken leser frys/tilbakekall LIVE fra den delte tabellen).
  queue = new PgTaskQueue(db.appPool);
  codingWorker = new InProcessWorker(queue, 60);
  codingWorker.register("coding", withSecretRedaction(createCodingHandler({
    sandbox: runner, agent: idleAgent, artifacts: new ArtifactStore(db.appPool), policy: worker.policy,
    identityFor: (task) => ({ ...identity, person_id: task.contract.owner_person_id, tenant_id: task.tenant_id, session_id: "sess-secfix3-flow-coding" }),
    claudeCodeCredential: {
      secretProvider: { get: async (ref: string) => { modelKeyReads += 1; return baseProvider.get(ref); } },
      isRevoked: createModelKeyBlockedCheck(worker.controls, createProviderPauseSourceFromPool(db.appPool))
    }
  }), [MODEL_KEY]));
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

afterEach(async () => {
  // sikkerhetsnett: ingen test etterlater en frys/tilbakekalling som kan påvirke den neste (testene opphever selv; dette fanger en test som feilet midtveis)
  await db.adminPool.query("DELETE FROM owner_control_state WHERE control_kind IN ('connector_freeze', 'credential_revocation')");
});

describe("grunnlinje (positiv kontroll): uten kontroller når kallene leverandørgrensen i BEGGE prosessene", () => {
  it("e-post og Dropbox via api og worker; kodejobben når sandboxen; verktøyregisteret har det EKTE eierverktøyet", async () => {
    for (const proc of [api, worker]) {
      expect(await reaches(proc, email)).toEqual({ reached: true, reason: null });
      expect(await reaches(proc, dropbox)).toEqual({ reached: true, reason: null });
    }
    const before = await runCodingJob();
    expect(before).toMatchObject({ status: "failed", error: "sandbox_reached", created: 1 });
    expect(api.gateway.list().some((d) => d.tool_id === "owner_controls" && d.action === "freeze_connector")).toBe(true);
    expect(worker.gateway.list().some((d) => d.tool_id === "owner_controls")).toBe(false); // worker registrerer ikke eierverktøyet (som i drift)
  }, 120_000);
});

describe("FRYS: eieren fryser via owner_controls, neste kall stoppes uten omstart (api OG worker)", () => {
  it("«gmail» (connector-REGISTER-id) oversettes til verktøyet «email»: svaret sier hva som ble frosset, e-post stoppes begge steder, Dropbox røres ikke, og opphevelse åpner igjen", async () => {
    const frozen = await ownerCall("freeze_connector", { connector_id: "gmail", reason: "test" });
    expect(appliedOf(frozen)).toEqual({ frozen_targets: ["email"] });
    expect(await frozenList()).toEqual(["email"]);
    for (const proc of [api, worker]) {
      expect(await reaches(proc, email)).toEqual({ reached: false, reason: "connector_frozen" });
      expect((await reaches(proc, dropbox)).reached).toBe(true);
    }
    // omstart: en NY OwnerControls over samme tabell ser frysen (den lagres varig, ikke bare i minnet)
    const restarted = new OwnerControls(new KillSwitch(db.appPool, { owner_person_id: OWNER }), db.appPool, { owner_person_id: OWNER });
    await restarted.restore();
    expect(await restarted.isFrozenDurable("email")).toBe(true);

    const opened = await ownerCall("unfreeze_connector", { connector_id: "gmail" });
    expect(appliedOf(opened)["unfrozen_targets"]).toEqual(expect.arrayContaining(["email"]));
    for (const proc of [api, worker]) expect((await reaches(proc, email)).reached).toBe(true);
  }, 120_000);

  it("et mål som ikke stopper noe avvises MED en kode som navngir gyldige mål, og ingenting skrives («Utført» betyr alltid at noe ble stanset)", async () => {
    const wrongName = await ownerCall("freeze_connector", { connector_id: "anthropic", reason: "test" });
    expect(wrongName.ok).toBe(false);
    expect(reasonOf(wrongName)).toContain("unknown_freeze_target:anthropic;use=model:anthropic");
    const unknown = await ownerCall("freeze_connector", { connector_id: "finnes_ikke", reason: "test" });
    expect(reasonOf(unknown)).toContain("unknown_freeze_target:finnes_ikke;valid=tool|connector|model:<p>");
    const self = await ownerCall("freeze_connector", { connector_id: "owner_controls", reason: "test" });
    expect(reasonOf(self)).toContain("freeze_target_not_stoppable:owner_controls");
    expect(await frozenList()).toEqual([]);
    for (const proc of [api, worker]) expect((await reaches(proc, email)).reached).toBe(true);
  }, 120_000);
});

describe("TILBAKEKALL: eieren tilbakekaller via owner_controls, neste kall stoppes uten omstart (api OG worker)", () => {
  it("en SEKUNDÆR ref (Dropbox sitt refresh-token) stopper Dropbox-kallet i begge prosessene, svaret sier hva som håndhever den, og gjenoppretting åpner igjen", async () => {
    const revoked = await ownerCall("revoke_credential", { credential_ref: "JARVIS_DROPBOX_REFRESH_TOKEN", reason: "test" });
    expect(appliedOf(revoked)["enforced_by"]).toEqual(expect.arrayContaining(["tool_gateway"]));
    expect(await revokedList()).toEqual(["JARVIS_DROPBOX_REFRESH_TOKEN"]);
    for (const proc of [api, worker]) {
      expect(await reaches(proc, dropbox)).toEqual({ reached: false, reason: "credential_revoked" });
      expect((await reaches(proc, email)).reached).toBe(true); // en annen connector røres ikke
    }
    expect((await ownerCall("restore_credential", { credential_ref: "JARVIS_DROPBOX_REFRESH_TOKEN" })).ok).toBe(true);
    for (const proc of [api, worker]) expect((await reaches(proc, dropbox)).reached).toBe(true);
  }, 120_000);

  it("en ref ingen kodevei leser avvises med egen kode, og en ref stemmegatewayen leser selv avvises ærlig - ingenting skrives", async () => {
    const unknown = await ownerCall("revoke_credential", { credential_ref: "JARVIS_FINNES_IKKE_TEST", reason: "test" });
    expect(unknown.ok).toBe(false);
    expect(reasonOf(unknown)).toContain("unknown_revoke_ref:JARVIS_FINNES_IKKE_TEST");
    const voice = await ownerCall("revoke_credential", { credential_ref: "JARVIS_DEEPGRAM_API_KEY", reason: "test" });
    expect(reasonOf(voice)).toContain("revoke_ref_not_enforced:JARVIS_DEEPGRAM_API_KEY;voice_reads_env");
    expect(await revokedList()).toEqual([]);
  }, 120_000);
});

describe("WEBHOOK: tilbakekall av signeringshemmeligheten stopper neste webhook uten omstart", () => {
  it("Slack url_verification: 200 -> tilbakekalt JARVIS_SLACK_SIGNING_SECRET -> 503 not_configured -> gjenopprettet -> 200", async () => {
    // EKTE comms-fabrikk (samme som api bruker) med api-prosessens revokasjonsbevisste leser
    const runtime = buildCommsRuntime({
      env: { JARVIS_COMMS_WEBHOOKS: "slack", JARVIS_COMMS_TENANT_ID: TENANT }, pool: db.appPool, graph: new ConversationGraphService(db.appPool), business: new BusinessService(db.appPool),
      secrets: api.secrets, clock: () => new Date(NOW * 1000)
    });
    const service = runtime.apiDeps(api.gateway)?.webhooks?.service;
    expect(service, "webhook-tjenesten er konstruert").toBeDefined();
    const signed = (): WebhookRequest => {
      const raw = Buffer.from(JSON.stringify({ type: "url_verification", challenge: "flow-challenge" }));
      const sig = `v0=${createHmac("sha256", SLACK_SECRET).update(`v0:${NOW}:`).update(raw).digest("hex")}`;
      return { method: "POST", headers: { "x-slack-request-timestamp": String(NOW), "x-slack-signature": sig }, rawBody: raw, pathAndQuery: "/webhooks/comms/slack", query: new URLSearchParams() };
    };
    expect(await service!.handle("slack", signed())).toEqual({ status: 200, body: { challenge: "flow-challenge" } });
    const revoked = await ownerCall("revoke_credential", { credential_ref: WEBHOOK_SECRET_REFS.slack, reason: "test" });
    expect(appliedOf(revoked)["enforced_by"]).toEqual(expect.arrayContaining(["secret_reader"]));
    expect(await service!.handle("slack", signed())).toEqual({ status: 503, body: { error: "not_configured" } });
    expect((await ownerCall("restore_credential", { credential_ref: WEBHOOK_SECRET_REFS.slack })).ok).toBe(true);
    expect(await service!.handle("slack", signed())).toEqual({ status: 200, body: { challenge: "flow-challenge" } });
  }, 120_000);
});

describe("KODEJOBB (worker): eierens kontroller stopper neste kodejobb før sandboxen opprettes", () => {
  it("tilbakekalt modellnøkkel: claude_code_credential_revoked, nøkkelen leses ikke, sandbox.create kalles ikke; gjenopprettet -> jobben når sandboxen igjen", async () => {
    const baseline = await runCodingJob();
    const revoked = await ownerCall("revoke_credential", { credential_ref: "ANTHROPIC_API_KEY", reason: "test" });
    expect(appliedOf(revoked)["enforced_by"]).toEqual(expect.arrayContaining(["coding_job_model_key", "model_gateway"]));
    const stopped = await runCodingJob();
    expect(stopped).toMatchObject({ status: "failed", error: "claude_code_credential_revoked", created: baseline.created, keyReads: baseline.keyReads });
    expect((await ownerCall("restore_credential", { credential_ref: "ANTHROPIC_API_KEY" })).ok).toBe(true);
    const reopened = await runCodingJob();
    expect(reopened).toMatchObject({ error: "sandbox_reached", created: baseline.created + 1 });
  }, 180_000);

  it("modellpause (freeze model:anthropic): samme stans, og opphevelse åpner igjen", async () => {
    const baseline = await runCodingJob();
    const frozen = await ownerCall("freeze_connector", { connector_id: "model:anthropic", reason: "test" });
    expect(appliedOf(frozen)).toEqual({ frozen_targets: ["model:anthropic"] });
    const stopped = await runCodingJob();
    expect(stopped).toMatchObject({ status: "failed", error: "claude_code_credential_revoked", created: baseline.created });
    expect((await ownerCall("unfreeze_connector", { connector_id: "model:anthropic" })).ok).toBe(true);
    expect(await runCodingJob()).toMatchObject({ error: "sandbox_reached", created: baseline.created + 1 });
  }, 180_000);

  it("frosset github (direkte eller via aliaset «git»): policy_denied:connector_frozen, sandbox.create kalles ikke", async () => {
    const baseline = await runCodingJob();
    const viaAlias = await ownerCall("freeze_connector", { connector_id: "git", reason: "test" });
    expect(appliedOf(viaAlias)).toEqual({ frozen_targets: ["github"] });
    expect(await runCodingJob()).toMatchObject({ status: "failed", error: "policy_denied:connector_frozen", created: baseline.created });
    expect((await ownerCall("unfreeze_connector", { connector_id: "git" })).ok).toBe(true);
    expect(await runCodingJob()).toMatchObject({ error: "sandbox_reached", created: baseline.created + 1 });

    const direct = await ownerCall("freeze_connector", { connector_id: "github", reason: "test" });
    expect(appliedOf(direct)).toEqual({ frozen_targets: ["github"] });
    expect(await runCodingJob()).toMatchObject({ status: "failed", error: "policy_denied:connector_frozen", created: baseline.created + 1 });
    expect((await ownerCall("unfreeze_connector", { connector_id: "github" })).ok).toBe(true);
  }, 180_000);
});
