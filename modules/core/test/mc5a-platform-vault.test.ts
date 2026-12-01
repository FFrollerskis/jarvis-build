import { describe, expect, it } from "vitest";
import {
  PLATFORM_DENIAL_REASONS, PlatformRegistryError, PlatformVault, reconcileRegistryWithVault, type PlatformActorInput, type PlatformEnvironment, type PlatformSecretEntry, type PlatformSecretListResult, type PlatformSecretLocator,
  type PlatformSecretInspectResult, type PlatformSecretProvider, type PlatformSecretReadResult, type PlatformVaultRegistry, type VaultPresence
} from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K4/VT2): `PlatformVault`-fasaden og avstemmingen - uten database og uten nettverk (registeret og provideren er smale stubber i TESTEN, ingen i src). Bevist: ALLE nektelsesveier stopper FOER
 * ett eneste kall mot vaulten, hver nektelse revideres, verdien finnes kun i `found`, uten spor (bruk ikke registrert) gis ingen verdi, og ingenting kaster.
 */
const CANARY = ["kanari-verdi", "7f3a9c2e41b8d605"].join("-");
const NOW = new Date("2026-12-01T12:00:00.000Z");
const CALLER = { service: "platform-plane", actor: { kind: "service", id: "platform-plane", source: "platform_vault", task_id: "task-1", session_id: "session-1" } satisfies PlatformActorInput };

function entry(over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry {
  return {
    platform_secret_id: "prod.dns-token", environment: "prod", category: "dns", display_name: "DNS token", purpose: "Syntetisk", owner_role: "platform_owner", storage: "platform_vault", vault_path: "/dns",
    vault_key: "DNS_TOKEN", legacy_ref: null, legacy_removed_at: null, allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", max_age_days_override: null, break_glass_policy: "none",
    status: "active", rotation_due_reason: null, last_rotated_at: NOW, last_used_at: null, last_used_by_service: null, retired_at: null, version: 1, created_at: NOW, updated_at: NOW,
    created_by: "person:owner", updated_by: "person:owner", ...over
  };
}

interface Calls { reads: PlatformSecretLocator[]; inspects: PlatformSecretLocator[]; lists: string[]; uses: Array<[string, string]>; denials: Array<[string, string, string]> }

function rig(opts: {
  entries?: PlatformSecretEntry[]; providerEnv?: PlatformEnvironment; read?: (l: PlatformSecretLocator) => PlatformSecretReadResult | Promise<PlatformSecretReadResult>;
  inspect?: (l: PlatformSecretLocator) => PlatformSecretInspectResult | Promise<PlatformSecretInspectResult>; list?: (path: string) => PlatformSecretListResult | Promise<PlatformSecretListResult>;
  recordUse?: () => Promise<{ recorded: boolean }>; recordDenied?: () => Promise<void>; get?: () => Promise<PlatformSecretEntry | null>; listEntries?: () => Promise<PlatformSecretEntry[]>;
}): { vault: PlatformVault; calls: Calls } {
  const entries = opts.entries ?? [entry()];
  const calls: Calls = { reads: [], inspects: [], lists: [], uses: [], denials: [] };
  const registry = {
    get: async (id: string) => (opts.get ? opts.get() : (entries.find((e) => e.platform_secret_id === id) ?? null)),
    list: async () => (opts.listEntries ? opts.listEntries() : entries),
    recordUse: async (id: string, service: string) => {
      calls.uses.push([id, service]);
      return opts.recordUse ? opts.recordUse() : { recorded: true };
    },
    recordDenied: async (id: string, service: string, reason: string) => {
      calls.denials.push([id, service, reason]);
      if (opts.recordDenied) await opts.recordDenied();
    }
  } as unknown as PlatformVaultRegistry;
  const provider: PlatformSecretProvider = {
    name: "stub", environment: opts.providerEnv ?? "prod", health: "unknown",
    read: async (l) => { calls.reads.push(l); return opts.read ? opts.read(l) : { status: "found", value: CANARY }; },
    inspect: async (l) => { calls.inspects.push(l); return opts.inspect ? opts.inspect(l) : { status: "present", metadata: { path: l.path, key: l.key, version: 3, created_at: null, updated_at: "2026-11-30T10:00:00.000Z" } }; },
    list: async (_env, path) => { calls.lists.push(path); return opts.list ? opts.list(path) : { status: "ok", secrets: [], truncated: false, skipped: 0 }; },
    check: async () => ({ status: "ok" })
  };
  return { vault: new PlatformVault(registry, provider), calls };
}

describe("A: resolve leverer verdien kun til en tillatt tjeneste, og registrerer bruken", () => {
  it("tillatt: found med verdien, ett kall mot vaulten med oppfoeringens EGEN lokator, og bruken registrert for (id, tjeneste)", async () => {
    const { vault, calls } = rig({});
    const r = await vault.resolve("prod.dns-token", CALLER);
    expect(r).toEqual({ status: "found", value: CANARY });
    expect(calls.reads).toEqual([{ environment: "prod", path: "/dns", key: "DNS_TOKEN" }]);
    expect(calls.uses).toEqual([["prod.dns-token", "platform-plane"]]);
    expect(calls.denials).toEqual([]);
  });

  it("rotation_due er fortsatt levende (verdien leveres - rotasjon er en plikt, ikke en sperre)", async () => {
    const { vault } = rig({ entries: [entry({ status: "rotation_due", rotation_due_reason: "max_age" })] });
    expect((await vault.resolve("prod.dns-token", CALLER)).status).toBe("found");
  });

  it("den som bruker verdien er identifisert: tjenestenavn og aktoer sendes uendret til registeret (regel 4)", async () => {
    let seen: unknown = null;
    const registry = {
      get: async () => entry(), list: async () => [], recordDenied: async () => undefined,
      recordUse: async (...args: unknown[]) => { seen = args; return { recorded: true }; }
    } as unknown as PlatformVaultRegistry;
    const v = new PlatformVault(registry, { name: "s", environment: "prod", health: "unknown", read: async () => ({ status: "found", value: CANARY }), inspect: async () => ({ status: "absent" }), list: async () => ({ status: "ok", secrets: [], truncated: false, skipped: 0 }), check: async () => ({ status: "ok" }) });
    await v.resolve("prod.dns-token", CALLER);
    expect(seen).toEqual(["prod.dns-token", "platform-plane", CALLER.actor]);
  });
});

describe("B: hver nektelse skjer FOER vaulten spoerres, og revideres med en fast aarsakskode", () => {
  const cases: Array<[string, PlatformSecretEntry | null, string, Partial<{ providerEnv: PlatformEnvironment; service: string }>]> = [
    ["ukjent id", null, "unknown_secret", {}],
    ["annet miljoe enn providerens (dev-leser mot prod-oppfoering)", entry(), "environment_mismatch", { providerEnv: "dev" }],
    ["avviklet", entry({ status: "retired", retired_at: NOW }), "retired", {}],
    ["ikke flyttet til vaulten (not_migrated)", entry({ status: "not_migrated" }), "not_migrated", {}],
    ["host_env (rot-hemmelighet utenfor vaulten)", entry({ storage: "host_env", vault_path: null, vault_key: null }), "not_in_vault", {}],
    ["offline_escrow", entry({ storage: "offline_escrow", vault_path: null, vault_key: null }), "not_in_vault", {}],
    ["vault-oppfoering uten referanse", entry({ vault_path: null, vault_key: null }), "no_vault_reference", {}],
    ["tjenesten er ikke i allowed_services", entry(), "service_not_allowed", { service: "migrate" }]
  ];
  for (const [name, e, reason, extra] of cases) {
    it(`${name} -> denied(${reason}), vaulten aldri spurt, revidert`, async () => {
      const { vault, calls } = rig({ entries: e === null ? [] : [e], ...(extra.providerEnv ? { providerEnv: extra.providerEnv } : {}) });
      const r = await vault.resolve("prod.dns-token", { ...CALLER, service: extra.service ?? CALLER.service });
      expect(r).toEqual({ status: "denied", reason, audited: true });
      expect(calls.reads).toEqual([]);
      expect(calls.inspects).toEqual([]);
      expect(calls.uses).toEqual([]);
      expect(calls.denials).toEqual([["prod.dns-token", extra.service ?? "platform-plane", reason]]);
    });
  }

  it("fasadens nektelsesgrunner er NOYAKTIG registerets lukkede revisjonsliste (grunnene over + not_available fra bruksregistreringen): ingen fritekst, ingen ubrukt grunn", () => {
    expect([...new Set([...cases.map(([, , reason]) => reason), "not_available"])].sort()).toEqual([...PLATFORM_DENIAL_REASONS].sort());
  });

  it("ugyldig tjenestenavn og ugyldig aktoer nektes uten aa spoerre registeret eller vaulten (ingenting kan revideres uten gyldig merking)", async () => {
    const { vault, calls } = rig({});
    expect(await vault.resolve("prod.dns-token", { service: "Platform Plane!", actor: CALLER.actor })).toEqual({ status: "denied", reason: "invalid_service", audited: false });
    expect(await vault.resolve("prod.dns-token", { service: "platform-plane", actor: { kind: "robot", id: "x", source: "y" } })).toEqual({ status: "denied", reason: "invalid_actor", audited: false });
    expect(calls).toEqual({ reads: [], inspects: [], lists: [], uses: [], denials: [] });
  });

  it("en nektelse som ikke kan revideres er FORTSATT en nektelse (audited=false, ingen verdi)", async () => {
    const { vault, calls } = rig({ entries: [entry({ status: "retired" })], recordDenied: async () => { throw new Error("db nede"); } });
    const r = await vault.resolve("prod.dns-token", CALLER);
    expect(r).toEqual({ status: "denied", reason: "retired", audited: false });
    expect(calls.reads).toEqual([]);
  });

  it("tenant-runtime-tjenester kan aldri tillates: selv om en oppfoering (mot CHECK) hadde api i listen, nekter ikke fasaden annet enn listen - CHECK i databasen er sperren (se skjematest)", async () => {
    // Dokumenterer arbeidsdelingen: fasaden stoler paa allowed_services; at listen aldri kan inneholde api/worker haandheves av migrasjon 172 (CHECK) og validatoren.
    const { vault } = rig({ entries: [entry({ allowed_services: ["api"] })] });
    expect((await vault.resolve("prod.dns-token", { ...CALLER, service: "platform-plane" })).status).toBe("denied");
  });
});

describe("C: leverandorens utfall og fail-closed uten spor", () => {
  it("vaulten har ikke verdien -> absent (drift), ingen bruk registrert", async () => {
    const { vault, calls } = rig({ read: () => ({ status: "absent" }) });
    expect(await vault.resolve("prod.dns-token", CALLER)).toEqual({ status: "absent" });
    expect(calls.uses).toEqual([]);
  });

  it("vaulten utilgjengelig -> unavailable med leverandorens fastkode, ingen bruk registrert", async () => {
    for (const reason of ["auth_failed", "forbidden", "unreachable", "http_error", "invalid_response", "environment_mismatch", "invalid_locator"] as const) {
      const { vault, calls } = rig({ read: () => ({ status: "unavailable", reason }) });
      expect(await vault.resolve("prod.dns-token", CALLER)).toEqual({ status: "unavailable", reason });
      expect(calls.uses).toEqual([]);
    }
  });

  it("bruken kan ikke registreres -> verdien FORKASTES (unavailable: registry_unavailable), aldri levert uten spor", async () => {
    const { vault, calls } = rig({ recordUse: async () => { throw new Error("connection terminated"); } });
    const r = await vault.resolve("prod.dns-token", CALLER);
    expect(r).toEqual({ status: "unavailable", reason: "registry_unavailable" });
    expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(calls.reads.length).toBe(1);
  });

  it("tilstanden endret seg mellom oppslag og registrering (registeret sier service_not_allowed/not_available) -> denied, verdien forkastet", async () => {
    for (const code of ["service_not_allowed", "not_available"] as const) {
      const { vault, calls } = rig({ recordUse: async () => { throw new PlatformRegistryError(code); } });
      const r = await vault.resolve("prod.dns-token", CALLER);
      expect(r).toEqual({ status: "denied", reason: code, audited: true });
      expect(JSON.stringify(r)).not.toContain(CANARY);
      expect(calls.denials).toEqual([["prod.dns-token", "platform-plane", code]]);
    }
  });

  it("registeret nede ved oppslag -> unavailable (vaulten aldri spurt)", async () => {
    const { vault, calls } = rig({ get: async () => { throw new Error("db nede"); } });
    expect(await vault.resolve("prod.dns-token", CALLER)).toEqual({ status: "unavailable", reason: "registry_unavailable" });
    expect(calls.reads).toEqual([]);
  });

  it("en provider som bryter kontrakten og kaster blir unavailable(unreachable) - fasaden kaster aldri", async () => {
    const { vault } = rig({ read: () => { throw new Error(`boom ${CANARY}`); } });
    const r = await vault.resolve("prod.dns-token", CALLER);
    expect(r).toEqual({ status: "unavailable", reason: "unreachable" });
    expect(JSON.stringify(r)).not.toContain(CANARY);
  });

  it("ingen annen status enn found baerer verdien (JSON-bevis over alle utfall)", async () => {
    const outcomes = [
      await rig({ read: () => ({ status: "absent" }) }).vault.resolve("prod.dns-token", CALLER),
      await rig({ read: () => ({ status: "unavailable", reason: "http_error" }) }).vault.resolve("prod.dns-token", CALLER),
      await rig({ entries: [] }).vault.resolve("prod.dns-token", CALLER),
      await rig({ recordUse: async () => { throw new Error("x"); } }).vault.resolve("prod.dns-token", CALLER)
    ];
    for (const o of outcomes) expect(JSON.stringify(o)).not.toContain(CANARY);
  });
});

describe("D: verifyInVault (grunnlaget for markMigrated(vault_verified)) leser aldri verdien", () => {
  it("present gir versjon og endret-tidspunkt fra metadata; absent/unavailable gjennomsendes; vaulten spoerres via inspect, aldri read", async () => {
    const present = rig({});
    expect(await present.vault.verifyInVault("prod.dns-token")).toEqual({ status: "present", version: 3, updated_at: "2026-11-30T10:00:00.000Z" });
    expect(present.calls.reads).toEqual([]);
    expect(present.calls.inspects).toEqual([{ environment: "prod", path: "/dns", key: "DNS_TOKEN" }]);
    expect(await rig({ inspect: () => ({ status: "absent" }) }).vault.verifyInVault("prod.dns-token")).toEqual({ status: "absent" });
    expect(await rig({ inspect: () => ({ status: "unavailable", reason: "unreachable" }) }).vault.verifyInVault("prod.dns-token")).toEqual({ status: "unavailable", reason: "unreachable" });
  });

  it("ikke anvendelig: ukjent, annet miljoe, avviklet, utenfor vaulten, uten referanse - vaulten aldri spurt", async () => {
    const cases: Array<[PlatformSecretEntry | null, string, PlatformEnvironment?]> = [
      [null, "unknown_secret"], [entry(), "environment_mismatch", "staging"], [entry({ status: "retired" }), "retired"],
      [entry({ storage: "host_env", vault_path: null, vault_key: null }), "not_in_vault"], [entry({ vault_path: null, vault_key: null }), "no_vault_reference"]
    ];
    for (const [e, reason, env] of cases) {
      const { vault, calls } = rig({ entries: e === null ? [] : [e], ...(env ? { providerEnv: env } : {}) });
      expect(await vault.verifyInVault("prod.dns-token")).toEqual({ status: "not_applicable", reason });
      expect(calls.inspects).toEqual([]);
    }
  });

  it("not_migrated er ANVENDELIG (det er nettopp da bekreftelsen gjoeres)", async () => {
    const { vault } = rig({ entries: [entry({ status: "not_migrated" })] });
    expect((await vault.verifyInVault("prod.dns-token")).status).toBe("present");
  });

  it("registeret nede -> unavailable; kaster aldri", async () => {
    const { vault } = rig({ get: async () => { throw new Error("db nede"); } });
    expect(await vault.verifyInVault("prod.dns-token")).toEqual({ status: "unavailable", reason: "registry_unavailable" });
  });
});

describe("E: reconcileRegistryWithVault (ren)", () => {
  const e = (id: string, over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry => entry({ platform_secret_id: id, vault_key: id.replace(/^prod\./, "").toUpperCase().replace(/-/g, "_"), ...over });
  const present = new Map<string, VaultPresence>();

  it("tom registry og tom vault gir en tom rapport med fast skjema", () => {
    expect(reconcileRegistryWithVault("prod", [], present, { items: [], unavailable_paths: [], skipped: 0 })).toEqual({
      schema: "platform-vault-reconcile/v1", environment: "prod", missing_in_vault: [], not_migrated_but_present: [], unknown_presence: [], orphans_in_vault: [], inventory_unavailable_paths: [], inventory_skipped: 0, checked: 0
    });
  });

  it("missing: aktiv/rotation_due som vaulten ikke har; not_migrated som vaulten ikke har er FORVENTET (ingen funn)", () => {
    const entries = [e("prod.a-key"), e("prod.b-key", { status: "rotation_due" }), e("prod.c-key", { status: "not_migrated" })];
    const r = reconcileRegistryWithVault("prod", entries, new Map([["prod.a-key", "absent"], ["prod.b-key", "absent"], ["prod.c-key", "absent"]]), null);
    expect(r.missing_in_vault).toEqual(["prod.a-key", "prod.b-key"]);
    expect(r.not_migrated_but_present).toEqual([]);
    expect(r.checked).toBe(3);
  });

  it("not_migrated_but_present: eieren har flyttet verdien uten aa bekrefte", () => {
    const r = reconcileRegistryWithVault("prod", [e("prod.a-key", { status: "not_migrated" }), e("prod.b-key")], new Map([["prod.a-key", "present"], ["prod.b-key", "present"]]), null);
    expect(r.not_migrated_but_present).toEqual(["prod.a-key"]);
    expect(r.missing_in_vault).toEqual([]);
  });

  it("unknown: et avbrudd (eller manglende presence-svar) er IKKE «fravaerende»", () => {
    const r = reconcileRegistryWithVault("prod", [e("prod.a-key"), e("prod.b-key")], new Map([["prod.a-key", "unknown"]]), null);
    expect(r.unknown_presence).toEqual(["prod.a-key", "prod.b-key"]);
    expect(r.missing_in_vault).toEqual([]);
  });

  it("orphans: nokler i vaulten uten levende oppfoering; sortert; kjente nokler og andre miljoeer er ikke orphans", () => {
    const entries = [e("prod.a-key", { vault_path: "/dns" }), e("prod.gone-key", { status: "retired", vault_key: "GONE_KEY", vault_path: "/dns" })];
    const r = reconcileRegistryWithVault("prod", entries, new Map([["prod.a-key", "present"]]), {
      items: [{ environment: "prod", path: "/dns", key: "Z_STRAY" }, { environment: "prod", path: "/dns", key: "A_KEY" }, { environment: "prod", path: "/dns", key: "GONE_KEY" }, { environment: "dev", path: "/dns", key: "OTHER_ENV" }, { environment: "prod", path: "/", key: "ROOT_STRAY" }],
      unavailable_paths: ["/infra", "/backup"], skipped: 2
    });
    expect(r.orphans_in_vault).toEqual([
      { environment: "prod", path: "/", key: "ROOT_STRAY" }, { environment: "prod", path: "/dns", key: "GONE_KEY" }, { environment: "prod", path: "/dns", key: "Z_STRAY" }
    ]);
    expect(r.inventory_unavailable_paths).toEqual(["/backup", "/infra"]);
    expect(r.inventory_skipped).toBe(2);
  });

  it("utenfor omfang: andre miljoeer, host_env/offline_escrow og avviklede teller ikke med i checked/missing/unknown", () => {
    const entries = [
      e("dev.a-key", { environment: "dev" }), e("prod.h-key", { storage: "host_env", vault_path: null, vault_key: null }), e("prod.o-key", { storage: "offline_escrow", vault_path: null, vault_key: null }),
      e("prod.r-key", { status: "retired" }), e("prod.ok-key")
    ];
    const r = reconcileRegistryWithVault("prod", entries, new Map([["prod.ok-key", "present"]]), null);
    expect(r).toMatchObject({ checked: 1, missing_in_vault: [], unknown_presence: [], not_migrated_but_present: [] });
  });

  it("ingen verdier eller noekkelnavn utover id-er/refs: rapporten er ren metadata", () => {
    const r = reconcileRegistryWithVault("prod", [e("prod.a-key")], new Map([["prod.a-key", "present"]]), { items: [{ environment: "prod", path: "/dns", key: "A_KEY" }], unavailable_paths: [], skipped: 0 });
    expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(Object.keys(r).sort()).toEqual(["checked", "environment", "inventory_skipped", "inventory_unavailable_paths", "missing_in_vault", "not_migrated_but_present", "orphans_in_vault", "schema", "unknown_presence"]);
  });
});

describe("F: PlatformVault.reconcile (fasaden) - bruker inspect/list, aldri read", () => {
  it("avstemmer mot providerens svar: present/absent/unavailable, lister roten + registrerte mapper, og leser aldri en verdi", async () => {
    const entries = [
      entry({ platform_secret_id: "prod.a-key", vault_key: "A_KEY", vault_path: "/dns" }),
      entry({ platform_secret_id: "prod.b-key", vault_key: "B_KEY", vault_path: "/dns" }),
      entry({ platform_secret_id: "prod.c-key", vault_key: "C_KEY", vault_path: "/infra", status: "not_migrated" }),
      entry({ platform_secret_id: "prod.d-key", vault_key: "D_KEY", vault_path: "/infra" })
    ];
    const { vault, calls } = rig({
      entries,
      inspect: (l) => (l.key === "A_KEY" ? { status: "present", metadata: { path: l.path, key: l.key, version: 1, created_at: null, updated_at: null } } : l.key === "B_KEY" ? { status: "absent" } : l.key === "C_KEY" ? { status: "present", metadata: { path: l.path, key: l.key, version: 1, created_at: null, updated_at: null } } : { status: "unavailable", reason: "http_error" }),
      list: (path) => (path === "/dns" ? { status: "ok", secrets: [{ path, key: "A_KEY", version: 1, created_at: null, updated_at: null }, { path, key: "STRAY", version: 1, created_at: null, updated_at: null }], truncated: false, skipped: 0 } : path === "/" ? { status: "ok", secrets: [], truncated: true, skipped: 2 } : { status: "unavailable", reason: "forbidden" })
    });
    const r = await vault.reconcile();
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.report).toMatchObject({
      environment: "prod", checked: 4, missing_in_vault: ["prod.b-key"], not_migrated_but_present: ["prod.c-key"], unknown_presence: ["prod.d-key"],
      orphans_in_vault: [{ environment: "prod", path: "/dns", key: "STRAY" }], inventory_unavailable_paths: ["/infra"],
      // roten: 2 uten gyldig navn + en avkortet liste teller som 3 ufullstendige elementer: aldri stille «ingen orphans»
      inventory_skipped: 3
    });
    expect(calls.reads).toEqual([]);
    expect([...calls.lists].sort()).toEqual(["/", "/dns", "/infra"]);
  });

  it("andre miljoeer enn providerens avstemmes ikke (ingen kall for dem)", async () => {
    const { vault, calls } = rig({ entries: [entry({ platform_secret_id: "dev.x-key", environment: "dev", vault_key: "X_KEY" })] });
    const r = await vault.reconcile();
    expect(r.status === "ok" && r.report.checked).toBe(0);
    expect(calls.inspects).toEqual([]);
  });

  it("begrenset parallellitet: aldri flere enn 4 samtidige inspect-kall", async () => {
    const entries = Array.from({ length: 13 }, (_, i) => entry({ platform_secret_id: `prod.k${i}-key`, vault_key: `K${i}_KEY` }));
    let live = 0;
    let max = 0;
    const { vault } = rig({
      entries,
      inspect: async () => { live += 1; max = Math.max(max, live); await new Promise((r) => setTimeout(r, 5)); live -= 1; return { status: "absent" as const }; }
    });
    const r = await vault.reconcile();
    expect(r.status === "ok" && r.report.missing_in_vault.length).toBe(13);
    expect(max).toBeLessThanOrEqual(4);
    expect(max).toBeGreaterThan(1);
  });

  it("registeret nede -> unavailable (registry_unavailable), kaster ikke", async () => {
    const { vault } = rig({ listEntries: async () => { throw new Error("db nede"); } });
    expect(await vault.reconcile()).toEqual({ status: "unavailable", reason: "registry_unavailable" });
  });
});
