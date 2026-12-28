import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, type ApiHandle, type TenantSeed } from "../../../src/index.ts";

/**
 * OP-07: eierens spørsmål om eget system (rask bane, uten språkmodell, men gjennom Policy Gateway) og kostnadsflaten (`/runrate/query`). Ekte api og ekte Postgres; kostnadsradene settes direkte (ingen leverandørkall).
 *
 * Bevist: selvdiagnose, ytelse (SLO), kost og evolusjon svarer eieren fra målingene (tallene er eierens egne rader); en annen tenants eier får den faste, ærlige «kan ikke lese» (verktøyene er `owner_only`) og aldri
 * eierens tall eller feiltekster; uten gyldig grant og uten eier avvises kostnadsflaten.
 * IKKE bevist: ekte leverandørkostnader, at tjenestemålene er gode mål, og nøyaktigheten til prognosen (for lite data her).
 */
const flow = defineFlow("OP-07");

const OWNER_ORE = 4321;
const B_ORE = 98765;
const QUESTIONS = { diagnosis: "hva er galt med deg?", slo: "hvor bra yter du?", cost: "hva koster du?", evolution: "hvordan utvikler du deg?" } as const;

describe(`${flow.id} selvdiagnose, tjenestemål, kost og evolusjon`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let device: OwnerDevice;
  let deviceB: OwnerDevice;

  const reply = async (who: OwnerDevice, message: string): Promise<string> => {
    const res = await who.chat(message);
    expect(res.status, res.text).toBe(200);
    expect(res.body, message).toMatchObject({ routed: "fast" });
    return (res.body as { reply: string }).reply;
  };
  /** Verktøyrevisjonen for selv-/kostverktøyene: (revisjonstype, verktøy.handling, avgjørelse, årsak). */
  const toolAudit = async (tenant: TenantSeed): Promise<Array<[string, string, string, string]>> =>
    (await system.rows.audit(tenant.tenantId))
      .filter((r) => r["tool_id"] === "executive" || r["tool_id"] === "run_rate")
      .map((r) => [String(r["type"]), `${String(r["tool_id"])}.${String(r["action"])}`, String(r["decision"]), String(r["reason"] ?? "")]);

  beforeAll(async () => {
    system = await System.create({ label: "op07" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("Op07B");
    await settleDailySchedulers(system.db.adminPool);
    const spend = (tenant: TenantSeed, ore: number): Promise<unknown> =>
      system.db.adminPool.query(
        "INSERT INTO cost_events (tenant_id, task_id, session_id, kind, amount_ore, currency, provider, model) VALUES ($1, 'task-sys-op07', 'sess-sys-op07', 'model:sys-op07', $2, 'NOK', 'anthropic', 'sys-op07-modell')",
        [tenant.tenantId, ore]
      );
    await spend(owner, OWNER_ORE);
    await spend(tenantB, B_ORE);
    api = await system.startApi();
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op07", kind: "windows" });
    await device.authorize();
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-op07-b", kind: "windows" });
    await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eieren får kildebelagte svar uten språkmodell: selvdiagnose, ytelse, kost (egne tall) og evolusjon, hver gjennom Policy Gateway", async () => {
    const diagnosis = await reply(device, QUESTIONS.diagnosis);
    const slo = await reply(device, QUESTIONS.slo);
    const cost = await reply(device, QUESTIONS.cost);
    const evolution = await reply(device, QUESTIONS.evolution);
    expect(diagnosis).toMatch(/^(Jeg er frisk|Status: )/);
    expect(cost).toContain("Modellkostnad: i dag 43,21 kr, siste 7 døgn 43,21 kr, siste 30 døgn 43,21 kr.");
    expect(cost).not.toContain("987,65");
    expect(diagnosis).toContain("Jeg kan ikke måle:");
    expect(slo).toContain("tjenestemål");
    expect(evolution).toContain("Evolusjonsporter (kun observasjon");
    for (const text of [diagnosis, slo, cost, evolution]) expect(text).not.toContain("Jeg kan ikke lese");
    expect((await toolAudit(owner)).map(([type, tool, decision]) => [type, tool, decision])).toEqual([
      ["tool.executed", "executive.get_self_diagnosis", "ALLOW"], ["tool.executed", "executive.get_slo_report", "ALLOW"],
      ["tool.executed", "run_rate.get_cost_overview", "ALLOW"], ["tool.executed", "executive.get_evolution_report", "ALLOW"]
    ]);
    expect(system.vendors.model.callCount).toBe(0);
  }, 90_000);

  flow.step("kostnadsflaten i klienten (/runrate/query) gir eierens egne tall", async () => {
    const res = await device.post("/runrate/query", { grant_token: device.grantToken });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { totals: { today_ore: OWNER_ORE, last_30d_ore: OWNER_ORE }, by_provider: [{ provider: "anthropic", ore: OWNER_ORE }] } });
    expect(res.text).not.toContain(String(B_ORE));
  });

  flow.negative("uten gyldig grant eller med en skrivehandling på lesruten skjer ingenting", async () => {
    const bogus = await device.post("/runrate/query", { grant_token: "ikke-et-grant" });
    expect(bogus.status).toBe(403);
    const write = await device.post("/runrate/query", { grant_token: device.grantToken, action: "record_connector_maintenance", parameters: { connector_id: "github", event_kind: "other", minutes: 5, reason: "x" } });
    expect([write.status, (write.body as { reason?: string }).reason]).toEqual([400, "action_not_allowed"]);
    expect(await system.rows.of("connector_maintenance_log", owner.tenantId)).toEqual([]);
  });

  flow.tenantProbe("en annen tenants bruker får aldri eierens diagnose, tall eller feiltekster: fast ærlig avslag, og kostnadsflaten svarer 403", async () => {
    const replies: string[] = [];
    for (const question of Object.values(QUESTIONS)) replies.push(await reply(deviceB, question));
    for (const text of replies) {
      expect(text).toContain("Jeg kan ikke lese");
      for (const secret of ["43,21", "sys-op07-modell", "Evolusjonsporter"]) expect(text).not.toContain(secret);
    }
    const dashboard = await deviceB.post("/runrate/query", { grant_token: deviceB.grantToken });
    expect([dashboard.status, (dashboard.body as { reason?: string }).reason]).toEqual([403, "owner_only"]);
    const denied = await toolAudit(tenantB);
    expect(denied.map(([type, tool, decision, reason]) => [type, tool, decision, reason])).toEqual(
      ["executive.get_self_diagnosis", "executive.get_slo_report", "run_rate.get_cost_overview", "executive.get_evolution_report", "run_rate.get_cost_overview"].map((tool) => ["tool.denied", tool, "DENY", "owner_only"])
    );
  });

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-07 timings ${JSON.stringify(system.timings)}`);
  });
});
