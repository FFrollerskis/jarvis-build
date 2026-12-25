import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { TodoistTransport, ToolGateway, explainToolFailure, firstWaveTools, type ToolDefinition, type ToolTransport } from "../src/index.ts";
import { carriesRedactionMarker, overwritesExistingContent } from "../src/overwrite-actions.ts";

/**
 * WP-SECFIX12 (fiksrunde 1): det gatewayen har redigert bort i `data` er ikke den ekte verdien. En handling som OVERSKRIVER innhold avslås derfor når parametrene bærer en redigeringsmarkør, etter policy og før forhåndssjekk,
 * reservasjon og mutasjon. Send/opprett/varsel er uberørt. Ekte gateway + policy + embedded Postgres (app-rolle, RLS).
 */
const identity: IdentityContext = {
  person_id: "person-owner", tenant_id: "tenant-sf12w", memory_space_id: "personal", session_id: "sess-sf12w", device_id: "dev-pc", channel: "api", auth_strength: "signed"
};
const REASON = "redaction_marker_in_overwrite";
/** En gjenkjennelig form (ikke connectorens egen), satt sammen ved kjøring. */
const SHAPE = `ghp_${"A1b2".repeat(9)}`;
const MARKER = "[REDACTED:github_token]";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf12w-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf12w LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf12w");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-sf12w','SF12W','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-sf12w');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_sf12w", password: "pw2" });
}, 240_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

function newGateway(): ToolGateway {
  const secrets = { name: "t", get: async () => ["sf12w", "todoist", "token", "000000"].join("-") };
  const policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: "person-owner", owner_tenants: ["tenant-sf12w"] } });
  return new ToolGateway(appPool, policy, secrets);
}

const ledgerRows = async (tool: string, action: string): Promise<number> =>
  Number((await adminPool.query("SELECT count(*)::int AS n FROM tool_executions WHERE tool_id = $1 AND action = $2", [tool, action])).rows[0]!["n"]);
const denials = async (tool: string, action: string): Promise<string[]> =>
  (await adminPool.query("SELECT reason FROM audit_events WHERE tool_id = $1 AND action = $2 AND type = 'tool.denied'", [tool, action])).rows.map((r) => String(r["reason"]));

describe("les, rediger og skriv tilbake (Todoist)", () => {
  it("en oppgave med en hemmelighet i beskrivelsen: lesingen viser markør, update_task avslås uten å røre leverandøren, create_task og en ren oppdatering går", async () => {
    const vendor = { description: `bruk ${SHAPE} for bygget` };
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "POST") posts.push(url.pathname);
      if (method === "POST" && url.pathname.endsWith("/tasks/1")) {
        const body = JSON.parse(String(init?.body)) as { description?: string };
        if (body.description !== undefined) vendor.description = body.description;
      }
      return new Response(JSON.stringify({ id: "1", content: "Oppfølging", description: vendor.description }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const gateway = newGateway();
    for (const definition of firstWaveTools({ todoist: new TodoistTransport() })) if (definition.tool_id === "todoist") gateway.register(definition);

    const read = await gateway.execute({ identity, tool_id: "todoist", action: "get_task", parameters: { task_id: "1" } });
    const seen = (read.ok ? (read.data as { description: string }).description : "");
    expect(seen).toContain(MARKER);
    expect(seen).not.toContain(SHAPE);

    const write = await gateway.execute({ identity, tool_id: "todoist", action: "update_task", parameters: { task_id: "1", description: `${seen}\nRingt.` }, idempotency_key: "sf12w-1" });
    expect(write).toEqual({ ok: false, reason: REASON });
    expect(posts).toEqual([]);
    expect(vendor.description).toContain(SHAPE);
    expect(await ledgerRows("todoist", "update_task")).toBe(0);
    expect(await denials("todoist", "update_task")).toEqual([REASON]);

    const created = await gateway.execute({ identity, tool_id: "todoist", action: "create_task", parameters: { content: `Notat: ${seen}` }, idempotency_key: "sf12w-2" });
    expect(created.ok).toBe(true);
    const clean = await gateway.execute({ identity, tool_id: "todoist", action: "update_task", parameters: { task_id: "1", content: "Ring kunden" }, idempotency_key: "sf12w-3" });
    expect(clean.ok).toBe(true);
    expect(posts).toHaveLength(2);
    vi.unstubAllGlobals();
  });
});

describe("avslaget skjer før forhåndssjekk, reservasjon og mutasjon", () => {
  const counting = (calls: string[]): ToolTransport => ({
    invoke: async (action) => {
      calls.push(action);
      return action === "check" ? { data: { id: "1" } } : { external_id: "x", data: { id: "1" } };
    }
  });
  const register = (action: string, capability: "A" | "B" | "C", calls: string[], extra: Partial<ToolDefinition> = {}) => {
    const tool = `sf12w-${action}`;
    const gateway = newGateway();
    gateway.register({
      tool_id: tool, action, description: "test", input_schema: anySchema, capability_class: capability, scopes: [], reversible: true, rollback_procedure: "r", idempotent_external: false,
      timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "SF12W_TOKEN", output_trust: "internal", transport: counting(calls), ...extra
    });
    const run = (parameters: Record<string, JsonValue>) => gateway.execute({ identity, tool_id: tool, action, parameters, idempotency_key: `k-${tool}-${JSON.stringify(parameters).length}` });
    return { tool, run };
  };

  it("klasse C med forhåndssjekk: verken forhåndssjekk eller mutasjon kalles, ingen ledger-rad", async () => {
    const calls: string[] = [];
    const t = register("update_record", "C", calls, { preflight_action: "check", preflight_requires_target: true, preflight_validator: () => null });
    expect(await t.run({ id: "1", values: [["a", `b ${MARKER}`]] })).toEqual({ ok: false, reason: REASON });
    expect(calls).toEqual([]);
    expect(await ledgerRows(t.tool, "update_record")).toBe(0);
  });

  it("markøren i en nøkkel eller i nestede verdier avslår også", async () => {
    const calls: string[] = [];
    const t = register("set_labels", "B", calls);
    expect(await t.run({ id: "1", labels: { nested: [{ [MARKER]: 1 }] } })).toEqual({ ok: false, reason: REASON });
    expect(await t.run({ id: "1", labels: ["ren"] })).toMatchObject({ ok: true });
    expect(calls).toEqual(["set_labels"]);
  });

  it("en lesing (klasse A) med et slikt verb i navnet berøres ikke: den skriver ingenting", async () => {
    const calls: string[] = [];
    const t = register("set_view", "A", calls);
    expect(await t.run({ query: `finn ${MARKER}` })).toMatchObject({ ok: true });
    expect(calls).toEqual(["set_view"]);
  });

  it("send og opprett berøres ikke", async () => {
    for (const action of ["send_message", "create_note", "notify"]) {
      const calls: string[] = [];
      const t = register(action, "B", calls);
      expect(await t.run({ text: `se ${MARKER}` }), action).toMatchObject({ ok: true });
      expect(calls).toEqual([action]);
    }
  });

  it("dropbox-opplasting som erstatter en fil avslås; en ny fil går", async () => {
    const calls: string[] = [];
    const gateway = newGateway();
    gateway.register({
      tool_id: "dropbox", action: "upload_file", description: "test", input_schema: anySchema, capability_class: "B", scopes: [], reversible: true, rollback_procedure: "r", idempotent_external: false,
      timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "SF12W_TOKEN", output_trust: "internal", transport: counting(calls)
    });
    const run = (overwrite: boolean) => gateway.execute({ identity, tool_id: "dropbox", action: "upload_file", parameters: { path: "/a.txt", content: `x ${MARKER}`, overwrite }, idempotency_key: `k-dbx-${String(overwrite)}` });
    expect(await run(true)).toEqual({ ok: false, reason: REASON });
    expect(await run(false)).toMatchObject({ ok: true });
  });
});

describe("hvilke handlinger regnes som overskriving", () => {
  it.each([
    ["x", "update_task"], ["x", "edit_message"], ["x", "patch_record"], ["x", "replace_content"], ["x", "set_status"], ["x", "upsert_env"], ["x", "rename"], ["x", "contacts_update"], ["x", "light_set"], ["growth_gbp", "reply_to_review"]
  ])("%s.%s overskriver", (tool, action) => {
    expect(overwritesExistingContent(tool, action, {})).toBe(true);
  });

  it.each([
    ["x", "send"], ["x", "send_mail"], ["x", "create_task"], ["x", "notify"], ["x", "add_comment"], ["x", "reply"], ["x", "reset_rule_tuning"], ["x", "append_row"], ["x", "record_feedback"], ["x", "delete_event"], ["x", "merge_pr"], ["x", "reply_to_review"]
  ])("%s.%s overskriver ikke", (tool, action) => {
    expect(overwritesExistingContent(tool, action, {})).toBe(false);
  });

  it("dropbox-opplasting overskriver bare med `overwrite: true`", () => {
    expect(overwritesExistingContent("dropbox", "upload_file", { overwrite: true })).toBe(true);
    for (const parameters of [{}, { overwrite: false }, { overwrite: "true" }]) expect(overwritesExistingContent("dropbox", "upload_file", parameters)).toBe(false);
    expect(overwritesExistingContent("drive", "upload_file", { overwrite: true })).toBe(false);
  });
});

describe("parametere som ikke lar seg lese", () => {
  it("regnes som at de bærer en markør (lukket ved tvil)", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(carriesRedactionMarker(cyclic)).toBe(true);
    expect(carriesRedactionMarker({ text: "uten markør" })).toBe(false);
    expect(carriesRedactionMarker(undefined)).toBe(false);
  });
});

describe("avslaget forklares som ikke-retrybart", () => {
  it("modellen får vite at markøren ikke kan skrives tilbake, og at den ikke skal prøve igjen", () => {
    const explained = explainToolFailure(REASON, { tool_id: "todoist", action: "update_task" });
    expect(explained.retry).toBe("never");
    expect(explained.message).toContain("redigert");
    expect(explained.message).toContain("update_task");
  });
});
