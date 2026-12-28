import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/** Heartbeat-faken (WP-SYS10): kun GET på `/hb/`, registrerer det som ble sendt (header-NAVN, aldri verdier), og alt annet er uventet utgående trafikk. */
let world: FakeWorld;
let vendors: WorldVendors;

beforeAll(async () => {
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
});
afterAll(async () => {
  await world.stop();
});
beforeEach(() => {
  vendors.heartbeat.reset();
});

describe("heartbeat-fake", () => {
  it("GET gir 200 OK og registrerer sti, user-agent og header-navn; kroppslengden er 0; failNext gjelder ett ping", async () => {
    const before = world.unexpectedEgress().length;
    const res = await fetch(`${world.url}/hb/uptime/key-1`, { headers: { "user-agent": "jarvis-test/1", "x-extra": "verdi-som-ikke-lagres" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("OK");
    vendors.heartbeat.failNext(503);
    expect((await fetch(`${world.url}/hb/backup/key-2/fail`)).status).toBe(503);
    expect((await fetch(`${world.url}/hb/backup/key-2/fail`)).status).toBe(200);
    const [first] = vendors.heartbeat.to("/hb/uptime/key-1");
    expect(first).toMatchObject({ path: "/hb/uptime/key-1", query: "", userAgent: "jarvis-test/1", bodyLength: 0 });
    expect(first!.headerNames).toContain("x-extra");
    expect(JSON.stringify(vendors.heartbeat.pings)).not.toContain("verdi-som-ikke-lagres");
    expect(vendors.heartbeat.pings.map((p) => p.path)).toEqual(["/hb/uptime/key-1", "/hb/backup/key-2/fail", "/hb/backup/key-2/fail"]);
    expect(world.unexpectedEgress().length).toBe(before);
  });

  it("andre metoder og stier utenfor /hb/ er uhåndtert: uventet utgående trafikk, og ingenting registreres", async () => {
    const before = world.unexpectedEgress().length;
    expect((await fetch(`${world.url}/hb/x`, { method: "POST", body: "noe" })).status).toBe(404);
    expect((await fetch(`${world.url}/hbx`)).status).toBe(404);
    expect(vendors.heartbeat.pings).toEqual([]);
    expect(world.unexpectedEgress().length).toBe(before + 2);
  });

  it("failNext utenfor 4xx/5xx avvises", () => {
    expect(() => vendors.heartbeat.failNext(200)).toThrow("heartbeat_fail_status_out_of_range");
  });
});
