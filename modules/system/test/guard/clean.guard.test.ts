import { describe, expect, it } from "vitest";
import { assertCleanState } from "../../src/clean.ts";
import { LogScanner, type LogFinding } from "../../src/log-scanner.ts";
import type { UnexpectedEgress } from "../../src/world/vendor.ts";

/**
 * Sluttkontrollen (L4) prøvd isolert: en flyt FEILER hvis det finnes uventet utgående trafikk eller hemmeligheter i prosesslogger. Uten
 * disse testene kunne selve kontrollen råtne uten at noen flyt merket det (en flyt er grønn også når kontrollen ikke ser noe).
 */

const egress = (detail: string): UnexpectedEgress => ({ kind: "blocked_egress", detail });

function state(opts: { egress?: readonly UnexpectedEgress[]; findings?: readonly LogFinding[] } = {}) {
  const calls: string[] = [];
  return {
    calls,
    world: {
      unexpectedEgress: () => {
        calls.push("egress");
        return opts.egress ?? [];
      }
    },
    collect: () => {
      calls.push("collect");
    },
    scan: async () => {
      calls.push("scan");
      return opts.findings ?? [];
    }
  };
}

describe("assertCleanState", () => {
  it("består for en ren tilstand, og henter inn loggfil-hendelser FØR egress leses, og skanner til slutt", async () => {
    const s = state();
    await expect(assertCleanState(s)).resolves.toBeUndefined();
    expect(s.calls).toEqual(["collect", "egress", "scan"]);
  });

  it("feiler på uventet utgående trafikk og nevner hva som ble forsøkt", async () => {
    const s = state({ egress: [egress("api@1 net rogue.invalid:443"), { kind: "unhandled_world_request", detail: "POST /ukjent" }] });
    await expect(assertCleanState(s)).rejects.toThrow(/uventet utgående trafikk \(2\)[\s\S]*blocked_egress: api@1 net rogue\.invalid:443[\s\S]*unhandled_world_request: POST \/ukjent/);
  });

  it("feiler på hemmeligheter i prosesslogger, og nevner kilde og regel (aldri verdien)", async () => {
    const s = state({ findings: [{ source: "/tmp/x/api.log", rule: "canary:db_password", count: 2 }] });
    await expect(assertCleanState(s)).rejects.toThrow(/hemmeligheter i prosesslogger:\n- \/tmp\/x\/api\.log canary:db_password x2/);
  });
});

describe("LogScanner", () => {
  // Hemmelighetslignende tekst komponeres i kjøretid (aldri som bokstavelig verdi i filen).
  const jwtLike = ["eyJ" + "a".repeat(10), "b".repeat(10), "c".repeat(8)].join(".");
  const canaryValue = ["kanarifugl", "x".repeat(6), "9".repeat(4)].join("-");

  it("finner kjente hemmelighetsformer med regelnavn (ikke verdien) og telling", () => {
    const findings = new LogScanner().scanText("api.log", `{"msg":"x","token":"${jwtLike}"}\nannet ${jwtLike}`);
    expect(findings.some((f) => f.rule === "jwt" && f.count >= 2 && f.source === "api.log")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(jwtLike);
  });

  it("finner en registrert test-hemmelighet (kanari) som navngitt funn, og bare når den faktisk står i teksten", () => {
    const scanner = new LogScanner().addCanary("db_password", canaryValue);
    expect(scanner.scanText("worker.log", `oppstart ok ${canaryValue} og ${canaryValue}`)).toEqual([{ source: "worker.log", rule: "canary:db_password", count: 2 }]);
    expect(scanner.scanText("worker.log", "ingenting å se her")).toEqual([]);
  });

  it("ignorerer for korte kanarier (under 8 tegn) i stedet for å gi falske treff på alt", () => {
    const scanner = new LogScanner().addCanary("kort", "abc");
    expect(scanner.scanText("x", "abc abc abc")).toEqual([]);
  });

  it("ren loggtekst gir ingen funn", () => {
    expect(new LogScanner().scanText("api.log", '{"level":"info","msg":"jarvis-api listening","port":4010,"db":true}')).toEqual([]);
  });

  it("scanFiles hopper over filer som ikke finnes", () => {
    expect(new LogScanner().scanFiles(["/finnes/ikke/denne-loggen.log"])).toEqual([]);
  });

  it("failureLines finner *_failed-meldinger, startup_failed og ubehandlede feil, men ikke vanlige linjer", () => {
    const text = [
      '{"level":"info","msg":"jarvis-api listening"}',
      '{"level":"error","msg":"model_attempt_failed","provider":"gemma_local"}',
      '{"level":"error","msg":"startup_failed"}',
      "UnhandledPromiseRejection: x",
      "Uncaught TypeError: y",
      '{"level":"warn","msg":"failed_over_but_fine"}'
    ].join("\n");
    const lines = new LogScanner().failureLines(text);
    expect(lines).toHaveLength(4);
    expect(lines.join("\n")).not.toContain("jarvis-api listening");
    expect(lines.join("\n")).not.toContain("failed_over_but_fine");
  });

  it("failureLines avkorter: maks 20 linjer og 300 tegn per linje", () => {
    const text = Array.from({ length: 30 }, (_v, i) => `{"msg":"x_failed","i":${i},"pad":"${"p".repeat(400)}"}`).join("\n");
    const lines = new LogScanner().failureLines(text);
    expect(lines).toHaveLength(20);
    expect(lines.every((line) => line.length <= 300)).toBe(true);
  });
});
