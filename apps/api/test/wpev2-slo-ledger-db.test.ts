import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IncidentService, ProducerRunStore, runIncidentProducers, sloProducer } from "@jarvis/incidents";
import { sweepLedgerTenant } from "@jarvis/tool-gateway";
import { createSloReportProvider } from "../src/slo-source.ts";
import { insertTool, startSloDb, type SloDb } from "./support/wpev2-seed.ts";

/**
 * WP-EV2: integrasjonsmålet mot den EKTE idempotensjournalen og det EKTE avstemmingssveipet (`JARVIS_TOOL_LEDGER_RECONCILE`, migrasjon 154). Sveipet bruker databasens klokke, så radene dateres relativt til den virkelige
 * klokka (aldri faste datoer), og rapporten leses «nå». Uavklarte utfall er uavklarte også etter at sveipet har flyttet dem: aldri OK, og en åpen hendelse løses aldri.
 */
const TENANT = "ev2x-tenant-ledger";
const TENANT_INCIDENT = "ev2x-tenant-ledger-inc";
const TENANT_FINANCE = "ev2x-tenant-ledger-fin";
const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

let db: SloDb;
let serial = 0;
beforeAll(async () => {
  db = await startSloDb("jarvis_ev2x_ledger");
  await db.admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','Journal','person'), ('${TENANT_INCIDENT}','Journal hendelse','person'), ('${TENANT_FINANCE}','Journal finans','person')`);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const add = async (tenant: string, status: string, ageHours: number, count: number, tool_id = "github"): Promise<void> => {
  const client = await db.admin.connect();
  try {
    for (let i = 0; i < count; i++) await insertTool(client, { tenant, tool_id, status, at: hoursAgo(ageHours), key: `ledger-${(serial += 1)}` });
  } finally {
    client.release();
  }
};
const statuses = async (tenant: string): Promise<Record<string, number>> =>
  Object.fromEntries((await db.admin.query("SELECT status, count(*)::int AS n FROM tool_executions WHERE tenant_id = $1 GROUP BY status", [tenant])).rows.map((r) => [r.status as string, r.n as number]));
const integration = async (tenant: string) => (await createSloReportProvider(db.app, tenant, { extended: {} })()).slos.find((s) => s.id === "integration_success")!;
const sweep = (tenant: string) => sweepLedgerTenant(db.app, tenant, { reservedTtlMinutes: 60, unverifiedTtlHours: 24 });

describe("uavklarte kall etter avstemmingssveipet", () => {
  it("er UKJENT både før og etter at sveipet har flyttet dem til unknown_outcome og needs_resolution", async () => {
    await add(TENANT, "succeeded", 1, 5);
    await add(TENANT, "reserved", 2, 10);
    await add(TENANT, "unverified", 30, 10);
    const before = await integration(TENANT);
    expect(before).toMatchObject({ status: "UNKNOWN", samples: 5 });
    expect(before.detail).toContain("20 kall har uavklart utfall");

    expect(await sweep(TENANT)).toEqual({ reserved_to_unknown: 10, unverified_to_needs_resolution: 10 });
    expect(await statuses(TENANT)).toEqual({ succeeded: 5, unknown_outcome: 10, needs_resolution: 10 });

    const after = await integration(TENANT);
    expect(after).toMatchObject({ status: "UNKNOWN", samples: 5 });
    expect(after.detail).toContain("20 kall har uavklart utfall");
  }, 120_000);

  it("løser aldri en åpen integrasjonshendelse: de gamle feilradene går ut av vinduet, resten er uavklart, og hendelsen blir stående", async () => {
    await add(TENANT_INCIDENT, "succeeded", 1, 5);
    await add(TENANT_INCIDENT, "failed", 1, 5);
    const incidents = new IncidentService(db.app);
    const report = () => createSloReportProvider(db.app, TENANT_INCIDENT, { extended: {} })();
    const run = () => runIncidentProducers({ incidents, runs: new ProducerRunStore(db.app) }, TENANT_INCIDENT, "business", [sloProducer({ report })]);
    await run();
    const opened = (await incidents.listIncidents(TENANT_INCIDENT, "business", "all")).find((i) => i.title.includes("Integrasjoner"));
    expect(opened).toBeDefined();

    await db.admin.query("DELETE FROM tool_executions WHERE tenant_id = $1 AND status = 'failed'", [TENANT_INCIDENT]);
    await add(TENANT_INCIDENT, "reserved", 2, 20);
    expect((await sweep(TENANT_INCIDENT)).reserved_to_unknown).toBe(20);
    expect((await report()).slos.find((s) => s.id === "integration_success")?.status).toBe("UNKNOWN");
    await run();
    const now = (await incidents.listIncidents(TENANT_INCIDENT, "business", "all")).find((i) => i.incident_id === opened!.incident_id)!;
    expect(now.status).not.toBe("resolved");
    const evidence = await incidents.listEvidence(TENANT_INCIDENT, "business", opened!.incident_id);
    expect(evidence.filter((e) => e.asserted_by === "check")).toEqual([]);
  }, 120_000);

  it("et brudd på et finansverktøy navngir det ikke i hendelsesbeviset (hendelser har ingen eier-port), men eierens rapport gjør", async () => {
    await add(TENANT_FINANCE, "failed", 1, 6, "finance_stripe");
    const incidents = new IncidentService(db.app);
    const report = () => createSloReportProvider(db.app, TENANT_FINANCE, { extended: {} })();
    const full = (await report()).slos.find((s) => s.id === "integration_success")!;
    expect(full).toMatchObject({ status: "BREACH", subject: "finance_stripe" });
    expect(full.detail).toContain("finance_stripe");
    expect(full.evidence_detail).toMatch(/^finansverktøy: 0 % /);
    await runIncidentProducers({ incidents, runs: new ProducerRunStore(db.app) }, TENANT_FINANCE, "business", [sloProducer({ report })]);
    const opened = (await incidents.listIncidents(TENANT_FINANCE, "business", "all")).find((i) => i.title.includes("Integrasjoner"))!;
    const evidence = await incidents.listEvidence(TENANT_FINANCE, "business", opened.incident_id);
    expect(evidence.map((e) => e.summary).join(" ")).toContain("finansverktøy: 0 %");
    expect(JSON.stringify([opened, evidence])).not.toMatch(/finance|stripe/i);
  }, 120_000);
});
