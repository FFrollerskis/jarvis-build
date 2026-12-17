import { describe, expect, it } from "vitest";
import { CLOSE_DEADLINE_MS, MAX_CONCURRENT_CONTEXTS, PlaywrightBrowserEngine, WORK_DEADLINE_MS } from "../src/browser-engine.ts";
import { INVOKE_TIMEOUT_MS } from "../src/server.ts";

/**
 * WP-SECFIX10 fiksrunde 1 (F4): plassen frigis ALLTID (ogsaa naar `close()` kaster synkront), og en nettleser der en lukking har
 * overskredet fristen resirkuleres naar ingen kall er i gang. Ingen ekte Chromium: falsk motor via `launchBrowser`.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FakeCtx {
  closed: number;
  url: string;
}

function fakeFactory(options: { closeThrowsSync?: boolean; hangBlank?: boolean; slowBlank?: boolean } = {}) {
  const browsers: Array<{ closeCalls: number; contexts: FakeCtx[] }> = [];
  const launch = async () => {
    const state = { closeCalls: 0, contexts: [] as FakeCtx[] };
    browsers.push(state);
    return {
      async newContext() {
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
                if (options.slowBlank === true && url === "about:blank") await sleep(250);
                return { headers: () => ({}) };
              },
              url: () => ctx.url,
              async title() {
                if (ctx.url.includes("slow")) await sleep(250);
                return "t";
              },
              innerText: async () => "text",
              screenshot: async () => Buffer.from("png")
            };
          },
          close() {
            ctx.closed += 1;
            if (options.closeThrowsSync === true) throw new Error("sync-close-failure");
            if (ctx.url.includes("hangclose") || (options.hangBlank === true && ctx.url === "about:blank")) return new Promise<never>(() => undefined);
            return Promise.resolve();
          }
        };
      },
      on() {
        return undefined;
      },
      async close() {
        state.closeCalls += 1;
      }
    } as never;
  };
  return { browsers, launch };
}

function engineFor(factory: ReturnType<typeof fakeFactory>, deadlines: { work?: number; close?: number } = {}) {
  return new PlaywrightBrowserEngine({
    proxyServer: "http://127.0.0.1:1",
    launchBrowser: factory.launch,
    workDeadlineMs: deadlines.work ?? 2_000,
    closeDeadlineMs: deadlines.close ?? 40
  } as never);
}

describe("F4.1: plassen frigis ALLTID", () => {
  it("synkront kastende close(): kallet gir sitt vanlige resultat og ingen plass lekker (fler enn taket kall etter hverandre)", async () => {
    const factory = fakeFactory({ closeThrowsSync: true });
    const engine = engineFor(factory);
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 3; i += 1) {
      await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "t" });
    }
    expect((engine as unknown as { inFlight: number }).inFlight).toBe(0);
  });

  it("synkront kastende close() etter en fristfeil: kalleren faar fortsatt BrowserDeadlineError, plassen er frigitt", async () => {
    const factory = fakeFactory({ closeThrowsSync: true });
    const engine = engineFor(factory, { work: 30 });
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 2; i += 1) {
      await expect(engine.navigate("https://slow.example.com/")).rejects.toMatchObject({ name: "BrowserDeadlineError" });
    }
    expect((engine as unknown as { inFlight: number }).inFlight).toBe(0);
  });

  it("plassen holdes til lukkingen er ferdig (eller fristen), saa antall samtidige kontekster fortsatt er begrenset", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory, { close: 400 });
    const hanging = Array.from({ length: MAX_CONCURRENT_CONTEXTS }, () => engine.navigate("https://hangclose.example.com/"));
    await sleep(100);
    await expect(engine.navigate("https://example.com/")).rejects.toMatchObject({ name: "BrowserBusyError" });
    await Promise.allSettled(hanging);
  });
});

describe("F4.2: resirkulering etter utloept lukkefrist", () => {
  it("hengende close() uten andre kall: nettleseren lukkes og neste kall faar en NY nettleser", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    await expect(engine.navigate("https://hangclose.example.com/")).resolves.toEqual({ url: "https://hangclose.example.com/", title: "t" });
    await sleep(20);
    expect(factory.browsers).toHaveLength(1);
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "t" });
    expect(factory.browsers).toHaveLength(2);
    expect(factory.browsers[1]?.closeCalls).toBe(0);
    // Den nye nettleseren brukes videre (ingen ny resirkulering uten ny hengende lukking).
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
  });

  it("et kall som er i gang drepes ALDRI av resirkuleringen: nettleseren lukkes foerst naar det siste kallet er ferdig", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    const slow = engine.navigate("https://slow.example.com/");
    await sleep(30);
    await engine.navigate("https://hangclose.example.com/");
    // Det trege kallet er fortsatt i gang: ingen lukking av nettleseren enda.
    expect(factory.browsers[0]?.closeCalls).toBe(0);
    await expect(slow).resolves.toEqual({ url: "https://slow.example.com/", title: "t" });
    await sleep(20);
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
  });

  it("vanlige kall uten hengende lukking resirkulerer aldri (ingen unoedig omstart)", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    for (let i = 0; i < 5; i += 1) await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(1);
    expect(factory.browsers[0]?.closeCalls).toBe(0);
  });

  it("en lukking som kaster en vanlig feil (ikke frist) gir ikke resirkulering", async () => {
    const factory = fakeFactory({ closeThrowsSync: true });
    const engine = engineFor(factory);
    for (let i = 0; i < 3; i += 1) await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(1);
    expect(factory.browsers[0]?.closeCalls).toBe(0);
  });

  it("healthCheck med hengende lukking resirkulerer ogsaa", async () => {
    const factory = fakeFactory({ hangBlank: true });
    const engine = engineFor(factory);
    await expect(engine.healthCheck()).resolves.toBe(true);
    await sleep(20);
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "t" });
    expect(factory.browsers).toHaveLength(2);
  });

  it("en helsesjekk som er i gang drepes heller ikke av resirkulering: lukkingen venter til den er ferdig", async () => {
    const factory = fakeFactory({ slowBlank: true });
    const engine = engineFor(factory);
    const health = engine.healthCheck();
    await sleep(50);
    await engine.navigate("https://hangclose.example.com/");
    expect(factory.browsers[0]?.closeCalls).toBe(0);
    await expect(health).resolves.toBe(true);
    await sleep(20);
    expect(factory.browsers[0]?.closeCalls).toBe(1);
  });

  it("close() paa motoren lukker den gjeldende nettleseren og glemmer den", async () => {
    const factory = fakeFactory();
    const engine = engineFor(factory);
    await engine.navigate("https://example.com/");
    await engine.close();
    expect(factory.browsers[0]?.closeCalls).toBe(1);
    await engine.navigate("https://example.com/");
    expect(factory.browsers).toHaveLength(2);
  });
});

describe("F4.3: fristene er innbyrdes konsistente", () => {
  it("WORK_DEADLINE_MS + CLOSE_DEADLINE_MS <= INVOKE_TIMEOUT_MS (rutens 504 kommer aldri foer motorens frister)", () => {
    expect(WORK_DEADLINE_MS + CLOSE_DEADLINE_MS).toBeLessThanOrEqual(INVOKE_TIMEOUT_MS);
    expect(WORK_DEADLINE_MS).toBe(25_000);
    expect(CLOSE_DEADLINE_MS).toBe(5_000);
    expect(INVOKE_TIMEOUT_MS).toBe(30_000);
  });
});
