import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isFromNonMutatingCall, runWithCallSignal, withNoMutationEffect } from "@jarvis/tool-gateway";
import { FikenApiError, fikenAccessToken } from "../src/fiken-transport.ts";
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

it("to fiken-kall som deler en utveksling får hver sin merkede kopi av feilen, uten kobling tilbake til den delte", async () => {
  let exchanges = 0;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", async (): Promise<Response> => {
    exchanges += 1;
    await gate;
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  });
  const waiting = [1, 2].map(() => failureOf(() => fikenAccessToken(fixtureToken("refresh", "1"))));
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [first, second] = await Promise.all(waiting);
  expect(exchanges).toBe(1);
  expect(first).not.toBe(second);
  for (const err of [first, second]) {
    expect(err).toBeInstanceOf(TypeError);
    expect(err).toMatchObject({ message: "fetch failed", cause: { message: "read ECONNRESET", code: "ECONNRESET" } });
    expect(isFromNonMutatingCall(err)).toBe(true);
    expect(classifyProviderFailure(err)).toBe("not_executed");
  }
});

it("merking endrer aldri originalen, og kopien beholder klasse, egne felt og melding", () => {
  const shared = new FikenApiError("fiken_api_error_503", 503, true);
  const marked = withNoMutationEffect(shared);
  expect(marked).not.toBe(shared);
  expect(isFromNonMutatingCall(shared)).toBe(false);
  expect(isFromNonMutatingCall(marked)).toBe(true);
  expect(marked).toBeInstanceOf(FikenApiError);
  expect(marked).toMatchObject({ message: "fiken_api_error_503", httpStatus: 503, retryable: true });
  expect((marked as Error).stack).toBe(shared.stack);
  const timedOut = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const copy = withNoMutationEffect(timedOut);
  expect(copy).not.toBe(timedOut);
  expect(copy).toBeInstanceOf(DOMException);
  expect(copy).toMatchObject({ name: "TimeoutError", message: timedOut.message });
  expect(isFromNonMutatingCall(copy)).toBe(true);
  expect(isFromNonMutatingCall(timedOut)).toBe(false);
  const frozen = Object.freeze(new Error("boom"));
  expect(isFromNonMutatingCall(withNoMutationEffect(frozen))).toBe(true);
  // Kallets egen avbruddsårsak deles aldri: den merkes på stedet, så den som fanger den kjenner den igjen.
  const controller = new AbortController();
  const own = new Error("tool_timeout");
  controller.abort(own);
  expect(runWithCallSignal(controller.signal, () => withNoMutationEffect(own))).toBe(own);
  expect(isFromNonMutatingCall(own)).toBe(true);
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
