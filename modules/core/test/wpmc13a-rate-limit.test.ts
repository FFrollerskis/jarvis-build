import { afterEach, describe, expect, it, vi } from "vitest";
import { SECURITY_RATE_LIMIT_CLASSES, SECURITY_RISK_LEVELS, SecurityEventSchema, type SecurityRateLimitClass } from "@jarvis/contracts";
import {
  DEFAULT_SECURITY_RATE_LIMIT_POLICY, DENY_SIGNAL_RISK, SecurityRateLimitConfigError, SecurityRateLimitInputError, SecurityRateLimiter, denySignalToSecurityEvent, monotonicNowMs, resolveSecurityRateLimitPolicy,
  securityRateLimitKey, type RateLimitCapacityEvent
} from "../src/index.ts";

/**
 * WP-MC13a K7 (SD3): rate-limit-policy som bibliotek. Tabelltester per endepunktklasse (grense-1 / grense / grense+1, vindu ±1 ms, nøkkel- og klasseisolasjon), glidende (ikke fast) vindu, `denySignal` (gjentatt nekt gir ett signal per vindu og kan bli en
 * sikkerhetshendelse), begrenset minne som feiler lukket, monoton klokke og at samtidige kall aldri slipper gjennom mer enn grensen. Ingen database, ingen nettverk.
 */
const CLASSES = SECURITY_RATE_LIMIT_CLASSES;
let now = 1_000_000;
const clock = (): number => now;
const limiter = (opts: ConstructorParameters<typeof SecurityRateLimiter>[0] = {}): SecurityRateLimiter => new SecurityRateLimiter({ clock, ...opts });
const KEY = securityRateLimitKey("t-a", "p-1");

describe("policy: seks klasser med dokumenterte standarder og strenge grenser", () => {
  it("standardene er pinnet per klasse (grense, vindu, signalterskel)", () => {
    expect(DEFAULT_SECURITY_RATE_LIMIT_POLICY).toEqual({
      org_switch: { limit: 20, window_ms: 60_000, deny_signal_threshold: 3 },
      recovery: { limit: 3, window_ms: 3_600_000, deny_signal_threshold: 2 },
      passkey_enrollment: { limit: 5, window_ms: 3_600_000, deny_signal_threshold: 3 },
      class_d: { limit: 10, window_ms: 600_000, deny_signal_threshold: 3 },
      connection_creation: { limit: 10, window_ms: 3_600_000, deny_signal_threshold: 3 },
      secret_sensitive: { limit: 30, window_ms: 60_000, deny_signal_threshold: 5 }
    });
    expect(Object.keys(DEFAULT_SECURITY_RATE_LIMIT_POLICY).sort()).toEqual([...CLASSES].sort());
    expect(Object.isFrozen(DEFAULT_SECURITY_RATE_LIMIT_POLICY)).toBe(true);
    for (const c of CLASSES) expect(Object.isFrozen(DEFAULT_SECURITY_RATE_LIMIT_POLICY[c]), c).toBe(true);
  });

  it("overstyringer: kun kjente klasser og nøkler, heltall innenfor intervall; resultatet er frosset og standarden røres ikke", () => {
    const p = resolveSecurityRateLimitPolicy({ recovery: { limit: 5, window_ms: 7_200_000 }, class_d: { deny_signal_threshold: 1 } });
    expect(p.recovery).toEqual({ limit: 5, window_ms: 7_200_000, deny_signal_threshold: 2 });
    expect(p.class_d).toEqual({ limit: 10, window_ms: 600_000, deny_signal_threshold: 1 });
    expect(p.org_switch).toEqual(DEFAULT_SECURITY_RATE_LIMIT_POLICY.org_switch);
    expect(Object.isFrozen(p) && Object.isFrozen(p.recovery)).toBe(true);
    expect(DEFAULT_SECURITY_RATE_LIMIT_POLICY.recovery.limit).toBe(3);
    expect(resolveSecurityRateLimitPolicy(undefined)).toBe(DEFAULT_SECURITY_RATE_LIMIT_POLICY);
  });

  it("ugyldige overstyringer avvises (utenfor intervall, ikke-heltall, ukjent klasse/felt, `enabled`, uoppnåelig signalterskel)", () => {
    const bad: unknown[] = [
      { recovery: { limit: 0 } }, { recovery: { limit: 10_001 } }, { recovery: { limit: 1.5 } }, { recovery: { limit: "3" } }, { recovery: { limit: Number.NaN } }, { recovery: { limit: Infinity } },
      { recovery: { window_ms: 999 } }, { recovery: { window_ms: 86_400_001 } }, { recovery: { deny_signal_threshold: 0 } }, { recovery: { deny_signal_threshold: 1_001 } },
      { recovery: { enabled: false } }, { recovery: { burst: 5 } }, { recovery: null }, { recovery: [] }, { login: { limit: 5 } }, { constructor: { limit: 5 } },
      { recovery: { limit: 3, deny_signal_threshold: 31 } }, [], "x", 5, null
    ];
    for (const c of bad) expect(() => resolveSecurityRateLimitPolicy(c), JSON.stringify(c)).toThrow(SecurityRateLimitConfigError);
    expect(() => resolveSecurityRateLimitPolicy({ recovery: { limit: 3, deny_signal_threshold: 30 } })).not.toThrow(); // 10 x grensen er lov
    expect(() => new SecurityRateLimiter({ policy: { recovery: { limit: 0 } } })).toThrow(SecurityRateLimitConfigError);
  });
});

describe("tabelltest per klasse: grense-1 / grense / grense+1 og vindu ±1 ms", () => {
  for (const cls of CLASSES) {
    const { limit, window_ms: W } = DEFAULT_SECURITY_RATE_LIMIT_POLICY[cls];

    it(`${cls}: grense-1 og grense tillates, grense+1 nektes med riktig remaining og retry_after`, () => {
      now = 10_000_000;
      const l = limiter();
      for (let i = 1; i <= limit; i += 1) {
        const d = l.hit(cls, KEY);
        expect(d, `${cls} forsøk ${i}`).toMatchObject({ allowed: true, reason: "within_limit", limit, remaining: limit - i, retry_after_ms: 0, deny_signal: null });
      }
      const over = l.hit(cls, KEY);
      expect(over).toMatchObject({ allowed: false, reason: "limit_exceeded", limit, remaining: 0, retry_after_ms: W });
    });

    it(`${cls}: vinduet er halvåpent og GLIDENDE - det eldste forsøket utløper ved alder = vinduet (±1 ms), og ledig plass kommer ett forsøk om gangen`, () => {
      now = 20_000_000;
      const l = limiter();
      for (let i = 0; i < limit; i += 1) l.hit(cls, KEY); // alle på samme tidspunkt t0
      now += W - 1;
      const stillInside = l.hit(cls, KEY);
      expect(stillInside.allowed, "alder = vindu - 1 ms: fortsatt inne").toBe(false);
      expect(stillInside.retry_after_ms).toBe(1);
      now += 1; // alder = vindu: utløpt
      expect(l.hit(cls, KEY).allowed, "alder = vindu: utløpt").toBe(true);
    });

    it(`${cls}: glidende, ikke fast vindu - forsøk spredt utover vinduet gir ledig plass etter hvert som de eldste utløper`, () => {
      now = 30_000_000;
      const l = limiter();
      const step = Math.floor(W / (limit + 1));
      for (let i = 0; i < limit; i += 1) {
        l.hit(cls, KEY);
        now += step;
      }
      expect(l.hit(cls, KEY).allowed).toBe(false); // alle i vinduet
      now += W - limit * step; // det første forsøket (t0) er nå utløpt, de øvrige ikke
      const d = l.hit(cls, KEY);
      expect(d.allowed).toBe(true);
      expect(d.remaining).toBe(0);
      expect(l.hit(cls, KEY).allowed).toBe(false); // bare ETT forsøk ble ledig
    });

    it(`${cls}: nøkler og klasser er isolert (en annen nøkkel eller klasse påvirkes ikke)`, () => {
      now = 40_000_000;
      const l = limiter();
      for (let i = 0; i < limit; i += 1) l.hit(cls, KEY);
      expect(l.hit(cls, KEY).allowed).toBe(false);
      expect(l.hit(cls, securityRateLimitKey("t-a", "p-2")).allowed).toBe(true);
      for (const other of CLASSES.filter((c) => c !== cls)) expect(l.hit(other, KEY).allowed, other).toBe(true);
    });
  }

  it("retry_after_ms er tiden til det eldste forsøket utløper", () => {
    now = 50_000_000;
    const l = limiter({ policy: { recovery: { limit: 2, window_ms: 10_000 } } });
    l.hit("recovery", KEY);
    now += 3_000;
    l.hit("recovery", KEY);
    now += 1_000;
    expect(l.hit("recovery", KEY).retry_after_ms).toBe(6_000); // t0 + 10_000 - nå
    now += 5_999;
    expect(l.hit("recovery", KEY).retry_after_ms).toBe(1);
    now += 1;
    expect(l.hit("recovery", KEY).allowed).toBe(true);
  });

  it("peek endrer ingenting og sier det samme som neste hit", () => {
    now = 60_000_000;
    const l = limiter({ policy: { class_d: { limit: 2, window_ms: 5_000 } } });
    expect(l.peek("class_d", KEY)).toEqual({ allowed: true, remaining: 2, retry_after_ms: 0 });
    l.hit("class_d", KEY);
    l.hit("class_d", KEY);
    expect(l.peek("class_d", KEY)).toEqual({ allowed: false, remaining: 0, retry_after_ms: 5_000 });
    expect(l.peek("class_d", KEY)).toEqual({ allowed: false, remaining: 0, retry_after_ms: 5_000 }); // peek bruker ikke opp noe og gir ingen nekt
    expect(l.hit("class_d", KEY).denies_in_window).toBe(1);
    now += 5_000;
    expect(l.peek("class_d", KEY)).toEqual({ allowed: true, remaining: 2, retry_after_ms: 0 });
  });
});

describe("denySignal: et avslag som gjentas er et varselsignal, ikke bare en HTTP 403", () => {
  it("signalet kommer når nektene når terskelen, KUN én gang per vindu, og igjen i neste vindu hvis det fortsetter", () => {
    now = 70_000_000;
    const l = limiter({ policy: { class_d: { limit: 1, window_ms: 10_000, deny_signal_threshold: 3 } } });
    expect(l.hit("class_d", KEY).allowed).toBe(true);
    const d1 = l.hit("class_d", KEY);
    const d2 = l.hit("class_d", KEY);
    expect(d1).toMatchObject({ allowed: false, denies_in_window: 1, deny_signal: null });
    expect(d2).toMatchObject({ denies_in_window: 2, deny_signal: null });
    const d3 = l.hit("class_d", KEY);
    expect(d3.deny_signal).toEqual({ limit_class: "class_d", denies: 3, window_ms: 10_000, threshold: 3 });
    for (let i = 0; i < 20; i += 1) expect(l.hit("class_d", KEY).deny_signal, `nekt ${i + 4}`).toBeNull(); // ingen flom av signaler
    now += 10_000; // nytt vindu: tillatelsen og nektene er utløpt, men et fortsatt hamrende forsøk gir et nytt signal
    expect(l.hit("class_d", KEY).allowed).toBe(true);
    for (let i = 0; i < 2; i += 1) expect(l.hit("class_d", KEY).deny_signal).toBeNull();
    expect(l.hit("class_d", KEY).deny_signal).toEqual({ limit_class: "class_d", denies: 3, window_ms: 10_000, threshold: 3 });
  });

  it("nekt som er eldre enn vinduet teller ikke (terskel-1 nekt i vinduet gir ikke signal)", () => {
    now = 80_000_000;
    const l = limiter({ policy: { recovery: { limit: 1, window_ms: 10_000, deny_signal_threshold: 3 } } });
    l.hit("recovery", KEY);
    l.hit("recovery", KEY);
    l.hit("recovery", KEY); // 2 nekt
    now += 9_999;
    expect(l.hit("recovery", KEY).deny_signal, "3 nekt innen vinduet (den første er 9 999 ms gammel): signal").not.toBeNull();
    const l2 = limiter({ policy: { recovery: { limit: 1, window_ms: 10_000, deny_signal_threshold: 3 } } });
    now = 90_000_000;
    l2.hit("recovery", KEY);
    l2.hit("recovery", KEY);
    l2.hit("recovery", KEY);
    now += 10_000; // alle tre er utløpt
    l2.hit("recovery", KEY); // tillatt (ny)
    expect(l2.hit("recovery", KEY).deny_signal).toBeNull(); // kun ÉN nekt i vinduet
  });

  it("recordDeny: en nekt fra en annen kontroll teller mot signalet uten å bruke opp tillatelsen", () => {
    now = 100_000_000;
    const l = limiter({ policy: { passkey_enrollment: { limit: 5, window_ms: 60_000, deny_signal_threshold: 3 } } });
    expect(l.recordDeny("passkey_enrollment", KEY)).toBeNull();
    expect(l.recordDeny("passkey_enrollment", KEY)).toBeNull();
    expect(l.recordDeny("passkey_enrollment", KEY)).toEqual({ limit_class: "passkey_enrollment", denies: 3, window_ms: 60_000, threshold: 3 });
    expect(l.recordDeny("passkey_enrollment", KEY)).toBeNull(); // ett signal per vindu
    expect(l.peek("passkey_enrollment", KEY).remaining).toBe(5); // tillatelsen er urørt
    for (let i = 0; i < 5; i += 1) expect(l.hit("passkey_enrollment", KEY).allowed, `forsøk ${i + 1}`).toBe(true);
    expect(l.hit("passkey_enrollment", KEY).allowed).toBe(false);
  });

  it("signalet er per (klasse, nøkkel): to nøkler og to klasser gir hver sitt", () => {
    now = 110_000_000;
    const l = limiter({ policy: { class_d: { limit: 1, window_ms: 10_000, deny_signal_threshold: 2 }, recovery: { limit: 1, window_ms: 10_000, deny_signal_threshold: 2 } } });
    const k2 = securityRateLimitKey("t-a", "p-2");
    for (const [cls, key] of [["class_d", KEY], ["class_d", k2], ["recovery", KEY]] as const) {
      l.hit(cls, key);
      l.hit(cls, key);
      expect(l.hit(cls, key).deny_signal, `${cls}:${key}`).not.toBeNull();
    }
  });

  it("hver klasse kan gi et signal ved standardterskelen (terskel-1 nekt: ingen; terskel: signal)", () => {
    for (const cls of CLASSES) {
      now = 120_000_000;
      const { limit, deny_signal_threshold: T } = DEFAULT_SECURITY_RATE_LIMIT_POLICY[cls];
      const l = limiter();
      for (let i = 0; i < limit; i += 1) l.hit(cls, KEY);
      for (let i = 1; i < T; i += 1) expect(l.hit(cls, KEY).deny_signal, `${cls} nekt ${i}`).toBeNull();
      expect(l.hit(cls, KEY).deny_signal, `${cls} nekt ${T}`).toMatchObject({ limit_class: cls, denies: T, threshold: T });
    }
  });
});

describe("signal -> sikkerhetshendelse (`rate_limit.repeated_deny`)", () => {
  const ctx = { event_id: "11111111-1111-4111-8111-111111111111", scope: { kind: "org", tenant_id: "t-a" }, actor: { kind: "person", ref: "p-1" }, occurred_at: "2026-12-03T06:00:00.000Z", correlation_id: "corr-1" } as const;

  for (const cls of CLASSES) {
    it(`${cls}: gir en gyldig hendelse med riktig handling, grunn, produsent, risiko og avgrenset detalj`, () => {
      const rule = DEFAULT_SECURITY_RATE_LIMIT_POLICY[cls];
      const event = denySignalToSecurityEvent({ limit_class: cls, denies: rule.deny_signal_threshold, window_ms: rule.window_ms, threshold: rule.deny_signal_threshold }, ctx);
      expect(SecurityEventSchema.safeParse(event).success).toBe(true);
      expect(event).toMatchObject({ action: "rate_limit.repeated_deny", reason: "rate_limited", source: "rate_limiter", risk: DENY_SIGNAL_RISK[cls], scope: ctx.scope, actor: ctx.actor });
      expect(event.detail).toEqual({ limit_class: cls, attempts: rule.deny_signal_threshold, window_seconds: Math.ceil(rule.window_ms / 1000) });
    });
  }

  it("risiko per klasse er pinnet (gjenoppretting, passkey, klasse D og hemmelighetsfølsomt = high)", () => {
    expect(DENY_SIGNAL_RISK).toEqual({ org_switch: "medium", recovery: "high", passkey_enrollment: "high", class_d: "high", connection_creation: "medium", secret_sensitive: "high" });
    for (const risk of Object.values(DENY_SIGNAL_RISK)) expect(SECURITY_RISK_LEVELS).toContain(risk);
  });

  it("enhetsreferanse følger med når den er oppgitt; ugyldig kontekst (scope, aktør, id, tid) kaster; ingen nøkkel/IP lekker inn", () => {
    const e = denySignalToSecurityEvent({ limit_class: "class_d", denies: 3, window_ms: 600_000, threshold: 3 }, { ...ctx, device_ref: "d-1" });
    expect(e.device_ref).toBe("d-1");
    expect(JSON.stringify(e)).not.toContain("k:");
    const signal = { limit_class: "class_d", denies: 3, window_ms: 600_000, threshold: 3 } as const;
    expect(() => denySignalToSecurityEvent(signal, { ...ctx, scope: { kind: "org" } as never })).toThrow();
    expect(() => denySignalToSecurityEvent(signal, { ...ctx, actor: { kind: "robot", ref: "x" } as never })).toThrow();
    expect(() => denySignalToSecurityEvent(signal, { ...ctx, event_id: "nope" })).toThrow();
    expect(() => denySignalToSecurityEvent(signal, { ...ctx, occurred_at: "yesterday" })).toThrow();
    expect(() => denySignalToSecurityEvent(signal, { ...ctx, correlation_id: "has space" })).toThrow();
  });

  it("ende til ende: nektene gir signal og hendelsen er en gyldig input til recorderen (kontraktsvalidert)", () => {
    now = 130_000_000;
    const l = limiter({ policy: { class_d: { limit: 1, window_ms: 10_000, deny_signal_threshold: 2 } } });
    l.hit("class_d", KEY);
    l.hit("class_d", KEY);
    const signal = l.hit("class_d", KEY).deny_signal;
    expect(signal).not.toBeNull();
    const event = denySignalToSecurityEvent(signal!, ctx);
    expect(event.detail).toMatchObject({ limit_class: "class_d", attempts: 2, window_seconds: 10 });
  });

  it("window_seconds rundes OPP til hele sekunder (1500 ms gir 2, 400 ms gir 1, aldri 0), og et vindu på nøyaktig N sekunder gir N (B L09)", () => {
    const signal = (window_ms: number) => ({ limit_class: "class_d", denies: 3, window_ms, threshold: 3 }) as const;
    expect(denySignalToSecurityEvent(signal(1_500), ctx).detail).toMatchObject({ window_seconds: 2 });
    expect(denySignalToSecurityEvent(signal(400), ctx).detail).toMatchObject({ window_seconds: 1 });
    expect(denySignalToSecurityEvent(signal(1_000), ctx).detail).toMatchObject({ window_seconds: 1 });
    expect(denySignalToSecurityEvent(signal(1_001), ctx).detail).toMatchObject({ window_seconds: 2 });
  });
});

describe("begrenset minne, monoton klokke, samtidighet og input", () => {
  it("nektlisten per nøkkel er begrenset til terskel * 2 + 10: en flom av nekt vokser ikke minnet, signalet kommer likevel én gang per vindu (B L14)", () => {
    now = 135_000_000;
    const threshold = 3;
    const l = limiter({ policy: { class_d: { limit: 1, window_ms: 600_000, deny_signal_threshold: threshold } } });
    l.hit("class_d", KEY); // bruker opp tillatelsen
    let signals = 0;
    let lastDenies = 0;
    for (let i = 0; i < 500; i += 1) {
      const decision = l.hit("class_d", KEY);
      expect(decision.allowed).toBe(false);
      lastDenies = decision.denies_in_window;
      if (decision.deny_signal !== null) signals += 1;
    }
    expect(lastDenies).toBe(threshold * 2 + 10); // nådd, og aldri over
    expect(signals).toBe(1);
    for (let i = 0; i < 100; i += 1) expect(l.recordDeny("class_d", KEY)).toBeNull(); // samme vindu: ingen nytt signal, fortsatt begrenset
    now += 600_000; // nytt vindu: alle gamle nekt er utløpt og et nytt signal kan komme
    for (let i = 0; i < threshold - 1; i += 1) expect(l.recordDeny("class_d", KEY)).toBeNull();
    expect(l.recordDeny("class_d", KEY)).toMatchObject({ limit_class: "class_d", denies: threshold });
  });

  it("maxKeys: en full tabell uten utløpte oppføringer FEILER LUKKET for en NY nøkkel (capacity_exceeded), mens kjente nøkler virker som før", () => {
    now = 140_000_000;
    const l = limiter({ maxKeys: 3 });
    const keys = [1, 2, 3].map((i) => securityRateLimitKey("k", String(i)));
    for (const k of keys) expect(l.hit("org_switch", k).allowed).toBe(true);
    expect(l.size).toBe(3);
    const fresh = l.hit("org_switch", securityRateLimitKey("k", "4"));
    expect(fresh).toMatchObject({ allowed: false, reason: "capacity_exceeded", remaining: 0, retry_after_ms: 60_000 });
    expect(l.size).toBe(3);
    expect(l.hit("org_switch", keys[0] as string).allowed).toBe(true); // kjent nøkkel
    expect(l.recordDeny("org_switch", securityRateLimitKey("k", "4"))).toBeNull(); // heller ikke en ny nøkkel via recordDeny vokser tabellen
    expect(l.size).toBe(3);
  });

  it("utløpte oppføringer ryddes FØR en ny nøkkel avvises, og gir plass til nye nøkler", () => {
    now = 150_000_000;
    const l = limiter({ maxKeys: 2 });
    l.hit("org_switch", securityRateLimitKey("a"));
    l.hit("org_switch", securityRateLimitKey("b"));
    expect(l.hit("org_switch", securityRateLimitKey("c")).reason).toBe("capacity_exceeded");
    now += 60_000; // org_switch-vinduet er 60 s: alt er utløpt
    expect(l.hit("org_switch", securityRateLimitKey("c"))).toMatchObject({ allowed: true });
    expect(l.size).toBeLessThanOrEqual(2);
  });

  it("en oppføring med levende nekt eller nylig signal fjernes ikke av sveipen", () => {
    now = 160_000_000;
    const l = limiter({ maxKeys: 1, policy: { class_d: { limit: 1, window_ms: 10_000, deny_signal_threshold: 1 } } });
    l.hit("class_d", KEY);
    l.hit("class_d", KEY); // nekt + signal
    now += 5_000;
    expect(l.hit("class_d", securityRateLimitKey("other")).reason).toBe("capacity_exceeded");
    expect(l.size).toBe(1);
  });

  it("en full klasse uten utløpte oppføringer avviser en ny nøkkel uten å gå gjennom tabellen hver gang: kun én opprydding når noe kan ha utløpt (vannmerket; egen mutant)", () => {
    const t0 = 180_000_000;
    now = t0;
    const l = limiter({ maxKeys: 2 });
    l.hit("org_switch", securityRateLimitKey("a")); // utløper ved t0 + 60 000
    now = t0 + 30_000;
    l.hit("org_switch", securityRateLimitKey("b")); // utløper ved t0 + 90 000
    // gjennomganger av tabellen telles ved å pakke inn iteratoren på klassens oppføringer (testen kjenner den interne formen med vilje: ytelsesegenskapen er ellers ikke observerbar)
    const entries = (l as unknown as { classes: Map<string, { entries: Map<string, unknown> }> }).classes.get("org_switch")!.entries;
    let walks = 0;
    const original = entries[Symbol.iterator].bind(entries);
    Object.defineProperty(entries, Symbol.iterator, { configurable: true, value: () => { walks += 1; return original(); } });
    now = t0 + 65_000; // a er utløpt, b lever
    expect(l.hit("org_switch", securityRateLimitKey("c")).allowed).toBe(true); // oppryddingen fjerner a og gir plass til c
    expect(walks).toBe(1);
    now = t0 + 70_000; // ingenting kan utløpe før t0 + 90 000
    for (let i = 0; i < 20; i += 1) expect(l.hit("org_switch", securityRateLimitKey("d", String(i))).reason).toBe("capacity_exceeded");
    expect(walks).toBe(1);
    now = t0 + 90_000; // b utløper nå
    expect(l.hit("org_switch", securityRateLimitKey("e")).allowed).toBe(true);
    expect(walks).toBe(2);
  });

  it("klokkens opprinnelse er vilkårlig: en injisert klokke med negative verdier gir vinduer som utløper når den går fremover (egen mutant: den monotone klokken starter på 0)", () => {
    let t = -5_000_000;
    const l = new SecurityRateLimiter({ clock: () => t, policy: { recovery: { limit: 1, window_ms: 10_000 } } });
    expect(l.hit("recovery", KEY).allowed).toBe(true);
    expect(l.hit("recovery", KEY)).toMatchObject({ allowed: false, retry_after_ms: 10_000 });
    t += 9_999;
    expect(l.hit("recovery", KEY).allowed).toBe(false);
    t += 1;
    expect(l.hit("recovery", KEY).allowed).toBe(true);
  });

  it("maxKeys valideres (heltall 1..1 000 000)", () => {
    for (const bad of [0, -1, 1.5, 1_000_001, Number.NaN]) expect(() => new SecurityRateLimiter({ maxKeys: bad }), String(bad)).toThrow(SecurityRateLimitConfigError);
  });

  it("monoton klokke: en klokke som går bakover gir aldri ekstra rom", () => {
    now = 170_000_000;
    const l = limiter({ policy: { recovery: { limit: 1, window_ms: 10_000 } } });
    l.hit("recovery", KEY);
    now -= 9_000; // klokken hopper bakover
    const back = l.hit("recovery", KEY);
    expect(back.allowed).toBe(false);
    // ventetiden regnes fra den HØYESTE klokken telleren har sett: aldri lengre enn vinduet, selv når klokken har gått bakover (en ikke-monoton klokke ville gitt 19 s her)
    expect(back.retry_after_ms).toBe(10_000);
    now -= 1_000_000;
    const farBack = l.hit("recovery", KEY);
    expect(farBack.allowed).toBe(false);
    expect(farBack.retry_after_ms).toBe(10_000);
    expect(l.peek("recovery", KEY).retry_after_ms).toBe(10_000);
    now += 1_000_000 + 9_000 + 10_000; // tilbake og forbi vinduet
    expect(l.hit("recovery", KEY).allowed).toBe(true);
  });

  it("en ugyldig klokkeverdi (NaN) ignoreres: telleren bruker siste kjente tid", () => {
    now = 180_000_000;
    const l = limiter({ policy: { recovery: { limit: 1, window_ms: 10_000 } } });
    l.hit("recovery", KEY);
    now = Number.NaN;
    expect(l.hit("recovery", KEY).allowed).toBe(false);
    now = 180_010_000;
    expect(l.hit("recovery", KEY).allowed).toBe(true);
  });

  it("samtidighet: 300 «samtidige» asynkrone kall slipper gjennom NØYAKTIG grensen (telleren er atomisk innen prosessen)", async () => {
    now = 190_000_000;
    const l = limiter();
    const limit = DEFAULT_SECURITY_RATE_LIMIT_POLICY.class_d.limit;
    const results = await Promise.all(Array.from({ length: 300 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, i % 3));
      return l.hit("class_d", KEY);
    }));
    expect(results.filter((r) => r.allowed)).toHaveLength(limit);
    expect(results.filter((r) => !r.allowed)).toHaveLength(300 - limit);
    expect(results.filter((r) => r.deny_signal !== null)).toHaveLength(1); // ett signal, ikke 290
  });

  it("ugyldig klasse og ugyldig nøkkel kaster med en kode (aldri «ukjent nøkkel = fri»)", () => {
    const l = limiter();
    for (const cls of ["login", "", "constructor", "__proto__", "toString", undefined, null, 5]) {
      expect(() => l.hit(cls as never, KEY), String(cls)).toThrow(SecurityRateLimitInputError);
      expect(() => l.peek(cls as never, KEY), String(cls)).toThrow(SecurityRateLimitInputError);
      expect(() => l.recordDeny(cls as never, KEY), String(cls)).toThrow(SecurityRateLimitInputError);
    }
    for (const key of ["", " ", "a b", "x".repeat(201), "a|b", "a\nb", "-x", "ø", undefined, null, 5, {}]) {
      expect(() => l.hit("class_d", key as never), JSON.stringify(key)).toThrow(SecurityRateLimitInputError);
    }
    expect(() => l.hit("class_d", "x".repeat(200))).not.toThrow();
    try {
      l.hit("login" as never, KEY);
    } catch (err) {
      expect((err as Error).message).toBe("security_rate_limit_input_invalid:unknown_class");
    }
  });

  it("securityRateLimitKey: deterministisk, alltid gyldig, avslører ikke delene, og delgrenser flyter ikke sammen", () => {
    const k = securityRateLimitKey("t-a", "p-1");
    expect(securityRateLimitKey("t-a", "p-1")).toBe(k);
    expect(k).toMatch(/^k:[0-9a-f]{32}$/);
    expect(securityRateLimitKey("t-a", "p-2")).not.toBe(k);
    expect(securityRateLimitKey("a", "bc")).not.toBe(securityRateLimitKey("ab", "c"));
    expect(securityRateLimitKey("a:b")).not.toBe(securityRateLimitKey("a", "b"));
    expect(securityRateLimitKey()).toMatch(/^k:[0-9a-f]{32}$/);
    expect(k).not.toContain("t-a");
    const ip = ["192", "0", "2", "1"].join("."); // en IP-lignende nøkkeldel, bygget ved kjøring (repoet er offentlig)
    for (const weird of ["", " ", ip, "æøå", "x".repeat(5_000), "a|b\nc"]) expect(securityRateLimitKey(weird)).toMatch(/^k:[0-9a-f]{32}$/);
    const l = limiter();
    expect(() => l.hit("class_d", securityRateLimitKey(ip))).not.toThrow();
    expect(securityRateLimitKey(ip)).not.toContain(ip);
  });

  it("hver klasse i kontrakten har en policy (ingen klasse mangler, og ingen ekstra)", () => {
    const l = limiter();
    for (const cls of CLASSES as readonly SecurityRateLimitClass[]) expect(() => l.hit(cls, KEY), cls).not.toThrow();
  });
});

/**
 * Fix-runde 1 (B LOW 1-3): standardklokken er monoton (hrtime, aldri veggklokken), kapasiteten gjelder PER KLASSE, utløpte oppføringer ryddes FØR en ny nøkkel avvises (ingen sveipe-trottling som avviser mens noe er utløpt), og en full klasse
 * er SYNLIG (teller og observatør) i stedet for en stille nekt.
 */
describe("monoton standardklokke, kapasitet per klasse, rydding før avvisning og synlig full klasse", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it("standardklokken er monoton og ikke veggklokken: den går aldri bakover og er uavhengig av Date", () => {
    const a = monotonicNowMs();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2001-01-01T00:00:00.000Z"));
    const b = monotonicNowMs();
    vi.setSystemTime(new Date("2090-01-01T00:00:00.000Z"));
    const c = monotonicNowMs();
    expect(Number.isFinite(a) && Number.isInteger(a)).toBe(true);
    expect(b).toBeGreaterThanOrEqual(a);
    expect(c).toBeGreaterThanOrEqual(b);
    expect(c - a).toBeLessThan(5_000); // veggklokken hoppet 89 år: den monotone klokken merket ingenting
  });

  it("B FREEZE: et hopp i veggklokken fremover og tilbake verken gir ekstra rom eller fryser vinduene (standardklokken)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
    const l = new SecurityRateLimiter({ policy: { recovery: { limit: 2, window_ms: 1_000, deny_signal_threshold: 1 } } });
    expect(l.hit("recovery", KEY).allowed).toBe(true);
    expect(l.hit("recovery", KEY).allowed).toBe(true);
    expect(l.hit("recovery", KEY).allowed).toBe(false);
    vi.setSystemTime(new Date("2026-12-03T14:00:00.000Z")); // veggklokken hopper to timer frem (NTP, sommertid, manuell endring)
    expect(l.hit("recovery", KEY).allowed, "ingen ekstra rom: vinduet er ikke utløpt").toBe(false);
    vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z")); // ... og tilbake
    expect(l.hit("recovery", KEY).allowed).toBe(false);
    await sleep(1_150); // ÆGTE tid går: vinduet (1 s) utløper selv om veggklokken har hoppet fram og tilbake
    expect(l.hit("recovery", KEY).allowed, "ikke fryst av hoppet").toBe(true);
  });

  it("en ugyldig klokkeverdi allerede ved FØRSTE kall gir aldri en NaN-beslutning (B NaN-probe): standardklokken tar over", () => {
    const l = new SecurityRateLimiter({ clock: () => Number.NaN, policy: { recovery: { limit: 1, window_ms: 10_000, deny_signal_threshold: 1 } } });
    expect(l.hit("recovery", KEY).allowed).toBe(true);
    const denied = l.hit("recovery", KEY);
    expect(denied.allowed).toBe(false);
    expect(Number.isFinite(denied.retry_after_ms)).toBe(true);
    expect(denied.retry_after_ms).toBeGreaterThan(0);
    expect(denied.retry_after_ms).toBeLessThanOrEqual(10_000);
    const inf = new SecurityRateLimiter({ clock: () => Infinity, policy: { recovery: { limit: 1, window_ms: 10_000, deny_signal_threshold: 1 } } });
    inf.hit("recovery", KEY);
    expect(Number.isFinite(inf.hit("recovery", KEY).retry_after_ms)).toBe(true);
  });

  it("kapasiteten er PER KLASSE: en flom av nøkler i gjenoppretting stenger ikke ute nye nøkler i org-bytte eller klasse D (B ANGREP)", () => {
    now = 400_000_000;
    const l = limiter({ maxKeys: 100 });
    for (let i = 0; i < 100; i += 1) expect(l.hit("recovery", securityRateLimitKey("atk", String(i))).allowed).toBe(true);
    expect(l.hit("recovery", securityRateLimitKey("legit-recovery"))).toMatchObject({ allowed: false, reason: "capacity_exceeded" });
    now += 30 * 60_000; // en halv time: gjenopprettingsvinduet er en time, så alt lever fortsatt
    expect(l.hit("org_switch", securityRateLimitKey("legit-user"))).toMatchObject({ allowed: true, reason: "within_limit" });
    expect(l.hit("class_d", securityRateLimitKey("legit-user"))).toMatchObject({ allowed: true, reason: "within_limit" });
    expect(l.hit("recovery", securityRateLimitKey("legit-recovery")).reason).toBe("capacity_exceeded");
    now += 31 * 60_000; // en time og et minutt: angrepsnøklene er utløpt og ryddes når en ny nøkkel kommer
    expect(l.hit("recovery", securityRateLimitKey("legit-recovery"))).toMatchObject({ allowed: true });
    expect(l.size).toBeLessThan(100);
  });

  it("utløpte oppføringer ryddes FØR avvisning, også rett etter en tidligere opprydding (ingen 1 s-trottling som avviser mens noe er utløpt)", () => {
    now = 410_000_000;
    const l = limiter({ maxKeys: 2 });
    l.hit("org_switch", securityRateLimitKey("a")); // utløper ved +60 000
    now += 59_500;
    l.hit("org_switch", securityRateLimitKey("b")); // utløper ved +119 500
    now += 400; // +59 900: ingenting er utløpt ennå
    expect(l.hit("org_switch", securityRateLimitKey("c")).reason).toBe("capacity_exceeded");
    now += 100; // +60 000: `a` er utløpt, og forrige forsøk på å rydde var 100 ms siden
    expect(l.hit("org_switch", securityRateLimitKey("c"))).toMatchObject({ allowed: true, reason: "within_limit" });
    expect(l.size).toBe(2);
    now += 60_000; // +120 000: `b` er utløpt også
    expect(l.hit("org_switch", securityRateLimitKey("d"))).toMatchObject({ allowed: true });
  });

  it("en oppføring som ikke er utløpt ryddes aldri bort (hverken forsøk, nekt eller signal), og en full klasse uten noe utløpt avviser", () => {
    now = 420_000_000;
    const l = limiter({ maxKeys: 2, policy: { class_d: { limit: 1, window_ms: 10_000, deny_signal_threshold: 1 } } });
    l.hit("class_d", securityRateLimitKey("a")); // et forsøk
    l.recordDeny("class_d", securityRateLimitKey("b")); // kun en nekt (og et signal)
    for (const step of [3_000, 3_000, 3_000]) {
      now += step;
      expect(l.hit("class_d", securityRateLimitKey("c")).reason).toBe("capacity_exceeded");
      expect(l.size).toBe(2);
    }
    now += 1_001; // +10 001: begge utløpt
    expect(l.hit("class_d", securityRateLimitKey("c")).allowed).toBe(true);
  });

  it("en full klasse er SYNLIG: stats() teller avviste nye nøkler per klasse, og onCapacity kalles ved den første og deretter høyst én gang per vindu med antallet siden sist", () => {
    now = 430_000_000;
    const events: RateLimitCapacityEvent[] = [];
    const l = limiter({ maxKeys: 1, onCapacity: (e) => events.push(e) });
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((x) => securityRateLimitKey(x)) as [string, string, string, string, string];
    expect(l.stats()).toEqual({ size: 0, classes: { org_switch: { keys: 0, capacity_rejections: 0 }, recovery: { keys: 0, capacity_rejections: 0 }, passkey_enrollment: { keys: 0, capacity_rejections: 0 }, class_d: { keys: 0, capacity_rejections: 0 }, connection_creation: { keys: 0, capacity_rejections: 0 }, secret_sensitive: { keys: 0, capacity_rejections: 0 } } });
    l.hit("org_switch", a);
    l.hit("org_switch", b);
    expect(events).toEqual([{ limit_class: "org_switch", rejected: 1, keys: 1, capacity: 1 }]);
    for (let i = 0; i < 49; i += 1) l.hit("org_switch", c);
    expect(events).toHaveLength(1); // ingen flom av varsler
    now += 30_000;
    expect(l.hit("org_switch", a).allowed).toBe(true); // `a` lever videre
    l.hit("org_switch", d); // 50 + 1 avvist, ennå innenfor vinduet etter første kall
    expect(events).toHaveLength(1);
    now += 30_000; // 60 s etter første kall: nytt kall er lov, `a` er fortsatt levende (siste forsøk er 30 s gammelt)
    l.hit("org_switch", e);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ limit_class: "org_switch", rejected: 51, keys: 1, capacity: 1 });
    const stats = l.stats();
    expect(stats.size).toBe(1);
    expect(stats.classes.org_switch).toEqual({ keys: 1, capacity_rejections: 52 });
    expect(stats.classes.recovery).toEqual({ keys: 0, capacity_rejections: 0 });
    // recordDeny på en ny nøkkel i en full klasse teller også
    l.recordDeny("org_switch", securityRateLimitKey("f"));
    expect(l.stats().classes.org_switch.capacity_rejections).toBe(53);
  });

  it("en observatør som kaster bryter aldri beslutningen (avvisningen er allerede talt), og uten observatør er stats() likevel der", () => {
    now = 440_000_000;
    const l = limiter({ maxKeys: 1, onCapacity: () => { throw new Error("observatør nede"); } });
    l.hit("class_d", securityRateLimitKey("a"));
    expect(() => l.hit("class_d", securityRateLimitKey("b"))).not.toThrow();
    expect(l.hit("class_d", securityRateLimitKey("b")).reason).toBe("capacity_exceeded");
    expect(l.stats().classes.class_d.capacity_rejections).toBe(2);
    const quiet = limiter({ maxKeys: 1 });
    quiet.hit("class_d", securityRateLimitKey("a"));
    expect(quiet.hit("class_d", securityRateLimitKey("b")).reason).toBe("capacity_exceeded");
    expect(quiet.stats().classes.class_d.capacity_rejections).toBe(1);
  });

  it("kapasiteten måles PER KLASSE også i size: summen over klassene kan overstige maxKeys, men aldri maxKeys per klasse", () => {
    now = 450_000_000;
    const l = limiter({ maxKeys: 2 });
    for (const cls of CLASSES) for (let i = 0; i < 5; i += 1) l.hit(cls, securityRateLimitKey(cls, String(i)));
    expect(l.size).toBe(2 * CLASSES.length);
    for (const cls of CLASSES) expect(l.stats().classes[cls].keys).toBe(2);
  });
});
