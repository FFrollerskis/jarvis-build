import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shapeSloReportForCloud } from "@jarvis/executive";
import { financeWithheldMarker } from "@jarvis/tool-gateway";
import { buildSloReaders, createSloReportProvider } from "../src/slo-source.ts";
import { NOW, seedAllSources, startSloDb, T, type SloDb } from "./support/wpev2-seed.ts";

/**
 * WP-EV2 akseptanse «AV er uendret»: med `JARVIS_EV_SLO_EXTENDED` AV (ingen utvidelse gitt til leverandøren) skal SLO-rapporten, sky-formingen og selvmodell-observasjonene være BYTE-LIKE koden før pakken, også når
 * databasen har rader i ALLE de nye kildene (eval, utfallslageret, worker-målinger, verktøy, uttrekk, korrupte minner, synk-tilstand).
 * Gyllen fil: tatt opp med NØYAKTIG denne testen mot uendret kode (`recorded_from`/`main_commit`) slik:
 *   WPEV2_GOLDEN_OUT=<fil> pnpm exec vitest run apps/api/test/wpev2-slo-off-golden-db.test.ts
 * og kopiert inn i `fixtures/`. Den oppdateres ALDRI fra den endrede koden. Eneste normalisering: den faste merkelappen `note_no` (uendret kode i tool-gateway) står som plassholder i fila, fordi den bærer eierens navn;
 * testen sammenligner den mot `financeWithheldMarker()` i stedet.
 */
const GOLDEN = fileURLToPath(new URL("./fixtures/wpev2-slo-off-golden.json", import.meta.url));

let db: SloDb;
beforeAll(async () => {
  db = await startSloDb("jarvis_ev2x_golden");
  await seedAllSources(db.admin);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

async function snapshot(): Promise<Record<string, unknown>> {
  const provider = createSloReportProvider(db.app, T, { now: () => NOW });
  const report = await provider();
  const readers = buildSloReaders(provider);
  const cloud = shapeSloReportForCloud(report);
  expect(cloud.note_no).toBe(financeWithheldMarker().note_no);
  return {
    report,
    cloud: { ...cloud, note_no: "<financeWithheldMarker().note_no>" },
    self_model: { slo: await readers["slo"]!(), drift: await readers["drift"]!(), data_quality: await readers["data_quality"]!() }
  };
}

describe("WP-EV2: flagg AV er byte-likt med koden før pakken", () => {
  it("rapport, sky-formet rapport og selvmodell-observasjoner er uendret", async () => {
    const actual = `${JSON.stringify({ recorded_from: "origin/main", main_commit: "0815d5b4b03b9fe62c58f74694418e55e8d0c6b8", snapshot: await snapshot() }, null, 2)}\n`;
    const out = process.env.WPEV2_GOLDEN_OUT;
    if (out) writeFileSync(out, actual);
    expect(actual).toBe(readFileSync(GOLDEN, "utf8"));
  });

  it("opptaket er ikke tomt: det viser drift, kostnadsfunn og de tidligere teksten om korrupte data og ikke målt", () => {
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as { main_commit: string; snapshot: { report: { slos: { id: string; status: string }[]; drift: { findings: { metric: string }[] }; data_quality: { checks: { kind: string; count: number | null }[] }; not_measured: string[] }; cloud: { drift: { findings: { metric: string }[] } }; self_model: Record<string, { detail: string }> } };
    expect(golden.main_commit).toMatch(/^[0-9a-f]{40}$/);
    const { report, cloud, self_model } = golden.snapshot;
    expect(report.drift.findings.map((f) => f.metric)).toEqual(["success_rate", "cost_per_call_ore"]);
    expect(cloud.drift.findings.map((f) => f.metric)).toEqual(["success_rate"]);
    expect(report.slos.map((s) => s.id)).toEqual(["chat_success", "chat_ttft_p95", "chat_latency_p95", "background_success", "tools_success", "jobs_success"]);
    expect(report.data_quality.checks.map((c) => c.kind)).toEqual(["contradictory", "duplicate", "expired_but_active", "stale_quarantine", "corrupted"]);
    expect(report.data_quality.checks.at(-1)?.count).toBeNull();
    expect(report.not_measured.join(" ")).toContain("eval-score");
    expect(self_model["drift"]?.detail).toContain("øre");
  });
});
