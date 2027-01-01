import { describe, expect, it } from "vitest";
import { composeSloReport, type DriftReport, type DriftSeriesId, type SloResult, type SloStatus } from "@jarvis/executive";
import { buildSloReaders } from "../src/slo-source.ts";

/**
 * WP-EV2: selvmodellen (`slo` og `drift`) med de utvidede målene og seriene. Et utvidet mål eller en utvidet serie alene gjør aldri et område friskt (hjerteslaget alene sier ikke at tjenestene virker), brudd og funn teller alltid,
 * og uten de nye delene (flagg AV) er svaret det samme som før.
 */
const NOW = "2026-12-20T12:00:00.000Z";
const slo = (id: string, status: SloStatus): SloResult => ({ id, label: id, status, value: null, target: 1, metric: "success_rate", samples: 0, window_hours: 24, source: "t", observed_at: NOW, detail: "" });
const drift = (insufficient: DriftSeriesId[], series_total?: number): DriftReport => ({
  findings: [], insufficient, baseline_window: { from: "a", to: "b" }, recent_window: { from: "b", to: "c" }, ...(series_total === undefined ? {} : { series_total })
});
const observe = async (slos: SloResult[], d: DriftReport | null, area: "slo" | "drift") => {
  const readers = buildSloReaders(async () => composeSloReport({ as_of: NOW, slos, drift: d, data_quality: null }));
  const got = await readers[area]!();
  return got as { status: string; detail: string };
};
const BASE: DriftSeriesId[] = ["model:CHAT", "model:BACKGROUND", "tools", "jobs"];

describe("selvmodellens slo", () => {
  it("hjerteslaget alene gjør ikke området OK; et grunnmål gjør det", async () => {
    const only = await observe([slo("chat_success", "UNKNOWN"), slo("worker_availability", "OK"), slo("memory_extract_success", "OK")], null, "slo");
    expect(only).toMatchObject({ status: "UNKNOWN" });
    expect(only.detail).toContain("2 utvidede mål er innfridd, men grunnmålene har for lite data");
    expect(await observe([slo("chat_success", "OK"), slo("worker_availability", "UNKNOWN")], null, "slo")).toMatchObject({ status: "OK" });
    expect(await observe([slo("chat_success", "OK"), slo("worker_availability", "OK")], null, "slo")).toMatchObject({ status: "OK", detail: "2 av 2 tjenestemål er innfridd; 0 har for lite data." });
  });

  it("et brudd på et utvidet mål gir DEGRADED", async () => {
    expect(await observe([slo("chat_success", "OK"), slo("integration_success", "BREACH")], null, "slo")).toMatchObject({ status: "DEGRADED" });
  });

  it("uten utvidede mål (flagg AV) er teksten og statusen som før", async () => {
    expect(await observe([slo("chat_success", "UNKNOWN")], null, "slo")).toMatchObject({ status: "UNKNOWN", detail: "For få målinger til å vurdere noen tjenestemål (SLO)." });
    expect(await observe([slo("chat_success", "OK"), slo("jobs_success", "UNKNOWN")], null, "slo")).toMatchObject({ status: "OK", detail: "1 av 2 tjenestemål er innfridd; 1 har for lite data." });
  });
});

describe("selvmodellens drift", () => {
  it("flagg PÅ: eval-score alene gjør ikke området OK når alle grunnseriene mangler data", async () => {
    expect(await observe([], drift([...BASE, "outcome:cost", "user:corrections"], 7), "drift")).toMatchObject({ status: "UNKNOWN" });
  });

  it("flagg PÅ: bare noen serier med lite data er OK med listen (ikke UKJENT)", async () => {
    const got = await observe([], drift(["model:CHAT", "model:BACKGROUND", "tools", "eval:score", "outcome:cost", "user:corrections"], 7), "drift");
    expect(got).toMatchObject({ status: "OK" });
    expect(got.detail).toContain("for lite data for: model:CHAT");
  });

  it("uten utvidede serier (flagg AV) er svaret som før", async () => {
    expect(await observe([], drift(BASE), "drift")).toMatchObject({ status: "UNKNOWN", detail: "For lite data (baseline) til å vurdere forverring." });
    expect(await observe([], drift(BASE.slice(0, 3)), "drift")).toMatchObject({ status: "OK" });
  });
});
