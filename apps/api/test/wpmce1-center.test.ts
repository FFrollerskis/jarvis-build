import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ControlCenterRegistry, ExecutiveService, ExecutiveTransport, type ControlCenterReport } from "@jarvis/executive";
import type { TierRecord, TierView } from "@jarvis/empire-runtime";
import { KillSwitch, OwnerControls } from "@jarvis/policy";
import { empireTierSection } from "../src/control-center/empire-tier.ts";
import { createSecurityCenter } from "../src/control-center/security.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";

/**
 * WP-MCE1: lesevisningen «Sikkerhetsnivå». Seksjonen finnes kun for en virksomhets egen sesjon og ALDRI i en rapport til en skymodell med finansbegrensning (gulvårsakene røper finanskapabilitet): da leses det heller ingenting.
 */
const TENANT = "tenant-mce-center";
const owner: IdentityContext = { person_id: "person-mce-center", tenant_id: TENANT, memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const NOW = new Date("2026-11-30T12:00:00.000Z");
const CLOUD = { provider: "anthropic", model: "claude-test" };
const LOCAL = { provider: "gemma_local", model: "gemma-local" };

const record: TierRecord = {
  tenant_id: TENANT, tier: "T3", floor: "T3", floor_reasons: ["resource:financial_read"], inventory_digest: "a".repeat(64), tier_policy_digest: "b".repeat(64), tier_epoch: 2,
  assigned_by_kind: "person", assigned_by: "person-mce-center", approval_ref: "nonce-abcdefghijklmnop", source: "api", updated_at: "2026-11-30T11:00:00.000Z"
};
const view = (patch: Partial<TierView> = {}): TierView => ({
  tenant_id: TENANT, resolved: true, unresolved_reason: null, lifecycle: "active", stored: record, inputs: { resources: ["financial_read"], data_classes: ["financial_reporting"], authority_class: "C", regulatory_flags: [] },
  floor: "T3", floor_reasons: ["resource:financial_read", "data_class:financial_reporting"], effective_tier: "T3", inventory_digest: "a".repeat(64), raise_pending: false, ...patch
});

describe("empireTierSection (ren visning)", () => {
  it("ikke en virksomhet gir ingen seksjon; en lesefeil gir «ukjent», aldri en tom «OK»", () => {
    expect(empireTierSection({ ok: true, value: null })).toBeNull();
    const failed = empireTierSection({ ok: false, category: "internal" } as never);
    expect(failed?.id).toBe("empire_tier");
    expect(failed?.items.every((i) => i.status === "UNKNOWN")).toBe(true);
    expect(JSON.stringify(failed)).not.toContain("T3");
  });

  it("uavklart: WARN med lukket årsak, ingen nivåer og ingen gulvrad", () => {
    const section = empireTierSection({ ok: true, value: view({ resolved: false, unresolved_reason: "unknown_connector", lifecycle: null, inputs: null, floor: null, floor_reasons: [], effective_tier: null, inventory_digest: null }) })!;
    expect(section.items.map((i) => i.id)).toEqual(["empire_tier_state"]);
    expect(section.items[0]).toMatchObject({ status: "WARN", facts: { resolved: false, reason: "unknown_connector" } });
  });

  it("ikke tildelt: UNKNOWN med gulvet", () => {
    const section = empireTierSection({ ok: true, value: view({ stored: null, effective_tier: null }) })!;
    expect(section.items[0]).toMatchObject({ id: "empire_tier_state", status: "UNKNOWN", facts: { resolved: true, floor: "T3" } });
  });

  it("gulv over lagret nivå: WARN og «heves ved neste avstemming», gjeldende = gulvet", () => {
    const section = empireTierSection({ ok: true, value: view({ stored: { ...record, tier: "T2", floor: "T2" }, raise_pending: true }) })!;
    expect(section.items[0]).toMatchObject({ status: "WARN", facts: { effective_tier: "T3", stored_tier: "T2", floor: "T3", raise_pending: true } });
    expect(section.items[0]?.detail_no).toContain("Heves ved neste avstemming");
  });

  it("ikke aktiv virksomhet sies i klartekst", () => {
    const section = empireTierSection({ ok: true, value: view({ lifecycle: "suspended" }) })!;
    expect(section.summary_no).toContain("ikke aktiv");
    expect(section.items[0]?.detail_no).toContain("ikke aktiv");
    expect(empireTierSection({ ok: true, value: view() })!.summary_no).not.toContain("ikke aktiv");
  });
});

describe("Sikkerhet-senteret: seksjonen bygges kun for siden og lokal modell", () => {
  let db: H0Db;
  let killSwitch: KillSwitch;
  let ownerControls: OwnerControls;
  const reads: string[] = [];

  beforeAll(async () => {
    db = await startH0Db("mce-center");
    await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: owner.person_id }]);
    const authority = { owner_person_id: owner.person_id };
    killSwitch = new KillSwitch(db.appPool, authority);
    await killSwitch.restore();
    ownerControls = new OwnerControls(killSwitch, db.appPool, authority);
    await ownerControls.restore();
  }, 240_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  const defs = productionToolDefinitions({ goldenSuite: true, autonomyRevoke: true });
  const toolGateway = { get: (t: string, a: string) => defs.find((d) => d.tool_id === t && d.action === a) } as never;
  const transport = (empireTiers?: (tenantId: string) => Promise<TierView | null>): ExecutiveTransport => {
    const registry = new ControlCenterRegistry({ isOwner: () => true, now: () => NOW });
    registry.register(createSecurityCenter({ pool: db.appPool, toolGateway, ownerControls, killSwitch, ...(empireTiers ? { empireTiers } : {}) }));
    const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as never;
    return new ExecutiveTransport(new ExecutiveService(fakeGw, { controlCenters: registry, servedLocally: (m) => m.provider === "gemma_local" }));
  };
  const report = async (t: ExecutiveTransport, servingModel?: { provider: string; model: string }): Promise<ControlCenterReport> => {
    const out = await t.invoke("get_security_center", {}, "cred", { identity: owner, ...(servingModel ? { servingModel } : {}) } as never);
    return (out.data as unknown as { report: ControlCenterReport }).report;
  };
  const section = (r: ControlCenterReport) => r.sections.find((s) => s.id === "empire_tier");
  const recording = async (tenantId: string): Promise<TierView> => { reads.push(tenantId); return view(); };

  it("siden og lokal modell får seksjonen (lest for sesjonens tenant); en skymodell får verken seksjon, årsakskoder eller noen lesing", async () => {
    for (const who of [undefined, LOCAL] as const) {
      reads.length = 0;
      const full = await report(transport(recording), who);
      expect(section(full)?.items.map((i) => i.id), who?.provider ?? "siden").toEqual(["empire_tier_state", "empire_tier_floor"]);
      expect(reads).toEqual([TENANT]);
    }
    reads.length = 0;
    const cloud = await report(transport(recording), CLOUD);
    expect(section(cloud)).toBeUndefined();
    expect(reads).toEqual([]);
    expect(JSON.stringify(cloud)).not.toContain("financial_read");
    expect(JSON.stringify(cloud)).not.toContain("empire_tier");
  });

  it("uten kildekobling (flagg av) finnes ingen seksjon", async () => {
    expect(section(await report(transport()))).toBeUndefined();
  });
});
