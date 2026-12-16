import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Linux-/proc-lesere brukt av harnessen og flytene: prosesstabellen (hvem som lever i en prosessgruppe), pid-eierskap (pid-gjenbruk) og
 * lyttende/tilkoblede sokler per prosess. Alt leses fra kjernen, aldri fra det prosessene selv melder. Uten /proc (ikke-Linux) faller
 * eierskapssjekken tilbake til signal 0, og flyttestene som trenger tabellene hopper ikke over noe stille: de feiler med `proc_unavailable`.
 */

/** Argumentene en prosess ble startet med (`/proc/<pid>/cmdline`), eller undefined når prosessen ikke finnes (eller /proc mangler). */
export function cmdlineOf(pid: number): string[] | undefined {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0").filter((arg) => arg !== "");
  } catch {
    return undefined;
  }
}

/**
 * Synkron nødstopp av en Postgres harnessen eier: leser `postmaster.pid` i datamappen, sjekker at prosessen faktisk kjører mot NETTOPP denne
 * mappen (et gjenbrukt pid-nummer til en fremmed prosess røres aldri) og sender SIGQUIT (umiddelbar nedstengning: postmasteren tar med barna).
 * Brukes kun når testløperen avsluttes uten sin vanlige opprydding (signal eller krasj); normal stopp går via `SystemDb.stop()`.
 */
export function killPostmasterOf(dataDir: string): "signalled" | "not_running" | "not_ours" {
  let first: string;
  try {
    first = readFileSync(join(dataDir, "postmaster.pid"), "utf8").split("\n")[0] ?? "";
  } catch {
    return "not_running";
  }
  const pid = Number(first.trim());
  if (!Number.isInteger(pid) || pid <= 1) return "not_running";
  const args = cmdlineOf(pid);
  if (args === undefined) return "not_running";
  if (!args.some((arg) => arg === dataDir || arg === `-D${dataDir}`)) return "not_ours";
  try {
    process.kill(pid, "SIGQUIT");
    return "signalled";
  } catch {
    return "not_running";
  }
}

export interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly pgrp: number;
  /** Tilstandsbokstav (`R`, `S`, `Z` = zombie, ...). */
  readonly state: string;
  /** Starttid (klokketikk siden boot): (pid, start) identifiserer en prosess entydig selv om pid-en gjenbrukes. */
  readonly start: string;
}

export function procAvailable(): boolean {
  return existsSync("/proc/self/stat");
}

/** Parser `/proc/<pid>/stat`: `pid (comm) S ppid pgrp ...`; comm kan inneholde mellomrom og parenteser, så det klippes etter siste `)`. */
export function parseProcStat(text: string): ProcEntry | undefined {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  // Pid-feltet er kun sifre: en tom eller ikke-numerisk start (`Number("")` er 0) er en korrupt linje, ikke prosess 0.
  const pidText = text.slice(0, open).trim();
  const rest = text.slice(close + 1).trim().split(/\s+/);
  // rest[0] = felt 3 (state), rest[1] = ppid, rest[2] = pgrp, rest[19] = felt 22 (starttime)
  if (!/^\d+$/.test(pidText) || rest.length < 20) return undefined;
  const pid = Number(pidText);
  const state = rest[0] as string;
  const ppid = Number(rest[1]);
  const pgrp = Number(rest[2]);
  const start = rest[19] as string;
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !/^\d+$/.test(start)) return undefined;
  return { pid, ppid, pgrp, state, start };
}

export function readProc(pid: number): ProcEntry | undefined {
  try {
    return parseProcStat(readFileSync(`/proc/${String(pid)}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

export function scanProcs(): ProcEntry[] {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  const out: ProcEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const entry = readProc(Number(name));
    if (entry !== undefined) out.push(entry);
  }
  return out;
}

/** Levende (ikke-zombie) medlemmer av prosessgruppen `pgid`, lederen inkludert. */
export function liveGroupMembers(pgid: number): ProcEntry[] {
  return scanProcs().filter((entry) => entry.pgrp === pgid && entry.state !== "Z");
}

/** En prosessgruppe harnessen har startet: leder-pid (= gruppe-id) og starttiden lederen hadde da den ble registrert. */
export interface GroupRef {
  readonly pid: number;
  /** undefined = /proc finnes ikke (eller lederen var allerede borte ved registrering): da gjelder kun signal 0 mot gruppen. */
  readonly start: string | undefined;
}

export function registerGroup(pid: number): GroupRef {
  return { pid, start: readProc(pid)?.start };
}

function plainGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * true så lenge gruppen VI startet lever. pid-gjenbruk: er lederen borte, kan nummeret være gitt til en fremmed prosess; da må lederens
 * starttid være lik den registrerte, ellers er gruppen ikke vår og vi hverken leser den som levende eller signalerer den. Er lederen borte
 * men medlemmer gjenstår, er gruppen vår (kjernen gjenbruker ikke et gruppenummer så lenge noen i gruppen lever). Zombier teller ikke.
 */
export function ownedGroupAlive(ref: GroupRef): boolean {
  if (ref.start === undefined || !procAvailable()) return plainGroupAlive(ref.pid);
  const leader = readProc(ref.pid);
  if (leader !== undefined) {
    if (leader.start !== ref.start) return false;
    if (leader.state !== "Z") return true;
  }
  return liveGroupMembers(ref.pid).length > 0;
}

/** Signalerer gruppen kun hvis den fortsatt er vår. Returnerer true når signalet ble sendt. */
export function signalOwnedGroup(ref: GroupRef, signal: NodeJS.Signals): boolean {
  if (!ownedGroupAlive(ref)) return false;
  try {
    process.kill(-ref.pid, signal);
    return true;
  } catch {
    return false;
  }
}

// ---- sokler ----------------------------------------------------------------------------------------------------------------------

export interface TcpRow {
  readonly family: 4 | 6;
  /** IPv4: punktnotasjon. IPv6: 32 heksesiffer i nettverksrekkefølge (`0000...0001` = ::1). */
  readonly address: string;
  readonly port: number;
  /** Kjernens tilstandskode i hex: `0A` = LISTEN, `01` = ESTABLISHED. */
  readonly state: string;
  readonly inode: string;
}

function wordToNetworkOrder(word: string): string {
  // /proc skriver hvert 32-bits ord i vertens (little-endian) byte-rekkefølge: snu bytene.
  return (word.match(/../g) ?? []).reverse().join("");
}

function decodeAddress(hex: string, family: 4 | 6): string {
  if (family === 4) return (wordToNetworkOrder(hex).match(/../g) ?? []).map((byte) => String(parseInt(byte, 16))).join(".");
  return (hex.match(/.{8}/g) ?? []).map(wordToNetworkOrder).join("").toLowerCase();
}

/** Lokal adresse er loopback (127.0.0.0/8, ::1 eller en IPv4-mappet 127.x). `0.0.0.0` og `::` er IKKE loopback. */
export function isLoopbackRow(row: Pick<TcpRow, "family" | "address">): boolean {
  if (row.family === 4) return row.address.startsWith("127.");
  return /^0{31}1$/.test(row.address) || /^0{16}0000ffff7f/.test(row.address);
}

export function describeRow(row: TcpRow): string {
  return `${row.family === 4 ? row.address : `[v6:${row.address}]`}:${String(row.port)} state=${row.state}`;
}

/** Parser teksten i `/proc/net/tcp` (family 4) eller `/proc/net/tcp6` (family 6): første linje er overskriften; rader med for få kolonner eller uten adresse:port hoppes over. */
export function parseTcpTable(text: string, family: 4 | 6): TcpRow[] {
  const rows: TcpRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const [addrHex, portHex] = (cols[1] as string).split(":");
    if (addrHex === undefined || portHex === undefined) continue;
    rows.push({ family, address: decodeAddress(addrHex, family), port: parseInt(portHex, 16), state: (cols[3] as string).toUpperCase(), inode: cols[9] as string });
  }
  return rows;
}

export function tcpTable(): TcpRow[] {
  const rows: TcpRow[] = [];
  for (const [file, family] of [["/proc/net/tcp", 4], ["/proc/net/tcp6", 6]] as const) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    rows.push(...parseTcpTable(text, family));
  }
  return rows;
}

/** Sokkel-inoder (`socket:[n]`) prosessen har åpne. */
export function socketInodesOf(pid: number): Set<string> {
  const inodes = new Set<string>();
  let fds: string[];
  try {
    fds = readdirSync(`/proc/${String(pid)}/fd`);
  } catch {
    return inodes;
  }
  for (const fd of fds) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${String(pid)}/fd/${fd}`));
      if (match !== null) inodes.add(match[1] as string);
    } catch {
      // lukket mens vi leste
    }
  }
  return inodes;
}

/** Alle TCP-sokler (lyttende og tilkoblede) som tilhører prosessen. */
export function tcpSocketsOf(pid: number): TcpRow[] {
  const inodes = socketInodesOf(pid);
  return tcpTable().filter((row) => inodes.has(row.inode));
}

/** Kun lyttende sokler (LISTEN). */
export function listenersOf(pid: number): TcpRow[] {
  return tcpSocketsOf(pid).filter((row) => row.state === "0A");
}
