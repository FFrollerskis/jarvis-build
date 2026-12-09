import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityActor, SecurityEvent } from "@jarvis/contracts";
import { SECURITY_ZERO_EVENT_ID, SecurityEventRecorder, type SecurityAlertTriageAuthority, type SecurityAlertTriageRequest } from "@jarvis/core";
import { FakeSink, createMc13aRig, ownerProofFor, summary } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1 (review B MEDIUM-1, A-L1 til A-L3, A-L5, B LOW 4, A-F3): tenantbinding, fail-closed autoritet for å anerkjenne og løse, duplikatsti som leser den lagrede raden, effektiv tid mot bakdatering,
 * eget flomtak per scope og sveipets grenser. Alt mot ekte Postgres 16 og runtime-rollen. Bevist her:
 *  A. `record(event, { boundTenantId })`: manglende binding, en annen tenant og plattform utenfor systemtenanten avvises med kode, og ingenting lagres; ugyldige leveringsvalg avvises.
 *  B. Autoritet: standard nekt alt; en tjeneste eller et system kan aldri anerkjenne/løse; en godkjenner som kaster, svarer rart eller godkjenner en annen person gir ingen stempel; et ikke-levert høyt/kritisk varsel som anerkjennes gir
 *     én revisjonshendelse (`plane.ack_undelivered`) og leveringen fortsetter.
 *  C. Duplikatstien: samme id med annet innhold er `event_id_conflict`; en replay lager aldri varsler (heller ikke etter at varselet er løst).
 *  D. Effektiv tid: en bakdatert hendelse unngår ikke terskelen (11 minutter og 6 døgn tilbake gir varsel); en hendelse som er gammel både etter produsentens tid og lagringstid teller ikke; vindusgrensene i recorderen.
 *  E. Plattform- og organisasjonshendelser i systemtenanten har hvert sitt flomtak og hver sin markør.
 *  F. Per-tenant-låsen blokkerer kun egen tenant; sveipets grenser (limit, tenantIds, katalogfeil, trunkert katalog).
 */
const rig = createMc13aRig("mc13a-auth", "a300");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, evt, make, rows, count, recorded, uuid } = rig;
const person = (ref = "p-owner"): SecurityActor => ({ kind: "person", ref });
const escape = (t: string): SecurityEvent => evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" });
const recovery = (t: string): SecurityEvent => evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "high" });
const deviceRevoke = (t: string): SecurityEvent => evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });
const stateOf = async (id: string): Promise<Record<string, unknown>> => (await rows("SELECT state, acknowledged_at, notified_at, notify_attempts FROM security_alerts WHERE alert_id = $1", [id]))[0]!;

/**
 * Venter til tidspunktet `offsetMs` før nå er trygt midt inne i en bøtte på `windowMs` (minst 15 s fra begge grenser): to hendelser etter hverandre havner da i samme bøtte, ellers kunne en bøttegrense gi to varsler i stedet for ett.
 * Regelvinduet bøtter på EFFEKTIV tid (produsentens tid, eller lagringstid minus fem minutter for en bakdatert hendelse), så `offsetMs` er hvor langt bak i tid den effektive tiden ligger.
 */
async function insideBucket(offsetMs: number, windowMs = 600_000, marginMs = 15_000): Promise<void> {
  const phase = (((Date.now() - offsetMs) % windowMs) + windowMs) % windowMs;
  if (phase < marginMs) await rig.sleep(marginMs - phase + 200);
  else if (phase > windowMs - marginMs) await rig.sleep(windowMs - phase + marginMs + 200);
}

/** En godkjenner som husker alle forespørsler og svarer det `decide` sier. */
function probe(decide: (r: SecurityAlertTriageRequest) => unknown): { calls: SecurityAlertTriageRequest[]; authority: SecurityAlertTriageAuthority } {
  const calls: SecurityAlertTriageRequest[] = [];
  return { calls, authority: { authorize: (r) => { calls.push(r); return decide(r) as never; } } };
}
const approveSelf = (r: SecurityAlertTriageRequest): unknown => ({ allow: true, person_ref: r.actor.ref });

describe("A: tenanten kommer fra kallerens kontekst (boundTenantId), aldri fra nyttelasten (B MEDIUM-1, A-L1)", () => {
  it("uten en gyldig binding (manglende, tom, feil type, utrygg form) avvises hendelsen med tenant_binding_missing, og ingenting lagres", async () => {
    const t = await freshTenant();
    const rec = make().raw;
    for (const options of [undefined, {}, { boundTenantId: "" }, { boundTenantId: 5 }, { boundTenantId: "a b" }, { boundTenantId: null }, { boundTenantId: "x".repeat(101) }]) {
      await expect(rec.record(evt(t), options as never), JSON.stringify(options)).rejects.toMatchObject({ code: "tenant_binding_missing" });
    }
    expect(await count("security_events", t)).toBe(0);
  });

  it("en org-hendelse for en ANNEN tenant enn den bundne avvises (tenant_mismatch), og ingenting lagres hos noen av dem; riktig binding lagrer", async () => {
    const [a, b] = [await freshTenant(), await freshTenant()];
    const rec = make().raw;
    await expect(rec.record(evt(b), { boundTenantId: a, delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    await expect(rec.record(evt(a), { boundTenantId: b, delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    expect((await count("security_events", a)) + (await count("security_events", b))).toBe(0);
    expect(recorded(await rec.record(evt(b), { boundTenantId: b, delivery: "inline" })).status).toBe("recorded");
    expect(await count("security_events", b)).toBe(1);
    expect(await count("security_events", a)).toBe(0);
  });

  it("plattformhendelser godtas kun fra systemtenanten; en vanlig tenant (eller en org-hendelse bundet til systemtenanten) avvises, og uten systemtenant gjelder platform_scope_unavailable", async () => {
    const t = await freshTenant();
    const platform = (): SecurityEvent => evt(t, { scope: { kind: "platform" }, action: "audit.checkpoint_failure", actor: { kind: "service", ref: "audit-verifier" }, source: "audit_verifier", reason: "checkpoint_invalid", risk: "high" });
    const rec = make().raw;
    await expect(rec.record(platform(), { boundTenantId: t, delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    await expect(rec.record(evt(t), { boundTenantId: rig.systemTenant, delivery: "inline" })).rejects.toMatchObject({ code: "tenant_mismatch" });
    expect(await count("security_events", t)).toBe(0);
    const stored = recorded(await rec.record(platform(), { boundTenantId: rig.systemTenant, delivery: "inline" }));
    expect(stored.status).toBe("recorded");
    expect((await rows("SELECT scope, tenant_id FROM security_events WHERE event_id = $1", [stored.event_id]))[0]).toEqual({ scope: "platform", tenant_id: rig.systemTenant });
    const noSystem = make(new FakeSink(), { platformTenantId: undefined }).raw;
    await expect(noSystem.record(platform(), { boundTenantId: t, delivery: "inline" })).rejects.toMatchObject({ code: "platform_scope_unavailable" });
  });

  it("ugyldige leveringsvalg avvises med delivery_option_invalid før noe lagres (ukjent modus, tidsgrense under 100 ms, ikke-heltall, over halve leasen); grensene er lov", async () => {
    const t = await freshTenant();
    const rec = make().raw;
    const bad: unknown[] = [{ delivery: "later" }, { delivery: "" }, { delivery: 1 }, { deliveryTimeoutMs: 99 }, { deliveryTimeoutMs: 1.5 }, { deliveryTimeoutMs: Number.NaN }, { deliveryTimeoutMs: -1 }, { deliveryTimeoutMs: 60_001 }];
    for (const over of bad) await expect(rec.record(evt(t), { boundTenantId: t, ...(over as object) }), JSON.stringify(over)).rejects.toMatchObject({ code: "delivery_option_invalid" });
    expect(await count("security_events", t)).toBe(0);
    for (const ms of [100, 60_000]) expect(recorded(await rec.record(evt(t), { boundTenantId: t, delivery: "inline", deliveryTimeoutMs: ms })).status).toBe("recorded");
    expect(recorded(await rec.record(evt(t), { boundTenantId: t, delivery: "deferred" })).status).toBe("recorded");
  });
});

describe("B: anerkjenne og løse er fail-closed (B MEDIUM-1, A-L2, A-L3)", () => {
  it("uten konfigurert autoritet nektes alt: ack og resolve gir not_authorized uansett bevis, varselet er uendret og ingen revisjonshendelse skrives", async () => {
    const t = await freshTenant();
    const bare = new SecurityEventRecorder({ pool: rig.db.appPool, platformTenantId: rig.systemTenant, sink: new FakeSink(), log: () => undefined });
    const id = recorded(await bare.record(escape(t), { boundTenantId: t, delivery: "inline" })).alerts[0]!.alert_id;
    for (const proof of [ownerProofFor(person()), "hva-som-helst", undefined, { allow: true }]) {
      await expect(bare.acknowledgeAlert(t, id, person(), "under_investigation", proof)).rejects.toMatchObject({ code: "not_authorized" });
    }
    await expect(bare.resolveAlert(t, id, person(), "mitigated", ownerProofFor(person()))).rejects.toMatchObject({ code: "not_authorized" });
    expect(await stateOf(id)).toMatchObject({ state: "open", acknowledged_at: null });
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(0);
  });

  it("en injisert godkjenner får nøyaktig forespørselen (operasjon, tenant, varsel, aktør, årsak, bevis); et bevis for en annen person gir ingen stempel, og riktig bevis stempler personen", async () => {
    const t = await freshTenant();
    const p = probe((r) => (r.proof === `bevis-for-${r.actor.ref}` ? { allow: true, person_ref: r.actor.ref } : { allow: false, code: "bad_proof" }));
    const rec = make(new FakeSink(), { triageAuthority: p.authority });
    const id = recorded(await rec.record(escape(t))).alerts[0]!.alert_id;
    await expect(rec.acknowledgeAlert(t, id, person("p-owner"), "under_investigation", "bevis-for-noen-andre")).rejects.toMatchObject({ code: "not_authorized" });
    expect(await stateOf(id)).toMatchObject({ state: "open" });
    const ack = await rec.acknowledgeAlert(t, id, person("p-owner"), "under_investigation", "bevis-for-p-owner");
    expect(ack.acknowledged).toMatchObject({ by: { kind: "person", ref: "p-owner" }, reason_code: "under_investigation" });
    const done = await rec.resolveAlert(t, id, person("p-owner"), "mitigated", "bevis-for-p-owner");
    expect(done.state).toBe("resolved");
    expect(p.calls.map((c) => [c.operation, c.tenant_id, c.alert_id, c.actor, c.reason, c.proof])).toEqual([
      ["acknowledge", t, id, person("p-owner"), "under_investigation", "bevis-for-noen-andre"],
      ["acknowledge", t, id, person("p-owner"), "under_investigation", "bevis-for-p-owner"],
      ["resolve", t, id, person("p-owner"), "mitigated", "bevis-for-p-owner"]
    ]);
  });

  it("en godkjenner som godkjenner en ANNEN person, svarer rart, kaster eller avviser gir not_authorized og ingen endring (fail-closed)", async () => {
    const t = await freshTenant();
    const id = recorded(await make(new FakeSink()).record(escape(t))).alerts[0]!.alert_id;
    const decisions: unknown[] = [
      { allow: true, person_ref: "p-en-annen" }, { allow: false }, { allow: false, code: "x" }, { allow: "true", person_ref: "p-owner" }, { allow: 1, person_ref: "p-owner" }, { person_ref: "p-owner" }, { allow: true },
      { allow: true, person_ref: 5 }, null, undefined, "allow", 42, [], true
    ];
    for (const decision of decisions) {
      const rec = make(new FakeSink(), { triageAuthority: { authorize: () => decision as never } });
      await expect(rec.acknowledgeAlert(t, id, person(), "under_investigation", "x"), JSON.stringify(decision)).rejects.toMatchObject({ code: "not_authorized" });
    }
    const throwing: SecurityAlertTriageAuthority[] = [{ authorize: () => { throw new Error("nede"); } }, { authorize: () => Promise.reject(new Error("nede")) }];
    for (const authority of throwing) {
      await expect(make(new FakeSink(), { triageAuthority: authority }).acknowledgeAlert(t, id, person(), "under_investigation", "x")).rejects.toMatchObject({ code: "not_authorized" });
    }
    expect(await stateOf(id)).toMatchObject({ state: "open", acknowledged_at: null });
  });

  it("en tjeneste, et system eller en ugyldig aktør/årsak avvises FØR godkjenneren spørres (den kalles aldri); kun en PERSON kan stemple", async () => {
    const t = await freshTenant();
    const p = probe(approveSelf);
    const rec = make(new FakeSink(), { triageAuthority: p.authority });
    const id = recorded(await rec.record(escape(t))).alerts[0]!.alert_id;
    for (const kind of ["service", "system"]) {
      await expect(rec.acknowledgeAlert(t, id, { kind, ref: "svc-1" } as never, "mitigated", "x"), kind).rejects.toMatchObject({ code: "actor_not_person" });
      await expect(rec.resolveAlert(t, id, { kind, ref: "svc-1" } as never, "mitigated", "x"), kind).rejects.toMatchObject({ code: "actor_not_person" });
    }
    await expect(rec.acknowledgeAlert(t, id, { kind: "robot", ref: "x" } as never, "mitigated", "x")).rejects.toMatchObject({ code: "invalid_actor" });
    await expect(rec.acknowledgeAlert(t, id, { kind: "person", ref: "a b" }, "mitigated", "x")).rejects.toMatchObject({ code: "invalid_actor" });
    await expect(rec.acknowledgeAlert(t, id, { kind: "person", ref: "a".repeat(40) }, "mitigated", "x")).rejects.toMatchObject({ code: "invalid_actor" }); // kjørelengde-regelen
    await expect(rec.acknowledgeAlert(t, id, person(), "fordi jeg sier det" as never, "x")).rejects.toMatchObject({ code: "invalid_reason" });
    await expect(rec.acknowledgeAlert(t, id, null as never, "mitigated", "x")).rejects.toMatchObject({ code: "invalid_actor" });
    expect(p.calls).toEqual([]);
    expect(await stateOf(id)).toMatchObject({ state: "open" });
  });

  it("en token-lignende aktørreferanse lagres aldri i stemplet (secret_detected), selv om godkjenneren sier ja; ingenting endres", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink(), { triageAuthority: probe(approveSelf).authority });
    const id = recorded(await rec.record(escape(t))).alerts[0]!.alert_id;
    const tokenLike = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    await expect(rec.acknowledgeAlert(t, id, person(tokenLike), "under_investigation", "x")).rejects.toMatchObject({ code: "secret_detected" });
    expect(await stateOf(id)).toMatchObject({ state: "open", acknowledged_at: null });
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(0);
  });

  it("et IKKE-LEVERT høyt varsel som anerkjennes gir ÉN revisjonshendelse (plane.ack_undelivered) i samme transaksjon, og leveringen fortsetter til varselet er levert", async () => {
    const t = await freshTenant();
    const id = recorded(await make(null).record(escape(t))).alerts[0]!.alert_id; // ingen sink: varselet lagres, leveringen feiler synlig
    expect(await stateOf(id)).toMatchObject({ notified_at: null });
    const ack = await make(new FakeSink()).acknowledgeAlert(t, id, person("p-owner"), "under_investigation");
    expect(ack.state).toBe("acknowledged");
    const events = await rows("SELECT action, risk, reason, source, actor_kind, actor_ref, correlation_id, detail, scope FROM security_events WHERE tenant_id = $1 AND action = 'plane.ack_undelivered'", [t]);
    expect(events).toEqual([{ action: "plane.ack_undelivered", risk: "high", reason: "other", source: "security_event_plane", actor_kind: "person", actor_ref: "p-owner", correlation_id: id, detail: { target_kind: "alert", target_ref: id }, scope: "org" }]);
    // «sett» er ikke «levert»: et anerkjent høyt varsel sendes fortsatt av sveipet
    const sink = new FakeSink();
    const rec = make(sink);
    await rig.makeDue(t, id);
    const sweep = await rec.dispatchPending({ tenantIds: [t] });
    expect(sweep).toMatchObject({ attempted: 1, delivered: 1 });
    expect(sink.calls.map((c) => c.alert_id)).toEqual([id]);
    expect(await stateOf(id)).toMatchObject({ state: "acknowledged" });
    expect((await stateOf(id))["notified_at"]).not.toBeNull();
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(1); // ikke en gang til
  });

  it("revisjonshendelsen skrives kun for et ikke-levert høyt/kritisk varsel: ikke for et levert, ikke for et middels, ikke ved løsning; og et anerkjent MIDDELS varsel sendes ikke", async () => {
    const t = await freshTenant();
    // levert (kritisk): ingen hendelse
    const delivered = recorded(await make(new FakeSink()).record(recovery(t))).alerts[0]!.alert_id;
    expect((await stateOf(delivered))["notified_at"]).not.toBeNull();
    await make(new FakeSink()).acknowledgeAlert(t, delivered, person(), "reviewed_benign");
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(0);
    // ikke levert, middels: ingen hendelse, og sveipet sender det ikke etter at det er sett
    const medium = recorded(await make(null).record(deviceRevoke(t))).alerts[0]!.alert_id;
    expect((await stateOf(medium))["notified_at"]).toBeNull();
    await make(new FakeSink()).acknowledgeAlert(t, medium, person(), "reviewed_benign");
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(0);
    await rig.makeDue(t, medium);
    const sink = new FakeSink();
    expect(await make(sink).dispatchPending({ tenantIds: [t] })).toMatchObject({ attempted: 0, delivered: 0 });
    expect(sink.calls).toEqual([]);
    // ikke levert, kritisk: ack gir hendelse; løsning gir ingen ny
    const critical = recorded(await make(null).record(recovery(t))).alerts[0]!.alert_id;
    await make(new FakeSink()).acknowledgeAlert(t, critical, person(), "under_investigation");
    await make(new FakeSink()).resolveAlert(t, critical, person(), "mitigated");
    const audit = await rows("SELECT risk FROM security_events WHERE tenant_id = $1 AND action = 'plane.ack_undelivered'", [t]);
    expect(audit).toEqual([{ risk: "critical" }]);
  });

  it("et høyt varsel UTEN meldingskrav (kun health_alert) har ingenting å levere: en anerkjennelse skriver ingen revisjonshendelse", async () => {
    const t = await freshTenant();
    const alertId = uuid();
    await rows(
      `INSERT INTO security_alerts (tenant_id, alert_id, scope, rule_id, dedupe_key, severity, first_event_id, event_count, window_start, window_end, minimum_response)
       VALUES ($1, $2, 'org', 'channel_failure', $3, 'high', $4, 1, now(), now(), ARRAY['health_alert']::text[])`,
      [t, alertId, `channel_failure:stalled:org:${t}:1`, SECURITY_ZERO_EVENT_ID]
    );
    expect(await stateOf(alertId)).toMatchObject({ state: "open", notified_at: null });
    expect((await rows("SELECT notify_required FROM security_alerts WHERE alert_id = $1", [alertId]))[0]).toEqual({ notify_required: false });
    expect((await make(new FakeSink()).acknowledgeAlert(t, alertId, person(), "reviewed_benign")).state).toBe("acknowledged");
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(0);
  });

  it("revisjonshendelsen teller ikke mot flomtakene (den er en markør, ikke last): tenanttaket rommer like mange produsenthendelser etter anerkjennelsen, og først den neste stenges", async () => {
    const t = await freshTenant();
    const FLOOD = { per_action_cap: 10, tenant_cap: 20, critical_reserve: 5 };
    const rec = make(new FakeSink(), { flood: FLOOD });
    const id = recorded(await make(null, { flood: FLOOD }).record(escape(t))).alerts[0]!.alert_id; // produsenthendelse nr. 1
    await make(new FakeSink(), { flood: FLOOD }).acknowledgeAlert(t, id, person(), "under_investigation");
    expect(await count("security_events", t, "action = 'plane.ack_undelivered'")).toBe(1);
    // 19 til gir nøyaktig tenanttaket (20) når markøren ikke teller: 9 org.switch (ulike aktører, ingen byge) og 10 class_d.deny (handlingstaket 10)
    for (let i = 0; i < 9; i += 1) expect(recorded(await rec.record(evt(t, { action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "person", ref: `p-sw${i}` } }))).status, `org.switch ${i}`).toBe("recorded");
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(evt(t, { action: "class_d.deny" }))).status, `class_d.deny ${i}`).toBe("recorded");
    expect(recorded(await rec.record(deviceRevoke(t)))).toMatchObject({ status: "flooded", suppressed: "tenant_cap" });
  });
});

describe("C: duplikatstien leser den lagrede raden (A-L3)", () => {
  it("samme event_id med ANNET innhold avvises (event_id_conflict), felt for felt, og endrer verken raden eller varslene; en identisk (også omordnet) replay er duplicate", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink());
    const original = evt(t, { action: "class_d.deny", risk: "low", detail: { attempts: 2, channel: "web" }, device_ref: "d-1" });
    expect(recorded(await rec.record(original)).status).toBe("recorded");
    const withoutDetail: Record<string, unknown> = { ...original };
    delete withoutDetail["detail"];
    const withoutDevice: Record<string, unknown> = { ...original };
    delete withoutDevice["device_ref"];
    const variants: Array<[string, unknown]> = [
      ["handling", { ...original, action: "class_d.replay" }], ["risiko", { ...original, risk: "high" }], ["aktør", { ...original, actor: { kind: "person", ref: "p-2" } }], ["aktørtype", { ...original, actor: { kind: "service", ref: "p-1" } }],
      ["årsak", { ...original, reason: "other" }], ["kilde", { ...original, source: "device_authority" }], ["tidspunkt", { ...original, occurred_at: new Date(Date.parse(original.occurred_at) + 1).toISOString() }],
      ["korrelasjon", { ...original, correlation_id: "corr-annen" }], ["enhet", { ...original, device_ref: "d-2" }], ["uten enhet", withoutDevice], ["detalj", { ...original, detail: { attempts: 3, channel: "web" } }],
      ["uten detalj", withoutDetail]
    ];
    for (const [name, variant] of variants) await expect(rec.record(variant), name).rejects.toMatchObject({ code: "event_id_conflict" });
    expect(await count("security_events", t)).toBe(1);
    expect(await count("security_alerts", t)).toBe(0);
    expect((await rows("SELECT action, risk, actor_ref, device_ref FROM security_events WHERE event_id = $1", [original.event_id]))[0]).toEqual({ action: "class_d.deny", risk: "low", actor_ref: "p-1", device_ref: "d-1" });
    const reordered = { ...Object.fromEntries(Object.entries(original).reverse()), detail: { channel: "web", attempts: 2 } };
    expect(recorded(await rec.record(reordered)).status).toBe("duplicate");
    expect(recorded(await rec.record(original)).status).toBe("duplicate");
    expect(await count("security_events", t)).toBe(1);
  });

  it("en replay lager ALDRI varsler: heller ikke etter at varselet er løst (A R7a); den gir de eksisterende varslene tilbake, uten ny levering", async () => {
    const t = await freshTenant();
    const sink = new FakeSink();
    const rec = make(sink);
    const event = escape(t);
    const first = recorded(await rec.record(event));
    const alertId = first.alerts[0]!.alert_id;
    expect(first.delivery).toEqual(summary({ attempted: 1, delivered: 1 }));
    const replay = recorded(await rec.record(event));
    expect(replay.status).toBe("duplicate");
    expect(replay.alerts).toEqual([{ alert_id: alertId, rule_id: "tenant_escape_attempt", severity: "high", state: "open", count: 1, created: false, escalated: false }]);
    expect(replay.delivery).toEqual(summary());
    expect(sink.calls).toHaveLength(1);
    await rec.acknowledgeAlert(t, alertId, person(), "reviewed_confirmed");
    await rec.resolveAlert(t, alertId, person(), "mitigated");
    const afterResolve = recorded(await rec.record(event));
    expect(afterResolve.status).toBe("duplicate");
    expect(afterResolve.alerts).toEqual([{ alert_id: alertId, rule_id: "tenant_escape_attempt", severity: "high", state: "resolved", count: 1, created: false, escalated: false }]);
    expect(await count("security_alerts", t)).toBe(1); // ingen nytt varsel av en replay
    expect(sink.calls).toHaveLength(1);
    // en NY hendelse (annen id) er derimot nytt bevis og gir et nytt varsel
    expect(recorded(await rec.record(escape(t))).alerts[0]!.created).toBe(true);
    expect(await count("security_alerts", t)).toBe(2);
  });

  it("en replay under terskelen gir ingen varsel; en replay mens varselet er levende gir ingen ny opprettelse eller økning av antallet", async () => {
    const t = await freshTenant();
    await insideBucket(1_000);
    const rec = make(new FakeSink());
    const first = evt(t);
    expect(recorded(await rec.record(first)).alerts).toEqual([]);
    expect(recorded(await rec.record(first)).alerts).toEqual([]);
    for (let i = 0; i < 2; i += 1) await rec.record(evt(t));
    const [{ alert_id }] = (await rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1", [t])) as [{ alert_id: string }];
    const countBefore = (await rows("SELECT event_count FROM security_alerts WHERE alert_id = $1", [alert_id]))[0]!["event_count"];
    const replay = recorded(await rec.record(first));
    expect(replay.status).toBe("duplicate");
    expect(replay.alerts[0]).toMatchObject({ alert_id, created: false, escalated: false });
    expect((await rows("SELECT event_count FROM security_alerts WHERE alert_id = $1", [alert_id]))[0]!["event_count"]).toBe(countBefore);
  }, 120_000);
});

describe("D: effektiv tid - en bakdatert hendelse unngår ikke terskelen (A-L5, B LOW 4)", () => {
  /** Fyller inn gamle rader (stempel-triggeren er av): occurred_at og recorded_at settes eksplisitt, så lagringstiden er like gammel som hendelsen. */
  async function insertOld(t: string, action: string, actorRef: string, atMs: number, n: number): Promise<void> {
    const pool = rig.db.adminPool;
    await pool.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
    try {
      for (let i = 0; i < n; i += 1) {
        await pool.query(
          `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
           VALUES ($1, $2, 'org', $3, 'low', 'other', 'policy_gateway', 'person', $4, $5, $6::timestamptz, $6::timestamptz)`, [t, uuid(), action, actorRef, `old-${i}`, new Date(atMs).toISOString()]
        );
      }
    } finally {
      await pool.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
    }
  }

  it("tre klasse D-nekt datert 11 minutter tilbake (vinduet er 10) gir ETT varsel når de lagres nå", async () => {
    const t = await freshTenant();
    const rec = make(new FakeSink());
    for (let i = 0; i < 2; i += 1) expect(recorded(await rec.record(evt(t, { action: "class_d.deny" }, 11 * 60_000 + i))).alerts).toEqual([]);
    const third = recorded(await rec.record(evt(t, { action: "class_d.deny" }, 11 * 60_000 + 2)));
    expect(third.alerts).toHaveLength(1);
    expect(third.alerts[0]).toMatchObject({ rule_id: "class_d_repeated_deny", severity: "high", count: 3, created: true });
    expect((await rows("SELECT window_start <= window_end AS ok FROM security_alerts WHERE tenant_id = $1", [t]))[0]).toEqual({ ok: true });
  });

  it("seks mislykkede innlogginger datert seks dager tilbake gir varsel (ikke stille ignorert), og det utvides av den sjette", async () => {
    const t = await freshTenant();
    await insideBucket(300_000);
    const rec = make(new FakeSink());
    const login = (): SecurityEvent => evt(t, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: "p-bakdatert" } }, 6 * 24 * 3_600_000);
    for (let i = 0; i < 4; i += 1) expect(recorded(await rec.record(login())).alerts).toEqual([]);
    expect(recorded(await rec.record(login())).alerts[0]).toMatchObject({ rule_id: "auth_failures", count: 5, created: true });
    expect(recorded(await rec.record(login())).alerts[0]).toMatchObject({ rule_id: "auth_failures", count: 6, created: false });
  }, 120_000);

  it("kontroll: rader som er gamle BÅDE etter produsentens tid og etter lagringstid teller ikke (effektiv tid løfter ikke gamle hendelser), og vindusgrensen er halvåpen", async () => {
    const T = Date.now();
    const clock = (): number => T;
    const login = (t: string): SecurityEvent => evt(t, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: "p-grense" }, occurred_at: new Date(T - 1_000).toISOString() });
    // 4 gamle rader nøyaktig ett vindu (10 min) gamle: UTE; den femte alene gir ingen varsel
    const out = await freshTenant();
    await insertOld(out, "auth.login_failed", "p-grense", T - 600_000, 4);
    expect(recorded(await make(new FakeSink(), { clock }).record(login(out))).alerts).toEqual([]);
    // 4 gamle rader ett millisekund INNENFOR vinduet: INNE; den femte gir varsel (A R2a)
    const inside = await freshTenant();
    await insertOld(inside, "auth.login_failed", "p-grense", T - 599_999, 4);
    expect(recorded(await make(new FakeSink(), { clock }).record(login(inside))).alerts[0]).toMatchObject({ rule_id: "auth_failures", count: 5, created: true });
    // 4 rader 8 minutter tilbake (midt i vinduet): INNE
    const middle = await freshTenant();
    await insertOld(middle, "auth.login_failed", "p-grense", T - 8 * 60_000, 4);
    expect(recorded(await make(new FakeSink(), { clock }).record(login(middle))).alerts[0]).toMatchObject({ rule_id: "auth_failures", count: 5 });
    // 4 rader en time tilbake: UTE
    const old = await freshTenant();
    await insertOld(old, "auth.login_failed", "p-grense", T - 3_600_000, 4);
    expect(recorded(await make(new FakeSink(), { clock }).record(login(old))).alerts).toEqual([]);
  });

  it("terskelen per aktør (A R2a): 4 hendelser gir ingen varsel, 5 ett, 6 utvider det; en annen aktør teller for seg", async () => {
    const t = await freshTenant();
    await insideBucket(1_000);
    const rec = make(new FakeSink());
    const login = (actor: string): SecurityEvent => evt(t, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: actor } });
    for (let i = 0; i < 4; i += 1) expect(recorded(await rec.record(login("p-a"))).alerts).toEqual([]);
    expect(recorded(await rec.record(login("p-b"))).alerts).toEqual([]);
    const fifth = recorded(await rec.record(login("p-a")));
    expect(fifth.alerts[0]).toMatchObject({ rule_id: "auth_failures", count: 5, created: true });
    expect(recorded(await rec.record(login("p-a"))).alerts[0]).toMatchObject({ count: 6, created: false });
    expect(await count("security_alerts", t, "rule_id = 'auth_failures'")).toBe(1);
  }, 120_000);
});

describe("E: plattform- og organisasjonshendelser i systemtenanten har hvert sitt flomtak og hver sin markør (A-F3)", () => {
  it("org-taket for en handling i systemtenanten stenger ikke plattformhendelser av samme handling, og hver scope får sin egen flom-markør", async () => {
    const sys = await freshTenant(); // en egen «systemtenant» så andre tester ikke teller med
    const FLOOD = { per_action_cap: 10, tenant_cap: 20, critical_reserve: 5 };
    const rec = make(new FakeSink(), { flood: FLOOD, platformTenantId: sys }).raw;
    const org = (i: number): SecurityEvent => evt(sys, { action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "person", ref: `p-org${i}` } });
    const platform = (i: number): SecurityEvent => evt(sys, { scope: { kind: "platform" }, action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "service", ref: `svc-pf${i}` } });
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(org(i), { boundTenantId: sys, delivery: "inline" })).status).toBe("recorded");
    const orgFlood = recorded(await rec.record(org(10), { boundTenantId: sys, delivery: "inline" }));
    expect(orgFlood).toMatchObject({ status: "flooded", suppressed: "action_cap" });
    // plattformscope har sin egen teller: den første plattformhendelsen slippes inn selv om org-taket er nådd
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(platform(i), { boundTenantId: sys, delivery: "inline" })).status, `plattform ${i}`).toBe("recorded");
    const platformFlood = recorded(await rec.record(platform(10), { boundTenantId: sys, delivery: "inline" }));
    expect(platformFlood).toMatchObject({ status: "flooded", suppressed: "action_cap" });
    const markers = await rows("SELECT scope, event_id FROM security_events WHERE tenant_id = $1 AND action = 'plane.flood' ORDER BY scope", [sys]);
    expect(markers.map((m) => m["scope"])).toEqual(["org", "platform"]);
    expect(new Set(markers.map((m) => m["event_id"])).size).toBe(2);
    expect(await count("security_events", sys, "scope = 'platform' AND action = 'org.switch'")).toBe(10);
    expect(await count("security_events", sys, "scope = 'org' AND action = 'org.switch'")).toBe(10);
    // hver scope har sitt eget flom-varsel (scope står på varselet)
    expect((await rows("SELECT scope FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'event_flood' ORDER BY scope", [sys])).map((r) => r["scope"])).toEqual(["org", "platform"]);
  });
});

describe("F: per-tenant-lås og sveipets grenser", () => {
  const lockKey = (tenant: string): string => `jarvis.security-event-plane:${tenant}`;
  async function holdLock(tenant: string): Promise<() => Promise<void>> {
    const client = await rig.db.adminPool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey(tenant)]);
    return async () => {
      await client.query("COMMIT");
      client.release();
    };
  }

  it("mens en annen transaksjon holder tenant X sin lås blokkerer record() for X, men IKKE for Y (A R17: låsen er per tenant)", async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const rec = make(new FakeSink());
    const release = await holdLock(x);
    let xDone = false;
    const px = rec.record(evt(x)).then((r) => {
      xDone = true;
      return r;
    });
    const py = await rec.record(evt(y)); // går rett gjennom
    expect(recorded(py).status).toBe("recorded");
    await rig.sleep(400);
    expect(xDone, "X er fortsatt blokkert av den holdte låsen").toBe(false);
    expect(await count("security_events", x)).toBe(0);
    await release();
    expect(recorded(await px).status).toBe("recorded");
    expect(await count("security_events", x)).toBe(1);
  });

  async function pendingHigh(t: string, n: number): Promise<string[]> {
    const failing = make(new FakeSink({ mode: "fail" }));
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push(recorded(await failing.record(escape(t))).alerts[0]!.alert_id);
    await rig.makeDue(t);
    return ids;
  }

  it("`limit` er klemt til 1-200 per tenant: 0 og negative gir ett forsøk i stedet for feil, 2 gir to, og en urimelig stor verdi går bra", async () => {
    const t = await freshTenant();
    await pendingHigh(t, 4);
    for (const limit of [-5, 0, 1]) {
      await rig.makeDue(t);
      const s = await make(new FakeSink()).dispatchPending({ tenantIds: [t], limit });
      expect(s, `limit ${limit}`).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
      expect(s.codes).toEqual([]);
    }
    await rig.makeDue(t);
    expect(await make(new FakeSink()).dispatchPending({ tenantIds: [t], limit: 2 })).toMatchObject({ attempted: 1, delivered: 1 }); // kun ett varsel igjen etter de tre første
    const t2 = await freshTenant();
    await pendingHigh(t2, 3);
    expect(await make(new FakeSink()).dispatchPending({ tenantIds: [t2], limit: 2 })).toMatchObject({ attempted: 2, delivered: 2 });
    await rig.makeDue(t2);
    expect(await make(new FakeSink()).dispatchPending({ tenantIds: [t2], limit: 1_000_000 })).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
  });

  it("`tenantIds` begrenser sveipet til de oppgitte tenantene; en tom liste gjør ingenting", async () => {
    const [a, b] = [await freshTenant(), await freshTenant()];
    await pendingHigh(a, 1);
    await pendingHigh(b, 1);
    const sink = new FakeSink();
    expect(await make(sink).dispatchPending({ tenantIds: [] })).toEqual(summary());
    expect(await make(sink).dispatchPending({ tenantIds: [a] })).toMatchObject({ attempted: 1, delivered: 1 });
    expect(sink.calls.map((c) => c.scope)).toEqual([{ kind: "org", tenant_id: a }]);
    expect((await rows("SELECT notified_at IS NULL AS pending FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'tenant_escape_attempt'", [b]))[0]).toEqual({ pending: true });
  });

  it("en katalog som svikter gir en synlig kode og health_alert (aldri en stille tom kjøring)", async () => {
    const rec = make(new FakeSink(), { listTenantIds: () => Promise.reject(new Error("katalogen er nede")) });
    const s = await rec.dispatchPending();
    expect(s).toMatchObject({ attempted: 0, failed: 1, codes: ["dispatch_catalog_failed"], intents: ["health_alert"] });
  });

  it("sveipet når en tenant langt ute i katalogen (etter de 100 første, under taket på 1000) og melder da ingen trunkering (egen mutant: katalogtaket 1000 -> 100)", async () => {
    await rig.rows("INSERT INTO tenants (tenant_id, name, kind) SELECT 'zz-cat-' || lpad(g::text, 3, '0'), 'zz-cat-' || g, 'business' FROM generate_series(0, 119) g ON CONFLICT DO NOTHING");
    const last = "zz-cat-119"; // sorterer sist i katalogen
    await pendingHigh(last, 1);
    const sink = new FakeSink();
    const s = await make(sink).dispatchPending();
    expect(s.codes).not.toContain("tenant_catalog_truncated");
    expect(sink.calls.map((c) => c.scope)).toContainEqual({ kind: "org", tenant_id: last });
    expect((await rows("SELECT notified_at IS NOT NULL AS delivered FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'tenant_escape_attempt'", [last]))[0]).toEqual({ delivered: true });
  }, 120_000);

  it("en trunkert tenantkatalog (1000 tenants, funksjonens eget tak) er SYNLIG: koden tenant_catalog_truncated står i sammendraget (A-I4); en egen liste gir aldri koden", async () => {
    await rig.rows("INSERT INTO tenants (tenant_id, name, kind) SELECT 't-mass-' || g, 't-mass-' || g, 'business' FROM generate_series(1, 1000) g ON CONFLICT DO NOTHING");
    const s = await make(new FakeSink()).dispatchPending();
    expect(s.codes).toContain("tenant_catalog_truncated");
    const own = await make(new FakeSink(), { listTenantIds: () => Promise.resolve(["t-ingen"]) }).dispatchPending();
    expect(own.codes).not.toContain("tenant_catalog_truncated");
  }, 180_000);
});
