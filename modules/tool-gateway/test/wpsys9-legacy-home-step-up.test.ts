import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JobContractSchema, systemIdentity, type IdentityContext, type JobContract, type JsonValue } from "@jarvis/contracts";
import { createPool, PgApprovalStore, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  jobIdentityFor, ToolGateway, homeAssistantTools,
  type ClassDNotification, type ClassDNotifier, type SecretProvider, type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * D-534 (b) (funn JARVIS-142): de gamle `home-assistant`-handlingene for lås og alarm BEHOLDES (D-41), men er klasse D med eierens vanlige
 * step-up (enhetssignert økt fra web/desktop/api/mobile), håndhevet av gatewayen selv FØR preflight og transport - for eierens egen tale-økt,
 * for bakgrunnsidentiteten (worker/jobb) og for enhver svakere økt. Ingen ny godkjenningssperre: en signert eier-økt utfører uten
 * godkjenningsobjekt. Oppsettet er produksjonens (klasse D-pipelinen håndhevet, eier-bundet credential, suveren eier i policy).
 */

const OWNER = "person-owner";
const TENANT = "tenant-owner";
const owner = { owner_person_id: OWNER, owner_display_name: "Eier", tenant_id: TENANT, owner_tenants: [TENANT] };

let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let policy: PolicyGateway;

const secrets: SecretProvider = { name: "test", async get() { return "ha-token"; } };

class Notifier implements ClassDNotifier {
  readonly sent: ClassDNotification[] = [];
  ready(): boolean { return true; }
  async notify(notification: ClassDNotification): Promise<void> { this.sent.push(notification); }
}

/** Minimal HA med egen tilstand per mål; teller hvert kall (preflight, kommando, readback). */
class Ha implements ToolTransport {
  readonly calls: Array<{ action: string; parameters: Record<string, JsonValue> }> = [];
  locked = true;
  armed = true;
  brightness = 0;

  async invoke(action: string, parameters: Record<string, JsonValue>): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push({ action, parameters });
    if (action === "lock_set") { this.locked = parameters["locked"] as boolean; return { external_id: "ha-lock" }; }
    if (action === "alarm_set") { this.armed = parameters["armed"] as boolean; return { external_id: "ha-alarm" }; }
    if (action === "light_set") { this.brightness = parameters["on"] === true ? 1 : 0; return { external_id: "ha-light" }; }
    return { data: parameters["entity"] !== undefined ? { locked: this.locked } : { armed: this.armed } };
  }
}

function identity(channel: IdentityContext["channel"], authStrength: IdentityContext["auth_strength"]): IdentityContext {
  return { person_id: OWNER, tenant_id: TENANT, memory_space_id: "home", session_id: `sess-${channel}-${authStrength}`, device_id: "dev-1", channel, auth_strength: authStrength };
}

const sweep = systemIdentity(owner, "worker", { channel: "api" });
const job = jobIdentityFor(sweep, { owner_person_id: OWNER, tenant_id: TENANT, task_id: "task-sys9", allowed_memory_spaces: ["personal"] });

const WEAK: ReadonlyArray<readonly [string, IdentityContext, string]> = [
  ["eierens tale-økt (aktiv)", identity("voice", "active"), "step_up_required:signed_device_session"],
  ["eierens api-økt uten enhetssignatur", identity("api", "active"), "step_up_required:signed_device_session"],
  ["eierens web-økt uten enhetssignatur", identity("web", "active"), "step_up_required:signed_device_session"],
  ["workerens systemidentitet (api/active)", sweep, "step_up_required:signed_device_session"],
  ["en jobbs identitet i workeren", job, "step_up_required:signed_device_session"],
  ["signert, men fra telegram", identity("telegram", "signed"), "step_up_required:channel_telegram_not_allowed"],
  ["signert, men fra tale", identity("voice", "signed"), "step_up_required:channel_voice_not_allowed"]
];

const ACTIONS = [
  { action: "lock_set", parameters: { site_id: "site-1", room_id: "rom-1", entity: "lock.inngang", locked: false }, changed: (ha: Ha) => !ha.locked },
  { action: "alarm_set", parameters: { site_id: "site-1", room_id: "rom-1", armed: false }, changed: (ha: Ha) => !ha.armed }
] as const;

/** En gyldig jobbkontrakt for eieren som tillater nøyaktig denne handlingen (kontrakten gir aldri step-up). */
const contractFor = (action: string): JobContract => JobContractSchema.parse({
  task_id: "task-sys9", owner_person_id: OWNER, tenant_id: TENANT, goal: "styr hjemmet", acceptance_criteria: ["utført"],
  input: { data: {}, trust_level: "internal", provenance: "test" }, allowed_tools: [`home-assistant.${action}`], allowed_memory_spaces: ["personal"],
  allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
});

function makeGateway(ha: Ha, notifier = new Notifier()): ToolGateway {
  const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, {
    classDPipeline: { enforce: true, notifier },
    credentialBinding: { owner_person_id: OWNER, owner_tenants: [TENANT], internalRefs: new Set() }
  });
  for (const tool of homeAssistantTools(ha)) gateway.register(tool);
  return gateway;
}

async function ledgerRows(key: string): Promise<number> {
  return Number((await adminPool.query("SELECT count(*)::int AS n FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0].n);
}

async function deniedAudits(action: string): Promise<string[]> {
  const rows = await adminPool.query("SELECT reason FROM audit_events WHERE type = 'tool.denied' AND tool_id = 'home-assistant' AND action = $1", [action]);
  return rows.rows.map((r) => String((r as { reason: string }).reason));
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pgsys9-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stopEmbeddedPostgres = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_test LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_test");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Eier','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_test", password: "pw2" });
  policy = new PolicyGateway({
    devices: new InMemoryDeviceRegistry(),
    nonces: new PgApprovalStore(appPool),
    killSwitch: new KillSwitch(),
    authority: { owner_person_id: OWNER, owner_tenants: [TENANT] }
  });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stopEmbeddedPostgres?.();
}, 120_000);

describe("D-534 (b): de gamle lås- og alarmhandlingene er klasse D med step-up", () => {
  it("lock_set og alarm_set erklærer step_up_required; lesingene og B-handlingene (lys, klima) gjør det ikke", () => {
    const byAction = new Map(homeAssistantTools(new Ha()).map((t) => [t.action, t]));
    expect(byAction.get("lock_set")).toMatchObject({ capability_class: "D", step_up_required: true });
    expect(byAction.get("alarm_set")).toMatchObject({ capability_class: "D", step_up_required: true });
    for (const action of ["list_states", "read_state", "light_set", "climate_set"]) {
      expect(byAction.get(action)?.step_up_required, action).toBeUndefined();
    }
  });

  for (const { action, parameters, changed } of ACTIONS) {
    for (const [label, who, reason] of WEAK) {
      it(`${action}: ${label} nektes (${reason}) - ingen preflight, ingen kommando, ingen reservasjon`, async () => {
        const ha = new Ha();
        const gateway = makeGateway(ha);
        const key = `sys9-${action}-${randomUUID()}`;
        const result = await gateway.execute({ identity: who, tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key });
        expect(result).toEqual({ ok: false, reason });
        expect(ha.calls).toEqual([]);
        expect(changed(ha)).toBe(false);
        expect(await ledgerRows(key)).toBe(0);
        expect(await deniedAudits(action)).toContain(reason);
      });
    }

    for (const [label, who, reason] of [
      ["en jobbs identitet", job, "step_up_required:signed_device_session"],
      ["en signert tale-økt", identity("voice", "signed"), "step_up_required:channel_voice_not_allowed"]
    ] as const) {
      it(`${action}: ${label} med jobbkontrakt for handlingen nektes likevel (${reason}) - ingen preflight, ingen kommando, ingen reservasjon`, async () => {
        const ha = new Ha();
        const key = `sys9-${action}-${randomUUID()}`;
        const result = await makeGateway(ha).execute({ identity: who, tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key, jobContract: contractFor(action) });
        expect(result).toEqual({ ok: false, reason });
        expect(ha.calls).toEqual([]);
        expect(changed(ha)).toBe(false);
        expect(await ledgerRows(key)).toBe(0);
      });
    }

    it(`${action}: eierens enhetssignerte web-økt med samme jobbkontrakt utfører (kontrakten er gyldig; bare step-up skiller)`, async () => {
      const ha = new Ha();
      const result = await makeGateway(ha).execute({ identity: identity("web", "signed"), tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: `sys9-${action}-${randomUUID()}`, jobContract: contractFor(action) });
      expect(result).toMatchObject({ ok: true });
      expect(changed(ha)).toBe(true);
    });

    it(`${action}: eierens enhetssignerte web-økt utfører uten godkjenningsobjekt (ingen ny sperre): preflight, kommando, readback og varsel`, async () => {
      const ha = new Ha();
      const notifier = new Notifier();
      const gateway = makeGateway(ha, notifier);
      const key = `sys9-${action}-${randomUUID()}`;
      const result = await gateway.execute({ identity: identity("web", "signed"), tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key });
      expect(result).toMatchObject({ ok: true });
      expect(ha.calls.map((c) => c.action)).toEqual(["read_state", action, "read_state"]);
      expect(changed(ha)).toBe(true);
      expect(await ledgerRows(key)).toBe(1);
      expect(notifier.sent.map((n) => [n.action, n.outcome])).toEqual([[action, "executed"]]);
    });

    it(`${action}: et avslag brenner ikke idempotensnøkkelen - samme nøkkel fra en signert økt utfører nøyaktig én gang`, async () => {
      const ha = new Ha();
      const gateway = makeGateway(ha);
      const key = `sys9-${action}-${randomUUID()}`;
      const denied = await gateway.execute({ identity: identity("voice", "active"), tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key });
      expect(denied.ok).toBe(false);
      const signed = identity("mobile", "signed");
      expect(await gateway.execute({ identity: signed, tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key })).toMatchObject({ ok: true });
      expect(await gateway.execute({ identity: signed, tool_id: "home-assistant", action, parameters: { ...parameters }, idempotency_key: key })).toMatchObject({ ok: true, deduplicated: true });
      expect(ha.calls.filter((c) => c.action === action)).toHaveLength(1);
    });
  }

  it("de øvrige handlingene har ingen ny sperre: eierens tale-økt leser tilstand og slår på lys som før", async () => {
    const ha = new Ha();
    const gateway = makeGateway(ha);
    const voice = identity("voice", "active");
    expect(await gateway.execute({ identity: voice, tool_id: "home-assistant", action: "read_state", parameters: { site_id: "site-1", room_id: "rom-1" } })).toMatchObject({ ok: true });
    expect(await gateway.execute({ identity: voice, tool_id: "home-assistant", action: "light_set", parameters: { site_id: "site-1", room_id: "rom-1", on: true }, idempotency_key: `sys9-light-${randomUUID()}` })).toMatchObject({ ok: true });
    expect(ha.calls.map((c) => c.action)).toContain("light_set");
  });
});
