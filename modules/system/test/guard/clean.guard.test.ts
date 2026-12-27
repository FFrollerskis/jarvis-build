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

  it("ignorerer for korte kanarier (under 8 tegn) i stedet for å gi falske treff på alt; akkurat 8 tegn teller", () => {
    const scanner = new LogScanner().addCanary("kort", "abc").addCanary("sju", "abcdefg").addCanary("atte", "hijklmno");
    expect(scanner.scanText("x", "abc abc abc abcdefg")).toEqual([]);
    expect(scanner.scanText("x", "hijklmno og abcdefg")).toEqual([{ source: "x", rule: "canary:atte", count: 1 }]);
    expect(scanner.canaryNames()).toEqual(["atte"]);
  });

  it("en kanari kan unnta ÉN kilde (CLI-en som legitimt viser en engangsbillett): alle andre kilder er fortsatt dekket, og navnene (aldri verdiene) kan leses", () => {
    const ticket = ["billett", "y".repeat(10), "7".repeat(6)].join("-");
    const scanner = new LogScanner().addCanary("enrollment_ticket:d1", ticket, { except: (source) => /enroll-ticket-\d+\.log$/.test(source) });
    expect(scanner.scanText("/x/logs/enroll-ticket-3.log", `billetten vises her: ${ticket}`)).toEqual([]);
    expect(scanner.scanText("/x/logs/api.log", `lekket: ${ticket}`)).toEqual([{ source: "/x/logs/api.log", rule: "canary:enrollment_ticket:d1", count: 1 }]);
    expect(scanner.scanText("/x/logs/enroll-ticket-3-annet.log", `lekket: ${ticket}`).map((f) => f.rule)).toEqual(["canary:enrollment_ticket:d1"]);
    expect(scanner.canaryNames()).toEqual(["enrollment_ticket:d1"]);
    expect(JSON.stringify(scanner.canaryNames())).not.toContain(ticket);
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
      "ToolManifestViolationError: manifestet og kjøretidens verktøy er ikke like",
      '{"level":"warn","msg":"failed_over_but_fine"}'
    ].join("\n");
    const lines = new LogScanner().failureLines(text);
    expect(lines).toHaveLength(5);
    expect(lines.some((line) => line.startsWith("ToolManifestViolationError")), "en verktøymanifest-feil er en feillinje").toBe(true);
    expect(lines.join("\n")).not.toContain("jarvis-api listening");
    expect(lines.join("\n")).not.toContain("failed_over_but_fine");
  });

  it("failureLines avkorter: maks 20 linjer og 300 tegn per linje", () => {
    const text = Array.from({ length: 30 }, (_v, i) => `{"msg":"x_failed","i":${i},"pad":"${"p".repeat(400)}"}`).join("\n");
    const lines = new LogScanner().failureLines(text);
    expect(lines).toHaveLength(20);
    expect(lines.every((line) => line.length <= 300)).toBe(true);
  });

  it("feilmønsteret dekker produksjonens feilnavn som IKKE ender på _failed (drain_error, pg_pool_idle_client_error, ...) og ingen vanlige meldinger", () => {
    // Navnene er hentet fra produksjonens `console.error(JSON.stringify({ msg }))`: 60 av 130 slutter ikke på `_failed`.
    const failing = [
      "drain_error", "route_unhandled_error", "route_domain_failure", "chat_job_sweep_error", "pg_pool_idle_client_error", "worker_refusing_to_start",
      "task_unhandled_rejection", "startup_failed", "model_attempt_failed", "connector-sync_error"
    ];
    const text = failing.map((msg) => `{"level":"error","msg":"${msg}","detail":"x"}`).join("\n");
    const lines = new LogScanner().failureLines(text);
    expect(lines).toHaveLength(failing.length);
    for (const msg of failing) expect(lines.some((l) => l.includes(`"${msg}"`)), msg).toBe(true);
    const clean = ["jarvis-api listening", "jarvis-worker started", "restricted_context_guard", "error_budget_ok", "failed_over_but_fine", "errors_seen_total", "drain_complete", "mc_recovery_failure_window"];
    expect(new LogScanner().failureLines(clean.map((msg) => `{"msg":"${msg}","enabled":false}`).join("\n"))).toEqual([]);
  });

  describe("failures: ALT på stderr som ikke er tillatt er en feil (uavhengig av navn)", () => {
    const allow = [{ msg: "ev0_constitution_boot", match: { status: "not_verified", code: "constitution_unsigned" }, reason: "forventet advarsel i dev uten signert konstitusjon" }];
    const boot = '{"msg":"ev0_constitution_boot","status":"not_verified","code":"constitution_unsigned"}';

    it("tom stderr og kun tillatte linjer er rene", () => {
      expect(new LogScanner().failures({ all: boot, stderr: "" })).toEqual([]);
      expect(new LogScanner().failures({ all: boot, stderr: `${boot}\n` }, allow)).toEqual([]);
    });

    it("en stderr-linje med et navn uten feilsuffiks (xyz_something) og uten tillatelse er en feil", () => {
      const line = '{"msg":"queue_claim_dropped","reason":"x"}';
      expect(new LogScanner().failures({ all: line, stderr: line }, allow)).toEqual([line]);
      // Samme linje på stdout (info) er ikke en feil: kun stderr er kanalen som skal være tom.
      expect(new LogScanner().failures({ all: line, stderr: "" }, allow)).toEqual([]);
    });

    it("en regel gjelder bare når ALLE match-feltene er like (samme melding med annen status er en feil)", () => {
      const other = '{"msg":"ev0_constitution_boot","status":"failed","code":"constitution_unsigned"}';
      expect(new LogScanner().failures({ all: other, stderr: other }, allow)).toEqual([other]);
      const wrongCode = '{"msg":"ev0_constitution_boot","status":"not_verified","code":"signature_invalid"}';
      expect(new LogScanner().failures({ all: wrongCode, stderr: wrongCode }, allow)).toEqual([wrongCode]);
    });

    it("tekst som ikke er JSON, og JSON uten msg, på stderr er feil (stakker, krasjer, ukjente formater)", () => {
      const text = ["    at Object.<anonymous> (/x/y.ts:1:1)", '{"level":"error"}', "[1, 2]"].join("\n");
      expect(new LogScanner().failures({ all: text, stderr: text }, allow)).toHaveLength(3);
    });

    it("en tillatt linje teller aldri, heller ikke når den matcher feilmønsteret", () => {
      const line = '{"msg":"pg_pool_idle_client_error","error":"terminating connection"}';
      expect(new LogScanner().failures({ all: line, stderr: line }, [])).toEqual([line]);
      expect(new LogScanner().failures({ all: line, stderr: line }, [{ msg: "pg_pool_idle_client_error", reason: "provosert av databaseutfallet i flyten" }])).toEqual([]);
    });

    it("en regel for en hel linje tillater KUN nøyaktig den linjen (ikke JSON); alt annet som ligner er fortsatt en feil", () => {
      const line = "[jarvis] ai_egress.denied surface=model_gateway provider=openai service=llm class=S2 reason=provider_terms_not_approved";
      const whole = [{ msg: line, wholeLine: true as const, reason: "forventet nektelse før eieren har godkjent vilkårene" }];
      expect(new LogScanner().failures({ all: line, stderr: line }, whole)).toEqual([]);
      for (const other of [`${line} extra=1`, line.replace("class=S2", "class=S3"), line.slice(0, -1)]) {
        expect(new LogScanner().failures({ all: other, stderr: other }, whole)).toEqual([other]);
      }
      // En hel-linje-regel matcher aldri på msg-feltet i en JSON-linje, og en msg-regel aldri på en hel tekstlinje.
      const json = '{"msg":"drain_error","error":"x"}';
      expect(new LogScanner().failures({ all: json, stderr: json }, [{ msg: "drain_error", wholeLine: true, reason: "hel linje, ikke meldingsnavn" }])).toEqual([json]);
      expect(new LogScanner().failures({ all: line, stderr: line }, [{ msg: line, reason: "meldingsregel, ikke hel linje" }])).toEqual([line]);
    });

    it("samme linje i begge kanaler meldes én gang, og taket er 20", () => {
      const line = '{"msg":"drain_error","error":"x"}';
      expect(new LogScanner().failures({ all: line, stderr: line })).toEqual([line]);
      const many = Array.from({ length: 30 }, (_v, i) => `{"msg":"e${i}"}`).join("\n");
      expect(new LogScanner().failures({ all: many, stderr: many })).toHaveLength(20);
    });
  });
});
