import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKER_BEAT_BUCKET_MS, WORKER_BUILD_PATTERN, WORKER_CAPABILITY_PATTERN, WORKER_COUNTER_BUCKET_MS, WORKER_DISK_LABEL_PATTERN, WORKER_DISK_TIME_PATTERN, WORKER_MAX_CAPABILITIES, WORKER_MAX_DISK_READINGS, WORKER_MEASUREMENT_WINDOW_MS,
  WorkerCounters, WorkerRegistryInputError,
  assertDeadlines, computeAvailability, deadlinesForInterval, deriveWorkerHealth, deriveWorkerOverview, measurementWindowStartMs, sanitizeDiskReadings, setSecretScanObserver,
  scanForSecrets, scanStructuredForSecrets, sumWorkerCounter, summarizeWorkerRoles, validateWorkerBeat,
  type DiskReading, type WorkerBeat, type WorkerRegistryRaw, type WorkerRegistryRow
} from "../src/index.ts";
import { body, tok } from "./support/secret-fixtures.ts";

/**
 * WP-H3 (Q-64 pkt 8): de RENE reglene i worker-registeret. Ingen database og ingen sanntidsklokke: `nowMs` og fristene er argumenter i hver test (injisert), så resultatet er deterministisk.
 */
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0); // fast «nå» i testene
const iso = (ms: number): string => new Date(ms).toISOString();

function row(over: Partial<WorkerRegistryRow> = {}): WorkerRegistryRow {
  return {
    tenant_id: "t-h3", worker_id: "worker-aaaa0001", role: "worker", build: "unknown", contract_version: 1, capabilities: [], status: "running", interval_ms: 30_000,
    started_at: iso(T0 - 3_600_000), last_seen_at: iso(T0), beats: 10, disk: [], ...over
  };
}
const ageRow = (ageMs: number, over: Partial<WorkerRegistryRow> = {}): WorkerRegistryRow => row({ last_seen_at: iso(T0 - ageMs), ...over });

describe("fristene utledes av prosessens egen intervall og er injiserbare", () => {
  it("standard 30 s gir 90 s / 5 min / 1 time", () => {
    expect(deadlinesForInterval(30_000)).toEqual({ degraded_after_ms: 90_000, stale_after_ms: 300_000, gone_after_ms: 3_600_000 });
  });

  it("fristene må være strengt økende og positive (en feilkonfigurert frist gir aldri en stille feilvurdering)", () => {
    expect(() => assertDeadlines({ degraded_after_ms: 10, stale_after_ms: 10, gone_after_ms: 20 })).toThrow(WorkerRegistryInputError);
    expect(() => assertDeadlines({ degraded_after_ms: 30, stale_after_ms: 20, gone_after_ms: 40 })).toThrow(/deadlines/);
    expect(() => assertDeadlines({ degraded_after_ms: 0, stale_after_ms: 20, gone_after_ms: 40 })).toThrow(/deadlines/);
    expect(() => assertDeadlines({ degraded_after_ms: Number.NaN, stale_after_ms: 20, gone_after_ms: 40 })).toThrow(/deadlines/);
    expect(assertDeadlines({ degraded_after_ms: 1, stale_after_ms: 2, gone_after_ms: 3 })).toEqual({ degraded_after_ms: 1, stale_after_ms: 2, gone_after_ms: 3 });
  });
});

describe("avledet helse: ok / degraded / stale / gone / stopped", () => {
  const d = deadlinesForInterval(30_000);
  const health = (ageMs: number, status: WorkerRegistryRow["status"] = "running"): string => deriveWorkerHealth(ageRow(ageMs, { status }), T0).health;

  it("grensene: akkurat på fristen er fortsatt i den bedre klassen, ett ms over er den neste", () => {
    expect(health(0)).toBe("ok");
    expect(health(d.degraded_after_ms)).toBe("ok");
    expect(health(d.degraded_after_ms + 1)).toBe("degraded");
    expect(health(d.stale_after_ms)).toBe("degraded");
    expect(health(d.stale_after_ms + 1)).toBe("stale");
    expect(health(d.gone_after_ms)).toBe("stale");
    expect(health(d.gone_after_ms + 1)).toBe("gone");
  });

  it("en ryddig stopp (status stopping) er `stopped` uansett alder - verken ok eller en feil", () => {
    expect(health(0, "stopping")).toBe("stopped");
    expect(health(d.gone_after_ms * 5, "stopping")).toBe("stopped");
  });

  it("starting regnes som ok så lenge slagene kommer", () => {
    expect(health(1_000, "starting")).toBe("ok");
  });

  it("injiserte frister overstyrer intervallet (ingen sanntid i testen)", () => {
    const tight = { degraded_after_ms: 10, stale_after_ms: 20, gone_after_ms: 30 };
    const h = (age: number): string => deriveWorkerHealth(ageRow(age), T0, tight).health;
    expect([h(10), h(11), h(21), h(31)]).toEqual(["ok", "degraded", "stale", "gone"]);
    expect(() => deriveWorkerHealth(ageRow(5), T0, { degraded_after_ms: 20, stale_after_ms: 10, gone_after_ms: 30 })).toThrow(/deadlines/);
  });

  it("et tidspunkt i fremtiden (klokkeavvik) gir alder 0, og et ulesbart tidspunkt gir gone uten alder (aldri ok)", () => {
    expect(deriveWorkerHealth(row({ last_seen_at: iso(T0 + 60_000) }), T0)).toEqual({ health: "ok", age_ms: 0 });
    expect(deriveWorkerHealth(row({ last_seen_at: "ikke-en-dato" }), T0)).toEqual({ health: "gone", age_ms: null });
    expect(deriveWorkerHealth(row(), Number.NaN)).toEqual({ health: "gone", age_ms: null });
  });
});

describe("rollenes helse følger den NYESTE instansen (en omdistribuering gir ingen falsk alarm)", () => {
  it("ny instans ok + gammel stale: rollen er ok, den gamle listes kun som lingering (info)", () => {
    const fresh = row({ worker_id: "worker-new", last_seen_at: iso(T0 - 5_000) });
    const old = ageRow(200_000, { worker_id: "worker-old", started_at: iso(T0 - 7_200_000) });
    const [s] = summarizeWorkerRoles([old, fresh], T0);
    expect(s?.role).toBe("worker");
    expect(s?.health).toBe("ok");
    expect(s?.freshest?.worker_id).toBe("worker-new");
    expect(s?.instances).toEqual({ ok: 1, degraded: 1, stale: 0, gone: 0, stopped: 0 });
    expect(s?.lingering.map((l) => [l.row.worker_id, l.health])).toEqual([["worker-old", "degraded"]]);
  });

  it("alle instanser stale: rollen er stale (ingen aktiv instans), ikke ok", () => {
    const [s] = summarizeWorkerRoles([ageRow(400_000, { worker_id: "worker-a" }), ageRow(500_000, { worker_id: "worker-b" })], T0);
    expect(s?.health).toBe("stale");
    expect(s?.freshest?.worker_id).toBe("worker-a");
  });

  it("gone og stopped listes ikke som lingering (støy), men telles", () => {
    const rows = [row({ worker_id: "worker-live" }), ageRow(4_000_000, { worker_id: "worker-gone" }), ageRow(100_000, { worker_id: "worker-halted", status: "stopping" })];
    const [s] = summarizeWorkerRoles(rows, T0);
    expect(s?.health).toBe("ok");
    expect(s?.lingering).toEqual([]);
    expect(s?.instances).toEqual({ ok: 1, degraded: 0, stale: 0, gone: 1, stopped: 1 });
  });

  it("en forventet rolle uten rader er `missing` (aldri ok uten kilde); rollene er sortert", () => {
    const out = summarizeWorkerRoles([row({ role: "api", worker_id: "api-0001" })], T0, ["worker", "api"]);
    expect(out.map((s) => [s.role, s.health])).toEqual([["api", "ok"], ["worker", "missing"]]);
    expect(out[1]?.freshest).toBeNull();
    expect(out[1]?.age_ms).toBeNull();
  });

  it("likt tidspunkt avgjøres stabilt på worker_id (deterministisk)", () => {
    const a = row({ worker_id: "worker-b" });
    const b = row({ worker_id: "worker-a" });
    expect(summarizeWorkerRoles([a, b], T0)[0]?.freshest?.worker_id).toBe("worker-a");
    expect(summarizeWorkerRoles([b, a], T0)[0]?.freshest?.worker_id).toBe("worker-a");
  });
});

describe("tilgjengelighet i prosent (hjerteslag-bøtter)", () => {
  const B = WORKER_BEAT_BUCKET_MS;
  const cur = Math.floor(T0 / B) * B; // starten på den løpende (ufullstendige) bøtten
  const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => cur - (from + i) * B);

  it("ingen første bøtte = no_data (null, aldri 100 %)", () => {
    expect(computeAvailability({ role: "api", bucketStartsMs: [], firstBucketMs: null, nowMs: T0 })).toMatchObject({ percent: null, reason: "no_data", total_buckets: 0, since: null });
  });

  it("kun den løpende bøtten finnes = too_short (null), selv med et slag", () => {
    const r = computeAvailability({ role: "api", bucketStartsMs: [cur], firstBucketMs: cur, nowMs: T0 });
    expect(r).toMatchObject({ percent: null, reason: "too_short", ok_buckets: 0, total_buckets: 0 });
    expect(r.since).toBe(iso(cur));
  });

  it("alle fullførte bøtter har slag = 100,0 (og den løpende teller ikke med)", () => {
    const buckets = range(0, 13); // løpende + 12 fullførte
    const r = computeAvailability({ role: "api", bucketStartsMs: buckets, firstBucketMs: cur - 12 * B, nowMs: T0 });
    expect(r).toMatchObject({ percent: 100, ok_buckets: 12, total_buckets: 12, reason: "measured", window_ms: 12 * B });
  });

  it("et hull teller som nedetid: 9 av 12 = 75,0", () => {
    const missing = new Set([cur - 3 * B, cur - 4 * B, cur - 8 * B]);
    const buckets = range(1, 13).filter((b) => !missing.has(b));
    const r = computeAvailability({ role: "worker", bucketStartsMs: buckets, firstBucketMs: cur - 12 * B, nowMs: T0 });
    expect(r).toMatchObject({ percent: 75, ok_buckets: 9, total_buckets: 12 });
  });

  it("vinduet begynner ved rollens første slag (tiden før er ikke målt, og straffes ikke) og er høyst 24 t", () => {
    // første slag for 3 bøtter siden: bare 3 fullførte bøtter i nevneren, ikke 288
    const r = computeAvailability({ role: "api", bucketStartsMs: range(1, 4), firstBucketMs: cur - 3 * B, nowMs: T0 });
    expect(r).toMatchObject({ percent: 100, total_buckets: 3 });
    // første slag for 3 døgn siden: vinduet kappes til 24 t = 288 bøtter
    const long = computeAvailability({ role: "api", bucketStartsMs: range(1, 300), firstBucketMs: cur - 3 * 288 * B, nowMs: T0 });
    expect(long.total_buckets).toBe(288);
    expect(long.window_ms).toBe(WORKER_MEASUREMENT_WINDOW_MS);
  });

  it("bøtter utenfor vinduet og den løpende bøtten påvirker ikke tallet; duplikater teller én gang", () => {
    const r = computeAvailability({ role: "api", bucketStartsMs: [cur - B, cur - B, cur - 2 * B, cur - 400 * B, cur + B], firstBucketMs: cur - 2 * B, nowMs: T0 });
    expect(r).toMatchObject({ ok_buckets: 2, total_buckets: 2, percent: 100 });
  });

  it("den løpende (ufullstendige) og en framtidig bøtte dekker aldri et hull i en fullført bøtte: 1 av 2 = 50,0, ikke 100", () => {
    const withCurrent = computeAvailability({ role: "api", bucketStartsMs: [cur, cur - 2 * B], firstBucketMs: cur - 2 * B, nowMs: T0 });
    expect(withCurrent).toMatchObject({ ok_buckets: 1, total_buckets: 2, percent: 50 });
    const withFuture = computeAvailability({ role: "api", bucketStartsMs: [cur + B, cur - 2 * B], firstBucketMs: cur - 2 * B, nowMs: T0 });
    expect(withFuture).toMatchObject({ ok_buckets: 1, total_buckets: 2, percent: 50 });
  });

  it("prosenten avrundes til én desimal (1 av 3 = 33,3)", () => {
    const r = computeAvailability({ role: "api", bucketStartsMs: [cur - 3 * B], firstBucketMs: cur - 3 * B, nowMs: T0 });
    expect(r.percent).toBe(33.3);
  });

  it("D8/A09: grensene med ujustert `now` - vinduet starter i bøtten som inneholder «nå minus 24 t» (en bøtte nøyaktig PÅ starten telles, én før telles ikke), og den løpende bøtten er aldri med", () => {
    const now = T0 + 32 * 60_000 + 17_000; // 12:32:17 - midt i en 5-minutters bøtte, og et annet sted i timen enn 5-minutters-grensen (time- og 5-minutters-justering gir ulike starter)
    const current = Math.floor(now / B) * B; // 12:30 (den løpende bøtten)
    const start = current - 288 * B; // 12:30 i går: bøtten som inneholder «nå minus 24 t» (12:32:17 i går); time-justering ville gitt 12:00 og 294 bøtter
    const r = computeAvailability({
      role: "api", nowMs: now, firstBucketMs: start - 10 * B,
      bucketStartsMs: [start - B, start, start + B, current - B, current, current + B] // én før vinduet, to første i vinduet, siste fullførte, den løpende og en framtidig
    });
    expect(r).toMatchObject({ reason: "measured", total_buckets: 288, ok_buckets: 3, window_ms: 288 * B });
    expect(r.percent).toBe(1);
  });
});

describe("D8: vinduets start rundes NED til en hel bøtte, med samme funksjon i SQL-lesingen og i reglene", () => {
  const HOUR = WORKER_COUNTER_BUCKET_MS;
  const DAY = WORKER_MEASUREMENT_WINDOW_MS;
  const now = Date.UTC(2026, 11, 16, 12, 32, 17);

  it("nå minus vinduet, rundet ned: time-bøtter gir 12:00 i går, 5-minutters-bøtter gir 12:30 i går; et justert `nå` rykker ikke en bøtte", () => {
    expect(iso(measurementWindowStartMs(now, DAY, HOUR))).toBe("2026-12-15T12:00:00.000Z");
    expect(iso(measurementWindowStartMs(now, DAY, WORKER_BEAT_BUCKET_MS))).toBe("2026-12-15T12:30:00.000Z");
    expect(iso(measurementWindowStartMs(Date.UTC(2026, 11, 16, 12, 0, 0), DAY, HOUR))).toBe("2026-12-15T12:00:00.000Z");
    expect(iso(measurementWindowStartMs(Date.UTC(2026, 11, 16, 11, 59, 59, 999), DAY, HOUR))).toBe("2026-12-15T11:00:00.000Z");
    expect(measurementWindowStartMs(now, 0, HOUR)).toBe(Date.UTC(2026, 11, 16, 12, 0, 0));
  });

  it("A09: tellerne regnes i hele timer - en time-bøtte som delvis overlapper vinduet telles (akkurat PÅ vinduets start), bøtten før telles ikke, og «siden» er vinduets start (aldri 5-minutters-justert)", () => {
    const start = measurementWindowStartMs(now, DAY, HOUR); // 12:00 i går
    const rows = [
      { kind: "secret_scan_redactions", role: "api", bucketStartMs: start - HOUR, value: 100 }, // en time FØR vinduets start: utenfor
      { kind: "secret_scan_redactions", role: "api", bucketStartMs: start, value: 7 }, // akkurat på starten: med (grensen er `<`, ikke `<=`)
      { kind: "secret_scan_redactions", role: "worker", bucketStartMs: start + HOUR, value: 3 },
      { kind: "cloud_screen_withheld", role: "api", bucketStartMs: start, value: 50 } // en annen art
    ];
    const counted = sumWorkerCounter({ kind: "secret_scan_redactions", firstBeatMs: start - 40 * HOUR, nowMs: now, rows });
    expect(counted).toMatchObject({ total: 10, by_role: { api: 7, worker: 3 }, since: iso(start), reason: "measured" });
    // «siden» er det SENESTE av vinduets start og første måling: en yngre måling gir «siden» = første måling, uten å endre summen av raden i vinduet
    const young = sumWorkerCounter({ kind: "secret_scan_redactions", firstBeatMs: start + 5 * 60_000, nowMs: now, rows });
    expect(young.since).toBe(iso(start + 5 * 60_000));
    expect(young.total).toBe(10);
  });
});

describe("tellere: en null uten måling er IKKE «0»", () => {
  const first = T0 - 5 * WORKER_COUNTER_BUCKET_MS;
  const rows = [
    { kind: "secret_scan_redactions", role: "api", bucketStartMs: T0 - 2 * WORKER_COUNTER_BUCKET_MS, value: 3 },
    { kind: "secret_scan_redactions", role: "worker", bucketStartMs: T0 - WORKER_COUNTER_BUCKET_MS, value: 4 },
    { kind: "cloud_screen_withheld", role: "api", bucketStartMs: T0 - WORKER_COUNTER_BUCKET_MS, value: 9 },
    { kind: "secret_scan_redactions", role: "api", bucketStartMs: T0 - 40 * WORKER_COUNTER_BUCKET_MS, value: 1000 }
  ];

  it("uten første hjerteslag er tellerne no_data (ikke 0)", () => {
    expect(sumWorkerCounter({ kind: "secret_scan_redactions", rows, firstBeatMs: null, nowMs: T0 })).toEqual({ kind: "secret_scan_redactions", total: 0, since: null, reason: "no_data", by_role: {} });
  });

  it("summerer kun riktig art innenfor vinduet, med fordeling per rolle og «siden»", () => {
    const secret = sumWorkerCounter({ kind: "secret_scan_redactions", rows, firstBeatMs: first, nowMs: T0 });
    expect(secret).toMatchObject({ total: 7, reason: "measured", by_role: { api: 3, worker: 4 } });
    expect(secret.since).toBe(iso(first));
    expect(sumWorkerCounter({ kind: "cloud_screen_withheld", rows, firstBeatMs: first, nowMs: T0 }).total).toBe(9);
  });

  it("målt, men ingenting talt = 0 med «siden» (en ekte null fordi målingen kjørte)", () => {
    expect(sumWorkerCounter({ kind: "cloud_screen_withheld", rows: [], firstBeatMs: first, nowMs: T0 })).toMatchObject({ total: 0, reason: "measured" });
  });

  it("negative og ikke-endelige verdier telles ikke", () => {
    const bad = [{ kind: "secret_scan_redactions", role: "api", bucketStartMs: T0 - 1, value: -5 }, { kind: "secret_scan_redactions", role: "api", bucketStartMs: T0 - 1, value: Number.NaN }];
    expect(sumWorkerCounter({ kind: "secret_scan_redactions", rows: bad, firstBeatMs: first, nowMs: T0 }).total).toBe(0);
  });
});

describe("oversikten settes sammen av rådata med injisert tid", () => {
  it("tilgjengelighet per rolle, tellere og «målt siden» (tidligste første slag)", () => {
    const B = WORKER_BEAT_BUCKET_MS;
    const cur = Math.floor(T0 / B) * B;
    const raw: WorkerRegistryRaw = {
      rows: [row({ role: "api", worker_id: "api-0001" }), row({ role: "worker", worker_id: "worker-0001" })],
      beat_buckets: [{ role: "api", bucket_start_ms: cur - B }, { role: "api", bucket_start_ms: cur - 2 * B }, { role: "worker", bucket_start_ms: cur - B }],
      first_beat_ms: { api: cur - 2 * B, worker: cur - B },
      counter_rows: [{ kind: "cloud_screen_withheld", role: "api", bucket_start_ms: cur, value: 2 }]
    };
    const o = deriveWorkerOverview(raw, T0, ["api", "worker"]);
    expect(o.roles.map((r) => [r.role, r.health])).toEqual([["api", "ok"], ["worker", "ok"]]);
    expect(o.availability.map((a) => [a.role, a.percent, a.total_buckets])).toEqual([["api", 100, 2], ["worker", 100, 1]]);
    expect(o.measured_since).toBe(iso(cur - 2 * B));
    expect(o.counters.find((c) => c.kind === "cloud_screen_withheld")).toMatchObject({ total: 2, reason: "measured" });
    expect(o.counters.find((c) => c.kind === "secret_scan_redactions")).toMatchObject({ total: 0, reason: "measured" });
  });

  it("uten noen hjerteslag: ingenting er målt (tellerne no_data, ingen tilgjengelighet, forventede roller missing)", () => {
    const o = deriveWorkerOverview({ rows: [], beat_buckets: [], first_beat_ms: {}, counter_rows: [] }, T0, ["api", "worker"]);
    expect(o.measured_since).toBeNull();
    expect(o.availability).toEqual([]);
    expect(o.counters.every((c) => c.reason === "no_data")).toBe(true);
    expect(o.roles.map((r) => r.health)).toEqual(["missing", "missing"]);
  });
});

describe("inndata valideres før skriving (rene feil, aldri databasens CHECK-brudd)", () => {
  const base: WorkerBeat = { worker_id: "worker-aaaa0001", role: "worker", build: "unknown", status: "running", interval_ms: 30_000, started_at: new Date(T0) };
  const bad = (over: Partial<WorkerBeat>, field: string): void => {
    expect(() => validateWorkerBeat({ ...base, ...over }), field).toThrow(new WorkerRegistryInputError(field));
  };

  it("et gyldig slag normaliseres (kontraktsversjon 1, ingen kapabiliteter, ingen disk)", () => {
    expect(validateWorkerBeat(base)).toMatchObject({ contract_version: 1, capabilities: [], disk: [], interval_ms: 30_000 });
  });

  it("avviser ugyldig worker_id, rolle, bygg, kontraktsversjon, kapabiliteter, status, intervall og starttidspunkt", () => {
    bad({ worker_id: "" }, "worker_id");
    bad({ worker_id: "x y" }, "worker_id");
    bad({ worker_id: "-leading" }, "worker_id");
    bad({ role: "Worker" }, "role");
    bad({ role: "1api" }, "role");
    bad({ build: "has space" }, "build");
    bad({ build: "x".repeat(41) }, "build");
    bad({ build: "x".repeat(65) }, "build");
    // B-7 (D6): bygg-id er et kort merke i små bokstaver og tall - en token-lignende verdi (store bokstaver, understrek) og e-post-/sti-former passerer ikke
    bad({ build: tok.github() }, "build");
    bad({ build: "Abc1234" }, "build");
    bad({ build: "abc_1234" }, "build");
    bad({ build: "a@b" }, "build");
    bad({ build: "/home/x" }, "build");
    bad({ build: "abc1234\n" }, "build");
    bad({ build: "-abc" }, "build");
    bad({ contract_version: 0 }, "contract_version");
    bad({ contract_version: 1.5 }, "contract_version");
    bad({ capabilities: ["Ok"] }, "capabilities");
    bad({ capabilities: ["a", "a"] }, "capabilities");
    bad({ capabilities: Array.from({ length: WORKER_MAX_CAPABILITIES + 1 }, (_, i) => `c${i}`) }, "capabilities");
    // B-7 (D6): hver kapabilitet er en kort kode (1-40 tegn av a-z0-9_.-), aldri fritekst
    bad({ capabilities: ["vision:snapshots"] }, "capabilities");
    bad({ capabilities: ["has space"] }, "capabilities");
    bad({ capabilities: ["a@b"] }, "capabilities");
    bad({ capabilities: ["/home/x"] }, "capabilities");
    bad({ capabilities: [""] }, "capabilities");
    bad({ capabilities: ["a".repeat(41)] }, "capabilities");
    bad({ capabilities: ["tasks.claim\n"] }, "capabilities");
    bad({ status: "dead" as unknown as WorkerBeat["status"] }, "status");
    bad({ interval_ms: 999 }, "interval_ms");
    bad({ interval_ms: 120_001 }, "interval_ms");
    bad({ interval_ms: 30_000.5 }, "interval_ms");
    bad({ started_at: new Date("x") }, "started_at");
  });

  it("grensene for intervallet (1 s og 120 s) er gyldige, og kapabiliteter i riktig format beholdes (JX1b utvider)", () => {
    expect(validateWorkerBeat({ ...base, interval_ms: 1_000 }).interval_ms).toBe(1_000);
    expect(validateWorkerBeat({ ...base, interval_ms: 120_000 }).interval_ms).toBe(120_000);
    expect(validateWorkerBeat({ ...base, capabilities: ["tasks.claim", "vision.snapshots"] }).capabilities).toEqual(["tasks.claim", "vision.snapshots"]);
  });

  it("eksakte grenser (D6): 20 kapabiliteter og 40 tegn per kapabilitet er gyldige; bygg-id på 40 tegn og versjonsformen er gyldige", () => {
    const twenty = Array.from({ length: WORKER_MAX_CAPABILITIES }, (_, i) => `c${i}`);
    expect(WORKER_MAX_CAPABILITIES).toBe(20);
    expect(validateWorkerBeat({ ...base, capabilities: twenty }).capabilities).toEqual(twenty);
    expect(validateWorkerBeat({ ...base, capabilities: ["a".repeat(40)] }).capabilities).toEqual(["a".repeat(40)]);
    expect(validateWorkerBeat({ ...base, capabilities: ["a.b_c-d9"] }).capabilities).toEqual(["a.b_c-d9"]);
    for (const build of ["x".repeat(40), "1.2.3+build-5", "abc1234", "unknown", "9"]) expect(validateWorkerBeat({ ...base, build }).build, build).toBe(build);
  });

  it("formatene i koden og CHECK-vaktene i migrasjon 300 er de SAMME (ingen glidning mellom oppstartsvalideringen, `validateWorkerBeat` og databasen)", () => {
    const sql = readFileSync(new URL("../src/db/migrations/300_worker_registry.sql", import.meta.url), "utf8");
    // jsonpath-strengene skriver `[.]` der TypeScript skriver `\.`: samme mønster, to skrivemåter
    const inSql = (re: RegExp): string => re.source.replaceAll("\\.", "[.]");
    expect(sql).toContain(`CONSTRAINT worker_registry_build_ck CHECK (build ~ '${WORKER_BUILD_PATTERN.source}')`);
    expect(sql).toContain(`"${WORKER_CAPABILITY_PATTERN.source}"`);
    expect(sql).toContain(`jsonb_array_length(capabilities) <= ${WORKER_MAX_CAPABILITIES}`);
    // disk-feltene i `detail`: etikett, ISO-tid, feilkoder, antall målinger og størrelsesgrensen er de samme som `sanitizeDiskReadings` godtar
    expect(sql).toContain(`"${inSql(WORKER_DISK_LABEL_PATTERN)}"`);
    expect(sql).toContain(`"${inSql(WORKER_DISK_TIME_PATTERN)}"`);
    expect(sql).toContain('(@ != "probe_failed" && @ != "probe_timeout")');
    expect(sql).toContain(`jsonb_array_length(detail -> 'disk') <= ${WORKER_MAX_DISK_READINGS}`);
    expect(sql).toContain("octet_length(detail::text) <= 1280");
    expect(sql).toContain(`@ > ${Number.MAX_SAFE_INTEGER}`);
    // nøklene i en måling er de samme som `DiskReading` har (ingen sti, ingen fritekst)
    expect(sql).toContain('@.key != "label" && @.key != "free_bytes" && @.key != "total_bytes" && @.key != "measured_at" && @.key != "error"');
  });

  it("diskmålinger: lukket form (etikett, tall, ISO-tid eller en lukket feilkode); aldri sti, aldri fri tekst", () => {
    const ok: DiskReading = { label: "root", free_bytes: 10, total_bytes: 100, measured_at: iso(T0) };
    expect(sanitizeDiskReadings([ok])).toEqual([ok]);
    expect(sanitizeDiskReadings([{ label: "backup", free_bytes: null, total_bytes: null, measured_at: iso(T0), error: "probe_timeout" }])).toEqual([{ label: "backup", free_bytes: null, total_bytes: null, measured_at: iso(T0), error: "probe_timeout" }]);
    expect(() => sanitizeDiskReadings([{ ...ok, label: "/etc" }])).toThrow(/disk.label/);
    expect(() => sanitizeDiskReadings([ok, ok])).toThrow(/disk.label/);
    expect(() => sanitizeDiskReadings([{ ...ok, free_bytes: 101 }])).toThrow(/disk.bytes/);
    expect(() => sanitizeDiskReadings([{ ...ok, free_bytes: -1 }])).toThrow(/disk.bytes/);
    expect(() => sanitizeDiskReadings([{ ...ok, total_bytes: Number.POSITIVE_INFINITY }])).toThrow(/disk.bytes/);
    expect(() => sanitizeDiskReadings([{ ...ok, measured_at: "nei" }])).toThrow(/disk.measured_at/);
    // D6: størrelsene er høyst 2^53-1 og tidspunktet har et firesifret år (samme grenser som `worker_registry_detail_ck`, så en ekstrem verdi gir en ren inndatafeil og ikke et CHECK-brudd som feller hele slaget)
    expect(sanitizeDiskReadings([{ ...ok, free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER }])).toEqual([{ ...ok, free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER }]);
    expect(() => sanitizeDiskReadings([{ ...ok, free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER + 2 }])).toThrow(/disk.bytes/);
    expect(() => sanitizeDiskReadings([{ ...ok, measured_at: "+275760-09-13T00:00:00.000Z" }])).toThrow(/disk.measured_at/);
    expect(sanitizeDiskReadings([{ ...ok, measured_at: "9999-12-31T23:59:59.999Z" }])[0]?.measured_at).toBe("9999-12-31T23:59:59.999Z");
    expect(() => sanitizeDiskReadings([{ label: "root", free_bytes: null, total_bytes: null, measured_at: iso(T0), error: "boom: /secret/path" as unknown as "probe_failed" }])).toThrow(/disk.error/);
    expect(() => sanitizeDiskReadings(Array.from({ length: 9 }, (_, i) => ({ ...ok, label: `d${i}` })))).toThrow(/disk/);
    expect(sanitizeDiskReadings(undefined)).toEqual([]);
  });
});

describe("prosess-tellerne", () => {
  it("add/drain/restore: drain nullstiller, restore legger tilbake (en mislykket flush mister ikke tellingen)", () => {
    const c = new WorkerCounters();
    c.add("secret_scan_redactions", 2);
    c.add("secret_scan_redactions");
    c.add("cloud_screen_withheld", 5);
    c.add("cloud_screen_withheld", 0);
    c.add("cloud_screen_withheld", -3);
    c.add("cloud_screen_withheld", Number.NaN);
    const drained = c.drain();
    expect(drained).toEqual([{ kind: "secret_scan_redactions", count: 3 }, { kind: "cloud_screen_withheld", count: 5 }]);
    expect(c.drain()).toEqual([]);
    c.restore(drained);
    c.add("secret_scan_redactions", 1);
    expect(c.drain()).toEqual([{ kind: "secret_scan_redactions", count: 4 }, { kind: "cloud_screen_withheld", count: 5 }]);
  });
});

describe("skannerens observatør (telling av fjerninger uten å røre skanningen)", () => {
  afterEach(() => setSecretScanObserver(undefined));

  it("kalles med antall fjernede forekomster kun når noe faktisk ble redigert; aldri med innhold", () => {
    const seen: unknown[] = [];
    setSecretScanObserver((info) => seen.push(info));
    scanForSecrets("ingenting å fjerne her");
    expect(seen).toEqual([]);
    const one = tok.github();
    scanForSecrets(`a ${one} b`);
    expect(seen).toEqual([{ redactions: 1 }]);
    scanForSecrets(`${one} og ${tok.github()}`);
    expect(seen).toEqual([{ redactions: 1 }, { redactions: 2 }]);
    expect(JSON.stringify(seen)).not.toContain(one);
  });

  it("den STRUKTURERTE skanneren (revisjon, outbox, eksport) teller også - søsken-strenger i ett objekt, enkeltstrenger og verdier under hemmelige nøkkelnavn - og aldri med innhold; ingenting å fjerne gir ingen kall", () => {
    const seen: Array<{ redactions: number }> = [];
    setSecretScanObserver((info) => seen.push(info));
    const a = tok.github(1);
    const b = tok.github(2);
    // flere strenger i samme objekt skannes sammen (egen sti som ikke går via `applySecretSpans`): to hemmeligheter = to fjerninger
    const siblings = scanStructuredForSecrets({ subject: "Tilgang", content: `nøkkel ${a}`, note: `og ${b}` });
    expect(JSON.stringify(siblings.value)).not.toContain(a);
    expect(JSON.stringify(siblings.value)).not.toContain(b);
    expect(seen.reduce((n, i) => n + i.redactions, 0)).toBe(2);
    seen.length = 0;
    // en enkelt streng går via `scanForSecrets` (kalles én gang, ikke to ganger)
    scanStructuredForSecrets(`bare en ${a}`);
    expect(seen).toEqual([{ redactions: 1 }]);
    seen.length = 0;
    // en verdi under et hemmelig nøkkelnavn er også en fjerning
    scanStructuredForSecrets({ password: body(14, 3) });
    expect(seen).toEqual([{ redactions: 1 }]);
    seen.length = 0;
    scanStructuredForSecrets({ subject: "Kaffe", content: "ingenting å fjerne her", n: 3 });
    expect(seen).toEqual([]);
    expect(JSON.stringify(seen)).not.toContain(a);
  });

  it("den strukturerte skanningen er identisk uten observatør og med en observatør som kaster", () => {
    const input = { subject: "Tilgang", content: `nøkkel ${tok.github(1)}`, note: `og ${tok.github(2)}`, password: body(14, 3) };
    const without = scanStructuredForSecrets(input);
    setSecretScanObserver(() => {
      throw new Error("telling feilet");
    });
    expect(scanStructuredForSecrets(input)).toEqual(without);
    setSecretScanObserver(undefined);
    expect(scanStructuredForSecrets(input)).toEqual(without);
    expect(JSON.stringify(without.value)).toContain("[REDACTED:");
  });

  it("en observatør som kaster endrer ikke resultatet; uten observatør er oppførselen uendret", () => {
    const secret = tok.github();
    const without = scanForSecrets(`x ${secret} y`);
    setSecretScanObserver(() => {
      throw new Error("telling feilet");
    });
    expect(scanForSecrets(`x ${secret} y`)).toEqual(without);
    setSecretScanObserver(undefined);
    expect(scanForSecrets(`x ${secret} y`)).toEqual(without);
    expect(without.text).toBe("x [REDACTED:github_token] y");
  });
});
