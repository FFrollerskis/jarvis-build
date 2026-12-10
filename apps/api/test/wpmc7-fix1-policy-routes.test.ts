import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTHORITY_CLIENT_REASONS, DIRECT_ROUTE_BRAKES, isSafetySwitchAction } from "@jarvis/contracts";
import { ChannelSessionAuthority, ContextBuilder, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DeploymentService, DiagnosisService, IncidentService } from "@jarvis/incidents";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { AuthorityV2Gate, InMemoryDeviceRegistry, InMemoryNonceStore, InfraExecutionGate, KillSwitch, PolicyGateway, type AuthorityConfig } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ToolGateway, type SecretProvider } from "@jarvis/tool-gateway";
import { InMemoryApprovalConsumerV2, InMemoryApproverRegistryV2, InMemoryAuthorityFacts } from "../../../modules/policy/test/support/authority-v2-in-memory.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { ownerPredicate } from "../src/control-center/register.ts";
import { createApiServer } from "../src/server.ts";
import { generateDeviceKey, mintGrant, type TestDeviceKey } from "./support/grant-client.ts";

/**
 * WP-MC7 fiks-runde 1 (B-M1, nivå 3): de DIREKTE policy-rutene i `server.ts` (`deps.policy.authorize(...)` og så `decision.reason` rett i svaret: `/infra/pause|resume|degrade`, `/incidents/transition`, `/infra/recovery/attempt`, dev-ruten `/tools/critical-demo`) leverer
 * en av de fem grove, klientsikre kodene når authority v2 avslår. Grensen ligger i `PolicyGateway` (ingen endring i `server.ts`), så HVER rute som returnerer `decision.reason` er dekket. Her: (A) kildevakt (server.ts har ingen kunnskap om v2-kodene og leser aldri journalen; antall kallesteder
 * er pinnet så et nytt kallested må inn i denne testen), (B) kjøretid mot EKTE server + ekte Postgres + en ekte `PolicyGateway` med en v2-gate (in-memory porter): enforce + en uleselig policyrad gir 403 `action_not_permitted`; observe og off endrer ingenting.
 */
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SERVER = readFileSync(join(REPO_ROOT, "apps/api/src/server.ts"), "utf8");
const FIVE: readonly string[] = AUTHORITY_CLIENT_REASONS;

describe("A: kildevakt - server.ts leverer policy-årsaken uendret og vet ingenting om v2-kodene", () => {
  it("fire direkte kallesteder (`deps.policy.authorize(`), hvert med `decision.reason` uendret i svaret; ingen `authority_v2_`/`class_d_v2_` og ingen lesing av journalen i server.ts", () => {
    expect(SERVER.match(/deps\.policy\.authorize\(/g)).toHaveLength(4);
    expect(SERVER.match(/reason: decision\.reason \}\);/g)).toHaveLength(4);
    expect(SERVER).not.toMatch(/authority_v2_|class_d_v2_|clientSafeAuthorityReason|clientSafeStoredReason/);
    expect(SERVER).not.toContain("auditLog");
  });

  /**
   * Fiks-runde 2 (D-497, dB-L2 a): de direkte bremserutene er IKKE registerverktøy, så registervakten (`wpmc7-fix1-registry-guard`) ser dem ikke. Kildevakten låser derfor (tool, action, klasse) til HVERT direkte `authorize`-kallested i `server.ts` mot en håndskrevet tabell, og at bremseruten kaller `authorize` med `("infra", <stinavn>)` for nøyaktig de tre stiene i `DIRECT_ROUTE_BRAKES`.
   * En NY direkte rute (eller en ny sti i bremserutens eller-kjede) feller testen til noen har klassifisert den: en bryter inn i `DIRECT_ROUTE_BRAKES`, en vanlig handling inn i `NOT_A_BRAKE` med begrunnelse.
   */
  const NOT_A_BRAKE: Record<string, string> = {
    "demo:critical_demo": "dev-rute bak `enableDevRoutes` (aldri produksjon): klasse D-stubben som beviser at kritiske verktøy blokkeres uten godkjenning",
    "incidents:transition": "eierens hendelseslivssyklus (reversibel via gjenåpne): bevisst IKKE en bryter (lead-beslutning D-497; PARTIAL i runbook)",
    "infra:attempt_recovery": "gjenoppretting mot en tjeneste er en skrivehandling mot en leverandør, ikke en bremse"
  };

  const callSites = (): Array<{ tool: string; action: string; cls: string }> => {
    const out: Array<{ tool: string; action: string; cls: string }> = [];
    for (const match of SERVER.matchAll(/deps\.policy\.authorize\(\{/g)) {
      const window = SERVER.slice(match.index, match.index + 900);
      const site = /tool_id:\s*("[^"]+"|[A-Za-z_]+)\s*,\s*action(?::\s*("[^"]+"|[A-Za-z_]+))?\s*,\s*capability_class:\s*"([A-D])"/.exec(window);
      if (site === null) throw new Error(`kallested uten leselig (verktøy, handling, klasse) ved ${match.index}`);
      const literal = (value: string): string => (value.startsWith('"') ? value.slice(1, -1) : `$${value}`);
      out.push({ tool: literal(site[1] as string), action: site[2] === undefined ? "$action" : literal(site[2]), cls: site[3] as string });
    }
    return out;
  };

  it("hvert direkte `authorize`-kallested er nøyaktig (verktøy, handling, klasse) fra den håndskrevne tabellen: tre vanlige handlinger og bremseruten (handlingen kommer fra stinavnet)", () => {
    expect(callSites()).toEqual([
      { tool: "demo", action: "critical_demo", cls: "D" },
      { tool: "incidents", action: "transition", cls: "B" },
      { tool: "infra", action: "attempt_recovery", cls: "B" },
      { tool: "infra", action: "$action", cls: "B" }
    ]);
    for (const [key, why] of Object.entries(NOT_A_BRAKE)) {
      const [tool, action] = key.split(":") as [string, string];
      expect(why.length, key).toBeGreaterThan(20);
      expect(isSafetySwitchAction(tool, action), `${key} er ikke en bryter`).toBe(false);
      expect(callSites().some((site) => site.tool === tool && site.action === action), `${key} har et kallested`).toBe(true);
    }
  });

  it("bremseruten: eller-kjeden har NØYAKTIG stiene `/infra/pause|resume|degrade`, handlingen er stinavnet etter `/infra/`, og (`infra`, handling) er nøyaktig `DIRECT_ROUTE_BRAKES`, alle sikkerhetsbrytere", () => {
    const routes = [...SERVER.matchAll(/req\.method === "POST" && \(((?:url\.pathname === "\/infra\/[a-z_]+"(?: \|\| )?)+)\)\) \{/g)];
    expect(routes, "nøyaktig én eller-kjede over /infra/-stier").toHaveLength(1);
    const paths = [...(routes[0]?.[1] ?? "").matchAll(/"\/infra\/([a-z_]+)"/g)].map((m) => m[1] as string);
    expect(paths).toEqual(["pause", "resume", "degrade"]);
    expect(paths.map((name) => `infra:${name}`).sort()).toEqual([...DIRECT_ROUTE_BRAKES].sort());
    for (const key of DIRECT_ROUTE_BRAKES) expect(isSafetySwitchAction(...(key.split(":") as [string, string])), key).toBe(true);
    // handlingen utledes KUN av stinavnet i den ene blokken som har kjeden (ingen kropps- eller parameterverdi)
    const block = SERVER.slice(routes[0]?.index ?? 0, (routes[0]?.index ?? 0) + 700);
    expect(block).toContain('const action = url.pathname.slice("/infra/".length);');
    expect(block).toContain('toolCall: { tool_id: "infra", action, capability_class: "B", parameters: {} }');
    expect(SERVER.match(/url\.pathname\.slice\("\/infra\/"\.length\)/g)).toHaveLength(1);
    // de øvrige `/infra/`-stiene er lesing, kjøring via gatewayen og gjenoppretting (ingen av dem kaller `authorize` direkte unntatt `recovery/attempt`, som tabellen over klassifiserer som ikke-bryter). En NY sti under `/infra/` feller testen: klassifiser den (en bryter inn i `DIRECT_ROUTE_BRAKES`).
    const otherInfra = [...SERVER.matchAll(/url\.pathname === "\/infra\/([a-z_/]+)"/g)].map((m) => m[1] as string).filter((name) => !paths.includes(name));
    expect([...otherInfra].sort()).toEqual(["cloud/mutate", "cloud/read", "execution/get", "execution/mutate", "overview", "recovery/attempt", "status"]);
  });
});

const A = "tenant-v2r-a";
const B = "tenant-v2r-b";
type Who = { person_id: string; tenant_id: string; memory_space: string; device_id: string };
const owner: Who = { person_id: "person-v2r-owner", tenant_id: A, memory_space: "business", device_id: "dev-v2r-owner" };
const member: Who = { person_id: "person-v2r-member", tenant_id: A, memory_space: "business", device_id: "dev-v2r-member" };
const WHO = [owner, member];
const authority: AuthorityConfig = { owner_person_id: owner.person_id, owner_tenants: [A] };
const keys: Record<string, TestDeviceKey> = Object.fromEntries(WHO.map((w) => [w.device_id, generateDeviceKey()]));

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const facts = new InMemoryAuthorityFacts();
const registry = new InMemoryApproverRegistryV2();
const consumer = new InMemoryApprovalConsumerV2(registry, facts);
interface Running { server: ReturnType<typeof createApiServer>; url: string; policy: PolicyGateway }
const running: Record<"off" | "observe" | "enforce", Running | undefined> = { off: undefined, observe: undefined, enforce: undefined };
const grants = new Map<string, string>();

async function startServer(mode: "off" | "observe" | "enforce"): Promise<Running> {
  const policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), infraGate: new InfraExecutionGate(), authority,
    ...(mode === "off" ? {} : { authorityV2: new AuthorityV2Gate({ mode, authority, facts, registry, consumer }) })
  });
  const secrets: SecretProvider = { name: "fake", get: async () => "fake" };
  const gateway = new ToolGateway(app, policy, secrets);
  const trace = new MemoryTraceSink();
  const modelGateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(app);
  const taskService = new TaskService(app, queue, policy);
  const worker = new InProcessWorker(queue, 60);
  const identityService = new IdentityService(app);
  const sessionService = new SessionService(app);
  const deviceService = new DeviceService(app);
  const grantService = new SessionGrantService(app);
  const s = createApiServer({
    identity: identityService, sessions: sessionService, devices: deviceService, grants: grantService,
    channelAuthority: new ChannelSessionAuthority({ pool: app, devices: deviceService, sessions: sessionService, identity: identityService, grants: grantService }),
    policy, worker, tasks: taskService, ownerGate: ownerPredicate(authority), enableDevRoutes: true,
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway: modelGateway, tasks: taskService, worker, trace }),
    incidents: { service: new IncidentService(app), deployments: new DeploymentService(app), diagnosis: new DiagnosisService(app), gateway, infraGate: new InfraExecutionGate(), pool: app }
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return { server: s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, policy };
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-v2r-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_test_v2r LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_test_v2r");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${A}','A','business'), ('${B}','B','business');
    INSERT INTO people (person_id, display_name) VALUES ${WHO.map((w) => `('${w.person_id}','${w.person_id}')`).join(",")};
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ${WHO.map((w) => `('${w.person_id}','${w.tenant_id}')`).join(",")};
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-v2r-a','${A}','business'), ('sp-v2r-b','${B}','business');
  `);
  for (const w of WHO) {
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem) VALUES ($1,$2,$3,'api',$4)", [w.device_id, w.tenant_id, w.person_id, keys[w.device_id]!.publicKeyPem]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_test_v2r", password: "pw2" });
  for (const mode of ["off", "observe", "enforce"] as const) running[mode] = await startServer(mode);
}, 240_000);

afterAll(async () => {
  await Promise.all(Object.values(running).map((r) => new Promise<void>((resolve) => (r ? r.server.close(() => resolve()) : resolve()))));
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const grantOf = async (who: Who, url: string): Promise<string> => {
  const cacheKey = `${url}|${who.device_id}`;
  const hit = grants.get(cacheKey);
  if (hit) return hit;
  const token = await mintGrant(url, { ...who, channel: "api" }, keys[who.device_id]!);
  grants.set(cacheKey, token);
  return token;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
async function post(mode: "off" | "observe" | "enforce", path: string, body: Record<string, unknown>, as: Who = owner): Promise<{ status: number; body: Record<string, any> }> {
  const url = running[mode]!.url;
  const grant_token = await grantOf(as, url);
  const response = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token, ...body }) });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

const journalReason = (mode: "enforce", index = -1): string | undefined => running[mode]!.policy.auditLog.at(index)?.reason;

describe("B: kjøretid - enforce + en uleselig policyrad gir 403 med en av de fem grove kodene; observe og off endrer ingenting", () => {
  it("/infra/pause, /infra/degrade, /infra/resume (klasse B) er DIREKTE BREMSERUTER (fiks-runde 2, dB-L2 a): en uleselig policyrad nekter dem ikke i enforce (200, som uten authority v2), og observe og off tillater som før", async () => {
    facts.setUnreadable(A);
    for (const path of ["/infra/pause", "/infra/degrade", "/infra/resume"]) {
      const res = await post("enforce", path, { reason: "test" });
      expect(res.status, path).toBe(200);
      expect(JSON.stringify(res.body), path).not.toMatch(/authority_v2_|class_d_v2_|policy_unreadable/);
    }
    for (const mode of ["observe", "off"] as const) {
      expect((await post(mode, "/infra/pause", { reason: "test" })).status, mode).toBe(200);
      expect((await post(mode, "/infra/resume", {})).status, mode).toBe(200);
    }
    facts.setUnreadable(A, false);
  });

  it("en policy som NEKTER klasse B (fiks-runde 2, dB-L2 a): de direkte bremserutene virker fortsatt i enforce (200), mens `/incidents/transition` (klasse B, IKKE en bryter) nektes med `action_not_permitted` (intern `authority_v2_class_denied_by_policy`)", async () => {
    // hendelsen opprettes gjennom `off`-serveren (en klasse B-rute som ellers ville vært avslått av enforce under denne policyen)
    const created = await post("off", "/incidents/create", { title: "v2-bremser" });
    expect(created.status).toBe(200);
    const incidentId = created.body["incident"].incident_id as string;
    const { OWNER_DEFAULT_POLICY, authorityPolicyDigest } = await import("@jarvis/contracts");
    const policy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as typeof OWNER_DEFAULT_POLICY;
    (policy.classes as { B: unknown }).B = { authority: "deny", roles: [], min_auth_strength: "passive" };
    facts.setPolicy({ tenant_id: A, version: 2, policy, policy_digest: authorityPolicyDigest(policy) });
    try {
      for (const path of ["/infra/pause", "/infra/degrade", "/infra/resume"]) {
        const res = await post("enforce", path, { reason: "test" });
        expect(res.status, path).toBe(200);
        expect(JSON.stringify(res.body), path).not.toMatch(/authority_v2_|class_d_v2_|class_denied/);
      }
      const transition = await post("enforce", "/incidents/transition", { incident_id: incidentId, action: "acknowledge", reason: "ser på det" });
      expect(transition.status).toBe(403);
      expect(transition.body).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(FIVE).toContain(transition.body["reason"]);
      expect(journalReason("enforce")).toBe("authority_v2_class_denied_by_policy");
    } finally {
      facts.setPolicy(null, A);
      // uansett utfall står den delte infra-modusen åpen for de øvrige testene
      await post("off", "/infra/resume", {});
    }
  });

  it("/incidents/transition og /infra/recovery/attempt: samme grense (policy-kallet kommer etter eier-porten og step-up)", async () => {
    // hendelsen opprettes gjennom `off`-serveren (en klasse B-rute som ellers ville vært avslått av enforce)
    const created = await post("off", "/incidents/create", { title: "v2-grense" });
    expect(created.status).toBe(200);
    const incidentId = created.body["incident"].incident_id as string;
    facts.setUnreadable(A);
    const transition = await post("enforce", "/incidents/transition", { incident_id: incidentId, action: "acknowledge", reason: "ser på det" });
    expect(transition.status).toBe(403);
    expect(transition.body).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(journalReason("enforce")).toBe("authority_v2_policy_unreadable");
    const recovery = await post("enforce", "/infra/recovery/attempt", { tool_id: "docker", action: "restart_container", idempotency_key: "v2r-1", parameters: {} });
    expect(recovery.status).toBe(403);
    expect(recovery.body).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    // observe tillater overgangen (policy-kallet er et ja), og hendelsen er uendret etter avslaget
    expect((await post("off", "/incidents/get", { incident_id: incidentId })).body["incident"].status).toBe("open");
    expect((await post("observe", "/incidents/transition", { incident_id: incidentId, action: "acknowledge", reason: "ser på det" })).status).toBe(200);
    facts.setUnreadable(A, false);
  });

  it("dev-ruten /tools/critical-demo (klasse D): en policy som krever godkjenning gir `approval_required` utad (aldri `authority_v2_policy_approval_only`); uten authority v2 er årsaken legacy-koden", async () => {
    // eierens tenant: D = approval_only (resolveren krever en v2-godkjenning selv for den suverene eieren)
    const { OWNER_DEFAULT_POLICY, authorityPolicyDigest } = await import("@jarvis/contracts");
    const policy = JSON.parse(JSON.stringify(OWNER_DEFAULT_POLICY)) as typeof OWNER_DEFAULT_POLICY;
    (policy.classes as { D: unknown }).D = { authority: "approval_only", min_auth_strength: "passive" };
    facts.setPolicy({ tenant_id: A, version: 1, policy, policy_digest: authorityPolicyDigest(policy) });
    const res = await post("enforce", "/tools/critical-demo", { parameters: { confirm: true } });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ decision: "DENY", reason: "approval_required" });
    expect(journalReason("enforce")).toBe("authority_v2_policy_approval_only");
    // observe endrer ingenting: den suverene eieren får (som før) en autonom klasse D
    const observed = await post("observe", "/tools/critical-demo", { parameters: { confirm: true } });
    expect(observed.status).toBe(200);
    facts.setPolicy(null, A);
  });

  it("en eier-handling som v2 IKKE nekter påvirkes ikke: med en lesbar standardpolicy er /infra/pause 200 også i enforce (grensen endrer kun v2-avslag)", async () => {
    expect((await post("enforce", "/infra/pause", { reason: "test" })).status).toBe(200);
    expect((await post("enforce", "/infra/resume", {})).status).toBe(200);
  });

  it("en ikke-eier får fortsatt legacy-koden fra eier-porten (`owner_required`) FØR policyen, uendret av grensen", async () => {
    facts.setUnreadable(A);
    const res = await post("enforce", "/incidents/transition", { incident_id: "inc-x", action: "close", reason: "x" }, member);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "owner_required" });
    facts.setUnreadable(A, false);
  });
});
