import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { classifyContentSensitivity } from "@jarvis/model-gateway";
import type { ToolDefinition } from "@jarvis/tool-gateway";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import {
  createExperienceLedger, createExperienceLoop, createExperiencePorts, experienceRetentionWindows, parseExperienceFlag, signalFactsOf, startExperienceLedger, taskFactsOf, toolFactsOf,
  EXPERIENCE_DRAIN_DEADLINE_MS, EXPERIENCE_FLAG, EXPERIENCE_PROJECTOR_INTERVAL_MS, EXPERIENCE_RETENTION_INTERVAL_MS, type ExperienceLedgerDeps
} from "../src/experience-ledger-wiring.ts";

/**
 * WP-CI1a: flagg, fakta-porter, løkker og KOBLINGEN av variabelen til riktige containere. Kjøretidsbeviset (ekte Postgres, ekte komposisjon) er `wpci1a-experience-boot.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const OFF = [undefined, "", "off", "OFF", " off ", "false", "FALSE", "0", "no", "disabled", "Disabled"];

/** Et objekt som kaster ved ENHVER tilgang: beviser at en avslått kobling ikke rører avhengighetene. */
const untouchable = <T extends object>(label: string): T => new Proxy({}, { get: (_t, key) => { throw new Error(`${label} ble rørt: ${String(key)}`); } }) as T;
const offDeps = (env: Record<string, string | undefined>): ExperienceLedgerDeps => ({
  env, pool: untouchable("pool"), gateway: untouchable("gateway"), killSwitch: untouchable("killSwitch"), tenantId: "tenant-syn", proc: untouchable("proc")
});

describe("variabelen: api og migrate, compose (tom = av) og `.env.example` (kommentert, AV)", () => {
  it("står i api- og migrate-manifestet (CLI-en kjører i migrate) og ingen andre tjenester får den", () => {
    for (const service of ["api", "migrate"] as const) expect(SERVICE_ENV[service], service).toContain(EXPERIENCE_FLAG);
    for (const service of ["worker", "voice", "browser"] as const) expect(SERVICE_ENV[service], service).not.toContain(EXPERIENCE_FLAG);
  });

  it("compose har nøyaktig to linjer (migrate og api), tom som standard, og `.env.example` kun som kommentar med AV", () => {
    const lines = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${EXPERIENCE_FLAG}:`)).map((l) => l.trim());
    expect(lines).toEqual(Array(2).fill(`${EXPERIENCE_FLAG}: "\${${EXPERIENCE_FLAG}:-}"`));
    const example = raw(".env.example").split("\n").filter((l) => l.includes(EXPERIENCE_FLAG));
    expect(example).toEqual([`# ${EXPERIENCE_FLAG}=off`]);
  });

  it("navnet leses kun i koblingen (ikke i main.ts, worker-main.ts, rutene, CLI-en eller en modul), og koblingen har ingen SQL", () => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === ".git" || name === "test") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (/\.ts$/.test(name)) out.push(path);
      }
      return out;
    };
    const files = ["apps", "modules", "packages"].flatMap((r) => walk(join(ROOT, r)));
    const hits = files.filter((f) => new RegExp(`["'\`]${EXPERIENCE_FLAG}["'\`]`).test(code(readFileSync(f, "utf8")))).map((f) => f.slice(ROOT.length).replace(/^\//, ""));
    expect(hits).toEqual(["apps/api/src/experience-ledger-wiring.ts"]);
    expect(code(raw("apps/api/src/experience-ledger-wiring.ts"))).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE)\b/);
  });

  it("main.ts starter registeret nøyaktig én gang, med den delte nødbremsen, gatewayen og eierens tenant, og gir ruten KUN når det er satt (kjøretidsbeviset er `wpci1a-experience-boot.test.ts`)", () => {
    const main = code(raw("apps/api/src/main.ts"));
    const calls = [...main.matchAll(/startExperienceLedger\(([^;]*)\);/g)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
    expect(calls).toEqual(["{ pool, env: process.env, gateway: toolGateway, killSwitch, tenantId: owner.tenant_id }"]);
    expect(main).toContain("...(experienceLedger ? { experienceLedger: experienceLedger.api } : {}),");
  });
});

describe("flagget: AV som standard, kun eksakt «true» slår på, alt annet nekter oppstart", () => {
  it("av-verdiene (usatt, tom, off, false, 0, no, disabled; uansett store bokstaver og mellomrom) er av", () => {
    for (const value of OFF) expect(parseExperienceFlag({ [EXPERIENCE_FLAG]: value }), String(value)).toBe(false);
    expect(parseExperienceFlag({ [EXPERIENCE_FLAG]: "true" })).toBe(true);
  });

  it("ukjente verdier KASTER uten å gjengi verdien", () => {
    const secretish = ["super", "hemmelig", "verdi"].join("-");
    for (const value of ["TRUE", "True", "1", "yes", "on", " true", "true ", "enabled", "enforce", secretish]) {
      expect(() => parseExperienceFlag({ [EXPERIENCE_FLAG]: value }), value).toThrow(/ci_experience_flag_invalid/);
    }
    try {
      parseExperienceFlag({ [EXPERIENCE_FLAG]: secretish });
    } catch (err) {
      expect((err as Error).message).not.toContain(secretish);
    }
  });

  it("AV: koblingen gir `undefined`, rører hverken pool, gateway, nødbrems eller prosess og starter ingen timer", () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    try {
      for (const value of OFF) {
        expect(createExperienceLedger(offDeps({ [EXPERIENCE_FLAG]: value })), String(value)).toBeUndefined();
        expect(startExperienceLedger(offDeps({ [EXPERIENCE_FLAG]: value })), String(value)).toBeUndefined();
      }
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  });

  it("ugyldig verdi stopper koblingen før noe er rørt", () => {
    expect(() => startExperienceLedger(offDeps({ [EXPERIENCE_FLAG]: "on" }))).toThrow(/ci_experience_flag_invalid/);
  });
});

describe("løkkene", () => {
  it("aldri to runder samtidig; en feil fanges; `stop` venter på den pågående runden og ingen ny starter etterpå", async () => {
    let release = (): void => undefined;
    let calls = 0;
    const errors: unknown[] = [];
    const loop = createExperienceLoop({ intervalMs: 1_000, onError: (e) => errors.push(e), run: () => { calls += 1; return new Promise<void>((resolve) => { release = resolve; }); } });
    const first = loop.tick();
    await loop.tick();
    expect(calls).toBe(1);
    let stopped = false;
    const stopping = loop.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await first;
    await loop.tick();
    expect(calls).toBe(1);
    const failing = createExperienceLoop({ intervalMs: 1_000, onError: (e) => errors.push(e), run: async () => { throw new Error("x"); } });
    await expect(failing.tick()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("`start` kjører første runde med en gang og starter nøyaktig én timer; en ny `start` gjør ingenting", async () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    let calls = 0;
    const loop = createExperienceLoop({ intervalMs: 60_000, onError: () => undefined, run: async () => { calls += 1; } });
    try {
      loop.start();
      loop.start();
      await new Promise((r) => setImmediate(r));
      expect(calls).toBe(1);
      expect(timers).toHaveBeenCalledTimes(1);
      expect(timers.mock.calls[0]?.[1]).toBe(60_000);
    } finally {
      await loop.stop();
      timers.mockRestore();
    }
  });

  it("intervallene og nedstengingsfristen er begrenset og positiv", () => {
    expect([EXPERIENCE_PROJECTOR_INTERVAL_MS, EXPERIENCE_RETENTION_INTERVAL_MS]).toEqual([300_000, 21_600_000]);
    expect(EXPERIENCE_DRAIN_DEADLINE_MS).toBeGreaterThanOrEqual(1_000);
    expect(EXPERIENCE_DRAIN_DEADLINE_MS).toBeLessThanOrEqual(10_000);
  });
});

describe("nødbremsen: prosjektoren hoppes over når bremsen er på eller ulesbar; oppryddingen (kun sletting) kjører likevel", () => {
  const fakeProc = { once: () => undefined, off: () => undefined, kill: () => true, pid: 1 } as unknown as NonNullable<ExperienceLedgerDeps["proc"]>;
  const run = async (killSwitch: ExperienceLedgerDeps["killSwitch"]) => {
    let connects = 0;
    const pool = { connect: async () => { connects += 1; throw new Error("ingen database i denne testen"); } } as unknown as ExperienceLedgerDeps["pool"];
    const lines: Array<Record<string, unknown>> = [];
    const ledger = createExperienceLedger({ env: { [EXPERIENCE_FLAG]: "true" }, pool, gateway: { get: () => undefined }, killSwitch, tenantId: "tenant-syn", log: (l) => lines.push(l), proc: fakeProc })!;
    await ledger.projector.tick();
    const afterProjector = connects;
    await ledger.retention.tick();
    await ledger.stop();
    return { afterProjector, total: connects, lines };
  };

  it("bremsen PÅ: prosjektoren kontakter ikke databasen; oppryddingen gjør det (og en databasefeil logges uten å kaste)", async () => {
    const result = await run({ isActiveDurable: async () => true });
    expect(result.afterProjector).toBe(0);
    expect(result.total).toBeGreaterThan(0);
    expect(result.lines.map((l) => l["msg"])).toContain("ci_experience_retention_failed");
    expect(result.lines.map((l) => l["msg"])).not.toContain("ci_experience_projection_failed");
  });

  it("bremsen ULESBAR: prosjektoren hoppes over (fail closed)", async () => {
    const result = await run({ isActiveDurable: async () => { throw new Error("ulesbar"); } });
    expect(result.afterProjector).toBe(0);
  });

  it("bremsen AV: prosjektoren kontakter databasen (positiv kontroll)", async () => {
    const result = await run({ isActiveDurable: async () => false });
    expect(result.afterProjector).toBeGreaterThan(0);
    expect(result.lines.map((l) => l["msg"])).toContain("ci_experience_projection_failed");
  });
});

describe("oppbevaringsvinduene", () => {
  it("situasjonsloggens konfigurerte vindu kan bare gjøre registerets vindu kortere enn kildens eget (jobben og kommandolinjen bruker samme funksjon)", () => {
    const source = experienceRetentionWindows({}).situation_signal_log;
    expect(source).toBe(30);
    expect(experienceRetentionWindows({ JARVIS_SITUATION_LOG_RETENTION_DAYS: "10" }).situation_signal_log).toBe(10);
    expect(experienceRetentionWindows({ JARVIS_SITUATION_LOG_RETENTION_DAYS: "90" }).situation_signal_log).toBe(source);
  });
});

describe("nedstenging", () => {
  it("oppstarten melder registeret på nedstengingen (SIGTERM og SIGINT), og `stop` melder det av igjen", async () => {
    const calls: string[] = [];
    const proc = { once: (signal: string) => { calls.push(`once:${signal}`); }, off: (signal: string) => { calls.push(`off:${signal}`); }, kill: () => true, pid: 1 } as unknown as NonNullable<ExperienceLedgerDeps["proc"]>;
    const pool = { connect: async () => { throw new Error("ingen database i denne testen"); } } as unknown as ExperienceLedgerDeps["pool"];
    const ledger = startExperienceLedger({ env: { [EXPERIENCE_FLAG]: "true" }, pool, gateway: { get: () => undefined }, killSwitch: { isActiveDurable: async () => true }, tenantId: "tenant-syn", log: () => undefined, proc })!;
    expect([...calls].sort()).toEqual(["once:SIGINT", "once:SIGTERM"]);
    await ledger.stop();
    expect([...calls].sort()).toEqual(["off:SIGINT", "off:SIGTERM", "once:SIGINT", "once:SIGTERM"]);
  });
});

describe("faktaportene: kun lukkede fakta, og manglende fakta utelates (aldri gjettes)", () => {
  const tool = (partial: Partial<ToolDefinition>): ToolDefinition => ({ tool_id: "home-assistant", action: "critical_switch", capability_class: "D", ...partial }) as ToolDefinition;

  it("verified_on_success er sann KUN for klasse D med etterlesing og predikat eller slettesjekk", () => {
    const predicate = (): boolean => true;
    expect(toolFactsOf(tool({ preflight_action: "get", postcondition_predicate: predicate })).verified_on_success).toBe(true);
    expect(toolFactsOf(tool({ preflight_action: "get", postcondition_target_absent: true })).verified_on_success).toBe(true);
    expect(toolFactsOf(tool({ preflight_action: "get" })).verified_on_success).toBe(false);
    expect(toolFactsOf(tool({ postcondition_predicate: predicate })).verified_on_success).toBe(false);
    expect(toolFactsOf(tool({ preflight_action: "get", postcondition_predicate: predicate, class_d_profile: "outbound_message" })).verified_on_success).toBe(false);
    expect(toolFactsOf(tool({ capability_class: "C", preflight_action: "get", postcondition_predicate: predicate })).verified_on_success).toBe(false);
    expect(toolFactsOf(tool({ capability_class: "A", preflight_action: "get", postcondition_predicate: predicate })).verified_on_success).toBe(false);
  });

  it("sensitiviteten følger manifestet, og finansnavnerom er alltid SECRET_RESTRICTED", () => {
    expect(toolFactsOf(tool({ tool_id: "finance_stripe", action: "list_charges", capability_class: "A" })).data_sensitivity).toBe("SECRET_RESTRICTED");
    expect(toolFactsOf(tool({ tool_id: "business", action: "list_companies", capability_class: "A" })).data_sensitivity).toBe("BUSINESS_CONFIDENTIAL");
    expect(toolFactsOf(tool({ tool_id: "business", action: "list_companies", capability_class: "A" })).action_class).toBe("A");
    expect(toolFactsOf(tool({ tool_id: "executive", action: "get_memory_center", capability_class: "A" })).data_sensitivity).toBe("PRIVATE");
    expect(toolFactsOf(tool({ tool_id: "executive", action: "get_value_center", capability_class: "A" })).data_sensitivity).toBe("SECRET_RESTRICTED");
  });

  it("jobbfakta: slettet kontrakt, ukjent form og kontrakt uten inndata gir ingen sensitivitet", () => {
    expect(taskFactsOf(null)).toEqual({ erased: false, memory_spaces: [] });
    expect(taskFactsOf("tekst")).toEqual({ erased: false, memory_spaces: [] });
    expect(taskFactsOf({ erased: true, agent_profile: "executive" })).toEqual({ erased: true, memory_spaces: [] });
    const noInput = taskFactsOf({ goal: "x", allowed_memory_spaces: ["business"] });
    expect(noInput).toEqual({ erased: false, memory_spaces: ["business"] });
    const full = taskFactsOf({ goal: "Lag en oversikt", agent_profile: "research", allowed_memory_spaces: ["business", 7], input: { data: {} } });
    expect(full.memory_spaces).toEqual(["business"]);
    expect(full.agent_profile).toBe("research");
    expect(full.data_sensitivity).toBeDefined();
  });

  it("signalfakta: begrensede domener utelates, ukjent regel gir ingen sensitivitet, kjent regel følger rommet", () => {
    expect(signalFactsOf({ source: "health", event_type: "sleep_duration_deviation", domain: "health", memory_space: "personal" })).toEqual({ restricted: true });
    expect(signalFactsOf({ source: "vision", event_type: "motion_detected", domain: "vision", memory_space: "home" })).toEqual({ restricted: true });
    expect(signalFactsOf({ source: "home_assistant", event_type: "ukjent_hendelse", domain: "home", memory_space: "home" })).toEqual({ restricted: false });
    expect(signalFactsOf({ source: "ukjent_kilde", event_type: "water_leak", domain: "home", memory_space: "home" })).toEqual({ restricted: false });
    // Uten regel: domenet eller kilden alene utelater.
    expect(signalFactsOf({ source: "home_assistant", event_type: "ukjent_hendelse", domain: "health", memory_space: "home" })).toEqual({ restricted: true });
    expect(signalFactsOf({ source: "vision", event_type: "ukjent_hendelse", domain: "home", memory_space: "home" })).toEqual({ restricted: true });
    const known = signalFactsOf({ source: "home_assistant", event_type: "water_leak", domain: "home", memory_space: "home" });
    expect(known).toEqual({ restricted: false, data_sensitivity: classifyContentSensitivity({ memory_spaces: ["home"] }).sensitivity });
  });

  it("portene bruker den registrerte definisjonen og aldri et ukjent verktøy", () => {
    const ports = createExperiencePorts({ get: (id, action) => (id === "business" && action === "list_companies" ? tool({ tool_id: "business", action: "list_companies", capability_class: "A" }) : undefined) });
    expect(ports.toolFacts("business", "list_companies")?.action_class).toBe("A");
    expect(ports.toolFacts("business", "finnes_ikke")).toBeUndefined();
    expect(ports.spaceSensitivity("business")).toBe(classifyContentSensitivity({ memory_spaces: ["business"] }).sensitivity);
  });
});
