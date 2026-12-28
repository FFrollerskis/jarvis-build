import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithCallSignal } from "@jarvis/tool-gateway";
import { FikenTransport, NeonomicsTransport, VippsTransport, resetFikenAccessTokenCache } from "../src/index.ts";
import { classifyProviderFailure } from "../src/submit-guard.ts";

/**
 * WP-SECFIX32: finansklientene henter token selv. En feil (eller en frist) der er før pengekallet er sendt: aldri et ukjent utfall. `fetch` er stubbet, ingen ekte nettverk.
 */
const fixtureToken = (...parts: string[]): string => parts.join("-"); // fikstur-tokens bygges sammensatt ved kjøring (aldri en bokstavelig nøkkelform i kilden)
const TOKEN_URL = /accesstoken\/get|openid-connect\/token|oauth\/token/;
type Mode = "ok" | "network" | "503" | "hang";

let token: Mode = "ok";
let mutations = 0;
let mutationStatus = 200;

beforeEach(() => {
  token = "ok";
  mutations = 0;
  mutationStatus = 200;
  resetFikenAccessTokenCache();
  vi.stubEnv("JARVIS_FIKEN_CLIENT_ID", "test-client");
  vi.stubEnv("JARVIS_FIKEN_CLIENT_SECRET", fixtureToken("test", "secret"));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit): Promise<Response> => {
    if (TOKEN_URL.test(String(url))) {
      if (token === "network") throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }) });
      if (token === "503") return new Response("{}", { status: 503 });
      if (token === "hang") await new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error)));
      return new Response(JSON.stringify({ access_token: fixtureToken("access", "a"), expires_in: 1 }), { status: 200 });
    }
    mutations += 1;
    return new Response(JSON.stringify({ reference: "ref-1", redirectUrl: "https://pay.example.com/r" }), { status: mutationStatus });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const vipps = (): VippsTransport => new VippsTransport("client-1", fixtureToken("s", "1"), fixtureToken("k", "1"), "123456", "test");
const payment = { amountOre: 100, currency: "NOK", reference: "ref-1", paymentDescription: "test", returnUrl: "https://app.example.com/r", idempotencyKey: "idem-1" };
const calls: Array<[string, () => Promise<unknown>]> = [
  ["vipps", () => vipps().createPayment(payment)],
  ["neonomics", () => new NeonomicsTransport("client-1", fixtureToken("s", "1"), "device-1", "sandbox").initiateDomesticPayment({
    sessionId: "session-1", debtorAccountId: "acc-1", creditorName: "test", creditorAccountIdentifier: "12345678903", amountOre: 100, currency: "NOK", referenceText: "test", endToEndReference: "e2e-1"
  })],
  ["fiken", () => new FikenTransport(fixtureToken("refresh", "1"), "test-company").createGeneralJournalEntry({ description: "test", date: "2026-01-02", lines: [{ account: "1920", amount: 100 }, { account: "3000", amount: -100 }] })]
];
const failureOf = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => { throw new Error("expected a failure"); }, (err: unknown) => err);

describe.each(calls)("%s: token-hentingen feiler", (_name, call) => {
  it.each(["network", "503"] as const)("%s: ikke utført (ingen pengekall sendt)", async (mode) => {
    token = mode;
    expect(classifyProviderFailure(await failureOf(call))).toBe("not_executed");
    expect(mutations).toBe(0);
  });

  it("fristen går ut mens token hentes: ikke utført", async () => {
    token = "hang";
    const controller = new AbortController();
    const outcome = failureOf(() => runWithCallSignal(controller.signal, call));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("tool_timeout"));
    expect(classifyProviderFailure(await outcome)).toBe("not_executed");
    expect(mutations).toBe(0);
  });
});

it("kontroll: 5xx på selve pengekallet er fortsatt ukjent", async () => {
  mutationStatus = 503;
  expect(classifyProviderFailure(await failureOf(calls[1]![1]))).toBe("unknown");
  expect(mutations).toBe(1);
});

it("et tidligere ubesvart forsøk forblir ukjent selv om token-hentingen feiler etterpå (vipps)", async () => {
  mutationStatus = 503;
  const transport = vipps();
  let tokenCalls = 0;
  const stubbed = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit): Promise<Response> => {
    if (TOKEN_URL.test(String(url)) && (tokenCalls += 1) > 1) token = "network";
    return stubbed(url, init);
  });
  expect(classifyProviderFailure(await failureOf(() => transport.createPayment(payment)))).toBe("unknown");
  expect(mutations).toBe(1);
});
