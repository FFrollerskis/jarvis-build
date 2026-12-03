import { describe, expect, it } from "vitest";
import {
  MINIMUM_RESPONSE_INTENTS, SECURITY_EVENT_ACTIONS, SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, type MinimumResponseIntent, type SecurityEvent, type SecurityEventAction, type SecurityRisk, type SecurityRuleId
} from "@jarvis/contracts";
import {
  DEFAULT_SECURITY_RULE_CONFIG, SECURITY_RULES, SECURITY_RULE_FUTURE_SKEW_MS, SECURITY_RULE_MAX_EVENTS, SecurityRuleConfigError, evaluateSecurityRules, resolveSecurityRuleConfig, securityScopeKey,
  type SecurityAlertCandidate
} from "../src/security-events/rules.ts";

/**
 * WP-MC13a K3: den deterministiske regelmotoren (ingen LLM, ingen I/O). Tabelltest per regel mot den uavhengige forventningstabellen under (HF3 §11.1 rad for rad: hendelse og minimumsrespons), med grenseverdier:
 * terskel-1 / terskel / terskel+1 og vindu ±1 ms (en hendelse med alder lik vinduet er UTENFOR; alder vinduet minus 1 ms er INNE). Fail-closed: ukjent handling og ugyldig input gir et høy-alvor varsel, aldri stille ignorering.
 */
const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const MIN = 60_000;
let counter = 0;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function ev(action: SecurityEventAction, ageMs: number, over: Partial<SecurityEvent> = {}): SecurityEvent {
  counter += 1;
  return {
    schema_version: 1,
    event_id: uuid(counter),
    scope: { kind: "org", tenant_id: "t-a" },
    actor: { kind: "person", ref: "p-1" },
    action,
    risk: "low",
    reason: "other",
    source: "policy_gateway",
    occurred_at: new Date(NOW - ageMs).toISOString(),
    correlation_id: `c-${counter}`,
    ...over
  };
}
const alertsOf = (events: readonly unknown[], rule: SecurityRuleId, now = NOW, config?: Parameters<typeof evaluateSecurityRules>[2]): SecurityAlertCandidate[] =>
  evaluateSecurityRules(events, now, config).alerts.filter((a) => a.rule_id === rule);

/** Forventet minimumsrespons per rad i HF3 §11.1-tabellen, skrevet uavhengig av implementasjonen (omskrevet fra planen, ikke sitert): hendelse -> regel -> intensjoner. */
const ROWS: Array<{ row: number; rule: SecurityRuleId; actions: SecurityEventAction[]; severity: SecurityRisk; intents: MinimumResponseIntent[]; extra?: Partial<Record<SecurityEventAction, MinimumResponseIntent[]>> }> = [
  { row: 1, rule: "class_d_repeated_deny", actions: ["class_d.deny", "class_d.replay"], severity: "high", intents: ["rate_limit", "notify_owner", "notify_security_channel", "preserve_evidence"] },
  { row: 2, rule: "recovery_or_passkey", actions: ["recovery.request", "passkey.enroll"], severity: "critical", intents: ["notify_security_channel", "elevate_risk"] },
  { row: 3, rule: "break_glass", actions: ["break_glass.start", "break_glass.end"], severity: "critical", intents: ["notify_owner", "notify_security_channel", "preserve_evidence", "session_review"] },
  { row: 4, rule: "device_change", actions: ["device.enroll", "device.revoke"], severity: "medium", intents: ["notify_owner"] },
  { row: 5, rule: "tenant_escape_attempt", actions: ["tenant.escape_attempt"], severity: "high", intents: ["notify_owner", "elevate_risk", "session_review"] },
  { row: 6, rule: "secret_resolution_anomaly", actions: ["secret.resolution_anomaly"], severity: "high", intents: ["notify_security_channel", "deny_scope_mismatch"] },
  { row: 7, rule: "finance_signal", actions: ["finance.threshold", "finance.new_payee", "finance.cross_company"], severity: "high", intents: ["notify_owner", "preserve_evidence", "elevate_risk"] },
  { row: 8, rule: "auth_failures", actions: ["auth.login_failed", "auth.step_up_failed"], severity: "high", intents: ["rate_limit", "notify_owner"], extra: { "auth.step_up_failed": ["pause_class_d"] } },
  { row: 9, rule: "audit_checkpoint_failure", actions: ["audit.checkpoint_failure"], severity: "critical", intents: ["notify_security_channel", "health_alert"] }
];
const canon = (intents: readonly MinimumResponseIntent[]): MinimumResponseIntent[] => MINIMUM_RESPONSE_INTENTS.filter((i) => intents.includes(i));

describe("regeltabellen: rad for rad mot hendelsestabellen (K3)", () => {
  it("alle ni rader har en regel; hver hendelsestype i raden gir et varsel med radens alvor og minimumsrespons", () => {
    expect(ROWS).toHaveLength(9);
    for (const row of ROWS) {
      for (const action of row.actions) {
        // Terskelregler får nok hendelser til å utløse; enkelthendelsesregler trenger én.
        const def = SECURITY_RULES.find((r) => r.id === row.rule);
        expect(def, row.rule).toBeDefined();
        const need = def!.mode === "windowed" ? DEFAULT_SECURITY_RULE_CONFIG.rules[row.rule as keyof typeof DEFAULT_SECURITY_RULE_CONFIG.rules]!.threshold : 1;
        const events = Array.from({ length: need }, (_, i) => ev(action, i * 1_000));
        const alerts = alertsOf(events, row.rule);
        expect(alerts, `${row.row}/${row.rule}/${action}`).toHaveLength(def!.mode === "windowed" ? 1 : need);
        for (const a of alerts) {
          expect(a.severity, `${row.rule}/${action}`).toBe(row.severity);
          expect(a.minimum_response, `${row.rule}/${action}`).toEqual(canon([...row.intents, ...(row.extra?.[action] ?? [])]));
        }
      }
    }
  });

  it("regeltabellen i koden har nøyaktig ID-ene i kontrakten, og hver ID forekommer én gang", () => {
    expect(SECURITY_RULES.map((r) => r.id).sort()).toEqual([...SECURITY_RULE_IDS].sort());
    expect(new Set(SECURITY_RULES.map((r) => r.id)).size).toBe(SECURITY_RULE_IDS.length);
  });

  it("hver hendelseshandling (unntatt hjelpetypene) tilhører minst én regel; ingen handling tilhører to regler av samme slag uten grunn", () => {
    const covered = new Set(SECURITY_RULES.flatMap((r) => r.actions));
    for (const action of SECURITY_EVENT_ACTIONS) expect(covered.has(action), action).toBe(true);
    // device.enroll er eneste handling i to regler (hver innrulling for seg + flom av innrullinger).
    const multi = SECURITY_EVENT_ACTIONS.filter((a) => SECURITY_RULES.filter((r) => r.actions.includes(a)).length > 1);
    expect(multi).toEqual(["device.enroll"]);
  });

  it("rad-nummer: 1-9 hver minst én gang (rad 4 har to regler, rad 5 to), hjelperegler har ingen rad", () => {
    const rows = SECURITY_RULES.filter((r) => r.plan_row !== null).map((r) => r.plan_row);
    for (let n = 1; n <= 9; n += 1) expect(rows, `rad ${n}`).toContain(n);
    expect(SECURITY_RULES.filter((r) => r.plan_row === 4).map((r) => r.id).sort()).toEqual(["device_change", "device_enrollment_burst"]);
    expect(SECURITY_RULES.filter((r) => r.plan_row === 5).map((r) => r.id).sort()).toEqual(["org_switch_burst", "tenant_escape_attempt"]);
    expect(SECURITY_RULES.filter((r) => r.plan_row === null).map((r) => r.id).sort()).toEqual(["channel_failure", "event_flood", "rate_limit_repeated_deny", "unknown_event"]);
  });

  it("standardene er dokumentert: vindu og terskel per terskelregel", () => {
    const d = DEFAULT_SECURITY_RULE_CONFIG.rules;
    expect(d.class_d_repeated_deny).toEqual({ window_ms: 10 * MIN, threshold: 3 });
    expect(d.device_enrollment_burst).toEqual({ window_ms: 60 * MIN, threshold: 3 });
    expect(d.org_switch_burst).toEqual({ window_ms: 10 * MIN, threshold: 6 });
    expect(d.auth_failures).toEqual({ window_ms: 10 * MIN, threshold: 5 });
    expect(d.rate_limit_repeated_deny).toEqual({ window_ms: 60 * MIN, threshold: 1 });
    expect(d.event_flood).toEqual({ window_ms: 60 * MIN, threshold: 1 });
    expect(Object.keys(d).sort()).toEqual(["auth_failures", "class_d_repeated_deny", "device_enrollment_burst", "event_flood", "org_switch_burst", "rate_limit_repeated_deny"]);
  });
});

const WINDOWED: Array<{ rule: keyof typeof DEFAULT_SECURITY_RULE_CONFIG.rules; action: SecurityEventAction }> = [
  { rule: "class_d_repeated_deny", action: "class_d.deny" },
  { rule: "device_enrollment_burst", action: "device.enroll" },
  { rule: "org_switch_burst", action: "org.switch" },
  { rule: "auth_failures", action: "auth.login_failed" },
  { rule: "rate_limit_repeated_deny", action: "rate_limit.repeated_deny" },
  { rule: "event_flood", action: "plane.flood" }
];

describe("terskelregler: terskel-1 / terskel / terskel+1 og vindu ±1 ms", () => {
  for (const { rule, action } of WINDOWED) {
    const { window_ms: W, threshold: N } = DEFAULT_SECURITY_RULE_CONFIG.rules[rule];

    it(`${rule}: terskel-1 gir ingen, terskel gir ett varsel med count = terskel, terskel+1 gir ett varsel med count = terskel+1`, () => {
      const make = (n: number): SecurityEvent[] => Array.from({ length: n }, (_, i) => ev(action, 1_000 + i));
      expect(alertsOf(make(N - 1), rule)).toHaveLength(0);
      const at = alertsOf(make(N), rule);
      expect(at).toHaveLength(1);
      expect(at[0]!.count).toBe(N);
      const above = alertsOf(make(N + 1), rule);
      expect(above).toHaveLength(1);
      expect(above[0]!.count).toBe(N + 1);
    });

    it(`${rule}: vinduet er halvåpent - eldste hendelse med alder vindu-1 ms er INNE, alder vindu og vindu+1 ms er UTENFOR`, () => {
      const others = Array.from({ length: N - 1 }, (_, i) => ev(action, 500 + i));
      const withOldest = (age: number): SecurityEvent[] => [...others, ev(action, age)];
      expect(alertsOf(withOldest(W - 1), rule), "alder = vindu - 1 ms").toHaveLength(1);
      expect(alertsOf(withOldest(W), rule), "alder = vindu").toHaveLength(0);
      expect(alertsOf(withOldest(W + 1), rule), "alder = vindu + 1 ms").toHaveLength(0);
      // Samme sak for ALLE N hendelsene samtidig ved grensen.
      expect(alertsOf(Array.from({ length: N }, () => ev(action, W - 1)), rule)).toHaveLength(1);
      expect(alertsOf(Array.from({ length: N }, () => ev(action, W)), rule)).toHaveLength(0);
    });

    it(`${rule}: hendelser utenfor vinduet teller ikke med (N-1 inne + mange utenfor gir ingen varsel, count teller kun de innenfor)`, () => {
      const inside = Array.from({ length: N - 1 }, (_, i) => ev(action, 100 + i));
      const outside = Array.from({ length: 20 }, (_, i) => ev(action, W + 1_000 + i));
      expect(alertsOf([...inside, ...outside], rule)).toHaveLength(0);
      const extra = alertsOf([...inside, ev(action, 50), ...outside], rule);
      expect(extra).toHaveLength(1);
      expect(extra[0]!.count).toBe(N);
    });

    it(`${rule}: en hendelse FREMOVER i tid (innenfor skjev klokke) telles som nå, og en hendelse langt frem utløser et fail-closed klokkevarsel i tillegg`, () => {
      const base = Array.from({ length: N - 1 }, (_, i) => ev(action, 100 + i));
      const small = ev(action, -1_000); // 1 s frem
      expect(alertsOf([...base, small], rule)).toHaveLength(1);
      expect(evaluateSecurityRules([...base, small], NOW).alerts.filter((a) => a.rule_id === "unknown_event")).toHaveLength(0);
      const far = ev(action, -(SECURITY_RULE_FUTURE_SKEW_MS + 1));
      const result = evaluateSecurityRules([...base, far], NOW);
      expect(result.alerts.filter((a) => a.rule_id === rule)).toHaveLength(1);
      expect(result.alerts.filter((a) => a.rule_id === "unknown_event")).toHaveLength(1);
    });
  }

  it("terskelreglene grupperer riktig: per tenant (klasse D, innrulling, flom), per aktør (org-bytte, innlogging) og per rate-limit-klasse", () => {
    // class_d: tre hendelser fordelt på to tenants når ikke terskelen i noen av dem; tre i én tenant gjør.
    const split = [ev("class_d.deny", 1_000), ev("class_d.deny", 2_000, { scope: { kind: "org", tenant_id: "t-b" } }), ev("class_d.deny", 3_000)];
    expect(alertsOf(split, "class_d_repeated_deny")).toHaveLength(0);
    const same = [ev("class_d.deny", 1_000), ev("class_d.replay", 2_000, { actor: { kind: "person", ref: "p-2" } }), ev("class_d.deny", 3_000, { actor: { kind: "service", ref: "svc-1" } })];
    expect(alertsOf(same, "class_d_repeated_deny")).toHaveLength(1); // aktørene spiller ingen rolle: tenant-bred
    // org-bytte: per aktør
    const switches = [...Array.from({ length: 3 }, (_, i) => ev("org.switch", 1_000 + i)), ...Array.from({ length: 3 }, (_, i) => ev("org.switch", 2_000 + i, { actor: { kind: "person", ref: "p-2" } }))];
    expect(alertsOf(switches, "org_switch_burst")).toHaveLength(0);
    const oneActor = Array.from({ length: 6 }, (_, i) => ev("org.switch", 1_000 + i));
    expect(alertsOf(oneActor, "org_switch_burst")).toHaveLength(1);
    // innlogging: per aktør; aktørtype er en del av gruppen
    const logins = [...Array.from({ length: 3 }, (_, i) => ev("auth.login_failed", 1_000 + i)), ...Array.from({ length: 3 }, (_, i) => ev("auth.step_up_failed", 2_000 + i, { actor: { kind: "service", ref: "p-1" } }))];
    expect(alertsOf(logins, "auth_failures")).toHaveLength(0);
    const mixed = [...Array.from({ length: 3 }, (_, i) => ev("auth.login_failed", 1_000 + i)), ...Array.from({ length: 2 }, (_, i) => ev("auth.step_up_failed", 2_000 + i))];
    expect(alertsOf(mixed, "auth_failures")).toHaveLength(1);
    // rate-limit-klasse
    const classes = [ev("rate_limit.repeated_deny", 1_000, { detail: { limit_class: "class_d" } }), ev("rate_limit.repeated_deny", 2_000, { detail: { limit_class: "org_switch" } })];
    expect(alertsOf(classes, "rate_limit_repeated_deny")).toHaveLength(2);
    expect(alertsOf([ev("rate_limit.repeated_deny", 1_000, { detail: { limit_class: "class_d" } }), ev("rate_limit.repeated_deny", 2_000, { detail: { limit_class: "class_d" } })], "rate_limit_repeated_deny")).toHaveLength(1);
  });

  it("organisasjoner og plattform holdes strengt adskilt: samme hendelser i to scopes gir to varsler, ikke ett", () => {
    const a = Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 1_000 + i));
    const b = Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 1_000 + i, { scope: { kind: "org", tenant_id: "t-b" } }));
    const p = Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 1_000 + i, { scope: { kind: "platform" } }));
    const alerts = alertsOf([...a, ...b, ...p], "class_d_repeated_deny");
    expect(alerts).toHaveLength(3);
    expect(alerts.map((x) => securityScopeKey(x.scope)).sort()).toEqual(["org:t-a", "org:t-b", "platform"]);
    expect(new Set(alerts.map((x) => x.dedupe_key)).size).toBe(3);
  });
});

describe("enkelthendelsesregler: ett varsel per hendelse, risiko løfter alvor aldri senker", () => {
  const EACH = SECURITY_RULES.filter((r) => r.mode === "each");
  it("det finnes sju slike regler", () => {
    expect(EACH.map((r) => r.id).sort()).toEqual(["audit_checkpoint_failure", "break_glass", "device_change", "finance_signal", "recovery_or_passkey", "secret_resolution_anomaly", "tenant_escape_attempt"]);
  });

  for (const rule of EACH) {
    it(`${rule.id}: hver hendelse gir NØYAKTIG ett varsel (count 1, vindu = hendelsestidspunktet) med unik nøkkel og første hendelse = seg selv`, () => {
      const events = rule.actions.flatMap((a) => [ev(a, 5_000), ev(a, 4_000)]);
      const alerts = alertsOf(events, rule.id);
      expect(alerts).toHaveLength(events.length);
      expect(new Set(alerts.map((a) => a.dedupe_key)).size).toBe(events.length);
      for (const a of alerts) {
        expect(a.count).toBe(1);
        expect(a.window.start).toBe(a.window.end);
        expect(a.event_ids).toEqual([a.first_event_id]);
        expect(events.map((e) => e.event_id)).toContain(a.first_event_id);
        expect(a.dedupe_key).toBe(`${rule.id}:${a.first_event_id}`);
      }
    });

    it(`${rule.id}: alvor = maks(regelens gulv, hendelsens risiko); risiko under gulvet senker ikke`, () => {
      const floor = rule.severity;
      for (const risk of SECURITY_RISK_LEVELS) {
        const [a] = alertsOf([ev(rule.actions[0]!, 1_000, { risk })], rule.id);
        const expected = SECURITY_RISK_LEVELS.indexOf(risk) >= SECURITY_RISK_LEVELS.indexOf(floor) ? risk : floor;
        expect(a!.severity, `${rule.id} risk=${risk}`).toBe(expected);
      }
    });

    it(`${rule.id}: andre handlinger gir ingen varsel fra denne regelen`, () => {
      const others = SECURITY_EVENT_ACTIONS.filter((a) => !rule.actions.includes(a));
      expect(alertsOf(others.map((a) => ev(a, 1_000)), rule.id)).toHaveLength(0);
    });
  }

  it("terskelreglene løfter også alvor etter høyeste risiko i vinduet (og aldri under gulvet)", () => {
    const events = [ev("class_d.deny", 3_000, { risk: "low" }), ev("class_d.deny", 2_000, { risk: "critical" }), ev("class_d.deny", 1_000, { risk: "medium" })];
    expect(alertsOf(events, "class_d_repeated_deny")[0]!.severity).toBe("critical");
    expect(alertsOf(events.map((e) => ({ ...e, risk: "low" as const })), "class_d_repeated_deny")[0]!.severity).toBe("high");
  });

  it("enhetsendring: pause_class_d KUN for en innrulling med risiko high/critical (mistenkelig innrulling), aldri for tilbakekalling eller lav risiko", () => {
    const basic = alertsOf([ev("device.enroll", 1_000)], "device_change")[0]!;
    expect(basic.minimum_response).toEqual(["notify_owner"]);
    for (const risk of ["medium"] as const) expect(alertsOf([ev("device.enroll", 1_000, { risk })], "device_change")[0]!.minimum_response, risk).toEqual(["notify_owner"]);
    for (const risk of ["high", "critical"] as const) expect(alertsOf([ev("device.enroll", 1_000, { risk })], "device_change")[0]!.minimum_response, risk).toEqual(["notify_owner", "pause_class_d"]);
    for (const risk of SECURITY_RISK_LEVELS) expect(alertsOf([ev("device.revoke", 1_000, { risk })], "device_change")[0]!.minimum_response, `revoke/${risk}`).toEqual(["notify_owner"]);
  });

  it("innrullingsflom: tre innrullinger innen en time gir high-alvor med pause_class_d", () => {
    const burst = alertsOf(Array.from({ length: 3 }, (_, i) => ev("device.enroll", 1_000 + i)), "device_enrollment_burst")[0]!;
    expect(burst.severity).toBe("high");
    expect(burst.minimum_response).toEqual(["notify_owner", "pause_class_d"]);
  });

  it("innlogging/step-up: pause_class_d KUN når minst én step-up-feil er blant hendelsene", () => {
    const logins = alertsOf(Array.from({ length: 5 }, (_, i) => ev("auth.login_failed", 1_000 + i)), "auth_failures")[0]!;
    expect(logins.minimum_response).toEqual(["rate_limit", "notify_owner"]);
    const stepUp = alertsOf([...Array.from({ length: 4 }, (_, i) => ev("auth.login_failed", 1_000 + i)), ev("auth.step_up_failed", 500)], "auth_failures")[0]!;
    expect(stepUp.minimum_response).toEqual(["rate_limit", "notify_owner", "pause_class_d"]);
    const onlyStepUp = alertsOf(Array.from({ length: 5 }, (_, i) => ev("auth.step_up_failed", 1_000 + i)), "auth_failures")[0]!;
    expect(onlyStepUp.minimum_response).toContain("pause_class_d");
  });

  it("hjelpereglene: rate-limit-signal, flom", () => {
    expect(alertsOf([ev("rate_limit.repeated_deny", 1_000, { detail: { limit_class: "recovery" } })], "rate_limit_repeated_deny")[0]).toMatchObject({ severity: "medium", minimum_response: ["rate_limit", "notify_owner"] });
    expect(alertsOf([ev("plane.flood", 1_000, { source: "security_event_plane", detail: { suppressed_count: 10 } })], "event_flood")[0]).toMatchObject({ severity: "high", minimum_response: ["notify_owner", "notify_security_channel", "preserve_evidence"] });
  });
});

describe("vindu og dedupe: samme situasjon gir samme nøkkel, nytt vindu gir ny nøkkel", () => {
  it("nøkkelen er stabil når flere hendelser kommer i samme vindu (count vokser, nøkkel og første hendelse er uendret)", () => {
    const three = Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 3_000 - i * 1_000));
    const four = [...three, ev("class_d.deny", 100)];
    const a = alertsOf(three, "class_d_repeated_deny")[0]!;
    const b = alertsOf(four, "class_d_repeated_deny")[0]!;
    expect(b.dedupe_key).toBe(a.dedupe_key);
    expect(b.first_event_id).toBe(a.first_event_id);
    expect(b.count).toBe(4);
    expect(a.count).toBe(3);
  });

  it("nøkkelen endres når situasjonen fortsetter inn i neste vindu (ny bucket = nytt varsel, begrenset til ett per vindu)", () => {
    const W = DEFAULT_SECURITY_RULE_CONFIG.rules.class_d_repeated_deny.window_ms;
    const burst = (offset: number): SecurityEvent[] => Array.from({ length: 3 }, (_, i) => ev("class_d.deny", offset + i));
    const first = alertsOf(burst(2_000), "class_d_repeated_deny", NOW)[0]!;
    // et vindu senere: nye hendelser (med nye id-er) i en senere bucket
    const later = alertsOf(burst(2_000), "class_d_repeated_deny", NOW + W)[0];
    // samme hendelser sett fra et senere tidspunkt er utenfor vinduet: ingen varsel (varselet fra før består i databasen)
    expect(later).toBeUndefined();
    const nextBucketEvents = Array.from({ length: 3 }, (_, i) => ({ ...ev("class_d.deny", 0), occurred_at: new Date(NOW + W - 1_000 + i).toISOString() }));
    const next = alertsOf(nextBucketEvents, "class_d_repeated_deny", NOW + W)[0]!;
    expect(next.dedupe_key).not.toBe(first.dedupe_key);
    expect(next.dedupe_key).toMatch(/^class_d_repeated_deny:org:t-a:\d+$/);
  });

  it("en hendelse FREMOVER i tid (skjev klokke) regnes som nå: bøtten er bøtten til `now`, ikke hendelsens egen, så en skjev klokke over en vindusgrense gir ikke et nytt varsel", () => {
    const W = DEFAULT_SECURITY_RULE_CONFIG.rules.class_d_repeated_deny.window_ms;
    const now = NOW - 1_000; // 1 s før en vindusgrense (NOW er et helt vindu)
    expect(NOW % W).toBe(0);
    const events = [ev("class_d.deny", 5_000), ev("class_d.deny", 4_000), ev("class_d.deny", -1_000)]; // den siste er 2 s frem i tid, i NESTE bøtte
    const [alert] = alertsOf(events, "class_d_repeated_deny", now);
    expect(alert).toBeDefined();
    expect(alert!.count).toBe(3);
    expect(alert!.dedupe_key).toBe(`class_d_repeated_deny:org:t-a:${Math.floor(now / W)}`);
    expect(Math.floor(now / W)).not.toBe(Math.floor((NOW + 1_000) / W)); // kontroll: hendelsens egen bøtte er en annen
  });

  it("nøkkelformen: terskelregel = regel:gruppe:bucket; enkelthendelse = regel:hendelse; ukjent = regel:kode:scope:time", () => {
    const [w] = alertsOf(Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 1_000 + i)), "class_d_repeated_deny");
    const bucket = Math.floor(NOW / DEFAULT_SECURITY_RULE_CONFIG.rules.class_d_repeated_deny.window_ms);
    expect(w!.dedupe_key.startsWith("class_d_repeated_deny:org:t-a:")).toBe(true);
    expect(Math.abs(Number(w!.dedupe_key.split(":").pop()) - bucket)).toBeLessThanOrEqual(1);
    const [u] = alertsOf([{ not: "an event" }], "unknown_event");
    expect(u!.dedupe_key).toMatch(/^unknown_event:schema_invalid:platform:\d+$/);
  });

  it("vinduets start og slutt er de faktiske hendelsestidspunktene (første og siste i vinduet), og første hendelse er den eldste", () => {
    const events = [ev("class_d.deny", 9 * MIN), ev("class_d.deny", 5 * MIN), ev("class_d.deny", 1_000)];
    const [a] = alertsOf(events, "class_d_repeated_deny");
    expect(a!.window).toEqual({ start: new Date(NOW - 9 * MIN).toISOString(), end: new Date(NOW - 1_000).toISOString() });
    expect(a!.first_event_id).toBe(events[0]!.event_id);
    expect(a!.event_ids).toEqual(events.map((e) => e.event_id));
  });
});

describe("fail-closed: ukjent og ugyldig input er aldri stille ignorert", () => {
  const unknownAlerts = (events: unknown, now: Date | number = NOW): SecurityAlertCandidate[] => evaluateSecurityRules(events, now).alerts.filter((a) => a.rule_id === "unknown_event");

  it("en ukjent hendelseshandling gir et høy-alvor varsel «ukjent hendelse» med riktig respons", () => {
    const raw = { ...ev("class_d.deny", 1_000), action: "something.new" };
    const [a] = unknownAlerts([raw]);
    expect(a).toBeDefined();
    expect(a!.severity).toBe("high");
    expect(a!.minimum_response).toEqual(["notify_security_channel", "preserve_evidence", "health_alert"]);
    expect(a!.dedupe_key).toMatch(/^unknown_event:unknown_action:org:t-a:\d+$/);
    expect(a!.scope).toEqual({ kind: "org", tenant_id: "t-a" });
    expect(a!.count).toBe(1);
  });

  it("ugyldige hendelsesformer (manglende felt, feil type, ekstra felt, ugyldige verdier) gir schema_invalid; scope hentes fra hendelsen når den er gyldig, ellers plattform (fail-closed: synlig for eier)", () => {
    const good = ev("class_d.deny", 1_000);
    const cases: unknown[] = [
      null, undefined, 42, "x", [], {}, { ...good, risk: "extreme" }, { ...good, reason: "because" }, { ...good, extra: 1 }, { ...good, occurred_at: "yesterday" }, { ...good, schema_version: 2 },
      { ...good, scope: { kind: "org" } }, { ...good, event_id: "nope" }
    ];
    for (const bad of cases) {
      const alerts = unknownAlerts([bad]);
      expect(alerts, JSON.stringify(bad)).toHaveLength(1);
      expect(alerts[0]!.dedupe_key).toMatch(/^unknown_event:schema_invalid:/);
      expect(alerts[0]!.severity).toBe("high");
    }
    expect(unknownAlerts([{ ...good, risk: "extreme" }])[0]!.scope).toEqual({ kind: "org", tenant_id: "t-a" });
    expect(unknownAlerts([{ ...good, scope: { kind: "org" } }])[0]!.scope).toEqual({ kind: "platform" });
    expect(unknownAlerts([null])[0]!.scope).toEqual({ kind: "platform" });
  });

  it("flere ugyldige hendelser med samme kode i samme scope og time slås sammen til ett varsel med riktig antall", () => {
    const a = unknownAlerts([null, 1, "x"]);
    expect(a).toHaveLength(1);
    expect(a[0]!.count).toBe(3);
    const split = unknownAlerts([null, { ...ev("class_d.deny", 1_000), action: "something.new" }]);
    expect(split).toHaveLength(2);
    expect(split.map((x) => x.dedupe_key.split(":")[1]).sort()).toEqual(["schema_invalid", "unknown_action"]);
  });

  it("selve inputlisten må være en liste, og klokken må være et gyldig tidspunkt: ellers et varsel, aldri et unntak", () => {
    for (const bad of ["nope", 1, null, undefined, { length: 1 }]) {
      const result = evaluateSecurityRules(bad, NOW);
      expect(result.alerts.filter((a) => a.rule_id === "unknown_event").map((a) => a.dedupe_key.split(":")[1]), String(bad)).toEqual(["input_not_array"]);
    }
    for (const badNow of [Number.NaN, Infinity, -Infinity, new Date(Number.NaN), "2026-12-03", undefined, null]) {
      const result = evaluateSecurityRules([ev("class_d.deny", 1_000)], badNow as unknown as number);
      const codes = result.alerts.filter((a) => a.rule_id === "unknown_event").map((a) => a.dedupe_key.split(":")[1]);
      expect(codes, String(badNow)).toEqual(["invalid_clock"]);
      expect(result.alerts.filter((a) => a.rule_id !== "unknown_event")).toHaveLength(0);
    }
  });

  it("en Date og et tall som `now` gir samme resultat", () => {
    const events = Array.from({ length: 3 }, (_, i) => ev("class_d.deny", 1_000 + i));
    expect(evaluateSecurityRules(events, new Date(NOW))).toEqual(evaluateSecurityRules(events, NOW));
  });

  it("for mange hendelser: de nyeste vurderes og et varsel `input_too_large` sier at resten ikke ble sett", () => {
    const many = Array.from({ length: SECURITY_RULE_MAX_EVENTS + 10 }, (_, i) => ev("device.revoke", 10_000 - (i % 5_000)));
    const result = evaluateSecurityRules(many, NOW);
    expect(result.alerts.filter((a) => a.rule_id === "unknown_event").map((a) => a.dedupe_key.split(":")[1])).toEqual(["input_too_large"]);
    expect(result.alerts.filter((a) => a.rule_id === "device_change")).toHaveLength(SECURITY_RULE_MAX_EVENTS);
  });

  it("samme hendelse to ganger (samme event_id og scope) telles én gang", () => {
    const e = ev("class_d.deny", 1_000);
    expect(alertsOf([e, e, e], "class_d_repeated_deny")).toHaveLength(0);
    const events = [ev("class_d.deny", 3_000), ev("class_d.deny", 2_000), ev("class_d.deny", 1_000)];
    expect(alertsOf([...events, ...events], "class_d_repeated_deny")[0]!.count).toBe(3);
    expect(alertsOf([e, e], "recovery_or_passkey")).toHaveLength(0);
    const r = ev("recovery.request", 500);
    expect(alertsOf([r, r], "recovery_or_passkey")).toHaveLength(1);
  });

  it("utenfor alle regler: en gyldig hendelse som ingen regel kjenner gir ikke støy (kun ukjent handling feiler lukket)", () => {
    const quiet = evaluateSecurityRules([ev("class_d.deny", 1_000)], NOW);
    expect(quiet.alerts).toHaveLength(0);
    expect(quiet.intents).toEqual([]);
    expect(quiet.invalid).toBe(0);
  });
});

describe("determinisme, renhet og konfigurasjon", () => {
  const sample = (): SecurityEvent[] => [
    ev("class_d.deny", 4_000), ev("class_d.replay", 3_000), ev("class_d.deny", 2_000), ev("recovery.request", 1_500), ev("break_glass.start", 1_000), ev("device.enroll", 900),
    ev("auth.step_up_failed", 800), ev("org.switch", 700), ev("finance.new_payee", 600)
  ];

  it("samme input i vilkårlig rekkefølge gir identisk resultat (sortert deterministisk)", () => {
    const events = sample();
    const base = evaluateSecurityRules(events, NOW);
    for (const perm of [[...events].reverse(), [...events.slice(3), ...events.slice(0, 3)], [events[8]!, ...events.slice(0, 8)]]) expect(evaluateSecurityRules(perm, NOW)).toEqual(base);
    expect(base.alerts.length).toBeGreaterThanOrEqual(4);
  });

  it("endrer aldri inputen (dypfrosne hendelser går gjennom uten feil) og gir en ny liste hver gang", () => {
    const events = sample().map((e) => Object.freeze({ ...e, scope: Object.freeze({ ...e.scope }), actor: Object.freeze({ ...e.actor }) }));
    Object.freeze(events);
    const a = evaluateSecurityRules(events, NOW);
    const b = evaluateSecurityRules(events, NOW);
    expect(a).toEqual(b);
    expect(a.alerts).not.toBe(b.alerts);
  });

  it("unionen av intensjoner er i kanonisk rekkefølge og dekker alle varslene", () => {
    const { alerts, intents } = evaluateSecurityRules(sample(), NOW);
    expect(intents).toEqual(canon(alerts.flatMap((a) => a.minimum_response)));
    expect(intents.length).toBeGreaterThan(0);
  });

  it("varslene er sortert deterministisk (regelrekkefølge i tabellen, deretter nøkkel)", () => {
    const { alerts } = evaluateSecurityRules(sample(), NOW);
    const order = SECURITY_RULES.map((r) => r.id);
    const ranks = alerts.map((a) => order.indexOf(a.rule_id));
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y));
  });

  it("konfigurasjon: standard når utelatt; gyldige overstyringer brukes; ugyldige avvises (kaster ved oppløsning, ikke ved vurdering)", () => {
    expect(resolveSecurityRuleConfig(undefined)).toEqual(DEFAULT_SECURITY_RULE_CONFIG);
    expect(resolveSecurityRuleConfig({})).toEqual(DEFAULT_SECURITY_RULE_CONFIG);
    const custom = resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { threshold: 2, window_ms: 5 * MIN } } });
    expect(custom.rules.class_d_repeated_deny).toEqual({ threshold: 2, window_ms: 5 * MIN });
    expect(custom.rules.auth_failures).toEqual(DEFAULT_SECURITY_RULE_CONFIG.rules.auth_failures);
    const two = alertsOf([ev("class_d.deny", 1_000), ev("class_d.deny", 2_000)], "class_d_repeated_deny", NOW, { rules: { class_d_repeated_deny: { threshold: 2 } } });
    expect(two).toHaveLength(1);
    expect(alertsOf([ev("class_d.deny", 1_000), ev("class_d.deny", 2_000)], "class_d_repeated_deny")).toHaveLength(0);
    const window = alertsOf([ev("class_d.deny", 4 * MIN), ev("class_d.deny", 3 * MIN), ev("class_d.deny", 2 * MIN)], "class_d_repeated_deny", NOW, { rules: { class_d_repeated_deny: { window_ms: 3 * MIN } } });
    expect(window).toHaveLength(0);
  });

  it("en konfigurasjon kan aldri slå av en regel eller gjøre den praktisk talt død: tall utenfor grensene, ukjente regler og ikke-terskelregler avvises", () => {
    const bad: unknown[] = [
      { rules: { class_d_repeated_deny: { threshold: 0 } } }, { rules: { class_d_repeated_deny: { threshold: 11 } } }, { rules: { class_d_repeated_deny: { threshold: 1_000_000 } } },
      { rules: { class_d_repeated_deny: { threshold: 2.5 } } }, { rules: { class_d_repeated_deny: { threshold: "3" } } }, { rules: { class_d_repeated_deny: { threshold: Number.NaN } } },
      { rules: { class_d_repeated_deny: { window_ms: 0 } } }, { rules: { class_d_repeated_deny: { window_ms: 59_999 } } }, { rules: { class_d_repeated_deny: { window_ms: 3_600_001 } } },
      { rules: { class_d_repeated_deny: { window_ms: -1 } } }, { rules: { class_d_repeated_deny: { window_ms: Infinity } } },
      { rules: { class_d_repeated_deny: { enabled: false } } }, { rules: { class_d_repeated_deny: { severity: "low" } } }, { rules: { class_d_repeated_deny: null } },
      { rules: { break_glass: { threshold: 1 } } }, { rules: { recovery_or_passkey: { window_ms: 1 } } }, { rules: { unknown_event: {} } }, { rules: { not_a_rule: { threshold: 1 } } },
      { rules: { auth_failures: { threshold: 1 } } }, { rules: { auth_failures: { threshold: 21 } } }, { rules: { org_switch_burst: { threshold: 1 } } }, { rules: { org_switch_burst: { threshold: 51 } } },
      { rules: { device_enrollment_burst: { threshold: 1 } } }, { rules: { device_enrollment_burst: { window_ms: 299_999 } } },
      { rules: [] }, { rules: "x" }, "x", 5, { extra: true }
    ];
    for (const config of bad) expect(() => resolveSecurityRuleConfig(config as never), JSON.stringify(config)).toThrow(SecurityRuleConfigError);
    // grensene er inkluderende der de er lovlige
    expect(resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { threshold: 10, window_ms: 3_600_000 } } }).rules.class_d_repeated_deny).toEqual({ threshold: 10, window_ms: 3_600_000 });
    expect(resolveSecurityRuleConfig({ rules: { class_d_repeated_deny: { threshold: 1, window_ms: 60_000 } } }).rules.class_d_repeated_deny).toEqual({ threshold: 1, window_ms: 60_000 });
  });

  it("evaluateSecurityRules kaster ved en ugyldig konfigurasjon (en ødelagt konfigurasjon er en oppstartsfeil, ikke et stille svakere regelsett)", () => {
    expect(() => evaluateSecurityRules([], NOW, { rules: { class_d_repeated_deny: { threshold: 100 } } })).toThrow(SecurityRuleConfigError);
  });

  it("standardkonfigurasjonen er dypfrosset (ingen kan endre den globalt ved en feil)", () => {
    expect(Object.isFrozen(DEFAULT_SECURITY_RULE_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SECURITY_RULE_CONFIG.rules)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SECURITY_RULE_CONFIG.rules.class_d_repeated_deny)).toBe(true);
    expect(Object.isFrozen(SECURITY_RULES)).toBe(true);
    expect(SECURITY_RULES.every((r) => Object.isFrozen(r) && Object.isFrozen(r.actions) && Object.isFrozen(r.intents))).toBe(true);
  });
});
