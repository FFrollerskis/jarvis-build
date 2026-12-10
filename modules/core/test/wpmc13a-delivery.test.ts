import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecurityEventRecorder, createPool } from "@jarvis/core";
import { createMc13aRig, FakeSink, summary, UNSAFE_VENDOR_MARKER } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1 (review B HIGH-1, A-F1, A-F2, A-L6): LEVERINGSMODELLEN, mot ekte Postgres 16 og runtime-rollen. Bevist her:
 *  - LEASE/CLAIM før sending: høyst én sending per varsel per lease uansett samtidighet og latens (deterministisk, med en port i sinken i stedet for tid), også på tvers av to prosesser; en krasj etter claim gir ny sending når leasen er utløpt;
 *  - BACKOFF gjelder ALLE forsøk (også innen `record()`), 2, 4, 8, 16, 32, 60, 60 ... minutter;
 *  - HØY ALVOR GIS ALDRI OPP (kritisk/høy leveres når kanalen er tilbake, uansett antall mislykkede forsøk); lavalvor oppgis SYNLIG og telt etter taket (8) eller når de er foreldet;
 *  - `delivery_rate_limited` er IKKE et forsøk (utsettelse uten tak, de-lease);
 *  - sveipet går i ALVORSRANG (kritisk, høy, så resten) på tvers av tenants;
 *  - `record()` venter ikke på leveringen som standard (`deferred`), og `inline` har en tidsgrense som AVBRYTER kallet (AbortSignal).
 */
const rig = createMc13aRig("mc13a-del", "a100");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const recovery = (t: string) => rig.evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "high" });
const deviceRevoke = (t: string) => rig.evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });
const escape = (t: string) => rig.evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" });
const alertRow = async (t: string, rule: string): Promise<Record<string, unknown>> =>
  (await rig.rows("SELECT alert_id, severity, notified_at, notify_attempts, notify_last_error, notify_deferred_count, notify_lease_until, notify_next_attempt_at, notify_abandoned_at, state FROM security_alerts WHERE tenant_id = $1 AND rule_id = $2", [t, rule]))[0]!;

describe("A: lease og claim - høyst én sending per varsel per lease (A-F2)", () => {
  it("32 samtidige hendelser mot ETT varsel gir nøyaktig ÉN sending (deterministisk: sinken holdes igjen til alle er lagret)", async () => {
    const t = await rig.freshTenant();
    await rig.safeBucket(600_000);
    const sink = new FakeSink();
    sink.holdGate();
    const rec = rig.make(sink);
    const jobs = Array.from({ length: 32 }, () => rec.record(rig.evt(t)));
    await rig.waitFor("alle 32 hendelser lagret", async () => (await rig.count("security_events", t)) === 32);
    await rig.sleep(300); // gi eventuelle samtidige sendinger tid til å melde seg
    expect(sink.calls).toHaveLength(1);
    sink.releaseGate();
    const results = (await Promise.all(jobs)).map((r) => rig.recorded(r));
    expect(sink.calls).toHaveLength(1);
    expect(results.reduce((n, r) => n + r.delivery.attempted, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.delivery.delivered, 0)).toBe(1);
    const alert = await alertRow(t, "class_d_repeated_deny");
    expect(alert["notify_attempts"]).toBe(1);
    expect(alert["notified_at"]).not.toBeNull();
    expect(alert["notify_lease_until"]).toBeNull();
    expect(await rig.count("security_alerts", t, "rule_id = 'class_d_repeated_deny'")).toBe(1);
  }, 60_000);

  it("to prosesser (to pooler, to recorder-instanser) mot samme tenant: fortsatt ÉN sending for ÉT varsel", async () => {
    const t = await rig.freshTenant();
    await rig.safeBucket(600_000);
    const pool2 = createPool({ host: "127.0.0.1", port: rig.db.port, database: "jarvis_test", user: "jarvis_dx1", password: "pw2" });
    try {
      const sink = new FakeSink();
      sink.holdGate();
      const a = rig.make(sink);
      const b = new SecurityEventRecorder({ pool: pool2, sink, platformTenantId: rig.systemTenant, log: () => undefined });
      const jobs = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a.raw : b).record(rig.evt(t), { boundTenantId: t, delivery: "inline" }));
      await rig.waitFor("alle 12 lagret", async () => (await rig.count("security_events", t)) === 12);
      await rig.sleep(300);
      expect(sink.calls).toHaveLength(1);
      sink.releaseGate();
      await Promise.all(jobs);
      expect(sink.calls).toHaveLength(1);
    } finally {
      await pool2.end();
    }
  }, 60_000);

  it("to samtidige sveip mot de samme ventende varslene sender hvert varsel EN gang", async () => {
    const t = await rig.freshTenant();
    const failing = new FakeSink({ mode: "fail" });
    const rec = rig.make(failing);
    for (let i = 0; i < 5; i += 1) await rec.record(rig.evt(t, { action: "break_glass.start", reason: "emergency_access", source: "break_glass", risk: "critical", correlation_id: `c-${i}` }));
    await rig.makeDue(t);
    const sink = new FakeSink({ delayMs: 60 });
    const [x, y] = [rig.make(sink), rig.make(sink)];
    await Promise.all([x.dispatchPending({ tenantIds: [t] }), y.dispatchPending({ tenantIds: [t] })]);
    const ids = (await rig.rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'break_glass'", [t])).map((r) => String(r["alert_id"]));
    expect(ids).toHaveLength(5);
    for (const id of ids) expect(sink.perAlert(id), id).toBe(1);
  }, 60_000);

  it("en lease holdt av en annen prosess hindrer sending; når leasen er utløpt (krasj etter claim) sendes varselet - minst én gang bevares", async () => {
    const t = await rig.freshTenant();
    const failing = new FakeSink({ mode: "fail" });
    await rig.make(failing).record(recovery(t));
    await rig.makeDue(t);
    await rig.rows("UPDATE security_alerts SET notify_lease_until = now() + interval '2 minutes' WHERE tenant_id = $1", [t]);
    const sink = new FakeSink();
    const rec = rig.make(sink);
    expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary());
    expect(sink.calls).toHaveLength(0);
    await rig.rows("UPDATE security_alerts SET notify_lease_until = now() - interval '1 second' WHERE tenant_id = $1", [t]);
    expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(sink.calls).toHaveLength(1);
  });
});

describe("B: backoff for alle forsøk og høy alvor gis aldri opp (A-F1, B HIGH-1)", () => {
  it("12 hendelser mot ett varsel mens kanalen feiler gir ÉT forsøk (backoff gjelder også innen record()), ikke 8+ på sekunder", async () => {
    const t = await rig.freshTenant();
    await rig.safeBucket(600_000);
    const sink = new FakeSink({ mode: "fail" });
    const rec = rig.make(sink);
    for (let i = 0; i < 12; i += 1) await rec.record(rig.evt(t));
    const alert = await alertRow(t, "class_d_repeated_deny");
    expect(alert["notify_attempts"]).toBe(1);
    expect(sink.calls).toHaveLength(1);
    expect(alert["notify_lease_until"]).toBeNull();
    expect(alert["notify_next_attempt_at"]).not.toBeNull();
    // kanalen er frisk igjen: pausen går ut, og sveipet leverer (varselet er ikke dødt)
    sink.mode = "ok";
    await rig.makeDue(t);
    expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect((await alertRow(t, "class_d_repeated_deny"))["notified_at"]).not.toBeNull();
  }, 60_000);

  it("pausen etter n mislykkede forsøk er 2, 4, 8, 16, 32, 60, 60, 60 minutter (aldri over 60)", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = rig.make(sink);
    await rec.record(recovery(t));
    const minutes: number[] = [];
    for (let n = 1; n <= 8; n += 1) {
      const [row] = await rig.rows("SELECT notify_attempts, EXTRACT(EPOCH FROM (notify_next_attempt_at - notify_last_attempt_at)) / 60 AS gap FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
      expect(row!["notify_attempts"]).toBe(n);
      minutes.push(Math.round(Number(row!["gap"])));
      await rig.makeDue(t);
      await rec.dispatchPending({ tenantIds: [t] });
    }
    expect(minutes).toEqual([2, 4, 8, 16, 32, 60, 60, 60]);
  }, 60_000);

  it("et KRITISK varsel gis aldri opp: 14 mislykkede forsøk (langt over taket på 8), og når kanalen er tilbake leveres det", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = rig.make(sink);
    await rec.record(recovery(t));
    for (let round = 0; round < 13; round += 1) {
      await rig.makeDue(t);
      const s = await rec.dispatchPending({ tenantIds: [t] });
      expect(s.attempted, `runde ${round}`).toBe(1);
    }
    const dead = await alertRow(t, "recovery_or_passkey");
    expect(dead["notify_attempts"]).toBe(14);
    expect(dead["notified_at"]).toBeNull();
    expect(dead["notify_abandoned_at"]).toBeNull();
    sink.mode = "ok";
    await rig.makeDue(t);
    // varselet står fast (14 forsøk): sveipet melder det som `stalled` (health_alert) OG leverer det
    expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary({ attempted: 1, delivered: 1, stalled: 1, intents: ["health_alert"] }));
    expect((await alertRow(t, "recovery_or_passkey"))["notified_at"]).not.toBeNull();
  }, 60_000);

  it("et kritisk varsel som oppsto mens kanalen ikke var satt opp (ingen sink) leveres når kanalen finnes - «blir liggende til kanalen er satt opp» er sant", async () => {
    const t = await rig.freshTenant();
    await rig.make(null).record(recovery(t));
    const rec0 = rig.make(null);
    for (let round = 0; round < 10; round += 1) {
      await rig.makeDue(t);
      await rec0.dispatchPending({ tenantIds: [t] });
    }
    const sink = new FakeSink();
    await rig.makeDue(t);
    expect(await rig.make(sink).dispatchPending({ tenantIds: [t] })).toMatchObject({ attempted: 1, delivered: 1, stalled: 1 });
    expect(sink.calls).toHaveLength(1);
  }, 60_000);

  it("et LAVALVOR-varsel (medium) oppgis etter 8 mislykkede forsøk, SYNLIG og telt (notify_abandoned_at, `abandoned`, health_alert), og forsøkes ikke mer", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = rig.make(sink);
    await rec.record(deviceRevoke(t)); // medium
    let abandoned = 0;
    for (let round = 0; round < 12; round += 1) {
      await rig.makeDue(t);
      const s = await rec.dispatchPending({ tenantIds: [t] });
      abandoned += s.abandoned;
    }
    const row = await alertRow(t, "device_change");
    expect(row["notify_attempts"]).toBe(8);
    expect(row["notify_abandoned_at"]).not.toBeNull();
    expect(row["notified_at"]).toBeNull();
    expect(abandoned).toBe(1);
    expect(sink.calls).toHaveLength(8);
    // kanalen er frisk, men et oppgitt lavalvor-varsel sendes ikke lenger
    sink.mode = "ok";
    await rig.makeDue(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).attempted).toBe(0);
  }, 60_000);

  it("et lavalvor-varsel som er foreldet (eldre enn grensen) oppgis synlig uten å sendes; et høyt varsel av samme alder sendes", async () => {
    const t = await rig.freshTenant();
    const failing = rig.make(new FakeSink({ mode: "fail" }));
    await failing.record(deviceRevoke(t));
    await failing.record(escape(t));
    await rig.rows("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await rig.rows("UPDATE security_alerts SET created_at = now() - interval '3 days' WHERE tenant_id = $1", [t]);
    } finally {
      await rig.rows("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
    await rig.makeDue(t);
    const sink = new FakeSink();
    const s = await rig.make(sink).dispatchPending({ tenantIds: [t] });
    expect(s).toMatchObject({ attempted: 1, delivered: 1, abandoned: 1 });
    expect(sink.calls.map((c) => c.rule_id)).toEqual(["tenant_escape_attempt"]);
    expect((await alertRow(t, "device_change"))["notify_abandoned_at"]).not.toBeNull();
    expect((await alertRow(t, "tenant_escape_attempt"))["notified_at"]).not.toBeNull();
  }, 60_000);

  it("høy/kritisk som har vært uleverte lenge (≥ 30 min) gir `stalled` og intensjonen health_alert i sveipet, og varselet leveres likevel når kanalen er tilbake", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "fail" });
    const rec = rig.make(sink);
    await rec.record(recovery(t));
    await rig.rows("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await rig.rows("UPDATE security_alerts SET created_at = now() - interval '2 hours' WHERE tenant_id = $1", [t]);
    } finally {
      await rig.rows("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
    await rig.makeDue(t);
    const s = await rec.dispatchPending({ tenantIds: [t] });
    expect(s.stalled).toBe(1);
    expect(s.intents).toContain("health_alert");
    const [stalled] = await rig.rows("SELECT severity, minimum_response FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure' AND dedupe_key LIKE 'channel_failure:stalled:%'", [t]);
    expect(stalled).toMatchObject({ severity: "critical", minimum_response: ["health_alert"] });
    sink.mode = "ok";
    await rig.makeDue(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
  }, 60_000);

  it("fastlåste varsler i systemtenanten gir ett `stalled`-varsel PER scope: organisasjonens og plattformens slås ikke sammen (egen mutant: nøkkelen uten scope)", async () => {
    const t = rig.systemTenant;
    const rec = rig.make(new FakeSink({ mode: "fail" }));
    await rec.record(recovery(t)); // organisasjonsscope i systemtenanten
    await rec.record(rig.evt(t, { scope: { kind: "platform" }, action: "audit.checkpoint_failure", actor: { kind: "service", ref: "audit-verifier" }, source: "audit_verifier", reason: "checkpoint_invalid", risk: "high" })); // plattformscope
    await rig.rows("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await rig.rows("UPDATE security_alerts SET created_at = now() - interval '2 hours' WHERE tenant_id = $1", [t]);
    } finally {
      await rig.rows("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
    await rig.makeDue(t);
    const s = await rec.dispatchPending({ tenantIds: [t] });
    expect(s.stalled).toBe(2);
    const stalled = await rig.rows("SELECT dedupe_key, scope FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure' AND dedupe_key LIKE 'channel_failure:stalled:%' ORDER BY scope", [t]);
    expect(stalled.map((r) => r["scope"])).toEqual(["org", "platform"]);
    expect(new Set(stalled.map((r) => r["dedupe_key"])).size).toBe(2);
  }, 60_000);
});

describe("C: delivery_rate_limited er IKKE et forsøk (utsettelse uten tak)", () => {
  it("en budsjett-avvisning bokføres som utsettelse: forsøk uendret (0), utsatt-teller opp, ingen pause, ingen channel_failure; neste sveip leverer straks budsjettet er fritt", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "rate_limited" });
    const rec = rig.make(sink);
    const res = rig.recorded(await rec.record(recovery(t)));
    expect(res.delivery).toEqual(summary({ deferred: 1, codes: ["delivery_rate_limited"] }));
    expect(res.intents).not.toContain("health_alert"); // en utsettelse er ikke en kanalfeil
    const row = await alertRow(t, "recovery_or_passkey");
    expect(row).toMatchObject({ notify_attempts: 0, notify_deferred_count: 1, notified_at: null, notify_lease_until: null, notify_next_attempt_at: null, notify_abandoned_at: null });
    expect(await rig.count("security_alerts", t, "rule_id = 'channel_failure'")).toBe(0);
    // mange utsettelser gir aldri opp og teller aldri som forsøk
    for (let i = 0; i < 12; i += 1) expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary({ deferred: 1, codes: ["delivery_rate_limited"] }));
    expect(await alertRow(t, "recovery_or_passkey")).toMatchObject({ notify_attempts: 0, notify_deferred_count: 13, notified_at: null });
    sink.mode = "ok";
    expect(await rec.dispatchPending({ tenantIds: [t] })).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(await alertRow(t, "recovery_or_passkey")).toMatchObject({ notify_attempts: 1, notify_deferred_count: 13 });
  }, 60_000);

  it("utsettelser brenner aldri taket for et lavalvor-varsel: etter 20 utsettelser er det fortsatt ikke oppgitt, og leveres når budsjettet er fritt", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "rate_limited" });
    const rec = rig.make(sink);
    await rec.record(deviceRevoke(t));
    for (let i = 0; i < 20; i += 1) await rec.dispatchPending({ tenantIds: [t] });
    expect(await alertRow(t, "device_change")).toMatchObject({ notify_attempts: 0, notify_abandoned_at: null });
    sink.mode = "ok";
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
  }, 60_000);
});

describe("D: sveipet går i alvorsrang, på tvers av tenants", () => {
  it("i én tenant sendes kritisk, så høy, så middels - uavhengig av når de oppsto", async () => {
    const t = await rig.freshTenant();
    const none = rig.make(null);
    await none.record(deviceRevoke(t)); // medium (eldst)
    await none.record(escape(t)); // high
    await none.record(recovery(t)); // critical (nyest)
    await rig.makeDue(t);
    const sink = new FakeSink();
    const s = await rig.make(sink).dispatchPending({ tenantIds: [t] });
    expect(s).toMatchObject({ attempted: 3, delivered: 3 });
    expect(sink.calls.map((c) => c.severity)).toEqual(["critical", "high", "medium"]);
  }, 60_000);

  it("på tvers av tenants: et kritisk varsel i tenant Y sendes før et middels varsel i tenant X, selv om X står først i listen", async () => {
    const [x, y] = [await rig.freshTenant(), await rig.freshTenant()];
    const none = rig.make(null);
    await none.record(deviceRevoke(x));
    await none.record(recovery(y));
    await rig.makeDue(x);
    await rig.makeDue(y);
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [x, y] });
    expect(sink.calls.map((c) => `${c.severity}`)).toEqual(["critical", "medium"]);
  }, 60_000);
});

describe("E: record() venter ikke på leveringen som standard (deferred), og inline har en tidsgrense som AVBRYTER kallet (A-L6, B LOW 7)", () => {
  it("deferred: record() returnerer mens sinken holdes igjen; leveringen skjer i bakgrunnen og er ferdig etter flushDeliveries()", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink();
    sink.holdGate();
    const rec = rig.make(sink);
    const result = await Promise.race([rec.record(recovery(t), { delivery: "deferred" }), rig.sleep(3_000).then(() => "hang" as const)]);
    expect(result).not.toBe("hang");
    const res = rig.recorded(result as Awaited<ReturnType<typeof rec.record>>);
    expect(res.status).toBe("recorded");
    expect(res.delivery).toEqual(summary({ scheduled: 1 }));
    await rig.waitFor("bakgrunnslevering startet", () => sink.calls.length === 1);
    expect((await alertRow(t, "recovery_or_passkey"))["notified_at"]).toBeNull();
    sink.releaseGate();
    await rec.flushDeliveries();
    expect((await alertRow(t, "recovery_or_passkey"))["notified_at"]).not.toBeNull();
    expect(sink.calls).toHaveLength(1);
  }, 30_000);

  it("deferred er standard: uten `delivery` venter record() ikke på sinken", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink();
    sink.holdGate();
    const rec = rig.make(sink);
    const raw = rec.raw as unknown as { record(e: unknown, o: unknown): Promise<{ delivery: unknown }> };
    const result = await Promise.race([raw.record(recovery(t), { boundTenantId: t }), rig.sleep(3_000).then(() => "hang" as const)]);
    expect(result).not.toBe("hang");
    sink.releaseGate();
    await rec.flushDeliveries();
    expect(sink.calls).toHaveLength(1);
  }, 30_000);

  it("deferred med en kanal som feiler: hendelsen og varselet er lagret, feilen er synlig i utboks-sporet og channel_failure etter bakgrunnsforsøket", async () => {
    const t = await rig.freshTenant();
    const rec = rig.make(new FakeSink({ mode: "fail" }));
    const res = rig.recorded(await rec.record(recovery(t), { delivery: "deferred" }));
    expect(res.status).toBe("recorded");
    await rec.flushDeliveries();
    expect(await alertRow(t, "recovery_or_passkey")).toMatchObject({ notify_attempts: 1, notify_last_error: "channel_send_failed", notified_at: null });
    expect(await rig.count("security_alerts", t, "rule_id = 'channel_failure'")).toBe(1);
  }, 30_000);

  it("inline med tidsgrense: sinken får et AbortSignal som avbrytes ved tidsavbruddet (ikke bare «slutter å vente»), koden er delivery_timeout og utfallet er ukjent-men-bokført", async () => {
    const t = await rig.freshTenant();
    const sink = new FakeSink({ mode: "hang" });
    const rec = rig.make(sink);
    const res = rig.recorded(await rec.record(recovery(t), { delivery: "inline", deliveryTimeoutMs: 150 }));
    expect(res.delivery).toEqual(summary({ attempted: 1, failed: 1, codes: ["delivery_timeout"], intents: ["health_alert"] }));
    expect(sink.signals).toHaveLength(1);
    expect(sink.signals[0]).toBeDefined();
    expect(sink.signals[0]?.aborted).toBe(true);
    expect(await alertRow(t, "recovery_or_passkey")).toMatchObject({ notify_attempts: 1, notify_last_error: "delivery_timeout", notify_lease_until: null });
  }, 30_000);

  it("en sink som kaster og en sink som svarer med en utrygg kode gir korte, trygge koder og ingen lekkasje", async () => {
    const t = await rig.freshTenant();
    const throwing = rig.recorded(await rig.make(new FakeSink({ mode: "throw" })).record(recovery(t)));
    expect(throwing.delivery.codes).toEqual(["delivery_threw"]);
    expect(JSON.stringify(throwing)).not.toContain("hemmelig");
    await rig.makeDue(t);
    const unsafe = await rig.make(new FakeSink({ mode: "unsafe_code" })).dispatchPending({ tenantIds: [t] });
    expect(unsafe.codes).toEqual(["delivery_failed"]);
    expect(JSON.stringify(await rig.rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]))).not.toContain(UNSAFE_VENDOR_MARKER);
  }, 30_000);
});
