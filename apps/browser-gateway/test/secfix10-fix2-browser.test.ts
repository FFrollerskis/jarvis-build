import { describe, expect, it } from "vitest";
import { BrowserDeadlineError, PlaywrightBrowserEngine } from "../src/browser-engine.ts";

/**
 * WP-SECFIX10 fiksrunde 2 (G4): tester for de delene av nettleser-motorens resirkulering som fiksrunde 1 ikke låste:
 *   B05: en nettleser-lukking som kaster SYNKRONT under resirkulering stopper verken kallet eller resirkuleringen;
 *   B10: resirkuleringen rører aldri en NYERE nettleser enn den mistenkte;
 *   B12: `disconnected` fra en gammel nettleser visker ikke ut den nyere;
 *   B16: en lukking som er ferdig etter at kallet er avsluttet (sen kontekst) kan også utløse resirkulering.
 * Ingen ekte Chromium: falsk motor via `launchBrowser` (som også registrerer `disconnected`-lyttere, slik som ekte Chromium).
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Venter til `predicate` er sann (maks `ms`) og svarer om den ble det. Rask når alt er riktig; feiler først etter taket ellers. */
async function waitUntil(predicate: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) {
      return false;
    }
    await sleep(5);
  }
  return true;
}

interface FakeCtx {
  closed: number;
  url: string;
}

interface FakeBrowserState {
  closeCalls: number;
  contexts: FakeCtx[];
  /** Lyttere motoren har satt på `disconnected` (ekte Chromium melder fra til disse når nettleseren er lukket eller har krasjet). */
  disconnected: Array<() => void>;
  newContextCalls: number;
}

interface FactoryOptions {
  /** `browser.close()` er en vanlig (ikke-async) funksjon som kaster synkront. */
  browserCloseThrowsSync?: boolean;
  /** Forsinkelse (ms) i `newContext()` for de første kallene på den FØRSTE nettleseren (indeks = kallnummer). */
  firstBrowserNewContextDelays?: readonly number[];
  /** Konteksten som lages SEN (etter en forsinkelse) lukkes aldri. */
  lateContextCloseHangs?: boolean;
  /** `page.title()` for URL-er med «gated» venter til denne er løst (et kall som holder en jobb i gang så lenge testen vil). */
  gate?: Promise<void>;
}

function fakeFactory(options: FactoryOptions = {}) {
  const browsers: FakeBrowserState[] = [];
  const counters = { gatedWaiting: 0 };
  const launch = async () => {
    const index = browsers.length;
    const state: FakeBrowserState = { closeCalls: 0, contexts: [], disconnected: [], newContextCalls: 0 };
    browsers.push(state);
    return {
      async newContext() {
        const call = state.newContextCalls;
        state.newContextCalls += 1;
        const delay = index === 0 ? (options.firstBrowserNewContextDelays?.[call] ?? 0) : 0;
        if (delay > 0) {
          await sleep(delay);
        }
        const late = delay > 0;
        const ctx: FakeCtx = { closed: 0, url: "" };
        state.contexts.push(ctx);
        return {
          async route() {
            return undefined;
          },
          async newPage() {
            return {
              async goto(url: string) {
                ctx.url = url;
                return { headers: () => ({}) };
              },
              url: () => ctx.url,
              async title() {
                if (ctx.url.includes("gated") && options.gate !== undefined) {
                  counters.gatedWaiting += 1;
                  await options.gate;
                }
                return "t";
              },
              innerText: async () => "text",
              screenshot: async () => Buffer.from("png")
            };
          },
          close() {
            ctx.closed += 1;
            if (ctx.url.includes("hangclose") || (late && options.lateContextCloseHangs === true)) {
              return new Promise<never>(() => undefined);
            }
            return Promise.resolve();
          }
        };
      },
      on(event: string, listener: () => void) {
        if (event === "disconnected") {
          state.disconnected.push(listener);
        }
        return undefined;
      },
      // BEVISST en vanlig funksjon (ikke async): kan kaste synkront, i motsetning til en async-funksjon.
      close() {
        state.closeCalls += 1;
        if (options.browserCloseThrowsSync === true) {
          throw new Error("sync-browser-close-failure");
        }
        return Promise.resolve();
      }
    } as never;
  };
  return { browsers, counters, launch };
}

function engineFor(factory: ReturnType<typeof fakeFactory>, deadlines: { work?: number; close?: number } = {}) {
  return new PlaywrightBrowserEngine({
    proxyServer: "http://127.0.0.1:1",
    launchBrowser: factory.launch,
    workDeadlineMs: deadlines.work ?? 2_000,
    closeDeadlineMs: deadlines.close ?? 40
  } as never);
}

/** Det ekte Chromium gjør når en nettleser er lukket eller har krasjet: melder `disconnected` til alle lyttere. */
function disconnect(state: FakeBrowserState | undefined): void {
  for (const listener of state?.disconnected ?? []) {
    listener();
  }
}

describe("B05: en nettleser-lukking som kaster synkront under resirkulering", () => {
  it("hengende context.close() og en browser.close() som kaster synkront: kallet gir sitt vanlige resultat, lukkingen er forsøkt, neste kall får en ny nettleser", async () => {
    const factory = fakeFactory({ browserCloseThrowsSync: true });
    const engine = engineFor(factory);
    await expect(engine.navigate("https://hangclose.example.com/")).resolves.toEqual({ url: "https://hangclose.example.com/", title: "t" });
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    expect((engine as unknown as { inFlight: number }).inFlight).toBe(0);
    await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "t" });
    expect(factory.browsers).toHaveLength(2);
    expect(factory.browsers[1]?.closeCalls).toBe(0);
  });

  it("flere mistenkte nettlesere: en som kaster synkront hindrer ikke at de andre lukkes", async () => {
    // To nettlesere er mistenkt samtidig (A krasjet og ble erstattet av B mens en jobb holdt resirkuleringen tilbake).
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory = fakeFactory({ browserCloseThrowsSync: true, gate });
    const engine = engineFor(factory);
    const gated = engine.navigate("https://gated.example.com/");
    expect(await waitUntil(() => factory.counters.gatedWaiting === 1)).toBe(true);
    await engine.navigate("https://hangclose.example.com/");
    disconnect(factory.browsers[0]);
    await engine.navigate("https://hangclose.example.com/");
    expect(factory.browsers).toHaveLength(2);
    release();
    await expect(gated).resolves.toEqual({ url: "https://gated.example.com/", title: "t" });
    // Begge mistenkte nettlesere er forsøkt lukket, selv om lukkingen kastet synkront.
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    expect(factory.browsers[1]?.closeCalls).toBe(1);
  });
});

describe("B10: resirkuleringen rører aldri en nyere nettleser enn den mistenkte", () => {
  it("A mistenkes, A krasjer og B tas i bruk mens en jobb pågår: når jobben er ferdig lukkes A, og B beholdes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory = fakeFactory({ gate });
    const engine = engineFor(factory);
    const gated = engine.navigate("https://gated.example.com/"); // holder en jobb i gang på A
    expect(await waitUntil(() => factory.counters.gatedWaiting === 1)).toBe(true);
    await engine.navigate("https://hangclose.example.com/"); // A mistenkes (lukkefrist), resirkuleringen utsettes
    expect(factory.browsers).toHaveLength(1);
    expect(factory.browsers[0]?.closeCalls).toBe(0);
    disconnect(factory.browsers[0]); // A krasjer: motoren glemmer den
    await engine.navigate("https://example.com/"); // B startes
    expect(factory.browsers).toHaveLength(2);
    release();
    await expect(gated).resolves.toEqual({ url: "https://gated.example.com/", title: "t" });
    // Siste jobb er ferdig: A (den mistenkte) lukkes. B er en ANNEN nettleser og skal ikke røres.
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    expect(factory.browsers[1]?.closeCalls).toBe(0);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
    expect(factory.browsers[1]?.closeCalls).toBe(0);
  });

  it("KONTROLL: er den mistenkte nettleseren fortsatt den gjeldende, glemmes den, og neste kall får en ny", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    await engine.navigate("https://hangclose.example.com/");
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
  });
});

describe("B12: disconnected fra en gammel nettleser visker ikke ut den nyere", () => {
  it("frakobling av den GJELDENDE nettleseren gir en ny nettleser ved neste kall", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    await engine.navigate("https://example.com/");
    expect(factory.browsers[0]?.disconnected).toHaveLength(1);
    disconnect(factory.browsers[0]);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
    // Den nye brukes videre.
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
  });

  it("frakobling av en GAMMEL (resirkulert) nettleser etter at en nyere er tatt i bruk lar den nyere stå", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    await engine.navigate("https://example.com/"); // A
    await engine.navigate("https://hangclose.example.com/"); // A mistenkes og resirkuleres
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await engine.navigate("https://example.com/"); // B
    expect(factory.browsers).toHaveLength(2);
    // Chromium melder `disconnected` for A når den er lukket: det skal ikke ramme B.
    disconnect(factory.browsers[0]);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
    expect(factory.browsers[1]?.closeCalls).toBe(0);
  });
});

describe("B16: en lukking som er ferdig etter at kallet er avsluttet kan også utløse resirkulering", () => {
  it("newContext() er treg (arbeidsfristen går ut først) og den sene konteksten lar seg ikke lukke: nettleseren resirkuleres uten at et nytt kall trengs", async () => {
    const factory = fakeFactory({ firstBrowserNewContextDelays: [400], lateContextCloseHangs: true });
    const engine = engineFor(factory, { work: 150, close: 60 });
    await expect(engine.navigate("https://example.com/")).rejects.toBeInstanceOf(BrowserDeadlineError);
    // Kallet er avsluttet; den sene konteksten finnes ikke enda, og ingenting er mistenkt.
    expect(factory.browsers[0]?.contexts).toHaveLength(0);
    expect(factory.browsers[0]?.closeCalls).toBe(0);
    expect(await waitUntil(() => factory.browsers[0]?.closeCalls === 1)).toBe(true);
    // Den sene konteksten ble forsøkt lukket, og det var DEN som utløste lukkingen av nettleseren.
    expect(factory.browsers[0]?.contexts[0]?.closed).toBe(1);
    await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "t" });
    expect(factory.browsers).toHaveLength(2);
  });

  it("KONTROLL: en sen kontekst som lukkes normalt gir ingen resirkulering", async () => {
    const factory = fakeFactory({ firstBrowserNewContextDelays: [300] });
    const engine = engineFor(factory, { work: 100, close: 60 });
    await expect(engine.navigate("https://example.com/")).rejects.toBeInstanceOf(BrowserDeadlineError);
    expect(await waitUntil(() => factory.browsers[0]?.contexts[0]?.closed === 1)).toBe(true);
    await sleep(150);
    expect(factory.browsers[0]?.closeCalls).toBe(0);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(1);
  });
});
