import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_PRUNE_EVERY_BEATS, WorkerCounters, installPolicyAuditDrain, scanForSecrets, setSecretScanObserver, type WorkerBeat, type WorkerCounterDelta, type WorkerRegistryPort } from "@jarvis/core";
import type { ToolCallRequest, ToolResultMessage } from "@jarvis/provider-adapters";
import { cloudScreenedExecutor, setCloudScreenObserver } from "../src/cloud-tool-screen.ts";
import {
  DISK_PROBE_EVERY_MS, DISK_PROBE_TIMEOUT_MS, WORKER_EXPECTED_ROLES, WORKER_REGISTRY_DRAIN_DEADLINE_MS, WORKER_REGISTRY_ENV, WORKER_REGISTRY_FLAG, WorkerRegistryConfigError, installWorkerRegistryDrain, parseDiskTargets, probeDisks,
  startWorkerRegistry, workerRegistryConfigFromEnv, workerRegistryConfigOrExit, type DiskProbe, type DiskProbeInFlight, type StartWorkerRegistryOptions, type WorkerRegistryConfig, type WorkerRegistryTimers
} from "../src/worker-registry-wiring.ts";

// Hemmelighetslignende fikstur bygges SAMMENSATT ved kjøring (aldri en ferdig nøkkelform i kilden): samme prinsipp som modules/core/test/support/secret-fixtures.ts.
const ALPHABET = "Zx3Qk9Lm2Vb7Nc4Rt8Wy1Hd5Fs6Jg0PaTnXeUiOqAzCvBhEjIkMlSw";
const tok = {
  github: (seed = 0): string => ["gh", "p_"].join("") + Array.from({ length: 36 }, (_, i) => ALPHABET[(i * 7 + seed * 13) % ALPHABET.length]).join("")
};
// En falsk tilkoblingsstreng med passord (kanari for «feilmeldingen lekker aldri ut i loggen») bygges også SAMMENSATT ved kjøring: kilden har aldri en ferdig tilkoblingsstreng med bruker, passord og vert i URL-form (delene settes sammen først under; offentlig repo).
const CANARY_PASSWORD = ["hem", "melig"].join("");
const CANARY_SCHEME = ["post", "gres"].join("");
const CANARY_URL = `${CANARY_SCHEME}://${["bru", "ker"].join("")}:${CANARY_PASSWORD}@${["ve", "rt"].join("")}/db`;
const CANARY_PATTERN = new RegExp(`${CANARY_PASSWORD}|${CANARY_SCHEME}:`);

/**
 * WP-H3: koblingen mellom registeret og prosessene. Ingen database og ingen sanntidsklokke: klokke, tidtakere, disk-probe og registerporten er injisert. Flagget AV gir null konfig (ingenting startes).
 */
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const CONFIG: WorkerRegistryConfig = { intervalMs: 30_000, diskTargets: [{ label: "root", path: "/" }], build: "unknown" };

interface Calls {
  beats: Array<{ tenant: string; beat: WorkerBeat }>;
  counters: Array<{ tenant: string; role: string; deltas: readonly WorkerCounterDelta[] }>;
  /** ALLE forsøk på å skrive tellere, også de som feilet (D7: aldri mer enn ett per slag, og aldri til en annen tenant enn den primære). */
  counterAttempts: string[];
  prunes: string[];
}

function fakeRegistry(opts: { failBeat?: (tenant: string, n: number) => boolean; failCounters?: boolean; hang?: boolean } = {}): { port: WorkerRegistryPort; calls: Calls; release: () => void } {
  const calls: Calls = { beats: [], counters: [], counterAttempts: [], prunes: [] };
  const perTenantBeats = new Map<string, number>();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const port: WorkerRegistryPort = {
    async beat(tenant, beat) {
      calls.beats.push({ tenant, beat });
      if (opts.hang) await gate;
      const n = (perTenantBeats.get(tenant) ?? 0) + 1;
      perTenantBeats.set(tenant, n);
      if (opts.failBeat?.(tenant, n)) throw Object.assign(new Error(`db nede: ${CANARY_URL}`), { code: "ECONNREFUSED" });
      return { beats: n };
    },
    async addCounters(tenant, role, deltas) {
      calls.counterAttempts.push(tenant);
      if (opts.failCounters) throw new Error("teller feilet");
      calls.counters.push({ tenant, role, deltas: deltas.map((d) => ({ ...d })) });
    },
    async prune(tenant) {
      calls.prunes.push(tenant);
      return { workers_removed: 0, measurements_removed: 0 };
    }
  };
  return { port, calls, release };
}

function fakeTimers(): { timers: WorkerRegistryTimers; tick: () => void; cleared: unknown[]; scheduled: Array<{ ms: number }> } {
  let cb: (() => void) | undefined;
  const cleared: unknown[] = [];
  const scheduled: Array<{ ms: number }> = [];
  const handle = { unref: () => handle };
  return {
    timers: { setInterval: (fn, ms) => { cb = fn; scheduled.push({ ms }); return handle; }, clearInterval: (h) => { cleared.push(h); cb = undefined; } },
    tick: () => cb?.(),
    cleared,
    scheduled
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** Én skyskjerm-tilbakeholdelse (et minnetreff med sensitivitet `special` holdes tilbake): utløser skyskjermens observatør nøyaktig én gang (kun antall, aldri innhold). */
async function withholdOneSpecialItem(): Promise<void> {
  await cloudScreenedExecutor({ execute: async () => ({ tool_call_id: "c", tool_name: "search_my_memory", execution_id: "e", success: true, source: "memory.search", at: "2026-10-08T12:00:00.000Z",
    output: [{ memory_item_id: "a", kind: "item", subject: "s", content: "c", type: "semantic", space: "personal", sensitivity: "special" }] }) as ToolResultMessage } as never)
    .execute({ tool_call_id: "c", tool_name: "search_my_memory", arguments: {}, provider: "anthropic", model: "m" } as ToolCallRequest, { tenant_id: "t", idempotency_key: "k" } as never);
}

let clockMs = T0;
const base = (over: Partial<StartWorkerRegistryOptions> & Pick<StartWorkerRegistryOptions, "registry">): StartWorkerRegistryOptions => ({
  role: "worker", workerId: "worker-aaaa0001", tenants: ["t-h3"], config: CONFIG, now: () => new Date(clockMs), startedAt: new Date(T0 - 1_000), probe: async () => ({ free_bytes: 25, total_bytes: 100 }),
  log: () => undefined, ...over
});

afterEach(() => {
  setSecretScanObserver(undefined);
  setCloudScreenObserver(undefined);
  clockMs = T0;
});

describe("konfigurasjon: AV som standard, strengt PÅ, fail closed ved ugyldig verdi", () => {
  it("kun den eksakte verdien `on` slår registeret på (true/1/ON/blank er AV): ingen konfig = ingen timer, ingen skriving", () => {
    for (const v of [undefined, "", "true", "1", "ON", "On", "yes", " on", "on "]) expect(workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: v }), String(v)).toBeNull();
    expect(workerRegistryConfigFromEnv({})).toBeNull();
    // selv med gyldige tilleggsvariabler og en ugyldig verdi: AV kaster aldri
    expect(workerRegistryConfigFromEnv({ [WORKER_REGISTRY_ENV.intervalMs]: "bad", [WORKER_REGISTRY_ENV.diskPaths]: "bad" })).toBeNull();
  });

  it("PÅ med standarder: 30 s, én rotmåling og bygg `unknown`", () => {
    expect(workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: "on" })).toEqual({ intervalMs: 30_000, diskTargets: [{ label: "root", path: "/" }], build: "unknown" });
  });

  it("PÅ med verdier: intervall 1000..120000, disk-mål og bygg-id", () => {
    const cfg = workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: "on", [WORKER_REGISTRY_ENV.intervalMs]: "1000", [WORKER_REGISTRY_ENV.diskPaths]: "root=/,backup=/backups", [WORKER_REGISTRY_ENV.build]: "abc1234" });
    expect(cfg).toEqual({ intervalMs: 1_000, diskTargets: [{ label: "root", path: "/" }, { label: "backup", path: "/backups" }], build: "abc1234" });
    expect(workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: "on", [WORKER_REGISTRY_ENV.intervalMs]: "120000" })?.intervalMs).toBe(120_000);
    // en full git-sha (40 tegn) og versjonsformen er gyldige bygg-id-er
    for (const build of ["a".repeat(40), "1.2.3+build-5"]) expect(workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: "on", [WORKER_REGISTRY_ENV.build]: build })?.build, build).toBe(build);
  });

  it("PÅ med ugyldig intervall, disk-sti eller bygg-id kaster med KUN problemkodene (aldri verdiene)", () => {
    const attempts: Array<[Record<string, string>, string]> = [
      [{ [WORKER_REGISTRY_ENV.intervalMs]: "999" }, "interval_ms"],
      [{ [WORKER_REGISTRY_ENV.intervalMs]: "120001" }, "interval_ms"],
      [{ [WORKER_REGISTRY_ENV.intervalMs]: "abc" }, "interval_ms"],
      [{ [WORKER_REGISTRY_ENV.intervalMs]: "30.5" }, "interval_ms"],
      [{ [WORKER_REGISTRY_ENV.diskPaths]: "root=relative/path" }, "disk_path"],
      [{ [WORKER_REGISTRY_ENV.diskPaths]: "/uten-etikett" }, "disk_label"],
      [{ [WORKER_REGISTRY_ENV.diskPaths]: "Root=/" }, "disk_label"],
      [{ [WORKER_REGISTRY_ENV.diskPaths]: "a=/,a=/b" }, "disk_label"],
      [{ [WORKER_REGISTRY_ENV.build]: "has space SECRETVALUE" }, "build_id"],
      // D6: samme format som `worker_registry_build_ck` (små bokstaver og tall pluss . + -, 1-40 tegn): store bokstaver, understrek og for lange verdier stopper oppstarten i stedet for å felle hvert hjerteslag
      [{ [WORKER_REGISTRY_ENV.build]: "Abc1234" }, "build_id"],
      [{ [WORKER_REGISTRY_ENV.build]: "abc_1234" }, "build_id"],
      [{ [WORKER_REGISTRY_ENV.build]: "a".repeat(41) }, "build_id"]
    ];
    for (const [env, code] of attempts) {
      let caught: unknown;
      try {
        workerRegistryConfigFromEnv({ [WORKER_REGISTRY_FLAG]: "on", ...env });
      } catch (err) {
        caught = err;
      }
      expect(caught, JSON.stringify(env)).toBeInstanceOf(WorkerRegistryConfigError);
      expect((caught as WorkerRegistryConfigError).problems).toContain(code);
      expect((caught as Error).message).not.toMatch(/SECRETVALUE|relative|uten-etikett|abc/);
    }
  });

  it("for mange disk-mål avvises (høyst 8)", () => {
    const many = Array.from({ length: 9 }, (_, i) => `d${i}=/p${i}`).join(",");
    expect(() => parseDiskTargets(many)).toThrow(/disk_targets_max/);
    expect(parseDiskTargets(Array.from({ length: 8 }, (_, i) => `d${i}=/p${i}`).join(","))).toHaveLength(8);
  });

  it("grensene for sti og etikett er EKSAKTE (A-V09/V10): en sti på 200 tegn og en etikett på 24 tegn er gyldige, 201 og 25 avvises med KUN kodene (aldri verdiene); en sti med nulltegn avvises", () => {
    const path200 = `/${"p".repeat(199)}`;
    const label24 = `a${"b".repeat(23)}`;
    expect(parseDiskTargets(`${label24}=${path200}`)).toEqual([{ label: label24, path: path200 }]);
    const problemsOf = (raw: string): { problems: readonly string[]; message: string } => {
      try {
        parseDiskTargets(raw);
      } catch (err) {
        expect(err).toBeInstanceOf(WorkerRegistryConfigError);
        return { problems: (err as WorkerRegistryConfigError).problems, message: (err as Error).message };
      }
      throw new Error(`forventet en konfigurasjonsfeil for ${raw.length} tegn`);
    };
    const longPath = problemsOf(`root=${path200}p`);
    expect(longPath.problems).toEqual(["disk_path"]);
    expect(longPath.message).not.toContain("ppppp");
    const longLabel = problemsOf(`${label24}b=/x`);
    expect(longLabel.problems).toEqual(["disk_label"]);
    expect(longLabel.message).not.toContain("bbbbb");
    expect(problemsOf(`root=/a${String.fromCharCode(0)}b`).problems).toEqual(["disk_path"]);
  });

  it("OrExit: AV gir null uten å stoppe; ugyldig PÅ stopper prosessen (exit 1) og logger kun koden", () => {
    const exits: number[] = [];
    const proc = { exit: (code: number): never => { exits.push(code); throw new Error("exit"); } };
    expect(workerRegistryConfigOrExit({}, proc)).toBeNull();
    expect(exits).toEqual([]);
    const logged: string[] = [];
    const orig = console.error;
    console.error = (line: unknown) => { logged.push(String(line)); };
    try {
      expect(() => workerRegistryConfigOrExit({ [WORKER_REGISTRY_FLAG]: "on", [WORKER_REGISTRY_ENV.intervalMs]: "xyz-secret" }, proc)).toThrow("exit");
    } finally {
      console.error = orig;
    }
    expect(exits).toEqual([1]);
    expect(logged.join("\n")).toContain("worker_registry_config_invalid: interval_ms");
    expect(logged.join("\n")).not.toContain("xyz-secret");
  });

  it("forventede roller er api og worker", () => {
    expect(WORKER_EXPECTED_ROLES).toEqual(["api", "worker"]);
  });
});

describe("diskmåling: lukket form, aldri sti eller feilmelding", () => {
  const at = new Date(T0);
  it("vellykket måling, feil, ugyldige tall og tidsavbrudd", async () => {
    const targets = [{ label: "root", path: "/" }, { label: "bad", path: "/bad" }, { label: "weird", path: "/weird" }, { label: "slow", path: "/slow" }];
    const probe: DiskProbe = async (path) => {
      if (path === "/") return { free_bytes: 10.4, total_bytes: 100 };
      if (path === "/bad") throw new Error("ENOENT: /bad finnes ikke");
      if (path === "/weird") return { free_bytes: 200, total_bytes: 100 };
      return new Promise(() => undefined); // henger
    };
    const out = await probeDisks(targets, probe, at, 5);
    expect(out).toEqual([
      { label: "root", free_bytes: 10, total_bytes: 100, measured_at: at.toISOString() },
      { label: "bad", free_bytes: null, total_bytes: null, measured_at: at.toISOString(), error: "probe_failed" },
      { label: "weird", free_bytes: null, total_bytes: null, measured_at: at.toISOString(), error: "probe_failed" },
      { label: "slow", free_bytes: null, total_bytes: null, measured_at: at.toISOString(), error: "probe_timeout" }
    ]);
    expect(JSON.stringify(out)).not.toMatch(/ENOENT|\/bad|\/weird|\/slow/);
  });

  it("D6: en størrelse over 2^53-1 er en mislykket måling (samme grense som `worker_registry_detail_ck`: ellers feller en urealistisk verdi hele hjerteslaget i databasen), og 2^53-1 selv er gyldig", async () => {
    const targets = [{ label: "huge", path: "/huge" }, { label: "edge", path: "/edge" }];
    const probe: DiskProbe = async (path) => (path === "/huge" ? { free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER + 2 } : { free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER });
    expect(await probeDisks(targets, probe, at, 5)).toEqual([
      { label: "huge", free_bytes: null, total_bytes: null, measured_at: at.toISOString(), error: "probe_failed" },
      { label: "edge", free_bytes: 0, total_bytes: Number.MAX_SAFE_INTEGER, measured_at: at.toISOString() }
    ]);
  });
});

describe("diskmåling: en HENGENDE måling startes aldri på nytt før den forrige har avgjort seg (A-M3/B-3, D3)", () => {
  const at = new Date(T0);
  const nas = { label: "nas", path: "/mnt/nas" };
  const stampAt = (ms: number): string => new Date(T0 + ms).toISOString();
  const timedOut = (ms: number, label = "nas"): { label: string; free_bytes: null; total_bytes: null; measured_at: string; error: "probe_timeout" } => ({ label, free_bytes: null, total_bytes: null, measured_at: stampAt(ms), error: "probe_timeout" });
  /** En probe som aldri svarer av seg selv: testen avgjør hvert kall. `calls` = hvert FAKTISK probe-kall (= hver `statfs` i produksjon). */
  function controlled(): { probe: DiskProbe; calls: string[]; pending: Array<{ resolve: (v: { free_bytes: number; total_bytes: number }) => void; reject: (e: unknown) => void }> } {
    const calls: string[] = [];
    const pending: Array<{ resolve: (v: { free_bytes: number; total_bytes: number }) => void; reject: (e: unknown) => void }> = [];
    const probe: DiskProbe = (path) => new Promise((resolve, reject) => {
      calls.push(path);
      pending.push({ resolve, reject });
    });
    return { probe, calls, pending };
  }

  it("seks runder mot en hengende sti = ÉN måling (ett probe-kall); alle avlesningene er `probe_timeout`, og målingen står som pågående mellom rundene", async () => {
    const inFlight: DiskProbeInFlight = new Map();
    const c = controlled();
    for (let round = 0; round < 6; round += 1) {
      const out = await probeDisks([nas], c.probe, new Date(T0 + round * DISK_PROBE_EVERY_MS), 5, inFlight);
      expect(out, `runde ${round}`).toEqual([timedOut(round * DISK_PROBE_EVERY_MS)]);
    }
    expect(c.calls).toEqual(["/mnt/nas"]);
    expect([...inFlight.keys()]).toEqual(["/mnt/nas"]);
  });

  it("når den hengende målingen ENDELIG svarer frigjøres stien: neste runde starter en NY måling og gir en ekte avlesning (den gamle verdien gis aldri ut under en ny tid)", async () => {
    const inFlight: DiskProbeInFlight = new Map();
    const c = controlled();
    await probeDisks([nas], c.probe, at, 5, inFlight);
    await probeDisks([nas], c.probe, at, 5, inFlight);
    expect(c.calls).toHaveLength(1);
    c.pending[0]?.resolve({ free_bytes: 40, total_bytes: 100 });
    await settle();
    expect(inFlight.size).toBe(0);
    let fresh = 0;
    const out = await probeDisks([nas], async () => { fresh += 1; return { free_bytes: 30, total_bytes: 100 }; }, at, 5, inFlight);
    expect(fresh).toBe(1);
    expect(out).toEqual([{ label: "nas", free_bytes: 30, total_bytes: 100, measured_at: at.toISOString() }]);
    expect(inFlight.size).toBe(0);
  });

  it("det samme når den hengende målingen til slutt AVVISES: ingen ubehandlet avvisning, stien frigjøres, og verken feilmelding eller sti lekker ut i avlesningene", async () => {
    const inFlight: DiskProbeInFlight = new Map();
    const c = controlled();
    const first = await probeDisks([nas], c.probe, at, 5, inFlight);
    c.pending[0]?.reject(new Error("EIO: /mnt/nas svarer ikke"));
    await settle();
    expect(inFlight.size).toBe(0);
    let fresh = 0;
    const out = await probeDisks([nas], async () => { fresh += 1; return { free_bytes: 10, total_bytes: 100 }; }, at, 5, inFlight);
    expect(fresh).toBe(1);
    expect(out).toEqual([{ label: "nas", free_bytes: 10, total_bytes: 100, measured_at: at.toISOString() }]);
    expect(JSON.stringify([first, out])).not.toMatch(/EIO|svarer ikke|\/mnt/);
  });

  it("stiene er UAVHENGIGE: en hengende sti hindrer ikke at de andre måles i hver runde (og stien selv måles bare én gang)", async () => {
    const inFlight: DiskProbeInFlight = new Map();
    const calls: string[] = [];
    const probe: DiskProbe = (path) => {
      calls.push(path);
      return path === "/mnt/nas" ? new Promise(() => undefined) : Promise.resolve({ free_bytes: 25, total_bytes: 100 });
    };
    for (let round = 0; round < 3; round += 1) {
      const out = await probeDisks([nas, { label: "root", path: "/" }], probe, new Date(T0 + round * 1_000), 5, inFlight);
      expect(out.map((r) => [r.label, r.error ?? "ok"]), `runde ${round}`).toEqual([["nas", "probe_timeout"], ["root", "ok"]]);
    }
    expect(calls.filter((p) => p === "/mnt/nas")).toHaveLength(1);
    expect(calls.filter((p) => p === "/")).toHaveLength(3);
  });

  it("to etiketter på SAMME sti i samme runde deler én måling (ikke to `statfs` mot samme monteringspunkt)", async () => {
    let n = 0;
    const out = await probeDisks([{ label: "a", path: "/x" }, { label: "b", path: "/x" }], async () => { n += 1; return { free_bytes: 5, total_bytes: 10 }; }, at, 50, new Map());
    expect(n).toBe(1);
    expect(out.map((r) => [r.label, r.free_bytes, r.total_bytes])).toEqual([["a", 5, 10], ["b", 5, 10]]);
  });

  it("en måling som avgjør seg MIDT i en senere runde gir likevel `probe_timeout` for den runden: stien var hengende da runden startet (ingen gammel måling gis ut under en ny tid, og runden venter ikke)", async () => {
    const inFlight: DiskProbeInFlight = new Map();
    const c = controlled();
    await probeDisks([nas], c.probe, at, 5, inFlight);
    const later = probeDisks([nas], c.probe, new Date(T0 + DISK_PROBE_EVERY_MS), 60_000, inFlight);
    c.pending[0]?.resolve({ free_bytes: 40, total_bytes: 100 });
    expect(await later).toEqual([timedOut(DISK_PROBE_EVERY_MS)]);
    expect(c.calls).toHaveLength(1);
  });

  it("i REGISTERET: en hengende `statfs` gjennom fem 5-minuttersrunder er ÉN måling; hjerteslaget viser `probe_timeout` hver gang, slagene hoper seg ikke opp - og når målingen er avgjort måles det på nytt i neste runde", async () => {
    vi.useFakeTimers();
    try {
      const reg = fakeRegistry();
      const t = fakeTimers();
      const c = controlled();
      startWorkerRegistry(base({ registry: reg.port, timers: t.timers, probe: c.probe }));
      await vi.advanceTimersByTimeAsync(DISK_PROBE_TIMEOUT_MS); // første slag: målingen henger og gir opp ved fristen
      expect(reg.calls.beats).toHaveLength(1);
      for (let i = 1; i <= 4; i += 1) {
        clockMs = T0 + i * DISK_PROBE_EVERY_MS;
        t.tick();
        await vi.advanceTimersByTimeAsync(5); // senere runder gir `probe_timeout` UMIDDELBART (ingen ny frist å vente på)
      }
      expect(reg.calls.beats).toHaveLength(5);
      expect(c.calls).toEqual(["/"]);
      for (const [i, b] of reg.calls.beats.entries()) {
        expect(b.beat.disk, `slag ${i}`).toEqual([{ label: "root", free_bytes: null, total_bytes: null, measured_at: stampAt(i * DISK_PROBE_EVERY_MS), error: "probe_timeout" }]);
      }
      // den hengende målingen svarer til slutt: neste 5-minuttersrunde starter en NY måling og viser den
      c.pending[0]?.resolve({ free_bytes: 30, total_bytes: 100 });
      await vi.advanceTimersByTimeAsync(0);
      clockMs = T0 + 5 * DISK_PROBE_EVERY_MS;
      t.tick();
      await vi.advanceTimersByTimeAsync(5);
      expect(c.calls).toEqual(["/", "/"]);
      c.pending[1]?.resolve({ free_bytes: 20, total_bytes: 100 });
      await vi.advanceTimersByTimeAsync(5);
      expect(reg.calls.beats).toHaveLength(6);
      expect(reg.calls.beats[5]?.beat.disk).toEqual([{ label: "root", free_bytes: 20, total_bytes: 100, measured_at: stampAt(5 * DISK_PROBE_EVERY_MS) }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("hjerteslag-løkken (injisert klokke, tidtakere og register)", () => {
  it("sender første slag straks med riktig rolle, id, bygg, intervall, status og diskmåling - for hver eier-tenant", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const logs: Array<Record<string, unknown>> = [];
    startWorkerRegistry(base({ registry: reg.port, tenants: ["t-a", "t-b"], timers: t.timers, log: (l) => logs.push(l) }));
    await settle();
    expect(reg.calls.beats.map((b) => b.tenant)).toEqual(["t-a", "t-b"]);
    expect(reg.calls.beats[0]?.beat).toMatchObject({
      worker_id: "worker-aaaa0001", role: "worker", build: "unknown", contract_version: 1, capabilities: [], status: "running", interval_ms: 30_000,
      disk: [{ label: "root", free_bytes: 25, total_bytes: 100, measured_at: new Date(T0).toISOString() }]
    });
    expect(reg.calls.beats[0]?.beat.started_at.getTime()).toBe(T0 - 1_000);
    expect(t.scheduled).toEqual([{ ms: 30_000 }]);
    expect(logs).toEqual([{ msg: "worker_registry_started", role: "worker", worker_id: "worker-aaaa0001", interval_ms: 30_000, tenants: 2, disk_targets: ["root"] }]);
  });

  it("tidtakeren gir nye slag; disken måles høyst hvert 5. minutt (injisert klokke), og målingens alder er den opprinnelige", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    let probes = 0;
    startWorkerRegistry(base({ registry: reg.port, timers: t.timers, probe: async () => { probes += 1; return { free_bytes: probes, total_bytes: 100 }; } }));
    await settle();
    clockMs = T0 + 30_000;
    t.tick();
    await settle();
    clockMs = T0 + DISK_PROBE_EVERY_MS - 1;
    t.tick();
    await settle();
    expect(probes).toBe(1);
    expect(reg.calls.beats).toHaveLength(3);
    expect(reg.calls.beats[2]?.beat.disk?.[0]).toMatchObject({ free_bytes: 1, measured_at: new Date(T0).toISOString() }); // gammel måling beholder sin egen tid
    clockMs = T0 + DISK_PROBE_EVERY_MS;
    t.tick();
    await settle();
    expect(probes).toBe(2);
    expect(reg.calls.beats[3]?.beat.disk?.[0]).toMatchObject({ free_bytes: 2, measured_at: new Date(T0 + DISK_PROBE_EVERY_MS).toISOString() });
  });

  it("rydder (prune) ved første slag og så hvert N-te slag, per tenant", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    startWorkerRegistry(base({ registry: reg.port, timers: t.timers }));
    await settle();
    expect(reg.calls.prunes).toEqual(["t-h3"]);
    for (let i = 2; i <= WORKER_PRUNE_EVERY_BEATS + 1; i += 1) {
      t.tick();
      await settle();
    }
    expect(reg.calls.prunes).toEqual(["t-h3", "t-h3"]); // slag 1 og slag N
  });

  it("aldri overlappende slag: mens et slag pågår, startes ikke et nytt (ingen opphopning mot en treg database)", async () => {
    const reg = fakeRegistry({ hang: true });
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers }));
    await settle();
    t.tick();
    t.tick();
    expect(await handle.beatNow()).toBe(false);
    await settle();
    expect(reg.calls.beats).toHaveLength(1);
    reg.release();
    await settle();
    expect(await handle.beatNow()).toBe(true);
    expect(reg.calls.beats).toHaveLength(2);
  });

  it("feil velter aldri prosessen: beatNow gir false, feilen logges som kode kun første gang og hvert 20. (aldri melding/URL), og en vellykket runde nullstiller", async () => {
    let failing = true;
    const reg = fakeRegistry({ failBeat: () => failing });
    const t = fakeTimers();
    const logs: Array<Record<string, unknown>> = [];
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers, log: (l) => logs.push(l) }));
    await settle();
    for (let i = 0; i < 24; i += 1) expect(await handle.beatNow()).toBe(false);
    const failures = logs.filter((l) => l["msg"] === "worker_registry_beat_failed");
    expect(failures.map((l) => l["consecutive_failures"])).toEqual([1, 20]);
    expect(failures[0]).toMatchObject({ role: "worker", error: "ECONNREFUSED" });
    expect(JSON.stringify(logs)).not.toMatch(CANARY_PATTERN);
    failing = false;
    expect(await handle.beatNow()).toBe(true);
    failing = true;
    expect(await handle.beatNow()).toBe(false);
    expect(logs.filter((l) => l["msg"] === "worker_registry_beat_failed").map((l) => l["consecutive_failures"])).toEqual([1, 20, 1]);
  });

  it("en feil for én tenant stopper ikke de andre", async () => {
    const reg = fakeRegistry({ failBeat: (tenant) => tenant === "t-a" });
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, tenants: ["t-a", "t-b"], timers: t.timers }));
    await settle();
    expect(await handle.beatNow()).toBe(false);
    expect(reg.calls.beats.map((b) => b.tenant)).toEqual(["t-a", "t-b", "t-a", "t-b"]);
  });

  it("uten eier-tenanter kan registeret ikke startes (konfigurasjonsfeil, ikke en stille ingenting)", () => {
    expect(() => startWorkerRegistry(base({ registry: fakeRegistry().port, tenants: [] }))).toThrow(WorkerRegistryConfigError);
  });
});

describe("tellerne flushes sammen med hjerteslaget", () => {
  it("skannerens fjerninger og skyskjermens tilbakeholdelser telles og skrives til ÉN tenant (tellerne er prosess-globale, D7) med rollen; ingen innhold", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, role: "api", workerId: "api-0001aaaa", tenants: ["t-a", "t-b"], timers: t.timers }));
    await settle();
    reg.calls.counters.length = 0;
    const secret = tok.github();
    scanForSecrets(`bruk ${secret} og ${tok.github(2)}`);
    scanForSecrets("ingenting her");
    await withholdOneSpecialItem();
    expect(await handle.beatNow()).toBe(true);
    // D7: summen skrives ÉN gang (ikke én gang per eier-tenant): ellers ville hver tenant vist samme tall og summen blitt N ganger for stor
    expect(reg.calls.counters).toEqual([
      { tenant: "t-a", role: "api", deltas: [{ kind: "secret_scan_redactions", count: 2 }, { kind: "cloud_screen_withheld", count: 1 }] }
    ]);
    expect(JSON.stringify(reg.calls.counters)).not.toContain(secret);
    // neste slag har ingenting nytt å flushe
    reg.calls.counters.length = 0;
    expect(await handle.beatNow()).toBe(true);
    expect(reg.calls.counters).toEqual([]);
  });

  it("D7: primær-tenanten er den FØRSTE I SORTERT rekkefølge (ikke den første i lista og ikke den siste), duplikater gir ett enkelt skriveforsøk, og hjerteslagene går fortsatt til alle i oppgitt rekkefølge", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, role: "api", workerId: "api-0001aaaa", tenants: ["t-c", "t-a", "t-b", "t-a"], timers: t.timers }));
    for (let i = 0; i < 5; i += 1) await settle(); // fire hjerteslag på rad (hvert med et prune-kall ved første slag) trenger flere mikrooppgaver enn én settle
    expect(reg.calls.beats.map((b) => b.tenant)).toEqual(["t-c", "t-a", "t-b", "t-a"]);
    reg.calls.counterAttempts.length = 0;
    reg.calls.counters.length = 0;
    scanForSecrets(`bruk ${tok.github()}`);
    expect(await handle.beatNow()).toBe(true);
    expect(reg.calls.counterAttempts).toEqual(["t-a"]);
    expect(reg.calls.counters).toEqual([{ tenant: "t-a", role: "api", deltas: [{ kind: "secret_scan_redactions", count: 1 }] }]);
    // en tenant-liste med bare én tenant fungerer som før
    const solo = fakeRegistry();
    const soloTimers = fakeTimers();
    const soloHandle = startWorkerRegistry(base({ registry: solo.port, role: "api", workerId: "api-0002aaaa", tenants: ["t-z"], timers: soloTimers.timers }));
    await settle();
    scanForSecrets(`bruk ${tok.github()}`);
    expect(await soloHandle.beatNow()).toBe(true);
    expect(solo.calls.counters).toEqual([{ tenant: "t-z", role: "api", deltas: [{ kind: "secret_scan_redactions", count: 1 }] }]);
  });

  it("D7: mislykkes hjerteslaget for primær-tenanten, skrives tellerne IKKE til en annen tenant; de legges tilbake og går til primær-tenanten ved neste vellykkede slag", async () => {
    let failPrimary = false;
    const reg = fakeRegistry({ failBeat: (tenant) => failPrimary && tenant === "t-a" });
    const counters = new WorkerCounters();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, role: "api", workerId: "api-0001aaaa", tenants: ["t-b", "t-a"], counters, timers: t.timers }));
    await settle();
    reg.calls.counterAttempts.length = 0;
    counters.add("secret_scan_redactions", 4);
    failPrimary = true;
    expect(await handle.beatNow()).toBe(false);
    expect(reg.calls.counterAttempts).toEqual([]); // ikke til t-b: tellerne er ikke «flyttet» til en annen tenant
    failPrimary = false;
    expect(await handle.beatNow()).toBe(true);
    expect(reg.calls.counters).toEqual([{ tenant: "t-a", role: "api", deltas: [{ kind: "secret_scan_redactions", count: 4 }] }]);
    expect(counters.drain()).toEqual([]);
  });

  it("D7: mislykkes selve teller-skrivingen til primær-tenanten, legges tellerne tilbake (ingen tap) og det gjøres kun ett forsøk per slag - aldri et reserveforsøk mot en annen tenant", async () => {
    const reg = fakeRegistry({ failCounters: true });
    const counters = new WorkerCounters();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, tenants: ["t-b", "t-a"], counters, timers: t.timers }));
    await settle();
    reg.calls.counterAttempts.length = 0;
    counters.add("cloud_screen_withheld", 2);
    expect(await handle.beatNow()).toBe(false);
    expect(reg.calls.counterAttempts).toEqual(["t-a"]);
    expect(counters.drain()).toEqual([{ kind: "cloud_screen_withheld", count: 2 }]);
  });

  it("mislykket flush legger tellingen tilbake (ingen tap), og neste slag sender den", async () => {
    const reg = fakeRegistry({ failCounters: true });
    const counters = new WorkerCounters();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, counters, timers: t.timers }));
    await settle();
    counters.add("secret_scan_redactions", 3);
    expect(await handle.beatNow()).toBe(false);
    expect(counters.drain()).toEqual([{ kind: "secret_scan_redactions", count: 3 }]);
  });

  it("observeCounters=false kobler ingen observatører", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers, observeCounters: false }));
    await settle();
    scanForSecrets(`x ${tok.github()}`);
    await handle.beatNow();
    expect(reg.calls.counters).toEqual([]);
  });
});

describe("ryddig stopp", () => {
  it("stop sender et siste slag med status stopping, stopper timeren, fjerner observatørene, og er idempotent", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers }));
    await settle();
    expect(await handle.stop()).toBe(true);
    expect(reg.calls.beats.map((b) => b.beat.status)).toEqual(["running", "stopping"]);
    expect(t.cleared).toHaveLength(1);
    reg.calls.counters.length = 0;
    scanForSecrets(`x ${tok.github()}`); // observatøren er fjernet
    expect(await handle.stop()).toBe(true);
    expect(reg.calls.beats).toHaveLength(2);
    expect(reg.calls.counters).toEqual([]);
  });

  it("stop mot en database som henger gir false innen fristen (aldri en hengende nedstenging)", async () => {
    const reg = fakeRegistry({ hang: true });
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers, stopTimeoutMs: 10 }));
    await settle();
    expect(await handle.stop()).toBe(false);
    reg.release();
  });

  it("A-V13: standardfristen for stop er 2000 ms (verken kortere eller lengre): en hengende database gir false ved fristen, ikke før", async () => {
    vi.useFakeTimers();
    try {
      const reg = fakeRegistry({ hang: true });
      const t = fakeTimers();
      const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers }));
      await vi.advanceTimersByTimeAsync(0);
      let result: boolean | undefined;
      void handle.stop().then((v) => { result = v; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe(false);
      reg.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("A-V05: stop fjerner OGSÅ skyskjermens observatør (ikke bare skannerens): en tilbakeholdelse etter stopp telles ikke", async () => {
    const reg = fakeRegistry();
    const counters = new WorkerCounters();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, counters, timers: t.timers }));
    await settle();
    await withholdOneSpecialItem();
    expect(counters.drain()).toEqual([{ kind: "cloud_screen_withheld", count: 1 }]); // observatøren er koblet mens registeret kjører
    expect(await handle.stop()).toBe(true);
    await withholdOneSpecialItem();
    scanForSecrets(`x ${tok.github()}`);
    expect(counters.drain()).toEqual([]); // etter stopp: hverken skyskjerm- eller skannertellinger
  });

  it("markRunning setter running etter en tidlig start (starting)", async () => {
    const reg = fakeRegistry();
    const t = fakeTimers();
    const handle = startWorkerRegistry(base({ registry: reg.port, timers: t.timers, initialStatus: "starting" }));
    await settle();
    expect(await handle.markRunning()).toBe(true);
    expect(reg.calls.beats.map((b) => b.beat.status)).toEqual(["starting", "running"]);
  });
});

describe("signalhåndtering (SIGTERM/SIGINT) følger policy-journalens mønster", () => {
  function fakeProc(killThrows = false): { proc: Parameters<typeof installWorkerRegistryDrain>[1] extends infer O ? NonNullable<O extends { proc?: infer P } ? P : never> : never; fire: (s: NodeJS.Signals) => void; kills: Array<[number, string]>; exits: number[]; listeners: Map<string, () => void> } {
    const listeners = new Map<string, () => void>();
    const kills: Array<[number, string]> = [];
    const exits: number[] = [];
    const proc = {
      pid: 4242,
      once: (signal: NodeJS.Signals, fn: () => void) => { listeners.set(signal, fn); return proc; },
      off: (signal: NodeJS.Signals) => { listeners.delete(signal); return proc; },
      kill: (pid: number, signal: string) => { if (killThrows) throw new Error("kill feilet"); kills.push([pid, signal]); return true; },
      exit: (code?: number) => { exits.push(code ?? 0); }
    };
    return { proc: proc as never, fire: (s) => listeners.get(s)?.(), kills, exits, listeners };
  }

  it("ved SIGTERM: stopper registeret, så sendes signalet på nytt (standard avslutning og exit-status uendret); lytterne fjernes", async () => {
    const f = fakeProc();
    let stops = 0;
    const remove = installWorkerRegistryDrain({ stop: async () => { stops += 1; return true; } }, { proc: f.proc });
    expect([...f.listeners.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    f.fire("SIGTERM");
    await settle();
    expect(stops).toBe(1);
    expect(f.kills).toEqual([[4242, "SIGTERM"]]);
    expect(f.listeners.size).toBe(0);
    remove();
  });

  it("en stopp som avvises hindrer ikke avslutningen; en kill som kaster gir exit 143 (SIGTERM) / 130 (SIGINT)", async () => {
    const f1 = fakeProc();
    installWorkerRegistryDrain({ stop: async () => { throw new Error("nei"); } }, { proc: f1.proc });
    f1.fire("SIGINT");
    await settle();
    expect(f1.kills).toEqual([[4242, "SIGINT"]]);
    const f2 = fakeProc(true);
    installWorkerRegistryDrain({ stop: async () => true }, { proc: f2.proc });
    f2.fire("SIGTERM");
    await settle();
    expect(f2.exits).toEqual([143]);
    const f3 = fakeProc(true);
    installWorkerRegistryDrain({ stop: async () => true }, { proc: f3.proc });
    f3.fire("SIGINT");
    await settle();
    expect(f3.exits).toEqual([130]);
  });

  it("remove-funksjonen fjerner lytterne uten å stoppe noe", () => {
    const f = fakeProc();
    let stops = 0;
    const remove = installWorkerRegistryDrain({ stop: async () => { stops += 1; return true; } }, { proc: f.proc });
    remove();
    expect(f.listeners.size).toBe(0);
    expect(stops).toBe(0);
  });

  it("A-M1: en stopp som henger gir opp ved fristen (standard 3 s, egen frist kan oppgis) - signalet sendes alltid på nytt, aldri en hengende nedstenging", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeProc();
      installWorkerRegistryDrain({ stop: () => new Promise<boolean>(() => undefined) }, { proc: f.proc });
      f.fire("SIGTERM");
      await vi.advanceTimersByTimeAsync(WORKER_REGISTRY_DRAIN_DEADLINE_MS - 1);
      expect(f.kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.kills).toEqual([[4242, "SIGTERM"]]);
      expect(WORKER_REGISTRY_DRAIN_DEADLINE_MS).toBe(3_000);
      const g = fakeProc();
      installWorkerRegistryDrain({ stop: () => new Promise<boolean>(() => undefined) }, { proc: g.proc, deadlineMs: 500 });
      g.fire("SIGINT");
      await vi.advanceTimersByTimeAsync(499);
      expect(g.kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(g.kills).toEqual([[4242, "SIGINT"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("A-M1: sammen med policy-journalen på SAMME prosess venter signalet på begge (ingen av dem dreper den andre), og lytterne er ÉN per signal", async () => {
    const f = fakeProc();
    const events: string[] = [];
    installPolicyAuditDrain({ drain: async () => { await new Promise((r) => setTimeout(r, 120)); events.push("audit"); return { remaining: 0 }; }, close: () => { events.push("close"); } }, { proc: f.proc });
    installWorkerRegistryDrain({ stop: async () => { events.push("registry"); return true; } }, { proc: f.proc });
    expect([...f.listeners.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    f.fire("SIGTERM");
    await new Promise((r) => setTimeout(r, 40));
    expect(f.kills).toEqual([]); // registeret er ferdig, journalen ikke: ingen kill ennå
    await vi.waitFor(() => expect(f.kills).toEqual([[4242, "SIGTERM"]]));
    expect(events).toEqual(["registry", "audit", "close"]);
  });
});

describe("skyskjermens observatør (kun antall, aldri innhold)", () => {
  const call = { tool_call_id: "c1", tool_name: "search_my_memory", arguments: {}, provider: "anthropic", model: "m" } as ToolCallRequest;
  const memory = (items: unknown[]): ToolResultMessage => ({ tool_call_id: "c1", tool_name: "search_my_memory", execution_id: "e1", success: true, output: items, at: "2026-10-08T12:00:00.000Z", source: "memory.search" });
  const item = (id: string, sensitivity: string): Record<string, unknown> => ({ memory_item_id: id, kind: "item", subject: "s", content: "HEMMELIG-INNHOLD", type: "semantic", space: "personal", sensitivity });

  it("kalles kun når noe ble holdt tilbake, før onWithheld, og en kastende observatør endrer ikke resultatet", async () => {
    const order: string[] = [];
    setCloudScreenObserver((info) => order.push(`obs:${info.tool}:${info.withheld}`));
    const exec = cloudScreenedExecutor({ execute: async () => memory([item("a", "normal"), item("b", "special")]) } as never, () => order.push("onWithheld"));
    const out = await exec.execute(call, { tenant_id: "t", idempotency_key: "k" } as never);
    expect(order).toEqual(["obs:memory.search:1", "onWithheld"]);
    expect(JSON.stringify(out.output)).not.toContain("\"b\"");
    order.length = 0;
    await cloudScreenedExecutor({ execute: async () => memory([item("a", "normal")]) } as never).execute(call, { tenant_id: "t", idempotency_key: "k" } as never);
    expect(order).toEqual([]);
    setCloudScreenObserver(() => { throw new Error("telling feilet"); });
    const again = await cloudScreenedExecutor({ execute: async () => memory([item("a", "normal"), item("b", "special")]) } as never).execute(call, { tenant_id: "t", idempotency_key: "k" } as never);
    expect(JSON.stringify(again.output)).toContain("\"a\"");
  });

  it("uten observatør er oppførselen identisk med main (kun onWithheld)", async () => {
    const reports: unknown[] = [];
    const out = await cloudScreenedExecutor({ execute: async () => memory([item("b", "special")]) } as never, (r) => reports.push(r)).execute(call, { tenant_id: "t", idempotency_key: "k" } as never);
    expect(reports).toEqual([{ tool: "memory.search", withheld: 1 }]);
    expect(out.success).toBe(true);
  });
});
