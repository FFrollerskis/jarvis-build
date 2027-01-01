import { describe, expect, it } from "vitest";
import { releaseObservabilityOk } from "@jarvis/executive";
import { createSloReportProvider } from "../src/slo-source.ts";

/**
 * WP-EV2/EV-8: en SLO-lesing som feiler merkes på NØYAKTIG målene den eier (`read_failed`), for hver lesing, så utgivelsesporten, senteret og verdikretsløpet aldri leser «ikke lest» som «ikke brutt».
 * Grunnrapporten (flagg AV) har aldri feltet. Falsk pool (ingen database), så feilen kan injiseres per spørring, også for lesinger en rettighet i Postgres ikke kan skille; ekte rettighetsfeil bevises i `ev8-release-slo-db.test.ts`.
 */
type Read = "chat" | "background" | "tools" | "jobs" | "extract" | "integrations";

/** Hvilken SLO-lesing spørringen er, ut fra SQL-en kildene sender. */
function readOf(sql: string, params: unknown[]): Read | null {
  if (sql.includes("purpose = ANY($3")) return (params[2] as string[]).includes("CHAT") ? "chat" : "background";
  if (sql.includes("purpose = 'EXTRACT'")) return "extract";
  if (sql.includes("FROM tool_executions")) return sql.includes("GROUP BY tool_id") ? "integrations" : "tools";
  if (sql.includes("FROM tasks WHERE finished_at")) return "jobs";
  return null;
}

/** Alle målte lesinger svarer friskt; `denied` kaster slik Postgres gjør uten rettighet. */
function fakePool(denied: Read | null): never {
  const query = async (sql: string, params: unknown[] = []) => {
    const read = readOf(sql, params);
    if (read !== null && read === denied) throw Object.assign(new Error("permission denied"), { code: "42501" });
    if (read === null || read === "integrations") return { rows: [] };
    return { rows: [{ count: 20, ok: 20, p50: 10, p95: 20, ttft: 5, cost: 0 }] };
  };
  return { query, connect: async () => ({ query, release: () => undefined }) } as never;
}

const OWNS: Readonly<Record<Read | "workers", readonly string[]>> = {
  chat: ["chat_success", "chat_ttft_p95", "chat_latency_p95"],
  background: ["background_success"],
  tools: ["tools_success"],
  jobs: ["jobs_success"],
  extract: ["memory_extract_success"],
  integrations: ["integration_success"],
  workers: ["worker_availability"]
};

const extended = (denied: Read | "workers" | null) =>
  createSloReportProvider(fakePool(denied === "workers" ? null : denied), "tenant-read-failed", {
    extended: denied === "workers" ? { workers: { read: async () => { throw new Error("nektet"); } } } : {}
  })();

const marked = (slos: ReadonlyArray<{ id: string; read_failed?: true }>): string[] => slos.filter((s) => s.read_failed === true).map((s) => s.id).sort();

describe("lesefeil i den utvidede rapporten", () => {
  it("kontrollen: uten lesefeil merkes ingenting, og observerbarheten holder", async () => {
    const report = await extended(null);
    expect(marked(report.slos)).toEqual([]);
    expect(releaseObservabilityOk(report.slos)).toBe(true);
  });

  it.each(Object.keys(OWNS) as Array<keyof typeof OWNS>)("lesingen `%s` feiler: nøyaktig dens mål merkes, og observerbarheten holder ikke", async (read) => {
    const report = await extended(read);
    expect(marked(report.slos)).toEqual([...OWNS[read]].sort());
    expect(releaseObservabilityOk(report.slos)).toBe(false);
  });

  it("flagg AV (grunnrapporten): en lesing som feiler merkes ikke, og observerbarheten avgjøres som før av de målene som er målt", async () => {
    for (const read of ["chat", "jobs"] as const) {
      const report = await createSloReportProvider(fakePool(read), "tenant-read-failed")();
      expect(report.slos.filter((s) => OWNS[read].includes(s.id)).map((s) => s.status), read).toEqual(OWNS[read].map(() => "UNKNOWN"));
      expect(report.slos.some((s) => "read_failed" in s), read).toBe(false);
      expect(releaseObservabilityOk(report.slos), read).toBe(true);
    }
  });
});
