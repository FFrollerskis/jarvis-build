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
  connectorRefRevocationState,
  revocationAwareSecrets,
  type ClassDNotification,
  type ClassDNotifier,
  type ToolDefinition,
  type ToolTransport
} from "@jarvis/tool-gateway";

/**
 * WP-SECFIX3 fix1 F11: en gruppesjekk («er noen ref i konnektorens gruppe tilbakekalt?») er EN lesing mot `owner_control_state`, uansett hvor stor gruppen er. Før var det en spørring per ref per sjekk (Microsoft-gruppen på 6: 14 spørringer for en lesing og
 * 22 for en klasse D-handling, mot 4 og 7 for en gruppe på 1). Her telles spørringene gjennom en pool-wrapper på `OwnerControls` (kun eierkontrollenes egne lesinger telles) mens ekte `PolicyGateway`/`ToolGateway` kjører mot ekte Postgres,
 * og semantikken (en tilbakekalt ref i gruppen stopper, en feil i lesingen stopper også) bevises mot de samme radene.
 */
interface Call { sql: string; params: unknown[] }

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

/** Klasse A (lesing): ingen godkjenning, ingen pipeline. */
function readTool(tool_id: string, credential_ref: string, transport: ToolTransport): ToolDefinition {
  return {
    tool_id, action: "read", description: "test", input_schema: passthroughSchema, capability_class: "A", scopes: [], reversible: true,
    idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref, output_trust: "external", transport
  } as unknown as ToolDefinition;
}

/** Komplett klasse D-kjede, slik at start-sjekken, hemmelighetslesingen og den live re-sjekken rett før leverandørkallet alle kjører. */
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
const identity: IdentityContext = { person_id: OWNER, tenant_id: "tenant-a", memory_space_id: "home", session_id: "sess-secfix3-queries", device_id: "dev-pc", channel: "api", auth_strength: "active" };
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let controls: OwnerControls;
let policy: PolicyGateway;
let counter = 0;
const nextKey = (prefix: string) => `${prefix}-${Date.now()}-${(counter += 1)}`;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix3-q-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_secfix3q LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await adminPool.query("GRANT jarvis_app TO jarvis_secfix3q");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-a','Eier','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-owner','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-owner','tenant-a');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_secfix3q", password: "pw2" });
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

const base = { name: "t", get: async () => "cred" };

/** En pool som sender videre til den ekte og tar opp hver spørring: gis KUN til `OwnerControls` (kill switch og gatewayens egen database er ikke telt). */
function countingPool(target: pg.Pool, sink: Call[]): pg.Pool {
  return { query: (sql: string, params?: unknown[]) => { sink.push({ sql: String(sql), params: params ?? [] }); return target.query(sql, params); } } as unknown as pg.Pool;
}

/** En gateway over ekte `PolicyGateway` og den revokasjonsbevisste leseren, med telte eierkontroller (leseren er den andre gruppesjekken per kall). */
function countedGateway(): { g: ToolGateway; calls: Call[]; counted: OwnerControls } {
  const calls: Call[] = [];
  const counted = new OwnerControls(new KillSwitch(appPool), countingPool(appPool, calls), { owner_person_id: OWNER });
  const g = new ToolGateway(appPool, policy, revocationAwareSecrets(base, counted), counted, undefined, { classDPipeline: { enforce: true, notifier: new FakeNotifier() } });
  return { g, calls, counted };
}
const revocationReads = (calls: Call[]): Call[] => calls.filter((c) => c.params[0] === "credential_revocation");

async function revoke(ref: string): Promise<void> { await controls.revokeCredentialDurable(ref, "secfix3-test", OWNER); }
async function restore(ref: string): Promise<void> { await controls.restoreCredentialDurable(ref, OWNER); }

/** Én ref per distinkte gruppestørrelse i registeret (pluss en ref ingen konnektor kjenner: gruppe på 1), så testen dekker hele spennet og ikke bare et utvalgt tilfelle. */
function refsByGroupSize(): Map<number, string> {
  const bySize = new Map<number, string>();
  for (const def of CONNECTOR_REGISTRY) {
    if (def.category === "backlog") continue;
    for (const ref of def.credential_refs) {
      const size = connectorRefGroup(ref).length;
      if (!bySize.has(size)) bySize.set(size, ref);
    }
  }
  if (!bySize.has(1)) bySize.set(1, "JARVIS_UKJENT_GRUPPE_TEST");
  return bySize;
}

describe("antall spørringer per execute() er uavhengig av gruppestørrelsen", () => {
  it("registeret har grupper av flere størrelser, og den største er minst fem refs (ellers sier testene under ingenting)", () => {
    const sizes = [...refsByGroupSize().keys()].sort((a, b) => a - b);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    expect(sizes[0]).toBe(1);
    expect(sizes[sizes.length - 1]).toBeGreaterThanOrEqual(5);
  });

  it("klasse A (lesing): nøyaktig to tilbakekallingslesinger (start-sjekken og leseren) for HVER gruppestørrelse, hver med hele gruppen i en `ANY`", async () => {
    for (const [size, ref] of refsByGroupSize()) {
      const { g, calls } = countedGateway();
      const transport = new CountingTransport();
      g.register(readTool("test_a", ref, transport));
      const r = await g.execute({ identity, tool_id: "test_a", action: "read", parameters: {} });
      expect(r.ok, `gruppe på ${size} (${ref})`).toBe(true);
      expect(transport.vendorCalls).toBe(1);
      const reads = revocationReads(calls);
      expect(reads, `gruppe på ${size} (${ref}): ${reads.length} lesinger`).toHaveLength(2);
      for (const read of reads) {
        expect(read.params[1], `gruppe på ${size}`).toEqual(connectorRefGroup(ref));
        expect(read.sql.replace(/\s+/g, " ")).toContain("ANY($2");
      }
    }
  }, 120_000);

  it("klasse D: nøyaktig tre tilbakekallingslesinger (start, leser, live re-sjekk rett før leverandørkallet) for HVER gruppestørrelse", async () => {
    for (const [size, ref] of refsByGroupSize()) {
      const { g, calls } = countedGateway();
      const transport = new CountingTransport();
      g.register(governedTool("test_d", ref, transport));
      const r = await g.execute({ identity, tool_id: "test_d", action: "mutate", parameters: {}, idempotency_key: nextKey("q") });
      expect(r.ok, `gruppe på ${size} (${ref}): ${JSON.stringify(r)}`).toBe(true);
      expect(transport.mutations).toBe(1);
      const reads = revocationReads(calls);
      expect(reads, `gruppe på ${size} (${ref}): ${reads.length} lesinger`).toHaveLength(3);
      for (const read of reads) expect(read.params[1], `gruppe på ${size}`).toEqual(connectorRefGroup(ref));
    }
  }, 120_000);

  it("totalt antall eierkontroll-lesinger vokser ikke med gruppen: den største gruppen koster det samme som en gruppe på 1 (klasse A og D)", async () => {
    const sizes = [...refsByGroupSize().entries()].sort(([a], [b]) => a - b);
    const smallest = sizes[0]?.[1] as string;
    const largest = sizes[sizes.length - 1]?.[1] as string;
    const totals: Record<string, number[]> = { A: [], D: [] };
    for (const ref of [smallest, largest]) {
      const a = countedGateway();
      a.g.register(readTool("test_a", ref, new CountingTransport()));
      await a.g.execute({ identity, tool_id: "test_a", action: "read", parameters: {} });
      totals["A"]?.push(a.calls.length);
      const d = countedGateway();
      d.g.register(governedTool("test_d", ref, new CountingTransport()));
      await d.g.execute({ identity, tool_id: "test_d", action: "mutate", parameters: {}, idempotency_key: nextKey("q") });
      totals["D"]?.push(d.calls.length);
    }
    expect(totals["A"]?.[1]).toBe(totals["A"]?.[0]);
    expect(totals["D"]?.[1]).toBe(totals["D"]?.[0]);
  }, 120_000);
});

describe("semantikken er uendret: en tilbakekalt ref i gruppen stopper, en feil i lesingen stopper også", () => {
  const largestRef = (): string => [...refsByGroupSize().entries()].sort(([a], [b]) => b - a)[0]?.[1] as string;

  it("den SISTE refen i den største gruppen tilbakekalt: klasse A og D stoppes med credential_revoked og null leverandørkall; gjenopprettet går de gjennom", async () => {
    const ref = largestRef();
    const group = connectorRefGroup(ref);
    const last = group[group.length - 1] as string;
    const { g } = countedGateway();
    const readTransport = new CountingTransport();
    const writeTransport = new CountingTransport();
    g.register(readTool("test_a", ref, readTransport));
    g.register(governedTool("test_d", ref, writeTransport));
    await revoke(last);
    try {
      expect(await g.execute({ identity, tool_id: "test_a", action: "read", parameters: {} })).toEqual({ ok: false, reason: "credential_revoked" });
      expect(await g.execute({ identity, tool_id: "test_d", action: "mutate", parameters: {}, idempotency_key: nextKey("q") })).toEqual({ ok: false, reason: "credential_revoked" });
      expect(readTransport.vendorCalls).toBe(0);
      expect(writeTransport.vendorCalls).toBe(0);
    } finally { await restore(last); }
    expect((await g.execute({ identity, tool_id: "test_a", action: "read", parameters: {} })).ok).toBe(true);
  }, 120_000);

  it("en ref hos en ANNEN konnektor stopper ikke: bare gruppen berøres", async () => {
    const ref = largestRef();
    const outside = [...refsByGroupSize().values()].find((r) => !connectorRefGroup(ref).includes(r) && r !== ref) as string;
    expect(outside).toBeDefined();
    const { g } = countedGateway();
    g.register(readTool("test_a", ref, new CountingTransport()));
    await revoke(outside);
    try {
      expect((await g.execute({ identity, tool_id: "test_a", action: "read", parameters: {} })).ok).toBe(true);
    } finally { await restore(outside); }
  });

  it("anyConnectorRefRevoked og connectorRefRevocationState mot ekte rader: ren, tilbakekalt (hvilket som helst medlem), ren igjen", async () => {
    const ref = largestRef();
    for (const member of connectorRefGroup(ref)) {
      expect(await anyConnectorRefRevoked(controls, ref)).toBe(false);
      expect(await connectorRefRevocationState(controls, ref)).toBe("clear");
      await revoke(member);
      try {
        expect(await anyConnectorRefRevoked(controls, ref), member).toBe(true);
        expect(await connectorRefRevocationState(controls, ref), member).toBe("revoked");
      } finally { await restore(member); }
    }
    expect(await anyConnectorRefRevoked(controls, ref)).toBe(false);
  }, 60_000);

  it("rader av en ANNEN art med samme mål (frys) teller ikke som tilbakekalling", async () => {
    const ref = largestRef();
    const target = connectorRefGroup(ref)[0] as string;
    await controls.freezeConnectorDurable(target, "secfix3-test", OWNER);
    try {
      expect(await controls.isAnyRevokedDurable(connectorRefGroup(ref))).toBe(false);
      expect(await anyConnectorRefRevoked(controls, ref)).toBe(false);
    } finally { await controls.unfreezeConnectorDurable(target, OWNER); }
  });

  it("isAnyRevokedDurable mot ekte rader: tom liste er false, ukjente refs er false, ett tilbakekalt medlem blant mange er true", async () => {
    expect(await controls.isAnyRevokedDurable([])).toBe(false);
    expect(await controls.isAnyRevokedDurable(["JARVIS_FINNES_IKKE_A", "JARVIS_FINNES_IKKE_B"])).toBe(false);
    await revoke("JARVIS_BATCH_TEST_C");
    try {
      expect(await controls.isAnyRevokedDurable(["JARVIS_BATCH_TEST_A", "JARVIS_BATCH_TEST_B", "JARVIS_BATCH_TEST_C", "JARVIS_BATCH_TEST_D"])).toBe(true);
      expect(await controls.isAnyRevokedDurable(["JARVIS_BATCH_TEST_A", "JARVIS_BATCH_TEST_B"])).toBe(false);
      expect(await controls.isRevokedDurable("JARVIS_BATCH_TEST_C")).toBe(true);
    } finally { await restore("JARVIS_BATCH_TEST_C"); }
    expect(await controls.isAnyRevokedDurable(["JARVIS_BATCH_TEST_C"])).toBe(false);
  });

  it("en database som ikke svarer: gruppesjekken kaster (kalleren feiler lukket), tilstanden er `unknown`, og leseren gir `null` (med åpen leser: verdien)", async () => {
    const dead = new OwnerControls(new KillSwitch(), { query: async () => { throw new Error("db nede"); } } as unknown as pg.Pool);
    const ref = largestRef();
    await expect(anyConnectorRefRevoked(dead, ref)).rejects.toThrow("db nede");
    expect(await connectorRefRevocationState(dead, ref)).toBe("unknown");
    expect(await revocationAwareSecrets(base, dead).get(ref)).toBeNull();
    expect(await revocationAwareSecrets(base, dead, { failOpenOnError: true }).get(ref)).toBe("cred");
  });
});

describe("lesere uten gruppemetoden (fakes som kun kan `isRevokedDurable`) bruker per-ref-lesingen som før, og gruppemetoden går foran når den finnes", () => {
  it("per-ref: tilbakekalt medlem gir revoked/true, ren gir clear/false, en feil gir unknown / kastes", async () => {
    const ref = "JARVIS_MICROSOFT_REFRESH_TOKEN";
    const group = connectorRefGroup(ref);
    expect(group.length).toBeGreaterThanOrEqual(5);
    const only = (revoked: string[]) => ({ isRevokedDurable: async (r: string) => revoked.includes(r) });
    expect(await anyConnectorRefRevoked(only([group[group.length - 1] as string]), ref)).toBe(true);
    expect(await connectorRefRevocationState(only([group[group.length - 1] as string]), ref)).toBe("revoked");
    expect(await anyConnectorRefRevoked(only([]), ref)).toBe(false);
    expect(await connectorRefRevocationState(only([]), ref)).toBe("clear");
    const failing = { isRevokedDurable: async (): Promise<boolean> => { throw new Error("db nede"); } };
    await expect(anyConnectorRefRevoked(failing, ref)).rejects.toThrow("db nede");
    expect(await connectorRefRevocationState(failing, ref)).toBe("unknown");
  });

  it("gruppemetoden brukes alene når den finnes: får hele gruppen i ett kall, per-ref-metoden røres ikke, og en feil gir unknown", async () => {
    const group = connectorRefGroup("JARVIS_MICROSOFT_REFRESH_TOKEN");
    expect(group.length).toBeGreaterThanOrEqual(5);
    const seen: Array<readonly string[]> = [];
    const perRefTouched: string[] = [];
    const reader = (answer: boolean) => ({
      isRevokedDurable: async (r: string): Promise<boolean> => { perRefTouched.push(r); throw new Error("skal ikke leses per ref"); },
      isAnyRevokedDurable: async (refs: readonly string[]): Promise<boolean> => { seen.push(refs); return answer; }
    });
    expect(await anyConnectorRefRevoked(reader(true), "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe(true);
    expect(await anyConnectorRefRevoked(reader(false), "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe(false);
    expect(await connectorRefRevocationState(reader(true), "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe("revoked");
    expect(await connectorRefRevocationState(reader(false), "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe("clear");
    expect(seen).toHaveLength(4);
    for (const refs of seen) expect(refs).toEqual(group);
    expect(perRefTouched).toEqual([]);
    const failing = { isRevokedDurable: async () => false, isAnyRevokedDurable: async (): Promise<boolean> => { throw new Error("db nede"); } };
    await expect(anyConnectorRefRevoked(failing, "JARVIS_MICROSOFT_REFRESH_TOKEN")).rejects.toThrow("db nede");
    expect(await connectorRefRevocationState(failing, "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe("unknown");
    const syncThrow = { isRevokedDurable: async () => false, isAnyRevokedDurable: (): Promise<boolean> => { throw new Error("synkron feil"); } };
    expect(await connectorRefRevocationState(syncThrow, "JARVIS_MICROSOFT_REFRESH_TOKEN")).toBe("unknown");
  });
});
