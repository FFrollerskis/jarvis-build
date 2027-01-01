import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JsonValue } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ToolGateway, listLedgerQueue, resolveLedgerEntry, shortFingerprint, type LedgerQueueEntry, type ResolveLedgerInput, type ToolDefinition, type ToolTransport } from "../src/index.ts";
import { NO_STATE_TAG, currentStateTag } from "./support/ledger-tag.ts";

/**
 * WP-LEDGERH1: eierens avgjørelse gjelder raden eieren SÅ. Køen gir hver rad en `state_tag` (digest over nøkkel, status, `executed_at` med full mikrosekundpresisjon og `postcondition_reason`); avgjørelsen sammenligner den mot raden i samme
 * `FOR UPDATE`-transaksjon. Bevist mot embedded Postgres og en EKTE `ToolGateway`: re-arm, ny årsak, nytt tidspunkt (under millisekundet), en annen rads merkelapp og en manglende merkelapp endrer ingenting; riktig merkelapp virker; 20
 * samtidige avgjørelser gir nøyaktig én.
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let base: { host: string; port: number; database: string };
let policy: PolicyGateway;
const TENANT = "tenant-ledgerh1";
const OWNER = "person-owner-h1";
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "sess-h1", device_id: "dev-h1", channel: "web", auth_strength: "signed" };
const ownerGate = (who: IdentityContext): boolean => who.person_id === OWNER;
const secrets = { name: "t", get: async () => "cred" };
/** Sentinel-tekster som IKKE må dukke opp i revisjonen av et avslag. */
const EXTERNAL = "ref-syntetisk-h1";
const NOTE = "merknad-syntetisk-h1";

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-h1-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_h1 LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_h1");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','H1','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Owner');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_h1", password: "pw2" });
  policy = new PolicyGateway({ devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [TENANT] } });
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

/** Transporten står til testen slipper den: et ekte, pågående leverandørkall (raden er `reserved`). */
class Held implements ToolTransport {
  private release!: () => void;
  private started!: () => void;
  readonly entered = new Promise<void>((resolve) => { this.started = resolve; });
  private readonly gate = new Promise<void>((resolve) => { this.release = resolve; });
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> { this.started(); await this.gate; return { external_id: "ext-sent" }; }
  finish(): void { this.release(); }
}
const definition = (transport: ToolTransport): ToolDefinition => ({
  tool_id: "h1", action: "mutate", description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
  capability_class: "B", scopes: [], reversible: true, rollback_procedure: "sjekk hos leverandoeren", idempotent_external: false, timeout_ms: 60_000, rate_limit_per_minute: 100_000,
  credential_ref: "H1_TOKEN", output_trust: "internal", transport
});
const gateway = (transport: ToolTransport = new Held()): ToolGateway => {
  const g = new ToolGateway(app, policy, secrets);
  g.register(definition(transport));
  return g;
};
const deps = (g: ToolGateway = gateway()) => ({ pool: app, gateway: g, ownerGate });
const newKey = (): string => `k-${randomUUID()}`;
/** En rad som venter på eierens avgjørelse, satt inn av administrator (som en tidligere utførelse ville etterlatt den). */
async function seed(key: string, status = "unverified", reason: string | null = "postcondition_unverified:no_readback", ageSeconds = 6_000, toolId = "h1"): Promise<void> {
  await admin.query(
    `INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at, postcondition_reason, external_id)
     VALUES ($1, $2, $7, 'mutate', $3, date_trunc('second', now()) - make_interval(secs => $4) + interval '1 microsecond', $5, $6)`,
    [TENANT, key, status, ageSeconds, reason, EXTERNAL, toolId]
  );
}
const rowOf = async (key: string): Promise<Record<string, unknown>> =>
  (await admin.query("SELECT status, postcondition_reason, executed_at::text AS executed_at, resolution, resolved_by, resolved_at::text AS resolved_at FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key])).rows[0] as Record<string, unknown>;
const listed = async (key: string): Promise<LedgerQueueEntry> => {
  const entry = (await listLedgerQueue(app, TENANT, gateway(), { limit: 200 })).entries.find((e) => e.idempotency_key === key);
  expect(entry, `${key} står i køen`).toBeDefined();
  return entry as LedgerQueueEntry;
};
const tagOf = async (key: string): Promise<string> => (await listed(key)).state_tag;
const input = (key: string, stateTag: string, resolution: "executed" | "not_executed" = "not_executed"): ResolveLedgerInput => ({ idempotency_key: key, resolution, provider_checked: true, note: NOTE, state_tag: stateTag });
const audits = async (type: string, key: string) =>
  (await admin.query("SELECT decision, reason, tool_id, action, person_id, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND payload->>'key_fp' = $3 ORDER BY audit_id", [TENANT, type, shortFingerprint(key)])).rows as
    Array<{ decision: string; reason: string; tool_id: string; action: string; person_id: string; payload: Record<string, unknown> }>;
const stateChanged = (status: string) => ({ ok: false, reason: "state_changed", status });

describe("køens merkelapp", () => {
  it("hver rad får en 32-tegns hex-merkelapp som er stabil til raden endres og ulik mellom ellers like rader", async () => {
    const [a, b] = [newKey(), newKey()];
    await seed(a);
    await seed(b);
    await admin.query("UPDATE tool_executions SET executed_at = (SELECT executed_at FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2) WHERE tenant_id = $1 AND idempotency_key = $3", [TENANT, a, b]);
    const first = await tagOf(a);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(await tagOf(a)).toBe(first);
    expect(await tagOf(b)).toMatch(/^[0-9a-f]{32}$/);
    expect(await tagOf(b)).not.toBe(first); // samme status, årsak og tidspunkt: merkelappen er bundet til nøkkelen
  });
});

describe("avgjørelsen gjelder kun tilstanden eieren så", () => {
  it("riktig merkelapp virker: raden får utfallet og revisjonen sier ALLOW", async () => {
    const key = newKey();
    await seed(key);
    const result = await resolveLedgerEntry(deps(), identity, input(key, await tagOf(key), "executed"));
    expect(result).toMatchObject({ ok: true, from_status: "unverified", to_status: "succeeded" });
    expect(await rowOf(key)).toMatchObject({ status: "succeeded", resolution: "executed", resolved_by: OWNER });
    expect((await audits("tool.ledger_resolved", key)).map((a) => a.decision)).toEqual(["ALLOW"]);
    expect(await audits("tool.ledger_resolve_rejected", key)).toEqual([]);
  });

  it("virker også når årsaken har tegn køen renser i `reason` (merkelappen regnes av den RÅ årsaken i begge ender)", async () => {
    const key = newKey();
    await seed(key, "unverified", "postcondition_unverified: linje 1\nlinje 2 (å)");
    expect((await listed(key)).reason).toBe("postcondition_unverified:_linje_1_linje_2____");
    expect((await resolveLedgerEntry(deps(), identity, input(key, await tagOf(key)))).ok).toBe(true);
  });

  it("RE-ARMERT rad (gammelt skjema fra en annen enhet): raden er avgjort «ikke utført», kjørt på nytt under samme nøkkel og uavklart igjen - den gamle merkelappen endrer ingenting", async () => {
    const key = newKey();
    await seed(key);
    const seen = await tagOf(key); // skjemaet som ble liggende åpent
    expect((await resolveLedgerEntry(deps(), identity, input(key, seen, "not_executed"))).ok).toBe(true);
    const held = new Held();
    const g = gateway(held);
    const running = g.execute({ identity, tool_id: "h1", action: "mutate", parameters: {}, idempotency_key: key });
    await held.entered; // re-armet: raden er `reserved` igjen (nytt tidspunkt, ingen årsak)
    await admin.query("UPDATE tool_executions SET executed_at = now() - interval '20 minutes' WHERE tenant_id = $1 AND idempotency_key = $2 AND status = 'reserved'", [TENANT, key]);
    const before = await rowOf(key);
    expect(before).toMatchObject({ status: "reserved", resolution: null });
    expect(await resolveLedgerEntry(deps(g), identity, input(key, seen, "not_executed"))).toEqual(stateChanged("reserved"));
    expect(await rowOf(key)).toEqual(before);
    expect(await audits("tool.ledger_resolved", key)).toHaveLength(1); // kun den første
    held.finish();
    await running;
  });

  it("samme status og tidspunkt, ny ÅRSAK: avvist", async () => {
    const key = newKey();
    await seed(key);
    const seen = await tagOf(key);
    await admin.query("UPDATE tool_executions SET postcondition_reason = 'postcondition_unverified:other' WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key]);
    const before = await rowOf(key);
    expect(await resolveLedgerEntry(deps(), identity, input(key, seen))).toEqual(stateChanged("unverified"));
    expect(await rowOf(key)).toEqual(before);
    expect((await resolveLedgerEntry(deps(), identity, input(key, await tagOf(key)))).ok).toBe(true); // merkelappen fra den nye lesingen virker
  });

  it("samme status og årsak, nytt `executed_at` UNDER millisekundet (som drivere runder bort): avvist", async () => {
    const key = newKey();
    await seed(key);
    const seen = await tagOf(key);
    const driverTime = async (): Promise<number> => ((await admin.query("SELECT executed_at FROM tool_executions WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key])).rows[0] as { executed_at: Date }).executed_at.getTime();
    const beforeMs = await driverTime();
    await admin.query("UPDATE tool_executions SET executed_at = executed_at + interval '1 microsecond' WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key]);
    expect(await driverTime()).toBe(beforeMs); // en merkelapp på millisekunder ville sett «uendret»
    const before = await rowOf(key);
    expect(await resolveLedgerEntry(deps(), identity, input(key, seen))).toEqual(stateChanged("unverified"));
    expect(await rowOf(key)).toEqual(before);
  });

  it("status endret av sveipet (reserved -> unknown_outcome): den gamle merkelappen gjelder ikke lenger", async () => {
    const key = newKey();
    await seed(key, "reserved", null);
    const seen = await tagOf(key);
    await admin.query("UPDATE tool_executions SET status = 'unknown_outcome', status_before_reconcile = 'reserved', reconciled_at = now(), reconcile_basis = 'reserved_ttl_exceeded' WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT, key]);
    expect(await resolveLedgerEntry(deps(), identity, input(key, seen))).toEqual(stateChanged("unknown_outcome"));
    expect((await rowOf(key))["resolution"]).toBeNull();
  });

  it("merkelappen avhenger ikke av sesjonens tidssone eller datoformat (køen og avgjørelsen kan gå på ulikt konfigurerte tilkoblinger)", async () => {
    const key = newKey();
    await seed(key);
    const pool = (options: string): pg.Pool => new pg.Pool({ ...base, user: "jarvis_h1", password: "pw2", options });
    const east = pool("-c timezone=Pacific/Kiritimati -c datestyle=German,DMY");
    const west = pool("-c timezone=America/Adak -c datestyle=SQL,MDY");
    try {
      const entry = (await listLedgerQueue(east, TENANT, gateway(), { limit: 200 })).entries.find((e) => e.idempotency_key === key);
      expect(entry?.state_tag).toBe(await tagOf(key));
      expect(await resolveLedgerEntry({ ...deps(), pool: west }, identity, input(key, entry!.state_tag))).toMatchObject({ ok: true });
    } finally {
      await east.end();
      await west.end();
    }
  });

  it("rekkefølgen er avslaget for utdatert merkelapp FØR aldersgulvet: en ung `reserved`-rad gir `state_changed` for feil merkelapp og `resolve_too_early` for den riktige", async () => {
    const key = newKey();
    await seed(key, "reserved", null, 30);
    const right = await currentStateTag(admin, TENANT, key);
    expect(await resolveLedgerEntry(deps(), identity, input(key, NO_STATE_TAG))).toEqual(stateChanged("reserved"));
    expect(await resolveLedgerEntry(deps(), identity, input(key, right))).toEqual({ ok: false, reason: "resolve_too_early", status: "reserved" });
    expect((await rowOf(key))["resolution"]).toBeNull();
  });

  it("rekkefølgen er avslaget for utdatert merkelapp FØR step-up: en usignert økt på en klasse D-rad (ukjent verktøy) får `state_changed` for feil merkelapp og step-up-kravet for den riktige", async () => {
    const key = newKey();
    await seed(key, "unverified", "postcondition_unverified:no_readback", 6_000, "h_ukjent");
    const unsigned: IdentityContext = { ...identity, auth_strength: "active" };
    expect(await resolveLedgerEntry(deps(), unsigned, input(key, NO_STATE_TAG))).toEqual(stateChanged("unverified"));
    expect(await resolveLedgerEntry(deps(), unsigned, input(key, await tagOf(key)))).toEqual({ ok: false, reason: "step_up_required:signed_device_session" });
    expect((await rowOf(key))["resolution"]).toBeNull();
    expect((await audits("tool.ledger_resolve_rejected", key)).map((a) => a.reason)).toEqual(["state_changed"]); // step-up-avslaget er ikke en ny revisjonstype
  });

  it("merkelappen til en ANNEN rad åpner ikke denne", async () => {
    const [a, b] = [newKey(), newKey()];
    await seed(a);
    await seed(b);
    expect(await resolveLedgerEntry(deps(), identity, input(a, await tagOf(b)))).toEqual(stateChanged("unverified"));
    expect((await rowOf(a))["resolution"]).toBeNull();
    expect((await rowOf(b))["resolution"]).toBeNull();
  });

  it("avslaget revideres uten innhold (kun avtrykk og faste koder; ingen nøkkel, referanse, årsak eller merknad)", async () => {
    const key = newKey();
    await seed(key);
    expect(await resolveLedgerEntry(deps(), identity, input(key, "0".repeat(32), "executed"))).toEqual(stateChanged("unverified"));
    const rows = await audits("tool.ledger_resolve_rejected", key);
    expect(rows).toEqual([{ decision: "DENY", reason: "state_changed", tool_id: "h1", action: "mutate", person_id: OWNER, payload: { key_fp: shortFingerprint(key), current_status: "unverified", resolution: "executed" } }]);
    const all = JSON.stringify((await admin.query("SELECT * FROM audit_events WHERE tenant_id = $1 AND type = 'tool.ledger_resolve_rejected'", [TENANT])).rows);
    for (const needle of [key, EXTERNAL, NOTE, "postcondition_unverified"]) expect(all, needle).not.toContain(needle);
  });

  it("en allerede avsluttet rad er fortsatt `not_resolvable` (også med gammel merkelapp), og det gamle forsøket revideres", async () => {
    const key = newKey();
    await seed(key);
    const seen = await tagOf(key);
    expect((await resolveLedgerEntry(deps(), identity, input(key, seen))).ok).toBe(true);
    expect(await resolveLedgerEntry(deps(), identity, input(key, seen, "executed"))).toEqual({ ok: false, reason: "not_resolvable", status: "failed" });
    expect((await rowOf(key))["resolution"]).toBe("not_executed");
    expect((await audits("tool.ledger_resolve_rejected", key)).map((a) => a.decision)).toEqual(["DENY"]);
  });

  it("uten en velformet merkelapp leses og skrives ingenting: `invalid_state_tag` for manglende, feil type og feil form; en ukjent nøkkel er fortsatt `not_found`", async () => {
    const key = newKey();
    await seed(key);
    const good = await tagOf(key);
    for (const bad of [undefined, null, 7, ["0".repeat(32)], "", good.slice(1), `${good}0`, good.toUpperCase(), `${good.slice(0, 31)}g`, ` ${good}`]) {
      const result = await resolveLedgerEntry(deps(), identity, { ...input(key, good), state_tag: bad as string });
      expect(result, JSON.stringify(bad)).toEqual({ ok: false, reason: "invalid_state_tag" });
    }
    expect((await rowOf(key))["resolution"]).toBeNull();
    expect(await audits("tool.ledger_resolve_rejected", key)).toEqual([]);
    expect(await resolveLedgerEntry(deps(), identity, input(newKey(), good))).toEqual({ ok: false, reason: "not_found" });
  });

  it("20 samtidige avgjørelser med samme merkelapp: nøyaktig ÉN lykkes, resten avvises uten å endre noe", async () => {
    const key = newKey();
    await seed(key);
    const tag = await tagOf(key);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => resolveLedgerEntry(deps(), identity, input(key, tag, i % 2 === 0 ? "executed" : "not_executed"))));
    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    for (const lost of results.filter((r) => !r.ok)) expect(lost).toMatchObject({ reason: "not_resolvable" });
    expect(await audits("tool.ledger_resolved", key)).toHaveLength(1);
    expect(await audits("tool.ledger_resolve_rejected", key)).toHaveLength(19);
    expect((await rowOf(key))["resolved_by"]).toBe(OWNER);
  }, 60_000);
});
