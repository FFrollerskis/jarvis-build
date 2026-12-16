import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserBusyError, BrowserDeadlineError, MAX_CONCURRENT_CONTEXTS, PlaywrightBrowserEngine, type BrowserEngine } from "../src/browser-engine.ts";
import { HEALTH_CACHE_MS, createBrowserGateway } from "../src/server.ts";

/**
 * WP-SECFIX10 G4 (F9-3): Browser Gateway taaler en haengende side.
 *   (a) en side som aldri svarer (her: `page.title()` som aldri loeses) skal ikke holde plassen for alltid -
 *       arbeidet har en frist, konteksten lukkes, og plassen frigis;
 *   (b) `/health` caches noen sekunder og lager ikke en ny kontekst per kall.
 * Ingen ekte Chromium: en falsk nettleser injiseres via `launchBrowser`.
 */

interface FakeContext {
  closed: boolean;
}

interface FakeBrowserConfig {
  /** Hva `page.title()` gjoer: `hang` = loeses aldri. */
  title: "hang" | "ok";
  /** `context.close()` som aldri loeses. */
  closeHangs?: boolean;
  /** `page.goto()` som aldri loeses. */
  gotoHangs?: boolean;
  /** `context.close()` som kaster en vanlig feil. */
  closeThrows?: boolean;
  /** `browser.newContext()` bruker saa lang tid (ms). */
  newContextDelayMs?: number;
}

function makeFakeBrowser(config: FakeBrowserConfig) {
  const contexts: FakeContext[] = [];
  const browser = {
    async newContext() {
      if (config.newContextDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, config.newContextDelayMs));
      }
      const state: FakeContext = { closed: false };
      contexts.push(state);
      return {
        async route() {
          return undefined;
        },
        async newPage() {
          return {
            async goto() {
              if (config.gotoHangs === true) {
                return new Promise<never>(() => undefined);
              }
              return { headers: () => ({}) };
            },
            url: () => "https://example.com/",
            title: () => (config.title === "hang" ? new Promise<string>(() => undefined) : Promise.resolve("Fake title")),
            innerText: async () => "text",
            screenshot: async () => Buffer.from("png")
          };
        },
        async close() {
          state.closed = true;
          if (config.closeHangs === true) {
            return new Promise<never>(() => undefined);
          }
          if (config.closeThrows === true) {
            throw new Error("close failed");
          }
          return undefined;
        }
      };
    },
    on() {
      return undefined;
    },
    async close() {
      return undefined;
    }
  };
  return { browser, contexts };
}

function makeEngine(config: FakeBrowserConfig, extra: { workDeadlineMs?: number; closeDeadlineMs?: number } = {}) {
  const fake = makeFakeBrowser(config);
  const engine = new PlaywrightBrowserEngine({
    proxyServer: "http://127.0.0.1:1",
    launchBrowser: async () => fake.browser as never,
    workDeadlineMs: extra.workDeadlineMs ?? 40,
    closeDeadlineMs: extra.closeDeadlineMs ?? 40
  } as never);
  return { engine, contexts: fake.contexts };
}

describe("G4a: haengende side holder ikke plassen", () => {
  it("title() som aldri svarer: kallet avbrytes av fristen, konteksten lukkes og plassen frigis (tredje kall gir ikke busy)", async () => {
    const { engine, contexts } = makeEngine({ title: "hang" });
    const outcomes: string[] = [];
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 2; i += 1) {
      try {
        await engine.navigate("https://example.com/");
        outcomes.push("ok");
      } catch (error) {
        outcomes.push((error as Error).name);
      }
    }
    expect(outcomes.every((name) => name === "BrowserDeadlineError")).toBe(true);
    expect(outcomes).not.toContain("BrowserBusyError");
    expect(contexts).toHaveLength(MAX_CONCURRENT_CONTEXTS + 2);
    expect(contexts.every((context) => context.closed)).toBe(true);
  }, 10_000);

  it("goto() som aldri svarer: samme frist, samme frigjoering", async () => {
    const { engine, contexts } = makeEngine({ title: "hang", gotoHangs: true });
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 1; i += 1) {
      await expect(engine.extractText("https://example.com/")).rejects.toMatchObject({ name: "BrowserDeadlineError" });
    }
    expect(contexts.every((context) => context.closed)).toBe(true);
  }, 10_000);

  it("context.close() som ogsaa haenger: plassen frigis likevel etter lukkefristen", async () => {
    const { engine, contexts } = makeEngine({ title: "hang", closeHangs: true });
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 1; i += 1) {
      await expect(engine.navigate("https://example.com/")).rejects.toMatchObject({ name: "BrowserDeadlineError" });
    }
    expect(contexts).toHaveLength(MAX_CONCURRENT_CONTEXTS + 1);
  }, 10_000);

  it("samtidighetstaket gjelder fortsatt mens kall er i gang (to haengende kall + et tredje samtidig gir busy)", async () => {
    const { engine } = makeEngine({ title: "hang" }, { workDeadlineMs: 300 });
    const pending = Array.from({ length: MAX_CONCURRENT_CONTEXTS }, () => engine.navigate("https://example.com/").catch((error: Error) => error.name));
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(engine.navigate("https://example.com/")).rejects.toBeInstanceOf(BrowserBusyError);
    expect(await Promise.all(pending)).toEqual(Array(MAX_CONCURRENT_CONTEXTS).fill("BrowserDeadlineError"));
    // Etter fristen er plassene frie igjen.
    await expect(engine.navigate("https://example.com/")).rejects.toMatchObject({ name: "BrowserDeadlineError" });
  }, 10_000);

  it("en frisk side fungerer som foer (ingen regresjon)", async () => {
    const { engine, contexts } = makeEngine({ title: "ok" }, { workDeadlineMs: 2_000 });
    await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "Fake title" });
    expect(contexts[0]?.closed).toBe(true);
  });

  it("healthCheck har ogsaa en frist og lukker konteksten (haengende nettleser gir false, ikke et haengende kall)", async () => {
    const { engine, contexts } = makeEngine({ title: "ok", gotoHangs: true });
    await expect(engine.healthCheck()).resolves.toBe(false);
    expect(contexts.every((context) => context.closed)).toBe(true);
  }, 3_000);

  it("context.close() som kaster en vanlig feil svelges: kallet gir sitt vanlige resultat og plassen frigis", async () => {
    const { engine } = makeEngine({ title: "ok", closeThrows: true }, { workDeadlineMs: 2_000 });
    for (let i = 0; i < MAX_CONCURRENT_CONTEXTS + 2; i += 1) {
      await expect(engine.navigate("https://example.com/")).resolves.toEqual({ url: "https://example.com/", title: "Fake title" });
    }
  });

  it("en kontekst som blir ferdig laget ETTER fristen lukkes av den som lagde den (ingen lekkasje)", async () => {
    const { engine, contexts } = makeEngine({ title: "ok", newContextDelayMs: 150 }, { workDeadlineMs: 40 });
    await expect(engine.navigate("https://example.com/")).rejects.toMatchObject({ name: "BrowserDeadlineError" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.closed).toBe(true);
  });

  it("healthCheck: en kontekst som blir ferdig etter fristen lukkes ogsaa", async () => {
    const { engine, contexts } = makeEngine({ title: "ok", newContextDelayMs: 150 }, { workDeadlineMs: 40 });
    await expect(engine.healthCheck()).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.closed).toBe(true);
  });
});

class CountingEngine implements BrowserEngine {
  healthCalls = 0;
  healthy = true;
  gate: Promise<void> | undefined;
  async navigate(url: string) {
    return { url, title: "t" };
  }
  async extractText() {
    return "";
  }
  async screenshot() {
    return "";
  }
  async healthCheck() {
    this.healthCalls += 1;
    if (this.gate) await this.gate;
    return this.healthy;
  }
  async close() {
    return undefined;
  }
}

describe("G4b: /health caches", () => {
  let server: ReturnType<typeof createBrowserGateway> | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  async function boot(engine: BrowserEngine, clock: { t: number }) {
    server = createBrowserGateway({ engine, tokenSecret: "s".repeat(48), now: () => clock.t });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("mange kall innenfor cache-vinduet gir ett motorkall; etter vinduet testes paa nytt", async () => {
    const engine = new CountingEngine();
    const clock = { t: 1_000_000 };
    const base = await boot(engine, clock);
    for (let i = 0; i < 10; i += 1) {
      expect((await fetch(`${base}/health`)).status).toBe(200);
    }
    expect(engine.healthCalls).toBe(1);
    clock.t += HEALTH_CACHE_MS + 1;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(engine.healthCalls).toBe(2);
  });

  it("grensen: akkurat HEALTH_CACHE_MS etter forrige sjekk testes paa nytt; ett millisekund foer er det cachet", async () => {
    const engine = new CountingEngine();
    const clock = { t: 2_000_000 };
    const base = await boot(engine, clock);
    await fetch(`${base}/health`);
    clock.t += HEALTH_CACHE_MS - 1;
    await fetch(`${base}/health`);
    expect(engine.healthCalls).toBe(1);
    clock.t += 1;
    await fetch(`${base}/health`);
    expect(engine.healthCalls).toBe(2);
  });

  it("samtidige kall deler ett motorkall", async () => {
    const engine = new CountingEngine();
    let release: () => void = () => undefined;
    engine.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = await boot(engine, { t: 5_000_000 });
    const calls = Array.from({ length: 6 }, () => fetch(`${base}/health`));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const statuses = (await Promise.all(calls)).map((response) => response.status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200]);
    expect(engine.healthCalls).toBe(1);
  });

  it("en usunn nettleser gir 503 og det caches ogsaa (ingen ny kontekst per kall)", async () => {
    const engine = new CountingEngine();
    engine.healthy = false;
    const clock = { t: 9_000_000 };
    const base = await boot(engine, clock);
    for (let i = 0; i < 5; i += 1) {
      expect((await fetch(`${base}/health`)).status).toBe(503);
    }
    expect(engine.healthCalls).toBe(1);
    engine.healthy = true;
    clock.t += HEALTH_CACHE_MS + 1;
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("en frist-feil fra motoren gir generisk 504 uten intern tekst", async () => {
    const engine = new CountingEngine();
    engine.navigate = async () => {
      throw new BrowserDeadlineError();
    };
    const base = await boot(engine, { t: Date.now() });
    const { createHash } = await import("node:crypto");
    const { SERVICE_TOKEN_AUDIENCE, signServiceToken } = await import("../src/service-token.ts");
    const body = JSON.stringify({ action: "navigate", parameters: { url: "https://example.com" } });
    const now = Date.now();
    const token = signServiceToken("s".repeat(48), {
      aud: SERVICE_TOKEN_AUDIENCE, iat: now, exp: now + 30_000, jti: "jti-deadline", act: "navigate",
      bh: createHash("sha256").update(body, "utf8").digest("hex")
    } as never);
    const response = await fetch(`${base}/invoke`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body });
    expect(response.status).toBe(504);
    const json = (await response.json()) as { error: string };
    expect(json.error).toBe("timeout");
  });

  it("en motor som kaster gir 503 (ikke en uhaandtert feil)", async () => {
    const engine = new CountingEngine();
    engine.healthCheck = async () => {
      throw new Error("boom");
    };
    const base = await boot(engine, { t: 1 });
    expect((await fetch(`${base}/health`)).status).toBe(503);
  });
});
