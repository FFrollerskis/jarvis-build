import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { groupAlive, ProcessManager, type ManagedProcess } from "../../src/process-manager.ts";
import { NODE_FLAGS, PRELOAD_PATH, REPO_ROOT } from "../../src/paths.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "../../src/world/vendors/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPPORT = resolve(HERE, "..", "support");
const VOICE_PKG = join(REPO_ROOT, "apps", "voice-gateway", "package.json");
const SYSTEM_PKG = join(REPO_ROOT, "modules", "system", "package.json");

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

describe("preload: egress-blokkering (L4)", () => {
  it("blokkerer OG logger alle former for utgående tilgang, men slipper loopback gjennom", async () => {
    const p = probe("rogue", "rogue-egress-probe.mjs", [VOICE_PKG, SYSTEM_PKG]);
    await p.start();
    const exit = await p.waitForExit(60_000);
    expect(exit.code, p.tail()).toBe(0);
    const line = /PROBE_RESULT (\{.*\})/.exec(p.output());
    expect(line, p.tail()).not.toBeNull();
    const results = JSON.parse((line as RegExpExecArray)[1] as string) as Record<string, { allowed: boolean; code?: string }>;

    const rogue = ["fetch_unknown_host", "fetch_known_unfaked_vendor", "net_connect_ip", "net_connect_hostname", "tls_connect", "ws_package_client", "ws_global_client", "pg_foreign_host", "dns_lookup", "dns_resolve4", "dgram_send"];
    for (const name of rogue) expect(results[name]?.allowed, `${name}: ${JSON.stringify(results[name])}`).toBe(false);
    // Avvist av BLOKKERINGEN (ikke av et tilfeldig nettverksavbrudd): feilkoden er preloadens.
    for (const name of ["fetch_unknown_host", "net_connect_ip", "net_connect_hostname", "tls_connect", "pg_foreign_host", "dns_lookup", "dns_resolve4", "dgram_send"]) {
      expect(["ESYSEGRESS", "ENOTFOUND"], `${name}: ${JSON.stringify(results[name])}`).toContain(results[name]?.code);
    }
    expect(results["loopback_ip_ok"]).toEqual({ allowed: true });
    expect(results["loopback_localhost_ok"]).toEqual({ allowed: true });

    p.collectEgress();
    const details = world.unexpectedEgress().map((e) => e.detail).join("\n");
    for (const host of ["example.invalid", "slack.com", "192.0.2.1", "net-rogue.invalid", "tls-rogue.invalid", "ws-rogue.invalid", "ws-rogue2.invalid", "192.0.2.3", "dns-rogue.invalid", "dns-rogue2.invalid", "192.0.2.4"]) {
      expect(details, `egress for ${host} ble ikke logget`).toContain(host);
    }
    expect(details).not.toContain("127.0.0.1");
    expect(details).not.toContain("localhost");
    expect(world.unexpectedEgress().every((e) => e.kind === "blocked_egress")).toBe(true);
    await p.stop();
  }, 120_000);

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

  it("beviser INNE I prosessen at blokkeringen er aktiv (selvtest over IPC), og at et langt intervall huskes og kan utløses", async () => {
    const p = probe("idle", "idle-probe.mjs");
    await p.start();
    const self = await p.selfTest();
    expect(self, JSON.stringify(self)).toEqual({ ok: true, result: { net: true, fetch: true, dns: true } });
    const fired = await p.fireIntervals(30_000);
    expect(fired).toEqual({ fired: 1, errors: 0, registered: 1 });
    await p.waitForLog("INTERVAL_FIRED", 5_000);
    // Selvtestens egne prober teller ikke som uventet utgående trafikk.
    p.collectEgress();
    expect(world.unexpectedEgress().some((e) => e.detail.includes("sys-preload-selftest.invalid") || e.detail.includes("192.0.2.250"))).toBe(false);
    await p.stop();
  }, 60_000);

  it("forberedt tidsflytt: Date flyttes kun etter IPC-kommando, ikke ved oppstart", async () => {
    const p = probe("clock", "idle-probe.mjs");
    await p.start();
    const ask = async (): Promise<number> => {
      const r = await p.request("PROBE_NOW", "PROBE_NOW_RESULT", {}, 5_000);
      return Number(r["now"]) - Number(r["real"]);
    };
    expect(Math.abs(await ask())).toBeLessThan(2_000);
    expect(await p.shiftTime(3_600_000)).toBe(3_600_000);
    const shifted = await ask();
    expect(shifted).toBeGreaterThan(3_600_000 - 2_000);
    expect(shifted).toBeLessThan(3_600_000 + 2_000);
    await p.stop();
  }, 60_000);
});

describe("ProcessManager: start, frister og opprydding", () => {
  it("avbryter oppstarten når preloaden ikke er aktiv (ingen håndtrykk)", async () => {
    const p = probe("no-handshake", "idle-probe.mjs", [], { preloadPath: join(SUPPORT, "noop-preload.mjs"), handshakeTimeoutMs: 1_500 });
    await expect(p.start()).rejects.toThrow(/sys_preload_not_active/);
    await p.stop();
    expect(p.alive()).toBe(false);
  }, 60_000);

  it("readiness-ventingen har en øvre grense og etterlater ingen prosess", async () => {
    const p = probe("never-ready", "idle-probe.mjs", [], { readiness: { phrase: "denne-frasen-skrives-aldri" }, startupTimeoutsMs: [400, 400, 400] });
    const started = Date.now();
    await expect(p.start()).rejects.toThrow(/prosess_start_feilet[\s\S]*timeout:/);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(p.alive()).toBe(false);
    for (const pid of p.allPids) expect(groupAlive(pid), `pid ${pid} lever fortsatt`).toBe(false);
  }, 60_000);

  it("stop() dreper hele prosessgruppen, også barnebarn, og assertNoOrphans bekrefter det", async () => {
    const p = probe("tree", "idle-probe.mjs", ["--grandchild"], { readiness: { phrase: "GRANDCHILD_PID" } });
    await p.start();
    const grandchild = Number(/GRANDCHILD_PID (\d+)/.exec(p.output())?.[1]);
    expect(grandchild).toBeGreaterThan(0);
    expect(pidAlive(grandchild)).toBe(true);
    await p.stop();
    expect(pidAlive(grandchild), "barnebarnet overlevde stop()").toBe(false);
    for (const pid of p.allPids) expect(groupAlive(pid)).toBe(false);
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
    await new Promise<void>((done, fail) => {
      child.once("message", () => done());
      child.once("error", fail);
      setTimeout(() => fail(new Error("no_handshake")), 15_000).unref();
    });
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    child.disconnect();
    const code = await Promise.race([exited, new Promise<string>((done) => setTimeout(() => done("still_running"), 10_000).unref())]);
    if (code === "still_running") child.kill("SIGKILL");
    expect(code).toBe(143);
  }, 60_000);
});
