import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgWorkerRegistry } from "@jarvis/core";
import type { IdentityContext } from "@jarvis/contracts";
import { ExecutiveService, ExecutiveTransport, shapeSloReportForCloud, type Observation, type ObservationReader, type SloReport, type SloResult } from "@jarvis/executive";
import { PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";
import type { ToolGateway, ToolInvocationContext } from "@jarvis/tool-gateway";
import { runWithModelScope } from "../../../modules/tool-gateway/src/model-scope.ts";
import type { ExtendedSloPorts } from "../src/slo-extended-source.ts";
import { buildSloReaders, createSloReportProvider } from "../src/slo-source.ts";
import { EXPECTED_CORRUPTED, EXPECTED_STALE_SOURCES, insertCost, insertEvalRun, insertMemory, insertOutcomeCost, insertSync, NOW, replica, seedAllSources, startSloDb, T, type SloDb } from "./support/wpev2-seed.ts";

/**
 * WP-EV2 (flagg PÅ) mot ekte Postgres (RLS som jarvis_app) med den ekte hjerteslag-lesingen og utfallslager-leseporten. Testdataene har rader hos annen tenant, i `health`/`guest`, utenfor vinduene, i åpne blindsammenligninger
 * og erstattede observasjoner: ingen av dem skal telle.
 */
const EMPTY_TENANT = "ev2x-tenant-empty";
const UNSURE_TENANT = "ev2x-tenant-unsure";
const INTERNAL_TENANT = "ev2x-tenant-internal";
const REPEAT_TENANT = "ev2x-tenant-repeat";
const DETECTOR_TENANT = "ev2x-tenant-detectors";
const SPLIT_TENANT = "ev2x-tenant-split";

let db: SloDb;
beforeAll(async () => {
  db = await startSloDb("jarvis_ev2x_on");
  await db.admin.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${EMPTY_TENANT}','Tom','person'), ('${UNSURE_TENANT}','Uavklart','person'), ('${INTERNAL_TENANT}','Interne','person'), ('${REPEAT_TENANT}','Gjentatte','person'), ('${DETECTOR_TENANT}','Detektorer','person'), ('${SPLIT_TENANT}','Fordelte','person')`);
  await seedAllSources(db.admin);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const ports = (pool: pg.Pool = db.app) => ({ workers: new PgWorkerRegistry(pool), outcomes: new PgOutcomeLedgerReader(pool) });
const report = (tenant = T, extended: ExtendedSloPorts = ports()) => createSloReportProvider(db.app, tenant, { now: () => NOW, extended })();
const slo = (r: SloReport, id: string): SloResult => r.slos.find((s) => s.id === id)!;
const check = (r: SloReport, kind: string) => r.data_quality?.checks.find((c) => c.kind === kind);
/** Selvmodell-leserne gir én observasjon per område. */
const observe = async (readers: Record<string, ObservationReader>, id: string): Promise<Observation> => (await readers[id]!()) as Observation;

describe("WP-EV2: de nye tjenestemålene", () => {
  it("hjerteslag: svakeste forventede rolle med 248 av 288 bøtter er et brudd", async () => {
    const s = slo(await report(), "worker_availability");
    expect(s).toMatchObject({ status: "BREACH", subject: "worker", samples: 288, source: "worker_measurements (hjerteslag)" });
    expect(s.value).toBeCloseTo(248 / 288, 5);
    expect(s.detail).toMatch(/^worker: 86,1 %|^worker: 86\.1 %/);
  });

  it("integrasjoner: svakeste verktøy med nok kall, og en visning uten finansverktøy for skyen", async () => {
    const s = slo(await report(), "integration_success");
    expect(s).toMatchObject({ status: "BREACH", subject: "finance_stripe", samples: 6 });
    expect(s.value).toBeCloseTo(1 / 6, 5);
    expect(s.cloud_view).toMatchObject({ status: "BREACH", subject: "github", samples: 6, value: 0.5 });
    expect(s).toMatchObject({ label: "Integrasjoner: skrivehandlinger lykkes (svakeste verktøy)", source: "tool_executions (skrivehandlinger per leverandørverktøy)" });
  });

  it("interne Jarvis-verktøy (oppgaver, minne, executive, abonnement) er ikke integrasjoner; annonseleverandørene utenfor registeret er det", async () => {
    const at = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    let n = 0;
    const add = async (tool_id: string, status: string, count: number) => {
      for (let i = 0; i < count; i++) await db.admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES ($1,$2,$3,'act',$4,$5)", [INTERNAL_TENANT, `i-${(n += 1)}`, tool_id, status, at]);
    };
    for (const tool of ["tasks", "memory", "executive", "finance_spend", "business", "comms"]) await add(tool, "failed", 6);
    expect(slo(await report(INTERNAL_TENANT), "integration_success")).toMatchObject({ status: "UNKNOWN", samples: 0, value: null });
    await add("calendar", "succeeded", 5);
    const ok = slo(await report(INTERNAL_TENANT), "integration_success");
    expect(ok).toMatchObject({ status: "OK", subject: "calendar", samples: 5, value: 1 });
    await add("googleads", "failed", 6);
    expect(slo(await report(INTERNAL_TENANT), "integration_success")).toMatchObject({ status: "BREACH", subject: "googleads" });
  });

  it("alle connector-verktøyene og infra-målene teller, med id-en verktøyet faktisk journalføres under", async () => {
    const at = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    let n = 0;
    for (const tool of ["email", "home-assistant", "mcp_zapier", "browser", "gce", "postgres_ops", "finance", "metaads"]) {
      await db.admin.query("DELETE FROM tool_executions WHERE tenant_id = $1", [INTERNAL_TENANT]);
      for (let i = 0; i < 5; i++) await db.admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES ($1,$2,$3,'act','failed',$4)", [INTERNAL_TENANT, `c-${(n += 1)}`, tool, at]);
      expect(slo(await report(INTERNAL_TENANT), "integration_success"), tool).toMatchObject({ status: "BREACH", subject: tool });
    }
  });

  it("minne-uttrekk: 9 av 12 siste døgn er et brudd; den andre tenantens 50 feil teller ikke", async () => {
    expect(slo(await report(), "memory_extract_success")).toMatchObject({ status: "BREACH", samples: 12, value: 0.75 });
  });

  it("uavklarte kall (`unverified`, gamle reservasjoner) gjør et ellers innfridd integrasjonsmål UKJENT; ferske reservasjoner teller ikke", async () => {
    const at = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();
    let n = 0;
    const add = (status: string, minutes: number) => db.admin.query("INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at) VALUES ($1,$2,'drive','act',$3,$4)", [UNSURE_TENANT, `u-${(n += 1)}`, status, at(minutes)]);
    for (let i = 0; i < 10; i++) await add("succeeded", 60 + i);
    await add("unverified", 30);
    for (let i = 0; i < 5; i++) await add("reserved", 1);
    expect(slo(await report(UNSURE_TENANT), "integration_success")).toMatchObject({ status: "OK", samples: 10, value: 1 });
    await add("reserved", 10);
    const s = slo(await report(UNSURE_TENANT), "integration_success");
    expect(s).toMatchObject({ status: "UNKNOWN", samples: 10 });
    expect(s.detail).toContain("2 kall har uavklart utfall");
  });

  it("de seks grunnmålene er med, i samme rekkefølge, foran de tre nye", async () => {
    expect((await report()).slos.map((s) => s.id)).toEqual(["chat_success", "chat_ttft_p95", "chat_latency_p95", "background_success", "tools_success", "jobs_success", "worker_availability", "integration_success", "memory_extract_success"]);
  });

  it("uten data er alle de nye målene UNKNOWN, ingen synk-tilstand er UKJENT (aldri 0) og baselines for lite data", async () => {
    const r = await report(EMPTY_TENANT);
    for (const id of ["worker_availability", "integration_success", "memory_extract_success"]) expect(slo(r, id).status, id).toBe("UNKNOWN");
    expect(r.drift?.findings).toEqual([]);
    expect(r.drift?.insufficient).toEqual(["eval:score", "jobs", "model:BACKGROUND", "model:CHAT", "outcome:cost", "tools", "user:corrections"]);
    expect(r.drift?.series_total).toBe(7);
    expect(check(r, "corrupted")?.count).toBe(0);
    expect(check(r, "stale_integration")).toMatchObject({ count: null, deferred: "ingen synk-tilstand registrert" });
    const readers = buildSloReaders(() => Promise.resolve(r));
    expect((await observe(readers, "drift")).status).toBe("UNKNOWN");
    expect((await observe(readers, "slo")).status).toBe("UNKNOWN");
  });

  it("uten hjerteslag- og utfallsporten er det ærlig UKJENT med årsak", async () => {
    const r = await report(T, {});
    expect(slo(r, "worker_availability")).toMatchObject({ status: "UNKNOWN", samples: 0 });
    expect(slo(r, "worker_availability").detail).toContain("JARVIS_WORKER_REGISTRY");
    expect(r.drift?.insufficient).toContain("outcome:cost");
    expect(r.drift?.findings.map((f) => f.metric)).not.toContain("cost_per_outcome_ore");
    expect(r.not_measured.join(" ")).toContain("JARVIS_EV_OUTCOME_LEDGER");
  });

  it("en kilde som svikter gir UNKNOWN og ærlig tekst, aldri en feil fra rapporten", async () => {
    const boom = { read: async () => { throw new Error("boom"); }, successOutcomeTaskIds: async () => { throw new Error("boom"); } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await report(T, { workers: boom, outcomes: boom });
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    warn.mockRestore();
    expect(logged).toContain('"msg":"ev2_slo_read_failed","part":"outcomes","error":"Error"');
    expect(logged).not.toContain("boom");
    expect(slo(r, "worker_availability")).toMatchObject({ status: "UNKNOWN" });
    expect(slo(r, "worker_availability").detail).toContain("måling feilet");
    expect(r.not_measured.join(" ")).toContain("utfallene kunne ikke leses");
    expect(r.drift?.insufficient).toContain("outcome:cost");
  });

  /** En pool der spørringer mot `table` avvises (alt annet går til den ekte databasen). */
  const denying = (table: string): pg.Pool =>
    ({
      query: db.app.query.bind(db.app),
      connect: async () => {
        const client = await db.app.connect();
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return Object.assign(Object.create(client) as pg.PoolClient, {
          query: (...args: unknown[]) => (typeof args[0] === "string" && args[0].includes(table) ? Promise.reject(new Error("tool table denied")) : original(...args)),
          release: client.release.bind(client)
        });
      }
    }) as unknown as pg.Pool;

  it("en database som nekter verktøytabellen gir UNKNOWN for verktøymålene (også i sky-visningen), resten virker", async () => {
    const failing = denying("tool_executions");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await createSloReportProvider(failing, T, { now: () => NOW, extended: ports() })();
    expect(slo(r, "integration_success")).toMatchObject({ status: "UNKNOWN", value: null, cloud_view: { status: "UNKNOWN", detail: "måling feilet" } });
    expect(slo(r, "memory_extract_success").status).toBe("BREACH");
    // Feilen logges med del og feilklasse, aldri feilteksten.
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    warn.mockRestore();
    expect(logged).toContain('"msg":"ev2_slo_read_failed","part":"integration","error":"Error"');
    expect(logged).not.toContain("tool table denied");
  });

  it("en eval-lesing som feiler gir «kunne ikke leses», aldri stabil eval-score", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await createSloReportProvider(denying("eval_runs"), T, { now: () => NOW, extended: ports() })();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain('"part":"eval"');
    warn.mockRestore();
    expect(r.not_measured).toContain("Eval-score: kunne ikke leses");
    expect(r.drift?.insufficient).toContain("eval:score");
    expect(r.drift?.findings.filter((f) => f.metric === "eval_score")).toEqual([]);
  });
});

describe("WP-EV2: baselines", () => {
  it("eval-score faller fra 90 % til 60 % i samme suite og modell; åpne sammenligninger, delvise, andre modeller og annen tenant teller ikke", async () => {
    const f = (await report()).drift?.findings.filter((x) => x.metric === "eval_score") ?? [];
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ series: "eval:score", subject: "chat-basics", baseline_samples: 25, recent_samples: 12 });
    expect(f[0]?.baseline).toBeCloseTo(0.9, 5);
    expect(f[0]?.recent).toBeCloseTo(0.6, 5);
    expect(f[0]?.detail).toContain("testprovider/testmodel");
  });

  it("kostnad per vellykket utfall går fra 1000 til 3000 øre i business; FAILED, erstattede og annen tenant teller ikke, og utfall uten kostnad telles", async () => {
    const r = await report();
    const f = r.drift?.findings.filter((x) => x.metric === "cost_per_outcome_ore") ?? [];
    expect(f).toEqual([expect.objectContaining({ subject: "business", baseline: 1000, recent: 3000, change: 2, baseline_samples: 12, recent_samples: 6 })]);
    expect(r.not_measured).toContain("Kost per vellykket utfall: 2 vellykkede utfall uten kostnadsføring er holdt utenfor");
    expect(r.not_measured).toContain("Eval-score: 2 merket for manuell vurdering (eierens vurdering leses ikke) og 1 feil er holdt utenfor scoren");
    // «tiny», den andre modellen og den endrede suiten har svar, men ikke nok i begge vinduer: de sies, aldri stilt som stabile.
    expect(r.not_measured).toContain("Eval-score: 3 sammenlikningsgrunnlag (suite og modell) har for få svar til å vurdere forverring");
    // «personal» har bare tre utfall siste uken og ingen før: rommet sies, aldri stilt som stabilt.
    expect(r.not_measured).toContain("Kost per vellykket utfall: 1 minnerom har for lite grunnlag til å vurdere forverring");
    // Utfall med kostnadsføring finnes, så rapporten sier aldri at kostnaden ikke kan vurderes ennå.
    expect(r.not_measured.filter((l) => l.startsWith("Kost per vellykket utfall: kan ikke vurderes"))).toEqual([]);
  });

  it("hvert utfall telles, mens oppgavens kostnad fordeles på utfallene (samme oppgave med flere utfall)", async () => {
    await replica(db.admin, async (c) => {
      const day = (days: number, i: number): string => new Date(NOW.getTime() - days * 86_400_000 + i * 60_000).toISOString();
      // Basis: 6 oppgaver à 2000 øre med to utfall hver (1000 per utfall). Siste uke: 2 oppgaver à 9000 øre med tre utfall hver (3000 per utfall).
      for (let i = 0; i < 12; i++) await insertOutcomeCost(c, { tenant: REPEAT_TENANT, task_id: `rb-${i % 6}`, recorded_at: day(20, i), cost_ore: i < 6 ? 2000 : null });
      for (let i = 0; i < 6; i++) await insertOutcomeCost(c, { tenant: REPEAT_TENANT, task_id: `rr-${i % 2}`, recorded_at: day(2, i), cost_ore: i < 2 ? 9000 : null });
    });
    const f = (await report(REPEAT_TENANT)).drift?.findings.filter((x) => x.metric === "cost_per_outcome_ore") ?? [];
    expect(f).toEqual([expect.objectContaining({ subject: "business", baseline: 1000, recent: 3000, baseline_samples: 12, recent_samples: 6 })]);
  });

  it("en oppgave med utfall i begge vinduer får kostnaden fordelt etter antall utfall, ikke talt i hvert vindu", async () => {
    await replica(db.admin, async (c) => {
      const day = (days: number, i: number): string => new Date(NOW.getTime() - days * 86_400_000 + i * 60_000).toISOString();
      // Begge rommene: én oppgave à 25000 øre med 20 utfall i basis og 5 siste uke (1000 per utfall overalt).
      for (const space of ["business", "personal"]) {
        for (let i = 0; i < 20; i++) await insertOutcomeCost(c, { tenant: SPLIT_TENANT, space, task_id: `delt-${space}`, recorded_at: day(20, i), cost_ore: i === 0 ? 25_000 : null });
        for (let i = 0; i < 5; i++) await insertOutcomeCost(c, { tenant: SPLIT_TENANT, space, task_id: `delt-${space}`, recorded_at: day(2, i), cost_ore: null });
      }
      // «personal» får i tillegg 5 dyre utfall siste uken: (5000 + 20000) / 10 = 2500 mot 1000.
      for (let i = 0; i < 5; i++) await insertOutcomeCost(c, { tenant: SPLIT_TENANT, space: "personal", task_id: `dyr-${i}`, recorded_at: day(1, i), cost_ore: 4000 });
    });
    const drift = (await report(SPLIT_TENANT)).drift!;
    expect(drift.findings.filter((x) => x.metric === "cost_per_outcome_ore")).toEqual([expect.objectContaining({ subject: "personal", baseline: 1000, recent: 2500, baseline_samples: 20, recent_samples: 10 })]);
    expect(drift.insufficient).not.toContain("outcome:cost");
  });

  it("et avkortet utvalg sies, og vurderes aldri", async () => {
    const real = new PgOutcomeLedgerReader(db.app);
    const cut = { successOutcomeTaskIds: async (...args: Parameters<PgOutcomeLedgerReader["successOutcomeTaskIds"]>) => ({ ...(await real.successOutcomeTaskIds(...args)), truncated: true }) };
    const r = await report(T, { outcomes: cut });
    expect(r.drift?.findings.filter((x) => x.metric === "cost_per_outcome_ore")).toEqual([]);
    expect(r.drift?.insufficient).toContain("outcome:cost");
    expect(r.not_measured).toContain("Kost per vellykket utfall: utvalget er avkortet, så det vurderes ikke");
  });

  it("brukerkorrigeringer er alltid for lite data og UKJENT, aldri 0 eller OK", async () => {
    const r = await report();
    expect(r.drift?.insufficient).toContain("user:corrections");
    expect(r.not_measured.find((l) => l.startsWith("Brukerkorrigeringsrate"))).toContain("UKJENT");
    expect(r.slos.map((s) => s.id).join(" ")).not.toContain("correction");
    expect(r.summary_no).toContain("Brukerkorrigeringsrate: UKJENT");
  });
});

describe("WP-EV2: datakvalitet", () => {
  it(`teller ${EXPECTED_CORRUPTED} korrupte rader og ${EXPECTED_STALE_SOURCES} foreldede kilder (kun tall), aldri health/guest eller annen tenant`, async () => {
    const r = await report();
    expect(check(r, "corrupted")?.count).toBe(EXPECTED_CORRUPTED);
    expect(check(r, "stale_integration")?.count).toBe(EXPECTED_STALE_SOURCES);
    expect(check(r, "expired_but_active")?.count).toBe(1);
    expect(check(r, "stale_quarantine")?.count).toBe(1);
    const text = JSON.stringify(r);
    expect(text.match(/tekst (c|ok|no)-|s\.(c|ok|no)-|linje en|apostrof|æøå|stale-watermark|stale-full|health-stale/)).toBeNull();
  });

  it("selvmodellen sier hva som er funnet og hva den bygger på", async () => {
    const provider = createSloReportProvider(db.app, T, { now: () => NOW, extended: ports() });
    const readers = buildSloReaders(provider);
    const dq = await observe(readers, "data_quality");
    expect(dq).toMatchObject({ status: "DEGRADED", source: "memory_items og knowledge_sync_state (dataskvalitet)" });
    expect(dq.detail).toContain(`${EXPECTED_CORRUPTED} korrupte data`);
    expect(dq.detail).toContain(`${EXPECTED_STALE_SOURCES} foreldede integrasjonsdata`);
    expect((await observe(readers, "slo")).source).toContain("worker_measurements");
    const drift = await observe(readers, "drift");
    expect(drift.status).toBe("DEGRADED");
    expect(drift.detail).toContain("eval:score");
    expect(drift.detail).toContain("outcome:cost");
  });
});

describe("WP-EV2: detektorene, hver for seg", () => {
  const at = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

  it("korrupte data: U+FFFD eller kontrolltegn i emnet alene, C1 eller DEL i innholdet og bare blanke teller; gyldighet til og med starten er lov", async () => {
    await replica(db.admin, async (c) => {
      const tenant = DETECTOR_TENANT;
      await insertMemory(c, { id: "d-subject-replacement", tenant, subject: `emne ${String.fromCodePoint(0xfffd)}` });
      await insertMemory(c, { id: "d-subject-control", tenant, subject: `emne ${String.fromCodePoint(7)}` });
      await insertMemory(c, { id: "d-content-c1", tenant, content: `innhold ${String.fromCodePoint(0x92)}` });
      await insertMemory(c, { id: "d-content-del", tenant, content: `innhold ${String.fromCodePoint(0x7f)}` });
      await insertMemory(c, { id: "d-content-blank", tenant, content: "   \n\t " });
      await insertMemory(c, { id: "d-ok-same-day", tenant, valid_from: "2020-05-01T00:00:00Z", valid_to: "2020-05-01T00:00:00Z" });
    });
    expect(check(await report(DETECTOR_TENANT), "corrupted")?.count).toBe(5);
  });

  it("foreldede kilder: vannmerket har 72 t og full lesing 336 t (ikke omvendt), og manglende vannmerke teller", async () => {
    await replica(db.admin, async (c) => {
      const tenant = DETECTOR_TENANT;
      await insertSync(c, { tenant, instance: "wm-old-a", watermark: at(100), full: at(1) });
      await insertSync(c, { tenant, instance: "wm-old-b", watermark: at(100), full: at(1) });
      await insertSync(c, { tenant, instance: "full-within", watermark: at(1), full: at(200) });
      await insertSync(c, { tenant, instance: "no-watermark", watermark: null, full: at(1) });
    });
    expect(check(await report(DETECTOR_TENANT), "stale_integration")?.count).toBe(3);
  });

  it("minne-uttrekk teller bare modellkall til uttrekk, ikke andre bakgrunnsformål", async () => {
    await replica(db.admin, async (c) => {
      for (let i = 0; i < 12; i++) {
        await insertCost(c, { tenant: DETECTOR_TENANT, at: at(i + 1), purpose: "EXTRACT" });
        await insertCost(c, { tenant: DETECTOR_TENANT, at: at(i + 1), purpose: "SUMMARIZE", success: false });
      }
    });
    expect(slo(await report(DETECTOR_TENANT), "memory_extract_success")).toMatchObject({ status: "OK", samples: 12, value: 1 });
  });

  it("eval-score sammenliknes innenfor ett minnerom: personlig basis og forretningens siste uke blir aldri ett grunnlag", async () => {
    await replica(db.admin, async (c) => {
      await insertEvalRun(c, { n: 9001, tenant: DETECTOR_TENANT, space: "personal", suite: "split-suite", finished: at(20 * 24), scores: Array.from({ length: 20 }, () => 1) });
      await insertEvalRun(c, { n: 9002, tenant: DETECTOR_TENANT, space: "business", suite: "split-suite", finished: at(2 * 24), scores: Array.from({ length: 10 }, () => 0) });
    });
    const r = await report(DETECTOR_TENANT);
    expect(r.drift?.findings.filter((f) => f.metric === "eval_score")).toEqual([]);
    expect(r.drift?.insufficient).toContain("eval:score");
    expect(r.not_measured).toContain("Eval-score: 2 sammenlikningsgrunnlag (suite og modell) har for få svar til å vurdere forverring");
  });
});

describe("WP-EV2: selvmodellen ved en feilet måling", () => {
  it("sier at korrupte data ikke ble målt, aldri at detektoren ikke finnes ennå", async () => {
    const full = await report();
    const readers = buildSloReaders(async () => ({
      ...full,
      data_quality: {
        observed_at: NOW.toISOString(),
        checks: [
          { kind: "contradictory", label: "motstridende minner", count: 0, source: "memory_items (has_conflict)" },
          { kind: "corrupted", label: "korrupte data", count: null, deferred: "måling feilet", source: "memory_items" }
        ]
      }
    }));
    const dq = await observe(readers, "data_quality");
    expect(dq.detail).toContain("Ikke målt: korrupte data.");
    expect(dq.detail).not.toContain("ikke målt ennå");
  });
});

describe("WP-EV2: skyformet rapport", () => {
  it("har ingen kostnad, ingen finansverktøy, ingen suite-navn og ingen kostlinjer; eierens rapport har dem", async () => {
    const full = await report();
    // Beløp står alltid som «<tall> øre» (ordet «fullføres» inneholder også «øre»).
    expect(JSON.stringify(full)).toMatch(/\d øre/);
    expect(JSON.stringify(full)).toContain("finance_stripe");
    const cloud = shapeSloReportForCloud(full);
    const text = JSON.stringify(cloud);
    expect(text.match(/\d øre|finance_stripe|stripe|chat-basics|testprovider|cost_per|Kost per|cloud_view|cloud_detail/)).toBeNull();
    expect(cloud.finance_withheld).toBe(true);
    expect(cloud.drift?.findings.map((f) => f.metric)).toEqual(["success_rate", "eval_score"]);
    expect(slo(cloud, "integration_success")).toMatchObject({ status: "BREACH", subject: "github", value: 0.5 });
    expect(cloud.summary_no).toContain("github");
  });

  it("verktøyet `executive.get_slo_report` under et sky-skop gir den skyformede rapporten, lokalt skop og uten skop (eier) hele", async () => {
    const provider = createSloReportProvider(db.app, T, { now: () => NOW, extended: ports() });
    const transport = new ExecutiveTransport(new ExecutiveService({ list: () => [] } as unknown as ToolGateway, { slo: { report: provider } }));
    const identity: IdentityContext = { person_id: "ev2x-person", tenant_id: T, memory_space_id: "business", session_id: "s", device_id: "d", channel: "api", auth_strength: "active" };
    const call = async (): Promise<string> => JSON.stringify((await transport.invoke("get_slo_report", {}, "", { identity } as ToolInvocationContext)).data);
    const cloud = await runWithModelScope({ servingModel: { provider: "anthropic", model: "claude" }, cloud: true }, call);
    expect(cloud.match(/\d øre|finance_stripe|chat-basics|testprovider|cost_per|Kost per/)).toBeNull();
    expect(cloud).toContain("finance_withheld");
    const local = await runWithModelScope({ servingModel: { provider: "local", model: "m" }, cloud: false }, call);
    for (const text of [local, await call()]) {
      expect(text).toMatch(/\d øre/);
      expect(text).toContain("finance_stripe");
    }
  });
});
