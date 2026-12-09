import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECURITY_EVENT_ACTIONS, SECURITY_EVENT_RESERVED_ACTIONS, type MinimumResponseIntent, type SecurityEvent } from "@jarvis/contracts";
import {
  NoopSecurityEventRecorder, SecurityAlertTransitionError, SecurityEventRecorder, SecurityEventRejectedError, SecurityEventStoreError, SecurityEventsDisabledError, createSecurityEventRecorder, withTenantTransaction,
  type SecurityAlertCandidate
} from "@jarvis/core";
import { upsertSecurityAlert } from "../src/security-events/alerts.ts";
import { FakeSink, UNSAFE_VENDOR_MARKER, createMc13aRig, summary } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a K5 (mot ekte Postgres 16, runtime-rollen): recorderen som helhet. Bevist her: validering og fail-safe (kaster med kode, aldri verdi), tenant-transaksjon (hendelse og varsel committes sammen), terskelkryssing gir NØYAKTIG ÉN varsel
 * også med samtidige skrivere, idempotens, flomvern med reserve for kritiske hendelser, plattform-scope i systemtenanten, levering ETTER commit med utboks-spor og `health_alert` ved kanalfeil, den vaktede acknowledge/resolve (med autoritet),
 * og fail-closed for en rad med ukjent handling. Ingen ekte kanal: sinken er en fake. Leveringsmodellen (lease, pause, høy alvor gis aldri opp) har egen testfil (`wpmc13a-delivery`), og autoritet, binding og duplikatsti (`wpmc13a-authority`).
 */
const rig = createMc13aRig("mc13a-rec", "9000");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, evt, make, rows, count, recorded, uuid } = rig;
const recovery = (t: string): SecurityEvent => evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "high" });

describe("A: grunnflyt - validering, lagring, regler og intensjoner", () => {
  it("en hendelse under terskelen lagres uten varsel og gir ingen intensjoner", async () => {
    const t = await freshTenant();
    const res = recorded(await make().record(evt(t)));
    expect(res.status).toBe("recorded");
    expect(res.alerts).toEqual([]);
    expect(res.intents).toEqual([]);
    expect(res.delivery).toEqual(summary());
    expect(await count("security_events", t)).toBe(1);
    expect(await count("security_alerts", t)).toBe(0);
  });

  it("en enkelthendelsesregel (gjenoppretting) lager et kritisk varsel i samme transaksjon, returnerer intensjonene og leverer ETTER commit", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    let seenInDbAtDelivery = -1;
    sink.onDeliver = async () => {
      seenInDbAtDelivery = await count("security_alerts", t); // sinken ser varselet allerede committet (levering etter commit)
    };
    const event = recovery(t);
    const res = recorded(await make(sink).record(event));
    expect(res.status).toBe("recorded");
    expect(res.alerts).toHaveLength(1);
    expect(res.alerts[0]).toMatchObject({ rule_id: "recovery_or_passkey", severity: "critical", state: "open", count: 1, created: true, escalated: false });
    expect(res.intents).toEqual(["notify_security_channel", "elevate_risk"]);
    expect(res.delivery).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(seenInDbAtDelivery).toBe(1);
    expect(sink.calls).toHaveLength(1);
    expect(sink.calls[0]).toMatchObject({ rule_id: "recovery_or_passkey", severity: "critical", scope: { kind: "org", tenant_id: t }, correlation_id: event.correlation_id });
    const [alert] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error, notify_required, notify_lease_until FROM security_alerts WHERE tenant_id = $1", [t]);
    expect(alert).toEqual({ notified: true, notify_attempts: 1, notify_last_error: null, notify_required: true, notify_lease_until: null });
  });

  it("terskelen: 3 klasse D-nekt innen vinduet gir ÉTT varsel; den fjerde utvider det (samme varsel, count 4) og gir fortsatt intensjonene", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    const r1 = recorded(await rec.record(evt(t)));
    const r2 = recorded(await rec.record(evt(t, { action: "class_d.replay", reason: "nonce_replayed" })));
    expect(r1.alerts).toEqual([]);
    expect(r2.alerts).toEqual([]);
    const r3 = recorded(await rec.record(evt(t)));
    expect(r3.alerts).toHaveLength(1);
    expect(r3.alerts[0]).toMatchObject({ rule_id: "class_d_repeated_deny", severity: "high", count: 3, created: true });
    expect(r3.intents).toEqual(["rate_limit", "notify_owner", "notify_security_channel", "preserve_evidence"]);
    const r4 = recorded(await rec.record(evt(t)));
    expect(r4.alerts).toHaveLength(1);
    expect(r4.alerts[0]).toMatchObject({ count: 4, created: false, escalated: false });
    expect(r4.alerts[0]!.alert_id).toBe(r3.alerts[0]!.alert_id);
    expect(r4.intents).toEqual(r3.intents); // responsen gjelder fortsatt for hver ny forekomst
    expect(r4.delivery.attempted).toBe(0); // allerede levert: ingen ny melding
    expect(await count("security_alerts", t)).toBe(1);
    expect(await count("security_events", t)).toBe(4);
  });

  it("alvor kan løftes av en høyere risiko i vinduet, og intensjoner utvides (aldri ned) når en annen hendelse bidrar", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    for (let i = 0; i < 3; i += 1) await rec.record(evt(t, { risk: "low" }));
    const [before] = await rows("SELECT severity FROM security_alerts WHERE tenant_id = $1", [t]);
    expect(before!["severity"]).toBe("high");
    const r = recorded(await rec.record(evt(t, { risk: "critical" })));
    expect(r.alerts[0]).toMatchObject({ severity: "critical", escalated: true, created: false });
    const r2 = recorded(await rec.record(evt(t, { risk: "low" })));
    expect(r2.alerts[0]!.severity).toBe("critical"); // en lavere risiko senker aldri
  });

  it("flere regler for samme hendelse: tre innrullinger gir tre enhets-varsler og ett innrullingsflom-varsel, og pause_class_d kommer fra flommen", async () => {
    const t = await freshTenant();
    await rig.safeBucket(3_600_000, 10_000);
    const rec = make();
    await rec.record(evt(t, { action: "device.enroll", reason: "device_new", source: "device_authority" }));
    await rec.record(evt(t, { action: "device.enroll", reason: "device_new", source: "device_authority" }));
    const r = recorded(await rec.record(evt(t, { action: "device.enroll", reason: "device_new", source: "device_authority" })));
    expect(r.alerts.map((a) => a.rule_id).sort()).toEqual(["device_change", "device_enrollment_burst"]);
    expect(r.intents).toContain("pause_class_d");
    expect(await count("security_alerts", t, "rule_id = 'device_change'")).toBe(3);
    expect(await count("security_alerts", t, "rule_id = 'device_enrollment_burst'")).toBe(1);
  });

  it("vinduet er det regelmotoren sier: hendelser eldre enn vinduet teller ikke, men eldre hendelser (utenfor 10 minutter) lagres likevel", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    // en hendelse som ER eldre enn vinduet og er lagret for lenge siden (lagringstiden er også gammel) teller ikke: bakdaterte hendelser regnes på effektiv tid (se `wpmc13a-backdate`), så her bruker vi hendelser som er gamle på BEGGE tidsaksene
    const admin = rig.db.adminPool;
    await admin.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
    try {
      for (let i = 0; i < 2; i += 1) {
        await admin.query(
          `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
           VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'policy_denied', 'policy_gateway', 'person', 'p-1', 'c-old', now() - interval '11 minutes', now() - interval '11 minutes')`, [t, uuid()]);
      }
    } finally {
      await admin.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
    }
    const r = recorded(await rec.record(evt(t)));
    expect(r.alerts).toEqual([]);
    expect(await count("security_events", t)).toBe(3);
    await rec.record(evt(t));
    const r5 = recorded(await rec.record(evt(t)));
    expect(r5.alerts).toHaveLength(1);
    expect(r5.alerts[0]!.count).toBe(3); // kun de tre innenfor vinduet
  });

  it("en bakdatert hendelse som ankommer sist (utenfor rekkefølge) teller på riktig sted i vinduet", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    await rec.record(evt(t));
    await rec.record(evt(t));
    const r = recorded(await rec.record(evt(t, { occurred_at: new Date(Date.now() - 4 * 60_000).toISOString() })));
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]!.count).toBe(3);
  });

  it("hver handling i kontrakten kan lagres (ingen handling er stengt ute av lager, regel eller recorder), unntatt de reserverte plan-handlingene", async () => {
    const t = await freshTenant();
    const rec = make();
    const producerActions = SECURITY_EVENT_ACTIONS.filter((a) => !SECURITY_EVENT_RESERVED_ACTIONS.includes(a));
    for (const action of producerActions) {
      const res = recorded(await rec.record(evt(t, { action, actor: { kind: "person", ref: `p-${action.replace(/[^a-z]/g, "")}` } })));
      expect(["recorded"], action).toContain(res.status);
    }
    expect(await count("security_events", t)).toBe(producerActions.length);
  });
});

describe("B: fail-safe - ingen stille drop, kun koder (aldri verdier)", () => {
  it("en ugyldig hendelse kaster invalid_event og lagrer ingenting; feilen siterer ikke verdien", async () => {
    const t = await freshTenant();
    const rec = make();
    const bad = { ...evt(t), reason: "SECRET-FRITEKST-som-ikke-skal-vises" };
    const err = await rec.record(bad).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecurityEventRejectedError);
    expect((err as SecurityEventRejectedError).code).toBe("invalid_event");
    expect((err as Error).message).toBe("security_event_rejected:invalid_event");
    expect(String((err as Error).message)).not.toContain("SECRET");
    for (const garbage of [null, undefined, 5, "x", [], {}]) await expect(rec.record(garbage)).rejects.toBeInstanceOf(SecurityEventRejectedError);
    expect(await count("security_events", t)).toBe(0);
  });

  it("en hemmelighet i et felt avvises (secret_detected), lagres aldri (heller ikke redigert) og gjengis aldri i feilen", async () => {
    const t = await freshTenant();
    const token = ["ghp", "_", "A1b2C3d4E5".repeat(4)].join("");
    const rec = make();
    const err = await rec.record(evt(t, { actor: { kind: "person", ref: token } })).catch((e: unknown) => e);
    // en token-lignende referanse stoppes allerede av kjørelengde-regelen i kontrakten (invalid_event); den ENE skanneren fanger resten (secret_detected)
    expect(["invalid_event", "secret_detected"]).toContain((err as SecurityEventRejectedError).code);
    expect(String((err as Error).message)).not.toContain("ghp");
    await expect(rec.record(evt(t, { correlation_id: token }))).rejects.toBeInstanceOf(SecurityEventRejectedError);
    await expect(rec.record(evt(t, { detail: { target_ref: token } }))).rejects.toBeInstanceOf(SecurityEventRejectedError);
    await expect(rec.record(evt(t, { device_ref: token }))).rejects.toBeInstanceOf(SecurityEventRejectedError);
    expect(await count("security_events", t)).toBe(0);
    expect((await rows("SELECT count(*)::int AS c FROM security_events WHERE actor_ref LIKE 'ghp%' OR correlation_id LIKE 'ghp%'"))[0]!["c"]).toBe(0);
  });

  it("reservert handling (plane.flood, plane.ack_undelivered), urimelig tidspunkt og plattform uten systemtenant avvises med egen kode", async () => {
    const t = await freshTenant();
    const rec = make();
    await expect(rec.record(evt(t, { action: "plane.flood", source: "security_event_plane" }))).rejects.toMatchObject({ code: "reserved_action" });
    await expect(rec.record(evt(t, { action: "plane.ack_undelivered", source: "security_event_plane" }))).rejects.toMatchObject({ code: "reserved_action" });
    await expect(rec.record(evt(t, { occurred_at: new Date(Date.now() + 6 * 60_000).toISOString() }))).rejects.toMatchObject({ code: "occurred_at_out_of_range" });
    await expect(rec.record(evt(t, { occurred_at: new Date(Date.now() - 8 * 24 * 3_600_000).toISOString() }))).rejects.toMatchObject({ code: "occurred_at_out_of_range" });
    // innenfor grensene lagres de
    expect(recorded(await rec.record(evt(t, { occurred_at: new Date(Date.now() + 4 * 60_000).toISOString() }))).status).toBe("recorded");
    expect(recorded(await rec.record(evt(t, { occurred_at: new Date(Date.now() - 6 * 24 * 3_600_000).toISOString() }))).status).toBe("recorded");
    const noPlatform = make(new FakeSink(), { platformTenantId: undefined });
    await expect(noPlatform.record(evt(t, { scope: { kind: "platform" } }))).rejects.toMatchObject({ code: "platform_scope_unavailable" });
    expect(await count("security_events", t)).toBe(2);
  });

  it("en lagringsfeil (ukjent tenant: FK-brudd) kaster SecurityEventStoreError med SQLSTATE og constraint, aldri Postgres' melding", async () => {
    const rec = make();
    const err = await rec.record(evt("t-finnes-ikke-i-tenants")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecurityEventStoreError);
    expect((err as SecurityEventStoreError).code).toBe("store_failed");
    expect((err as SecurityEventStoreError).sqlstate).toBe("23503");
    expect(String((err as Error).message)).toBe("security_event_store_failed:23503");
    expect(String((err as Error).message)).not.toContain("t-finnes-ikke");
    expect((err as Error).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain("t-finnes-ikke");
  });

  it("en feilet registrering lar verken hendelse eller varsel stå igjen (atomisk): terskelkryssing i en transaksjon som feiler gir ingen halve rader", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    await rec.record(evt(t));
    await rec.record(evt(t));
    // et varsel-ID-lager som kaster når varselet skal opprettes: hendelsen skal rulles tilbake sammen med forsøket
    const broken = make(new FakeSink(), { newId: () => { throw new Error("id-lager nede"); } });
    await expect(broken.record(evt(t))).rejects.toBeInstanceOf(SecurityEventStoreError);
    expect(await count("security_events", t)).toBe(2);
    expect(await count("security_alerts", t)).toBe(0);
  });

  it("konfigurasjonsfeil er oppstartsfeil: en ødelagt regel-, flom- eller leveringskonfigurasjon kaster i konstruktøren (aldri et stille svakere regelsett)", () => {
    expect(() => make(null, { config: { rules: { class_d_repeated_deny: { threshold: 999 } } } })).toThrow(/security_rule_config_invalid/);
    expect(() => make(null, { flood: { per_action_cap: 5 } })).toThrow(/security_flood_config_invalid/);
    expect(() => make(null, { flood: { per_action_cap: 500, tenant_cap: 100 } })).toThrow(/security_flood_config_invalid/);
    expect(() => make(null, { flood: { window_ms: 59_999 } })).toThrow(/security_flood_config_invalid/);
    expect(() => make(null, { delivery: { lease_ms: 10 } })).toThrow(/security_delivery_config_invalid/);
    expect(() => make(null, { delivery: { timeout_ms: 100_000 } })).toThrow(/security_delivery_config_invalid/);
    expect(() => make(null, { delivery: { lease_ms: 30_000, timeout_ms: 20_000 } })).toThrow(/security_delivery_config_invalid:timeout_above_half_lease/);
  });
});

describe("C: idempotens og samtidighet", () => {
  it("samme hendelse to ganger gir samme rad og samme varsel (status duplicate), og intensjonene returneres også andre gang", async () => {
    const t = await freshTenant();
    const rec = make();
    const e = evt(t, { action: "break_glass.start", reason: "emergency_access", source: "break_glass", risk: "high" });
    const first = recorded(await rec.record(e));
    const second = recorded(await rec.record(e));
    expect(first.status).toBe("recorded");
    expect(second.status).toBe("duplicate");
    expect(second.alerts.map((a) => a.alert_id)).toEqual(first.alerts.map((a) => a.alert_id));
    expect(second.alerts[0]!.created).toBe(false);
    expect(second.intents).toEqual(first.intents);
    expect(await count("security_events", t)).toBe(1);
    expect(await count("security_alerts", t)).toBe(1);
  });

  it("to samtidige hendelser som krysser terskelen oppretter NØYAKTIG ÉN varsel (5 runder, hver i en ny tenant)", async () => {
    for (let round = 0; round < 5; round += 1) {
      const t = await freshTenant();
      await rig.safeBucket(600_000, 10_000);
      const rec = make();
      await rec.record(evt(t));
      await rec.record(evt(t));
      const [a, b] = await Promise.all([rec.record(evt(t)), rec.record(evt(t))]);
      expect(await count("security_alerts", t), `runde ${round}`).toBe(1);
      expect(await count("security_events", t)).toBe(4);
      const ra = recorded(a);
      const rb = recorded(b);
      expect([ra.alerts[0]!.created, rb.alerts[0]!.created].filter(Boolean)).toHaveLength(1); // nøyaktig én av dem opprettet det
      const [alert] = await rows("SELECT event_count FROM security_alerts WHERE tenant_id = $1", [t]);
      expect(alert!["event_count"]).toBe(4);
    }
  });

  it("åtte samtidige hendelser fra null: ett varsel, åtte hendelser, siste telling er åtte, og bare ÉN melding sendes (lease: deterministisk, ikke tidsavhengig)", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const sink = new FakeSink();
    const rec = make(sink);
    const results = await Promise.all(Array.from({ length: 8 }, () => rec.record(evt(t))));
    expect(results.every((r) => r.status === "recorded")).toBe(true);
    expect(await count("security_alerts", t)).toBe(1);
    expect(await count("security_events", t)).toBe(8);
    expect((await rows("SELECT event_count FROM security_alerts WHERE tenant_id = $1", [t]))[0]!["event_count"]).toBe(8);
    expect(sink.calls).toHaveLength(1);
  });

  it("samtidige skrivere i ulike tenants blokkerer ikke hverandre og blander ikke tellingene", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    await Promise.all([...Array.from({ length: 2 }, () => rec.record(evt(x))), ...Array.from({ length: 2 }, () => rec.record(evt(y)))]);
    expect(await count("security_alerts", x)).toBe(0);
    expect(await count("security_alerts", y)).toBe(0);
    await Promise.all([rec.record(evt(x)), rec.record(evt(y))]);
    expect(await count("security_alerts", x)).toBe(1);
    expect(await count("security_alerts", y)).toBe(1);
  });
});

describe("D: tenant-isolasjon og plattform-scope", () => {
  it("hendelser i én tenant teller aldri mot en annen: tre nekt fordelt på to tenants gir ingen varsel", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const rec = make();
    await rec.record(evt(x));
    await rec.record(evt(y));
    const r = recorded(await rec.record(evt(x)));
    expect(r.alerts).toEqual([]);
    expect(await count("security_alerts", x)).toBe(0);
    expect(await count("security_alerts", y)).toBe(0);
  });

  it("plattform-hendelser lagres i systemtenanten med scope=platform, har plattform-varsel, og blandes ikke med organisasjonens egne hendelser der", async () => {
    const T_SYS = rig.systemTenant;
    const before = await count("security_events", T_SYS);
    const rec = make();
    const platform = evt(T_SYS, { scope: { kind: "platform" }, action: "audit.checkpoint_failure", actor: { kind: "service", ref: "audit-verifier" }, source: "audit_verifier", reason: "checkpoint_invalid", risk: "high" });
    const res = recorded(await rec.record(platform));
    expect(res.alerts[0]).toMatchObject({ rule_id: "audit_checkpoint_failure", severity: "critical" });
    expect(res.intents).toEqual(["notify_security_channel", "health_alert"]);
    const [row] = await rows("SELECT scope, tenant_id FROM security_events WHERE event_id = $1", [platform.event_id]);
    expect(row).toEqual({ scope: "platform", tenant_id: T_SYS });
    const [alert] = await rows("SELECT scope FROM security_alerts WHERE tenant_id = $1 AND first_event_id = $2", [T_SYS, platform.event_id]);
    expect(alert).toEqual({ scope: "platform" });
    expect(await count("security_events", T_SYS)).toBe(before + 1);
    // organisasjonshendelser for systemtenanten selv teller IKKE sammen med plattformhendelser
    await rig.safeBucket(600_000, 10_000);
    await rec.record(evt(T_SYS, { action: "class_d.deny" }));
    await rec.record(evt(T_SYS, { action: "class_d.deny", scope: { kind: "platform" } }));
    const r3 = recorded(await rec.record(evt(T_SYS, { action: "class_d.deny" })));
    expect(r3.alerts).toEqual([]);
  });

  it("recorderen bruker runtime-rollen: en hendelse for en annen tenant enn transaksjonens avvises aldri av logikk men av RLS (kontroll på rå SQL)", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const client = await rig.db.appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [x]);
      await expect(client.query(
        `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at)
         VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p', 'c', now())`, [y, uuid()])).rejects.toThrow(/row-level security/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("E: flomvern - tak per handling, tenant og scope, reserve for kritiske, ett flom-varsel", () => {
  // NF-5: høy-reserven er 0 her, så tallene under er de samme som før reservene fikk hvert sitt nivå (hardt tak 20 + 5 = 25); høy-reserven testes for seg i NF-5-testene lenger ned
  const FLOOD = { per_action_cap: 10, tenant_cap: 20, high_reserve: 0, critical_reserve: 5 };
  const orgSwitch = (t: string): SecurityEvent => evt(t, { action: "org.switch", reason: "unusual_frequency", source: "org_session" });

  it("overskridelse av handlingstaket lagrer IKKE hendelsen, men ÉN flom-hendelse og et flom-varsel som teller hver undertrykte hendelse", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    const rec = make(sink, { flood: FLOOD });
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(orgSwitch(t))).status).toBe("recorded");
    const r11 = recorded(await rec.record(orgSwitch(t)));
    expect(r11.status).toBe("flooded");
    expect(r11.suppressed).toBe("action_cap");
    expect(r11.alerts).toHaveLength(1);
    expect(r11.alerts[0]).toMatchObject({ rule_id: "event_flood", severity: "high", count: 1, created: true });
    expect(r11.intents).toEqual(["notify_owner", "notify_security_channel", "preserve_evidence"]);
    const r12 = recorded(await rec.record(orgSwitch(t)));
    expect(r12.status).toBe("flooded");
    expect(r12.alerts[0]).toMatchObject({ count: 2, created: false });
    expect(await count("security_events", t, "action = 'org.switch'")).toBe(10); // de to undertrykte er IKKE lagret
    expect(await count("security_events", t, "action = 'plane.flood'")).toBe(1); // ÉN aggregert flom-hendelse
    expect(await count("security_alerts", t, "rule_id = 'event_flood'")).toBe(1);
    expect(sink.calls.filter((c) => c.rule_id === "event_flood")).toHaveLength(1); // flom-varselet meldes én gang, ikke per undertrykt hendelse
    const [marker] = await rows("SELECT action, risk, reason, source, actor_kind FROM security_events WHERE tenant_id = $1 AND action = 'plane.flood'", [t]);
    expect(marker).toEqual({ action: "plane.flood", risk: "high", reason: "flood_suppressed", source: "security_event_plane", actor_kind: "system" });
  });

  it("tenanttaket og det harde taket: lavrisiko stoppes ved 20, kritisk slipper inn i reserven (21-25), og taket på 25 stopper alt", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink(), { flood: FLOOD });
    for (let i = 0; i < 10; i += 1) await rec.record(orgSwitch(t));
    for (let i = 0; i < 10; i += 1) await rec.record(evt(t, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: `p-l${i}` } }));
    expect(await count("security_events", t)).toBe(20);
    // en enhetsendring har bare et middels regelgulv: ingen reserve
    const low = recorded(await rec.record(evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" })));
    expect(low.status).toBe("flooded");
    expect(low.suppressed).toBe("tenant_cap");
    for (let i = 0; i < 5; i += 1) {
      const crit = recorded(await rec.record(evt(t, { action: "recovery.request", risk: "critical", reason: "recovery_requested", source: "identity_provider" })));
      expect(crit.status, `kritisk ${i}`).toBe("recorded");
    }
    const hard = recorded(await rec.record(evt(t, { action: "recovery.request", risk: "critical", reason: "recovery_requested", source: "identity_provider" })));
    expect(hard.status).toBe("flooded");
    expect(hard.suppressed).toBe("hard_cap");
    expect(await count("security_events", t, "action <> 'plane.flood'")).toBe(25);
  });

  it("en flom av lavrisiko dytter ikke ut en kritisk hendelse, og en høy-alvor-hendelse (regelgulv high) får også reserven (A-F3)", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    const rec = make(sink, { flood: { ...FLOOD, high_reserve: 3 } }); // NF-5: høy-alvor-hendelser har sin EGEN reserve (3), kritiske sin (5)
    for (let i = 0; i < 40; i += 1) await rec.record(evt(t, { action: i % 2 === 0 ? "org.switch" : "auth.login_failed", reason: "other", actor: { kind: "person", ref: `p-x${i}` } }));
    const crit = recorded(await rec.record(evt(t, { action: "recovery.request", risk: "high", reason: "recovery_requested", source: "identity_provider" })));
    // produsenten merket den bare «high», men regelen har et kritisk gulv: den får reserven (en produsent kan ikke gjøre en gjenopprettingsforespørsel utsatt for støy ved å sette en lavere risiko)
    expect(crit.status).toBe("recorded");
    expect(crit.alerts[0]).toMatchObject({ rule_id: "recovery_or_passkey" });
    expect(sink.calls.map((c) => c.rule_id)).toContain("recovery_or_passkey");
    // en hendelse hvis regel har gulv «high» (tenant-escape) får OGSÅ en reserve (NF-5: høy-reserven, ikke den kritiske): gulv high eller høyere løfter risikoen til minst high for flomvernet
    const escape = recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", risk: "low", reason: "cross_tenant", source: "org_session" })));
    expect(escape.status).toBe("recorded");
    expect(escape.alerts[0]).toMatchObject({ rule_id: "tenant_escape_attempt", severity: "high" });
    // produsentens eget kritiske merke gir reserven også for en handling uten høyt regelgulv (en enhetsendring har bare et middels gulv), mens samme handling merket «medium» stoppes
    const own = recorded(await rec.record(evt(t, { action: "device.revoke", risk: "critical", reason: "device_revoked_by_owner", source: "device_authority" })));
    expect(own.status).toBe("recorded");
    const plain = recorded(await rec.record(evt(t, { action: "device.revoke", risk: "medium", reason: "device_revoked_by_owner", source: "device_authority" })));
    expect(plain).toMatchObject({ status: "flooded", suppressed: "tenant_cap" });
  });

  it("NF-5 (reviewerens F1): en flom av høy-alvor-hendelser bruker kun HØY-reserven (3) og lar den kritiske reserven (5) stå: en kritisk gjenopprettingsforespørsel lagres og varsles etterpå, og de undertrykte høy-hendelsene gir high_cap uten å miste intensjonene", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    const rec = make(sink, { flood: { ...FLOOD, high_reserve: 3 } });
    for (let i = 0; i < 10; i += 1) await rec.record(evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority", actor: { kind: "person", ref: `d-${i}` } }));
    for (let i = 0; i < 10; i += 1) await rec.record(evt(t, { action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "person", ref: `p-sw${i}` } }));
    expect(await count("security_events", t)).toBe(20); // tenanttaket
    const escapes = [];
    for (let i = 0; i < 6; i += 1) escapes.push(recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" }))));
    expect(escapes.map((r) => r.status)).toEqual(["recorded", "recorded", "recorded", "flooded", "flooded", "flooded"]);
    expect(escapes.slice(3).map((r) => r.suppressed)).toEqual(["high_cap", "high_cap", "high_cap"]);
    for (const r of escapes.slice(3)) expect(r.intents).toEqual(expect.arrayContaining(["elevate_risk", "session_review", "notify_owner", "notify_security_channel", "preserve_evidence"]));
    expect(await count("security_events", t, "action = 'tenant.escape_attempt'")).toBe(3);
    // den kritiske delen er urørt: alle fem kritiske hendelser lagres og varsles, den sjette stoppes av det harde taket (20 + 3 + 5 = 28)
    for (let i = 0; i < 5; i += 1) {
      const crit = recorded(await rec.record(recovery(t)));
      expect(crit.status, `kritisk ${i}`).toBe("recorded");
      expect(crit.alerts[0]).toMatchObject({ rule_id: "recovery_or_passkey", created: true });
    }
    expect(sink.calls.filter((c) => c.rule_id === "recovery_or_passkey")).toHaveLength(5);
    const hard = recorded(await rec.record(recovery(t)));
    expect(hard).toMatchObject({ status: "flooded", suppressed: "hard_cap" });
    expect(await count("security_events", t, "action <> 'plane.flood'")).toBe(28);
    expect(await count("security_events", t, "action = 'recovery.request'")).toBe(5);
  });

  it("NF-5: produsentens egen high-merking gir høy-reserven (ikke den kritiske), og en høy-alvor-hendelse uten høy-reserve (0) stoppes av tenanttaket med high_cap", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink(), { flood: FLOOD }); // høy-reserve 0
    for (let i = 0; i < 20; i += 1) await rec.record(evt(t, { action: i % 2 === 0 ? "org.switch" : "auth.login_failed", reason: "other", actor: { kind: "person", ref: `p-y${i}` } }));
    expect(await count("security_events", t)).toBe(20);
    expect(recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" })))).toMatchObject({ status: "flooded", suppressed: "high_cap" });
    expect(recorded(await rec.record(evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority", risk: "high" })))).toMatchObject({ status: "flooded", suppressed: "high_cap" }); // egen merking «high» uten regelgulv high
    expect(recorded(await rec.record(evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority", risk: "medium" })))).toMatchObject({ status: "flooded", suppressed: "tenant_cap" });
    // en handling som også mates inn i en TERSKELregel med høyt gulv (innrulling: `device_enrollment_burst`) får ingen reserve av det: kun enkelthendelsesreglenes gulv løfter
    expect(recorded(await rec.record(evt(t, { action: "device.enroll", reason: "device_new", source: "device_authority", risk: "low" })))).toMatchObject({ status: "flooded", suppressed: "tenant_cap" });
    expect(recorded(await rec.record(recovery(t))).status).toBe("recorded"); // kritisk bruker sin egen reserve
  });

  it("flomvinduet teller databasens lagringstid: gamle rader (utenfor vinduet) teller ikke, men baklengs-daterte nye rader teller", async () => {
    const t = await freshTenant();
    const admin = rig.db.adminPool;
    await admin.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
    try {
      for (let i = 0; i < 25; i += 1) {
        await admin.query(
          `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
           VALUES ($1, $2, 'org', 'org.switch', 'low', 'other', 'org_session', 'person', 'p-old', 'c-old', now() - interval '3 hours', now() - interval '2 hours')`, [t, uuid()]);
      }
    } finally {
      await admin.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
    }
    const rec = make(new FakeSink(), { flood: FLOOD });
    const sw = (over: Partial<SecurityEvent> = {}): SecurityEvent => evt(t, { action: "org.switch", reason: "other", source: "org_session", ...over });
    expect(recorded(await rec.record(sw())).status).toBe("recorded"); // 25 gamle rader teller ikke
    // en NY rad med gammel occurred_at (6 dager) er en ny lagring og teller mot taket
    for (let i = 0; i < 9; i += 1) await rec.record(sw({ occurred_at: new Date(Date.now() - 6 * 24 * 3_600_000).toISOString() }));
    expect(recorded(await rec.record(sw({ occurred_at: new Date(Date.now() - 6 * 24 * 3_600_000).toISOString() }))).status).toBe("flooded");
  });

  it("flom-hendelsen er idempotent og deterministisk per tenant, scope og vindu (to samtidige undertrykte hendelser gir én flom-hendelse og count 2)", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink(), { flood: FLOOD });
    for (let i = 0; i < 10; i += 1) await rec.record(orgSwitch(t));
    const [a, b] = await Promise.all([rec.record(orgSwitch(t)), rec.record(orgSwitch(t))]);
    expect(recorded(a).status).toBe("flooded");
    expect(recorded(b).status).toBe("flooded");
    expect(await count("security_events", t, "action = 'plane.flood'")).toBe(1);
    expect((await rows("SELECT event_count FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'event_flood'", [t]))[0]!["event_count"]).toBe(2);
  });

  it("et duplikat av en allerede lagret hendelse regnes ikke som flom (retry er ikke ny last)", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink(), { flood: FLOOD });
    const first = orgSwitch(t);
    await rec.record(first);
    for (let i = 0; i < 9; i += 1) await rec.record(orgSwitch(t));
    expect(recorded(await rec.record(first)).status).toBe("duplicate");
  });
});

describe("F: levering etter commit, utboks-spor og kanalsvikt (health_alert, ikke stille)", () => {
  it("en kanal som feiler gir health_alert i intensjonene, et channel_failure-varsel, og varselet blir liggende i utboksen med en kort feilkode og pause", async () => {
    const t = await freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    const res = recorded(await rec.record(recovery(t)));
    expect(res.status).toBe("recorded"); // hendelsen og varselet er lagret selv om leveringen feilet
    expect(res.delivery).toEqual(summary({ attempted: 1, failed: 1, codes: ["channel_send_failed"], intents: ["health_alert"] }));
    expect(res.intents).toContain("health_alert");
    expect(res.intents).toContain("notify_security_channel");
    const [row] = await rows("SELECT notified_at, notify_attempts, notify_last_error, notify_next_attempt_at IS NOT NULL AS paused FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(row).toEqual({ notified_at: null, notify_attempts: 1, notify_last_error: "channel_send_failed", paused: true });
    const [failure] = await rows("SELECT state, severity, minimum_response, event_count, first_event_id FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure'", [t]);
    expect(failure).toEqual({ state: "open", severity: "medium", minimum_response: ["health_alert"], event_count: 1, first_event_id: "00000000-0000-0000-0000-000000000000" });
  });

  it("gjentatte feil i samme time teller opp ÉTT channel_failure-varsel (ikke ett per feil), og channel_failure selv utløser ingen levering (ingen løkke)", async () => {
    const t = await freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    await rec.record(recovery(t));
    await rec.record(recovery(t));
    await rec.record(recovery(t));
    expect(await count("security_alerts", t, "rule_id = 'channel_failure'")).toBe(1);
    expect((await rows("SELECT event_count FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure'", [t]))[0]!["event_count"]).toBe(3);
    expect(sink.calls.every((c) => c.rule_id !== "channel_failure")).toBe(true);
    expect(sink.calls).toHaveLength(3);
  });

  it("uten sink, med en sink som kaster, som henger (tidsavbrudd) og som returnerer en utrygg kode: alle gir en KORT, trygg kode og ingen lekkasje", async () => {
    const t = await freshTenant();
    const noSink = make(null);
    expect(recorded(await noSink.record(recovery(t))).delivery.codes).toEqual(["no_sink"]);
    const throwing = new FakeSink({ mode: "throw" });
    const r2 = recorded(await make(throwing).record(recovery(t)));
    expect(r2.delivery.codes).toEqual(["delivery_threw"]);
    expect(JSON.stringify(r2)).not.toContain("hemmelig");
    const hanging = new FakeSink({ mode: "hang" });
    const started = Date.now();
    const r3 = recorded(await make(hanging).record(recovery(t), { deliveryTimeoutMs: 150 }));
    expect(r3.delivery.codes).toEqual(["delivery_timeout"]);
    expect(Date.now() - started).toBeLessThan(5_000);
    const unsafe = new FakeSink({ mode: "unsafe_code" });
    const r4 = recorded(await make(unsafe).record(recovery(t)));
    expect(r4.delivery.codes).toEqual(["delivery_failed"]);
    expect(JSON.stringify(await rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]))).not.toContain(UNSAFE_VENDOR_MARKER);
  });

  it("dispatchPending leverer et varsel som ikke ble levert (kanalen er tilbake), setter notified_at og leverer aldri samme varsel to ganger", async () => {
    const t = await freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    const e = recovery(t);
    await rec.record(e);
    sink.mode = "ok";
    // pause mellom forsøk (2 minutter etter første feil): rett etter feilen er varselet ikke klart for nytt forsøk
    expect((await rec.dispatchPending({ tenantIds: [t] })).attempted).toBe(0);
    await rig.makeDue(t);
    const callsBefore = sink.calls.length;
    const result = await rec.dispatchPending({ tenantIds: [t] });
    expect(result).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(sink.calls).toHaveLength(callsBefore + 1);
    expect(sink.calls.at(-1)).toMatchObject({ rule_id: "recovery_or_passkey", correlation_id: e.correlation_id });
    const [row] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(row).toEqual({ notified: true, notify_attempts: 2, notify_last_error: null });
    expect((await rec.dispatchPending({ tenantIds: [t] })).attempted).toBe(0);
  });

  it("utboksen: et lavalvor-varsel som har brukt opp forsøkene gis opp (synlig), et anerkjent lavalvor-varsel er allerede sett og sendes ikke, og et kritisk varsel sendes uansett antall forsøk og selv om det er anerkjent", async () => {
    const [x, y, z, w] = [await freshTenant(), await freshTenant(), await freshTenant(), await freshTenant()];
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    await rec.record(evt(x, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" })); // middels, brukt opp
    await rec.record(evt(y, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" })); // middels, anerkjent
    await rec.record(recovery(z)); // kritisk, anerkjent
    await rec.record(recovery(w)); // kritisk, mange forsøk
    sink.mode = "ok";
    await rig.rows("UPDATE security_alerts SET notify_attempts = 8 WHERE tenant_id = $1 AND rule_id = 'device_change'", [x]);
    await rig.rows("UPDATE security_alerts SET notify_attempts = 30 WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [w]);
    const [yAlert] = await rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'device_change'", [y]);
    const [zAlert] = await rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [z]);
    await rec.acknowledgeAlert(y, String(yAlert!["alert_id"]), { kind: "person", ref: "p-owner" }, "under_investigation");
    await rec.acknowledgeAlert(z, String(zAlert!["alert_id"]), { kind: "person", ref: "p-owner" }, "under_investigation");
    for (const t of [x, y, z, w]) await rig.makeDue(t);
    const callsBefore = sink.calls.length;
    const result = await rec.dispatchPending({ tenantIds: [x, y, z, w] });
    expect(result).toMatchObject({ attempted: 2, delivered: 2, failed: 0, abandoned: 1 });
    expect(sink.calls.slice(callsBefore).map((c) => c.severity)).toEqual(["critical", "critical"]);
    const state = async (t: string, rule: string): Promise<Record<string, unknown>> => (await rows("SELECT notified_at IS NOT NULL AS notified, notify_abandoned_at IS NOT NULL AS abandoned FROM security_alerts WHERE tenant_id = $1 AND rule_id = $2", [t, rule]))[0]!;
    expect(await state(x, "device_change")).toEqual({ notified: false, abandoned: true });
    expect(await state(y, "device_change")).toEqual({ notified: false, abandoned: false });
    expect(await state(z, "recovery_or_passkey")).toEqual({ notified: true, abandoned: false });
    expect(await state(w, "recovery_or_passkey")).toEqual({ notified: true, abandoned: false });
  });

  it("en feil i én tenant (databasen svikter ved første oppkobling) stopper ikke de andre: feilen telles og får en kort kode, resten leveres", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    await rec.record(recovery(x));
    await rec.record(recovery(y));
    sink.mode = "ok";
    for (const t of [x, y]) await rig.makeDue(t);
    let failedOnce = false;
    const flaky = new Proxy(rig.db.appPool, {
      get(target, prop, receiver): unknown {
        if (prop === "connect") {
          return (...args: unknown[]): Promise<unknown> => {
            if (!failedOnce) {
              failedOnce = true;
              return Promise.reject(new Error("pool nede: hemmelig-verdi-som-aldri-skal-lekke"));
            }
            return (target.connect as (...a: unknown[]) => Promise<unknown>)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    const logs: Array<Record<string, unknown>> = [];
    const flakyRec = new SecurityEventRecorder({ pool: flaky, sink, log: (l) => logs.push(l) });
    const result = await flakyRec.dispatchPending({ tenantIds: [x, y] });
    expect(result.failed).toBe(1);
    expect(result.delivered).toBe(1);
    expect(result.codes).toEqual(["dispatch_failed"]);
    expect(JSON.stringify(logs)).not.toContain("hemmelig");
    expect(JSON.stringify(result)).not.toContain("hemmelig");
    const delivered = (await rows("SELECT tenant_id FROM security_alerts WHERE tenant_id IN ($1, $2) AND rule_id = 'recovery_or_passkey' AND notified_at IS NOT NULL", [x, y])).map((r) => r["tenant_id"]);
    expect(delivered).toEqual([y]);
  });

  it("standard tenantliste (tenantkatalogen) finner varsler på tvers av tenants når ingen liste oppgis", async () => {
    const t = await freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = make(sink);
    await rec.record(recovery(t));
    sink.mode = "ok";
    await rig.makeDue(t);
    const result = await rec.dispatchPending();
    expect(result.delivered).toBeGreaterThanOrEqual(1);
    expect((await rows("SELECT notified_at IS NOT NULL AS n FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]))[0]!["n"]).toBe(true);
  });

  it("alvor-/intensjonsutvidelse av et allerede levert varsel sender ikke ny melding (ingen re-varsling ved eskalering; neste vindu gir nytt varsel)", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const sink = new FakeSink();
    const rec = make(sink);
    for (let i = 0; i < 3; i += 1) await rec.record(evt(t));
    expect(sink.calls).toHaveLength(1);
    await rec.record(evt(t, { risk: "critical" }));
    expect(sink.calls).toHaveLength(1);
  });

  it("varsler uten melding (kun instrukser til forbrukeren) går aldri til sinken", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    const rec = make(sink);
    const res = recorded(await rec.record(evt(t, { action: "rate_limit.repeated_deny", reason: "rate_limited", source: "rate_limiter", detail: { limit_class: "class_d" } })));
    expect(res.alerts).toHaveLength(1);
    // rate_limit_repeated_deny har notify_owner (melding), så den leveres; kontroll mot en regel UTEN notify: tilstanden i databasen
    const [row] = await rows("SELECT notify_required FROM security_alerts WHERE tenant_id = $1", [t]);
    expect(row!["notify_required"]).toBe(true);
    expect(sink.calls).toHaveLength(1);
    // channel_failure (kun health_alert) krever aldri melding
    const failing = make(new FakeSink({ mode: "fail" }));
    const t2 = await freshTenant();
    await failing.record(recovery(t2));
    expect((await rows("SELECT notify_required FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure'", [t2]))[0]!["notify_required"]).toBe(false);
  });
});

describe("G: den vaktede livssyklusen via recorderen (acknowledge / resolve)", () => {
  it("open -> acknowledged -> resolved med person og årsakskode; kontraktformen returneres; et nytt tilfelle etter løsning gir et NYTT varsel", async () => {
    const t = await freshTenant();
    const rec = make();
    const first = recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", risk: "high", source: "org_session" })));
    const alertId = first.alerts[0]!.alert_id;
    const ack = await rec.acknowledgeAlert(t, alertId, { kind: "person", ref: "p-owner" }, "under_investigation");
    expect(ack.state).toBe("acknowledged");
    expect(ack.acknowledged).toMatchObject({ by: { kind: "person", ref: "p-owner" }, reason_code: "under_investigation" });
    expect(ack.acknowledged!.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const resolved = await rec.resolveAlert(t, alertId, { kind: "person", ref: "p-owner" }, "mitigated");
    expect(resolved.state).toBe("resolved");
    expect(resolved.resolved).toMatchObject({ by: { ref: "p-owner" }, reason_code: "mitigated" });
    expect(resolved.acknowledged).toBeDefined();
  });

  it("et acknowledged varsel utvides av nye hendelser i samme vindu (ikke et nytt), og et løst varsel gir et nytt ved ny hendelse i samme vindu", async () => {
    const t = await freshTenant();
    await rig.safeBucket(600_000, 10_000);
    const rec = make();
    for (let i = 0; i < 3; i += 1) await rec.record(evt(t));
    const [{ alert_id: a1 }] = (await rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1", [t])) as [{ alert_id: string }];
    await rec.acknowledgeAlert(t, a1, { kind: "person", ref: "p-owner" }, "reviewed_benign");
    const during = recorded(await rec.record(evt(t)));
    expect(during.alerts[0]).toMatchObject({ alert_id: a1, state: "acknowledged", count: 4, created: false });
    await rec.resolveAlert(t, a1, { kind: "person", ref: "p-owner" }, "false_positive");
    const after = recorded(await rec.record(evt(t)));
    expect(after.alerts[0]!.alert_id).not.toBe(a1);
    expect(after.alerts[0]).toMatchObject({ state: "open", created: true });
    expect(await count("security_alerts", t, "rule_id = 'class_d_repeated_deny'")).toBe(2);
  });

  it("ulovlige overganger, ukjent varsel, annen tenant, ugyldig aktør og ugyldig årsakskode avvises med en kode (varselet er uendret)", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const rec = make();
    const res = recorded(await rec.record(evt(x, { action: "tenant.escape_attempt", reason: "cross_tenant", risk: "high", source: "org_session" })));
    const id = res.alerts[0]!.alert_id;
    const owner = { kind: "person", ref: "p-owner" } as const;
    await expect(rec.resolveAlert(x, id, owner, "mitigated")).rejects.toMatchObject({ code: "invalid_state" }); // open -> resolved finnes ikke
    await expect(rec.acknowledgeAlert(x, uuid(), owner, "mitigated")).rejects.toMatchObject({ code: "not_found" });
    await expect(rec.acknowledgeAlert(y, id, owner, "mitigated")).rejects.toMatchObject({ code: "not_found" }); // annen tenant: RLS skjuler varselet
    await expect(rec.acknowledgeAlert(x, id, { kind: "robot", ref: "x" } as never, "mitigated")).rejects.toMatchObject({ code: "invalid_actor" });
    await expect(rec.acknowledgeAlert(x, id, { kind: "person", ref: "a b" }, "mitigated")).rejects.toMatchObject({ code: "invalid_actor" });
    await expect(rec.acknowledgeAlert(x, id, owner, "fordi jeg sier det" as never)).rejects.toMatchObject({ code: "invalid_reason" });
    await rec.acknowledgeAlert(x, id, owner, "under_investigation");
    await expect(rec.acknowledgeAlert(x, id, owner, "under_investigation")).rejects.toMatchObject({ code: "invalid_state" }); // allerede acknowledged
    await rec.resolveAlert(x, id, owner, "mitigated");
    await expect(rec.resolveAlert(x, id, owner, "mitigated")).rejects.toMatchObject({ code: "invalid_state" });
    await expect(rec.acknowledgeAlert(x, id, owner, "mitigated")).rejects.toBeInstanceOf(SecurityAlertTransitionError);
    expect((await rows("SELECT state, acknowledged_reason, resolved_reason FROM security_alerts WHERE alert_id = $1", [id]))[0]).toEqual({ state: "resolved", acknowledged_reason: "under_investigation", resolved_reason: "mitigated" });
  });
});

describe("H: fasaden når flagget er AV (K8) - ingen database, ingen skriving", () => {
  it("no-op-fasaden lagrer ingenting, lager ingen varsler og berører aldri databasen", async () => {
    const t = await freshTenant();
    const off = createSecurityEventRecorder({ enabled: false });
    expect(off).toBeInstanceOf(NoopSecurityEventRecorder);
    expect(off.enabled).toBe(false);
    const res = await off.record(evt(t, { action: "recovery.request", risk: "high" }), { boundTenantId: t });
    expect(res).toEqual({ status: "disabled", alerts: [], intents: [], delivery: summary() });
    expect(await off.dispatchPending()).toEqual(summary());
    await expect(off.flushDeliveries()).resolves.toBeUndefined();
    await expect(off.acknowledgeAlert(t, uuid(), { kind: "person", ref: "p" }, "duplicate", "bevis")).rejects.toBeInstanceOf(SecurityEventsDisabledError);
    await expect(off.resolveAlert(t, uuid(), { kind: "person", ref: "p" }, "duplicate", "bevis")).rejects.toBeInstanceOf(SecurityEventsDisabledError);
    // også ugyldig input er en no-op (flagg AV = atferdslik main: ingenting skjer, ingenting feiler)
    expect((await off.record({ garbage: true }, { boundTenantId: t })).status).toBe("disabled");
    expect(await count("security_events", t)).toBe(0);
    expect(await count("security_alerts", t)).toBe(0);
  });

  it("fabrikken gir ekte recorder kun med enabled: true", () => {
    const on = createSecurityEventRecorder({ enabled: true, pool: rig.db.appPool, log: () => undefined });
    expect(on).toBeInstanceOf(SecurityEventRecorder);
    expect(on.enabled).toBe(true);
  });
});

describe("J: varsel-upsert er monoton i KODEN (forsvar i dybden foran databasetriggeren)", () => {
  it("en kandidat med lavere alvor, lavere antall, tidligere vindusslutt og færre intensjoner endrer ikke det lagrede varselet (og feiler ikke); en høyere løfter og slår sammen", async () => {
    const t = await freshTenant();
    const key = `class_d_repeated_deny:org:${t}:77`;
    const cand = (over: Partial<SecurityAlertCandidate>): SecurityAlertCandidate => ({
      rule_id: "class_d_repeated_deny", scope: { kind: "org", tenant_id: t }, dedupe_key: key, severity: "critical", first_event_id: uuid(), count: 5,
      window: { start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:05:00.000Z" }, minimum_response: ["rate_limit", "notify_owner"], event_ids: [], ...over
    });
    const run = (c: SecurityAlertCandidate) => withTenantTransaction(rig.db.appPool, t, (client) => upsertSecurityAlert(client, t, c, uuid));
    expect(await run(cand({}))).toMatchObject({ created: true });
    const lower = await run(cand({ severity: "high", count: 3, window: { start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:01:00.000Z" }, minimum_response: ["rate_limit"] }));
    expect(lower).toMatchObject({ created: false, severity_raised: false, intents_added: false });
    expect(lower.alert).toMatchObject({ severity: "critical", event_count: 5, window_end: "2026-12-03T06:05:00.000Z", minimum_response: ["rate_limit", "notify_owner"] });
    const higher = await run(cand({ count: 7, window: { start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:09:00.000Z" }, minimum_response: ["notify_security_channel"] }));
    expect(higher).toMatchObject({ created: false, severity_raised: false, intents_added: true });
    expect(higher.alert).toMatchObject({ severity: "critical", event_count: 7, window_end: "2026-12-03T06:09:00.000Z", minimum_response: ["rate_limit", "notify_owner", "notify_security_channel"] });
    expect(await count("security_alerts", t, "dedupe_key = '" + key + "'")).toBe(1);
  });
});

describe("I: fail-closed ved en lagret rad med ukjent handling (nyere skriver / lempet CHECK)", () => {
  it("en rad med en handling koden ikke kjenner gir et høy-alvor unknown_event-varsel (aldri stille ignorert) ved neste registrering", async () => {
    const t = await freshTenant();
    await rig.db.adminPool.query("ALTER TABLE security_events DROP CONSTRAINT security_events_action_ck");
    try {
      await rig.db.adminPool.query(
        `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at)
         VALUES ($1, $2, 'org', 'future.action_from_newer_writer', 'low', 'other', 'policy_gateway', 'person', 'p-x', 'c-x', now())`, [t, uuid()]);
      const rec = make();
      const res = recorded(await rec.record(evt(t)));
      const unknown = res.alerts.find((a) => a.rule_id === "unknown_event");
      expect(unknown).toBeDefined();
      expect(unknown!.severity).toBe("high");
      expect(res.intents).toEqual(expect.arrayContaining<MinimumResponseIntent>(["notify_security_channel", "preserve_evidence", "health_alert"]));
      const [row] = await rows("SELECT rule_id, severity, scope FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'unknown_event'", [t]);
      expect(row).toEqual({ rule_id: "unknown_event", severity: "high", scope: "org" });
      // samme situasjon i samme time gir IKKE et nytt varsel (dedupe), men teller
      await rec.record(evt(t));
      expect(await count("security_alerts", t, "rule_id = 'unknown_event'")).toBe(1);
    } finally {
      await rig.db.adminPool.query("DELETE FROM security_events WHERE FALSE"); // append-only: raden blir stående; testen er sist
    }
  });
});
