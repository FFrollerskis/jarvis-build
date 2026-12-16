import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-H3 fiksrunde 1 (review A-M1, D1): EKTE prosess og EKTE signaler. Før fiksen hadde policy-journalen og worker-registeret hver sin SIGTERM-lytter, og den RASKESTE av dem sendte signalet på nytt (`process.kill`) mens den
 * andre fortsatt skrev: journalen mistet køen hvis registeret var raskest, og registeret ble stående som `running` hvis journalen var raskest. Her kjører de to EKTE installatørene i en ekte barneprosess
 * (`support/wph3-sigterm-child.ts`) med falske, tidsbestemte sink/handle, slik at rekkefølgen er deterministisk og uavhengig av en database.
 */
const CHILD = resolve(dirname(fileURLToPath(import.meta.url)), "support", "wph3-sigterm-child.ts");

interface Event { at: number; name: string }
interface Run { events: Event[]; names: string[]; code: number | null; signal: NodeJS.Signals | null; stdout: string }

async function run(mode: "both" | "audit" | "registry", auditMs: number, registryMs: number, send: NodeJS.Signals[] = ["SIGTERM"], gapMs = 0): Promise<Run> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-sigterm-"));
  const out = join(dir, "events.log");
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", CHILD, out, String(auditMs), String(registryMs), mode], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (b: Buffer) => { stderr += b.toString(); });
  const ready = new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error(`barneprosessen ble ikke klar:\n${stderr.slice(-1500)}`)); }, 40_000);
    child.stdout?.on("data", (b: Buffer) => {
      stdout += b.toString();
      if (stdout.includes("ready")) { clearTimeout(timer); ok(); }
    });
    child.once("exit", () => { clearTimeout(timer); fail(new Error(`barneprosessen avsluttet før klar:\n${stderr.slice(-1500)}`)); });
  });
  await ready;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) => {
    const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.once("exit", (code, signal) => { clearTimeout(killer); ok({ code, signal }); });
  });
  for (const [i, signal] of send.entries()) {
    if (i > 0) await new Promise((resolveTimer) => setTimeout(resolveTimer, gapMs));
    child.kill(signal);
  }
  const { code, signal } = await exited;
  const text = await readFile(out, "utf8").catch(() => "");
  const events = text.split("\n").filter((l) => l !== "").map((line) => {
    const space = line.indexOf(" ");
    return { at: Number(line.slice(0, space)), name: line.slice(space + 1) };
  });
  return { events, names: events.map((e) => e.name), code, signal, stdout };
}

const at = (r: Run, name: string): number => {
  const hit = r.events.find((e) => e.name === name);
  if (hit === undefined) throw new Error(`mangler hendelsen ${name}: ${r.names.join(",")}`);
  return hit.at;
};
const kills = (r: Run): string[] => r.names.filter((n) => n.startsWith("kill:"));

describe("A-M1: to nedstengingsinstallatører i samme prosess dreper ikke hverandre (ekte prosess, ekte SIGTERM)", () => {
  it("journalen er TREG (400 ms) og registeret RASKT (5 ms): journalen skrives ferdig FØR signalet sendes på nytt - nøyaktig ÉN gang", async () => {
    const r = await run("both", 400, 5);
    expect(r.names).toEqual(expect.arrayContaining(["audit_drain_done", "audit_close", "registry_stop_done"]));
    expect(kills(r)).toEqual(["kill:SIGTERM"]);
    expect(at(r, "kill:SIGTERM")).toBeGreaterThanOrEqual(Math.max(at(r, "audit_drain_done"), at(r, "registry_stop_done"), at(r, "audit_close")));
    expect(r.signal).toBe("SIGTERM"); // standard avslutning etter at signalet er sendt på nytt (uendret exit-status)
  }, 90_000);

  it("registeret er TREGT (400 ms) og journalen RASK (5 ms): det siste slaget (stopping) skrives ferdig FØR signalet sendes på nytt - nøyaktig ÉN gang", async () => {
    const r = await run("both", 5, 400);
    expect(r.names).toEqual(expect.arrayContaining(["audit_drain_done", "audit_close", "registry_stop_done"]));
    expect(kills(r)).toEqual(["kill:SIGTERM"]);
    expect(at(r, "kill:SIGTERM")).toBeGreaterThanOrEqual(Math.max(at(r, "audit_drain_done"), at(r, "registry_stop_done"), at(r, "audit_close")));
    expect(r.signal).toBe("SIGTERM");
  }, 90_000);

  it("SIGINT gir det samme (ett signal på nytt, med SIGINT, etter at begge er ferdige)", async () => {
    const r = await run("both", 300, 20, ["SIGINT"]);
    expect(kills(r)).toEqual(["kill:SIGINT"]);
    expect(r.names).toEqual(expect.arrayContaining(["audit_drain_done", "registry_stop_done"]));
    expect(r.signal).toBe("SIGINT");
  }, 90_000);

  it("begge drain-ene starter straks (samtidig, ikke etter hverandre): total ventetid er den langsomste, ikke summen", async () => {
    const r = await run("both", 500, 500);
    const started = Math.abs(at(r, "audit_drain_start:3000") - at(r, "registry_stop_start"));
    expect(started).toBeLessThan(200);
    expect(at(r, "kill:SIGTERM") - Math.min(at(r, "audit_drain_start:3000"), at(r, "registry_stop_start"))).toBeLessThan(950);
  }, 90_000);

  it("kun journalen (registeret AV): oppførselen er uendret fra main - utskriving, close, så ÉTT signal på nytt, og standard avslutning", async () => {
    const r = await run("audit", 50, 0);
    expect(r.names).toEqual(["audit_drain_start:3000", "audit_drain_done", "audit_close", "kill:SIGTERM"]);
    expect(r.signal).toBe("SIGTERM");
  }, 90_000);

  it("kun registeret (journalen AV): siste slag, så ÉTT signal på nytt", async () => {
    const r = await run("registry", 0, 50);
    expect(r.names).toEqual(["registry_stop_start", "registry_stop_done", "kill:SIGTERM"]);
    expect(r.signal).toBe("SIGTERM");
  }, 90_000);

  it("et ANDRE signal mens nedstengingen pågår gir standardhandlingen (umiddelbar avslutning) - lytterne er fjernet ved det første, som før", async () => {
    const r = await run("both", 3_000, 3_000, ["SIGTERM", "SIGTERM"], 400);
    expect(r.signal).toBe("SIGTERM");
    expect(r.names).not.toContain("audit_drain_done");
    expect(kills(r)).toEqual([]); // avsluttet av det andre signalet, ikke av en ny sending
  }, 90_000);
});
