import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  CONNECTOR_REGISTRY,
  ToolGateway,
  anyConnectorRefRevoked,
  connectorRefGroup,
  type ClassDNotification,
  type ClassDNotifier,
  type ConnectorDefinition,
  type ToolDefinition,
  type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * WP-SECFIX3 (L1 a): en tilbakekalt SEKUNDÆR credential-ref (refresh-token, app-nøkkel, klient-hemmelighet) stopper konnektorens verktøy med `credential_revoked` - ikke bare verktøyets egen primærref. Ekte embedded Postgres
 * (delt `owner_control_state`), ekte `OwnerControls`/`PolicyGateway`/`ToolGateway`; transporten teller leverandørkall.
 */

class CountingTransport implements ToolTransport {
  calls: string[] = [];
  state: JsonValue = { phase: "before" };
  async invoke(action: string): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls.push(action);
    if (action === "read") return { data: this.state };
    if (action === "mutate") { this.state = { phase: "after" }; return { external_id: "ext-1" }; }
    return { data: { ok: true } };
  }
  get vendorCalls(): number { return this.calls.length; }
  get mutations(): number { return this.calls.filter((c) => c === "mutate").length; }
}

const passthroughSchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];

/** Klasse A (lesing) som en ekte first-wave-leseverktøy: ingen godkjenning, ingen pipeline. */
function readTool(tool_id: string, credential_ref: string, transport: ToolTransport): ToolDefinition {
  return {
    tool_id, action: "read", description: "test", input_schema: passthroughSchema, capability_class: "A", scopes: [], reversible: true,
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref, output_trust: "external", transport
  } as unknown as ToolDefinition;
}

/** Komplett klasse D-kjede (som WP-F1-testene) slik at `liveControlDenial` kjøres rett før leverandørkallet. */
function governedTool(tool_id: string, credential_ref: string, transport: ToolTransport): ToolDefinition {
  return {
    tool_id, action: "mutate", description: "test", input_schema: passthroughSchema, capability_class: "D", scopes: [], reversible: false, rollback_procedure: "manuell rutine",
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref, output_trust: "internal", transport, preflight_action: "read", preflight_requires_target: true,
    postcondition_predicate: (after: unknown) => (after as { phase?: string }).phase === "after"
  } as unknown as ToolDefinition;
}

class FakeNotifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready() { return true; }
  async notify(n: ClassDNotification) { this.sent.push(n); }
}

const OWNER = "person-owner";
const identity: IdentityContext = { person_id: OWNER, tenant_id: "tenant-a", memory_space_id: "home", session_id: "sess-secfix3", device_id: "dev-pc", channel: "api", auth_strength: "active" };
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let controls: OwnerControls;
let policy: PolicyGateway;
let counter = 0;
const nextKey = (prefix: string) => `${prefix}-${Date.now()}-${(counter += 1)}`;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix3-gw-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_secfix3 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_secfix3");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Eier','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-a');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix3", password: "pw2" });
  const killSwitch = new KillSwitch(appPool);
  controls = new OwnerControls(killSwitch, appPool, { owner_person_id: OWNER });
  policy = new PolicyGateway({
    devices: { approverFor: async () => undefined },
    nonces: { consume: async () => true },
    killSwitch,
    authority: { owner_person_id: OWNER, owner_tenants: ["tenant-a"] }
  });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const secrets = { name: "t", get: async () => "cred" };
const gateway = (extra: { secrets?: { name: string; get(ref: string): Promise<string | null> } } = {}) =>
  new ToolGateway(appPool, policy, extra.secrets ?? secrets, controls, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() } });
const runRead = (g: ToolGateway, tool_id: string) => g.execute({ identity, tool_id, action: "read", parameters: {} });

/** Registrerer ett leseverktøy per (tool_id, primærref) og returnerer teller-transporten. */
function withTools(g: ToolGateway, tools: Array<[string, string]>): Record<string, CountingTransport> {
  const transports: Record<string, CountingTransport> = {};
  for (const [toolId, ref] of tools) {
    transports[toolId] = new CountingTransport();
    g.register(readTool(toolId, ref, transports[toolId] as CountingTransport));
  }
  return transports;
}

async function revoke(ref: string): Promise<void> { await controls.revokeCredentialDurable(ref, "secfix3-test", OWNER); }
async function restore(ref: string): Promise<void> { await controls.restoreCredentialDurable(ref, OWNER); }

describe("connectorRefGroup: hele konnektorens refs, men ikke mer", () => {
  it("en primærref gir konnektorens påkrevde + valgfrie refs (inkl. refresh-token og app-nøkkel)", () => {
    expect(connectorRefGroup("JARVIS_DROPBOX_TOKEN")).toEqual(expect.arrayContaining(["JARVIS_DROPBOX_TOKEN", "JARVIS_DROPBOX_REFRESH_TOKEN", "JARVIS_DROPBOX_APP_KEY", "JARVIS_DROPBOX_APP_SECRET"]));
    expect(connectorRefGroup("JARVIS_GITHUB_TOKEN")).toEqual(expect.arrayContaining(["JARVIS_GITHUB_TOKEN", "JARVIS_GITHUB_APP_PRIVATE_KEY"]));
  });
  it("en ref som ingen konnektor kjenner gir kun seg selv", () => {
    expect(connectorRefGroup("NOE_HELT_ANNET_ABC")).toEqual(["NOE_HELT_ANNET_ABC"]);
  });
  it("delte refs: Microsoft-refresh-token hører til både onedrive og outlook, men ikke dropbox", () => {
    const one = connectorRefGroup("JARVIS_ONEDRIVE_TOKEN");
    const outlook = connectorRefGroup("JARVIS_OUTLOOK_TOKEN");
    expect(one).toContain("JARVIS_MICROSOFT_REFRESH_TOKEN");
    expect(outlook).toContain("JARVIS_MICROSOFT_REFRESH_TOKEN");
    expect(one).not.toContain("JARVIS_DROPBOX_REFRESH_TOKEN");
  });
  it("hver ref i registeret gir en gruppe som inneholder refen selv", () => {
    for (const def of CONNECTOR_REGISTRY) for (const ref of [...def.credential_refs, ...(def.optional_credential_refs ?? [])]) expect(connectorRefGroup(ref), `${def.id}/${ref}`).toContain(ref);
  });
});

describe("connectorRefGroup/anyConnectorRefRevoked over et syntetisk register: delte valgfrie refs og backlog", () => {
  const def = (id: string, category: string, required: string[], optional: string[] = []): ConnectorDefinition =>
    ({ id, category, credential_refs: required, optional_credential_refs: optional }) as unknown as ConnectorDefinition;
  const registry: ConnectorDefinition[] = [
    def("alfa", "productivity", ["JARVIS_ALFA_TOKEN"], ["JARVIS_DELT_VALGFRI"]),
    def("beta", "productivity", ["JARVIS_BETA_TOKEN"], ["JARVIS_DELT_VALGFRI"]),
    def("gamma_backlog", "backlog", ["JARVIS_ALFA_TOKEN"], ["JARVIS_KUN_BACKLOG"])
  ];
  const revokedSet = (...refs: string[]) => ({ isRevokedDurable: async (ref: string) => refs.includes(ref) });

  it("en påkrevd ref gir konnektorens påkrevde og valgfrie refs, men aldri en backlog-oppførings (ikke bygd)", () => {
    expect([...connectorRefGroup("JARVIS_ALFA_TOKEN", registry)].sort()).toEqual(["JARVIS_ALFA_TOKEN", "JARVIS_DELT_VALGFRI"]);
  });

  it("en delt VALGFRI ref trekker ikke inn noen konnektor: gruppen er kun refen selv", () => {
    expect(connectorRefGroup("JARVIS_DELT_VALGFRI", registry)).toEqual(["JARVIS_DELT_VALGFRI"]);
  });

  it("tilbakekalt påkrevd ref hos alfa stopper alfa, men verken beta eller den delte valgfrie refen", async () => {
    const controls = revokedSet("JARVIS_ALFA_TOKEN");
    expect(await anyConnectorRefRevoked(controls, "JARVIS_ALFA_TOKEN", registry)).toBe(true);
    expect(await anyConnectorRefRevoked(controls, "JARVIS_BETA_TOKEN", registry)).toBe(false);
    expect(await anyConnectorRefRevoked(controls, "JARVIS_DELT_VALGFRI", registry)).toBe(false);
  });

  it("tilbakekalt delt valgfri ref stopper begge konnektorene som bruker den", async () => {
    const controls = revokedSet("JARVIS_DELT_VALGFRI");
    expect(await anyConnectorRefRevoked(controls, "JARVIS_ALFA_TOKEN", registry)).toBe(true);
    expect(await anyConnectorRefRevoked(controls, "JARVIS_BETA_TOKEN", registry)).toBe(true);
  });
});

describe("L1 a: en tilbakekalt sekundær ref stopper konnektorens verktøy (null leverandørkall)", () => {
  it("Dropbox: refresh-token tilbakekalt -> credential_revoked, null leverandørkall; gjenopprettet -> kall går gjennom", async () => {
    const g = gateway();
    const t = withTools(g, [["dropbox", "JARVIS_DROPBOX_TOKEN"]]);
    expect((await runRead(g, "dropbox")).ok).toBe(true);
    expect(t["dropbox"]?.vendorCalls).toBe(1);
    await revoke("JARVIS_DROPBOX_REFRESH_TOKEN");
    try {
      const r = await runRead(g, "dropbox");
      expect(r).toEqual({ ok: false, reason: "credential_revoked" });
      expect(t["dropbox"]?.vendorCalls).toBe(1); // ikke ett kall til
    } finally { await restore("JARVIS_DROPBOX_REFRESH_TOKEN"); }
    expect((await runRead(g, "dropbox")).ok).toBe(true);
    expect(t["dropbox"]?.vendorCalls).toBe(2);
  });

  it("Dropbox: app-nøkkel og app-hemmelighet tilbakekalt stopper også", async () => {
    for (const ref of ["JARVIS_DROPBOX_APP_KEY", "JARVIS_DROPBOX_APP_SECRET"]) {
      const g = gateway();
      const t = withTools(g, [["dropbox", "JARVIS_DROPBOX_TOKEN"]]);
      await revoke(ref);
      try {
        expect(await runRead(g, "dropbox"), ref).toEqual({ ok: false, reason: "credential_revoked" });
        expect(t["dropbox"]?.vendorCalls, ref).toBe(0);
      } finally { await restore(ref); }
    }
  });

  it("delt Microsoft-refresh-token: stopper BÅDE onedrive og outlook, men ikke dropbox", async () => {
    const g = gateway();
    const t = withTools(g, [["onedrive", "JARVIS_ONEDRIVE_TOKEN"], ["microsoft_outlook", "JARVIS_OUTLOOK_TOKEN"], ["dropbox", "JARVIS_DROPBOX_TOKEN"]]);
    await revoke("JARVIS_MICROSOFT_REFRESH_TOKEN");
    try {
      expect(await runRead(g, "onedrive")).toEqual({ ok: false, reason: "credential_revoked" });
      expect(await runRead(g, "microsoft_outlook")).toEqual({ ok: false, reason: "credential_revoked" });
      expect((await runRead(g, "dropbox")).ok).toBe(true);
      expect(t["onedrive"]?.vendorCalls).toBe(0);
      expect(t["microsoft_outlook"]?.vendorCalls).toBe(0);
    } finally { await restore("JARVIS_MICROSOFT_REFRESH_TOKEN"); }
  });

  it("ingen overblokkering: en tilbakekalt Google-token stopper kalender og drive, ikke e-post (egen token)", async () => {
    const g = gateway();
    const t = withTools(g, [["calendar", "JARVIS_GOOGLE_TOKEN"], ["drive", "JARVIS_GOOGLE_TOKEN"], ["email", "JARVIS_EMAIL_TOKEN"]]);
    await revoke("JARVIS_GOOGLE_TOKEN");
    try {
      expect(await runRead(g, "calendar")).toEqual({ ok: false, reason: "credential_revoked" });
      expect(await runRead(g, "drive")).toEqual({ ok: false, reason: "credential_revoked" });
      expect((await runRead(g, "email")).ok).toBe(true);
      expect(t["email"]?.vendorCalls).toBe(1);
    } finally { await restore("JARVIS_GOOGLE_TOKEN"); }
  });

  it("GitHub: privatnøkkelen til appen (valgfri ref) tilbakekalt stopper github-verktøyet", async () => {
    const g = gateway();
    const t = withTools(g, [["github", "JARVIS_GITHUB_TOKEN"]]);
    await revoke("JARVIS_GITHUB_APP_PRIVATE_KEY");
    try {
      expect(await runRead(g, "github")).toEqual({ ok: false, reason: "credential_revoked" });
      expect(t["github"]?.vendorCalls).toBe(0);
    } finally { await restore("JARVIS_GITHUB_APP_PRIVATE_KEY"); }
  });

  it("verktøyets EGEN ref tilbakekalt stopper fortsatt (uendret), og en ref ingen konnektor kjenner stopper kun seg selv", async () => {
    const g = gateway();
    const t = withTools(g, [["dropbox", "JARVIS_DROPBOX_TOKEN"], ["ukjent_verktoy", "JARVIS_UKJENT_REF_TEST"]]);
    await revoke("JARVIS_DROPBOX_TOKEN");
    try { expect(await runRead(g, "dropbox")).toEqual({ ok: false, reason: "credential_revoked" }); } finally { await restore("JARVIS_DROPBOX_TOKEN"); }
    await revoke("JARVIS_UKJENT_REF_TEST");
    try { expect(await runRead(g, "ukjent_verktoy")).toEqual({ ok: false, reason: "credential_revoked" }); } finally { await restore("JARVIS_UKJENT_REF_TEST"); }
    expect(t["dropbox"]?.vendorCalls).toBe(0);
  });

  it("live re-sjekk rett før leverandørkallet (klasse D): en sekundær ref tilbakekalt ETTER start-sjekken stopper mutasjonen", async () => {
    const transport = new CountingTransport();
    let armed = false;
    // Hemmelighetslesingen skjer ETTER start-sjekkene og FØR leverandørkallet: tilbakekallingen lander mellom dem.
    const racingSecrets = { name: "t", get: async () => { if (armed) { armed = false; await revoke("JARVIS_DROPBOX_REFRESH_TOKEN"); } return "cred"; } };
    const g = gateway({ secrets: racingSecrets });
    g.register(governedTool("dropbox", "JARVIS_DROPBOX_TOKEN", transport));
    armed = true;
    try {
      const r = await g.execute({ identity, tool_id: "dropbox", action: "mutate", parameters: {}, idempotency_key: nextKey("live") });
      expect(r.ok).toBe(false);
      expect((r as { reason?: string }).reason).toBe("credential_revoked");
      expect(transport.mutations).toBe(0);
    } finally { await restore("JARVIS_DROPBOX_REFRESH_TOKEN"); }
  });
});

describe("D-166 (startsjekken): selvgjenopprettings-handlingene stoppes ikke av en tilbakekalt delt intern ref", () => {
  const INTERNAL_REF = "JARVIS_BUSINESS_INTERNAL_TOKEN"; // delt av owner_controls, executive og situations
  const ownerTool = (action: string, transport: ToolTransport): ToolDefinition => ({ ...readTool("owner_controls", INTERNAL_REF, transport), action });

  it("get_control_state og restore_credential går gjennom selv om refen er tilbakekalt (ellers et enveislås); revoke_credential og freeze_connector stoppes", async () => {
    const g = gateway();
    const transport = new CountingTransport();
    for (const action of ["get_control_state", "restore_credential", "revoke_credential", "freeze_connector"]) g.register(ownerTool(action, transport));
    await revoke(INTERNAL_REF);
    try {
      expect((await g.execute({ identity, tool_id: "owner_controls", action: "get_control_state", parameters: {} })).ok).toBe(true);
      expect((await g.execute({ identity, tool_id: "owner_controls", action: "restore_credential", parameters: {} })).ok).toBe(true);
      expect(await g.execute({ identity, tool_id: "owner_controls", action: "revoke_credential", parameters: {} })).toEqual({ ok: false, reason: "credential_revoked" });
      expect(await g.execute({ identity, tool_id: "owner_controls", action: "freeze_connector", parameters: {} })).toEqual({ ok: false, reason: "credential_revoked" });
    } finally { await restore(INTERNAL_REF); }
    expect(transport.vendorCalls).toBe(2); // kun de to selvgjenopprettings-handlingene nådde transporten
  });
});
