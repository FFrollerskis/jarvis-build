import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { STEPUP_BOUND_FLAG_GROUPS } from "../../../../packages/contracts/src/stepup-binding.ts";
import { GUARD_MODE_ROWS, RUNTIME_GUARD_SWITCHES } from "../../../../apps/api/src/guard-modes.ts";
import { MIGRATE_GUARD_SWITCHES } from "../../../../apps/api/src/guard-switches.ts";
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS } from "../../../../apps/api/src/control-center/shared.ts";
import { SITUATION_FLAG_NAMES } from "../../../situations/src/flags.ts";
import { PERSONAL_FLAG_NAMES } from "../../../tool-gateway/src/personal/flags.ts";
import type { System } from "../../src/index.ts";
import { REPO_ROOT, SERVICE_ENV_PATH } from "../../src/paths.ts";
import { loadProfile } from "../../src/profile.ts";
import { VENDOR_REGISTRARS } from "../../src/world/vendors/index.ts";
import { platformDbFlags, prepareFullRuntime } from "../support/full-runtime.ts";
import { BOOTABLE_SERVICES, checkGates, checkRuntimeEnv, codeDerivedFlags, collectReadSites, type GateInput, type GatesFile } from "../support/gates-rules.ts";

const gates = JSON.parse(readFileSync(join(REPO_ROOT, "config/system/gates.json"), "utf8")) as GatesFile;
const serviceEnv = ((await import(pathToFileURL(SERVICE_ENV_PATH).href)) as { SERVICE_ENV: Record<string, readonly string[]> }).SERVICE_ENV;
const readSites = collectReadSites(REPO_ROOT, new Set(Object.values(serviceEnv).flat()));

/** Flaggene produksjonskoden erklærer i konstant-kart: lesestedene bruker kartnøkkelen, så navnet alene viser ingen bryter. */
const DECLARED_FLAG_MAPS = [CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS, SITUATION_FLAG_NAMES, PERSONAL_FLAG_NAMES].flatMap((map): string[] => Object.values(map));

const input: GateInput = {
  gates,
  serviceEnv,
  vendorIds: Object.keys(VENDOR_REGISTRARS),
  registrySwitches: [...GUARD_MODE_ROWS.map((row) => row.name), ...RUNTIME_GUARD_SWITCHES.map((spec) => spec.name), ...MIGRATE_GUARD_SWITCHES.map((spec) => spec.name), ...DECLARED_FLAG_MAPS],
  stepUpFlags: STEPUP_BOUND_FLAG_GROUPS.flatMap((group) => group.flags.map((flag) => flag.name)),
  readSites,
  full: loadProfile("full").sections,
  pinned: JSON.parse(readFileSync(join(REPO_ROOT, "modules/system/test/fixtures/non-flag-names.json"), "utf8")) as GateInput["pinned"]
};

/** En kopi av inndata med endringer (registeret kopieres dypt, så ingen selvtest påvirker en annen). */
function mutated(change: (copy: { gates: GatesFile & { flags: Record<string, GatesFile["flags"][string]> }; serviceEnv: Record<string, string[]>; readSites: Map<string, string[]>; full: Record<string, Record<string, string>> }) => void): string[] {
  const copy = {
    gates: structuredClone(gates) as GatesFile & { flags: Record<string, GatesFile["flags"][string]> },
    serviceEnv: Object.fromEntries(Object.entries(serviceEnv).map(([service, names]) => [service, [...names]])),
    readSites: new Map([...readSites].map(([name, lines]) => [name, [...lines]])),
    full: structuredClone(input.full) as Record<string, Record<string, string>>
  };
  change(copy);
  return checkGates({ ...input, ...copy });
}

describe("flaggregisteret config/system/gates.json", () => {
  it("er komplett (hver variabel i service-env er klassifisert), stemmer med koden og med full-profilen", () => {
    expect(checkGates(input)).toEqual([]);
  });

  it("kilden og tjenestene er faktisk lest (ikke en tom sammenligning)", () => {
    const names = new Set(Object.values(serviceEnv).flat());
    expect(names.size).toBeGreaterThan(400);
    expect(Object.keys(serviceEnv).sort()).toEqual(["api", "browser", "migrate", "voice", "worker"]);
    expect(Object.keys(gates.flags).length).toBeGreaterThan(80);
    const derived = codeDerivedFlags(input);
    // Ett navn fra hver kilde til utledningen: modusrad, step-up-gruppe, navnemønster og lesested.
    for (const name of ["JARVIS_MC_COMPANY_LOCK", "JARVIS_PERSONAL_FAMILY", "JARVIS_V2_PUSH_ENABLED", "JARVIS_CONNECTOR_DEBT_SECTION"]) expect(derived.has(name), name).toBe(true);
    for (const service of BOOTABLE_SERVICES) expect(Object.keys(input.full), service).toContain(service);
  });
});

/** Kjøretidsverdiene `full` faktisk får, komponert uten et kjørende system (kun en stubb: ingen prosesser, ingen nettverk). */
async function runtimeEnv(): Promise<Record<string, Record<string, string>>> {
  const tmp = mkdtempSync(join(tmpdir(), "jarvis-flags-"));
  const noop = (): void => undefined;
  const stub = {
    tmp, scanner: { addCanary: noop }, world: { url: "http://127.0.0.1:1", addVendor: noop }, vendors: { github: { setRepo: noop }, google: { expectOAuth: noop } },
    db: { owner: { tenantId: "tenant-stub" }, runAdminCli: async (): Promise<string> => "" }
  } as unknown as System;
  try {
    const platform = platformDbFlags();
    const runtime = await prepareFullRuntime(stub, { platformPassword: platform.password });
    return { api: runtime.api, worker: runtime.worker, migrate: platform.flags };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("kjøretidsverdiene til full (test/support/full-runtime.ts)", () => {
  it("setter kun det registeret forventer, og hvert runtime-flagg for tjenesten som leser det", async () => {
    const env = await runtimeEnv();
    expect(Object.keys(env["api"] ?? {}).length).toBeGreaterThan(20);
    expect(checkRuntimeEnv(gates, env)).toEqual([]);
  });

  it("selvtest: et fast flagg, en waivet kobling, et ukjent navn og et manglende runtime-flagg oppdages", async () => {
    const env = await runtimeEnv();
    Object.assign(env["api"] ?? {}, { JARVIS_OIDC: "on", JARVIS_NOTION_API_KEY: "x", JARVIS_SYS_UNKNOWN: "x" });
    delete env["worker"]?.["JARVIS_WATCHDOG_HEARTBEAT_URL"];
    expect(checkRuntimeEnv(gates, env)).toEqual([
      "runtime_env_sets_static_or_waived_flag:api:JARVIS_OIDC", "runtime_env_sets_waived_connector:api:JARVIS_NOTION_API_KEY", "runtime_env_unclassified:api:JARVIS_SYS_UNKNOWN",
      "runtime_flag_not_set:worker:JARVIS_WATCHDOG_HEARTBEAT_URL"
    ]);
  });
});

describe("flaggregisteret: selvtest (vakten kan bli rød)", () => {
  it("et NYTT flagg uten rad gjør vakten rød (både uklassifisert og ikke lest)", () => {
    const problems = mutated((copy) => copy.serviceEnv["api"]?.push("JARVIS_SYS_NEW_CAPABILITY_ENABLED"));
    expect(problems).toContain("unclassified:JARVIS_SYS_NEW_CAPABILITY_ENABLED");
  });

  it("et flagg som føres som konfigurasjon oppdages fra koden", () => {
    const problems = mutated((copy) => {
      copy.serviceEnv["api"]?.push("JARVIS_SYS_HIDDEN_SWITCH");
      (copy.gates.config as string[]).push("JARVIS_SYS_HIDDEN_SWITCH");
      copy.readSites.set("JARVIS_SYS_HIDDEN_SWITCH", ['const on = process.env["JARVIS_SYS_HIDDEN_SWITCH"] === "on";']);
    });
    expect(problems).toContain("flag_classified_as_config:JARVIS_SYS_HIDDEN_SWITCH");
  });

  it("konfigurasjon og infrastruktur er pinnet: et nytt navn der feller vakten selv når utledningen ikke ser en bryter, og en foreldet pinne oppdages", () => {
    for (const kind of ["config", "infra"] as const) {
      const problems = mutated((copy) => {
        copy.serviceEnv["api"]?.push("JARVIS_SYS_QUIET_LEVEL");
        (copy.gates[kind] as string[]).push("JARVIS_SYS_QUIET_LEVEL");
        copy.readSites.set("JARVIS_SYS_QUIET_LEVEL", ['const level = Number(env["JARVIS_SYS_QUIET_LEVEL"]);']);
      });
      expect(problems).toEqual([`${kind}_not_pinned:JARVIS_SYS_QUIET_LEVEL`]);
    }
    expect(mutated((copy) => (copy.gates.config as string[]).splice(copy.gates.config.indexOf("JARVIS_BRIEF_HOUR"), 1))).toContain("config_pin_stale:JARVIS_BRIEF_HOUR");
  });

  it("et flagg fra konstant-kartene som føres som konfigurasjon oppdages, selv uten et lesested som ser ut som en bryter", () => {
    for (const name of ["JARVIS_CONTROL_CENTER_FINANCE", "JARVIS_CONTROL_GOLDEN_SUITE", "JARVIS_SITUATION_HOME", "JARVIS_PERSONAL_CAR"]) {
      const problems = mutated((copy) => {
        delete copy.gates.flags[name];
        (copy.gates.config as string[]).push(name);
        copy.readSites.set(name, [`x: "${name}",`]);
      });
      expect(problems, name).toContain(`flag_classified_as_config:${name}`);
    }
  });

  it("et flagg som mangler i full-profilen, eller har annen verdi der, oppdages", () => {
    expect(mutated((copy) => delete copy.full["api"]?.["JARVIS_OIDC"])).toContain("full_env_missing:JARVIS_OIDC:api:on");
    expect(mutated((copy) => Object.assign(copy.full["worker"] ?? {}, { JARVIS_CLASS_C_PIPELINE: "observe" }))).toContain("full_env_value_differs:worker:JARVIS_CLASS_C_PIPELINE");
    expect(mutated((copy) => Object.assign(copy.full["api"] ?? {}, { JARVIS_BUDGET_APPROVED: "true" }))).toContain("full_env_sets_waived_or_runtime:api:JARVIS_BUDGET_APPROVED");
    expect(mutated((copy) => Object.assign(copy.full["api"] ?? {}, { JARVIS_STRIPE_SECRET_KEY: "" }))).toContain("full_env_not_config:api:JARVIS_STRIPE_SECRET_KEY");
  });

  it("waiver uten grunn, uinnfridd avhengighet, ukjent fake og et lest reservert navn oppdages", () => {
    expect(mutated((copy) => (copy.gates.flags["JARVIS_STREAM_DEBUG"] = { services: ["api"], off: "", waiver: "av" }))).toContain("waiver_reason_too_short:JARVIS_STREAM_DEBUG");
    const unmet = mutated((copy) => (copy.gates.flags["JARVIS_SITUATION_HOME"] = { services: ["api"], off: "", full: "on", requires: ["JARVIS_SITUATION_SIGNALS=off"] }));
    expect(unmet).toContain("requires_unmet:JARVIS_SITUATION_HOME:JARVIS_SITUATION_SIGNALS=off");
    expect(mutated((copy) => (copy.gates.flags["JARVIS_OWNER_UI"] = { services: ["api"], off: "", full: "on" }))).toContain("stepup_requirement_missing:JARVIS_OWNER_UI");
    expect(mutated((copy) => Object.assign(copy.gates.connectors["notion"] ?? {}, { waiver: undefined, fake: "notion" }))).toContain("connector_unknown_fake:notion:notion");
    expect(mutated((copy) => copy.readSites.set("JARVIS_ZAPIER_API_KEY", ['const key = process.env["JARVIS_ZAPIER_API_KEY"];']))).toContain("reserved_is_read:JARVIS_ZAPIER_API_KEY");
    expect(mutated((copy) => (copy.gates.flags["JARVIS_EXPERTISE"] = { services: ["api"], off: "", full: "true" }))).toContain("services_mismatch:JARVIS_EXPERTISE:migrate");
  });
});
