import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSignal } from "@jarvis/contracts";
import { ConnectionAccessGate, ConnectionGateConfigError, DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS, DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS, type ConnectionGateOutcome, type ConnectionGateRequest } from "../src/index.ts";
import type { ConnectionAuditEntry, ConnectionAuditSink, ConnectionAuditSubject } from "../src/connections/types.ts";
import { FakeConnectionReader, MemoryConnectionAuditSink, RecordingConnectionSignalSink, connectionRow, testCatalog } from "./support/connections-fakes.ts";

/**
 * WP-MC6a fiks-runde 1 (F4, LOW): BEGRENSET dedupe av porten sin revisjon og signal. En travel løkke mot en stoppet tilkobling skrev tidligere én `connection.denied`-rad og ett signal per kall.
 * Nå: første nektelse per (tenant, tilkobling eller connector, kode, modus) og vindu (standard 60 s, fra den sist LAGREDE hendelsen) revideres og signaleres, gjentakelser telles, og neste lagrede hendelse bærer `suppressed_count`.
 * Selve avgjørelsen er UENDRET (hvert kall nektes). Alt med en injisert klokke og fake sinker (ingen database, ingen timer). Mot ekte Postgres og ekte Tool Gateway: `modules/tool-gateway/test/wpmc6a-fix1-deny-wins.test.ts`.
 */
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const WINDOW = DEFAULT_CONNECTION_GATE_DEDUPE_WINDOW_MS;
const catalog = testCatalog();
const DENY: ConnectionGateOutcome = { kind: "deny", reason: "connection_unavailable" };
const LEGACY: ConnectionGateOutcome = { kind: "legacy" };

const req = (over: Partial<ConnectionGateRequest> = {}): ConnectionGateRequest => ({
  tenant_id: "tenant-a", person_id: "p-1", tool_id: "slack", action: "send_message", action_class: "B", credential_ref: "JARVIS_SLACK_BOT_TOKEN", ...over
});

interface Rig {
  gate: ConnectionAccessGate;
  reader: FakeConnectionReader;
  audit: MemoryConnectionAuditSink;
  signals: RecordingConnectionSignalSink;
  clock: { t: number };
}

function rig(mode: "observe" | "enforce" = "enforce", extra: { dedupeWindowMs?: number; dedupeMaxKeys?: number; audit?: ConnectionAuditSink; signals?: { emit(s: ConnectionSignal): void }; now?: () => Date } = {}): Rig {
  const reader = new FakeConnectionReader();
  const audit = new MemoryConnectionAuditSink();
  const signals = new RecordingConnectionSignalSink();
  const clock = { t: T0 };
  const gate = new ConnectionAccessGate({
    mode, environment: "prod", catalog, reader, audit: extra.audit ?? audit, signals: extra.signals ?? signals, now: extra.now ?? (() => new Date(clock.t)),
    ...(extra.dedupeWindowMs !== undefined ? { dedupeWindowMs: extra.dedupeWindowMs } : {}), ...(extra.dedupeMaxKeys !== undefined ? { dedupeMaxKeys: extra.dedupeMaxKeys } : {})
  });
  return { gate, reader, audit, signals, clock };
}

const payloadsOf = (r: Rig): Array<Record<string, unknown>> => r.audit.entries.map((e) => e.entry.payload as Record<string, unknown>);

describe("A: vinduet", () => {
  it("150 kall mot en tilbakekalt tilkobling nektes ALLE, men KUN ÉN rad og ÉT signal skrives; første lagrede etter vinduet bærer suppressed_count=149 (revisjon og signal), og telleren nullstilles", async () => {
    const r = rig();
    const row = connectionRow({ status: "revoked" });
    r.reader.put(row);
    for (let i = 0; i < 150; i += 1) expect(await r.gate.evaluate(req()), `kall ${i}`).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.signals.signals).toHaveLength(1);
    expect(r.audit.entries[0]!.entry).toMatchObject({ type: "connection.denied", decision: "DENY", reason: "connection_revoked" });
    expect(payloadsOf(r)[0]).not.toHaveProperty("suppressed_count");
    expect(r.signals.signals[0]).not.toHaveProperty("suppressed_count");

    r.clock.t = T0 + WINDOW;
    expect(await r.gate.evaluate(req())).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(2);
    expect(payloadsOf(r)[1]).toMatchObject({ code: "connection_revoked", connection_id: row.connection_id, suppressed_count: 149 });
    expect(r.signals.signals).toHaveLength(2);
    expect(r.signals.signals[1]).toMatchObject({ kind: "denied", code: "connection_revoked", connection_id: row.connection_id, suppressed_count: 149 });

    // innenfor det nye vinduet telles igjen; det neste lagrede bærer akkurat det som ble talt (1), deretter ingenting
    expect(await r.gate.evaluate(req())).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(2);
    r.clock.t = T0 + 2 * WINDOW;
    await r.gate.evaluate(req());
    expect(payloadsOf(r)[2]).toMatchObject({ suppressed_count: 1 });
    r.clock.t = T0 + 3 * WINDOW;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(4);
    expect(payloadsOf(r)[3]).not.toHaveProperty("suppressed_count");
    expect(r.signals.signals[3]).not.toHaveProperty("suppressed_count");
  });

  it("grensen er presis og vinduet UTVIDES ikke av gjentakelser: 59 999 ms undertrykkes, 60 000 ms lagres (regnet fra den sist LAGREDE hendelsen); en vedvarende nektelse gir dermed én rad per vindu, aldri null", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "suspended" }));
    await r.gate.evaluate(req());
    r.clock.t = T0 + 30_000;
    await r.gate.evaluate(req());
    r.clock.t = T0 + WINDOW - 1;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(1);
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(2);
    expect(payloadsOf(r)[1]).toMatchObject({ code: "connection_suspended", suppressed_count: 2 });
    // et kall hvert 20. sekund i tre minutter gir en rad per vindu (tre til), ikke én rad totalt
    for (let s = 20; s <= 180; s += 20) {
      r.clock.t = T0 + WINDOW + s * 1000;
      await r.gate.evaluate(req());
    }
    expect(r.audit.entries).toHaveLength(2 + 3);
    expect(payloadsOf(r).slice(2).every((p) => p["suppressed_count"] === 2)).toBe(true);
  });

  it("50 SAMTIDIGE kall gir nøyaktig ÉN rad og ett signal (avgjørelsen om lagring tas synkront), og de 49 andre telles", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    const outcomes = await Promise.all(Array.from({ length: 50 }, () => r.gate.evaluate(req())));
    expect(outcomes.every((o) => o.kind === "deny" && o.reason === "connection_unavailable")).toBe(true);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.signals.signals).toHaveLength(1);
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req());
    expect(payloadsOf(r)[1]).toMatchObject({ suppressed_count: 49 });
  });

  it("observe dedupes likt (connection.would_deny, would_deny: true) og returnerer legacy hver gang", async () => {
    const r = rig("observe");
    r.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 10; i += 1) expect(await r.gate.evaluate(req())).toEqual(LEGACY);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.audit.entries[0]!.entry).toMatchObject({ type: "connection.would_deny", decision: "ALLOW" });
    expect(r.signals.signals).toHaveLength(1);
    expect(r.signals.signals[0]).toMatchObject({ kind: "would_deny" });
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req());
    expect(payloadsOf(r)[1]).toMatchObject({ would_deny: true, mode: "observe", suppressed_count: 9 });
    expect(r.signals.signals[1]).toMatchObject({ kind: "would_deny", suppressed_count: 9 });
  });

  it("tillatte kall berøres ikke: en aktiv tilkobling gir allow uten rad og uten teller, og en senere tilbakekalling revideres som første nektelse", async () => {
    const r = rig();
    const row = connectionRow({ status: "active" });
    r.reader.put(row);
    for (let i = 0; i < 5; i += 1) expect(await r.gate.evaluate(req())).toEqual({ kind: "allow", connection_ids: [row.connection_id] });
    expect(r.audit.entries).toHaveLength(0);
    r.reader.put({ ...row, status: "revoked" });
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(1);
    expect(payloadsOf(r)[0]).not.toHaveProperty("suppressed_count");
  });
});

describe("B: nøkkelen (tenant, tilkobling eller connector, kode, modus)", () => {
  it("ulik tenant, ulik tilkobling og ulik kode dedupes IKKE; samme nøkkel dedupes", async () => {
    const r = rig();
    const slack = connectionRow({ status: "revoked" });
    r.reader.put(slack);
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(1);
    // annen tenant, samme tilkobling og kode
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req({ tenant_id: "tenant-b" }));
    expect(r.audit.entries).toHaveLength(2);
    // annen tilkobling (annen connector)
    const gmail = connectionRow({ status: "revoked", connector_id: "gmail" });
    r.reader.put(gmail);
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }));
    expect(r.audit.entries).toHaveLength(3);
    // samme tilkobling, annen kode (revoked -> suspended er en annen nøkkel; en tilbakekalt rad kan i virkeligheten ikke suspenderes, men raden her er en lesing)
    r.reader.put({ ...slack, status: "suspended" });
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(4);
    expect(r.audit.entries.map((e) => e.entry.reason)).toEqual(["connection_revoked", "connection_revoked", "connection_revoked", "connection_suspended"]);
    // og hver av dem er fortsatt dedupet innenfor vinduet
    r.reader.put(slack);
    await r.gate.evaluate(req());
    await r.gate.evaluate(req({ tenant_id: "tenant-b" }));
    expect(r.audit.entries).toHaveLength(4);
  });

  it("uten en tilkobling i avgjørelsen (row_invalid) er nøkkelen connectorene: samme connectorer og kode dedupes, andre connectorer (også en delt ref med to) ikke", async () => {
    const r = rig();
    r.reader.candidatesResult = { candidates: [], invalid: 1 };
    for (let i = 0; i < 5; i += 1) expect(await r.gate.evaluate(req())).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.audit.entries[0]!.entry).toMatchObject({ reason: "row_invalid" });
    expect(payloadsOf(r)[0]).toMatchObject({ connector_ids: ["slack"] });
    expect(payloadsOf(r)[0]).not.toHaveProperty("connection_id");
    for (let i = 0; i < 5; i += 1) expect(await r.gate.evaluate(req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }))).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(2);
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req({ tool_id: "something_else", credential_ref: "JARVIS_GOOGLE_TOKEN" }));
    expect(r.audit.entries).toHaveLength(3);
    expect(payloadsOf(r)[2]).toMatchObject({ connector_ids: ["google_calendar", "google_drive"] });
  });

  it("en intern feil (gate_unavailable, ingen connector i avgjørelsen) er ÉN nøkkel per tenant: et utfall i registeret gir én rad per vindu per tenant, ikke én per connector", async () => {
    const r = rig();
    r.reader.failCandidates = true;
    for (let i = 0; i < 4; i += 1) expect(await r.gate.evaluate(req())).toEqual(DENY);
    for (let i = 0; i < 4; i += 1) expect(await r.gate.evaluate(req({ tool_id: "email", credential_ref: "JARVIS_EMAIL_TOKEN" }))).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(1);
    expect(r.audit.entries[0]!.entry).toMatchObject({ type: "connection.denied", reason: "gate_unavailable" });
    await r.gate.evaluate(req({ tenant_id: "tenant-b" }));
    expect(r.audit.entries).toHaveLength(2);
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req());
    expect(payloadsOf(r)[2]).toMatchObject({ suppressed_count: 7 });
  });
});

describe("B2: nøkkelen har også handlingsklassen (fiksrunde 2, F2; delta B LOW-2); verktøy og person er UTE av nøkkelen (bevisst)", () => {
  // Uten klassen i nøkkelen skjulte et første klasse A-avslag i 60 s en klasse C/D-nektelse (`would_deny` i observe) på samme tilkobling og kode; nå holdes de fire klassene adskilt (høyst fire rader per tilkobling, kode og modus per vindu).
  const CLASSES = ["A", "B", "C", "D"] as const;

  it("samme tilkobling, kode og modus men ULIK handlingsklasse (A, B, C, D): FIRE lagrede rader (og ingen telt), klassen står i hver rad og hvert signal; i neste vindu lagres hver klasse på nytt, og innenfor vinduet er hver klasse dedupet for seg", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    for (const cls of CLASSES) expect(await r.gate.evaluate(req({ action_class: cls })), cls).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(4);
    expect(r.signals.signals).toHaveLength(4);
    expect(payloadsOf(r).map((p) => p["action_class"])).toEqual(["A", "B", "C", "D"]);
    expect(payloadsOf(r).every((p) => p["code"] === "connection_revoked" && !("suppressed_count" in p))).toBe(true);
    expect(r.signals.signals.every((s) => s.kind === "denied" && !("suppressed_count" in s))).toBe(true);
    // nytt vindu: hver klasse lagres på nytt, og ingen bærer en teller (ingenting ble talt: ingen kall ble slått sammen)
    r.clock.t = T0 + WINDOW;
    for (const cls of CLASSES) await r.gate.evaluate(req({ action_class: cls }));
    expect(r.audit.entries).toHaveLength(8);
    expect(payloadsOf(r).slice(4).map((p) => p["action_class"])).toEqual(["A", "B", "C", "D"]);
    expect(payloadsOf(r).slice(4).every((p) => !("suppressed_count" in p))).toBe(true);
    // innenfor det nye vinduet er hver klasse dedupet for seg (de fire radene er det høyeste per vindu)
    for (const cls of CLASSES) await r.gate.evaluate(req({ action_class: cls }));
    expect(r.audit.entries).toHaveLength(8);
    expect(r.signals.signals).toHaveLength(8);
  });

  it("SAMME klasse tre ganger: ÉN lagret og to telt (C: 1 + 2); tellerne føres per klasse (A telt 2, B telt 1) og bæres av neste lagrede hendelse for NETTOPP den klassen", async () => {
    const solo = rig();
    solo.reader.put(connectionRow({ status: "suspended" }));
    for (let i = 0; i < 3; i += 1) await solo.gate.evaluate(req({ action_class: "C" }));
    expect(solo.audit.entries).toHaveLength(1);
    expect(solo.signals.signals).toHaveLength(1);
    solo.clock.t = T0 + WINDOW;
    await solo.gate.evaluate(req({ action_class: "C" }));
    expect(payloadsOf(solo)[1]).toMatchObject({ action_class: "C", code: "connection_suspended", suppressed_count: 2 });

    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    // A lagret, A telt, B lagret, A telt, B telt
    for (const cls of ["A", "A", "B", "A", "B"] as const) await r.gate.evaluate(req({ action_class: cls }));
    expect(payloadsOf(r).map((p) => p["action_class"])).toEqual(["A", "B"]);
    expect(payloadsOf(r).every((p) => !("suppressed_count" in p))).toBe(true);
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req({ action_class: "B" }));
    await r.gate.evaluate(req({ action_class: "A" }));
    expect(payloadsOf(r).slice(2)).toMatchObject([{ action_class: "B", suppressed_count: 1 }, { action_class: "A", suppressed_count: 2 }]);
    expect(r.signals.signals.slice(2)).toMatchObject([{ suppressed_count: 1 }, { suppressed_count: 2 }]);
  });

  it("observe: et klasse A-avslag etterfulgt av et klasse C would_deny innenfor vinduet: BEGGE lagres (klasse C skjules ikke lenger bak klasse A), avgjørelsen er legacy hver gang, og samme klasse er fortsatt dedupet", async () => {
    const r = rig("observe");
    r.reader.put(connectionRow({ status: "revoked" }));
    expect(await r.gate.evaluate(req({ action_class: "A" }))).toEqual(LEGACY);
    r.clock.t = T0 + 5_000;
    expect(await r.gate.evaluate(req({ action_class: "C" }))).toEqual(LEGACY);
    expect(r.audit.entries).toHaveLength(2);
    expect(r.audit.entries.map((e) => e.entry.type)).toEqual(["connection.would_deny", "connection.would_deny"]);
    expect(payloadsOf(r).map((p) => p["action_class"])).toEqual(["A", "C"]);
    expect(payloadsOf(r).every((p) => p["would_deny"] === true && p["mode"] === "observe")).toBe(true);
    expect(r.signals.signals.map((s) => s.kind)).toEqual(["would_deny", "would_deny"]);
    expect(await r.gate.evaluate(req({ action_class: "C" }))).toEqual(LEGACY);
    expect(await r.gate.evaluate(req({ action_class: "A" }))).toEqual(LEGACY);
    expect(r.audit.entries).toHaveLength(2);
  });

  it("verktøy og person er fortsatt UTE av nøkkelen (bevisst; runbook §15): ulike verktøy, handlinger og personer med samme tilkobling, kode, modus og klasse slås sammen til ÉN rad og telles", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    await r.gate.evaluate(req());
    await r.gate.evaluate(req({ person_id: "p-2" }));
    await r.gate.evaluate(req({ person_id: "p-3", action: "delete_message" }));
    await r.gate.evaluate(req({ tool_id: "slack_other", action: "list_channels" }));
    expect(r.audit.entries).toHaveLength(1);
    expect(r.signals.signals).toHaveLength(1);
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req());
    expect(payloadsOf(r)[1]).toMatchObject({ suppressed_count: 3 });
  });
});

describe("C: taket (FIFO) og ingen timer", () => {
  it("6000 ulike nøkler: tabellen holdes på 2048 (de 2048 nyeste vindusstartene beholdes, den eldste kastes først)", async () => {
    expect(DEFAULT_CONNECTION_GATE_DEDUPE_MAX_KEYS).toBe(2048);
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 6000; i += 1) await r.gate.evaluate(req({ tenant_id: `t-${i}` }));
    expect(r.audit.entries).toHaveLength(6000);
    // nyeste og den eldste som fortsatt holdes (6000 - 2048 = 3952) er dedupet; den som ble kastet (3951) lagres på nytt
    await r.gate.evaluate(req({ tenant_id: "t-5999" }));
    await r.gate.evaluate(req({ tenant_id: "t-3952" }));
    expect(r.audit.entries).toHaveLength(6000);
    await r.gate.evaluate(req({ tenant_id: "t-3951" }));
    expect(r.audit.entries).toHaveLength(6001);
    expect(r.audit.entries.at(-1)!.subject.tenant_id).toBe("t-3951");
    expect(payloadsOf(r).at(-1)).not.toHaveProperty("suppressed_count");
  });

  it("en ny vindusstart flytter nøkkelen bakerst (FIFO etter vindusstart): den eldste VINDUSSTARTEN kastes, ikke den eldste innsettingen", async () => {
    const r = rig("enforce", { dedupeMaxKeys: 3 });
    r.reader.put(connectionRow({ status: "revoked" }));
    await r.gate.evaluate(req({ tenant_id: "a" }));
    r.clock.t = T0 + 30_000;
    for (const t of ["b", "c"]) await r.gate.evaluate(req({ tenant_id: t }));
    expect(r.audit.entries).toHaveLength(3);
    // a sitt vindu er utløpt (60 s), b og c sine ikke: a lagres på nytt og flyttes bakerst (rekkefølge b, c, a)
    r.clock.t = T0 + WINDOW;
    await r.gate.evaluate(req({ tenant_id: "a" }));
    expect(r.audit.entries).toHaveLength(4);
    // d er ny og kaster den eldste vindusstarten (b), ikke a (som ville vært tilfellet om a ble oppdatert på plass)
    await r.gate.evaluate(req({ tenant_id: "d" }));
    expect(r.audit.entries).toHaveLength(5);
    for (const t of ["a", "c", "d"]) await r.gate.evaluate(req({ tenant_id: t }));
    expect(r.audit.entries, "a, c og d er fortsatt dedupet").toHaveLength(5);
    await r.gate.evaluate(req({ tenant_id: "b" }));
    expect(r.audit.entries, "b ble kastet og lagres på nytt").toHaveLength(6);
    expect(r.audit.entries.at(-1)!.subject.tenant_id).toBe("b");
  });

  it("dedupe legger ingen timer igjen (ingen setInterval/setTimeout etter at kallene er ferdige), og porten eksponerer ingen dedupe-tilstand", async () => {
    vi.useFakeTimers();
    try {
      const r = rig();
      r.reader.put(connectionRow({ status: "revoked" }));
      for (let i = 0; i < 20; i += 1) await r.gate.evaluate(req({ tenant_id: `t-${i % 4}` }));
      expect(vi.getTimerCount()).toBe(0);
      expect(JSON.stringify(Object.getOwnPropertyNames(r.gate))).not.toMatch(/dedupe/i);
      expect(Object.keys(r.gate).sort()).toEqual(["environment", "mode", "now", "timeoutMs"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D: konfigurasjon, av-bryter og feil", () => {
  it("dedupeWindowMs = 0 slår dedupe AV: hvert kall lagres, ingen suppressed_count", async () => {
    const r = rig("enforce", { dedupeWindowMs: 0 });
    r.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 5; i += 1) await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(5);
    expect(r.signals.signals).toHaveLength(5);
    expect(payloadsOf(r).every((p) => !("suppressed_count" in p))).toBe(true);
  });

  it("et eget vindu og tak brukes: 1000 ms-vindu undertrykker innenfor og lagrer ved grensen", async () => {
    const r = rig("enforce", { dedupeWindowMs: 1000 });
    r.reader.put(connectionRow({ status: "revoked" }));
    await r.gate.evaluate(req());
    r.clock.t = T0 + 999;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(1);
    r.clock.t = T0 + 1000;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(2);
    expect(payloadsOf(r)[1]).toMatchObject({ suppressed_count: 1 });
  });

  it("ugyldig konfigurasjon avvises med fast kode (aldri en stille standard)", () => {
    const base = { mode: "enforce" as const, environment: "prod" as const, catalog, reader: new FakeConnectionReader(), audit: new MemoryConnectionAuditSink(), signals: new RecordingConnectionSignalSink() };
    for (const dedupeWindowMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60" as unknown as number, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => new ConnectionAccessGate({ ...base, dedupeWindowMs }), String(dedupeWindowMs)).toThrow(ConnectionGateConfigError);
    }
    for (const dedupeMaxKeys of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
      const make = (): ConnectionAccessGate => new ConnectionAccessGate({ ...base, dedupeMaxKeys });
      expect(make, String(dedupeMaxKeys)).toThrow(ConnectionGateConfigError);
      expect(make, String(dedupeMaxKeys)).toThrow("connection_gate_config_invalid: dedupe_invalid");
    }
    try {
      new ConnectionAccessGate({ ...base, dedupeWindowMs: -1 });
    } catch (e) {
      expect((e as ConnectionGateConfigError).code).toBe("dedupe_invalid");
    }
    expect(() => new ConnectionAccessGate({ ...base, dedupeWindowMs: 0, dedupeMaxKeys: 1 })).not.toThrow();
  });

  it("en klokke som går bakover eller kaster gir alltid lagring (aldri færre rader enn uten dedupe), og avgjørelsen er fortsatt nektelsen", async () => {
    const r = rig();
    r.reader.put(connectionRow({ status: "revoked" }));
    await r.gate.evaluate(req());
    r.clock.t = T0 - 5_000;
    expect(await r.gate.evaluate(req())).toEqual(DENY);
    expect(r.audit.entries).toHaveLength(2);
    // etter bakoverhoppet gjelder det nye vinduet (fra T0 - 5000)
    r.clock.t = T0 - 5_000 + WINDOW - 1;
    await r.gate.evaluate(req());
    expect(r.audit.entries).toHaveLength(2);

    const throwing = rig("enforce", { now: () => { throw new Error("clock_down"); } });
    throwing.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 3; i += 1) expect(await throwing.gate.evaluate(req())).toEqual(DENY);
    expect(throwing.audit.entries.length).toBeGreaterThanOrEqual(3);
  });
});

class FlakyAudit implements ConnectionAuditSink {
  readonly entries: Array<{ subject: ConnectionAuditSubject; entry: ConnectionAuditEntry }> = [];
  failing = false;
  record(subject: ConnectionAuditSubject, entry: ConnectionAuditEntry): Promise<void> {
    if (this.failing) return Promise.reject(new Error("audit_down"));
    this.entries.push({ subject, entry });
    return Promise.resolve();
  }
}
class FlakySignals {
  readonly seen: ConnectionSignal[] = [];
  failing = false;
  emit(signal: ConnectionSignal): void {
    if (this.failing) throw new Error("sink_down");
    this.seen.push(signal);
  }
}

describe("E: en sink som feiler taper ikke telleren", () => {
  afterEach(() => vi.useRealTimers());

  it("feiler BÅDE revisjon og signal når den talte verdien skulle ut, tas telleren med til neste lagrede hendelse (og avgjørelsen er uendret)", async () => {
    const audit = new FlakyAudit();
    const signals = new FlakySignals();
    const r = rig("enforce", { audit, signals });
    r.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 4; i += 1) await r.gate.evaluate(req()); // 1 lagret + 3 talt
    expect(audit.entries).toHaveLength(1);
    r.clock.t = T0 + WINDOW;
    audit.failing = true;
    signals.failing = true;
    expect(await r.gate.evaluate(req())).toEqual(DENY); // forsøket (med 3) feiler begge steder
    expect(audit.entries).toHaveLength(1);
    await r.gate.evaluate(req());
    await r.gate.evaluate(req()); // 2 til talt innenfor det nye vinduet
    audit.failing = false;
    signals.failing = false;
    r.clock.t = T0 + 2 * WINDOW;
    await r.gate.evaluate(req());
    expect(audit.entries).toHaveLength(2);
    expect(audit.entries[1]!.entry.payload).toMatchObject({ suppressed_count: 5 });
    expect(signals.seen).toHaveLength(2);
    expect(signals.seen[1]).toMatchObject({ suppressed_count: 5 });
  });

  it("når bare revisjonen feiler men signalet kom frem, er telleren levert (signalet bar den) og telles ikke to ganger", async () => {
    const audit = new FlakyAudit();
    const signals = new FlakySignals();
    const r = rig("enforce", { audit, signals });
    r.reader.put(connectionRow({ status: "revoked" }));
    for (let i = 0; i < 3; i += 1) await r.gate.evaluate(req()); // 1 lagret + 2 talt
    r.clock.t = T0 + WINDOW;
    audit.failing = true;
    await r.gate.evaluate(req());
    expect(signals.seen[1]).toMatchObject({ suppressed_count: 2 });
    audit.failing = false;
    r.clock.t = T0 + 2 * WINDOW;
    await r.gate.evaluate(req());
    expect(audit.entries.at(-1)!.entry.payload).not.toHaveProperty("suppressed_count");
    expect(signals.seen.at(-1)).not.toHaveProperty("suppressed_count");
  });
});
