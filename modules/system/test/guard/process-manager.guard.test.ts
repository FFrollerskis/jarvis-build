import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NODE_FLAGS } from "../../src/paths.ts";
import { cmdlineOf, readProc } from "../../src/proc-table.ts";
import { CappedHistory, ProcessManager, hardExitCleanupCount, onHardExit, type ManagedProcess, type ProcessSpec } from "../../src/process-manager.ts";
import { TEST_ONLY_ENV, type ServiceName } from "../../src/profile.ts";
import { sleep, until } from "../../src/util.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";

/**
 * Prosess-sikkerhetsnettet i harnessen prøvd isolert, med ekte prosesser: oppstartsforsøkene (hva som prøves på nytt og hva som ikke gjør det), stopp
 * (SIGTERM, eskalering, en gruppe som ikke dør), orphan-rapporteringen, pid-eierskapet (en fremmed prosess med samme nummer røres aldri) og
 * nødoppryddingen når testløperen avsluttes uten sin vanlige opprydding (exit, SIGINT, SIGTERM). Uten disse kunne nettet råtne uten at en flyt merket det:
 * en flyt er like grønn når en prosess blir stående igjen.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPPORT = resolve(HERE, "..", "support");
const IDLE = { phrase: "IDLE_PROBE_READY" } as const;

let tmp: string;
let world: FakeWorld;
let procs: ProcessManager;
const env = (): Record<string, string> => ({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmp });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "jarvis-sys-guard-pm-"));
  world = await FakeWorld.start();
  procs = new ProcessManager(world, join(tmp, "logs"));
}, 60_000);

afterAll(async () => {
  await procs?.stopAll().catch(() => undefined);
  await world?.stop().catch(() => undefined);
  await rm(tmp, { recursive: true, force: true });
}, 60_000);

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** En prosess UTEN preload (ingen håndtrykk å vente på): kun harnessens egen start-/stopplogikk er under prøve. */
function spec(name: string, script: string, args: string[] = [], extra: Partial<ProcessSpec> = {}, service: ServiceName = "api"): ProcessSpec {
  return { name, service, entry: script, entryPath: join(SUPPORT, script), args, env: env(), cwd: tmp, preload: false, ...extra };
}

function probe(name: string, script: string, args: string[] = [], extra: Partial<ProcessSpec> = {}, manager: ProcessManager = procs): ManagedProcess {
  return manager.create(spec(name, script, args, extra));
}

describe("ProcessManager: env-kontrakten håndheves allerede ved opprettelsen", () => {
  const attempt = (service: ServiceName, extra: Record<string, string>) => () =>
    procs.create({ ...spec(`bad-${service}-${Object.keys(extra)[0] ?? "x"}`, "idle-probe.mjs", [], {}, service), env: { ...env(), ...extra } });

  it("avviser et navn tjenesten ikke får i produksjon, en vault-/admin-hemmelighet i worker og en test-only-nøkkel, og registrerer ingenting", () => {
    expect(attempt("api", { SYS_NOT_A_REAL_KEY: "1" })).toThrow(/env_key_not_in_service_env:api:SYS_NOT_A_REAL_KEY/);
    expect(attempt("worker", { JARVIS_DB_ADMIN_PASSWORD: "x" })).toThrow(/env_never_in_runtime:worker:JARVIS_DB_ADMIN_PASSWORD/);
    expect(attempt("api", { [TEST_ONLY_ENV[0] as string]: "x" })).toThrow(/env_test_only_key:api:/);
    expect(procs.list().filter((p) => p.spec.name.startsWith("bad-"))).toEqual([]);
  });
});

describe("ProcessManager: oppstartsforsøk (hva som prøves på nytt)", () => {
  it("en oppstart som feiler for godt (prosessen avslutter selv før den er klar) prøves ÉN gang, ikke tre", async () => {
    const p = probe("retry-exit", "exit-probe.mjs", [], { readiness: { phrase: "denne-frasen-skrives-aldri" } });
    const error = await p.start().then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(/prosess_start_feilet:retry-exit[\s\S]*forsøk 1: prosessen avsluttet/);
    expect(error?.message).not.toMatch(/forsøk 2/);
    expect(p.generation, "en feil som ikke er tidsfrist/port skal ikke prøves på nytt").toBe(1);
  }, 60_000);

  it("en port som er tatt (EADDRINUSE) prøves på nytt, tre forsøk totalt, og feilmeldingen har alle forsøkene", async () => {
    const p = probe("retry-port", "exit-probe.mjs", ["--eaddrinuse"], { readiness: { phrase: "denne-frasen-skrives-aldri" } });
    await expect(p.start()).rejects.toThrow(/forsøk 1:[\s\S]*forsøk 2:[\s\S]*forsøk 3:/);
    expect(p.generation).toBe(3);
  }, 60_000);

  it("to manglende hooks av ni er nok til å avbryte (grensen er én, ikke «de fleste»), og feilen navngir nøyaktig de to", async () => {
    const p = probe("two-missing-hooks", "idle-probe.mjs", [], { preload: true, preloadPath: join(SUPPORT, "two-missing-preload.mjs"), handshakeTimeoutMs: 5_000, startupTimeoutsMs: [5_000] });
    await expect(p.start()).rejects.toThrow(/sys_preload_not_active[\s\S]*hooks_missing:dgram,binding(?![\w,])/);
    await p.stop();
    expect(p.alive()).toBe(false);
  }, 60_000);

  it("en tidsfrist prøves på nytt, tre forsøk totalt, og ingen prosess blir stående", async () => {
    const p = probe("retry-timeout", "idle-probe.mjs", [], { readiness: { phrase: "denne-frasen-skrives-aldri" }, startupTimeoutsMs: [300, 300, 300] });
    await expect(p.start()).rejects.toThrow(/forsøk 1: timeout:[\s\S]*forsøk 2: timeout:[\s\S]*forsøk 3: timeout:/);
    expect(p.generation).toBe(3);
    expect(p.liveGroupPids()).toEqual([]);
  }, 60_000);

  it("en håndtrykkfeil fra ett forsøk (preloaden meldte for få hooks) henger ikke igjen: neste forsøk starter med en ren feiltilstand", async () => {
    // Første forsøk: ufullstendig hook-liste + EADDRINUSE (prøves på nytt). Andre forsøk: alle hookene. Henger feilen igjen, avbrytes andre forsøk på den gamle.
    const p = probe("retry-handshake", "idle-probe.mjs", [join(tmp, "flaky-preload.marker")], { preload: true, preloadPath: join(SUPPORT, "flaky-preload.mjs"), startupTimeoutsMs: [5_000, 5_000, 5_000] });
    await p.start();
    expect(p.generation, "første forsøk feilet på håndtrykket, andre lyktes").toBe(2);
    expect(p.alive()).toBe(true);
    await p.stop();
  }, 60_000);
});

describe("ProcessManager: historikken mister aldri den tidlige feillinjen, og et nytt forsøk får ny port", () => {
  it("CappedHistory: kort tekst er uberørt; over taket beholdes starten uavkortet, halen er siste del, og det utelatte telles", () => {
    const h = new CappedHistory(10, 20);
    h.push("0123456789");
    h.push("abcdefghij");
    expect(h.toString()).toBe("0123456789abcdefghij");
    h.push("KLMNO");
    h.push("pqrstUV");
    const text = h.toString();
    expect(text.startsWith("0123456789")).toBe(true);
    expect(text.endsWith("abcdefghijKLMNOpqrstUV".slice(-20))).toBe(true);
    expect(text).toContain("--- 2 tegn utelatt ---");
    const split = new CappedHistory(4, 6);
    split.push("ab");
    split.push("cdefgh");
    expect(split.toString()).toBe("abcdefgh");
    split.push("ijkl");
    expect(split.toString()).toBe("abcd\n--- 2 tegn utelatt ---\nghijkl");
  });

  it("en tidlig stderr-linje overlever mer enn 4 MB senere stderr i allStderr() og allOutput() (og dermed i startupFailures)", async () => {
    const p = probe("flood", "flood-probe.mjs", [], { readiness: { phrase: "FLOOD_DONE" } });
    await p.start();
    await p.flush();
    for (const text of [p.allStderr(), p.allOutput()]) {
      expect(text).toContain("EARLY_ERROR_LINE zz_early_failure");
      expect(text).toContain("LATE_ERROR_LINE zz_late_failure");
      expect(text).toContain("tegn utelatt");
    }
    expect(p.output().includes("EARLY_ERROR_LINE")).toBe(false);
    await p.stop();
  }, 60_000);

  it("perAttempt kalles før HVERT forsøk med forsøksnummeret (0, 1, 2), og det som returneres gjelder for forsøket", async () => {
    const calls: number[] = [];
    const p = probe("per-attempt", "idle-probe.mjs", [], {
      readiness: { phrase: "denne-frasen-skrives-aldri" },
      startupTimeoutsMs: [300, 300, 20_000],
      perAttempt: async (attempt) => {
        calls.push(attempt);
        return { env: env(), readiness: attempt < 2 ? { phrase: "denne-frasen-skrives-aldri" } : { phrase: "IDLE_PROBE_READY" } };
      }
    });
    await p.start();
    expect(calls).toEqual([0, 1, 2]);
    expect(p.generation, "to forsøk feilet på tidsfristen, det tredje fikk riktig frase").toBe(3);
    expect(p.alive()).toBe(true);
    await p.stop();
  }, 60_000);

  it("perAttempt som kaster gir en vanlig oppstartsfeil, ikke en henging", async () => {
    const p = probe("per-attempt-throws", "idle-probe.mjs", [], {
      readiness: IDLE,
      perAttempt: () => Promise.reject(new Error("ingen_ledig_port"))
    });
    await expect(p.start()).rejects.toThrow(/prosess_start_feilet:per-attempt-throws[\s\S]*ingen_ledig_port/);
    expect(p.alive()).toBe(false);
  }, 60_000);
});

describe("ProcessManager: avslutninger harnessen ikke ba om (stille død)", () => {
  const kill = (p: ManagedProcess, signal: NodeJS.Signals): void => {
    process.kill(p.pid as number, signal);
  };

  it("en tjeneste som drepes utenfra telles (med generasjon, kode og signal); stop() etterpå legger ikke til noe", async () => {
    const p = probe("ux-kill", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    expect(p.unexpectedExits()).toEqual([]);
    kill(p, "SIGKILL");
    await p.waitForExit(10_000);
    expect(p.unexpectedExits()).toEqual([{ generation: 1, code: null, signal: "SIGKILL" }]);
    await p.stop();
    expect(p.unexpectedExits()).toHaveLength(1);
  }, 60_000);

  it("stop() og restart() er harnessens egne avslutninger og telles aldri, uansett hvilken generasjon", async () => {
    const p = probe("ux-stop", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    await p.restart();
    await p.stop();
    expect(p.generation).toBe(2);
    expect(p.exitInfo()?.signal).toBe("SIGTERM");
    expect(p.unexpectedExits()).toEqual([]);
  }, 60_000);

  it("en død i første generasjon overlever en restart, og en ny død i andre generasjon kommer i tillegg", async () => {
    const p = probe("ux-restart", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    kill(p, "SIGTERM");
    await p.waitForExit(10_000);
    await p.restart();
    expect(p.alive()).toBe(true);
    expect(p.unexpectedExits().map((exit) => exit.generation)).toEqual([1]);
    kill(p, "SIGKILL");
    await p.waitForExit(10_000);
    expect(p.unexpectedExits().map((exit) => `${exit.generation}:${exit.signal}`)).toEqual(["1:SIGTERM", "2:SIGKILL"]);
    await p.stop();
  }, 60_000);

  it("en oppstart som feiler (prosessen dør før den er klar) er en oppstartsfeil som start() kaster, ikke en stille død", async () => {
    const p = probe("ux-start-fail", "exit-probe.mjs", [], { readiness: { phrase: "denne-frasen-skrives-aldri" } });
    await expect(p.start()).rejects.toThrow(/prosess_start_feilet:ux-start-fail/);
    expect(p.unexpectedExits()).toEqual([]);
  }, 60_000);

  it("en engangskjøring (uten readiness) som avslutter med kode 0 er ferdig; kode ulik 0 telles", async () => {
    const ok = probe("ux-oneshot-ok", "oneshot-probe.mjs");
    await ok.start();
    await ok.waitForExit(10_000);
    expect(ok.unexpectedExits()).toEqual([]);
    const bad = probe("ux-oneshot-fail", "oneshot-probe.mjs", ["--fail"]);
    await bad.start();
    await bad.waitForExit(10_000);
    expect(bad.unexpectedExits()).toEqual([{ generation: 1, code: 5, signal: null }]);
    // Selv en engangskjøring som stoppes først (CLI-løperen kaller stop() etter exit) er uendret.
    await ok.stop();
    await bad.stop();
    expect(ok.unexpectedExits()).toEqual([]);
    expect(bad.unexpectedExits()).toHaveLength(1);
  }, 60_000);

  it("en engangskjøring som dør rett etter håndtrykket (før oppstarten er ferdig) telles ved kode ulik 0, men ikke ved kode 0", async () => {
    const early = (name: string, code: string): ManagedProcess => probe(name, "idle-probe.mjs", [code], { preload: true, preloadPath: join(SUPPORT, "exit-after-handshake-preload.mjs"), handshakeTimeoutMs: 10_000 });
    // Hvilken av de to veiene som teller dødsfallet (exit-hendelsen eller `markServing`) avhenger av om exit rekker fram før håndtrykk-pollen (25 ms):
    // utfallet er det samme, men `markServing`-veien nås bare noen ganger, så scenarioet gjentas til begge er sett med høy sannsynlighet.
    for (let round = 0; round < 8; round += 1) {
      const again = early(`ux-early-5-${round}`, "5");
      await again.start();
      await again.waitForExit(10_000);
      expect(again.unexpectedExits()).toEqual([{ generation: 1, code: 5, signal: null }]);
      await again.stop();
    }
    const bad = early("ux-early-5", "5");
    await bad.start();
    await bad.waitForExit(10_000);
    expect(bad.unexpectedExits()).toEqual([{ generation: 1, code: 5, signal: null }]);
    const ok = early("ux-early-0", "0");
    await ok.start();
    await ok.waitForExit(10_000);
    expect(ok.unexpectedExits()).toEqual([]);
    await bad.stop();
    await ok.stop();
  }, 60_000);

  it("en tjeneste som avslutter selv med kode 0 etter oppstart er også en stille død (en tjeneste skal aldri avslutte av seg selv)", async () => {
    const p = probe("ux-service-zero", "oneshot-probe.mjs", ["--serve"], { readiness: { phrase: "ONESHOT_SERVING" } });
    await p.start();
    expect(p.unexpectedExits()).toEqual([]);
    await p.waitForExit(10_000);
    expect(p.unexpectedExits()).toEqual([{ generation: 1, code: 0, signal: null }]);
    await p.stop();
  }, 60_000);
});

describe("ProcessManager: loggfilene", () => {
  it("stderr skrives i tillegg til en egen fil (kun stderr, aldri stdout), og begge filene er skrevet ferdig når stop() er ferdig", async () => {
    const p = probe("stderr-file", "failure-lines-probe.mjs", [], { readiness: { phrase: "FAILURE_PROBE_READY" } });
    await p.start();
    await until("stderr_seen", () => (p.allStderr().includes("zz_unlisted_message") ? true : undefined), 10_000, 50);
    await p.stop();
    const stderrFile = readFileSync(p.stderrFile, "utf8");
    expect(stderrFile).toContain("drain_error");
    expect(stderrFile).toContain("zz_unlisted_message");
    expect(stderrFile, "stdout hører ikke hjemme i stderr-filen").not.toContain("zz_probe_failed");
    const commonLog = readFileSync(p.logFile, "utf8");
    expect(commonLog, "den felles loggen har begge kanalene").toContain("zz_probe_failed");
    expect(commonLog).toContain("drain_error");
    expect(p.allStderr()).toContain("drain_error");
    expect(p.allStderr()).not.toContain("zz_probe_failed");
  }, 60_000);

  it("allOutput() har en startmarkør per generasjon og alle generasjoners utdata, mens output() kun har den siste", async () => {
    const p = probe("generations", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    await p.restart();
    expect(p.generation).toBe(2);
    const all = p.allOutput();
    expect(all).toContain("--- start generations@1 ---");
    expect(all).toContain("--- start generations@2 ---");
    expect(all.indexOf("generations@1")).toBeLessThan(all.indexOf("generations@2"));
    expect(p.output(), "output() er kun siste generasjon").not.toContain("--- start generations@");
    expect(readFileSync(p.logFile, "utf8")).toContain("--- start generations@2 pid=");
    await p.stop();
  }, 60_000);

  it("utdata fra en prosess som slapp ut av gruppen og skriver ETTER stop() krasjer ikke loggingen (strømmene er avsluttet), og havner i minnet", async () => {
    const p = probe("escapee", "escapee-probe.mjs", [], { readiness: { phrase: "ESCAPEE_READY" } });
    await p.start();
    await p.stop();
    // Den slupne prosessen skriver først etter ett og et halvt sekund, altså lenge etter at stop() er ferdig (og strømmene er avsluttet).
    await until("late_output", () => (p.allStderr().includes("LATE_STDERR") && p.allOutput().includes("LATE_STDOUT") ? true : undefined), 15_000, 50);
  }, 60_000);

  it("utdata som kommer MENS stop() avslutter loggstrømmene (en prosess utenfor gruppen skriver hele tiden) gir ingen ufanget strømfeil", async () => {
    // En skriving på en strøm som er i ferd med å avsluttes er en ufanget ERR_STREAM_WRITE_AFTER_END (strømmene har ingen feillytter). Vinduet er kort
    // (fra end() til siste skriving er på disk), så stopp og start gjentas mange ganger mens den slupne prosessen skriver uavbrutt.
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => void uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const p = probe("late-writer", "late-writer-probe.mjs", [], { readiness: { phrase: "LATE_WRITER_READY" } });
      await p.start();
      for (let cycle = 0; cycle < 12; cycle += 1) {
        await sleep(30);
        await p.restart();
      }
      await p.stop();
      await sleep(300);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught.map((error) => (error as { code?: string }).code ?? String(error))).toEqual([]);
  }, 120_000);

  it("stop() lukker begge loggfilene (ingen filbeskrivelse lekker per generasjon), og en ny stop() på en stoppet prosess er trygg", async () => {
    const p = probe("fd-hygiene", "idle-probe.mjs", [], { readiness: IDLE });
    // Filbeskrivelsene til testløperen selv (Linux, som resten av harnessen): hvilke av dem peker på denne prosessens to loggfiler?
    const openLogFiles = (): string[] =>
      readdirSync("/proc/self/fd")
        .map((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`);
          } catch {
            return "";
          }
        })
        .filter((target) => target === realpathSync(p.logFile) || target === realpathSync(p.stderrFile))
        .sort();
    // Strømmen er ferdig (`finish`, alt på disk) før selve lukkingen av filen er det (`close`, asynkront), så «lukket» avventes med tak.
    const closed = (label: string): Promise<true> => until(label, () => (openLogFiles().length === 0 ? true : undefined), 3_000, 20);
    const open = (label: string): Promise<true> => until(label, () => (openLogFiles().length === 2 ? true : undefined), 3_000, 20);
    await p.start();
    await open("log_files_open_while_running");
    await p.stop();
    await closed("log_files_closed_after_stop");
    await expect(p.stop()).resolves.toBeUndefined();
    await p.restart();
    await open("log_files_open_in_second_generation");
    await p.stop();
    await closed("log_files_closed_after_second_generation");
  }, 60_000);

  it("flush() er trygg når ingen strøm finnes (før start og etter stopp)", async () => {
    const p = probe("flush-safe", "idle-probe.mjs", [], { readiness: IDLE });
    await expect(p.flush()).resolves.toBeUndefined();
    await p.start();
    await expect(p.flush()).resolves.toBeUndefined();
    await p.stop();
    await expect(p.flush()).resolves.toBeUndefined();
  }, 60_000);
});

describe("ProcessManager: stopp og orphan-rapportering", () => {
  it("assertNoOrphans melder en levende gruppe med navn og pid, og er stille når alt er stoppet", async () => {
    const p = probe("orphan-check", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    expect(() => procs.assertNoOrphans()).toThrow(new RegExp(`orphan_processes:.*orphan-check:${String(p.pid)}`));
    await p.stop();
    expect(() => procs.assertNoOrphans()).not.toThrow();
  }, 60_000);

  it("killAllSync dreper hele gruppen (også barnebarnet) synkront og uten å vente på noe", async () => {
    const p = probe("kill-all", "idle-probe.mjs", ["--grandchild"], { readiness: { phrase: "GRANDCHILD_PID" } });
    await p.start();
    const grandchild = Number(/GRANDCHILD_PID (\d+)/.exec(p.output())?.[1]);
    expect(pidAlive(grandchild)).toBe(true);
    procs.killAllSync();
    expect((await p.waitForExit(5_000)).signal).toBe("SIGKILL");
    await until("grandchild_gone", () => (pidAlive(grandchild) ? undefined : true), 5_000, 50);
    expect(p.liveGroupPids()).toEqual([]);
    await p.stop();
  }, 60_000);

  it("stop() sender SIGTERM først (en prosess som lystrer dør av den) og eskalerer til SIGKILL mot en som ignorerer den", async () => {
    const polite = probe("polite", "idle-probe.mjs", [], { readiness: IDLE });
    await polite.start();
    await polite.stop();
    expect(polite.exitInfo()?.signal).toBe("SIGTERM");
    const stubborn = probe("stubborn", "term-ignoring-probe.mjs", [], { readiness: { phrase: "TERM_PROBE_READY" }, stopWaitsMs: { term: 400, kill: 5_000 } });
    await stubborn.start();
    await stubborn.stop();
    expect(stubborn.exitInfo()?.signal).toBe("SIGKILL");
    expect(stubborn.allOutput()).toContain("TERM_IGNORED");
  }, 60_000);

  it("stop() på en prosess som aldri ble startet, og på en som aldri kom i gang (spawn feilet), gjør ingenting og kaster ikke", async () => {
    const never = probe("never-started", "idle-probe.mjs", [], { readiness: IDLE });
    await expect(never.stop()).resolves.toBeUndefined();
    expect(never.generation).toBe(0);
    expect(never.alive()).toBe(false);
    // En arbeidsmappe som ikke finnes: spawn feiler asynkront (ENOENT) og prosessen får aldri en pid.
    const failed = probe("spawn-failed", "idle-probe.mjs", [], { cwd: join(tmp, "finnes-ikke") });
    await failed.start();
    await until("spawn_error_logged", () => (failed.output().includes("spawn_error:") ? true : undefined), 10_000, 25);
    expect(failed.pid).toBeUndefined();
    await expect(failed.stop()).resolves.toBeUndefined();
  }, 60_000);

  it("stop() melder en gruppe som ikke dør (orphan_process_group_alive med navn og pid) i stedet for å late som den er borte", async () => {
    // Egen manager: den "udødelige" gruppen skal ikke felle stopAll() i afterAll. Gruppen dreper vi selv til slutt (den er testens egen).
    const local = new ProcessManager(world, join(tmp, "logs-undying"));
    const p = probe("undying", "idle-probe.mjs", [], { readiness: IDLE, groupOps: { alive: () => true, signal: () => true }, stopWaitsMs: { term: 150, kill: 150 } }, local);
    await p.start();
    const pid = p.pid as number;
    try {
      await expect(p.stop()).rejects.toThrow(new RegExp(`orphan_process_group_alive:undying:${String(pid)}`));
    } finally {
      process.kill(-pid, "SIGKILL");
      await p.waitForExit(5_000);
    }
  }, 60_000);
});

describe("ProcessManager: pid-eierskap (en fremmed prosess med samme nummer røres aldri)", () => {
  it("registrerer (pid, starttid) for hver generasjon i samme øyeblikk prosessen startes, og starttiden er kjernens egen", async () => {
    const p = probe("identity", "idle-probe.mjs", [], { readiness: IDLE });
    await p.start();
    const first = p.groups()[0];
    expect(first?.pid).toBe(p.pid);
    expect(first?.start).toMatch(/^\d+$/);
    expect(first?.start).toBe(readProc(p.pid as number)?.start);
    await p.restart();
    expect(p.groups()).toHaveLength(2);
    expect(p.groups()[1]?.pid).toBe(p.pid);
    expect(p.groups()[1]?.pid).not.toBe(first?.pid);
    expect(p.groups()[1]?.start).toBe(readProc(p.pid as number)?.start);
    const second = p.pid as number;
    await p.stop();
    expect(pidAlive(second), "stop() skal ta den siste generasjonens gruppe, ikke en eldre").toBe(false);
    expect(p.liveGroupPids()).toEqual([]);
  }, 60_000);

  it("stop(), killAllSync og assertNoOrphans rører ikke en prosess med samme pid-nummer men en annen starttid (pid-gjenbruk), og regner den ikke som levende", async () => {
    const local = new ProcessManager(world, join(tmp, "logs-reuse"));
    const p = probe("reused", "idle-probe.mjs", [], { readiness: IDLE }, local);
    await p.start();
    const pid = p.pid as number;
    const ref = p.groups()[0] as { pid: number; start: string | undefined };
    const trueStart = ref.start;
    // Registreringen får en annen starttid enn den som lever på nummeret nå: slik ser det ut når vår prosess er død og nummeret er gitt til en annen.
    ref.start = "1";
    try {
      expect(p.liveGroupPids(), "en fremmed prosess regnes ikke som vår levende gruppe").toEqual([]);
      expect(() => local.assertNoOrphans()).not.toThrow();
      local.killAllSync();
      await sleep(300);
      expect(pidAlive(pid), "killAllSync traff en prosess som ikke er vår").toBe(true);
      await p.stop();
      expect(pidAlive(pid), "stop() traff en prosess som ikke er vår").toBe(true);
    } finally {
      ref.start = trueStart;
      await p.stop();
    }
    expect(pidAlive(pid)).toBe(false);
  }, 60_000);

  it("en gruppe uten leder (lederen er borte) men med et levende medlem er fortsatt vår: orphan-vakten ser den og stop() tar den", async () => {
    const p = probe("leaderless", "group-member-probe.mjs", [], { readiness: { phrase: "MEMBER_PID" } });
    await p.start();
    const member = Number(/MEMBER_PID (\d+)/.exec(p.output())?.[1]);
    const leader = p.pid as number;
    await p.waitForExit(10_000);
    expect(readProc(leader), "lederen er høstet og borte").toBeUndefined();
    expect(pidAlive(member), "medlemmet lever videre uten leder").toBe(true);
    expect(p.liveGroupPids()).toEqual([leader]);
    expect(() => procs.assertNoOrphans()).toThrow(new RegExp(`leaderless:${String(leader)}`));
    await p.stop();
    // Medlemmet er drept, men kan være en zombie noen millisekunder til init har høstet det (en zombie er ikke levende): vent med tak.
    await until("member_gone", () => (readProc(member) === undefined || readProc(member)?.state === "Z" ? true : undefined), 10_000, 50);
    expect(p.liveGroupPids()).toEqual([]);
  }, 60_000);
});

describe("nødopprydding: testløperen avsluttes uten sin vanlige opprydding", () => {
  interface DriverRun {
    readonly dir: string;
    readonly child: number;
    readonly grandchild: number;
    readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    readonly signal: (name: NodeJS.Signals) => void;
    readonly kill: () => void;
  }

  /** Starter driveren (egen prosess med en ekte gruppe) og venter til gruppen er oppe. */
  async function startDriver(mode: "exit" | "bare" | "wait" | "stopall"): Promise<DriverRun> {
    const dir = await mkdtemp(join(tmp, "driver-"));
    const driver = spawn(process.execPath, [...NODE_FLAGS, join(SUPPORT, "pm-driver.ts"), mode, dir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    driver.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    driver.stderr?.on("data", (d: Buffer) => (err += d.toString("utf8")));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => driver.once("exit", (code, signal) => done({ code, signal })));
    const readyLine = (): { child: number; grandchild: number } | undefined => {
      const line = out.split("\n").find((candidate) => candidate.startsWith('{"ready":true'));
      return line === undefined ? undefined : (JSON.parse(line) as { child: number; grandchild: number });
    };
    const ready = await until("driver_ready", readyLine, 30_000, 50).catch((error: Error) => {
      driver.kill("SIGKILL");
      throw new Error(`${error.message}\n${err}`);
    });
    return { dir, child: ready.child, grandchild: ready.grandchild, exit, signal: (name) => driver.kill(name), kill: () => driver.kill("SIGKILL") };
  }

  /** Testens egne prosesser (aldri andres): rydd hvis driveren ikke gjorde det, så en rød test ikke etterlater noe. Kun nummer som fortsatt er probe-prosessene. */
  function sweep(run: DriverRun): void {
    for (const pid of [run.child, run.grandchild]) {
      const args = cmdlineOf(pid);
      if (args === undefined || !args.some((arg) => arg.endsWith("idle-probe.mjs") || arg === "-e")) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // allerede borte
      }
    }
    run.kill();
  }

  it("onHardExit: oppryddingen står registrert til den tas bort igjen, og å ta den bort to ganger er harmløst", () => {
    const before = hardExitCleanupCount();
    const unhook = onHardExit(() => undefined);
    expect(hardExitCleanupCount()).toBe(before + 1);
    unhook();
    expect(hardExitCleanupCount()).toBe(before);
    unhook();
    expect(hardExitCleanupCount()).toBe(before);
  });

  const gone = (run: DriverRun) => until("group_gone", () => (!pidAlive(run.child) && !pidAlive(run.grandchild) ? true : undefined), 10_000, 50);
  const cleanups = (run: DriverRun): number => (existsSync(join(run.dir, "cleanup-ran")) ? readFileSync(join(run.dir, "cleanup-ran"), "utf8").length : 0);

  it("process.exit uten stopp: exit-kroken dreper hele gruppen (barn og barnebarn) og kjører nødoppryddingen", async () => {
    const run = await startDriver("exit");
    try {
      expect(pidAlive(run.child)).toBe(true);
      expect(pidAlive(run.grandchild)).toBe(true);
      expect((await run.exit).code).toBe(0);
      await gone(run);
      expect(cleanups(run), "nødoppryddingen kjørte ikke nøyaktig én gang").toBe(1);
    } finally {
      sweep(run);
    }
  }, 60_000);

  it("selve ProcessManager installerer exit-kroken: process.exit dreper gruppen også uten at noen nødopprydding er registrert", async () => {
    const run = await startDriver("bare");
    try {
      expect(pidAlive(run.child)).toBe(true);
      expect((await run.exit).code).toBe(0);
      await gone(run);
      expect(cleanups(run), "ingen nødopprydding var registrert").toBe(0);
    } finally {
      sweep(run);
    }
  }, 60_000);

  it.each([["SIGTERM", 143], ["SIGINT", 130]] as const)("%s: gruppen drepes, nødoppryddingen kjører nøyaktig én gang og prosessen avslutter selv med kode %i (ikke drept av signalet)", async (name, code) => {
    const run = await startDriver("wait");
    try {
      run.signal(name);
      const exit = await run.exit;
      expect(exit, `avsluttet ikke selv: ${JSON.stringify(exit)}`).toEqual({ code, signal: null });
      await gone(run);
      expect(cleanups(run), "nødoppryddingen kjørte ikke nøyaktig én gang (signal-håndtereren og exit-kroken skal ikke begge kjøre den)").toBe(1);
    } finally {
      sweep(run);
    }
  }, 60_000);

  it("den vanlige stoppen (stopAll + unhook) utløser ingen nødopprydding, og alt er borte", async () => {
    const run = await startDriver("stopall");
    try {
      expect((await run.exit).code).toBe(0);
      await gone(run);
      expect(cleanups(run), "nødoppryddingen skal tas bort av unhook").toBe(0);
    } finally {
      sweep(run);
    }
  }, 60_000);
});
