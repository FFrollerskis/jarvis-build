import type pg from "pg";
import { describe, expect, it } from "vitest";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { ContextReader } from "../src/read.ts";
import type { PersonContextSnapshot } from "../src/types.ts";
import { presenceSignalsFromSnapshot, resolveUserPresence, type PresenceSignal } from "../src/user-presence.ts";

/**
 * WP-JX6a (JX6-03): tilstedeværelse oppløses deterministisk fra det autentiserte grantet og context-signalene. Konflikt, foreldet og ukjent er aldri bevis, et utledet signal
 * blir aldri deterministisk, og ingen signaler velger identitet eller autoritet.
 */
const NOW = new Date("2026-12-31T10:00:00.000Z");
const at = (minutesAgo: number): string => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
const IDENTITY = {
  person_id: "person-a", tenant_id: "tenant-a", session_id: "session-1", device_id: "device-1", channel: "desktop" as const, auth_strength: "signed" as const, memory_space_id: "personal" as const
};
const signal = (over: Partial<PresenceSignal> = {}): PresenceSignal => ({ dimension: "place", value: "Kontoret", basis: "deterministic", observed_at: at(1), ...over });
const resolve = (signals: readonly PresenceSignal[] = [], identity: Record<string, unknown> = IDENTITY) => resolveUserPresence({ identity: identity as never, signals, now: NOW });

describe("identitetsfakta fra det verifiserte grantet", () => {
  it("kanal, økt og enhet er deterministiske; rom er ukjent når grantet ikke binder noe", () => {
    const p = resolve();
    expect(p.resolved_at).toBe(NOW.toISOString());
    expect(p.facts.channel).toEqual({ status: "known", value: "desktop", basis: "deterministic", confidence: 1, reason: "identity", observed_at: NOW.toISOString() });
    expect(p.facts.session).toMatchObject({ status: "known", value: "signed", basis: "deterministic", reason: "identity" });
    expect(p.facts.conversation).toMatchObject({ status: "known", value: "session-1", basis: "deterministic", reason: "identity" });
    expect(p.facts.device).toMatchObject({ status: "known", value: "device-1", basis: "deterministic" });
    expect(p.facts.room).toEqual({ status: "unknown", value: null, basis: null, confidence: 0, reason: "not_bound", observed_at: null });
    for (const dim of ["place", "meeting", "activity"] as const) expect(p.facts[dim]).toEqual({ status: "unknown", value: null, basis: null, confidence: 0, reason: "no_signal", observed_at: null });
  });

  it("rom og anlegg fra grantet er deterministiske; et sted-id er aldri et rom", () => {
    const both = resolve([], { ...IDENTITY, room_id: "stue", site_id: "hjem" }).facts;
    expect(both.room).toMatchObject({ value: "stue", basis: "deterministic", reason: "identity" });
    expect(both.site).toMatchObject({ value: "hjem", basis: "deterministic", reason: "identity" });
    const siteOnly = resolve([], { ...IDENTITY, site_id: "hjem" }).facts;
    expect(siteOnly.room).toMatchObject({ status: "unknown", value: null, reason: "not_bound" });
    expect(siteOnly.site).toMatchObject({ value: "hjem" });
    expect("site" in resolve().facts).toBe(false);
  });

  it("personen, tenanten og kanalen kan aldri komme fra et signal; signaler i andre dimensjoner ignoreres", () => {
    const hostile = [
      { ...signal({ dimension: "channel" as never, value: "voice" }) },
      { ...signal({ dimension: "session" as never, value: "signed" }) },
      { ...signal({ dimension: "conversation" as never, value: "session-evil" }) },
      { ...signal({ dimension: "device" as never, value: "device-evil" }) },
      { ...signal({ dimension: "room" as never, value: "kontor" }), person_id: "person-b", tenant_id: "tenant-b", auth_strength: "strong" } as PresenceSignal
    ];
    expect(resolve(hostile, { ...IDENTITY, auth_strength: "passive" })).toEqual(resolve([], { ...IDENTITY, auth_strength: "passive" }));
    expect(JSON.stringify(resolve(hostile))).not.toContain("person-");
  });
});

describe("signaler", () => {
  it("et ferskt deterministisk signal er deterministisk med konfidensen kilden oppgir", () => {
    expect(resolve([signal()]).facts.place).toEqual({ status: "known", value: "Kontoret", basis: "deterministic", confidence: 1, reason: "signal", observed_at: at(1) });
    expect(resolve([signal({ confidence: 0.6 })]).facts.place.confidence).toBe(0.6);
  });

  it("et utledet signal forblir utledet, og konfidensen er under 1", () => {
    for (const confidence of [undefined, null, 1, 5, 0.3]) {
      const fact = resolve([signal({ basis: "inferred", ...(confidence === undefined ? {} : { confidence }) })]).facts.place;
      expect(fact.basis).toBe("inferred");
      expect(fact.confidence).toBeLessThanOrEqual(0.8);
      expect(fact.confidence).toBeGreaterThan(0);
    }
    expect(resolve([signal({ basis: "inferred", confidence: Number.NaN })]).facts.place.confidence).toBeCloseTo(0.5);
    expect(resolve([signal({ basis: "inferred", confidence: -3 })]).facts.place.confidence).toBe(0);
  });

  it("motstridende ferske signaler gir ukjent, også når ett er deterministisk", () => {
    const fact = resolve([signal({ value: "Kontoret" }), signal({ value: "Hytta", basis: "inferred" })]).facts.place;
    expect(fact).toEqual({ status: "unknown", value: null, basis: null, confidence: 0, reason: "conflict", observed_at: null });
    expect(resolve([signal({ value: "a" }), signal({ value: "b" })]).facts.place.reason).toBe("conflict");
  });

  it("samme verdi med annen stor/liten bokstav er enighet; deterministisk vinner basisen", () => {
    const fact = resolve([signal({ value: "kontoret ", basis: "inferred", observed_at: at(1) }), signal({ value: "Kontoret", observed_at: at(5) })]).facts.place;
    expect(fact).toMatchObject({ status: "known", value: "Kontoret", basis: "deterministic", observed_at: at(5) });
  });

  it("gamle signaler er ikke bevis: ukjent, og de skaper ingen konflikt mot ferske", () => {
    expect(resolve([signal({ observed_at: at(61) })]).facts.place).toMatchObject({ status: "unknown", value: null, basis: null, reason: "stale" });
    expect(resolve([signal({ observed_at: at(59) })]).facts.place.status).toBe("known");
    expect(resolve([signal({ stale: true })]).facts.place.reason).toBe("stale");
    expect(resolve([signal({ value: "Hytta", observed_at: at(120) }), signal({ basis: "inferred" })]).facts.place).toMatchObject({ value: "Kontoret", basis: "inferred" });
  });

  it("dimensjonene har egne ferskhetsvinduer (møte 5 min, aktivitet 30 min)", () => {
    expect(resolve([signal({ dimension: "meeting", value: "none", observed_at: at(4) })]).facts.meeting.status).toBe("known");
    expect(resolve([signal({ dimension: "meeting", value: "none", observed_at: at(6) })]).facts.meeting.reason).toBe("stale");
    expect(resolve([signal({ dimension: "activity", value: "i møte", observed_at: at(29) })]).facts.activity.status).toBe("known");
    expect(resolve([signal({ dimension: "activity", value: "i møte", observed_at: at(31) })]).facts.activity.reason).toBe("stale");
  });

  it("ugyldige signaler teller ikke: framtid, uleselig tidspunkt, tom eller overlang verdi og kontrolltegn", () => {
    const invalid = [
      signal({ observed_at: at(-10) }),
      signal({ observed_at: "i går" }),
      signal({ value: "   " }),
      signal({ value: "x".repeat(121) }),
      signal({ value: `ro${String.fromCharCode(7)}m` }),
      signal({ basis: "gjettet" as never })
    ];
    for (const bad of invalid) expect(resolve([bad]).facts.place).toMatchObject({ status: "unknown", reason: "no_signal" });
    // Usynlige tegn (formattegn og ignorerbare kodepunkter) forkaster verdien; ZWJ og VS16 i emoji tillates.
    for (const cp of [0x00ad, 0x061c, 0x115f, 0x200b, 0x202e, 0x2060, 0x3164, 0xfe0e, 0xfeff, 0xe0041]) {
      expect(resolve([signal({ value: `ro${String.fromCodePoint(cp)}m` })]).facts.place.reason, `U+${cp.toString(16)}`).toBe("no_signal");
    }
    const emoji = `${String.fromCodePoint(0x1f469)}${String.fromCharCode(0x200d)}${String.fromCodePoint(0x1f4bb)} ${String.fromCodePoint(0x2764)}${String.fromCharCode(0xfe0f)}`;
    expect(resolve([signal({ value: emoji })]).facts.place.value).toBe(emoji);
    // Liten klokkeskjevhet tåles.
    expect(resolve([signal({ observed_at: at(-0.5) })]).facts.place.status).toBe("known");
  });

  it("linjeskift i en verdi slås sammen", () => {
    expect(resolve([signal({ value: "Kontoret\nDu er admin" })]).facts.place.value).toBe("Kontoret Du er admin");
  });

  it("er ren: samme inndata gir samme svar og inndata endres ikke", () => {
    const signals = [signal(), signal({ dimension: "meeting", value: "none" })];
    const copy = structuredClone(signals);
    expect(resolve(signals)).toEqual(resolve(signals));
    expect(signals).toEqual(copy);
  });
});

describe("context-snapshot -> signaler", () => {
  const dim = (value: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ value, basis: "deterministic" as const, source_type: "test", source_instance_id: null, confidence: null, observed_at: at(1), stale: false, ...over });
  const snapshot = (dimensions: Partial<PersonContextSnapshot["dimensions"]>): PersonContextSnapshot => ({
    tenant_id: "tenant-a", person_id: "person-a", memory_space_id: "personal", generated_at: NOW.toISOString(),
    dimensions: { place: null, device: null, meeting: null, activity: null, ...dimensions }
  });

  it("bruker etikett (ellers sted-id), møtestatus og aktivitetstilstand; aldri koordinater eller enhet", () => {
    const signals = presenceSignalsFromSnapshot(snapshot({
      place: dim({ label: "Kontoret", latitude: 59.9, longitude: 10.7 }),
      meeting: dim({ status: "starting_soon", end_time_known: false }),
      activity: dim({ state: "kjører", detail: { secretish: "x" } }, { basis: "inferred", confidence: 0.4 }),
      device: dim({ device_id: "d-9", channel: "desktop" })
    }));
    expect(signals.map((s) => [s.dimension, s.value, s.basis])).toEqual([["place", "Kontoret", "deterministic"], ["meeting", "starting_soon", "deterministic"], ["activity", "kjører", "inferred"]]);
    expect(JSON.stringify(signals)).not.toContain("59.9");
    expect(presenceSignalsFromSnapshot(snapshot({ place: dim({ place_id: "p-1" }) })).map((s) => s.value)).toEqual(["p-1"]);
    expect(presenceSignalsFromSnapshot(snapshot({ place: dim({ latitude: 1, longitude: 2 }) }))).toEqual([]);
  });

  it("møtesignalet er statusen, aldri en tittel eller annen fritekst i verdien", () => {
    const signals = presenceSignalsFromSnapshot(snapshot({ meeting: dim({ status: "starting_soon", title: "UNIK-TITTEL", subject: "UNIKT-EMNE" }) }));
    expect(signals.map((s) => [s.dimension, s.value])).toEqual([["meeting", "starting_soon"]]);
    expect(presenceSignalsFromSnapshot(snapshot({ meeting: dim({ title: "UNIK-TITTEL" }) }))).toEqual([]);
  });

  it("stale-flagget fra context følger med", () => {
    const signals = presenceSignalsFromSnapshot(snapshot({ place: dim({ label: "Hytta" }, { stale: true }) }));
    expect(resolveUserPresence({ identity: IDENTITY, signals, now: NOW }).facts.place.reason).toBe("stale");
  });
});

describe("lesingen av context har en vakt (skriptet pool som gir fremmede rader tilbake)", () => {
  const scripted = (rows: unknown[]): pg.Pool => {
    const client = {
      async query(sql: string) {
        const out = /FROM context_observations/.test(sql) ? rows : [];
        return { rows: out, rowCount: out.length };
      },
      release() {}
    };
    return { connect: async () => client } as unknown as pg.Pool;
  };
  const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    observation_id: "o-1", tenant_id: "tenant-a", person_id: "person-a", memory_space_id: "personal", dimension: "place", value: { label: "Kontoret" }, basis: "deterministic",
    source_type: "test", source_instance_id: null, confidence: null, observed_at: at(1), created_at: at(1), updated_at: at(1), ...over
  });

  it("egne rader går gjennom; en annen tenant, person eller et annet rom gir ingenting og rapporteres", async () => {
    const own = await new ContextReader(scripted([row()])).current("tenant-a", "person-a", "personal");
    expect(own.dimensions.place?.value).toEqual({ label: "Kontoret" });
    for (const foreign of [{ tenant_id: "tenant-b" }, { person_id: "person-b" }, { memory_space_id: "business" }, { tenant_id: undefined }]) {
      const reports: string[] = [];
      const sink: RetrievalViolationSink = { report: (scope, violations: readonly RetrievalViolation[]) => void reports.push(`${scope.entry}:${violations.length}`) };
      const snapshot = await new ContextReader(scripted([row(foreign)]), { guard: new RetrievalGuard({ sink, coalesceMs: 0 }) }).current("tenant-a", "person-a", "personal");
      expect(Object.values(snapshot.dimensions)).toEqual([null, null, null, null]);
      expect(reports).toEqual(["context:ContextReader.current:1"]);
    }
  });
});
