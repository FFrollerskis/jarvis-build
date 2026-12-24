import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { createGithubWorld, type GithubWorld, type RealTransportBridge, type WorldRequest } from "../../src/testing.ts";
import { githubRecipe } from "./github-recipe.ts";
import { buildBridge, identities, startBridgeDatabase, type BridgeDatabase } from "./support.ts";

/**
 * WP-I2a: `globalThis.fetch` og `console` finnes én gang per PROSESS, ikke per bro. Broen bytter dem bare mens en flight pågår, og skal etterlate prosessen nøyaktig som den var:
 *  - etter at ALLE flighter er ferdige er `fetch` og `console` identiske med originalene, uansett start- og sluttrekkefølge og uansett om en flight feiler;
 *  - to flighter i samme bro deler avlyttingen (den første som blir ferdig gjenoppretter ingenting mens den andre flyr);
 *  - en ANNEN bro kan ikke ha en flight oppe samtidig: den nektes før noe globalt røres (ellers ville de to delt `globalThis.fetch` og sett hverandres verden);
 *  - den avlyttede fetchen tjener bare kall som hører til en aktiv flight i denne broen.
 * Verdenen under holder hver forespørsel til testen slipper den, så testen styrer nøyaktig hvilke flighter som overlapper (ingen ventetid, ingen klokke).
 */

const REPO = createGithubWorld().fixtures.repo;
const READ = { action: "github.read_repo_meta", parameters: { repo: REPO } as Record<string, JsonValue>, identity: identities.owner };
const consoleNow = (): Record<"log" | "info" | "warn" | "error" | "debug", unknown> => ({ log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug });
/** `ok`, eller feilkoden og -teksten (redaksjonssikker per kontrakten): en feilet flight skal si hvorfor i testutskriften. */
const outcomeOf = (result: { ok: boolean; error?: { code: string; message: string } }): string => (result.ok ? "ok" : `${result.error?.code ?? "?"}: ${result.error?.message ?? ""}`);

interface Deferred { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Venter på `promise`, men gir `fallback` etter `ms`: en test som feiler skal feile raskt, ikke henge i en holdt forespørsel. */
async function within<T>(promise: Promise<T>, fallback: T, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((resolve) => { timer = setTimeout(() => { resolve(fallback); }, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

interface ControlledWorld {
  world: GithubWorld;
  /** Settes til false for at forespørsler slippes rett gjennom. */
  hold: { on: boolean };
  /** Alle forespørsler verdenen har tatt imot (også de som holdes). */
  seen: WorldRequest[];
  /** Resolves når minst `count` forespørsler står holdt i verdenen. */
  arrived(count: number): Promise<void>;
  /** Slipp den holdte forespørselen med denne indeksen (ankomstrekkefølge). */
  open(index: number): void;
  /** Slipp alle holdte forespørsler (og la senere gå rett gjennom). */
  openAll(): void;
  /** Kalles inne i verdenen (altså i flightens kontekst) for hver forespørsel. */
  onHandle: { run?: (() => void) | undefined };
}

function controlledWorld(options: { hold: boolean }): ControlledWorld {
  const inner = createGithubWorld();
  const seen: WorldRequest[] = [];
  const gates: Deferred[] = [];
  const waiting: Array<{ count: number; resolve: () => void }> = [];
  const hold = { on: options.hold };
  const onHandle: { run?: (() => void) | undefined } = {};
  const world: GithubWorld = {
    ...inner,
    handle: async (request: WorldRequest) => {
      seen.push(request);
      onHandle.run?.();
      if (hold.on) {
        const gate = deferred();
        gates.push(gate);
        for (const w of waiting.filter((x) => gates.length >= x.count)) w.resolve();
        await gate.promise;
      }
      return inner.handle(request);
    }
  };
  return {
    world, hold, seen, onHandle,
    arrived: (count) => (gates.length >= count ? Promise.resolve() : new Promise<void>((resolve) => { waiting.push({ count, resolve }); })),
    open: (index) => { gates[index]!.resolve(); },
    openAll: () => { hold.on = false; for (const g of gates) g.resolve(); }
  };
}

describe("broen etterlater prosessen som den var (global fetch og console), og to broer kan ikke fly samtidig", () => {
  let db: BridgeDatabase;
  beforeAll(async () => { db = await startBridgeDatabase(); }, 300_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  const worlds: ControlledWorld[] = [];
  const started: Array<Promise<unknown>> = [];
  const world = (options: { hold: boolean }): ControlledWorld => { const w = controlledWorld(options); worlds.push(w); return w; };
  const fly = (bridge: RealTransportBridge): ReturnType<RealTransportBridge["adapter"]["invoke"]> => {
    const flight = bridge.adapter.invoke(READ);
    started.push(flight.catch(() => undefined));
    return flight;
  };
  /** Starter to flighter i samme bro slik at den første flightens forespørsel alltid er den første holdte (ankomstrekkefølgen er ellers ikke styrt, og en holdt forespørsel går ut på tid i flightens egen tidsgrense). */
  const flyTwo = async (bridge: RealTransportBridge, w: ControlledWorld): Promise<readonly [ReturnType<typeof fly>, ReturnType<typeof fly>]> => {
    const first = fly(bridge);
    await w.arrived(1);
    const second = fly(bridge);
    await w.arrived(2);
    return [first, second];
  };

  /**
   * Erstatter prosessens fetch med en sentinel (stedet en «ekte» fetch ville nådd): ingen flight skal noen gang kalle den. Holdte forespørsler slippes og alle flighter avsluttes FØR sentinelen fjernes,
   * så en test som feiler midtveis ikke etterlater en flight som gjenoppretter en gammel verdi i neste test.
   */
  async function withSentinel(run: (sentinel: ReturnType<typeof vi.fn>, originalConsole: ReturnType<typeof consoleNow>) => Promise<void>): Promise<void> {
    const sentinel = vi.fn(async () => { throw new Error("real_fetch_reached"); });
    vi.stubGlobal("fetch", sentinel);
    const originalConsole = consoleNow();
    try {
      await run(sentinel, originalConsole);
      expect(sentinel).not.toHaveBeenCalled();
      expect(globalThis.fetch).toBe(sentinel);
      expect(consoleNow()).toEqual(originalConsole);
    } finally {
      for (const w of worlds) w.openAll();
      await Promise.allSettled(started);
      worlds.length = 0;
      started.length = 0;
      vi.unstubAllGlobals();
    }
  }

  it("en annen bro nektes mens en flight pågår: ingenting globalt røres, og den første flighten fullføres og gjenoppretter alt", async () => {
    await withSentinel(async (sentinel, originalConsole) => {
      const a = world({ hold: true });
      const b = world({ hold: false });
      const builtA = await buildBridge(db, githubRecipe(a.world), "default");
      const builtB = await buildBridge(db, githubRecipe(b.world), "default");
      const flightA = fly(builtA.bridge);
      await a.arrived(1);
      const during = { fetch: globalThis.fetch, console: consoleNow() };
      expect(during.fetch).not.toBe(sentinel);
      expect(during.console.log).not.toBe(originalConsole.log);

      await expect(fly(builtB.bridge)).rejects.toThrow("real_transport_bridge_concurrent_flight");
      expect(globalThis.fetch).toBe(during.fetch);
      expect(consoleNow()).toEqual(during.console);
      expect(b.seen).toHaveLength(0);
      expect(builtB.bridge.requestLog()).toHaveLength(0);
      expect(builtB.bridge.violations()).toEqual([]);

      a.open(0);
      const resultA = await flightA;
      expect(resultA.ok).toBe(true);
      expect(globalThis.fetch).toBe(sentinel);
      expect(consoleNow()).toEqual(originalConsole);
      expect(a.seen).toHaveLength(1);

      // Låsen er sluppet: den andre broen kan nå fly, og etterlater også prosessen som den var.
      const resultB = await fly(builtB.bridge);
      expect(resultB.ok).toBe(true);
      expect(b.seen).toHaveLength(1);
    });
  }, 120_000);

  it("en flight som feiler gjenoppretter fetch og console og slipper låsen (en annen bro kan fly etterpå)", async () => {
    await withSentinel(async (sentinel) => {
      const a = world({ hold: false });
      const b = world({ hold: false });
      const builtA = await buildBridge(db, githubRecipe(a.world), "default");
      const builtB = await buildBridge(db, githubRecipe(b.world), "default");
      vi.spyOn(builtA.gateway, "execute").mockRejectedValueOnce(new Error("gateway_blew_up"));
      await expect(fly(builtA.bridge)).rejects.toThrow("gateway_blew_up");
      expect(globalThis.fetch).toBe(sentinel);
      const resultB = await fly(builtB.bridge);
      expect(resultB.ok).toBe(true);
      expect(globalThis.fetch).toBe(sentinel);
    });
  }, 120_000);

  it.each([
    ["den første flighten blir ferdig først", [0, 1]],
    ["den siste flighten blir ferdig først", [1, 0]]
  ] as const)("to flighter i samme bro deler avlyttingen: %s, og først når begge er ferdige er fetch og console som før", async (_label, order) => {
    await withSentinel(async (sentinel, originalConsole) => {
      const w = world({ hold: true });
      const { bridge } = await buildBridge(db, githubRecipe(w.world), "default");
      const flights = await flyTwo(bridge, w);
      const interceptor = globalThis.fetch;
      expect(interceptor).not.toBe(sentinel);
      const [first, second] = order;
      w.open(first);
      expect(outcomeOf(await flights[first]!)).toBe("ok");
      // Den ene flighten er ferdig, den andre flyr fortsatt: avlyttingen står og gjenopprettes ikke ennå.
      expect(globalThis.fetch).toBe(interceptor);
      expect(consoleNow().log).not.toBe(originalConsole.log);
      w.open(second);
      expect(outcomeOf(await flights[second]!)).toBe("ok");
      expect(globalThis.fetch).toBe(sentinel);
      expect(consoleNow()).toEqual(originalConsole);
      expect(w.seen).toHaveLength(2);
    });
  }, 120_000);

  it.each([
    ["den første blir ferdig først", 0],
    ["den siste blir ferdig først", 1]
  ] as const)("den gjenværende flighten kan fortsatt kalle leverandøren etter at den andre er ferdig (%s): bare den ferdige tas ut av broens liste", async (_label, done) => {
    await withSentinel(async () => {
      const w = world({ hold: true });
      const { bridge } = await buildBridge(db, githubRecipe(w.world), "default");
      // Ett nytt kall i hver flights egen kontekst, fanget idet flightens første forespørsel når verdenen (indeks = ankomstrekkefølge).
      const callFrom: Array<() => Promise<string>> = [];
      w.onHandle.run = (): void => {
        const run = AsyncLocalStorage.snapshot();
        callFrom.push(() => run(() => globalThis.fetch(`https://api.github.com/repos/${REPO}`).then((r) => `served ${r.status}`, (e: unknown) => (e as Error).message)));
      };
      const flights = await flyTwo(bridge, w);
      w.onHandle.run = undefined;
      const remaining = 1 - done;
      w.open(done);
      expect(outcomeOf(await flights[done]!)).toBe("ok");
      w.hold.on = false;
      expect(await within(callFrom[remaining]!(), "call_waited_in_the_world")).toBe("served 200");
      expect(bridge.violations()).toEqual([]);
      w.open(remaining);
      expect(outcomeOf(await flights[remaining]!)).toBe("ok");
    });
  }, 120_000);

  it("det som skrives til konsollen mens en flight pågår havner i observasjonene, ikke i den ekte konsollen, også etter at en annen flight er ferdig", async () => {
    await withSentinel(async () => {
      const w = world({ hold: true });
      const built = await buildBridge(db, githubRecipe(w.world), "default");
      const flights = await flyTwo(built.bridge, w);
      w.open(0);
      await flights[0];
      console.info("marker-while-second-flight-runs");
      w.open(1);
      await flights[1];
      expect(built.observations.logs.some((line) => line.includes("marker-while-second-flight-runs"))).toBe(true);
    });
  }, 120_000);

  it("et kall til fetch som ikke hører til en flight i denne broen avvises som brudd og når aldri verdenen", async () => {
    await withSentinel(async () => {
      const w = world({ hold: true });
      const { bridge } = await buildBridge(db, githubRecipe(w.world), "default");
      // Opprettet FØR flighten, så den løper utenfor flightens kontekst.
      const stray = (async () => {
        await w.arrived(1);
        return globalThis.fetch(`https://api.github.com/repos/${REPO}`).then(() => "served", (e: unknown) => (e as Error).message);
      })();
      const flight = fly(bridge);
      expect(await within(stray, "stray_call_waited_in_the_world")).toBe("real_transport_bridge_fetch_outside_flight");
      expect(bridge.violations()).toEqual(["outside_flight GET api.github.com"]);
      expect(w.seen).toHaveLength(1);
      w.open(0);
      expect((await flight).ok).toBe(true);
      expect(bridge.adapter.providerCalls?.()).toBe(1);
    });
  }, 120_000);

  it("etter den siste flighten er `fetch` den ekte igjen: et etternølende kall når den og føres ikke som brudd (dokumentert grense)", async () => {
    const sentinel = vi.fn(async () => { throw new Error("real_fetch_reached"); });
    vi.stubGlobal("fetch", sentinel);
    try {
      const w = world({ hold: false });
      const { bridge } = await buildBridge(db, githubRecipe(w.world), "default");
      let late: (() => Promise<string>) | undefined;
      w.onHandle.run = (): void => {
        const run = AsyncLocalStorage.snapshot();
        late = () => run(() => globalThis.fetch(`https://api.github.com/repos/${REPO}`).then(() => "served", (e: unknown) => (e as Error).message));
        w.onHandle.run = undefined;
      };
      expect((await fly(bridge)).ok).toBe(true);
      expect(globalThis.fetch).toBe(sentinel);
      expect(await within(late!(), "late_call_hung")).toBe("real_fetch_reached");
      expect(sentinel).toHaveBeenCalledTimes(1);
      expect(bridge.violations()).toEqual([]);
      expect(w.seen).toHaveLength(1);
    } finally {
      worlds.length = 0;
      started.length = 0;
      vi.unstubAllGlobals();
    }
  }, 120_000);

  it("et kall fra en flight som allerede er ferdig avvises på samme måte mens en ny flight pågår", async () => {
    await withSentinel(async () => {
      const w = world({ hold: false });
      const { bridge } = await buildBridge(db, githubRecipe(w.world), "default");
      let late: (() => Promise<string>) | undefined;
      w.onHandle.run = (): void => {
        const run = AsyncLocalStorage.snapshot();
        late = () => run(() => globalThis.fetch(`https://api.github.com/repos/${REPO}`).then(() => "served", (e: unknown) => (e as Error).message));
        w.onHandle.run = undefined;
      };
      expect((await fly(bridge)).ok).toBe(true);
      expect(late).toBeDefined();
      w.hold.on = true;
      const second = fly(bridge);
      await w.arrived(1);
      expect(await within(late!(), "late_call_waited_in_the_world")).toBe("real_transport_bridge_fetch_outside_flight");
      expect(bridge.violations()).toEqual(["outside_flight GET api.github.com"]);
      expect(w.seen).toHaveLength(2);
      w.open(0);
      expect((await second).ok).toBe(true);
      expect(bridge.adapter.providerCalls?.()).toBe(2);
    });
  }, 120_000);
});
