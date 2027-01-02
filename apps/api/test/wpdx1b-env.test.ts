import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { EVENT_BACKBONE_FLAG, parseEventBackboneFlag, taskEventHooksFromEnv } from "../src/event-backbone.ts";
import { createEventConsumers, startEventConsumers, type EventConsumerDeps } from "../src/event-consumers.ts";

/**
 * WP-DX1b: flagget `JARVIS_EVENT_BACKBONE` og KOBLINGEN til riktige containere. Kjøretidsbeviset (ekte Postgres, ekte komposisjon) er systemharnessens `wpdx1b-flow.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const OFF = [undefined, "", "off"];
/** Et objekt som kaster ved ENHVER tilgang: beviser at en avslått kobling ikke rører avhengighetene. */
const untouchable = <T extends object>(label: string): T => new Proxy({}, { get: (_t, key) => { throw new Error(`${label} ble rørt: ${String(key)}`); } }) as T;
const offDeps = (value: string | undefined): EventConsumerDeps => ({
  env: { [EVENT_BACKBONE_FLAG]: value }, pool: untouchable("pool"), killSwitch: untouchable("killSwitch"), tenantId: "tenant-syn", ledger: untouchable<NonNullable<EventConsumerDeps["ledger"]>>("ledger"), proc: untouchable("proc")
});

describe("variabelen: api og worker, compose (tom = av) og `.env.example` (kommentert, AV)", () => {
  it("står i api- og worker-manifestet og ingen andre tjenester får den", () => {
    expect(EVENT_BACKBONE_FLAG).toBe("JARVIS_EVENT_BACKBONE");
    for (const service of ["api", "worker"] as const) expect(SERVICE_ENV[service], service).toContain(EVENT_BACKBONE_FLAG);
    for (const service of ["migrate", "voice", "browser"] as const) expect(SERVICE_ENV[service], service).not.toContain(EVENT_BACKBONE_FLAG);
  });

  it("compose har nøyaktig to linjer (api og worker), tom som standard, og `.env.example` kun som kommentar med AV", () => {
    const lines = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${EVENT_BACKBONE_FLAG}:`)).map((l) => l.trim());
    expect(lines).toEqual(Array(2).fill(`${EVENT_BACKBONE_FLAG}: "\${${EVENT_BACKBONE_FLAG}:-}"`));
    expect(raw(".env.example").split("\n").filter((l) => l.includes(EVENT_BACKBONE_FLAG))).toEqual([`# ${EVENT_BACKBONE_FLAG}=off`]);
  });

  it("navnet leses kun i koblingen (ikke i main.ts, worker-main.ts, konsumenten, CLI-en eller en modul)", () => {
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
    const hits = files.filter((f) => new RegExp(`["'\`]${EVENT_BACKBONE_FLAG}["'\`]`).test(code(readFileSync(f, "utf8")))).map((f) => f.slice(ROOT.length).replace(/^\//, ""));
    expect(hits).toEqual(["apps/api/src/event-backbone.ts"]);
  });

  it("api og worker bygger køen med terminalkroken; api starter konsumenten nøyaktig én gang (nødbrems, eierens tenant, registeret) og worker registrerer sjekken kun med flagget på", () => {
    const main = code(raw("apps/api/src/main.ts"));
    const worker = code(raw("apps/api/src/worker-main.ts"));
    for (const [name, source] of [["main.ts", main], ["worker-main.ts", worker]] as const) {
      expect([...source.matchAll(/new PgTaskQueue\(([^;]*)\);/g)].map((m) => m[1]), name).toEqual(["pool, taskEventHooksFromEnv(process.env, ownerTenants)"]);
    }
    const calls = [...main.matchAll(/startEventConsumers\(([^;]*)\);/g)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
    expect(calls).toEqual(["{ pool, env: process.env, killSwitch, tenantId: owner.tenant_id, ledger: experienceLedger }"]);
    expect(worker.match(/startEventConsumers|createEventConsumers/)).toBeNull();
    expect(worker).toContain("if (parseEventBackboneFlag(process.env)) watchdog.register(eventConsumerHealthCheck(pool, owner.tenant_id));");
  });
});

describe("flagget: AV som standard, kun eksakt «on» slår på, alt annet nekter oppstart", () => {
  it("usatt, tom og «off» er av; «on» er på", () => {
    for (const value of OFF) expect(parseEventBackboneFlag({ [EVENT_BACKBONE_FLAG]: value }), String(value)).toBe(false);
    expect(parseEventBackboneFlag({ [EVENT_BACKBONE_FLAG]: "on" })).toBe(true);
  });

  it("ukjente verdier KASTER uten å gjengi verdien", () => {
    const secretish = ["super", "hemmelig", "verdi"].join("-");
    for (const value of ["true", "ON", "On", "1", "yes", " on", "on ", "OFF", "false", "enabled", "observe", secretish]) {
      expect(() => parseEventBackboneFlag({ [EVENT_BACKBONE_FLAG]: value }), value).toThrow(/event_backbone_flag_invalid/);
    }
    let message = "";
    try {
      parseEventBackboneFlag({ [EVENT_BACKBONE_FLAG]: secretish });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("event_backbone_flag_invalid");
    expect(message).not.toContain(secretish);
  });

  it("AV: ingen krok på køen, og konsumenten rører verken pool, register, nødbrems eller prosess og starter ingen timer", () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    try {
      for (const value of OFF) {
        expect(taskEventHooksFromEnv({ [EVENT_BACKBONE_FLAG]: value }, ["tenant-syn"]), String(value)).toBeUndefined();
        expect(createEventConsumers(offDeps(value)), String(value)).toBeUndefined();
        expect(startEventConsumers(offDeps(value)), String(value)).toBeUndefined();
      }
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
    }
  });

  it("PÅ: køen får en krok", () => {
    expect(taskEventHooksFromEnv({ [EVENT_BACKBONE_FLAG]: "on" }, ["tenant-syn"])?.onTerminal).toBeTypeOf("function");
  });

  it("ugyldig verdi stopper koblingen før noe er rørt", () => {
    expect(() => taskEventHooksFromEnv({ [EVENT_BACKBONE_FLAG]: "true" }, ["tenant-syn"])).toThrow(/event_backbone_flag_invalid/);
    expect(() => startEventConsumers(offDeps("true"))).toThrow(/event_backbone_flag_invalid/);
  });

  it("PÅ uten erfaringsregisteret: ingen konsument (kun en logglinje), uten å røre database eller prosess", () => {
    const lines: Array<Record<string, unknown>> = [];
    const result = createEventConsumers({ env: { [EVENT_BACKBONE_FLAG]: "on" }, pool: untouchable("pool"), killSwitch: untouchable("killSwitch"), tenantId: "tenant-syn", ledger: undefined, proc: untouchable("proc"), log: (line) => lines.push(line) });
    expect(result).toBeUndefined();
    expect(lines).toEqual([{ msg: "event_consumers_idle", reason: "experience_ledger_off" }]);
  });
});
