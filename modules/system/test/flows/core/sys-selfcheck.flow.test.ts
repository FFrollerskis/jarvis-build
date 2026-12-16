import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { System, defineSelfCheck, type ApiHandle, type ManagedProcess, type TenantSeed } from "../../../src/index.ts";

/**
 * Harnessens selvkontroll: sluttkontrollen (`startupFailures`, `assertClean`, `scanLogs`) og kryss-tenant-rapporten (`isolationReport`) er limet alle
 * flyter lener seg på. En flyt er grønn også når limet ikke ser noe, så HVER detektor må vises å feile på en EKTE positiv: en feillinje i en ekte
 * prosesslogg (stdout og stderr, med og uten feilsuffiks), en kjent hemmelighet i en ekte logg, en ekte prosess som prøver utgående trafikk, og en
 * bevisst brutt RLS-policy. Første steg er den rene kontrollen (ingenting av dette finnes i en uberørt kjøring); resten forgifter systemet med vilje, i
 * rekkefølge, og er dermed flytens siste ord om hver detektor. Ikke en rad i flytmatrisen (matrisen er planens flyter og er lukket).
 */
const flow = defineSelfCheck();

const SUPPORT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "support");

describe(`${flow.id} sluttkontrollen og isolasjonsrapporten feiler på ekte positiver`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;

  beforeAll(async () => {
    system = await System.create({ label: "selfcheck" });
    api = await system.startApi();
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  /** En hjelpeprosess under den ekte preloaden (egen prosessgruppe, egne logger), kun infra-env. */
  async function spawnProbe(name: string, script: string, phrase: string): Promise<ManagedProcess> {
    return system.procs.spawn({ name, service: "api", entry: script, entryPath: join(SUPPORT, script), env: system.db.infraEnv(), cwd: system.tmp, readiness: { phrase } });
  }

  flow.step("ren kontroll: en uberørt kjøring har ingen feillinjer, ingen egress, ingen hemmeligheter og ingen isolasjonsbrudd", async () => {
    expect(api.proc.alive()).toBe(true);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.checked.length).toBeGreaterThanOrEqual(100);
    for (const table of ["memory_spaces", "person_tenants", "tenants"]) expect(report.populated, `${table} har rader for begge tenantene`).toContain(table);
    expect(await system.scanLogs()).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });

  flow.negative("startupFailures finner feillinjer i en EKTE prosesslogg, uansett kanal og navn, og en tillatelse virker kun etter regel", async () => {
    await spawnProbe("failer", "failure-lines-probe.mjs", "FAILURE_PROBE_READY");
    const failures = await system.startupFailures();
    const mine = failures.filter((line) => line.startsWith("failer: "));
    expect(mine.some((line) => line.includes('"zz_probe_failed"')), "stdout, mønsteret _failed").toBe(true);
    expect(mine.some((line) => line.includes('"drain_error"')), "stderr, suffikset _error (Q01: en brutt kø som bare logger drain_error)").toBe(true);
    expect(mine.some((line) => line.includes('"zz_unlisted_message"')), "stderr uten feilsuffiks: alt på stderr som ikke er tillatt er en feil").toBe(true);
    expect(mine.some((line) => line.includes("at fakeFrame")), "tekst som ikke er JSON på stderr").toBe(true);
    expect(mine.some((line) => line.includes('"zz_info_line"')), "en infolinje på stdout er ikke en feil").toBe(false);
    expect(mine.some((line) => line.includes("ev0_constitution_boot")), "profilens faste, smale tillatelse").toBe(false);
    expect(failures.filter((line) => !line.startsWith("failer: ")), "api-en er fortsatt ren").toEqual([]);

    expect(() => system.allowStderr({ msg: "zz_unlisted_message", reason: "kort" })).toThrow(/stderr_allow_needs_reason/);
    expect(() => system.allowStderr({ msg: " ", reason: "en lang nok begrunnelse for en tom melding" })).toThrow(/stderr_allow_needs_msg/);
    system.allowStderr({ msg: "zz_unlisted_message", reason: "selvkontrollens egen prosess skriver denne linjen med vilje" });
    const afterFirst = (await system.startupFailures()).filter((line) => line.startsWith("failer: "));
    expect(afterFirst.some((line) => line.includes('"zz_unlisted_message"'))).toBe(false);
    expect(afterFirst.some((line) => line.includes('"drain_error"'))).toBe(true);

    system.allowStderr({ msg: "drain_error", match: { error: "noe-helt-annet" }, reason: "en regel med et annet felt skal ikke tillate denne linjen" });
    expect((await system.startupFailures()).some((line) => line.includes('"drain_error"')), "match-feltet må være likt").toBe(true);
    system.allowStderr({ msg: "drain_error", match: { error: "synthetic" }, reason: "selvkontrollens egen prosess skriver denne linjen med vilje" });
    const afterSecond = (await system.startupFailures()).filter((line) => line.startsWith("failer: "));
    expect(afterSecond.some((line) => line.includes('"drain_error"'))).toBe(false);
    expect(afterSecond.some((line) => line.includes('"zz_probe_failed"')), "en melding uten tillatelse blir stående").toBe(true);
  });

  flow.negative("en kjent hemmelighet (kanari) i en ekte prosesslogg feller scanLogs og assertClean", async () => {
    // «jarvis-api listening» står i den ekte api-loggen: som kanari er den en kjent hemmelighet som aldri skal stå i en logg.
    system.scanner.addCanary("zz_canary", "jarvis-api listening");
    const findings = await system.scanLogs();
    const hit = findings.find((finding) => finding.rule === "canary:zz_canary" && finding.source.endsWith("api.log"));
    expect(hit, JSON.stringify(findings)).toBeDefined();
    expect(hit?.count).toBeGreaterThan(0);
    await expect(system.assertClean()).rejects.toThrow(/hemmeligheter i prosesslogger:[\s\S]*canary:zz_canary/);
  });

  flow.negative("en ekte prosess som prøver utgående trafikk: egress-fil, collectEgress og assertClean feiler (blokkert OG logget, ikke probe)", async () => {
    const rogue = await spawnProbe("rogue", "rogue-egress-probe.mjs", "ROGUE_ATTEMPTED");
    const logged = readFileSync(rogue.egressFile, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; via?: string; host?: string; probe?: boolean });
    expect(logged.filter((event) => event.type === "egress_blocked" && event.probe !== true).map((event) => `${event.via}:${event.host}`)).toEqual(["net:192.0.2.250", "fetch:rogue-selfcheck.invalid"]);
    await expect(system.assertClean()).rejects.toThrow(/uventet utgående trafikk \(2\)[\s\S]*rogue@1 net 192\.0\.2\.250:9[\s\S]*rogue@1 fetch rogue-selfcheck\.invalid/);
  });

  flow.negative("assertClean feiler også på egress rapportert direkte til FakeWorld (limet System -> assertCleanState)", async () => {
    system.world.reportEgress({ proc: "zz@1", seq: 1, type: "egress_blocked", via: "net", host: "zz-control.invalid", port: 1 });
    await expect(system.assertClean()).rejects.toThrow(/uventet utgående trafikk \(3\)[\s\S]*zz@1 net zz-control\.invalid:1/);
  });

  flow.tenantProbe("isolationReport feller en bevisst brutt policy: en åpen lesepolicy gjør at hver tenant ser den andres rader", async () => {
    await system.db.adminPool.query("CREATE POLICY zz_selfcheck_open ON memory_spaces FOR SELECT USING (true)");
    try {
      const broken = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
      expect(broken.violations.some((violation) => violation.startsWith(`memory_spaces: sett som ${owner.tenantId} kom`) && violation.endsWith(`fra ${tenantB.tenantId}`))).toBe(true);
      expect(broken.violations.some((violation) => violation.startsWith(`memory_spaces: sett som ${tenantB.tenantId} kom`) && violation.endsWith(`fra ${owner.tenantId}`))).toBe(true);
      expect(broken.violations.every((violation) => violation.startsWith("memory_spaces:")), "kun den brutte tabellen er et brudd").toBe(true);
    } finally {
      await system.db.adminPool.query("DROP POLICY zz_selfcheck_open ON memory_spaces");
    }
  });
});
