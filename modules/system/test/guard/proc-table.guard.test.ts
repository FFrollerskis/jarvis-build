import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cmdlineOf, isLoopbackRow, killPostmasterOf, listenersOf, liveGroupMembers, ownedGroupAlive, parseProcStat, parseTcpTable, procAvailable, readProc, registerGroup, signalOwnedGroup, socketInodesOf, tcpSocketsOf
} from "../../src/proc-table.ts";
import { until } from "../../src/util.ts";

/**
 * /proc-primitivene harnessen bygger pid-eierskap og nødopprydding på, prøvd mot EKTE prosesser (lokkeduer som testen selv starter og selv rydder).
 * Pid-gjenbruk kan ikke fremprovoseres, så en fremmed prosess med «samme nummer» etterlignes ved å registrere feil starttid for en levende prosess.
 */

let dir: string;
const decoys: ChildProcess[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "jarvis-sys-guard-proc-"));
});

afterEach(() => {
  // Testens egne lokkeduer (startet her, få sekunder siden): rydd hele gruppen så en rød test ikke etterlater noe.
  for (const child of decoys.splice(0)) {
    if (child.pid === undefined) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // allerede borte
    }
  }
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** En lokkedue som leder en egen prosessgruppe og lever til den drepes. `args` havner i kommandolinjen (etter `--`). */
function decoy(args: string[] = []): ChildProcess {
  // cwd = testens egen tmp-mappe: et signal med kjerne-dump som standardhandling (SIGQUIT) skal aldri legge en fil i repoet.
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)", "--", ...args], { stdio: "ignore", detached: true, cwd: dir });
  decoys.push(child);
  return child;
}

const gone = (pid: number) => until(`gone:${String(pid)}`, () => (pidAlive(pid) ? undefined : true), 10_000, 25);

describe("/proc-primitiver: parsing", () => {
  it("parseProcStat klipper etter siste «)» (comm kan inneholde mellomrom og parenteser) og leser tilstand, ppid, pgrp og starttid", () => {
    const rest = ["S", "1", "4242", "4242", "0", "-1", "4194560", "100", "0", "0", "0", "1", "2", "0", "0", "20", "0", "1", "0", "987654", "1000", "100"];
    const entry = parseProcStat(`4242 (we ) ird (name)) ${rest.join(" ")}`);
    expect(entry).toEqual({ pid: 4242, ppid: 1, pgrp: 4242, state: "S", start: "987654" });
    expect(parseProcStat("ikke en stat-linje")).toBeUndefined();
    expect(parseProcStat("4242 (kort) S 1")).toBeUndefined();
  });

  // 20 felt etter comm: state, ppid, pgrp, 16 fyllfelt og starttid (felt 22). Færre er en avkuttet linje.
  const STAT_REST = ["S", "1", "4242", ...Array.from({ length: 16 }, () => "0"), "98765"];

  it("parseProcStat krever nøyaktig de feltene starttiden ligger i: 20 felt etter comm går, 19 gjør ikke", () => {
    expect(parseProcStat(`4242 (node) ${STAT_REST.join(" ")}`)).toEqual({ pid: 4242, ppid: 1, pgrp: 4242, state: "S", start: "98765" });
    expect(parseProcStat(`4242 (node) ${STAT_REST.slice(0, 19).join(" ")}`), "19 felt: starttiden mangler").toBeUndefined();
  });

  it.each([
    ["pid mangler (linjen begynner på «(»: Number('') er 0, og 0 er ikke en prosess)", `(node) ${STAT_REST.join(" ")}`],
    ["pid er ikke et tall", `abc (node) ${STAT_REST.join(" ")}`],
    ["pid er negativ", `-5 (node) ${STAT_REST.join(" ")}`],
    ["pid er et desimaltall", `4.5 (node) ${STAT_REST.join(" ")}`],
    ["bare en «)» uten «(»", `4242 node) ${STAT_REST.join(" ")}`],
    // Uten lukkende «)» ville resten av linjen blitt lest som felt (første ord «5(x» som state): ppid og pgrp er tall her, så kun lukketesten stopper den.
    ["en «(» uten lukkende «)»", `5(x ${["1", "5", ...Array.from({ length: 17 }, () => "0"), "98765"].join(" ")}`],
    ["ppid er ikke et heltall", `4242 (node) ${["S", "x", ...STAT_REST.slice(2)].join(" ")}`],
    ["pgrp er ikke et heltall", `4242 (node) ${["S", "1", "y", ...STAT_REST.slice(3)].join(" ")}`],
    ["starttid er ikke bare sifre", `4242 (node) ${[...STAT_REST.slice(0, 19), "98x65"].join(" ")}`],
    ["starttid er negativ", `4242 (node) ${[...STAT_REST.slice(0, 19), "-1"].join(" ")}`],
    ["tom linje", ""],
    ["bare tomme parenteser", "()"]
  ])("parseProcStat avviser en korrupt linje: %s", (_why, text) => {
    expect(parseProcStat(text)).toBeUndefined();
  });

  it("readProc leser en levende prosess (egen pid) og gir undefined for et nummer som ikke finnes", () => {
    expect(procAvailable()).toBe(true);
    const self = readProc(process.pid);
    expect(self?.pid).toBe(process.pid);
    expect(self?.start).toMatch(/^\d+$/);
    expect(readProc(2 ** 22 + 12345)).toBeUndefined();
  });

  it("cmdlineOf gir argumentene til en levende prosess og undefined for et nummer som ikke finnes", () => {
    const child = decoy(["-D", "/tmp/finnes-ikke"]);
    const args = cmdlineOf(child.pid as number);
    expect(args).toContain("/tmp/finnes-ikke");
    expect(args).toContain("-D");
    expect(cmdlineOf(2 ** 22 + 12345)).toBeUndefined();
  });
});

describe("pid-eierskap: signaler kun en gruppe som fortsatt er vår", () => {
  it("riktig starttid: gruppen er vår, signalet treffer, og etterpå er den ikke lenger levende", async () => {
    const child = decoy();
    const ref = registerGroup(child.pid as number);
    expect(ref.start).toBe(readProc(child.pid as number)?.start);
    expect(ownedGroupAlive(ref)).toBe(true);
    expect(signalOwnedGroup(ref, "SIGKILL")).toBe(true);
    await gone(child.pid as number);
    await until("not_alive", () => (ownedGroupAlive(ref) ? undefined : true), 10_000, 25);
    expect(signalOwnedGroup(ref, "SIGKILL"), "signal til en gruppe som er borte").toBe(false);
  });

  it("feil starttid (en fremmed prosess har overtatt nummeret): gruppen er IKKE vår, signalet sendes ikke og prosessen lever videre", async () => {
    const child = decoy();
    const pid = child.pid as number;
    const foreign = { pid, start: "1" };
    expect(ownedGroupAlive(foreign)).toBe(false);
    expect(signalOwnedGroup(foreign, "SIGKILL")).toBe(false);
    expect(signalOwnedGroup(foreign, "SIGTERM")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pidAlive(pid), "signalet traff en prosess som ikke er vår").toBe(true);
    expect(signalOwnedGroup(registerGroup(pid), "SIGKILL")).toBe(true);
    await gone(pid);
  });

  it("lederen er borte (høstet) men et medlem lever: gruppen er fortsatt vår, og signalet tar medlemmet", async () => {
    const leader = spawn(process.execPath, ["-e", "const { spawn } = require('node:child_process'); const m = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' }); m.unref(); console.log('MEMBER ' + m.pid); setTimeout(() => process.exit(0), 300);"], { stdio: ["ignore", "pipe", "ignore"], detached: true, cwd: dir });
    decoys.push(leader);
    const ref = registerGroup(leader.pid as number);
    let out = "";
    leader.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    const memberPid = (): number | undefined => {
      const match = /MEMBER (\d+)/.exec(out);
      return match === null ? undefined : Number(match[1]);
    };
    const member = await until("member_pid", memberPid, 20_000, 25);
    await new Promise<void>((done) => leader.once("exit", () => done()));
    expect(readProc(leader.pid as number), "lederen er høstet og borte").toBeUndefined();
    expect(pidAlive(member)).toBe(true);
    expect(liveGroupMembers(leader.pid as number).map((entry) => entry.pid)).toEqual([member]);
    expect(ownedGroupAlive(ref)).toBe(true);
    // Uten registrert starttid (ingen /proc-bevis) gjelder signal 0 mot HELE gruppen: et medlem holder gruppen i live selv om lederen er borte.
    expect(ownedGroupAlive({ pid: leader.pid as number, start: undefined })).toBe(true);
    expect(signalOwnedGroup(ref, "SIGKILL")).toBe(true);
    await gone(member);
    await until("not_alive", () => (ownedGroupAlive(ref) ? undefined : true), 10_000, 25);
  });

  it("uten registrert starttid (lederen var allerede borte ved registrering) gjelder kun signal 0 mot gruppen", async () => {
    const child = decoy();
    const pid = child.pid as number;
    expect(ownedGroupAlive({ pid, start: undefined })).toBe(true);
    expect(signalOwnedGroup({ pid, start: undefined }, "SIGKILL")).toBe(true);
    await gone(pid);
    expect(ownedGroupAlive({ pid, start: undefined })).toBe(false);
  });

  it("registerGroup for et nummer som ikke finnes gir en referanse uten starttid", () => {
    expect(registerGroup(2 ** 22 + 12345)).toEqual({ pid: 2 ** 22 + 12345, start: undefined });
  });

  it("en zombie-leder (død, men ikke høstet) uten levende medlemmer er ingen levende gruppe, og signalet sendes ikke", async () => {
    // En mellomprosess (ikke testløperen) eier lederen og blokkerer hendelsesløkken sin, så ingen høster lederen når den avslutter: den blir stående som zombie.
    const code = [
      "const { spawn } = require('node:child_process');",
      "const leader = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 500)'], { detached: true, stdio: 'ignore' });",
      "require('node:fs').writeSync(1, 'LEADER ' + leader.pid + '\\n');",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);"
    ].join(" ");
    const parent = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"], cwd: dir });
    let out = "";
    parent.stdout?.on("data", (d: Buffer) => (out += d.toString("utf8")));
    try {
      const leader = await until("leader_pid", () => (/LEADER (\d+)/.exec(out) === null ? undefined : Number(/LEADER (\d+)/.exec(out)?.[1])), 20_000, 25);
      const ref = registerGroup(leader);
      expect(ref.start, "starttiden er registrert (lederen lever, eller er allerede en zombie)").toMatch(/^\d+$/);
      await until("leader_zombie", () => (readProc(leader)?.state === "Z" ? true : undefined), 20_000, 25);
      expect(readProc(leader)?.start, "samme prosess: starttiden er uendret").toBe(ref.start);
      expect(liveGroupMembers(leader), "ingen andre i gruppen").toEqual([]);
      expect(ownedGroupAlive(ref), "en zombie-leder uten medlemmer er ikke levende").toBe(false);
      expect(signalOwnedGroup(ref, "SIGKILL"), "ingen signal til en død gruppe").toBe(false);
    } finally {
      parent.kill("SIGKILL");
    }
  }, 60_000);

  it("signalOwnedGroup sender signalet til hele gruppen (minus pid) og melder false når kjernen avviser det", async () => {
    const child = decoy();
    const pid = child.pid as number;
    const ref = registerGroup(pid);
    const real = process.kill.bind(process);
    const calls: [number, string | number | undefined][] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: string | number) => {
      calls.push([target, signal]);
      if (signal === "SIGTERM") throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      return real(target, signal);
    }) as typeof process.kill);
    try {
      expect(signalOwnedGroup(ref, "SIGTERM"), "kjernen avviste signalet").toBe(false);
      expect(calls).toContainEqual([-pid, "SIGTERM"]);
      expect(pidAlive(pid)).toBe(true);
      expect(signalOwnedGroup(ref, "SIGKILL")).toBe(true);
      expect(calls).toContainEqual([-pid, "SIGKILL"]);
    } finally {
      spy.mockRestore();
    }
    await gone(pid);
  });
});

describe("isLoopbackRow: kun loopback er loopback (0.0.0.0 og :: er det ikke)", () => {
  const v6 = (tail: string): string => tail.padStart(32, "0");
  it.each([
    [4, "127.0.0.1", true],
    [4, "127.255.255.254", true],
    [4, "10.127.0.1", false],
    [4, "0.0.0.0", false],
    [4, "128.0.0.1", false],
    [4, "192.0.2.1", false],
    [6, v6("1"), true],
    [6, v6("ffff7f000001"), true],
    [6, v6("ffff7f123456"), true],
    [6, v6("0"), false],
    [6, v6("2"), false],
    [6, v6("ffff0a000001"), false],
    [6, v6("ffff7e000001"), false],
    [6, "20010db8000000000000000000000001", false]
  ] as const)("v%i %s er loopback: %s", (family, address, expected) => {
    expect(isLoopbackRow({ family, address })).toBe(expected);
  });
});

describe("tcp-tabellene: /proc/net/tcp(6) leses som kjernen skriver dem", () => {
  const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  const row = (local: string, state: string, inode: string): string => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;

  it("v4: adressen står i vertens byte-rekkefølge (0100007F = 127.0.0.1), porten er hex og tilstanden får store bokstaver", () => {
    expect(parseTcpTable(`${HEADER}\n${row("0100007F:1F90", "0a", "12345")}\n`, 4)).toEqual([{ family: 4, address: "127.0.0.1", port: 8080, state: "0A", inode: "12345" }]);
    expect(parseTcpTable(`${HEADER}\n${row("0200A8C0:0050", "01", "777")}\n`, 4)).toEqual([{ family: 4, address: "192.168.0.2", port: 80, state: "01", inode: "777" }]);
  });

  it("v6: fire ord à fire byte i vertens rekkefølge blir 32 heksesiffer i nettverksrekkefølge (::1 og IPv4-mappet 127.0.0.1)", () => {
    const text = [HEADER, row("00000000000000000000000001000000:0050", "0A", "1"), row("0000000000000000FFFF00000100007F:0051", "0A", "2")].join("\n");
    expect(parseTcpTable(text, 6)).toEqual([
      { family: 6, address: "0".repeat(31) + "1", port: 80, state: "0A", inode: "1" },
      { family: 6, address: "0".repeat(20) + "ffff7f000001", port: 81, state: "0A", inode: "2" }
    ]);
  });

  it("første linje er alltid overskriften, og tomme linjer, rader med 9 av 10 kolonner og rader uten adresse:port hoppes over; en rad med nøyaktig 10 kolonner tas med", () => {
    const tenColumns = "   1: 0100007F:0050 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000 0 777";
    const nineColumns = "   2: 0100007F:0051 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000 0";
    const noPort = "   3: nocolon 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 888";
    expect(parseTcpTable("", 4)).toEqual([]);
    expect(parseTcpTable(row("0100007F:1F90", "0A", "5"), 4), "første linje er overskriften, også når den ser ut som en rad").toEqual([]);
    expect(parseTcpTable([HEADER, "", nineColumns, noPort, tenColumns, ""].join("\n"), 4)).toEqual([{ family: 4, address: "127.0.0.1", port: 80, state: "01", inode: "777" }]);
  });
});

describe("sokler per prosess: kun denne prosessens sokler, kun lyttende i listenersOf", () => {
  const servers: Server[] = [];
  const clients: Socket[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.destroy();
    for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  });

  it("en lyttende og en tilkoblet sokkel på loopback står begge i tcpSocketsOf, kun den lyttende i listenersOf, og en prosess uten sokler gir tomt", async () => {
    const server = createServer((socket) => socket.resume());
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const client = connect(port, "127.0.0.1");
    clients.push(client);
    await new Promise<void>((done) => client.once("connect", () => done()));
    const own = tcpSocketsOf(process.pid);
    expect(own.filter((r) => r.port === port && r.state === "0A").map((r) => r.address)).toEqual(["127.0.0.1"]);
    expect(own.some((r) => r.state === "01" && r.port === port), "den aksepterte siden av forbindelsen").toBe(true);
    expect(own.every((r) => socketInodesOf(process.pid).has(r.inode))).toBe(true);
    const listening = listenersOf(process.pid);
    expect(listening.filter((r) => r.port === port)).toHaveLength(1);
    expect(listening.every((r) => r.state === "0A")).toBe(true);
    expect(listening.length).toBeLessThan(own.length);
    expect(tcpSocketsOf(decoy().pid as number), "en prosess uten sokler har ingen rader").toEqual([]);
    expect(socketInodesOf(2 ** 22 + 12345).size, "et nummer som ikke finnes").toBe(0);
  });
});

describe("killPostmasterOf: nødstopp av en Postgres som kjører mot nettopp denne mappen", () => {
  const writePid = (pid: number | string) => writeFile(join(dir, "postmaster.pid"), `${String(pid)}\n/some/dir\n1700000000\n5432\n`);

  it("en prosess som kjører mot datamappen (-D <mappe>) får SIGQUIT og dør", async () => {
    const child = decoy(["-D", dir]);
    await writePid(child.pid as number);
    expect(killPostmasterOf(dir)).toBe("signalled");
    await gone(child.pid as number);
  });

  it("en prosess uten datamappen i kommandolinjen (gjenbrukt pid) røres ikke: not_ours, og den lever videre", async () => {
    const child = decoy(["-D", "/en/annen/mappe"]);
    await writePid(child.pid as number);
    expect(killPostmasterOf(dir)).toBe("not_ours");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pidAlive(child.pid as number)).toBe(true);
  });

  it("manglende fil, søppel i filen og et nummer som ikke lever gir not_running (aldri et unntak)", async () => {
    const empty = await mkdtemp(join(dir, "empty-"));
    expect(killPostmasterOf(empty)).toBe("not_running");
    await writeFile(join(empty, "postmaster.pid"), "ikke-et-tall\n");
    expect(killPostmasterOf(empty)).toBe("not_running");
    await writeFile(join(empty, "postmaster.pid"), `${String(2 ** 22 + 12345)}\n`);
    expect(killPostmasterOf(empty)).toBe("not_running");
    await writeFile(join(empty, "postmaster.pid"), "1\n");
    expect(killPostmasterOf(empty), "pid 1 røres aldri").toBe("not_running");
  });
});
