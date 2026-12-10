import { describe, expect, it } from "vitest";
import {
  MC_SECEVENTS_ENV, MINIMUM_RESPONSE_INTENTS, MinimumResponseIntentSchema, NOTIFICATION_INTENTS, SECURITY_ACTOR_KINDS, SECURITY_ALERT_REASON_CODES, SECURITY_ALERT_STATES, SECURITY_ALERT_TRANSITIONS,
  SECURITY_ALERT_TRIAGE_ACTOR_KINDS, SECURITY_CORRELATION_PATTERN, SECURITY_DETAIL_CHANNELS, SECURITY_DETAIL_TARGET_KINDS, SECURITY_EVENT_ACTIONS, SECURITY_EVENT_REASONS, SECURITY_EVENT_RESERVED_ACTIONS, SECURITY_EVENT_SCHEMA_VERSION,
  SECURITY_EVENT_SOURCES, SECURITY_OPAQUE_RUN_PATTERN, SECURITY_RATE_LIMIT_CLASSES, SECURITY_REF_PATTERN, SECURITY_RISK_LEVELS, SECURITY_RULE_IDS, SecurityActorKindSchema, SecurityAlertClientViewSchema, SecurityAlertReasonCodeSchema,
  SecurityAlertSchema, SecurityAlertStateSchema, SecurityEventActionSchema, SecurityEventClientViewSchema, SecurityEventDetailSchema, SecurityEventReasonSchema, SecurityEventSchema, SecurityEventScopeSchema,
  SecurityEventSourceSchema, SecurityEventsFlagInvalidError, SecurityInstantSchema, SecurityRateLimitClassSchema, SecurityRiskSchema, SecurityRuleIdSchema, canTransitionSecurityAlert, intentsRequireNotification,
  maxSecurityRisk, securityAlertClientView, securityEventClientView, securityEventsEnabled, securityEventsFlagState, securityRefRunLengthOk, securityRiskRank, type SecurityAlert, type SecurityEvent
} from "../src/index.ts";

/**
 * WP-MC13a K2: kontrakten for Security Event Plane. Hver lukket verdi har en test (aksept), hver kontraktgrense har en avvisningstest, og de lukkede listene er PINNET (en ny verdi er en bevisst kontraktendring som må
 * følges av en regel i motoren og et nytt varselstilfelle, ikke en stille utvidelse). Ingen personnavn, ingen ekte verdier: alle id-er er syntetiske.
 */
const EVENT: SecurityEvent = {
  schema_version: 1,
  event_id: "11111111-1111-4111-8111-111111111111",
  scope: { kind: "org", tenant_id: "t-org-a" },
  actor: { kind: "person", ref: "p-0001" },
  action: "class_d.deny",
  risk: "medium",
  reason: "policy_denied",
  source: "policy_gateway",
  occurred_at: "2026-12-03T06:00:00.000Z",
  correlation_id: "corr-0001",
  device_ref: "d-0001",
  detail: { attempts: 2, channel: "web" }
};

const ALERT: SecurityAlert = {
  schema_version: 1,
  alert_id: "22222222-2222-4222-8222-222222222222",
  scope: { kind: "org", tenant_id: "t-org-a" },
  rule_id: "class_d_repeated_deny",
  severity: "high",
  state: "open",
  first_event_id: "11111111-1111-4111-8111-111111111111",
  count: 3,
  window: { start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:05:00.000Z" },
  minimum_response: ["rate_limit", "notify_owner"],
  created_at: "2026-12-03T06:05:00.000Z",
  updated_at: "2026-12-03T06:05:00.000Z"
};
const STAMP = { at: "2026-12-03T07:00:00.000Z", by: { kind: "person", ref: "p-0002" }, reason_code: "under_investigation" } as const;

describe("flagget JARVIS_MC_SECEVENTS (K8): kun eksakt true slår på; ugyldig verdi er et eget utfall", () => {
  it("navnet er fast", () => {
    expect(MC_SECEVENTS_ENV).toBe("JARVIS_MC_SECEVENTS");
  });

  it("true = on; usatt, tom og false = off", () => {
    expect(securityEventsFlagState({ JARVIS_MC_SECEVENTS: "true" })).toBe("on");
    expect(securityEventsFlagState({})).toBe("off");
    expect(securityEventsFlagState({ JARVIS_MC_SECEVENTS: undefined })).toBe("off");
    expect(securityEventsFlagState({ JARVIS_MC_SECEVENTS: "" })).toBe("off");
    expect(securityEventsFlagState({ JARVIS_MC_SECEVENTS: "false" })).toBe("off");
  });

  it("ALT annet er invalid (ingen trim, ingen store bokstaver, ingen 1/on/yes): oppstarten skal nektes, aldri stille AV", () => {
    for (const bad of ["TRUE", "True", " true", "true ", "1", "on", "yes", "FALSE", "False", " false", "0", "off", "enabled", "true\n", "\ttrue", "tru", "truee", "trueX", "null", "undefined"]) {
      expect(securityEventsFlagState({ JARVIS_MC_SECEVENTS: bad }), JSON.stringify(bad)).toBe("invalid");
    }
  });

  it("securityEventsEnabled er sann KUN for den eksakte verdien true", () => {
    expect(securityEventsEnabled({ JARVIS_MC_SECEVENTS: "true" })).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "1", "on", " true"]) expect(securityEventsEnabled({ JARVIS_MC_SECEVENTS: v }), String(v)).toBe(false);
  });

  it("feilen ved ugyldig verdi har en fast kode og gjengir aldri verdien", () => {
    const err = new SecurityEventsFlagInvalidError();
    expect(err.code).toBe("security_events_flag_invalid");
    expect(err.message).toContain("security_events_flag_invalid");
    expect(err.name).toBe("SecurityEventsFlagInvalidError");
    expect(err.message).not.toMatch(/TRUE|=\s*\S+ er/);
  });
});

describe("lukkede vokabularer er pinnet (en ny verdi er en bevisst kontraktendring)", () => {
  it("hendelseshandlinger: 20, dotted, unike; plane.flood og plane.ack_undelivered er reservert for recorderen", () => {
    expect(SECURITY_EVENT_ACTIONS).toHaveLength(20);
    expect(new Set(SECURITY_EVENT_ACTIONS).size).toBe(20);
    for (const a of SECURITY_EVENT_ACTIONS) expect(a).toMatch(/^[a-z_]+\.[a-z_]+$/);
    expect([...SECURITY_EVENT_RESERVED_ACTIONS]).toEqual(["plane.flood", "plane.ack_undelivered"]);
    expect(SECURITY_EVENT_ACTIONS).toContain("plane.flood");
    expect(SECURITY_EVENT_ACTIONS).toContain("plane.ack_undelivered");
    // reserverte handlinger er en delmengde av vokabularet og kommer aldri fra en produsent
    for (const reserved of SECURITY_EVENT_RESERVED_ACTIONS) expect(SECURITY_EVENT_ACTIONS as readonly string[]).toContain(reserved);
  });

  it("alle ni rader i hendelsestabellen er dekket av minst én handling", () => {
    const rows: Record<string, readonly string[]> = {
      "gjentatt klasse D-nekt/replay": ["class_d.deny", "class_d.replay"],
      "recovery/ny passkey": ["recovery.request", "passkey.enroll"],
      "break-glass": ["break_glass.start", "break_glass.end"],
      "ny/tilbakekalt enhet": ["device.enroll", "device.revoke"],
      "org-switch/tenant-escape": ["org.switch", "tenant.escape_attempt"],
      "hemmelighets-anomali": ["secret.resolution_anomaly"],
      "finance": ["finance.threshold", "finance.new_payee", "finance.cross_company"],
      "innlogging/step-up": ["auth.login_failed", "auth.step_up_failed"],
      "audit-sjekkpunkt": ["audit.checkpoint_failure"]
    };
    expect(Object.keys(rows)).toHaveLength(9);
    for (const [row, actions] of Object.entries(rows)) for (const a of actions) expect(SECURITY_EVENT_ACTIONS as readonly string[], `${row}: ${a}`).toContain(a);
  });

  it("risiko: low < medium < high < critical, med rangering og maks", () => {
    expect([...SECURITY_RISK_LEVELS]).toEqual(["low", "medium", "high", "critical"]);
    expect(SECURITY_RISK_LEVELS.map(securityRiskRank)).toEqual([0, 1, 2, 3]);
    expect(maxSecurityRisk("low", "high")).toBe("high");
    expect(maxSecurityRisk("critical", "medium")).toBe("critical");
    expect(maxSecurityRisk("medium", "medium")).toBe("medium");
    expect(maxSecurityRisk("high", "critical")).toBe("critical");
  });

  it("reason (31), source (12), aktørtyper (3), rate-limit-klasser (6), intensjoner (9), regler (16), tilstander (3), årsakskoder (8)", () => {
    expect(SECURITY_EVENT_REASONS).toHaveLength(31);
    expect(new Set(SECURITY_EVENT_REASONS).size).toBe(31);
    expect(SECURITY_EVENT_REASONS).toContain("other");
    expect(SECURITY_EVENT_SOURCES).toHaveLength(12);
    expect(new Set(SECURITY_EVENT_SOURCES).size).toBe(12);
    expect([...SECURITY_ACTOR_KINDS]).toEqual(["person", "system", "service"]);
    expect([...SECURITY_RATE_LIMIT_CLASSES]).toEqual(["class_d", "connection_creation", "org_switch", "passkey_enrollment", "recovery", "secret_sensitive"]); // alfabetisk
    expect([...MINIMUM_RESPONSE_INTENTS]).toEqual(["rate_limit", "notify_owner", "notify_security_channel", "pause_class_d", "preserve_evidence", "elevate_risk", "session_review", "deny_scope_mismatch", "health_alert"]);
    expect(SECURITY_RULE_IDS).toHaveLength(16);
    expect(new Set(SECURITY_RULE_IDS).size).toBe(16);
    expect(SECURITY_RULE_IDS).toContain("alert_storm");
    expect([...SECURITY_ALERT_TRIAGE_ACTOR_KINDS]).toEqual(["person"]);
    expect([...SECURITY_ALERT_STATES]).toEqual(["open", "acknowledged", "resolved"]);
    expect(SECURITY_ALERT_REASON_CODES).toHaveLength(8);
  });

  it("hver verdi i hvert vokabular godtas av sitt skjema, og en fremmed verdi avvises", () => {
    const cases: Array<[string, readonly string[], { safeParse(v: unknown): { success: boolean } }]> = [
      ["action", SECURITY_EVENT_ACTIONS, SecurityEventActionSchema],
      ["risk", SECURITY_RISK_LEVELS, SecurityRiskSchema],
      ["reason", SECURITY_EVENT_REASONS, SecurityEventReasonSchema],
      ["source", SECURITY_EVENT_SOURCES, SecurityEventSourceSchema],
      ["actor_kind", SECURITY_ACTOR_KINDS, SecurityActorKindSchema],
      ["rate_limit_class", SECURITY_RATE_LIMIT_CLASSES, SecurityRateLimitClassSchema],
      ["intent", MINIMUM_RESPONSE_INTENTS, MinimumResponseIntentSchema],
      ["rule_id", SECURITY_RULE_IDS, SecurityRuleIdSchema],
      ["alert_state", SECURITY_ALERT_STATES, SecurityAlertStateSchema],
      ["alert_reason", SECURITY_ALERT_REASON_CODES, SecurityAlertReasonCodeSchema]
    ];
    for (const [name, values, schema] of cases) {
      for (const v of values) expect(schema.safeParse(v).success, `${name}:${v}`).toBe(true);
      for (const bad of ["", "unknown", "OTHER", " other", "other ", null, undefined, 1]) expect(schema.safeParse(bad).success, `${name}:${String(bad)}`).toBe(false);
    }
  });

  it("hver handling, hver reason og hver source godtas i en FULL hendelse (ikke bare i enum-skjemaet)", () => {
    for (const action of SECURITY_EVENT_ACTIONS) expect(SecurityEventSchema.safeParse({ ...EVENT, action }).success, action).toBe(true);
    for (const reason of SECURITY_EVENT_REASONS) expect(SecurityEventSchema.safeParse({ ...EVENT, reason }).success, reason).toBe(true);
    for (const source of SECURITY_EVENT_SOURCES) expect(SecurityEventSchema.safeParse({ ...EVENT, source }).success, source).toBe(true);
    for (const risk of SECURITY_RISK_LEVELS) expect(SecurityEventSchema.safeParse({ ...EVENT, risk }).success, risk).toBe(true);
    for (const kind of SECURITY_ACTOR_KINDS) expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { kind, ref: "x-1" } }).success, kind).toBe(true);
  });

  it("varslingsintensjonene er nøyaktig de to notify-intensjonene", () => {
    expect([...NOTIFICATION_INTENTS]).toEqual(["notify_owner", "notify_security_channel"]);
    expect(intentsRequireNotification(["rate_limit", "pause_class_d"])).toBe(false);
    expect(intentsRequireNotification(["rate_limit", "notify_owner"])).toBe(true);
    expect(intentsRequireNotification(["notify_security_channel"])).toBe(true);
    expect(intentsRequireNotification([])).toBe(false);
  });
});

describe("SecurityEvent: strict, ingen fritekst, ingen navn", () => {
  it("godtar en full hendelse og en minimal (uten device_ref og detail)", () => {
    expect(SecurityEventSchema.parse(EVENT)).toEqual(EVENT);
    const { device_ref: _d, detail: _x, ...minimal } = EVENT;
    void _d;
    void _x;
    expect(SecurityEventSchema.parse(minimal)).toEqual(minimal);
  });

  it("versjonert: kun schema_version 1", () => {
    expect(SECURITY_EVENT_SCHEMA_VERSION).toBe(1);
    for (const v of [0, 2, "1", null, undefined]) expect(SecurityEventSchema.safeParse({ ...EVENT, schema_version: v }).success, String(v)).toBe(false);
  });

  it("ukjente felt avvises på alle nivåer (.strict()): meldingstekst, navn, e-post, nyttelast", () => {
    for (const key of ["message", "text", "name", "display_name", "email", "payload", "description", "note", "tenant_id", "person_id", "device_id", "ip"]) {
      expect(SecurityEventSchema.safeParse({ ...EVENT, [key]: "x" }).success, `topp:${key}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { ...EVENT.actor, [key]: "x" } }).success, `actor:${key}`).toBe(false);
      // `tenant_id` er et ekte felt i org-scope (overstyring med en gyldig verdi er lovlig): plattform-scope under er stedet der den ikke er tillatt.
      if (key !== "tenant_id") expect(SecurityEventSchema.safeParse({ ...EVENT, scope: { ...EVENT.scope, [key]: "x" } }).success, `scope:${key}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, scope: { kind: "platform", [key]: "x" } }).success, `platform-scope:${key}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, detail: { ...EVENT.detail, [key]: "x" } }).success, `detail:${key}`).toBe(false);
    }
    expect(Object.keys(SecurityEventSchema.shape).sort()).toEqual(["action", "actor", "correlation_id", "detail", "device_ref", "event_id", "occurred_at", "reason", "risk", "schema_version", "scope", "source"]);
  });

  it("mangler et påkrevd felt: avvist (alle unntatt device_ref og detail er påkrevd)", () => {
    for (const key of ["schema_version", "event_id", "scope", "actor", "action", "risk", "reason", "source", "occurred_at", "correlation_id"]) {
      const { [key as keyof SecurityEvent]: _removed, ...rest } = EVENT;
      void _removed;
      expect(SecurityEventSchema.safeParse(rest).success, key).toBe(false);
    }
  });

  it("fritekst i et lukket felt avvises (reason, source, action, risk er aldri en streng med innhold)", () => {
    for (const field of ["reason", "source", "action", "risk"] as const) {
      for (const text of ["Brukeren ble nektet fordi noe skjedde", "ghp_" + "a".repeat(30), "<script>", "reason: x"]) {
        expect(SecurityEventSchema.safeParse({ ...EVENT, [field]: text }).success, `${field}:${text.slice(0, 12)}`).toBe(false);
      }
    }
  });

  it("event_id må være en liten-bokstav UUID", () => {
    for (const ok of ["11111111-1111-4111-8111-111111111111", "abcdefab-cdef-4abc-8def-abcdefabcdef", "00000000-0000-0000-0000-000000000000"]) expect(SecurityEventSchema.safeParse({ ...EVENT, event_id: ok }).success, ok).toBe(true);
    for (const bad of ["", "not-a-uuid", "11111111-1111-4111-8111-11111111111", "11111111-1111-4111-8111-1111111111111", "11111111-1111-4111-8111-11111111111G", "11111111-1111-4111-8111-11111111111A", "{11111111-1111-4111-8111-111111111111}", " 11111111-1111-4111-8111-111111111111"]) {
      expect(SecurityEventSchema.safeParse({ ...EVENT, event_id: bad }).success, bad).toBe(false);
    }
  });

  it("referanser (aktør, enhet, tenant, mål): kun trygge tegn, maks 100, aldri e-post/navn med mellomrom/sti/URL", () => {
    expect(SECURITY_REF_PATTERN.test("a")).toBe(true);
    expect(SECURITY_REF_PATTERN.test("A".repeat(100))).toBe(true);
    expect(SECURITY_REF_PATTERN.test("A".repeat(101))).toBe(false);
    for (const bad of ["", " p", "p ", "Given Family", "person@example.test", "p/q", "p\\q", "-p", "_p", ".p", "p=1", "p;q", "p\nq", "p\u0000q", "https://x.test", "p,q", "p'q", 'p"q', "p*", "p<", "æøå"]) {
      expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { kind: "person", ref: bad } }).success, `actor:${JSON.stringify(bad)}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, device_ref: bad }).success, `device:${JSON.stringify(bad)}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, scope: { kind: "org", tenant_id: bad } }).success, `tenant:${JSON.stringify(bad)}`).toBe(false);
    }
    for (const ok of ["p-0001", "tenant.a:b", "9f8e7d6c-1111-4222-8333-444455556666", "service_x"]) {
      expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { kind: "service", ref: ok } }).success, ok).toBe(true);
    }
  });

  it("kjørelengde-regelen (A-L4): ingen rekke på 25+ bokstaver/sifre i en referanse, unntatt en HEL 32-hex-sporings-id; gjelder aktør, enhet, korrelasjon og målreferanse (ikke tenant-id)", () => {
    expect(SECURITY_OPAQUE_RUN_PATTERN.source).toBe("[A-Za-z0-9]{25,}");
    const hex32 = "0af7651916cd43dd8448eb211c80319c";
    const ok = ["a1".repeat(12), hex32, "p-" + "a".repeat(24), "corr-1", "tenant.v2:build-20260101", "11111111-1111-4111-8111-111111111111"];
    const bad = [
      "a1".repeat(12) + "b", // 25
      ["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join(""), // 64 hex (SHA-256), bygget ved kjøring
      "Xk3j9Qw2LmN8pRt5VyB7cDe1FgH4iJoKaS6uZ0xWnMq", // 43 tegn base64url uten skilletegn
      "correcthorsebatterystaplecorrecthorse", // passfrase uten skilletegn
      "g".repeat(32), // 32 tegn som ikke er hex
      hex32.toUpperCase(), // store bokstaver: ikke unntaket
      `p-${hex32}`, // unntaket gjelder kun en HEL streng
      hex32 + "0" // 33 hex
    ];
    for (const v of ok) {
      expect(securityRefRunLengthOk(v), v).toBe(true);
      expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { kind: "service", ref: v } }).success, `actor ${v}`).toBe(true);
      expect(SecurityEventSchema.safeParse({ ...EVENT, device_ref: v }).success, `device ${v}`).toBe(true);
      expect(SecurityEventSchema.safeParse({ ...EVENT, correlation_id: v }).success, `corr ${v}`).toBe(true);
      expect(SecurityEventDetailSchema.safeParse({ target_ref: v }).success, `target ${v}`).toBe(true);
    }
    for (const v of bad) {
      expect(securityRefRunLengthOk(v), v).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, actor: { kind: "service", ref: v } }).success, `actor ${v}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, device_ref: v }).success, `device ${v}`).toBe(false);
      expect(SecurityEventSchema.safeParse({ ...EVENT, correlation_id: v }).success, `corr ${v}`).toBe(false);
      expect(SecurityEventDetailSchema.safeParse({ target_ref: v }).success, `target ${v}`).toBe(false);
    }
    // tenant-id er en eksisterende nøkkel i `tenants`, ikke en fri referanse: kjørelengde-regelen gjelder ikke der (grensen er formen og lengden)
    expect(SecurityEventSchema.safeParse({ ...EVENT, scope: { kind: "org", tenant_id: "t".repeat(40) } }).success).toBe(true);
  });

  it("stempler på et varsel: kun en person kan anerkjenne eller løse (service og system avvises), og referansen følger kjørelengde-regelen", () => {
    const ack = { ...ALERT, state: "acknowledged" as const, acknowledged: STAMP };
    expect(SecurityAlertSchema.safeParse(ack).success).toBe(true);
    for (const kind of ["service", "system"]) expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { ...STAMP, by: { kind, ref: "svc-1" } } }).success, kind).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { ...STAMP, by: { kind: "person", ref: "a".repeat(40) } } }).success).toBe(false);
    const res = { ...ack, state: "resolved" as const, resolved: { ...STAMP, reason_code: "mitigated" as const } };
    expect(SecurityAlertSchema.safeParse(res).success).toBe(true);
    expect(SecurityAlertSchema.safeParse({ ...res, resolved: { ...res.resolved, by: { kind: "service", ref: "svc-1" } } }).success).toBe(false);
  });

  it("korrelasjons-id: påkrevd, inntil 128 tegn, trygge tegn (32-tegns sporings-id og UUID passer)", () => {
    expect(SECURITY_CORRELATION_PATTERN.test("a".repeat(128))).toBe(true);
    expect(SECURITY_CORRELATION_PATTERN.test("a".repeat(129))).toBe(false);
    for (const ok of ["0af7651916cd43dd8448eb211c80319c", "11111111-1111-4111-8111-111111111111", "task:abc.1"]) expect(SecurityEventSchema.safeParse({ ...EVENT, correlation_id: ok }).success, ok).toBe(true);
    for (const bad of ["", "has space", "a@b", "x/y", "tab\t", "æ"]) expect(SecurityEventSchema.safeParse({ ...EVENT, correlation_id: bad }).success, JSON.stringify(bad)).toBe(false);
    expect(SecurityEventSchema.safeParse({ ...EVENT, correlation_id: undefined }).success).toBe(false);
  });

  it("occurred_at: kanonisk UTC med millisekunder; alt annet avvises", () => {
    for (const ok of ["2026-12-03T06:00:00.000Z", "2026-02-28T23:59:59.999Z", "2024-02-29T00:00:00.000Z", "1970-01-01T00:00:00.000Z"]) expect(SecurityInstantSchema.safeParse(ok).success, ok).toBe(true);
    for (const bad of [
      "2026-12-03T06:00:00Z", "2026-12-03T06:00:00.0Z", "2026-12-03T06:00:00.00Z", "2026-12-03T06:00:00.000+00:00", "2026-12-03T06:00:00.000+01:00", "2026-12-03 06:00:00.000Z", "2026-12-03T06:00:00.000",
      "2026-13-03T06:00:00.000Z", "2026-02-30T06:00:00.000Z", "2026-12-03T25:00:00.000Z", "2026-12-03T06:60:00.000Z", "2023-02-29T00:00:00.000Z", "2026-12-03T06:00:00.0000Z", "", "now", "1764741600000", " 2026-12-03T06:00:00.000Z"
    ]) {
      expect(SecurityInstantSchema.safeParse(bad).success, bad).toBe(false);
    }
    expect(SecurityEventSchema.safeParse({ ...EVENT, occurred_at: new Date("2026-12-03T06:00:00.000Z") }).success).toBe(false);
    // leksikografisk orden = kronologisk orden (motoren sammenligner millisekund-nøyaktig)
    expect("2026-12-03T06:00:00.000Z" < "2026-12-03T06:00:00.001Z").toBe(true);
  });
});

describe("scope: org med tenant-id, eller plattform uten", () => {
  it("godtar begge former", () => {
    expect(SecurityEventScopeSchema.parse({ kind: "org", tenant_id: "t-1" })).toEqual({ kind: "org", tenant_id: "t-1" });
    expect(SecurityEventScopeSchema.parse({ kind: "platform" })).toEqual({ kind: "platform" });
  });
  it("org uten tenant og platform MED tenant avvises; ukjent kind avvises", () => {
    for (const bad of [{ kind: "org" }, { kind: "org", tenant_id: "" }, { kind: "platform", tenant_id: "t-1" }, { kind: "global" }, { kind: "tenant", tenant_id: "t" }, {}, null, "org", { tenant_id: "t-1" }]) {
      expect(SecurityEventScopeSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("detail: lukkede nøkler, avgrensede verdier, aldri fritekst", () => {
  it("godtar hver tillatt nøkkel med en gyldig verdi", () => {
    const full = { attempts: 5, window_seconds: 600, limit_class: "class_d", channel: "web", target_kind: "device", target_ref: "d-1", suppressed_count: 12, amount_minor: 150_000, currency: "NOK", device_kind: "phone" };
    expect(SecurityEventDetailSchema.parse(full)).toEqual(full);
    expect(SecurityEventDetailSchema.parse({})).toEqual({});
    for (const c of SECURITY_DETAIL_CHANNELS) expect(SecurityEventDetailSchema.safeParse({ channel: c }).success, c).toBe(true);
    for (const t of SECURITY_DETAIL_TARGET_KINDS) expect(SecurityEventDetailSchema.safeParse({ target_kind: t }).success, t).toBe(true);
    for (const c of SECURITY_RATE_LIMIT_CLASSES) expect(SecurityEventDetailSchema.safeParse({ limit_class: c }).success, c).toBe(true);
  });

  it("nøkkelmengden er lukket (10 nøkler)", () => {
    expect(Object.keys(SecurityEventDetailSchema.shape).sort()).toEqual(["amount_minor", "attempts", "channel", "currency", "device_kind", "limit_class", "suppressed_count", "target_kind", "target_ref", "window_seconds"]);
  });

  it("verdigrensene er harde (tall utenfor område, fritekst, feil type)", () => {
    const bad: Array<Record<string, unknown>> = [
      { attempts: 0 }, { attempts: 1_000_001 }, { attempts: 1.5 }, { attempts: "3" }, { attempts: -1 }, { attempts: Number.NaN }, { attempts: Infinity },
      { window_seconds: 0 }, { window_seconds: 604_801 },
      { limit_class: "other" }, { channel: "carrier_pigeon" }, { channel: "Web" }, { target_kind: "everything" }, { target_ref: "has space" }, { target_ref: "a@b" },
      { suppressed_count: 0 }, { suppressed_count: 1_000_000_001 },
      { amount_minor: -1 }, { amount_minor: Number.MAX_SAFE_INTEGER + 1 }, { amount_minor: 1.5 }, { amount_minor: "100" },
      { currency: "nok" }, { currency: "NOKK" }, { currency: "NO" }, { currency: "N0K" }, { currency: "" },
      { device_kind: "Phone" }, { device_kind: "9phone" }, { device_kind: "phone number" }, { device_kind: "a".repeat(31) }
    ];
    for (const d of bad) expect(SecurityEventDetailSchema.safeParse(d).success, JSON.stringify(d)).toBe(false);
    expect(SecurityEventDetailSchema.safeParse({ amount_minor: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(SecurityEventDetailSchema.safeParse({ attempts: 1_000_000 }).success).toBe(true);
    expect(SecurityEventDetailSchema.safeParse({ window_seconds: 604_800 }).success).toBe(true);
  });

  it("ingen fritekstnøkkel finnes (message, text, reason_text, error, stack, url, email, phone, name)", () => {
    for (const key of ["message", "text", "reason_text", "error", "stack", "url", "email", "phone", "name", "note", "comment", "body", "token", "secret", "password"]) {
      expect(SecurityEventDetailSchema.safeParse({ [key]: "x" }).success, key).toBe(false);
    }
  });
});

describe("SecurityAlert: tilstandsstempler, intensjoner og vindu", () => {
  it("godtar open uten stempler, acknowledged med ack-stempel, resolved med begge", () => {
    expect(SecurityAlertSchema.parse(ALERT)).toEqual(ALERT);
    const ack = { ...ALERT, state: "acknowledged" as const, acknowledged: STAMP };
    expect(SecurityAlertSchema.parse(ack)).toEqual(ack);
    const res = { ...ack, state: "resolved" as const, resolved: { ...STAMP, reason_code: "mitigated" as const } };
    expect(SecurityAlertSchema.parse(res)).toEqual(res);
  });

  it("stempler som ikke stemmer med tilstanden avvises (open med ack, acknowledged uten ack, resolved uten ack, acknowledged med resolved)", () => {
    expect(SecurityAlertSchema.safeParse({ ...ALERT, acknowledged: STAMP }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, resolved: STAMP }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, state: "acknowledged" }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, state: "resolved", resolved: STAMP }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, state: "resolved", acknowledged: STAMP }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, state: "acknowledged", acknowledged: STAMP, resolved: STAMP }).success).toBe(false);
  });

  it("acknowledged og resolved krever aktør OG årsakskode (begge påkrevd i stempelet)", () => {
    const ack = { ...ALERT, state: "acknowledged" as const };
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { at: STAMP.at, by: STAMP.by } }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { at: STAMP.at, reason_code: STAMP.reason_code } }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { by: STAMP.by, reason_code: STAMP.reason_code } }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { ...STAMP, reason_code: "because I said so" } }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ack, acknowledged: { ...STAMP, note: "x" } }).success).toBe(false);
  });

  it("minimum_response: 1-9 unike intensjoner", () => {
    expect(SecurityAlertSchema.safeParse({ ...ALERT, minimum_response: [] }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, minimum_response: ["rate_limit", "rate_limit"] }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, minimum_response: ["rate_limit", "do_anything"] }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, minimum_response: [...MINIMUM_RESPONSE_INTENTS] }).success).toBe(true);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, minimum_response: [...MINIMUM_RESPONSE_INTENTS, "rate_limit"] }).success).toBe(false);
  });

  it("window: start <= end; count >= 1; ukjente felt avvises", () => {
    expect(SecurityAlertSchema.safeParse({ ...ALERT, window: { start: "2026-12-03T06:05:00.000Z", end: "2026-12-03T06:00:00.000Z" } }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, window: { start: "2026-12-03T06:05:00.000Z", end: "2026-12-03T06:05:00.000Z" } }).success).toBe(true);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, count: 0 }).success).toBe(false);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, count: 1.5 }).success).toBe(false);
    for (const key of ["message", "title", "tenant_id", "assignee", "notes"]) expect(SecurityAlertSchema.safeParse({ ...ALERT, [key]: "x" }).success, key).toBe(false);
  });

  it("hver regel, hver tilstand og hver alvorsgrad godtas i et fullt varsel", () => {
    for (const rule_id of SECURITY_RULE_IDS) expect(SecurityAlertSchema.safeParse({ ...ALERT, rule_id }).success, rule_id).toBe(true);
    for (const severity of SECURITY_RISK_LEVELS) expect(SecurityAlertSchema.safeParse({ ...ALERT, severity }).success, severity).toBe(true);
    for (const reason of SECURITY_ALERT_REASON_CODES) expect(SecurityAlertSchema.safeParse({ ...ALERT, state: "acknowledged", acknowledged: { ...STAMP, reason_code: reason } }).success, reason).toBe(true);
    expect(SecurityAlertSchema.safeParse({ ...ALERT, scope: { kind: "platform" } }).success).toBe(true);
  });

  it("tilstandsmaskinen er lineær: open til acknowledged til resolved, ingen annen kant", () => {
    expect(SECURITY_ALERT_TRANSITIONS).toEqual([["open", "acknowledged"], ["acknowledged", "resolved"]]);
    const all = SECURITY_ALERT_STATES;
    for (const from of all) for (const to of all) {
      const expected = (from === "open" && to === "acknowledged") || (from === "acknowledged" && to === "resolved");
      expect(canTransitionSecurityAlert(from, to), `${from}->${to}`).toBe(expected);
    }
  });
});

describe("klientsikre projeksjoner: ingen interne id-er", () => {
  it("hendelsesprojeksjonen har kun lukkede verdier og tidspunkt (ingen id, referanse, korrelasjon eller detalj)", () => {
    const view = securityEventClientView(EVENT);
    expect(Object.keys(view).sort()).toEqual(["action", "occurred_at", "reason", "risk", "scope_kind", "source"]);
    expect(SecurityEventClientViewSchema.safeParse(view).success).toBe(true);
    const json = JSON.stringify(view);
    for (const secret of [EVENT.event_id, "t-org-a", "p-0001", "d-0001", "corr-0001", "attempts"]) expect(json, secret).not.toContain(secret);
    expect(securityEventClientView({ ...EVENT, scope: { kind: "platform" } }).scope_kind).toBe("platform");
  });

  it("varselsprojeksjonen gir håndtaket alert_ref, men aldri tenant, første hendelse eller aktørreferanse", () => {
    const ack: SecurityAlert = { ...ALERT, state: "acknowledged", acknowledged: STAMP };
    const view = securityAlertClientView(ack);
    expect(view.alert_ref).toBe(ALERT.alert_id);
    expect(Object.keys(view).sort()).toEqual(["acknowledged", "alert_ref", "count", "created_at", "minimum_response", "rule_id", "scope_kind", "severity", "state", "updated_at", "window"]);
    expect(SecurityAlertClientViewSchema.safeParse(view).success).toBe(true);
    const json = JSON.stringify(view);
    for (const secret of [ALERT.first_event_id, "t-org-a", "p-0002", "by", "first_event_id", "tenant_id"]) expect(json, secret).not.toContain(secret);
    expect(view.acknowledged).toEqual({ at: STAMP.at, reason_code: "under_investigation" });
    const open = securityAlertClientView(ALERT);
    expect("acknowledged" in open).toBe(false);
    expect("resolved" in open).toBe(false);
    const resolved = securityAlertClientView({ ...ack, state: "resolved", resolved: { ...STAMP, reason_code: "mitigated" } });
    expect(resolved.resolved).toEqual({ at: STAMP.at, reason_code: "mitigated" });
  });

  it("projeksjonene er uavhengige kopier (en endring av kopien rører ikke originalen)", () => {
    const view = securityAlertClientView(ALERT);
    view.minimum_response.push("health_alert");
    expect(ALERT.minimum_response).toEqual(["rate_limit", "notify_owner"]);
    view.window.start = "2000-01-01T00:00:00.000Z";
    expect(ALERT.window.start).toBe("2026-12-03T06:00:00.000Z");
  });

  it("klientskjemaene er .strict() (et ekstra felt, f.eks. tenant_id, avvises)", () => {
    expect(SecurityEventClientViewSchema.safeParse({ ...securityEventClientView(EVENT), tenant_id: "t" }).success).toBe(false);
    expect(SecurityAlertClientViewSchema.safeParse({ ...securityAlertClientView(ALERT), first_event_id: ALERT.first_event_id }).success).toBe(false);
  });
});
