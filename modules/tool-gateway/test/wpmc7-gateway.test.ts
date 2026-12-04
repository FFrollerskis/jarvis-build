import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway, type AuthorizationRequest } from "@jarvis/policy";
import { ToolGateway, type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";

/**
 * WP-MC7 K6: Tool Gateway-inngangen til authority v2. (a) `digest_exclude_parameters` følger med til Policy Gateway KUN når definisjonen har en liste (uten den er forespørselen ordrett som før), (b) eier-varselet får organisasjon/handling/mål/beløp
 * KUN med `classDPipeline.approvalSummary` (flagget PÅ); uten det er `ClassDNotification` ordrett som før (ingen ny nøkkel).
 */
const RECIPIENT = "f".repeat(64);

class Recorder implements ToolTransport {
  private pre = 0;
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    if (action === "preflight") {
      this.pre += 1;
      return { data: { ok: true } };
    }
    return { external_id: "ext-1" };
  }
}

type Overrides = { [K in keyof ToolDefinition]?: ToolDefinition[K] | undefined };
function def(overrides: Overrides, transport: ToolTransport): ToolDefinition {
  const base: ToolDefinition = {
    tool_id: "gen-d", action: "mutate", description: "test",
    input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
    capability_class: "D", scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 60, credential_ref: "GEN_D_TOKEN",
    output_trust: "internal", transport, preflight_action: "preflight", preflight_requires_target: true,
    postcondition_predicate: (after) => (after as { ok?: boolean }).ok === true
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged as unknown as ToolDefinition;
}

class FakeNotifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready() { return true; }
  async notify(n: ClassDNotification) { this.sent.push(n); }
}

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
const captured: AuthorizationRequest[] = [];
let policy: PolicyGateway;
const identity: IdentityContext = { person_id: "person-tobias", tenant_id: "tenant-a", memory_space_id: "home", session_id: "sess-mc7", device_id: "dev-pc", channel: "api", auth_strength: "active" };
const secrets = { name: "t", get: async () => "cred" };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc7g-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_mc7g LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_mc7g");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Tobias','person'), ('tenant-b','Annen','business');
    INSERT INTO people (person_id, display_name) VALUES ('person-tobias','Tobias'), ('person-annen','Annen');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-tobias','tenant-a'), ('person-annen','tenant-b');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc7g", password: "pw2" });
  const real = new PolicyGateway({
    devices: { approverFor: async () => undefined },
    nonces: { consume: async () => true },
    killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-tobias", owner_tenants: ["tenant-a"] }
  });
  policy = { authorize: (request: AuthorizationRequest) => { captured.push(request); return real.authorize(request); } } as unknown as PolicyGateway;
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const gw = (notifier: ClassDNotifier, approvalSummary?: boolean): ToolGateway =>
  new ToolGateway(appPool, policy, secrets, undefined, undefined, { classDPipeline: { enforce: true, notifier, ...(approvalSummary !== undefined ? { approvalSummary } : {}) } });

describe("A. digestExcludeParameters følger med til Policy Gateway", () => {
  it("en definisjon UTEN utelatelsesliste gir en forespørsel uten nøkkelen (ordrett som før)", async () => {
    captured.length = 0;
    const g = gw(new FakeNotifier());
    g.register(def({ tool_id: "gen-d1" }, new Recorder()));
    const result = await g.execute({ identity, tool_id: "gen-d1", action: "mutate", parameters: { note: "a" }, idempotency_key: "k-a1" });
    expect(result.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(Object.keys(captured[0] as object)).not.toContain("digestExcludeParameters");
    expect(captured[0]?.toolCall).toEqual({ tool_id: "gen-d1", action: "mutate", capability_class: "D", parameters: { note: "a" } });
  });

  it("en definisjon MED en utelatelsesliste gir den videre (så godkjenning v2 bindes til SAMME request_digest som ledgeren)", async () => {
    captured.length = 0;
    const g = gw(new FakeNotifier());
    g.register(def({ tool_id: "gen-d2", digest_exclude_parameters: ["note"] }, new Recorder()));
    await g.execute({ identity, tool_id: "gen-d2", action: "mutate", parameters: { note: "a", door: "front" }, idempotency_key: "k-a2" });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.digestExcludeParameters).toEqual(["note"]);
  });
});

describe("B. eier-varselet får sammendraget KUN med flagget", () => {
  const finance = (transport: ToolTransport): ToolDefinition => def({ tool_id: "finance", action: "submit_payment_intent" }, transport);
  const parameters = { payment_intent_id: "pi-7", expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: RECIPIENT } as Record<string, JsonValue>;

  it("uten `approvalSummary` er varselet uten ny nøkkel; med den bærer det organisasjon, handling, mål og beløp utledet av parametrene", async () => {
    const off = new FakeNotifier();
    const goff = gw(off);
    goff.register(finance(new Recorder()));
    expect((await goff.execute({ identity, tool_id: "finance", action: "submit_payment_intent", parameters, idempotency_key: "k-b1" })).ok).toBe(true);
    expect(off.sent).toHaveLength(1);
    expect(Object.keys(off.sent[0] as object)).not.toContain("approval_summary");

    const on = new FakeNotifier();
    const gon = gw(on, true);
    gon.register(finance(new Recorder()));
    expect((await gon.execute({ identity, tool_id: "finance", action: "submit_payment_intent", parameters, idempotency_key: "k-b2" })).ok).toBe(true);
    expect(on.sent[0]?.approval_summary).toEqual({ organization: "tenant-a", action: "finance.submit_payment_intent", target: RECIPIENT, amount_minor: 12_500, currency: "NOK" });
  });

  it("sammendraget bærer identitetens egen organisasjon (to tenants) og en vanlig handling har kun organisasjon og handling", async () => {
    const sent = new FakeNotifier();
    const g = gw(sent, true);
    g.register(def({ tool_id: "gen-d3" }, new Recorder()));
    await g.execute({ identity, tool_id: "gen-d3", action: "mutate", parameters: {}, idempotency_key: "k-b3" });
    expect(sent.sent[0]?.approval_summary).toEqual({ organization: "tenant-a", action: "gen-d3.mutate", target: null, amount_minor: null, currency: null });
  });
});
