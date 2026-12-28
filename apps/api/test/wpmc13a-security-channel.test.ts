import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderRejectedError } from "@jarvis/comms";
import { SECURITY_ALERT_CHANNEL_ENV, independentAlertRef, type AlertTransport, type ChannelSelfTestResult, type IndependentAlertChannel, type IndependentAlertMessage } from "@jarvis/core";
import { syntheticAccount, syntheticCredential, syntheticRecipient, syntheticSender, syntheticTelegramCredential } from "../../../modules/core/test/support/mc13a-fixtures.ts";
import { classifyAlertTransportError, createSecurityAlertChannel, createSelfTestSecretProvider, createSmsAlertTransport, createTelegramAlertTransport } from "../src/security-alert-channel.ts";
import { SECURITY_CHANNEL_SELFTEST_CONFIRM, runSecurityChannelSelfTestCli } from "../src/security-channel-selftest-cli.ts";

/**
 * WP-MC13a K6 (DV7): adapterne for den uavhengige varslingskanalen og selvtest-kommandoen. INGEN ekte leverandør og ingen nettverk: den globale `fetch` er byttet ut i hver test (en test uten egen stub feiler høyt), så de EKSISTERENDE adapterne
 * (`TwilioSmsAdapter` og `TelegramTransport`, begge via `guardedFetch`) kjører med sin egen kode, og testen ser nøyaktig hva som ville gått ut. Alle verdier er fiktive og BYGGET VED KJØRING (repoet er offentlig: ingen literal som ligner et telefonnummer eller en nøkkel).
 */
const NAMES = SECURITY_ALERT_CHANNEL_ENV;
const RECIPIENT = syntheticRecipient();
const SENDER = syntheticSender();
const ACCOUNT = syntheticAccount();
const CREDENTIAL = syntheticCredential();
const TG_CREDENTIAL = syntheticTelegramCredential();
const CHAT_ID = ["-100", "9".repeat(10)].join("");
const RAW = [RECIPIENT, SENDER, ACCOUNT, CREDENTIAL, TG_CREDENTIAL, CHAT_ID];
const AT = "2026-12-03T06:00:00.000Z";
const NOW = Date.parse(AT);
const ALERT: IndependentAlertMessage = { kind: "alert", severity: "critical", type: "recovery_or_passkey", occurred_at: AT, correlation_id: "corr-abc-123" };
/** `ref` er de 12 første hex-tegnene av sha256 over korrelasjons-id-en (aldri id-en selv). */
const TEXT = `JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: ${independentAlertRef("corr-abc-123")}`;

const smsEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT, [NAMES.sender]: SENDER, [NAMES.account]: ACCOUNT, [NAMES.credential]: CREDENTIAL, ...over
});
const telegramEnv = (): Record<string, string | undefined> => ({ [NAMES.kind]: "telegram", [NAMES.recipient]: CHAT_ID, [NAMES.credential]: TG_CREDENTIAL });
const leaks = (text: string): string[] => RAW.filter((v) => text.includes(v));

interface FetchCall { url: string; init: RequestInit }
let calls: FetchCall[] = [];
const respond = (status: number, body: unknown): typeof fetch => async (url, init) => {
  calls.push({ url: String(url), init: init ?? {} });
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
};
const failWith = (err: unknown): typeof fetch => async (url, init) => {
  calls.push({ url: String(url), init: init ?? {} });
  throw err;
};
const networkError = (code: string): Error => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code} ${CREDENTIAL}`), { code }) });

beforeEach(() => {
  calls = [];
  // Ingen test kan nå nettverket: uten egen stub feiler `fetch` høyt (og telles).
  vi.stubGlobal("fetch", async (url: unknown) => {
    calls.push({ url: String(url), init: {} });
    throw new Error("NETTVERK_FORBUDT_I_TEST");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("A: SMS over den eksisterende TwilioSmsAdapter (stubbet fetch)", () => {
  it("sender nøyaktig ÉN POST til kontoens Messages-endepunkt med Basic-autentisering og skjemakodet kropp (To, From, Body)", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    const r = await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: TEXT }, CREDENTIAL);
    expect(r).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe(`Basic ${Buffer.from(`${ACCOUNT}:${CREDENTIAL}`).toString("base64")}`);
    const body = new URLSearchParams(String(calls[0]?.init.body));
    expect([...body.keys()].sort()).toEqual(["Body", "From", "To"]);
    expect(body.get("To")).toBe(RECIPIENT);
    expect(body.get("From")).toBe(SENDER);
    expect(body.get("Body")).toBe(TEXT);
  });

  it("uten avsender eller konto sendes ingenting (channel_config_invalid)", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SMx" }));
    expect(await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: null, account: ACCOUNT, text: TEXT }, CREDENTIAL)).toEqual({ ok: false, code: "channel_config_invalid" });
    expect(await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: null, text: TEXT }, CREDENTIAL)).toEqual({ ok: false, code: "channel_config_invalid" });
    expect(calls).toHaveLength(0);
  });

  const failures: Array<[string, typeof fetch, string]> = [
    ["entydig avslag (401)", respond(401, { code: 20003, message: `Authenticate ${RECIPIENT} ${CREDENTIAL}` }), "transport_rejected"],
    ["avmeldt mottaker (400, 21610)", respond(400, { code: 21610 }), "transport_rejected"],
    ["for mange kall (429)", respond(429, { code: 20429 }), "transport_rejected"],
    ["leverandørfeil (500): utfallet er ukjent", respond(500, { message: "intern feil" }), "transport_outcome_unknown"],
    ["leverandørfeil (503)", respond(503, "tjenesten er nede"), "transport_outcome_unknown"],
    ["2xx uten melding-id: utfallet er ukjent", respond(201, {}), "transport_outcome_unknown"],
    ["2xx med uleselig kropp: utfallet er ukjent", respond(201, "ikke json {"), "transport_outcome_unknown"],
    ["tilkobling nektet: aldri sendt", failWith(networkError("ECONNREFUSED")), "transport_unreachable"],
    ["DNS-feil: aldri sendt", failWith(networkError("ENOTFOUND")), "transport_unreachable"],
    ["nullstilt forbindelse: utfallet er ukjent", failWith(networkError("ECONNRESET")), "transport_outcome_unknown"],
    ["tidsavbrudd: utfallet er ukjent", failWith(Object.assign(new Error("tidsavbrudd"), { name: "TimeoutError" })), "transport_outcome_unknown"]
  ];
  for (const [name, stub, code] of failures) {
    it(`${name} -> ${code}; resultatet bærer kun koden`, async () => {
      vi.stubGlobal("fetch", stub);
      const r = await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: TEXT }, CREDENTIAL);
      expect(r).toEqual({ ok: false, code });
      expect(leaks(JSON.stringify(r))).toEqual([]);
    });
  }

  it("en ugyldig konto-ID (utrygg for URL-en) sendes aldri og gir en kode, ikke en feiltekst", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SMx" }));
    const r = await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: "../admin", text: TEXT }, CREDENTIAL);
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect(leaks(JSON.stringify(r))).toEqual([]);
  });

  it("et avbruddssignal AVBRYTER selve forespørselen (ikke bare ventetiden): fetch ser et avbrutt signal, og resultatet er `transport_outcome_unknown` (forespørselen kan ha nådd leverandøren)", async () => {
    let seen: AbortSignal | undefined;
    vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      seen = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        seen?.addEventListener("abort", () => reject(Object.assign(new Error("avbrutt"), { name: "AbortError" })), { once: true });
      });
    }) as typeof fetch);
    const controller = new AbortController();
    const pending = createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: TEXT }, CREDENTIAL, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    expect(seen?.aborted).toBe(false);
    controller.abort();
    expect(await pending).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(seen?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("uten signal kjører kallet som før, og et allerede avbrutt signal gir et ukjent utfall uten å vente", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    expect(await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: TEXT }, CREDENTIAL)).toEqual({ ok: true });
    const aborted = new AbortController();
    aborted.abort();
    vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (init?.signal?.aborted === true) throw Object.assign(new Error("avbrutt"), { name: "AbortError" });
      return new Response("{}", { status: 201 });
    }) as typeof fetch);
    expect(await createSmsAlertTransport().send({ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: TEXT }, CREDENTIAL, { signal: aborted.signal })).toEqual({ ok: false, code: "transport_outcome_unknown" });
  });
});

describe("B: Telegram over den eksisterende TelegramTransport (stubbet fetch)", () => {
  it("sender nøyaktig ÉN POST til sendMessage med chat-id og tekst; mottakeren er den konfigurerte (ikke JARVIS_TELEGRAM_CHAT_ID)", async () => {
    vi.stubGlobal("fetch", respond(200, { ok: true, result: { message_id: 42 } }));
    vi.stubEnv("JARVIS_TELEGRAM_CHAT_ID", "999999999");
    const r = await createTelegramAlertTransport().send({ recipient: CHAT_ID, sender: null, account: null, text: TEXT }, TG_CREDENTIAL);
    vi.unstubAllEnvs();
    expect(r).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${TG_CREDENTIAL}/sendMessage`);
    expect(calls[0]?.init.method).toBe("POST");
    // WP-SECFIX29: lenkeforhåndsvisning er slått av også på varslene; mottaker og tekst sendes som før.
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ chat_id: CHAT_ID, text: TEXT, link_preview_options: { is_disabled: true } });
  });

  const failures: Array<[string, typeof fetch, string]> = [
    ["ugyldig nøkkel (401)", respond(401, { ok: false }), "transport_rejected"],
    ["feil chat-id (400)", respond(400, { ok: false }), "transport_rejected"],
    ["for mange kall (429)", respond(429, { ok: false }), "transport_rejected"],
    ["leverandørfeil (502): utfallet er ukjent", respond(502, "bad gateway"), "transport_outcome_unknown"],
    ["2xx med uleselig kropp: utfallet er ukjent", respond(200, "ikke json {"), "transport_outcome_unknown"],
    ["tilkobling nektet: aldri sendt", failWith(networkError("ECONNREFUSED")), "transport_unreachable"],
    ["nullstilt forbindelse: utfallet er ukjent", failWith(networkError("ECONNRESET")), "transport_outcome_unknown"],
    ["ukjent feil", failWith(new Error(`noe gikk galt med ${TG_CREDENTIAL}`)), "transport_error"]
  ];
  for (const [name, stub, code] of failures) {
    it(`${name} -> ${code}; verken URL (med nøkkelen), mottaker eller feiltekst slipper gjennom`, async () => {
      vi.stubGlobal("fetch", stub);
      const r = await createTelegramAlertTransport().send({ recipient: CHAT_ID, sender: null, account: null, text: TEXT }, TG_CREDENTIAL);
      expect(r).toEqual({ ok: false, code });
      expect(leaks(JSON.stringify(r))).toEqual([]);
    });
  }

  it("en nøkkel med punktum-segmenter (som ville endret URL-stien) sendes aldri; skråstrek eller snabel-a i nøkkelen kan aldri flytte kallet til en annen vert", async () => {
    vi.stubGlobal("fetch", respond(200, { ok: true, result: { message_id: 1 } }));
    for (const bad of ["abc/../../admin", "abc/%2e%2e/x/yyyy", "abc/./x/yyyy"]) {
      const r = await createTelegramAlertTransport().send({ recipient: CHAT_ID, sender: null, account: null, text: TEXT }, bad);
      expect(r.ok, bad).toBe(false);
    }
    expect(calls).toHaveLength(0);
    const odd = ["ab/cdef/ghij", "x@evil.example:443/abcdefg", "evil.example?x=1abcdefg", "../zzzzzzzz", "%2e%2e/abcdefgh"];
    for (const value of odd) await createTelegramAlertTransport().send({ recipient: CHAT_ID, sender: null, account: null, text: TEXT }, value);
    expect(calls.map((c) => new URL(c.url).host)).toEqual(odd.map(() => "api.telegram.org"));
  });

  it("et avbruddssignal AVBRYTER også Telegram-forespørselen, og resultatet er `transport_outcome_unknown`", async () => {
    let seen: AbortSignal | undefined;
    vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      seen = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        seen?.addEventListener("abort", () => reject(Object.assign(new Error("avbrutt"), { name: "AbortError" })), { once: true });
      });
    }) as typeof fetch);
    const controller = new AbortController();
    const pending = createTelegramAlertTransport().send({ recipient: CHAT_ID, sender: null, account: null, text: TEXT }, TG_CREDENTIAL, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    expect(await pending).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("C: klassifiseringen (kun feilens form, aldri innholdet)", () => {
  const cases: Array<[string, unknown, string]> = [
    ["ProviderRejectedError", new ProviderRejectedError("twilio", "21610"), "transport_rejected"],
    ["outcome_unknown-markør", new Error("outcome_unknown:comms_twilio_http_500"), "transport_outcome_unknown"],
    ["telegram_error_401", new Error("telegram_error_401"), "transport_rejected"],
    ["telegram_error_429", new Error("telegram_error_429"), "transport_rejected"],
    ["telegram_error_500", new Error("telegram_error_500"), "transport_outcome_unknown"],
    ["telegram_error_599", new Error("telegram_error_599"), "transport_outcome_unknown"],
    ["chat-id mangler", new Error("telegram_chat_id_not_configured"), "channel_config_invalid"],
    ["comms_provider_unreachable", new Error("comms_provider_unreachable:twilio"), "transport_unreachable"],
    ["fetch failed uten årsak", new TypeError("fetch failed"), "transport_outcome_unknown"],
    ["ECONNREFUSED", networkError("ECONNREFUSED"), "transport_unreachable"],
    ["ECONNRESET", networkError("ECONNRESET"), "transport_outcome_unknown"],
    ["vanlig Error", new Error("noe"), "transport_error"],
    ["ikke en Error: streng", "tekst", "transport_error"],
    ["ikke en Error: null", null, "transport_error"],
    ["ikke en Error: objekt", { message: "outcome_unknown:x" }, "transport_error"]
  ];
  for (const [name, err, code] of cases) {
    it(`${name} -> ${code}`, () => {
      expect(classifyAlertTransportError(err)).toBe(code);
    });
  }

  it("en feil hvis message-getter kaster klassifiseres uten å kaste", () => {
    const evil = Object.defineProperty(new Error("x"), "message", { get() { throw new Error("getter kastet"); } });
    expect(classifyAlertTransportError(evil)).toBe("transport_error");
  });
});

describe("D: kanalen satt sammen (miljø først, så hemmelighetsleverandør) med de ekte adapterne bak stubbet fetch", () => {
  it("SMS: send gir ÉN POST med riktig tekst; selvtesten sender testmalen og gir ok", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    const channel = createSecurityAlertChannel({ env: smsEnv(), now: () => NOW });
    expect(await channel.send(ALERT)).toEqual({ ok: true });
    expect(new URLSearchParams(String(calls[0]?.init.body)).get("Body")).toBe(TEXT);
    const test = await channel.selfTest();
    expect(test).toEqual({ ok: true, kind: "sms", code: null, tested_at: AT });
    expect(new URLSearchParams(String(calls[1]?.init.body)).get("Body")).toBe("JARVIS SIKKERHETSVARSEL; TEST av varslingskanalen; tid: 2026-12-03T06:00:00Z; ingen handling kreves");
    expect(calls).toHaveLength(2);
  });

  it("Telegram: send gir ÉN POST til sendMessage", async () => {
    vi.stubGlobal("fetch", respond(200, { ok: true, result: { message_id: 7 } }));
    expect(await createSecurityAlertChannel({ env: telegramEnv(), now: () => NOW }).send(ALERT)).toEqual({ ok: true });
    expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${TG_CREDENTIAL}/sendMessage`);
  });

  it("en Twilio-formet nøkkel avvises for Telegram og omvendt (nøkkelens form er per kanal): ingen sending", async () => {
    vi.stubGlobal("fetch", respond(200, { ok: true, result: { message_id: 7 } }));
    expect(await createSecurityAlertChannel({ env: { ...telegramEnv(), [NAMES.credential]: CREDENTIAL }, now: () => NOW }).send(ALERT)).toEqual({ ok: false, code: "channel_config_invalid" });
    expect(await createSecurityAlertChannel({ env: smsEnv({ [NAMES.credential]: TG_CREDENTIAL }), now: () => NOW }).send(ALERT)).toEqual({ ok: false, code: "channel_config_invalid" });
    expect(calls).toHaveLength(0);
  });

  it("ref i meldingen er hashen av korrelasjons-id-en: en domenelignende id når aldri eierens telefon (B LOW 3)", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    const evil: IndependentAlertMessage = { ...ALERT, correlation_id: "evil.example.test" };
    expect(await createSecurityAlertChannel({ env: smsEnv(), now: () => NOW }).send(evil)).toEqual({ ok: true });
    const body = new URLSearchParams(String(calls[0]?.init.body)).get("Body") ?? "";
    expect(body).not.toContain("evil");
    expect(body).toMatch(/; ref: [0-9a-f]{12}$/);
  });

  it("ikke konfigurert: ingen kall og kode `channel_not_configured`", async () => {
    expect(await createSecurityAlertChannel({ env: {}, now: () => NOW }).send(ALERT)).toEqual({ ok: false, code: "channel_not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("hemmelighetsleverandøren brukes KUN når miljøet ikke har noen kanal; miljøet vinner når begge har", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    const asked: string[] = [];
    const OTHER = syntheticRecipient(2);
    const fromProvider = smsEnv({ [NAMES.recipient]: OTHER });
    const provider = { get: (ref: string): Promise<string | null> => { asked.push(ref); return Promise.resolve(fromProvider[ref] ?? null); } };
    expect(await createSecurityAlertChannel({ env: {}, secretProvider: provider, now: () => NOW }).send(ALERT)).toEqual({ ok: true });
    expect(new URLSearchParams(String(calls[0]?.init.body)).get("To")).toBe(OTHER);
    expect(asked.length).toBe(5);
    asked.length = 0;
    expect(await createSecurityAlertChannel({ env: smsEnv(), secretProvider: provider, now: () => NOW }).send(ALERT)).toEqual({ ok: true });
    expect(new URLSearchParams(String(calls[1]?.init.body)).get("To")).toBe(RECIPIENT);
    expect(asked).toEqual([]);
  });

  it("en feilkonfigurert miljøkanal stoppes og skjules ikke av hemmelighetsleverandøren", async () => {
    const provider = { get: (ref: string): Promise<string | null> => Promise.resolve(smsEnv()[ref] ?? null) };
    const r = await createSecurityAlertChannel({ env: smsEnv({ [NAMES.credential]: "kort" }), secretProvider: provider, now: () => NOW }).send(ALERT);
    expect(r).toEqual({ ok: false, code: "channel_config_invalid" });
    expect(calls).toHaveLength(0);
  });

  it("verdiene lekker ikke via kanalobjektet, selvtestresultatet eller et mislykket kall", async () => {
    vi.stubGlobal("fetch", failWith(networkError("ECONNRESET")));
    const channel = createSecurityAlertChannel({ env: smsEnv(), now: () => NOW });
    const results = [await channel.send(ALERT), await channel.selfTest()];
    for (const view of [JSON.stringify(channel), String(channel), JSON.stringify(results)]) expect(leaks(view)).toEqual([]);
    expect(results[0]).toEqual({ ok: false, code: "transport_outcome_unknown" });
  });

  it("kanalen kaster aldri, selv med en transport som kaster", async () => {
    const throwing: AlertTransport = { send: () => { throw new Error(`kastet ${CREDENTIAL}`); } };
    const r = await createSecurityAlertChannel({ env: smsEnv(), transports: { sms: throwing }, now: () => NOW }).send(ALERT);
    expect(r).toEqual({ ok: false, code: "transport_error" });
  });
});

describe("E: selvtest-kommandoen (status, tørrkjøring, bekreftet sending)", () => {
  interface Cap { out: string[]; err: string[]; io: { out(l: string): void; err(l: string): void } }
  const cap = (): Cap => {
    const c: Cap = { out: [], err: [], io: { out: (l) => { c.out.push(l); }, err: (l) => { c.err.push(l); } } };
    return c;
  };
  class FakeChannel implements IndependentAlertChannel {
    tests = 0;
    result: ChannelSelfTestResult = { ok: true, kind: "sms", code: null, tested_at: AT };
    send(): Promise<{ ok: true }> { return Promise.resolve({ ok: true }); }
    selfTest(): Promise<ChannelSelfTestResult> { this.tests += 1; return Promise.resolve(this.result); }
  }

  it("status: klar -> én linje med kanaltype, exit 0; verdiene vises ikke; ingenting sendes", async () => {
    const c = cap();
    const channel = new FakeChannel();
    expect(await runSecurityChannelSelfTestCli(["status"], { env: smsEnv(), io: c.io, channel })).toBe(0);
    expect(c.out).toEqual(['{"security_channel":{"ready":true,"status":"configured","kind":"sms","source":"env"}}']);
    expect(channel.tests).toBe(0);
    expect(calls).toHaveLength(0);
    expect(leaks(c.out.join("\n") + c.err.join("\n"))).toEqual([]);
  });

  it("status: ikke konfigurert og ugyldig -> exit 1 med status og kode; uten leverandør sier meldingen at KUN miljøet er sjekket (PARTIAL er synlig)", async () => {
    const a = cap();
    expect(await runSecurityChannelSelfTestCli(["status"], { env: {}, io: a.io })).toBe(1);
    expect(a.out).toEqual(['{"security_channel":{"ready":false,"status":"unconfigured","code":null,"source":"none"}}']);
    expect(a.err.join("\n")).toContain("kun miljøet er sjekket");
    const b = cap();
    expect(await runSecurityChannelSelfTestCli(["status"], { env: smsEnv({ [NAMES.credential]: "kort" }), io: b.io })).toBe(1);
    expect(b.out).toEqual(['{"security_channel":{"ready":false,"status":"invalid","code":"credential_invalid","source":"env"}}']);
    expect(leaks(b.out.join("\n") + b.err.join("\n"))).toEqual([]);
  });

  describe("kilder: miljøet først, så hemmelighetsleverandøren (som i api-prosessen)", () => {
    const providerOf = (values: Record<string, string | undefined>): { get(ref: string): Promise<string | null>; asked: string[] } => {
      const asked: string[] = [];
      return { asked, get: (ref: string) => { asked.push(ref); return Promise.resolve(values[ref] ?? null); } };
    };

    it("en kanal som KUN ligger hos leverandøren er klar, og `source` sier det (ikke en falsk «ikke konfigurert»)", async () => {
      const p = providerOf(smsEnv());
      const c = cap();
      expect(await runSecurityChannelSelfTestCli(["status"], { env: {}, io: c.io, secretProvider: p })).toBe(0);
      expect(c.out).toEqual(['{"security_channel":{"ready":true,"status":"configured","kind":"sms","source":"secret_provider"}}']);
      expect(c.err.join("\n")).toBe("");
      expect(leaks(c.out.join("\n"))).toEqual([]);
      expect(p.asked.length).toBeGreaterThan(0);
    });

    it("miljøet vinner når begge har en kanal: leverandøren spørres ikke; en FEILKONFIGURERT miljøkanal stopper (skjules ikke av leverandøren)", async () => {
      const p = providerOf(smsEnv());
      const ok = cap();
      expect(await runSecurityChannelSelfTestCli(["status"], { env: smsEnv(), io: ok.io, secretProvider: p })).toBe(0);
      expect(ok.out[0]).toContain('"source":"env"');
      const bad = cap();
      expect(await runSecurityChannelSelfTestCli(["status"], { env: smsEnv({ [NAMES.credential]: "kort" }), io: bad.io, secretProvider: p })).toBe(1);
      expect(bad.out).toEqual(['{"security_channel":{"ready":false,"status":"invalid","code":"credential_invalid","source":"env"}}']);
      expect(p.asked).toEqual([]);
    });

    it("hverken miljø eller leverandør har en kanal: unconfigured med source none, og meldingen sier at begge er sjekket", async () => {
      const c = cap();
      expect(await runSecurityChannelSelfTestCli(["status"], { env: {}, io: c.io, secretProvider: providerOf({}) })).toBe(1);
      expect(c.out).toEqual(['{"security_channel":{"ready":false,"status":"unconfigured","code":null,"source":"none"}}']);
      expect(c.err.join("\n")).toContain("miljøet og hemmelighetsleverandøren er sjekket");
    });

    it("en leverandør som ikke svarer gir `unavailable` med koden (aldri en stille suksess eller en feiltekst), exit 1", async () => {
      const c = cap();
      const down = { get: (): Promise<string | null> => Promise.reject(new Error(`nede ${CREDENTIAL}`)) };
      expect(await runSecurityChannelSelfTestCli(["status"], { env: {}, io: c.io, secretProvider: down })).toBe(1);
      expect(c.out).toEqual(['{"security_channel":{"ready":false,"status":"unavailable","code":"secret_provider_unavailable","source":"secret_provider"}}']);
      expect(leaks(c.out.join("\n") + c.err.join("\n"))).toEqual([]);
    });

    it("send --confirm sender over leverandørens verdier (ende til ende, stubbet fetch) og lekker ingen verdi", async () => {
      vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
      const c = cap();
      expect(await runSecurityChannelSelfTestCli(["send", "--confirm", "send-test"], { env: {}, io: c.io, secretProvider: providerOf(smsEnv()), now: () => NOW })).toBe(0);
      expect(calls).toHaveLength(1);
      expect(new URLSearchParams(String(calls[0]?.init.body)).get("To")).toBe(RECIPIENT);
      expect(c.out).toEqual([`{"security_channel_selftest":{"ok":true,"kind":"sms","code":null,"tested_at":"${AT}","source":"secret_provider"}}`]);
      expect(leaks(c.out.join("\n") + c.err.join("\n"))).toEqual([]);
    });

    it("selvtestens ekte leverandør (Infisical) uten INFISICAL_* i miljøet svarer umiddelbart «finnes ikke» uten nettverkskall (fail-closed)", async () => {
      for (const name of ["INFISICAL_URL", "INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET", "INFISICAL_PROJECT_ID"]) vi.stubEnv(name, "");
      const provider = createSelfTestSecretProvider();
      expect(await provider.get(NAMES.recipient)).toBeNull();
      expect(calls).toHaveLength(0);
      vi.unstubAllEnvs();
    });
  });

  it("send uten bekreftelse er en tørrkjøring: ingenting sendes, exit 0", async () => {
    const c = cap();
    const channel = new FakeChannel();
    expect(await runSecurityChannelSelfTestCli(["send"], { env: smsEnv(), io: c.io, channel })).toBe(0);
    expect(c.out).toEqual(['{"security_channel_selftest":{"dry_run":true,"kind":"sms","sent":false,"source":"env"}}']);
    expect(c.err.join("\n")).toContain(`--confirm ${SECURITY_CHANNEL_SELFTEST_CONFIRM}`);
    expect(channel.tests).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("send med feil bekreftelsesord er feil bruk (exit 2) og sender ingenting", async () => {
    for (const word of ["send", "yes", "SEND-TEST", "", "send-test "]) {
      const c = cap();
      const channel = new FakeChannel();
      expect(await runSecurityChannelSelfTestCli(["send", "--confirm", word], { env: smsEnv(), io: c.io, channel }), JSON.stringify(word)).toBe(2);
      expect(channel.tests).toBe(0);
    }
  });

  it("send --confirm send-test: sender testvarselet og skriver resultatet (ok), exit 0", async () => {
    const c = cap();
    const channel = new FakeChannel();
    expect(await runSecurityChannelSelfTestCli(["send", "--confirm", "send-test"], { env: smsEnv(), io: c.io, channel })).toBe(0);
    expect(c.out).toEqual([`{"security_channel_selftest":{"ok":true,"kind":"sms","code":null,"tested_at":"${AT}","source":"env"}}`]);
    expect(channel.tests).toBe(1);
  });

  it("en mislykket selvtest gir exit 1 med kode og kanaltype, aldri innhold", async () => {
    const c = cap();
    const channel = new FakeChannel();
    channel.result = { ok: false, kind: "sms", code: "transport_rejected", tested_at: AT };
    expect(await runSecurityChannelSelfTestCli(["send", "--confirm", "send-test"], { env: smsEnv(), io: c.io, channel })).toBe(1);
    expect(c.out).toEqual([`{"security_channel_selftest":{"ok":false,"kind":"sms","code":"transport_rejected","tested_at":"${AT}","source":"env"}}`]);
  });

  it("ende til ende med de ekte adapterne bak stubbet fetch: ÉN POST med testmalen, ok-linje, exit 0, ingen verdier i utdata", async () => {
    vi.stubGlobal("fetch", respond(201, { sid: "SM0123456789abcdef0123456789abcdef" }));
    const c = cap();
    expect(await runSecurityChannelSelfTestCli(["send", "--confirm", "send-test"], { env: smsEnv(), io: c.io, now: () => NOW })).toBe(0);
    expect(calls).toHaveLength(1);
    expect(new URLSearchParams(String(calls[0]?.init.body)).get("Body")).toContain("TEST av varslingskanalen");
    expect(c.out).toEqual([`{"security_channel_selftest":{"ok":true,"kind":"sms","code":null,"tested_at":"${AT}","source":"env"}}`]);
    expect(leaks(c.out.join("\n") + c.err.join("\n"))).toEqual([]);
  });

  it("ende til ende med feilende leverandør: exit 1 og koden `transport_rejected`", async () => {
    vi.stubGlobal("fetch", respond(401, { code: 20003 }));
    const c = cap();
    expect(await runSecurityChannelSelfTestCli(["send", "--confirm", "send-test"], { env: smsEnv(), io: c.io, now: () => NOW })).toBe(1);
    expect(c.out).toEqual([`{"security_channel_selftest":{"ok":false,"kind":"sms","code":"transport_rejected","tested_at":"${AT}","source":"env"}}`]);
  });

  it("feil bruk: ingen kommando, ukjent kommando, ekstra argumenter, flagg uten verdi -> exit 2 og bruksmelding", async () => {
    for (const args of [[], ["slett"], ["STATUS"], ["status", "--confirm", "send-test"], ["status", "ekstra"], ["send", "--confirm"], ["send", "--other", "x"], ["send", "--confirm", "send-test", "ekstra"], [""]]) {
      const c = cap();
      expect(await runSecurityChannelSelfTestCli(args, { env: smsEnv(), io: c.io, channel: new FakeChannel() }), JSON.stringify(args)).toBe(2);
      expect(c.out).toEqual([]);
      expect(c.err).toHaveLength(1);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("F: kildevakt (adapterne rører hverken database, tilkoblingsregister, gateway, logg eller prosessmiljø)", () => {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const strip = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/([^:"'`])\/\/[^\n]*/g, "$1");
  const read = (rel: string): string => strip(readFileSync(join(ROOT, rel), "utf8"));
  const importsOf = (text: string): string[] => [...text.matchAll(/(?:from|import)\s+"([^"]+)"/g)].map((m) => m[1] as string).sort();

  it("security-alert-channel.ts: importerer kun comms-, core- og tool-gateway-pakkene", () => {
    expect(importsOf(read("apps/api/src/security-alert-channel.ts"))).toEqual(["@jarvis/comms", "@jarvis/core", "@jarvis/tool-gateway"]);
  });
  it("security-channel-selftest-cli.ts: importerer kun core og adapterfilen; ingen prosess, logg eller database", () => {
    const text = read("apps/api/src/security-channel-selftest-cli.ts");
    expect(importsOf(text)).toEqual(["./security-alert-channel.ts", "@jarvis/core"]);
    for (const re of [/\bprocess\b/, /\bconsole\b/, /\bcreatePool\b|\bPool\b|\bpg\b/, /\bSELECT\b|\bINSERT\b/]) expect(re.test(text.replace(/"[^"\n]*"/g, '""').replace(/`[^`]*`/g, "``")), String(re)).toBe(false);
  });
  it("ingen av filene bruker ToolGateway, policy, tilkoblingsregister eller pool; bibliotekfilene leser ikke prosessmiljøet selv (det gis inn)", () => {
    for (const file of ["security-alert-channel.ts", "security-channel-selftest-cli.ts", "security-channel-selftest-main.ts"]) {
      const text = read(`apps/api/src/${file}`);
      for (const re of [/\bToolGateway\b/, /\bPolicyGateway\b/, /ConnectorRegistry|ConnectionRegistry|tool_connections/i, /\bcreatePool\b|\bPoolClient\b/]) {
        expect(re.test(text), `${file}: ${String(re)}`).toBe(false);
      }
      if (!file.endsWith("-main.ts")) expect(/process\.env/.test(text), `${file}: process.env`).toBe(false);
    }
  });
  it("prosess-inngangen er tynn: normaliserer miljøet, kaller CLI-en med process.env, setter exitCode (ingen annen logikk)", () => {
    const text = read("apps/api/src/security-channel-selftest-main.ts");
    expect(importsOf(text)).toEqual(["./normalize-env.ts", "./security-alert-channel.ts", "./security-channel-selftest-cli.ts"]);
    expect(text).toMatch(/process\.exitCode = await runSecurityChannelSelfTestCli\(process\.argv\.slice\(2\), \{\s*env: process\.env,\s*secretProvider: createSelfTestSecretProvider\(\),/);
    expect(text.split("\n").filter((l) => l.trim().length > 0).length).toBeLessThanOrEqual(8);
  });
});
