import { describe, expect, it } from "vitest";
import { KillSwitch } from "@jarvis/policy";
import { costExplosionCheck, costExplosionStopReason, isCostExplosionStopReason } from "@jarvis/watchdog";
import { buildSelfModelReaders } from "../src/self-model-readers.ts";

/** WP-SYSFIX1: selvdiagnosen sier hvem som slo på nødbremsen. Vakthunden handler under eierens autoritet, så det er teksten den skriver som skiller. */
const detailFor = async (reason: string | null | undefined): Promise<string> => {
  const readers = buildSelfModelReaders({
    pool: { query: async () => ({ rows: [] }) } as never,
    tenantId: "t-1",
    meshStatus: () => ({ providers: [] }),
    controlState: async () => ({ kill_switch: { active: true, ...(reason !== undefined ? { reason } : {}) }, frozen_connectors: [], revoked_credentials: [] }),
    connectorStatus: async () => []
  });
  const observation = await readers["controls"]!();
  const one = Array.isArray(observation) ? observation[0]! : observation;
  expect(one.status).toBe("DOWN");
  return one.detail ?? "";
};

describe("selvdiagnosen sier hvem som slo på nødbremsen", () => {
  it("vakthundens nødstopp: vakthunden, ikke eieren", async () => {
    const detail = await detailFor(costExplosionStopReason(6000, 5000));
    expect(detail).toContain("av vakthunden");
    expect(detail).not.toContain("av eieren");
  });

  it("eierens egne stopp (samtale, pause, verten) og en tekst som bare ligner: eieren", async () => {
    for (const reason of ["manuelt stopp", "owner_pause: ferie", "break-glass: eier-nødstopp fra NAS-verten", "kostnadseksplosjon: skrevet av eieren"]) {
      expect(await detailFor(reason), reason).toContain("av eieren");
    }
  });

  it("uten tekst: ingen påstand om hvem", async () => {
    expect(await detailFor(null)).toBe("Kill switch er PÅ: alt er stoppet.");
    expect(await detailFor(undefined)).toBe("Kill switch er PÅ: alt er stoppet.");
  });

  it("teksten den ekte kostnadssjekken skriver, kjennes igjen", async () => {
    const killSwitch = new KillSwitch();
    const client = { query: async (sql: string) => ({ rows: sql.includes("sum(amount_ore)") ? [{ spent: 6000 }] : [] }), release: () => undefined };
    await costExplosionCheck({ connect: async () => client } as never, killSwitch, "owner-1", "t-1", 5000).run();
    expect(killSwitch.isActive()).toBe(true);
    expect(isCostExplosionStopReason(killSwitch.activeReason())).toBe(true);
  });
});
