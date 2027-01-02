import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ExecutiveService, ExecutiveTransport, type ControlCenterOverview } from "@jarvis/executive";
import type { ToolGateway } from "@jarvis/tool-gateway";
import { CONTROL_CENTER_FLAGS, createControlCenterRegistry, registerControlCenters } from "../src/control-center/register.ts";
import { productionToolDefinitions } from "./support/production-tools.ts";
import { ScriptedPool } from "./support/scripted-pool.ts";

/**
 * WP-WIRE1a: Autoritet- og Sikkerhet-senteret holder finans-nødbryteren borte fra en skymodell. OVERSIKTEN (`get_control_center` uten `center`) bygger alle sentrene i ett kall og må holde den borte på samme måte: svaret til
 * skymodellen er derfor det SAMME med bryteren på og av, og bryteren leses ikke engang. Ekte transport, tjeneste, register og sentre (koblet med `registerControlCenters`, som i `main.ts`); kun poolen er skriptet. Syntetiske data.
 */
const authority = { owner_person_id: "person-owner", owner_tenants: ["tenant-owner"] };
const owner: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-owner", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const NOW = new Date("2027-01-01T12:00:00.000Z");
const CLOUD = { provider: "anthropic", model: "claude-sonnet-5-5" };
const LOCAL = { provider: "gemma_local", model: "gemma3:4b" };

const DEFS = productionToolDefinitions();
const toolGateway = {
  list: () => DEFS, get: (t: string, a: string) => DEFS.find((d) => d.tool_id === t && d.action === a), health: new Map(), hasSecret: async () => true,
  policyFlags: () => ({ class_d_pipeline_enforced: true, credential_binding_active: true })
} as unknown as ToolGateway;
const ownerControls = { listFrozenConnectorsDurable: async () => [], listRevokedCredentialsDurable: async () => [] };
const killSwitch = { currentStateDurable: async () => null };

/** Oversikten slik modellen får den, og om noen spurte etter nødbryteren underveis. */
async function overview(engaged: boolean, servingModel: { provider: string; model: string }): Promise<{ data: ControlCenterOverview; read: boolean }> {
  const pool = new ScriptedPool([{ match: /finance_kill_switch/, rows: engaged ? [{ enabled: true, enabled_at: NOW }] : [] }]);
  const registry = createControlCenterRegistry({ authority, now: () => NOW });
  registerControlCenters(registry, {
    pool: pool.asPool(), env: Object.fromEntries(Object.values(CONTROL_CENTER_FLAGS).map((flag) => [flag, "on"])),
    toolGateway, ownerControls: ownerControls as never, killSwitch: killSwitch as never, authority
  });
  const service = new ExecutiveService(toolGateway, { controlCenters: registry, servedLocally: (m) => m.provider === LOCAL.provider });
  const out = await new ExecutiveTransport(service).invoke("get_control_center", {}, "cred", { identity: owner, servingModel } as never);
  return { data: out.data as unknown as ControlCenterOverview, read: pool.queries.some((q) => /finance_kill_switch/.test(q.sql)) };
}

describe("finans-nødbryteren og oversikten over kontrollsentrene", () => {
  it("skymodellens oversikt er identisk med nødbryteren på og av, og bryteren leses ikke", async () => {
    const engaged = await overview(true, CLOUD);
    const released = await overview(false, CLOUD);
    // Sentrene som viser bryteren (Autoritet og Sikkerhet) er med i oversikten: sammenligningen er ikke tom.
    expect(engaged.data.centers.map((c) => c.center)).toEqual(expect.arrayContaining(["authority", "security"]));
    expect(JSON.stringify(engaged.data)).toBe(JSON.stringify(released.data));
    expect([engaged.read, released.read]).toEqual([false, false]);
  });

  it("en lokal modell får fortsatt bryteren, og da skiller oversikten seg (begge sentrene)", async () => {
    const engaged = await overview(true, LOCAL);
    const released = await overview(false, LOCAL);
    expect(engaged.read).toBe(true);
    for (const id of ["authority", "security"]) {
      const pick = (data: ControlCenterOverview): string => JSON.stringify(data.centers.find((c) => c.center === id));
      expect(pick(engaged.data), id).not.toBe(pick(released.data));
    }
  });
});
