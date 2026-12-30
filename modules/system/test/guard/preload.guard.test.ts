import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProcessManager, type ManagedProcess } from "../../src/process-manager.ts";
import { NODE_FLAGS, PRELOAD_PATH } from "../../src/paths.ts";
import { readProc } from "../../src/proc-table.ts";
import { until } from "../../src/util.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPPORT = resolve(HERE, "..", "support");

let tmp: string;
let world: FakeWorld;
let vendors: WorldVendors;
let procs: ProcessManager;
const env = (): Record<string, string> => ({ PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmp });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "jarvis-sys-guard-preload-"));
  world = await FakeWorld.start();
  vendors = registerAllVendors(world);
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

function probe(name: string, entry: string, args: string[] = [], extra: Partial<Parameters<ProcessManager["create"]>[0]> = {}): ManagedProcess {
  return procs.create({ name, service: "api", entry, entryPath: join(SUPPORT, entry), args, env: env(), cwd: tmp, ...extra });
}

interface DirectRun {
  readonly output: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly egress: readonly Record<string, unknown>[];
}

/** Starter et prober-skript under preloaden UTEN ManagedProcess: egne `--import`-parametre, valgfri IPC-kanal og valgfri loggfil. */
async function runDirect(options: { script: string; args?: readonly string[]; imports: readonly Record<string, string>[]; ipc: boolean; logFile?: string }): Promise<DirectRun> {
  const flags = options.imports.flatMap((params) => {
    const loader = pathToFileURL(PRELOAD_PATH);
    for (const [key, value] of Object.entries(params)) loader.searchParams.set(key, value);
    return ["--import", loader.href];
  });
  const child = spawn(process.execPath, [...NODE_FLAGS, ...flags, join(SUPPORT, options.script), ...(options.args ?? [])], { env: env(), cwd: tmp, stdio: ["ignore", "pipe", "pipe", ...(options.ipc ? (["ipc"] as const) : [])] });
  let output = "";
  const messages: Record<string, unknown>[] = [];
  child.stdout?.on("data", (d: Buffer) => (output += d.toString("utf8")));
  child.stderr?.on("data", (d: Buffer) => (output += d.toString("utf8")));
  child.on("message", (m) => messages.push(m as Record<string, unknown>));
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  await new Promise<void>((done) => child.once("exit", () => done()));
  clearTimeout(timer);
  const egress: Record<string, unknown>[] = [];
  if (options.logFile !== undefined) {
    const text = await readFile(options.logFile, "utf8").catch(() => "");
    for (const line of text.split("\n")) if (line.trim() !== "") egress.push(JSON.parse(line) as Record<string, unknown>);
  }
  return { output, messages, egress };
}

// `execve` finnes først fra node 22.15: selvtesten har kun den vektoren der funksjonen finnes (og ikke en vakuøs «sann» uten den).
const SELFTEST_VECTORS: readonly string[] = [
  "net", "fetch", "dns", "dns_callback", "dns_resolve", "dgram", "dgram_bind", "spawn", "unix", "binding", "worker", "listen", "inspector",
  ...(typeof process.execve === "function" ? ["execve"] : [])
];

describe("preload: leverandørruting, selvtest, kanaler og håndtrykk", () => {
  it("kjente leverandørverter med fake (modell, Telegram) omdirigeres til FakeWorld med opprinnelig vert bevart, og teller ikke som egress", async () => {
    vendors.model.reset();
    vendors.model.script({ kind: "reply", text: "svar via preload" });
    const before = world.unexpectedEgress().length;
    const p = probe("routed", "routed-fetch-probe.mjs");
    await p.start();
    const exit = await p.waitForExit(60_000);
    expect(exit.code, p.tail()).toBe(0);
    const results = JSON.parse((/PROBE_RESULT (\{.*\})/.exec(p.output()) as RegExpExecArray)[1] as string) as Record<string, Record<string, unknown>>;
    expect(results["model_hosted"], JSON.stringify(results)).toEqual({ status: 200, content: "svar via preload" });
    expect(results["telegram_get_me"], JSON.stringify(results)).toEqual({ status: 200, ok: true });
    expect(vendors.model.calls).toHaveLength(1);
    expect(vendors.model.calls[0]).toMatchObject({ host: "api.openai.com", model: "probe-model" });
    expect(world.requests("telegram").some((r) => r.path.endsWith("/getMe"))).toBe(true);
    p.collectEgress();
    expect(world.unexpectedEgress().slice(before)).toEqual([]);
    await p.stop();
  }, 60_000);

  it("en leverandørvert i rutetabellen uten FakeWorld-url blokkeres og logges (feiler ikke på «Invalid URL»)", async () => {
    const logFile = join(tmp, "direct-vendor.egress.jsonl");
    const run = await runDirect({ script: "direct-egress-probe.mjs", args: ["vendor"], imports: [{ name: "vendor", log: logFile, routes: JSON.stringify({ "api.openai.com": "model" }) }], ipc: false, logFile });
    const results = JSON.parse((/PROBE_RESULT (\{.*\})/.exec(run.output) as RegExpExecArray)[1] as string) as Record<string, { ok: boolean; code?: string }>;
    expect(results["vendor_without_world"], run.output).toEqual({ ok: false, code: "ESYSEGRESS" });
    expect(run.egress.filter((e) => e["type"] === "egress_blocked" && e["via"] === "fetch" && e["host"] === "api.openai.com")).toHaveLength(1);
    expect(run.egress.some((e) => e["type"] === "fetch_routed")).toBe(false);
  }, 60_000);

  it("uten `unix`-rot er ingen unix-sokkel tillatt, heller ikke en som ligger åpent i en mappe prosessen selv eier", async () => {
    const logFile = join(tmp, "direct-unix-noroot.egress.jsonl");
    const run = await runDirect({ script: "direct-egress-probe.mjs", args: ["unix_noroot", join(tmp, "noroot.sock")], imports: [{ name: "noroot", log: logFile }], ipc: false, logFile });
    const results = JSON.parse((/PROBE_RESULT (\{.*\})/.exec(run.output) as RegExpExecArray)[1] as string) as Record<string, { ok: boolean; code?: string }>;
    expect(results["unix_without_root"], run.output).toEqual({ ok: false, code: "ESYSEGRESS" });
    expect(run.egress.filter((e) => e["type"] === "egress_blocked" && e["via"] === "unix")).toHaveLength(1);
  }, 60_000);

  it("beviser INNE I prosessen at ALLE blokkeringer er aktive (selvtest over IPC), og at et langt intervall huskes og kan utløses", async () => {
    const p = probe("idle", "idle-probe.mjs");
    await p.start();
    const self = await p.selfTest();
    expect(self, JSON.stringify(self)).toEqual({ ok: true, result: Object.fromEntries(SELFTEST_VECTORS.map((v) => [v, true])) });
    // `registered: 1`: intervallet som probe-skriptet rydder med en gang (clearInterval) står ikke i registeret. Terskelen filtrerer: et intervall
    // på 60 s utløses ikke av en forespørsel som bare vil ha de på minst 120 s.
    expect(await p.fireIntervals(120_000)).toEqual({ fired: 0, errors: 0, registered: 1 });
    const fired = await p.fireIntervals(30_000);
    expect(fired).toEqual({ fired: 1, errors: 0, registered: 1 });
    await p.waitForLog("INTERVAL_FIRED", 5_000);
    // Selvtestens egne prober teller ikke som uventet utgående trafikk, men står i loggen merket som prober (blokkert OG logget, per vektor).
    const events = p.collectEgress();
    expect(world.unexpectedEgress().some((e) => e.detail.includes("sys-preload-selftest") || e.detail.includes("192.0.2.250"))).toBe(false);
    const probes = events.filter((e) => e.type === "egress_blocked" && e.probe === true);
    for (const via of ["net", "fetch", "dns", "dgram", "spawn", "unix", "binding", "worker", "listen", "inspector"]) expect(probes.some((e) => e.via === via), `selvtesten loggførte ingen ${via}-probe`).toBe(true);
    expect(probes.filter((e) => e.via === "dns").length, "dns: promises-oppslag, callback-oppslag og resolve4").toBeGreaterThanOrEqual(3);
    expect(events.filter((e) => e.type === "egress_blocked" && e.probe !== true)).toEqual([]);
    await p.stop();
  }, 60_000);

  // Selvtesten må dømme på preloadens EGEN feilkode: en vektor som feiler på en vanlig måte (ikke ESYSEGRESS) er ikke «blokkert av oss».
  it.each(SELFTEST_VECTORS)("selvtesten avslører at «%s» ikke lenger er blokkert av preloaden (sabotert i prosessen)", async (vector) => {
    const p = probe(`sabotage-${vector}`, "selftest-sabotage-probe.mjs", [], { readiness: { phrase: "SABOTAGE_PROBE_READY" } });
    await p.start();
    await p.request("PROBE_BREAK", "PROBE_BREAK_RESULT", { vector }, 5_000);
    const self = await p.selfTest();
    const expectedFalse = vector === "net" ? ["net", "unix"] : [vector];
    expect(self.ok, JSON.stringify(self)).toBe(false);
    for (const v of SELFTEST_VECTORS) expect(self.result[v], `${v} etter sabotasje av ${vector}: ${JSON.stringify(self)}`).toBe(!expectedFalse.includes(v));
    await p.stop();
  }, 60_000);

  // Selvtesten må også avsløre en vektor som verken avvises eller feiler: den lykkes stille eller svarer aldri. Uten dette teller et vellykket (ublokkert)
  // kall eller et tidsavbrudd som «blokkert», og selvtesten er vakuøs for de vektorene.
  it.each([
    { sabotage: "binding_open", vector: "binding", what: "lykkes stille" },
    { sabotage: "fetch_open", vector: "fetch", what: "lykkes stille" },
    { sabotage: "dns_hang", vector: "dns", what: "svarer aldri" }
  ])("selvtesten avslører at «$vector» ikke er blokkert når den $what (sabotert i prosessen)", async ({ sabotage, vector }) => {
    const p = probe(`open-${sabotage}`, "selftest-sabotage-probe.mjs", [], { readiness: { phrase: "SABOTAGE_PROBE_READY" } });
    await p.start();
    await p.request("PROBE_BREAK", "PROBE_BREAK_RESULT", { vector: sabotage }, 5_000);
    const self = await p.selfTest(20_000);
    expect(self.ok, JSON.stringify(self)).toBe(false);
    for (const v of SELFTEST_VECTORS) expect(self.result[v], `${v} etter ${sabotage}: ${JSON.stringify(self)}`).toBe(v !== vector);
    await p.stop();
  }, 60_000);

  it("et ekte utgående forsøk ETTER selvtesten er egress og ikke probe: probe-flagget henger ikke igjen og skjuler ingenting", async () => {
    // Egen FakeWorld og egen ProcessManager: det ekte forsøket skal ikke havne i den delte verdenens uventede egress.
    const localWorld = await FakeWorld.start();
    const local = new ProcessManager(localWorld, join(tmp, "logs-after-selftest"));
    try {
      const p = local.create({ name: "after-selftest", service: "api", entry: "idle-probe.mjs", entryPath: join(SUPPORT, "idle-probe.mjs"), env: env(), cwd: tmp });
      await p.start();
      expect((await p.selfTest()).ok).toBe(true);
      await p.request("PROBE_EGRESS", "PROBE_EGRESS_RESULT", {}, 10_000);
      const real = p.collectEgress().filter((e) => e.type === "egress_blocked" && e.host === "after-selftest.matrix.invalid");
      expect(real).toHaveLength(1);
      expect(real[0]?.probe, "merket som probe").toBeUndefined();
      expect(localWorld.unexpectedEgress().filter((e) => e.detail.includes("after-selftest.matrix.invalid"))).toHaveLength(1);
      await p.stop();
    } finally {
      await local.stopAll().catch(() => undefined);
      await localWorld.stop().catch(() => undefined);
    }
  }, 60_000);

  it("forberedt tidsflytt: Date flyttes kun etter IPC-kommando, ikke ved oppstart", async () => {
    const p = probe("clock", "idle-probe.mjs");
    await p.start();
    // `now` = Date.now(), `ctor` = new Date(): begge avviket fra den ekte klokken.
    const ask = async (): Promise<{ now: number; ctor: number }> => {
      const r = await p.request("PROBE_NOW", "PROBE_NOW_RESULT", {}, 5_000);
      return { now: Number(r["now"]) - Number(r["real"]), ctor: Number(r["ctor"]) - Number(r["real"]) };
    };
    const near = (delta: number, expected: number): void => {
      expect(delta).toBeGreaterThan(expected - 2_000);
      expect(delta).toBeLessThan(expected + 2_000);
    };
    const before = await ask();
    near(before.now, 0);
    near(before.ctor, 0);
    expect(await p.shiftTime(3_600_000)).toBe(3_600_000);
    const shifted = await ask();
    near(shifted.now, 3_600_000);
    near(shifted.ctor, 3_600_000);
    // Flyttene legges sammen: en ny flytting på 1 s kommer OVENPÅ den første, den erstatter den ikke.
    expect(await p.shiftTime(1_000)).toBe(3_601_000);
    const again = await ask();
    near(again.now, 3_601_000);
    near(again.ctor, 3_601_000);
    await p.stop();
  }, 60_000);

  it("earlyClock: en `Date.now` fanget ved oppstart og den monotone klokken følger tidsflyttet (ellers ingen av dem), og uten flytt er klokkene urørt", async () => {
    const read = async (p: ManagedProcess): Promise<{ captured: number; mono: number }> => {
      const r = await p.request("PROBE_NOW", "PROBE_NOW_RESULT", {}, 5_000);
      return { captured: Number(r["captured"]) - Number(r["real"]), mono: Number(r["mono"]) };
    };
    for (const [name, early, expected] of [["clock-late", false, 0], ["clock-early", true, 3_600_000]] as const) {
      const p = probe(name, "idle-probe.mjs", [], early ? { earlyClock: true } : {});
      await p.start();
      const before = await read(p);
      expect(Math.abs(before.captured), `${name} før flytt`).toBeLessThan(2_000);
      expect(Math.abs(before.mono), `${name} monoton før flytt`).toBeLessThan(2_000);
      await p.shiftTime(3_600_000);
      const after = await read(p);
      expect(Math.abs(after.captured - expected), `${name} etter flytt`).toBeLessThan(2_000);
      expect(Math.abs(after.mono - expected), `${name} monoton etter flytt`).toBeLessThan(2_000);
      await p.stop();
    }
  }, 60_000);

  it("to preload-installasjoner i samme prosess gir nøyaktig ÉN hendelse per blokkert kall (dobbeltinstallasjon avvises)", async () => {
    const logFile = join(tmp, "direct-double.egress.jsonl");
    const run = await runDirect({ script: "direct-egress-probe.mjs", args: ["double"], imports: [{ name: "first", log: logFile }, { name: "second", log: logFile }], ipc: false, logFile });
    expect(run.output).toContain("PROBE_RESULT");
    expect(run.egress.filter((e) => e["type"] === "egress_blocked" && e["host"] === "double.matrix.invalid")).toHaveLength(1);
    expect(run.egress.filter((e) => e["type"] === "preload_active")).toHaveLength(1);
  }, 60_000);

  it("loggfilen alene er nok (uten IPC), og IPC alene er nok (uten loggfil): to uavhengige kanaler", async () => {
    const fileOnly = join(tmp, "direct-file-only.egress.jsonl");
    const a = await runDirect({ script: "direct-egress-probe.mjs", args: ["one_fetch"], imports: [{ name: "file-only", log: fileOnly }], ipc: false, logFile: fileOnly });
    expect(a.messages).toEqual([]);
    expect(a.egress.filter((e) => e["type"] === "egress_blocked" && e["host"] === "channel.matrix.invalid" && e["via"] === "fetch")).toHaveLength(1);
    const b = await runDirect({ script: "direct-egress-probe.mjs", args: ["one_fetch"], imports: [{ name: "ipc-only" }], ipc: true });
    const sent = b.messages.filter((m) => m["type"] === "SYS_EVENT").map((m) => m["event"] as Record<string, unknown>);
    expect(sent.filter((e) => e["type"] === "egress_blocked" && e["host"] === "channel.matrix.invalid" && e["via"] === "fetch")).toHaveLength(1);
    expect(b.messages.some((m) => m["type"] === "SYS_PRELOAD_ACTIVE")).toBe(true);
  }, 60_000);

  it("spawnAllow: kun en navngitt kommando slippes gjennom; alt annet er blokkert og logget", async () => {
    const logFile = join(tmp, "direct-spawn-allow.egress.jsonl");
    const run = await runDirect({ script: "direct-egress-probe.mjs", args: ["spawn_allow"], imports: [{ name: "allow", log: logFile, spawnAllow: JSON.stringify([process.execPath]) }], ipc: false, logFile });
    const results = JSON.parse((/PROBE_RESULT (\{.*\})/.exec(run.output) as RegExpExecArray)[1] as string) as Record<string, { ok: boolean; code?: string }>;
    expect(results["allowed"], run.output).toEqual({ ok: true, value: 0 });
    expect(results["other"], run.output).toEqual({ ok: false, code: "ESYSEGRESS" });
    expect(run.egress.filter((e) => e["type"] === "egress_blocked" && e["via"] === "spawn").map((e) => e["host"])).toEqual(["sys-allow-other"]);
    expect(() => procs.create({ name: "bad-allow", service: "api", entry: "main.ts", args: [], env: env(), cwd: tmp, spawnAllow: [process.execPath] })).toThrow(/spawn_allow_only_for_guard_probes/);
  }, 60_000);
});

describe("ProcessManager: start, frister og opprydding", () => {
  it("avbryter oppstarten når preloaden ikke er aktiv (ingen håndtrykk)", async () => {
    const p = probe("no-handshake", "idle-probe.mjs", [], { preloadPath: join(SUPPORT, "noop-preload.mjs"), handshakeTimeoutMs: 1_500 });
    await expect(p.start()).rejects.toThrow(/sys_preload_not_active/);
    await p.stop();
    expect(p.alive()).toBe(false);
  }, 60_000);

  it("avbryter oppstarten når håndtrykket melder færre hooks enn de påkrevde (delvis installert preload)", async () => {
    const p = probe("partial-hooks", "idle-probe.mjs", [], { preloadPath: join(SUPPORT, "partial-preload.mjs"), handshakeTimeoutMs: 5_000 });
    await expect(p.start()).rejects.toThrow(/sys_preload_not_active[\s\S]*hooks_missing:net,unix,listen,dns,dgram,spawn,worker,binding/);
    await p.stop();
    expect(p.alive()).toBe(false);
  }, 60_000);

  it("readiness-ventingen har en øvre grense og etterlater ingen prosess", async () => {
    const p = probe("never-ready", "idle-probe.mjs", [], { readiness: { phrase: "denne-frasen-skrives-aldri" }, startupTimeoutsMs: [400, 400, 400] });
    const started = Date.now();
    await expect(p.start()).rejects.toThrow(/prosess_start_feilet[\s\S]*timeout:/);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(p.alive()).toBe(false);
    expect(p.liveGroupPids(), "en gruppe lever fortsatt").toEqual([]);
  }, 60_000);

  it("stop() dreper hele prosessgruppen, også barnebarn, og assertNoOrphans bekrefter det", async () => {
    // Barnebarnet er den ene prosessstarten preloaden slipper gjennom: kun det ene kjørbare programmet, kun for dette proberskriptet.
    const p = probe("tree", "idle-probe.mjs", ["--grandchild"], { readiness: { phrase: "GRANDCHILD_PID" }, spawnAllow: [process.execPath] });
    await p.start();
    const grandchild = Number(/GRANDCHILD_PID (\d+)/.exec(p.output())?.[1]);
    expect(grandchild).toBeGreaterThan(0);
    expect(pidAlive(grandchild)).toBe(true);
    await p.stop();
    // Barnebarnet er drept, men er en zombie til init har høstet det (stop() regner en zombie som borte): vent med tak i stedet for å gjette på init.
    await until("grandchild_gone", () => (readProc(grandchild) === undefined || readProc(grandchild)?.state === "Z" ? true : undefined), 10_000, 50).catch(() => {
      throw new Error("barnebarnet overlevde stop()");
    });
    expect(p.liveGroupPids()).toEqual([]);
    expect(() => procs.assertNoOrphans()).not.toThrow();
  }, 60_000);

  it("restart() gir en ny prosess (ny pid) i samme loggfil", async () => {
    const p = probe("restart", "idle-probe.mjs", [], { readiness: { phrase: "IDLE_PROBE_READY" } });
    await p.start();
    const first = p.pid;
    await p.restart();
    expect(p.pid).not.toBe(first);
    expect(p.alive()).toBe(true);
    expect(p.generation).toBe(2);
    await p.stop();
  }, 60_000);

  it("en prosess uten forelder avslutter selv (IPC-frakobling): ingen foreldreløs etter en drept testløper", async () => {
    const loader = pathToFileURL(PRELOAD_PATH);
    loader.searchParams.set("name", "orphan-guard");
    loader.searchParams.set("world", world.url);
    const child = spawn(process.execPath, [...NODE_FLAGS, "--import", loader.href, join(SUPPORT, "idle-probe.mjs")], { env: env(), stdio: ["ignore", "ignore", "ignore", "ipc"] });
    try {
      await new Promise<void>((done, fail) => {
        child.once("message", () => done());
        child.once("error", fail);
        setTimeout(() => fail(new Error("no_handshake")), 15_000).unref();
      });
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      child.disconnect();
      const code = await Promise.race([exited, new Promise<string>((done) => setTimeout(() => done("still_running"), 10_000).unref())]);
      expect(code).toBe(143);
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});
