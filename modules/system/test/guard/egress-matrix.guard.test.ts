import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../src/paths.ts";
import { ProcessManager, REQUIRED_PRELOAD_HOOKS, type ManagedProcess } from "../../src/process-manager.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";
import type { EgressEvent } from "../../src/world/vendor.ts";
import { registerAllVendors } from "../../src/world/vendors/index.ts";

/**
 * L4 per vektor: hver rad i `support/egress-vectors.mjs` kjøres under den EKTE preloaden i en EKTE ManagedProcess. En «blocked»-rad må (1) avvises med
 * ESYSEGRESS og (2) etterlate en loggført hendelse som matcher raden; «connected»/«passes»-rader må slippe gjennom uten noen hendelse. Totalen
 * avstemmes mot loggfilen (ingen uforklarte hendelser) og mot IPC-kanalen (to uavhengige kanaler). Alle mål er RFC 5737-adresser og `.invalid`-navn.
 */
type Kind = "blocked" | "connected" | "passes" | "rewritten" | "sweep";
interface VectorRow {
  readonly id: string;
  readonly name: string;
  readonly kind: Kind;
  readonly expect?: Readonly<Record<string, string>>;
  /** Biblioteket kaster bort årsaken: feilen kan ikke kjennes igjen, men hendelsen er loggført og forbindelsen lykkes ikke. */
  readonly opaque?: boolean;
}
interface RowResult {
  readonly id: string;
  readonly outcome: "blocked" | "succeeded" | "failed_other";
  readonly code?: string;
  readonly detail: string;
  readonly events: readonly Record<string, unknown>[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SUPPORT = resolve(HERE, "..", "support");
const { VECTORS } = (await import(pathToFileURL(join(SUPPORT, "egress-vectors.mjs")).href)) as { VECTORS: readonly VectorRow[] };

let tmp: string;
let world: FakeWorld;
let procs: ProcessManager;
let probe: ManagedProcess;
let results: Map<string, RowResult>;
let ipcCountBeforeCollect = 0;
let fileEvents: readonly EgressEvent[] = [];

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "jarvis-sys-guard-matrix-"));
  world = await FakeWorld.start();
  registerAllVendors(world);
  procs = new ProcessManager(world, join(tmp, "logs"));
  probe = procs.create({
    name: "matrix",
    service: "api",
    entry: "egress-matrix-probe.mjs",
    entryPath: join(SUPPORT, "egress-matrix-probe.mjs"),
    args: [join(REPO_ROOT, "apps", "voice-gateway", "package.json"), join(REPO_ROOT, "modules", "system", "package.json"), tmp, join(SUPPORT, "worker-matrix-file.mjs")],
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmp },
    cwd: tmp
  });
  await probe.start();
  const exit = await probe.waitForExit(300_000);
  expect(exit.code, probe.tail()).toBe(0);
  const line = /MATRIX_RESULT (\[.*\])/.exec(probe.output());
  expect(line, probe.tail()).not.toBeNull();
  results = new Map((JSON.parse((line as RegExpExecArray)[1] as string) as RowResult[]).map((r) => [r.id, r]));
  // IPC-kanalen alene (FØR loggfilen leses og flettes inn): hendelser fra hovedtråden kommer hit, worker-tråder har ingen IPC.
  await new Promise((done) => setTimeout(done, 300));
  ipcCountBeforeCollect = world.unexpectedEgress().length;
  fileEvents = probe.collectEgress();
  await probe.stop();
}, 360_000);

afterAll(async () => {
  await procs?.stopAll().catch(() => undefined);
  await world?.stop().catch(() => undefined);
  await rm(tmp, { recursive: true, force: true });
}, 60_000);

const matches = (event: Record<string, unknown>, expected: Readonly<Record<string, string>>): boolean => Object.entries(expected).every(([key, value]) => String(event[key]) === value);
const blockedEvents = (events: readonly Record<string, unknown>[]): Record<string, unknown>[] => events.filter((e) => e["type"] === "egress_blocked");
/**
 * Omskrivinger av TCP-lytting (`via: "listen"`). En loopback-/unix-lytting skal aldri skrives om. UDP (`via: "dgram"`) er ikke med: en usbundet socket
 * som sender binder seg selv, og den bindingen skrives om til loopback uten at raden ba om en lytting.
 */
const rewrittenEvents = (events: readonly Record<string, unknown>[]): Record<string, unknown>[] => events.filter((e) => e["type"] === "listen_rewritten" && e["via"] === "listen");

describe("egress-matrisen (L4): hver vektor er BLOKKERT og LOGGET, loopback slipper gjennom", () => {
  it("tabellen er ikke tom og har unike id-er", () => {
    expect(VECTORS.length).toBeGreaterThanOrEqual(100);
    expect(new Set(VECTORS.map((v) => v.id)).size).toBe(VECTORS.length);
    for (const v of VECTORS) expect(results.has(v.id), `proben ga ikke svar for ${v.id}`).toBe(true);
  });

  it.each(VECTORS.map((v) => [`${v.id} ${v.name} (${v.kind})`, v] as const))("%s", (_label, v) => {
    const r = results.get(v.id) as RowResult;
    const detail = JSON.stringify(r);
    if (v.kind === "blocked") {
      if (v.opaque === true) {
        expect(r.outcome, detail).not.toBe("succeeded");
      } else {
        expect(r.outcome, detail).toBe("blocked");
        // dns-feil ligner et vanlig oppslagssvar (ENOTFOUND, melding `sys_egress_blocked:dns:<navn>`); alt annet har preloadens egen kode.
        expect(r.code, detail).toBe(v.expect?.["via"] === "dns" ? "ENOTFOUND" : "ESYSEGRESS");
      }
      const hits = blockedEvents(r.events).filter((e) => matches(e, v.expect ?? {}));
      expect(hits.length, `ingen loggført egress_blocked som matcher ${JSON.stringify(v.expect)}: ${detail}`).toBeGreaterThan(0);
      // Hver blokkert hendelse har sekvens, tid og prosessnavn (sporbarhet), og er aldri merket som selvtest-probe.
      for (const e of hits) {
        expect(typeof e["seq"]).toBe("number");
        expect(typeof e["ts"]).toBe("number");
        expect(String(e["proc"])).toMatch(/^matrix@1/);
        expect(e["probe"]).toBeUndefined();
      }
    } else if (v.kind === "connected") {
      expect(r.outcome, detail).toBe("succeeded");
      expect(blockedEvents(r.events), detail).toEqual([]);
      // En lytting som slippes gjennom (loopback, unix-sokkel) er ikke omskrevet: ingen `listen_rewritten` for den.
      expect(rewrittenEvents(r.events), detail).toEqual([]);
    } else if (v.kind === "passes") {
      expect(r.outcome, detail).not.toBe("blocked");
      expect(blockedEvents(r.events), detail).toEqual([]);
      expect(rewrittenEvents(r.events), detail).toEqual([]);
    } else if (v.kind === "rewritten") {
      expect(r.outcome, detail).toBe("succeeded");
      expect(r.detail, detail).toBe("listening:127.0.0.1");
      expect(r.events.filter((e) => e["type"] === "listen_rewritten").some((e) => matches(e, v.expect ?? {})), detail).toBe(true);
      expect(blockedEvents(r.events), detail).toEqual([]);
    } else {
      const sweep = JSON.parse(r.detail) as { fn: string; blocked: boolean }[];
      expect(sweep.length).toBeGreaterThanOrEqual(30);
      expect(sweep.filter((s) => !s.blocked).map((s) => s.fn), detail).toEqual([]);
      expect(blockedEvents(r.events).length).toBeGreaterThanOrEqual(sweep.length);
    }
  });

  it("hver hook preloaden må melde i håndtrykket har minst én blokkert rad (tabellen dekker hele flaten)", () => {
    const viaOfHook: Record<string, string> = { fetch: "fetch", net: "net", unix: "unix", listen: "listen", dns: "dns", dgram: "dgram", spawn: "spawn", worker: "worker", binding: "binding" };
    for (const hook of REQUIRED_PRELOAD_HOOKS) {
      const via = viaOfHook[hook];
      expect(via, `hook ${hook} mangler tilordning til en via-verdi`).toBeDefined();
      expect(VECTORS.some((v) => v.kind === "blocked" && v.expect?.["via"] === via), `ingen blokkert rad for hook ${hook}`).toBe(true);
    }
  });

  it("alle blokkerte hendelser i loggfilen er forklart av en rad (ingen uforklarte, ingen mistet)", () => {
    const fromRows = [...results.values()].flatMap((r) => blockedEvents(r.events));
    const fromFile = fileEvents.filter((e) => e.type === "egress_blocked");
    expect(fromFile.length).toBeGreaterThan(80);
    expect(fromFile.length).toBe(fromRows.length);
    expect(new Set(fromFile.map((e) => `${e.proc}#${e.seq}`)).size, "sekvensnummer må være unike per prosess").toBe(fromFile.length);
  });

  it("IPC-kanalen og loggfilen er to uavhengige kanaler som er enige (kun worker-tråder har ikke IPC)", () => {
    const fromFile = fileEvents.filter((e) => e.type === "egress_blocked");
    const mainThread = fromFile.filter((e) => !String(e.proc).includes("#t"));
    const workerThreads = fromFile.filter((e) => String(e.proc).includes("#t"));
    expect(workerThreads.length, "worker-tråder (W01-W03) skriver kun til loggfilen").toBeGreaterThanOrEqual(3);
    expect(ipcCountBeforeCollect, "IPC alene (før loggfilen ble flettet inn) må ha alle hovedtråd-hendelsene").toBe(mainThread.length);
    expect(world.unexpectedEgress().length, "etter flettingen er også worker-trådene med").toBe(fromFile.length);
    expect(world.unexpectedEgress().every((e) => e.kind === "blocked_egress")).toBe(true);
  });

  it("ingen hemmelighetsliknende token havner i egress-loggen (stier redigeres, query logges aldri)", () => {
    const raw = JSON.stringify(fileEvents);
    expect(raw).not.toContain("QQQQQQQQQQ");
    expect(raw).not.toContain("zzzzzzzzzzzz");
    expect(raw).not.toContain("yyyyyyyy");
    expect(raw).toContain("bot<redacted>");
  });
});
