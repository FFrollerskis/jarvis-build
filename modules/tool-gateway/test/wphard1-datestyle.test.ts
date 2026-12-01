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
import { ToolGateway, type ToolDefinition, type ToolTransport } from "../src/index.ts";
import { RESERVED_AT_RETURNING, reservedAtGuard, reservedAtOf } from "../src/ledger-reservation.ts";

/**
 * WP-HARD1 (T1b N2): ledger-bindingens tidsstempel-token (`RESERVED_AT_RETURNING`) var `executed_at::text`: formen avhenger av sesjonens `DateStyle`/`TimeZone` (`Tue Dec 01 19:30:00.123456 2026 IST` under `DateStyle='Postgres, MDY'`). En annen tilkobling
 * (eller samme rolle med en annen stil) kunne tolke tokenet annerledes, så `executed_at = $n::timestamptz` traff ikke raden og ferdigstillingen ble «tapt». Nå er tokenet ISO-8601 UTC med mikrosekunder fra `to_char`, uavhengig av sesjon.
 * Ekte embedded Postgres: (1) tokenet er ISO for ALLE stil-/tidssone-kombinasjoner, (2) en token tatt i én stil/sone treffer raden i en ANNEN, (3) hele gatewayen (binding PÅ) ferdigstiller under en rolle med `DateStyle='Postgres, MDY'` + `Asia/Kolkata`.
 */
const identity: IdentityContext = { person_id: "person-tobias", tenant_id: "tenant-ds", memory_space_id: "personal", session_id: "sess-ds", device_id: "dev-pc", channel: "api", auth_strength: "active" };
const secrets = { name: "t", get: async () => "fake-token-for-test" };
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let policy: PolicyGateway;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-hard1-ds-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 4 });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_hard1_ds LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_hard1_ds");
  // en uvanlig stil og sone på ROLLEN: alle tilkoblinger gatewayen åpner arver dem
  await adminPool.query("ALTER ROLE jarvis_hard1_ds SET DateStyle = 'Postgres, MDY'");
  await adminPool.query("ALTER ROLE jarvis_hard1_ds SET TimeZone = 'Asia/Kolkata'");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('tenant-ds','DS','person');
    INSERT INTO people (person_id, display_name) VALUES ('person-tobias','Tobias');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-tobias','tenant-ds');
  `);
  appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_hard1_ds", password: "pw2" });
  policy = new PolicyGateway({
    devices: { approverFor: async () => undefined }, nonces: { consume: async () => true }, killSwitch: new KillSwitch(),
    authority: { owner_person_id: "person-tobias", owner_tenants: ["tenant-ds"] }
  });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

const ISO_TOKEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const STYLES: Array<[string, string]> = [["ISO, YMD", "UTC"], ["Postgres, MDY", "Asia/Kolkata"], ["SQL, DMY", "America/New_York"], ["German, DMY", "Pacific/Auckland"], ["Postgres, DMY", "Europe/London"], ["ISO, DMY", "Asia/Kathmandu"]];

describe("tokenet er uavhengig av DateStyle/TimeZone", () => {
  it("for HVER stil/sone er tokenet ISO-8601 UTC med mikrosekunder, og en token tatt i én stil/sone treffer raden under en ANNEN", async () => {
    const key = "k-ds-token";
    await adminPool.query("INSERT INTO tool_executions (idempotency_key, tenant_id, tool_id, action, status, executed_at) VALUES ($1, 'tenant-ds', 'gen', 'mutate', 'reserved', '2026-12-01 19:30:00.123457+00')", [key]);
    const tokens: string[] = [];
    for (const [style, zone] of STYLES) {
      const client = await adminPool.connect();
      try {
        await client.query(`SET DateStyle = '${style}'`);
        await client.query(`SET TimeZone = '${zone}'`);
        const res = await client.query(`UPDATE tool_executions SET before_state = before_state WHERE idempotency_key = $1${RESERVED_AT_RETURNING}`, [key]);
        const token = reservedAtOf(res)!;
        expect(token, `${style} / ${zone}`).toMatch(ISO_TOKEN);
        expect(token).toBe("2026-12-01T19:30:00.123457Z");
        tokens.push(token);
      } finally { client.release(); }
    }
    expect(new Set(tokens).size).toBe(1);
    // kryss: tokenet (tatt i den uvanlige stilen) brukes som guard i hver annen stil/sone og treffer nøyaktig raden (mikrosekund-presist), men ikke en rad som er 1 µs ulik
    for (const [style, zone] of STYLES) {
      const client = await adminPool.connect();
      try {
        await client.query(`SET DateStyle = '${style}'`);
        await client.query(`SET TimeZone = '${zone}'`);
        const hit = await client.query(`SELECT 1 FROM tool_executions WHERE idempotency_key = $1${reservedAtGuard(2)}`, [key, tokens[1]]);
        expect(hit.rowCount, `${style} / ${zone}`).toBe(1);
        const miss = await client.query(`SELECT 1 FROM tool_executions WHERE idempotency_key = $1${reservedAtGuard(2)}`, [key, "2026-12-01T19:30:00.123458Z"]);
        expect(miss.rowCount, `${style} / ${zone} (1 µs ulik)`).toBe(0);
      } finally { client.release(); }
    }
  });
});

const anySchema = { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"];
const transport: ToolTransport = { async invoke() { return { external_id: "ext-ok" }; } };

describe("hele gatewayen med binding PÅ under en rolle med DateStyle='Postgres, MDY' og Asia/Kolkata", () => {
  it("ferdigstillingen treffer den bundne raden (succeeded), ingen `tool.ledger_finalize_lost`, og en replay gir deduplisert svar", async () => {
    const gateway = new ToolGateway(appPool, policy, secrets, undefined, undefined, { ledgerReservationBinding: true });
    gateway.register({
      tool_id: "gen-ds", action: "mutate", description: "test", input_schema: anySchema, capability_class: "C", scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt",
      idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 6000, credential_ref: "GEN_DS_TOKEN", output_trust: "internal", transport
    } as unknown as ToolDefinition);
    const key = "k-ds-gateway";
    const first = await gateway.execute({ identity, tool_id: "gen-ds", action: "mutate", parameters: {}, idempotency_key: key });
    expect(first.ok).toBe(true);
    const row = (await adminPool.query("SELECT status, external_id FROM tool_executions WHERE idempotency_key = $1", [key])).rows[0] as { status: string; external_id: string };
    expect(row).toMatchObject({ status: "succeeded", external_id: "ext-ok" });
    expect((await adminPool.query("SELECT 1 FROM audit_events WHERE type = 'tool.ledger_finalize_lost' AND tool_id = 'gen-ds'")).rowCount).toBe(0);
    const again = await gateway.execute({ identity, tool_id: "gen-ds", action: "mutate", parameters: {}, idempotency_key: key });
    expect(again.ok && again.deduplicated).toBe(true);
  });
});
