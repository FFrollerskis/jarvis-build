import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretRefRegistry } from "@jarvis/core";
import { RecordingVaultSignalSink } from "../../../modules/core/test/support/vault-v2-fakes.ts";
import type { ConnectorStatus } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { credentialsSection, type EvolutionContext, type EvolutionSourceDeps } from "../src/evolution-source.ts";
import { VAULT_V2_OFF, startVaultV2 } from "../src/vault-v2-wiring.ts";

/**
 * WP-MC5b (K6, K8): den daglige rotasjonsmalingen (`rotationSweep`) og EV-17-kilden slik wiring-filen bygger dem, mot ekte Postgres med runtime-rollen. Malingen skriver KUN revisjonsrader og signaler (aldri en status), hoyst en gang per dogn per ref, og den kaster aldri.
 * AV: ingenting skjer. EV-17 leser den samme malingen (ende-til-ende: register -> kilde -> seksjon).
 */
const DAY = 86_400_000;
const A = "tenant-a";
const OWNER = "person:owner-1";
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY).toISOString();
const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as never;

let db: Mc3Db;
let registry: SecretRefRegistry;
const ids: Record<string, string> = {};
let seq = 0;

const reg = async (name: string, over: Record<string, unknown>): Promise<void> => {
  seq += 1;
  const row = await registry.register({
    tenant_id: A, environment: "prod", purpose: "payments", connector_id: name, credential_ref: null, vault_locator: `orgs/${A}/prod/SWEEP_KEY_${seq}`, risk_class: "C", allowed_job_classes: ["interactive"], last_rotated_at: daysAgo(1), ...over
  }, OWNER);
  ids[name] = row.secret_ref_id;
};

const audits = async (): Promise<Array<{ payload: Record<string, unknown>; decision: string | null }>> =>
  (await db.admin.query("SELECT payload, decision FROM audit_events WHERE tenant_id = $1 AND type = 'vault.rotation_overdue' ORDER BY audit_id", [A])).rows as never;

beforeAll(async () => {
  db = await startMc3Db("mc5b-sweep");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business')", [A]);
  registry = new SecretRefRegistry(db.admin);
  await reg("fresh", { risk_class: "D", last_rotated_at: daysAgo(2) });
  await reg("soon", { risk_class: "C", last_rotated_at: daysAgo(85) });
  await reg("late", { risk_class: "B", last_rotated_at: daysAgo(200) });
  await reg("ancient", { risk_class: "A", last_rotated_at: daysAgo(800) });
  await reg("nobase", { risk_class: "C", last_rotated_at: null });
  await reg("root", { risk_class: "special", last_rotated_at: null });
  await reg("gone", { risk_class: "C", last_rotated_at: daysAgo(500) });
  await registry.revoke(A, ids["gone"] as string, "owner_decision", OWNER);
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

const startObserve = async (extra: { signals?: RecordingVaultSignalSink; lines?: Array<Record<string, unknown>>; pool?: never } = {}) => {
  const lines = extra.lines ?? [];
  return startVaultV2({ pool: extra.pool ?? db.app, processKind: "api", env: { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" }, log: (l) => { lines.push(l); }, ...(extra.signals !== undefined ? { signals: extra.signals } : {}) });
};

describe("rotationSweep", () => {
  it("rapporterer KUN overdue og stale (levende refs): revisjon + signal for hver, aldri for ok, due_soon, special eller tilbakekalt", async () => {
    const signals = new RecordingVaultSignalSink();
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await startObserve({ signals, lines });
    const out = await runtime.rotationSweep(A);
    expect(out).toEqual({ ran: true, assessed: 6, reported: 3, already_reported: 0, failed: null }); // fresh, soon, late, ancient, nobase, root (gone er tilbakekalt)
    const rows = await audits();
    expect(rows).toHaveLength(3);
    const byRef = new Map(rows.map((r) => [r.payload["secret_ref_id"] as string, r]));
    expect([...byRef.keys()].sort()).toEqual([ids["late"], ids["ancient"], ids["nobase"]].sort());
    expect(byRef.get(ids["late"] as string)?.payload).toMatchObject({ rotation_status: "overdue", risk_class: "B", max_age_days: 180, age_days: 200 });
    expect(byRef.get(ids["ancient"] as string)?.payload).toMatchObject({ rotation_status: "stale", risk_class: "A", age_days: 800 });
    expect(byRef.get(ids["nobase"] as string)?.payload).toMatchObject({ rotation_status: "stale", age_days: null });
    for (const r of rows) expect(r.decision).toBe("ALLOW");
    const kinds = signals.signals.filter((s) => s.kind === "rotation_overdue");
    expect(kinds).toHaveLength(3);
    // loggen bærer kun tellinger (ingen ref-id, ingen lokator)
    expect(lines.filter((l) => l["msg"] === "vault_rotation_sweep_reported")).toEqual([{ msg: "vault_rotation_sweep_reported", assessed: 6, reported: 3, already_reported: 0 }]);
    expect(signals.signals.every((s) => s.kind === "rotation_overdue" && s.tenant_id === A && s.environment === "prod")).toBe(true);
    expect(signals.signals.map((s) => s.code).sort()).toEqual(["overdue", "stale", "stale"]);
  });

  it("andre kall samme dogn rapporterer ingenting nytt (already_reported), og en maling endrer ALDRI en status eller skriver en hendelse", async () => {
    const eventsBefore = (await db.admin.query("SELECT count(*)::int AS n FROM secret_ref_events")).rows[0].n as number;
    const statusBefore = (await db.admin.query("SELECT secret_ref_id, status, last_rotated_at FROM secret_refs ORDER BY secret_ref_id")).rows;
    const runtime = await startObserve();
    const out = await runtime.rotationSweep(A);
    expect(out).toEqual({ ran: true, assessed: 6, reported: 0, already_reported: 3, failed: null });
    expect(await audits()).toHaveLength(3);
    expect((await db.admin.query("SELECT count(*)::int AS n FROM secret_ref_events")).rows[0].n).toBe(eventsBefore);
    expect((await db.admin.query("SELECT secret_ref_id, status, last_rotated_at FROM secret_refs ORDER BY secret_ref_id")).rows).toEqual(statusBefore);
  });

  it("revisjonsraden bærer kun faste koder og id-er: ingen lokator, ingen verdi, ingen formal (privacy), og runtime-rollen er nok", async () => {
    const text = JSON.stringify(await audits());
    expect(text).not.toContain("orgs/");
    expect(text).not.toContain("SWEEP_KEY");
    expect(text).not.toContain("payments");
    for (const r of await audits()) expect(Object.keys(r.payload).sort()).toEqual(["age_days", "assessed_at", "environment", "max_age_days", "risk_class", "rotation_status", "secret_ref_id"]);
  });

  it("en tenant uten rader gir en tom maling, og en ukjent tenant er ikke en feil", async () => {
    const runtime = await startObserve();
    expect(await runtime.rotationSweep("tenant-none")).toEqual({ ran: true, assessed: 0, reported: 0, already_reported: 0, failed: null });
  });

  it("kaster aldri: en database som feiler gir failed med KUN feilklassen, loggen bærer ikke meldingsteksten, og ingenting er revidert", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const broken = { query: db.app.query.bind(db.app), connect: async () => { throw Object.assign(new Error("db down: password=hunter2 host=10.1.2.3"), { name: "ConnectionError" }); } } as never;
    const runtime = await startObserve({ lines, pool: broken });
    const before = (await audits()).length;
    const out = await runtime.rotationSweep(A);
    expect(out).toEqual({ ran: true, assessed: 0, reported: 0, already_reported: 0, failed: "ConnectionError" });
    expect(lines.find((l) => l["msg"] === "vault_rotation_sweep_failed")).toEqual({ msg: "vault_rotation_sweep_failed", error_class: "ConnectionError" });
    expect(JSON.stringify(lines)).not.toMatch(/hunter2|10\.1\.2\.3|password/);
    expect((await audits()).length).toBe(before);
  });

  it("feilnavn som ikke er et ryddig klassenavn blir «Error» (aldri en vilkarlig streng i loggen)", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const weird = { query: db.app.query.bind(db.app), connect: async () => { throw Object.assign(new Error("x"), { name: "bad name; password=hunter2" }); } } as never;
    const out = await (await startObserve({ lines, pool: weird })).rotationSweep(A);
    expect(out.failed).toBe("Error");
    expect(JSON.stringify(lines)).not.toContain("hunter2");
  });

  it("AV: ingenting skjer (ingen databaselesing), ran=false, og kilden for malt alder finnes ikke", async () => {
    for (const env of [{}, { JARVIS_MC_VAULT_V2: "" }, { JARVIS_MC_VAULT_V2: "off" }]) {
      const runtime = await startVaultV2({ pool: explode, processKind: "api", env });
      expect(runtime).toBe(VAULT_V2_OFF);
      expect(await runtime.rotationSweep(A)).toEqual({ ran: false, assessed: 0, reported: 0, already_reported: 0, failed: null });
      expect(runtime.credentialAges).toBeUndefined();
    }
    expect(Object.isFrozen(VAULT_V2_OFF)).toBe(true);
  });

  it("enforce har de samme to delene som observe (malingen er ikke en håndhevelse)", async () => {
    const runtime = await startVaultV2({ pool: db.app, processKind: "api", env: { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "prod" }, log: () => undefined });
    runtime.dispose();
    expect(runtime.credentialAges).toBeDefined();
    expect((await runtime.rotationSweep(A)).ran).toBe(true);
  });
});

describe("ende-til-ende: register -> kilde bygget av wiring -> EV-17-seksjon", () => {
  const connector = (id: string, configured: boolean): ConnectorStatus => ({ id, display_name: id, category: "integration" as never, configured, credentials: [], test_method: "presence_only", health: { state: "healthy", at: new Date().toISOString() } });
  const deps = (source: EvolutionSourceDeps["credentialAges"]): EvolutionSourceDeps => ({
    pool: db.app, tenantId: A, now: () => new Date(), env: {}, ev0Status: () => null, slo: async () => ({}) as never, connectors: async () => ["fresh", "soon", "late", "ancient", "nobase", "root", "gone", "unregistered"].map((id) => connector(id, true)),
    killSwitchActive: async () => false, mesh: () => ({}) as never, ...(source !== undefined ? { credentialAges: source } : {})
  });
  const ctx = (d: EvolutionSourceDeps): EvolutionContext => ({ pool: d.pool, tenantId: d.tenantId, now: new Date(), env: {}, deps: d, shared: {} });

  it("kilden fra wiring (runtime-pool) gir malt alder for de registrerte, og de uregistrerte forblir uendret", async () => {
    const runtime = await startObserve();
    const section = await credentialsSection(ctx(deps(runtime.credentialAges)));
    const attention = section.findings[1] as string;
    expect(section.status).toBe("ATTENTION");
    expect(attention).toContain("late (expired, owner_alert; klasse B, alder 200 d av maks 180 d (overdue))");
    expect(attention).toContain("ancient (expired, owner_alert; klasse A, alder 800 d av maks 365 d (stale))");
    expect(attention).toContain("nobase (expired, owner_alert; klasse C, alder kan ikke måles (siste rotasjon er ikke registrert eller ugyldig))");
    expect(attention).toContain("soon (expiring_soon, owner_alert; klasse C, alder 85 d av maks 90 d (due_soon))");
    expect(attention).not.toContain("fresh");
    expect(attention).not.toContain("root");
    expect(attention).not.toContain("gone"); // tilbakekalt: ikke i bruk, ikke målt
    expect(attention).not.toContain("unregistered");
    expect(section.findings[3]).toContain("Alder er målt for 6 av 8 konfigurerte tilkoblinger");
  });

  it("uten kilden (flagget AV) er seksjonen den gamle: ingenting males, alle refs star som ok", async () => {
    const section = await credentialsSection(ctx(deps(undefined)));
    expect(section.status).toBe("OK");
    expect(section.findings[3]).toContain("Utløpsdato er ikke målt");
  });
});
