import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cmdlineOf, killPostmasterOf, liveGroupMembers, ownedGroupAlive, parseProcStat, procAvailable, readProc, registerGroup, signalOwnedGroup } from "../../src/proc-table.ts";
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
