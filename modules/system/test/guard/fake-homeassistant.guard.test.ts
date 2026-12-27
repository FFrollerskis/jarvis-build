import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/**
 * Home Assistant-faken (WP-SYS9): kun lesingen og tjenestekallene den kritiske hjem-transporten gjør. Alt annet er uhåndtert (404 + uventet utgående trafikk), så en flyt aldri kan bli grønn mot et kall ingen har modellert.
 */
let world: FakeWorld;
let vendors: WorldVendors;
let egressBefore = 0;

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  egressBefore = world.unexpectedEgress().length;
  vendors.homeassistant.reset();
});

const AUTH = { authorization: "Bearer composed-at-runtime" };
const read = (entity: string, headers: Record<string, string> = AUTH) => fetch(`${world.url}/ha/api/states/${entity}`, { headers });
const stateOf = async (entity: string): Promise<string> => ((await (await read(entity)).json()) as { state: string }).state;
const call = (path: string, entity: string, headers: Record<string, string> = AUTH) =>
  fetch(`${world.url}/ha/api/services/${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ entity_id: entity }) });

describe("Home Assistant-fake", () => {
  it("leser en entitet med last_changed og Date-header; ukjent entitet er 404 (håndtert); uten authorization skjer ingenting", async () => {
    const changed = new Date("2026-01-02T03:04:05.000Z");
    vendors.homeassistant.set("lock.a", "locked", { lastChanged: changed });
    const found = await read("lock.a");
    expect(found.status).toBe(200);
    expect(found.headers.get("date")).not.toBeNull();
    expect(await found.json()).toMatchObject({ entity_id: "lock.a", state: "locked", last_changed: changed.toISOString() });
    expect((await read("lock.b")).status).toBe(404);
    expect((await read("lock.a", {})).status).toBe(401);
    expect((await call("lock/unlock", "lock.a", {})).status).toBe(401);
    expect(vendors.homeassistant.stateOf("lock.a")).toBe("locked");
    expect(vendors.homeassistant.calls).toEqual([]);
    expect(vendors.homeassistant.reads).toEqual(["lock.a", "lock.b"]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("tjenestene flytter tilstanden (lås, alarm, port) og oppdaterer last_changed bare når verdien endres", async () => {
    const old = new Date("2026-01-02T03:04:05.000Z");
    vendors.homeassistant.set("lock.a", "unlocked", { lastChanged: old }).set("alarm_control_panel.a", "disarmed").set("cover.a", "open");
    for (const [path, entity, expected] of [
      ["lock/lock", "lock.a", "locked"], ["alarm_control_panel/alarm_arm_away", "alarm_control_panel.a", "armed_away"], ["alarm_control_panel/alarm_disarm", "alarm_control_panel.a", "disarmed"],
      ["cover/close_cover", "cover.a", "closed"], ["cover/open_cover", "cover.a", "open"]
    ] as const) {
      expect((await call(path, entity)).status, path).toBe(200);
      expect(await stateOf(entity), path).toBe(expected);
    }
    const changed = ((await (await read("lock.a")).json()) as { last_changed: string }).last_changed;
    expect(Date.parse(changed)).toBeGreaterThan(old.getTime());
    await call("lock/lock", "lock.a");
    expect(((await (await read("lock.a")).json()) as { last_changed: string }).last_changed, "uendret verdi: uendret tidspunkt").toBe(changed);
    expect(vendors.homeassistant.calls.map((c) => c.service)).toEqual(["lock.lock", "alarm_control_panel.alarm_arm_away", "alarm_control_panel.alarm_disarm", "cover.close_cover", "cover.open_cover", "lock.lock"]);
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("neste tjenestekall kan ignoreres, ende galt, feile (med og uten utførelse) eller gå via en overgangstilstand - kun én gang", async () => {
    vendors.homeassistant.set("lock.a", "unlocked");
    vendors.homeassistant.ignoreNextService();
    expect((await call("lock/lock", "lock.a")).status).toBe(200);
    expect(await stateOf("lock.a")).toBe("unlocked");
    vendors.homeassistant.jamNextService("jammed");
    await call("lock/lock", "lock.a");
    expect(await stateOf("lock.a")).toBe("jammed");
    vendors.homeassistant.failNextService(500);
    expect((await call("lock/unlock", "lock.a")).status).toBe(500);
    expect(await stateOf("lock.a")).toBe("jammed");
    vendors.homeassistant.failNextService(502, { apply: true });
    expect((await call("lock/unlock", "lock.a")).status).toBe(502);
    expect(await stateOf("lock.a")).toBe("unlocked");
    vendors.homeassistant.transitionNextService(2);
    await call("lock/lock", "lock.a");
    expect([await stateOf("lock.a"), await stateOf("lock.a"), await stateOf("lock.a")]).toEqual(["locking", "locking", "locked"]);
    expect((await call("lock/unlock", "lock.a")).status, "en engangsstyring").toBe(200);
    expect(await stateOf("lock.a")).toBe("unlocked");
    expect(() => vendors.homeassistant.failNextService(200)).toThrow("ha_fail_status_out_of_range");
    expect(() => vendors.homeassistant.transitionNextService(0)).toThrow("ha_transition_reads_out_of_range");
    expect(world.unexpectedEgress().length).toBe(egressBefore);
  });

  it("andre domener, tjenester, entiteter og stier er uhåndtert: uventet utgående trafikk", async () => {
    vendors.homeassistant.set("lock.a", "locked").set("light.a", "off").set("cover.a", "open");
    expect((await call("light/turn_on", "light.a")).status).toBe(404);
    expect((await call("lock/open", "lock.a")).status).toBe(404);
    expect((await call("lock/unlock", "lock.ukjent")).status).toBe(404);
    expect((await call("lock/unlock", "cover.a")).status).toBe(404);
    expect((await fetch(`${world.url}/ha/api/states`, { headers: AUTH })).status).toBe(404);
    expect((await fetch(`${world.url}/ha/api/services/lock/unlock`, { headers: AUTH })).status).toBe(404);
    expect(vendors.homeassistant.stateOf("lock.a")).toBe("locked");
    expect(vendors.homeassistant.stateOf("cover.a")).toBe("open");
    expect(vendors.homeassistant.calls).toEqual([]);
    expect(world.unexpectedEgress().length).toBe(egressBefore + 6);
  });

  it("med forventet token må bæreren være nøyaktig den: en annen verdi er 401 uten virkning og vises som <rejected> (aldri verdien); umodellerte ruter telles fortsatt", async () => {
    vendors.homeassistant.set("lock.a", "locked").expectToken("composed-ha-token");
    const right = { authorization: "Bearer composed-ha-token" };
    for (const wrong of [AUTH, { authorization: "composed-ha-token" }, { authorization: "Bearer composed-ha-token-2" }, { authorization: "bearer composed-ha-token" }]) {
      expect((await read("lock.a", wrong)).status, wrong.authorization).toBe(401);
      expect((await call("lock/unlock", "lock.a", wrong)).status, wrong.authorization).toBe(401);
      expect(world.requests("homeassistant").at(-1)?.headers["authorization"], wrong.authorization).toBe("<rejected>");
    }
    expect((await call("lock/unlock", "lock.a", {})).status).toBe(401);
    expect(vendors.homeassistant.calls).toEqual([]);
    expect(vendors.homeassistant.reads).toEqual([]);
    expect(vendors.homeassistant.stateOf("lock.a")).toBe("locked");
    expect(JSON.stringify(world.requests("homeassistant"))).not.toContain("composed-ha-token");
    expect((await read("lock.a", right)).status).toBe(200);
    expect((await call("lock/unlock", "lock.a", right)).status).toBe(200);
    expect(world.requests("homeassistant").at(-1)?.headers["authorization"]).toBe("<masked>");
    expect(vendors.homeassistant.stateOf("lock.a")).toBe("unlocked");
    expect(world.unexpectedEgress().length).toBe(egressBefore);
    // En umodellert rute skjules ikke bak 401-en, heller ikke med feil token.
    expect((await fetch(`${world.url}/ha/api/states`, { headers: AUTH })).status).toBe(404);
    expect(world.unexpectedEgress().length).toBe(egressBefore + 1);
    // `reset` glemmer forventningen.
    vendors.homeassistant.reset();
    expect((await read("lock.a", AUTH)).status).toBe(404);
  });
});
