import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signDeviceProof, type JsonValue } from "@jarvis/contracts";
import {
  ChannelSessionAuthority, ConfirmationStore, ContextBuilder, DeviceService, IdentityService, MessageStore, SessionGrantService, SessionService, VoiceSessionAuthority,
  createPool, describeBoundCall, runMigrations
} from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ScriptedAdapter } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { ConversationEngine } from "../src/conversation.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX31: godkjenning via `POST /confirmations` utfører bare det kortet kunne vise. Kunne kortet ikke vise handlingen i sin helhet (`detail: null`), avslås godkjenningen (409, ingenting utført, bekreftelsen venter og kan avvises).
 * Kunne det vise den, utføres NØYAKTIG de lagrede parameterne. Ekte HTTP-server, ekte Postgres, ekte enhetssignert grant og ekte ConfirmationStore; verktøy-gatewayen er en teller som tar vare på parameterne.
 */
const TENANT = "tenant-sf31";
const PERSON = "person-sf31";
const DEVICE = "sf31-web";
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let grants: SessionGrantService;
let confirmations: ConfirmationStore;

interface Server { baseUrl: string; server: ReturnType<typeof createApiServer>; executed: Array<{ tool: string; parameters: Record<string, JsonValue> }> }
let withExecutor: Server;
let withoutExecutor: Server;

const key = generateKeyPairSync("ed25519");
const pem = (k: { publicKey: KeyObject }): string => k.publicKey.export({ type: "spki", format: "pem" }).toString();

function fakeExecutive(executed: Server["executed"]): NonNullable<ApiDeps["executive"]> {
  return {
    gateway: {
      get: () => ({ step_up_required: false }),
      execute: async (req: { tool_id: string; action: string; parameters: Record<string, JsonValue> }) => {
        executed.push({ tool: `${req.tool_id}.${req.action}`, parameters: req.parameters });
        return { ok: true, data: {} };
      }
    } as never
  };
}

async function start(executive: boolean): Promise<Server> {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: { consume: async () => true }, killSwitch: new KillSwitch() });
  const trace = new MemoryTraceSink();
  const gateway = new ModelGateway({ pool: app, trace, providers: [new ScriptedAdapter(() => "ok")] });
  const queue = new PgTaskQueue(app);
  const worker = new InProcessWorker(queue);
  const identity = new IdentityService(app);
  const sessions = new SessionService(app);
  const devices = new DeviceService(app);
  const authorityDeps = { pool: app, devices, sessions, identity, grants, channelBindingMode: "enforce" as const };
  const executed: Server["executed"] = [];
  const server = createApiServer({
    rateLimits: { perIpPerMinute: 1_000_000, authPerIpPerMinute: 1_000_000, perDevicePerMinute: 1_000_000 },
    identity, sessions, devices, grants, confirmations,
    channelAuthority: new ChannelSessionAuthority(authorityDeps),
    voiceAuthority: new VoiceSessionAuthority(authorityDeps),
    ...(executive ? { executive: fakeExecutive(executed) } : {}),
    policy, worker,
    conversation: new ConversationEngine({ messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: new TaskService(app, queue, policy), worker, trace })
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, executed };
}

async function post(s: Server, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${s.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

let token = "";
beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf31-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_sf31 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_sf31");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'SF31', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON}', 'SF31 Person');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON}', '${TENANT}', 'owner');
    INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('sp-sf31', '${TENANT}', 'personal');`);
  await admin.query(
    "INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source) VALUES ($1, $2, $3, 'x', $4, 'web_browser', 'trusted_provisioning')",
    [DEVICE, TENANT, PERSON, pem(key)]
  );
  app = createPool({ ...base, user: "jarvis_sf31", password: "pw2" });
  grants = new SessionGrantService(app, { channelBindingMode: "enforce" });
  confirmations = new ConfirmationStore(app);
  withExecutor = await start(true);
  withoutExecutor = await start(false);
  const challenge = (await post(withExecutor, "/devices/challenge", { device_id: DEVICE, purpose: "session" })).body["challenge"] as string;
  const authorized = await post(withExecutor, "/session/authorize", {
    channel: "web", person_id: PERSON, tenant_id: TENANT, device_id: DEVICE, memory_space: "personal",
    device_proof: { challenge, signature: signDeviceProof(key.privateKey, { purpose: "session", challenge }) }
  });
  expect(authorized.status, JSON.stringify(authorized.body)).toBe(200);
  token = (authorized.body["grant"] as { grant_token: string }).grant_token;
}, 240_000);

afterAll(async () => {
  for (const s of [withExecutor, withoutExecutor]) if (s) await new Promise<void>((resolve) => s.server.close(() => resolve()));
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

async function pending(parameters: Record<string, JsonValue>): Promise<string> {
  const created = await confirmations.requestPending({ tool_id: "notes", action: "publish", parameters }, { tenant_id: TENANT, person_id: PERSON, device_id: DEVICE, session_id: "sf31-origin" }, ["owner_request"]);
  return created.confirmation_id;
}
const rowOf = async (id: string): Promise<{ status: string; summary: { detail: string | null; detail_denial?: string } }> =>
  (await admin.query("SELECT status, summary FROM action_confirmations WHERE confirmation_id = $1", [id])).rows[0];
const decide = (s: Server, id: string, decision: "approve" | "reject") => post(s, "/confirmations", { grant_token: token, action: "decide", parameters: { confirmation_id: id, decision } });

const HIDDEN_CASES: ReadonlyArray<{ name: string; parameters: Record<string, JsonValue>; denial: string }> = [
  { name: "for stort til å vises", parameters: { note: "x".repeat(9000) }, denial: "too_large_for_card" },
  { name: "tegn som ikke kan vises", parameters: { note: `en${String.fromCodePoint(0x202e)}to` }, denial: "hidden_characters" }
];

describe("et kort som ikke kunne vise handlingen i sin helhet godkjennes aldri", () => {
  for (const c of HIDDEN_CASES) {
    it(`${c.name}: 409 med og uten utfører, ingenting utført, bekreftelsen venter og kan avvises`, async () => {
      for (const server of [withExecutor, withoutExecutor]) {
        const id = await pending({ ...c.parameters, run: server === withExecutor ? 1 : 2 });
        expect((await rowOf(id)).summary).toMatchObject({ detail: null, detail_denial: c.denial });
        const before = server.executed.length;
        const res = await decide(server, id, "approve");
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body).toEqual({ error: "card_not_shown", reason: "confirmation_cannot_be_shown_in_full" });
        expect(server.executed.length).toBe(before);
        expect((await rowOf(id)).status).toBe("pending");
        expect((await decide(server, id, "reject")).status).toBe(200);
        expect((await rowOf(id)).status).toBe("rejected");
      }
    });
  }

  it("samme svar gjentatt: bekreftelsen forbrukes aldri av godkjenningsforsøkene", async () => {
    const id = await pending({ note: "y".repeat(9000) });
    for (let i = 0; i < 3; i++) expect((await decide(withExecutor, id, "approve")).status).toBe(409);
    expect((await rowOf(id)).status).toBe("pending");
  });
});

describe("kortteksten i rådets kontekst", () => {
  it("tegnene for linjeskift leses som mellomrom av hemmelighetsskanneren: ingen falske treff, og en verdi etter et nøkkelnavn avvises fortsatt", async () => {
    const who = { tenant_id: TENANT, person_id: PERSON, device_id: DEVICE, session_id: "sf31-context" };
    const call = (note: string) => ({ tool_id: "notes", action: "publish", parameters: { note } });
    const harmless = "API_KEY:\nno\nyes";
    const shown = describeBoundCall({ note: harmless });
    expect(shown.ok).toBe(true);
    const proposed = await confirmations.propose(call(harmless), who, ["council_proposal"], { context: { bound_parameters_no: shown.ok ? shown.detail : "" } });
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    const joined = `API_KEY:⏎${"ab12".repeat(3)}`;
    await expect(confirmations.propose(call("x"), who, ["council_proposal"], { context: { bound_parameters_no: joined } })).rejects.toThrow("confirmation_context_contains_secret");
  });

  it("merket for en skjult del er ingen verdi: kortet med en skjult hemmelighet legges frem, en vist verdi avvises fortsatt, og andre felt leses strengt", async () => {
    const who = { tenant_id: TENANT, person_id: PERSON, device_id: DEVICE, session_id: "sf31-context-hidden" };
    const call = (note: string) => ({ tool_id: "notes", action: "publish", parameters: { note } });
    // Verdiene settes sammen ved kjøring: ingen hemmelighetslignende literal i kilden.
    const first = ["ab12", "cd34", "ef56"].join("");
    const card = describeBoundCall({ password: first, token: ["zz11", "yy22", "xx33"].join("") });
    expect(card.ok && card.detail).toContain("password: ⟦SKJULT: 12 tegn, sendes uendret⟧");
    const proposed = await confirmations.propose(call("y"), who, ["council_proposal"], { context: { bound_parameters_no: card.ok ? card.detail : "" } });
    expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
    const shownValue = ["password", first].join(": ");
    await expect(confirmations.propose(call("z"), who, ["council_proposal"], { context: { bound_parameters_no: shownValue } })).rejects.toThrow("confirmation_context_contains_secret");
    const elsewhere = ["password", "⟦SKJULT: 12 tegn, sendes uendret⟧"].join(": ");
    await expect(confirmations.propose(call("w"), who, ["council_proposal"], { context: { expected_effect: elsewhere } })).rejects.toThrow("confirmation_context_contains_secret");
  });
});

describe("det kortet viste er det som utføres", () => {
  it("linjeskift, klammer og flere mellomrom: kortet viser dem, og de lagrede parameterne utføres uendret", async () => {
    const parameters = { note: "linje en\n  [x](https://kunde.example.test) <b>\tslutt  ", to: "a@kunde.test" };
    const id = await pending(parameters);
    const card = (await rowOf(id)).summary.detail!;
    const shown = describeBoundCall(parameters);
    expect(shown.ok && shown.detail).toBe(card);
    expect(card).toContain("note: linje en⏎␣␣[x](https://kunde.example.test) <b>⇥slutt␣␣");
    const before = withExecutor.executed.length;
    const res = await decide(withExecutor, id, "approve");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(withExecutor.executed.slice(before)).toEqual([{ tool: "notes.publish", parameters }]);
  });

  it("uten utfører: et vist kort godkjennes som før", async () => {
    const id = await pending({ note: "kort" });
    expect((await decide(withoutExecutor, id, "approve")).status).toBe(200);
    expect((await rowOf(id)).status).toBe("approved");
  });
});
