import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { format, inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, type SecurityRisk, type SecurityRuleId } from "@jarvis/contracts";
import {
  CHANNEL_FAILURE_CODES, ChainedAlertChannelConfigSource, EnvAlertChannelConfigSource, INDEPENDENT_CHANNEL_KINDS, IndependentAlertMessageError, IndependentChannelAlertSink, ProviderIndependentAlertChannel, RedactedValue,
  SECURITY_ALERT_CHANNEL_ENV, SecretProviderAlertChannelConfigSource, independentAlertRef, parseChannelConfig, renderIndependentAlertText, runChannelSelfTest,
  type AlertChannelConfigSource, type AlertTransport, type ChannelConfigResult, type ChannelFailureCode, type ChannelSelfTestResult, type IndependentAlertChannel, type IndependentAlertMessage, type SecurityAlertNotification
} from "../src/index.ts";
import { FakeTransport as BaseTransport, smsEnv as baseSmsEnv, syntheticAccount, syntheticCredential, syntheticRecipient, syntheticSender, syntheticTelegramCredential } from "./support/mc13a-fixtures.ts";
import { stripComments } from "./support/sink-guard.ts";

/**
 * WP-MC13a K6 (DV7): den uavhengige varslingskanalen som PORT. Alle verdier (mottaker, avsender, konto, nøkkel) er BYGGET VED KJØRING av deler (`support/mc13a-fixtures.ts`): ingen tallstreng som ligner et telefonnummer og ingen nøkkel-lignende literal
 * står i kildefilen (repoet er offentlig). INGEN ekte leverandør og ingen nettverk: transporten er en fake. Bevist her: formatkontroll av konfigurasjonen med korte feilkoder (nøkkelen i Telegram- og Twilio-formen), kildene (miljø, hemmelighetsleverandør,
 * kjede) og at verdiene aldri gjengis (JSON, streng, inspect, feilresultater), den faste malen (kun alvor, type, tid og en HASHET sporingsreferanse; GSM-7-trygg; lukkede verdier), kanalens feilkoder og at en feilende kanal alltid er synlig (kode),
 * selvtesten, sinken (grunnleggende; tiernes og delbudsjettenes oppførsel står i `wpmc13a-sink-budget`) og at kjernefilen ikke kan nå databasen, tilkoblingsregisteret eller en logg.
 */
const RECIPIENT = syntheticRecipient(1);
const SENDER = syntheticSender();
const ACCOUNT = syntheticAccount();
const CREDENTIAL = syntheticCredential();
const TG_CREDENTIAL = syntheticTelegramCredential();
const CHAT_ID = ["-100", "9".repeat(10)].join("");
const RAW_VALUES = [RECIPIENT, SENDER, ACCOUNT, CREDENTIAL, TG_CREDENTIAL, CHAT_ID];
const NAMES = SECURITY_ALERT_CHANNEL_ENV;
const NOW = Date.parse("2026-12-03T06:00:00.000Z");
const AT = "2026-12-03T06:00:00.000Z";

const smsEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => baseSmsEnv(over);
const telegramEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  [NAMES.kind]: "telegram", [NAMES.recipient]: CHAT_ID, [NAMES.credential]: TG_CREDENTIAL, ...over
});
const leaks = (text: string): string[] => RAW_VALUES.filter((v) => text.includes(v));

type Step = { ok: true } | { ok: false; code: ChannelFailureCode } | "throw" | "garbage";
/** En transport med styrbare svar (inkludert en som kaster og en som svarer meningsløst), og valgfri latens. */
class FakeTransport extends BaseTransport {
  steps: Step[] = [];
  delay = 0;
  override async send(request: Parameters<AlertTransport["send"]>[0], credential: string, options?: Parameters<AlertTransport["send"]>[2]): ReturnType<AlertTransport["send"]> {
    this.sent.push(request);
    this.credentials.push(credential);
    this.signals.push(options?.signal);
    if (this.delay > 0) await new Promise((r) => setTimeout(r, this.delay));
    const step = this.steps.shift() ?? ({ ok: true } as const);
    if (step === "throw") throw new Error(`transport kastet: ${request.recipient} ${credential}`);
    if (step === "garbage") return undefined as never;
    return step;
  }
}
const source = (env: Record<string, string | undefined>): AlertChannelConfigSource => new EnvAlertChannelConfigSource(env);
const channelOf = (env: Record<string, string | undefined>, t: Partial<Record<"sms" | "telegram", AlertTransport>>, now: () => number = () => NOW): ProviderIndependentAlertChannel =>
  new ProviderIndependentAlertChannel({ source: source(env), transports: t, now });

const ALERT: IndependentAlertMessage = { kind: "alert", severity: "critical", type: "recovery_or_passkey", occurred_at: AT, correlation_id: "corr-abc-123" };
const REF = independentAlertRef("corr-abc-123");
const notification = (over: Partial<SecurityAlertNotification> = {}): SecurityAlertNotification => ({
  alert_id: "a-0001", scope: { kind: "org", tenant_id: "t-secret-tenant" }, rule_id: "recovery_or_passkey", severity: "critical", intents: ["notify_security_channel", "elevate_risk"], correlation_id: "corr-abc-123", occurred_at: AT, ...over
});

describe("A: RedactedValue gjengir aldri verdien", () => {
  const hidden = ["hemmelig", "verdi", "123456"].join("-"); // bygget ved kjøring (ingen hemmelighetslignende literal i repoet)
  const v = new RedactedValue(hidden);
  it("JSON, streng, mal-streng, sammenslåing, formatering og inspect viser `[redacted]`", () => {
    expect(JSON.stringify({ v })).toBe('{"v":"[redacted]"}');
    expect(String(v)).toBe("[redacted]");
    expect(`${v}`).toBe("[redacted]");
    expect(`${v}x`).toBe("[redacted]x");
    expect(v + "").toBe("[redacted]");
    expect(inspect(v)).toBe("[redacted]");
    expect(inspect({ nested: { v } }, { depth: 8 })).not.toContain(hidden);
    expect(format("%s %o %O %j %d", v, v, v, v, v)).not.toContain(hidden);
  });
  it("ingen egenskap er synlig (nøkler, eieregenskaper, spredning, JSON av en kopi)", () => {
    expect(Object.keys(v)).toEqual([]);
    expect(Object.getOwnPropertyNames(v)).toEqual([]);
    expect(Object.getOwnPropertySymbols(v)).toEqual([]);
    expect(JSON.stringify({ ...v })).toBe("{}");
    expect(JSON.stringify(Object.assign({}, v))).toBe("{}");
    expect(Object.isFrozen(v)).toBe(true);
  });
  it("`reveal()` er den eneste veien ut", () => {
    expect(v.reveal()).toBe(hidden);
  });
  it("eksplisitte kall til toString/valueOf/toJSON/toPrimitive avslører ikke verdien (B C06/C22: mutantene `toString`/`valueOf` overlevde)", () => {
    for (const out of [v.toString(), String(v.valueOf()), v.toJSON(), String(v[Symbol.toPrimitive]()), inspect(v), `${v}`]) expect(out).toBe("[redacted]");
  });
});

describe("B: formatkontroll av konfigurasjonen (kort kode, aldri verdi)", () => {
  const parse = (env: Record<string, string | undefined>): ChannelConfigResult => parseChannelConfig((name) => env[NAMES[name]]);
  const withoutPlus = RECIPIENT.slice(1);

  it("ingen kanalvalg = ikke konfigurert (også blank verdi); ukjent kanal = ugyldig", () => {
    expect(parse({})).toEqual({ status: "unconfigured" });
    expect(parse({ [NAMES.kind]: "" })).toEqual({ status: "unconfigured" });
    expect(parse({ [NAMES.kind]: "   " })).toEqual({ status: "unconfigured" });
    expect(parse({ [NAMES.kind]: "email" })).toEqual({ status: "invalid", code: "kind_invalid" });
    expect(parse({ [NAMES.kind]: "SMS" })).toEqual({ status: "invalid", code: "kind_invalid" });
    expect([...INDEPENDENT_CHANNEL_KINDS]).toEqual(["sms", "telegram"]);
  });

  it("SMS: gyldig konfigurasjon; verdiene er RedactedValue; etterfølgende linjeskift/blank fjernes", () => {
    const r = parse(smsEnv({ [NAMES.credential]: `${CREDENTIAL}\n`, [NAMES.recipient]: ` ${RECIPIENT} ` }));
    expect(r.status).toBe("configured");
    if (r.status !== "configured") return;
    expect(r.config.kind).toBe("sms");
    expect(r.config.recipient.reveal()).toBe(RECIPIENT);
    expect(r.config.sender?.reveal()).toBe(SENDER);
    expect(r.config.account?.reveal()).toBe(ACCOUNT);
    expect(r.config.credential.reveal()).toBe(CREDENTIAL);
    for (const x of [r.config.recipient, r.config.sender, r.config.account, r.config.credential]) expect(x).toBeInstanceOf(RedactedValue);
  });

  it("Telegram: kun mottaker (chat-id) og nøkkel kreves; avsender og konto ignoreres (null)", () => {
    const r = parse(telegramEnv({ [NAMES.sender]: SENDER, [NAMES.account]: ACCOUNT }));
    expect(r.status).toBe("configured");
    if (r.status !== "configured") return;
    expect(r.config.kind).toBe("telegram");
    expect(r.config.recipient.reveal()).toBe(CHAT_ID);
    expect(r.config.credential.reveal()).toBe(TG_CREDENTIAL);
    expect(r.config.sender).toBeNull();
    expect(r.config.account).toBeNull();
    expect(parse(telegramEnv({ [NAMES.recipient]: "12".repeat(3) })).status).toBe("configured");
  });

  const cases: Array<[string, Record<string, string | undefined>, string]> = [
    ["SMS: mottaker mangler", smsEnv({ [NAMES.recipient]: undefined }), "recipient_missing"],
    ["SMS: mottaker uten pluss", smsEnv({ [NAMES.recipient]: withoutPlus }), "recipient_invalid"],
    ["SMS: mottaker med mellomrom", smsEnv({ [NAMES.recipient]: `${RECIPIENT.slice(0, 3)} ${RECIPIENT.slice(3)}` }), "recipient_invalid"],
    ["SMS: mottaker starter på 0 etter plusstegnet", smsEnv({ [NAMES.recipient]: `+0${withoutPlus}` }), "recipient_invalid"],
    ["SMS: mottaker for kort", smsEnv({ [NAMES.recipient]: `+${"1".repeat(5)}` }), "recipient_invalid"],
    ["SMS: mottaker for lang (16 sifre)", smsEnv({ [NAMES.recipient]: `+${"1".repeat(16)}` }), "recipient_invalid"],
    ["SMS: mottaker er en e-postadresse", smsEnv({ [NAMES.recipient]: "someone@example.invalid" }), "recipient_invalid"],
    ["SMS: nøkkel mangler", smsEnv({ [NAMES.credential]: undefined }), "credential_missing"],
    ["SMS: nøkkel for kort", smsEnv({ [NAMES.credential]: "kort" }), "credential_invalid"],
    ["SMS: nøkkel 19 tegn (under Twilio-formen)", smsEnv({ [NAMES.credential]: "a".repeat(19) }), "credential_invalid"],
    ["SMS: nøkkel 65 tegn (over Twilio-formen)", smsEnv({ [NAMES.credential]: "a".repeat(65) }), "credential_invalid"],
    ["SMS: nøkkel med mellomrom", smsEnv({ [NAMES.credential]: "to ord her ok og mer tekst" }), "credential_invalid"],
    ["SMS: nøkkel med bindestrek (ikke Twilio-formen)", smsEnv({ [NAMES.credential]: "forste-linje-ok-andre-linje-ok" }), "credential_invalid"],
    ["SMS: nøkkel over flere linjer", smsEnv({ [NAMES.credential]: "forsteLinjeOkOgLang\nandreLinjeOkOgLang" }), "credential_invalid"],
    ["SMS: nøkkel med ikke-ASCII", smsEnv({ [NAMES.credential]: "nøkkelMedÆøåTegn1234567890" }), "credential_invalid"],
    ["SMS: nøkkel er en Telegram-nøkkel (feil kanal)", smsEnv({ [NAMES.credential]: TG_CREDENTIAL }), "credential_invalid"],
    ["SMS: avsender mangler", smsEnv({ [NAMES.sender]: undefined }), "sender_missing"],
    ["SMS: avsender ugyldig", smsEnv({ [NAMES.sender]: "JARVIS" }), "sender_invalid"],
    ["SMS: konto mangler", smsEnv({ [NAMES.account]: undefined }), "account_missing"],
    ["SMS: konto for kort", smsEnv({ [NAMES.account]: "AC123" }), "account_invalid"],
    ["SMS: konto med bindestrek", smsEnv({ [NAMES.account]: `${ACCOUNT.slice(0, 12)}-${ACCOUNT.slice(13)}` }), "account_invalid"],
    ["Telegram: mottaker mangler", telegramEnv({ [NAMES.recipient]: undefined }), "recipient_missing"],
    ["Telegram: chat-id er ikke tall", telegramEnv({ [NAMES.recipient]: "@kanalnavn" }), "recipient_invalid"],
    ["Telegram: chat-id for kort", telegramEnv({ [NAMES.recipient]: "1234" }), "recipient_invalid"],
    ["Telegram: nøkkel mangler", telegramEnv({ [NAMES.credential]: undefined }), "credential_missing"],
    ["Telegram: nøkkel uten kolon (ikke bot-formen)", telegramEnv({ [NAMES.credential]: CREDENTIAL }), "credential_invalid"],
    ["Telegram: nøkkel med skråstrek (kunne endret URL-stien)", telegramEnv({ [NAMES.credential]: `${TG_CREDENTIAL.slice(0, 12)}/x${TG_CREDENTIAL.slice(14)}` }), "credential_invalid"],
    ["Telegram: nøkkel med mellomrom", telegramEnv({ [NAMES.credential]: `${TG_CREDENTIAL} x` }), "credential_invalid"],
    ["Telegram: nøkkel med spørsmålstegn eller prosent (URL-metategn)", telegramEnv({ [NAMES.credential]: `${TG_CREDENTIAL}?x=%2F` }), "credential_invalid"],
    ["Telegram: bot-id uten tall", telegramEnv({ [NAMES.credential]: `abcde${TG_CREDENTIAL.slice(5)}` }), "credential_invalid"]
  ];
  for (const [name, env, code] of cases) {
    it(`ugyldig: ${name} -> ${code}; resultatet bærer kun status og kode`, () => {
      const r = parse(env);
      expect(r).toEqual({ status: "invalid", code });
      expect(leaks(JSON.stringify(r))).toEqual([]);
    });
  }

  it("rekkefølgen er fast (kanal, mottaker, nøkkel, avsender, konto): første feil vinner", () => {
    expect(parse({ [NAMES.kind]: "sms" })).toEqual({ status: "invalid", code: "recipient_missing" });
    expect(parse({ [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT })).toEqual({ status: "invalid", code: "credential_missing" });
    expect(parse({ [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT, [NAMES.credential]: CREDENTIAL })).toEqual({ status: "invalid", code: "sender_missing" });
    expect(parse({ [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT, [NAMES.credential]: CREDENTIAL, [NAMES.sender]: SENDER })).toEqual({ status: "invalid", code: "account_missing" });
  });

  it("en konfigurert konfigurasjon gjengir ingen verdi via JSON eller inspect", () => {
    const r = parse(smsEnv());
    expect(leaks(JSON.stringify(r))).toEqual([]);
    expect(leaks(inspect(r, { depth: 10, showHidden: true }))).toEqual([]);
  });

  it("navnene er faste og dokumenterte (JARVIS_SECEVENTS_*)", () => {
    expect(SECURITY_ALERT_CHANNEL_ENV).toEqual({
      kind: "JARVIS_SECEVENTS_CHANNEL", recipient: "JARVIS_SECEVENTS_RECIPIENT", sender: "JARVIS_SECEVENTS_SENDER", account: "JARVIS_SECEVENTS_ACCOUNT", credential: "JARVIS_SECEVENTS_CREDENTIAL"
    });
    expect(Object.isFrozen(SECURITY_ALERT_CHANNEL_ENV)).toBe(true);
  });
});

describe("C: konfigurasjonskilder (miljø først, så hemmelighetsleverandør)", () => {
  it("miljøkilden leser de fem navnene og leser PÅ NYTT ved hver bruk (rotasjon uten omstart)", async () => {
    const env = smsEnv();
    const src = new EnvAlertChannelConfigSource(env);
    const first = await src.resolve();
    expect(first.status).toBe("configured");
    env[NAMES.recipient] = syntheticRecipient(2);
    const second = await src.resolve();
    expect(second.status === "configured" && second.config.recipient.reveal()).toBe(syntheticRecipient(2));
    delete env[NAMES.kind];
    expect(await src.resolve()).toEqual({ status: "unconfigured" });
  });

  it("miljøkilden viser ikke verdiene via JSON, inspect eller nøkler (privat felt)", () => {
    const src = new EnvAlertChannelConfigSource(smsEnv());
    expect(Object.keys(src)).toEqual([]);
    expect(JSON.stringify(src)).toBe("{}");
    expect(leaks(inspect(src, { depth: 10, showHidden: true }))).toEqual([]);
  });

  it("hemmelighetsleverandøren spørres med de fem navnene som referanser og gir samme resultat som miljøet", async () => {
    const env = smsEnv();
    const asked: string[] = [];
    const provider = { get: (ref: string): Promise<string | null> => { asked.push(ref); return Promise.resolve(env[ref] ?? null); } };
    const r = await new SecretProviderAlertChannelConfigSource(provider).resolve();
    expect(r.status).toBe("configured");
    expect(asked.sort()).toEqual(Object.values(NAMES).sort());
  });

  it("en feil fra leverandøren er `unavailable` med fast kode; feilteksten (med verdier) forsvinner", async () => {
    const provider = { get: (): Promise<string | null> => Promise.reject(new Error(`vault nede for ${CREDENTIAL} ${RECIPIENT}`)) };
    const r = await new SecretProviderAlertChannelConfigSource(provider).resolve();
    expect(r).toEqual({ status: "unavailable", code: "secret_provider_unavailable" });
    expect(leaks(JSON.stringify(r))).toEqual([]);
  });

  it("leverandøren uten verdier = ikke konfigurert; med delvise verdier = ugyldig (kode)", async () => {
    expect(await new SecretProviderAlertChannelConfigSource({ get: () => Promise.resolve(null) }).resolve()).toEqual({ status: "unconfigured" });
    const partial = { get: (ref: string): Promise<string | null> => Promise.resolve(ref === NAMES.kind ? "sms" : null) };
    expect(await new SecretProviderAlertChannelConfigSource(partial).resolve()).toEqual({ status: "invalid", code: "recipient_missing" });
  });

  const configured = (id: string): AlertChannelConfigSource => ({ resolve: () => Promise.resolve(parseChannelConfig((n) => smsEnv({ [NAMES.recipient]: id })[NAMES[n]])) });
  const fixed = (r: ChannelConfigResult): AlertChannelConfigSource => ({ resolve: () => Promise.resolve(r) });
  const recipientOf = (r: ChannelConfigResult): string | null => (r.status === "configured" ? r.config.recipient.reveal() : null);
  const [R1, R2, R3] = [syntheticRecipient(1), syntheticRecipient(2), syntheticRecipient(3)];

  it("kjeden: første konfigurerte vinner", async () => {
    const r = await new ChainedAlertChannelConfigSource([fixed({ status: "unconfigured" }), configured(R1), configured(R2)]).resolve();
    expect(recipientOf(r)).toBe(R1);
  });
  it("kjeden: en UGYLDIG kilde stopper kjeden (en feilkonfigurert kilde skjules ikke av en neste)", async () => {
    const r = await new ChainedAlertChannelConfigSource([fixed({ status: "invalid", code: "credential_invalid" }), configured(R1)]).resolve();
    expect(r).toEqual({ status: "invalid", code: "credential_invalid" });
  });
  it("kjeden: utilgjengelig eller ikke konfigurert prøver neste; utilgjengelig huskes hvis ingen andre er konfigurert", async () => {
    expect(recipientOf(await new ChainedAlertChannelConfigSource([fixed({ status: "unavailable", code: "secret_provider_unavailable" }), configured(R3)]).resolve())).toBe(R3);
    expect(await new ChainedAlertChannelConfigSource([fixed({ status: "unavailable", code: "secret_provider_unavailable" }), fixed({ status: "unconfigured" })]).resolve()).toEqual({ status: "unavailable", code: "secret_provider_unavailable" });
    expect(await new ChainedAlertChannelConfigSource([fixed({ status: "unconfigured" }), fixed({ status: "unconfigured" })]).resolve()).toEqual({ status: "unconfigured" });
    expect(await new ChainedAlertChannelConfigSource([]).resolve()).toEqual({ status: "unconfigured" });
  });
  it("kjeden: en kilde som kaster blir `unavailable` (aldri et unntak)", async () => {
    const throwing: AlertChannelConfigSource = { resolve: () => { throw new Error(`kilde kastet ${CREDENTIAL}`); } };
    const r = await new ChainedAlertChannelConfigSource([throwing]).resolve();
    expect(r).toEqual({ status: "unavailable", code: "secret_provider_unavailable" });
  });
});

describe("D: den faste malen (alvor, type, tid, hashet sporingsreferanse; ingenting annet)", () => {
  it("nøyaktig tekst for et varsel og for et testvarsel", () => {
    expect(renderIndependentAlertText(ALERT)).toBe(`JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: ${REF}`);
    expect(renderIndependentAlertText({ kind: "test", occurred_at: AT })).toBe("JARVIS SIKKERHETSVARSEL; TEST av varslingskanalen; tid: 2026-12-03T06:00:00Z; ingen handling kreves");
  });

  it("ref er de 12 første hex-tegnene av sha256 over korrelasjons-id-en (aldri id-en selv): en domenelignende id når aldri telefonen", () => {
    expect(REF).toMatch(/^[0-9a-f]{12}$/);
    expect(independentAlertRef("corr-abc-123")).toBe(REF);
    expect(independentAlertRef("corr-abc-124")).not.toBe(REF);
    const text = renderIndependentAlertText({ ...ALERT, correlation_id: "login.evil-bank.example.com" });
    expect(text).not.toContain("evil-bank");
    expect(text.endsWith(`; ref: ${independentAlertRef("login.evil-bank.example.com")}`)).toBe(true);
  });

  it("uten korrelasjon er `ref` bindestrek; en lang id gir fortsatt en kort hash", () => {
    expect(renderIndependentAlertText({ ...ALERT, correlation_id: null })).toMatch(/; ref: -$/);
    const long = `a${"b".repeat(127)}`;
    const text = renderIndependentAlertText({ ...ALERT, correlation_id: long });
    expect(text.endsWith(`; ref: ${independentAlertRef(long)}`)).toBe(true);
    expect(text).not.toContain(long);
  });

  it("alle alvorsgrader og alle regler gir en melding i fast form: ren GSM-7-ASCII og høyst 118 tegn", () => {
    const FORM = /^JARVIS SIKKERHETSVARSEL; alvor: (LAV|MIDDELS|HOY|KRITISK); type: [a-z_]+; tid: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z; ref: [0-9a-f]{12}$/;
    let longest = 0;
    for (const severity of SECURITY_RISK_LEVELS) {
      for (const type of SECURITY_RULE_IDS) {
        const text = renderIndependentAlertText({ kind: "alert", severity, type, occurred_at: AT, correlation_id: "z".repeat(128) });
        expect(text, `${severity}/${type}`).toMatch(FORM);
        expect(text).toMatch(/^[A-Za-z0-9 ;:._-]+$/);
        longest = Math.max(longest, text.length);
      }
    }
    expect(longest).toBeLessThanOrEqual(160);
    expect(longest).toBe(118);
  });

  it("alvorsetikettene er pinnet per grad", () => {
    const label = (s: SecurityRisk): string => /alvor: ([A-Z]+);/.exec(renderIndependentAlertText({ ...ALERT, severity: s }))?.[1] ?? "";
    expect(SECURITY_RISK_LEVELS.map(label)).toEqual(["LAV", "MIDDELS", "HOY", "KRITISK"]);
  });

  it("ingen annen egenskap enn de fire kommer med (tenant, aktør, enhet, detaljer ignoreres)", () => {
    const polluted = { ...ALERT, tenant_id: "t-secret-tenant", actor: { ref: "p-secret" }, detail: { target_ref: "x-secret" }, alert_id: "a-secret" } as unknown as IndependentAlertMessage;
    const text = renderIndependentAlertText(polluted);
    expect(text).toBe(renderIndependentAlertText(ALERT));
    for (const word of ["secret", "tenant", "detail"]) expect(text).not.toContain(word);
  });

  const bad: Array<[string, unknown]> = [
    ["ukjent alvor", { ...ALERT, severity: "urgent" }],
    ["ukjent type", { ...ALERT, type: "not_a_rule" }],
    ["tidspunkt uten millisekunder", { ...ALERT, occurred_at: "2026-12-03T06:00:00Z" }],
    ["tidspunkt med annen sone", { ...ALERT, occurred_at: "2026-12-03T06:00:00.000+01:00" }],
    ["tidspunkt med linjeskift", { ...ALERT, occurred_at: `${AT}\nextra` }],
    ["tidspunkt er ikke en streng", { ...ALERT, occurred_at: 12345 }],
    ["korrelasjon med mellomrom", { ...ALERT, correlation_id: "to ord" }],
    ["korrelasjon med linjeskift", { ...ALERT, correlation_id: "abc\ndef" }],
    ["korrelasjon med snabel-a", { ...ALERT, correlation_id: "a@b" }],
    ["korrelasjon tom", { ...ALERT, correlation_id: "" }],
    ["korrelasjon over 128 tegn", { ...ALERT, correlation_id: "a".repeat(129) }],
    ["korrelasjon er et tall", { ...ALERT, correlation_id: 7 }],
    ["ukjent meldingsart", { ...ALERT, kind: "other" }],
    ["testvarsel med ugyldig tid", { kind: "test", occurred_at: "nu" }],
    ["null", null],
    ["streng", "tekst"]
  ];
  for (const [name, message] of bad) {
    it(`avvises (message_invalid): ${name}`, () => {
      let thrown: unknown;
      try {
        renderIndependentAlertText(message as IndependentAlertMessage);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(IndependentAlertMessageError);
      expect((thrown as IndependentAlertMessageError).code).toBe("message_invalid");
    });
  }
});

describe("E: kanalen (ProviderIndependentAlertChannel) over en fake transport", () => {
  it("SMS: transporten får mottaker, avsender, konto, nøkkel og den faste teksten; resultatet er ok", async () => {
    const t = new FakeTransport();
    const r = await channelOf(smsEnv(), { sms: t }).send(ALERT);
    expect(r).toEqual({ ok: true });
    expect(t.sent).toEqual([{ recipient: RECIPIENT, sender: SENDER, account: ACCOUNT, text: renderIndependentAlertText(ALERT) }]);
    expect(t.credentials).toEqual([CREDENTIAL]);
  });

  it("Telegram: mottaker er chat-id; avsender og konto er null", async () => {
    const t = new FakeTransport();
    expect(await channelOf(telegramEnv(), { telegram: t }).send(ALERT)).toEqual({ ok: true });
    expect(t.sent[0]).toEqual({ recipient: CHAT_ID, sender: null, account: null, text: renderIndependentAlertText(ALERT) });
    expect(t.credentials[0]).toBe(TG_CREDENTIAL);
  });

  it("valgt kanal bruker KUN sin transport (SMS-konfigurasjon rører aldri Telegram-transporten)", async () => {
    const sms = new FakeTransport();
    const tg = new FakeTransport();
    await channelOf(smsEnv(), { sms, telegram: tg }).send(ALERT);
    expect([sms.sent.length, tg.sent.length]).toEqual([1, 0]);
  });

  it("konfigurasjonen leses PÅ NYTT ved hver utsendelse (rotert mottaker/nøkkel virker uten omstart)", async () => {
    const env = smsEnv();
    const t = new FakeTransport();
    const ch = channelOf(env, { sms: t });
    await ch.send(ALERT);
    env[NAMES.recipient] = syntheticRecipient(3);
    env[NAMES.credential] = `${CREDENTIAL}Rotert`;
    await ch.send(ALERT);
    expect(t.sent.map((s, i) => [s.recipient, t.credentials[i]])).toEqual([[RECIPIENT, CREDENTIAL], [syntheticRecipient(3), `${CREDENTIAL}Rotert`]]);
  });

  it("avbruddssignalet gis videre til transporten (uendret objekt); uten signal får transporten ingen tredje parameter", async () => {
    const t = new FakeTransport();
    const ch = channelOf(smsEnv(), { sms: t });
    const controller = new AbortController();
    await ch.send(ALERT, { signal: controller.signal });
    await ch.send(ALERT);
    expect(t.signals).toEqual([controller.signal, undefined]);
  });

  const configCodes: Array<[string, Record<string, string | undefined>, ChannelFailureCode]> = [
    ["ikke konfigurert", {}, "channel_not_configured"],
    ["ugyldig konfigurasjon", smsEnv({ [NAMES.credential]: "kort" }), "channel_config_invalid"]
  ];
  for (const [name, env, code] of configCodes) {
    it(`${name} -> ${code}; transporten røres ikke`, async () => {
      const t = new FakeTransport();
      expect(await channelOf(env, { sms: t, telegram: t }).send(ALERT)).toEqual({ ok: false, code });
      expect(t.sent).toEqual([]);
    });
  }

  it("utilgjengelig hemmelighetsleverandør -> channel_config_unavailable", async () => {
    const ch = new ProviderIndependentAlertChannel({ source: { resolve: () => Promise.resolve({ status: "unavailable", code: "secret_provider_unavailable" }) }, transports: {}, now: () => NOW });
    expect(await ch.send(ALERT)).toEqual({ ok: false, code: "channel_config_unavailable" });
  });

  it("en kilde som KASTER gir channel_config_unavailable (kanalen kaster aldri)", async () => {
    const ch = new ProviderIndependentAlertChannel({ source: { resolve: () => { throw new Error(`kastet ${CREDENTIAL}`); } }, transports: {}, now: () => NOW });
    expect(await ch.send(ALERT)).toEqual({ ok: false, code: "channel_config_unavailable" });
  });

  it("valgt kanal uten transport -> channel_transport_missing", async () => {
    expect(await channelOf(smsEnv(), { telegram: new FakeTransport() }).send(ALERT)).toEqual({ ok: false, code: "channel_transport_missing" });
  });

  it("hver kode transporten kan svare med går uendret videre", async () => {
    for (const code of CHANNEL_FAILURE_CODES) {
      const t = new FakeTransport();
      t.steps = [{ ok: false, code }];
      expect(await channelOf(smsEnv(), { sms: t }).send(ALERT), code).toEqual({ ok: false, code });
    }
  });

  it("en ukjent/fritekst-kode fra transporten blir `transport_error` (leverandørtekst slipper aldri gjennom)", async () => {
    for (const code of [`Twilio sa: ${RECIPIENT} er ugyldig`, "", "TRANSPORT_REJECTED", "transport_rejected ", undefined, 7, null]) {
      const t = new FakeTransport();
      t.steps = [{ ok: false, code: code as ChannelFailureCode }];
      const r = await channelOf(smsEnv(), { sms: t }).send(ALERT);
      expect(r, String(code)).toEqual({ ok: false, code: "transport_error" });
    }
  });

  it("en transport som KASTER (med verdier i feilteksten) gir `transport_error` uten verdier; en meningsløs retur likeså", async () => {
    for (const step of ["throw", "garbage"] as const) {
      const t = new FakeTransport();
      t.steps = [step];
      const r = await channelOf(smsEnv(), { sms: t }).send(ALERT);
      expect(r).toEqual({ ok: false, code: "transport_error" });
      expect(leaks(JSON.stringify(r))).toEqual([]);
    }
  });

  it("en ugyldig melding gir `message_invalid` og verken kilde eller transport røres", async () => {
    const t = new FakeTransport();
    let resolved = 0;
    const ch = new ProviderIndependentAlertChannel({ source: { resolve: () => { resolved += 1; return Promise.resolve({ status: "unconfigured" }); } }, transports: { sms: t }, now: () => NOW });
    expect(await ch.send({ ...ALERT, severity: "urgent" as SecurityRisk })).toEqual({ ok: false, code: "message_invalid" });
    expect([resolved, t.sent.length]).toEqual([0, 0]);
  });

  it("kanalobjektet inneholder ingen verdier (JSON, streng, inspect); en transport som ikke selv husker forespørselen etterlater ingenting", async () => {
    let calls = 0;
    // en fake som IKKE logger forespørselen (FakeTransport over husker den med vilje for å kunne asserte på den)
    const forgetful: AlertTransport = { send: () => { calls += 1; return Promise.resolve({ ok: true as const }); } };
    const ch = channelOf(smsEnv(), { sms: forgetful });
    expect(await ch.send(ALERT)).toEqual({ ok: true });
    expect(calls).toBe(1);
    for (const view of [JSON.stringify(ch), String(ch), inspect(ch, { depth: 12, showHidden: true })]) expect(leaks(view)).toEqual([]);
  });

  it("status() sier om kanalen er klar uten å sende noe: konfigurert (kanaltype), ikke konfigurert, ugyldig og utilgjengelig (kun kode); aldri verdier", async () => {
    const t = new FakeTransport();
    expect(await channelOf(smsEnv(), { sms: t }).status()).toEqual({ status: "configured", kind: "sms" });
    expect(await channelOf(telegramEnv(), { telegram: t }).status()).toEqual({ status: "configured", kind: "telegram" });
    expect(await channelOf({}, { sms: t }).status()).toEqual({ status: "unconfigured" });
    expect(await channelOf(smsEnv({ [NAMES.recipient]: "123" }), { sms: t }).status()).toEqual({ status: "invalid", code: "recipient_invalid" });
    const unavailable = new ProviderIndependentAlertChannel({ source: { resolve: () => Promise.resolve({ status: "unavailable", code: "secret_provider_unavailable" }) }, transports: {}, now: () => NOW });
    expect(await unavailable.status()).toEqual({ status: "unavailable", code: "secret_provider_unavailable" });
    const throwing = new ProviderIndependentAlertChannel({ source: { resolve: () => { throw new Error(`kastet ${CREDENTIAL}`); } }, transports: {}, now: () => NOW });
    const r = await throwing.status();
    expect(r).toEqual({ status: "unavailable", code: "secret_provider_unavailable" });
    expect(leaks(JSON.stringify(r))).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it("samtidige utsendelser deler ingen tilstand (hver får sin egen tekst)", async () => {
    const t = new FakeTransport();
    t.delay = 5;
    const ch = channelOf(smsEnv(), { sms: t });
    const types: SecurityRuleId[] = ["recovery_or_passkey", "break_glass", "finance_signal", "tenant_escape_attempt"];
    await Promise.all(types.map((type) => ch.send({ ...ALERT, type })));
    expect(t.sent.map((s) => /type: ([a-z_]+);/.exec(s.text)?.[1]).sort()).toEqual([...types].sort());
  });
});

describe("F: selvtest (kanalvalg testes før produksjon; resultat ok/feil, aldri innhold)", () => {
  it("vellykket: ok, kanaltype, ingen kode, tidspunkt fra klokken; transporten får testmalen", async () => {
    const t = new FakeTransport();
    const r = await channelOf(smsEnv(), { sms: t }).selfTest();
    expect(r).toEqual({ ok: true, kind: "sms", code: null, tested_at: AT });
    expect(t.sent[0]?.text).toBe("JARVIS SIKKERHETSVARSEL; TEST av varslingskanalen; tid: 2026-12-03T06:00:00Z; ingen handling kreves");
    expect(leaks(JSON.stringify(r))).toEqual([]);
  });

  it("feilet: ok false, kanaltype og kode; ikke konfigurert: kanaltype null", async () => {
    const t = new FakeTransport();
    t.steps = [{ ok: false, code: "transport_rejected" }];
    expect(await channelOf(telegramEnv(), { telegram: t }).selfTest()).toEqual({ ok: false, kind: "telegram", code: "transport_rejected", tested_at: AT });
    expect(await channelOf({}, { sms: t }).selfTest()).toEqual({ ok: false, kind: null, code: "channel_not_configured", tested_at: AT });
    expect(await channelOf(smsEnv({ [NAMES.sender]: "x" }), { sms: t }).selfTest()).toEqual({ ok: false, kind: null, code: "channel_config_invalid", tested_at: AT });
  });

  it("en ødelagt klokke (NaN) gir epoke i stedet for et unntak", async () => {
    const r = await channelOf(smsEnv(), { sms: new FakeTransport() }, () => Number.NaN).selfTest();
    expect(r).toMatchObject({ ok: true, tested_at: "1970-01-01T00:00:00.000Z" });
  });

  it("selvtestresultatet bærer aldri mottaker, konto eller nøkkel, heller ikke når transporten kaster", async () => {
    const t = new FakeTransport();
    t.steps = ["throw"];
    const r = await channelOf(smsEnv(), { sms: t }).selfTest();
    expect(r.code).toBe("transport_error");
    expect(leaks(JSON.stringify(r))).toEqual([]);
  });

  it("runChannelSelfTest: skriver resultatet via porten; en feil i skrivingen endrer ikke resultatet; en kanal som kaster blir en feilkode", async () => {
    const recorded: ChannelSelfTestResult[] = [];
    const ok = await runChannelSelfTest({ channel: channelOf(smsEnv(), { sms: new FakeTransport() }), record: (x) => { recorded.push(x); return Promise.resolve(); } });
    expect(recorded).toEqual([ok]);
    expect(ok.ok).toBe(true);
    const failedWrite = await runChannelSelfTest({ channel: channelOf(smsEnv(), { sms: new FakeTransport() }), record: () => Promise.reject(new Error(`sporet er nede ${CREDENTIAL}`)) });
    expect(failedWrite.ok).toBe(true);
    const throwing: IndependentAlertChannel = { send: () => Promise.reject(new Error("x")), selfTest: () => Promise.reject(new Error(`kastet ${RECIPIENT}`)) };
    const r = await runChannelSelfTest({ channel: throwing });
    expect(r).toMatchObject({ ok: false, kind: null, code: "transport_error" });
    expect(leaks(JSON.stringify(r))).toEqual([]);
  });
});

describe("G: sinken (IndependentChannelAlertSink): AlertSink over kanalen (tak, tiers og delbudsjett: `wpmc13a-sink-budget`)", () => {
  const sinkOf = (t: FakeTransport, extra: { maxPerHour?: number; highReservePerHour?: number; criticalReservePerHour?: number; perTenantLowPerHour?: number; firstAlertReserveCriticalPerHour?: number; firstAlertReserveHighPerHour?: number; now?: () => number } = {}): IndependentChannelAlertSink =>
    new IndependentChannelAlertSink({ channel: channelOf(smsEnv(), { sms: t }), now: () => NOW, ...extra });
  // takene stå rent (NF-2: første-varsel-reserven er slått av i disse testene, så en ny tenant ikke slipper forbi taket; reserven testes i wpmc13a-sink-budget og wpmc13a-fairness)
  const noReserve = { highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 };

  it("leverer varselet som den faste malen (alvor, regel-type, tid, hashet referanse) og ingenting annet", async () => {
    const t = new FakeTransport();
    expect(await sinkOf(t).deliver(notification())).toEqual({ ok: true });
    const text = t.sent[0]?.text ?? "";
    expect(text).toBe(`JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: 2026-12-03T06:00:00Z; ref: ${REF}`);
    for (const word of ["t-secret-tenant", "a-0001", "notify_", "elevate", "org", "corr-abc"]) expect(text).not.toContain(word);
  });

  it("en varsling uten korrelasjon sendes med `ref: -`", async () => {
    const t = new FakeTransport();
    await sinkOf(t).deliver(notification({ correlation_id: null }));
    expect(t.sent[0]?.text).toMatch(/; ref: -$/);
  });

  it("en feil fra kanalen går videre som kort kode (recorderen gjør den til `health_alert`)", async () => {
    const t = new FakeTransport();
    t.steps = [{ ok: false, code: "transport_unreachable" }];
    expect(await sinkOf(t).deliver(notification())).toEqual({ ok: false, code: "transport_unreachable" });
    expect(await new IndependentChannelAlertSink({ channel: channelOf({}, {}), now: () => NOW }).deliver(notification())).toEqual({ ok: false, code: "channel_not_configured" });
  });

  it("en kanal som KASTER gir `transport_error` (sinken kaster aldri)", async () => {
    const channel: IndependentAlertChannel = { send: () => Promise.reject(new Error(`kastet ${RECIPIENT}`)), selfTest: () => Promise.reject(new Error("x")) };
    const r = await new IndependentChannelAlertSink({ channel, now: () => NOW }).deliver(notification());
    expect(r).toEqual({ ok: false, code: "transport_error" });
  });

  it("ugyldig innhold i varselet (ukjent alvor) gir `message_invalid`, ikke en melding", async () => {
    const t = new FakeTransport();
    expect(await sinkOf(t).deliver(notification({ severity: "urgent" as SecurityRisk }))).toEqual({ ok: false, code: "message_invalid" });
    expect(t.sent).toEqual([]);
  });

  it("timebudsjett: grunnbudsjettet er 30 per time for middels/lav; den 31. avvises med `delivery_rate_limited` uten at transporten kalles", async () => {
    const t = new FakeTransport();
    const sink = sinkOf(t, { perTenantLowPerHour: 1_000 });
    for (let i = 0; i < 30; i += 1) expect((await sink.deliver(notification({ severity: "medium", rule_id: "device_change" }))).ok, String(i)).toBe(true);
    expect(await sink.deliver(notification({ severity: "medium", rule_id: "device_change" }))).toEqual({ ok: false, code: "delivery_rate_limited" });
    expect(t.sent).toHaveLength(30);
  });

  it("vinduet er halvåpent: etter nøyaktig én time er plassen fri; ett millisekund før er den fortsatt tatt", async () => {
    const t = new FakeTransport();
    let now = NOW;
    const sink = sinkOf(t, { maxPerHour: 1, ...noReserve, now: () => now });
    expect((await sink.deliver(notification())).ok).toBe(true);
    now = NOW + 3_599_999;
    expect(await sink.deliver(notification())).toEqual({ ok: false, code: "delivery_rate_limited" });
    now = NOW + 3_600_000;
    expect((await sink.deliver(notification())).ok).toBe(true);
  });

  it("en mislykket sending frigir plassen (en kanal som er nede spiser ikke timebudsjettet); et UKJENT utfall beholder den", async () => {
    const down = new FakeTransport();
    down.steps = Array.from({ length: 5 }, () => ({ ok: false as const, code: "transport_unreachable" as const }));
    const sinkDown = sinkOf(down, { maxPerHour: 2, ...noReserve });
    for (let i = 0; i < 5; i += 1) expect(await sinkDown.deliver(notification())).toEqual({ ok: false, code: "transport_unreachable" });
    expect(down.sent).toHaveLength(5);
    const unknown = new FakeTransport();
    unknown.steps = Array.from({ length: 3 }, () => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    const sinkUnknown = sinkOf(unknown, { maxPerHour: 2, ...noReserve });
    // tre FORSKJELLIGE varsler (NF-8: samme varsel holder høyst én plass; det er testet i wpmc13a-sink-budget F)
    expect(await sinkUnknown.deliver(notification({ alert_id: "a-0001" }))).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await sinkUnknown.deliver(notification({ alert_id: "a-0002" }))).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await sinkUnknown.deliver(notification({ alert_id: "a-0003" }))).toEqual({ ok: false, code: "delivery_rate_limited" });
    expect(unknown.sent).toHaveLength(2);
  });

  it("samtidighet: plassene reserveres FØR sendingen, så 10 samtidige mot en treg transport slipper nøyaktig `maxPerHour` gjennom", async () => {
    const t = new FakeTransport();
    t.delay = 10;
    const sink = sinkOf(t, { maxPerHour: 3, ...noReserve });
    const results = await Promise.all(Array.from({ length: 10 }, () => sink.deliver(notification())));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok && r.code === "delivery_rate_limited")).toHaveLength(7);
    expect(t.sent).toHaveLength(3);
  });

  it("ugyldig maxPerHour avvises ved opprettelse", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 10_001]) {
      expect(() => new IndependentChannelAlertSink({ channel: channelOf({}, {}), maxPerHour: bad }), String(bad)).toThrow(RangeError);
    }
  });
});

describe("H: kjernefilen kan ikke nå databasen, tilkoblingsregisteret, en logg eller prosessmiljøet", () => {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const src = stripComments(readFileSync(join(ROOT, "modules/core/src/security-events/channel.ts"), "utf8"));

  it("ingen logging, ingen SQL, ingen pool, ingen prosess-/filsystemtilgang", () => {
    for (const re of [/\bconsole\b/, /\blogger\b/i, /\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b/, /\bPool\b|\bPoolClient\b|\bquery\s*\(/, /\bprocess\b/, /\bfs\b|\breadFile/, /\bfetch\s*\(/]) {
      expect(re.test(src.replace(/"[^"\n]*"/g, '""').replace(/`[^`]*`/g, "``")), String(re)).toBe(false);
    }
  });

  it("ingen kobling til tilkoblingsregisteret eller verktøygatewayen (kilden er miljø/hemmelighetsleverandør-porten)", () => {
    for (const re of [/ToolGateway/, /ConnectorRegistry|ConnectionRegistry|tool_connections|connector_registry/i, /from "@jarvis\/(tool-gateway|comms)"/]) {
      expect(re.test(src), String(re)).toBe(false);
    }
  });

  it("feilvokabularet er lukket og passer databasens kodeformat (`^[a-z][a-z0-9_]{1,60}$`)", () => {
    for (const code of CHANNEL_FAILURE_CODES) expect(code).toMatch(/^[a-z][a-z0-9_]{1,60}$/);
    expect(new Set(CHANNEL_FAILURE_CODES).size).toBe(CHANNEL_FAILURE_CODES.length);
  });
});
