import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

/** Brave-faken (WP-SYS9): kun websøket transporten sender; nøkkelen maskeres i forespørselsloggen, og alt annet er uventet utgående trafikk. */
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
  vendors.brave.reset();
});

const get = (path: string, token = true) =>
  fetch(`${world.url}${path}`, { headers: { "x-sys-original-host": "api.search.brave.com", ...(token ? { "x-subscription-token": "composed-at-runtime" } : {}) } });

describe("Brave-fake", () => {
  it("web/search gir de skriptede treffene og husker søketeksten; uten nøkkel 401; nøkkelen lagres aldri i klartekst", async () => {
    vendors.brave.setResults({ title: "T", url: "https://eksempel.invalid/a", description: "d æøå" });
    const before = world.unexpectedEgress().length;
    const res = await get("/res/v1/web/search?q=sys%20s%C3%B8k&count=3");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ web: { results: [{ title: "T", url: "https://eksempel.invalid/a", description: "d æøå" }] } });
    expect((await get("/res/v1/web/search?q=x", false)).status).toBe(401);
    expect(vendors.brave.queries).toEqual(["sys søk", "x"]);
    expect(JSON.stringify(world.requests("brave").map((r) => r.headers))).not.toContain("composed-at-runtime");
    expect(world.unexpectedEgress().length).toBe(before);
  });

  it("med forventet nøkkel er bare den rette godtatt: en annen er 401, søket er fortsatt registrert som sendt, og loggen viser <rejected>", async () => {
    vendors.brave.expectKey("composed-brave-key").setResults({ title: "T", url: "https://eksempel.invalid/a", description: "d" });
    const before = world.unexpectedEgress().length;
    expect((await get("/res/v1/web/search?q=feil")).status).toBe(401);
    expect(world.requests("brave").at(-1)?.headers["x-subscription-token"]).toBe("<rejected>");
    const right = await fetch(`${world.url}/res/v1/web/search?q=rett`, { headers: { "x-sys-original-host": "api.search.brave.com", "x-subscription-token": "composed-brave-key" } });
    expect(right.status).toBe(200);
    expect(world.requests("brave").at(-1)?.headers["x-subscription-token"]).toBe("<masked>");
    expect(vendors.brave.queries).toEqual(["feil", "rett"]);
    expect(JSON.stringify(world.requests("brave"))).not.toContain("composed-brave-key");
    expect(world.unexpectedEgress().length).toBe(before);
    vendors.brave.reset();
    expect((await get("/res/v1/web/search?q=etter")).status).toBe(200);
  });

  it("nyhetssøk, skriving og andre stier er uhåndtert: uventet utgående trafikk", async () => {
    const before = world.unexpectedEgress().length;
    expect((await get("/res/v1/news/search?q=x")).status).toBe(404);
    expect((await fetch(`${world.url}/res/v1/web/search?q=x`, { method: "POST", headers: { "x-sys-original-host": "api.search.brave.com" } })).status).toBe(404);
    expect(vendors.brave.queries).toEqual([]);
    expect(world.unexpectedEgress().length).toBe(before + 2);
  });
});
