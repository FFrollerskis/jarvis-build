import { describe, expect, it } from "vitest";
import {
  PLATFORM_CATEGORIES, PLATFORM_ENVIRONMENTS, PLATFORM_SEED_OWNER_CHECKLIST, PLATFORM_SEED_SPECS, SEED_EXCLUSIONS, PlatformRegistryError, applyPlatformSeed, planPlatformSeed, platformSeedRegistrations,
  seedIdFor, seedRegistrationFor, validateRegistration, type PlatformSecretEntry
} from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K5): seed-listen er DETERMINISTISK, VERDI-FRI og IDEMPOTENT, og hver oppføring består den samme validatoren som en manuell registrering. Denne filen er den rene delen (ingen database);
 * seed mot ekte Postgres står i `mc5a-platform-seed-db.test.ts`, og driftvaktene mot manifestet/infra-verktøyene i tool-gateway (`mc5a-platform-seed-drift.test.ts`).
 */
describe("A: listen er gyldig og konsistent", () => {
  it("hver oppføring består registreringsvalidatoren i ALLE miljøer, og starter not_migrated uten rotasjonsgrunnlag", () => {
    for (const environment of PLATFORM_ENVIRONMENTS) {
      for (const reg of platformSeedRegistrations(environment)) {
        const v = validateRegistration(reg);
        expect(v.ok, `${String(reg["platform_secret_id"])}: ${JSON.stringify(v.ok ? [] : v.problems)}`).toBe(true);
        if (v.ok) expect(v.value).toMatchObject({ status: "not_migrated", last_rotated_at: null, environment });
      }
    }
  });

  it("slug, vault-referanse og legacy-navn er unike; vault-oppføringer har sti+nøkkel, host_env/offline_escrow har ingen", () => {
    const slugs = PLATFORM_SEED_SPECS.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    const refs = PLATFORM_SEED_SPECS.filter((s) => s.storage === "platform_vault").map((s) => `${s.vault_path}|${s.vault_key}`);
    expect(new Set(refs).size).toBe(refs.length);
    const keys = PLATFORM_SEED_SPECS.filter((s) => s.storage === "platform_vault").map((s) => s.vault_key);
    expect(new Set(keys).size).toBe(keys.length);
    const legacy = PLATFORM_SEED_SPECS.map((s) => s.legacy_ref).filter((n): n is string => n !== null);
    expect(new Set(legacy).size).toBe(legacy.length);
    for (const s of PLATFORM_SEED_SPECS) {
      if (s.storage === "platform_vault") expect([s.vault_path, s.vault_key].every((x) => x !== null), s.slug).toBe(true);
      else expect([s.vault_path, s.vault_key], s.slug).toEqual([null, null]);
    }
  });

  it("legacy-navnet er aldri det samme som vault-nøkkelen (vaultens nøkkelrom er ikke miljøvariabelrommet)", () => {
    for (const s of PLATFORM_SEED_SPECS) if (s.legacy_ref !== null && s.vault_key !== null) expect(s.legacy_ref, s.slug).not.toBe(s.vault_key);
  });

  it("ingen oppføring kan tillate en tenant-runtime-tjeneste (D-MC-33), og hver har minst én tillatt tjeneste", () => {
    for (const s of PLATFORM_SEED_SPECS) {
      expect(s.allowed_services.length, s.slug).toBeGreaterThan(0);
      for (const svc of s.allowed_services) expect(["api", "worker", "voice", "voice-gateway", "browser", "browser-gateway"], `${s.slug}:${svc}`).not.toContain(svc);
    }
  });

  it("special: aldri kalenderrotasjon, ALLTID en break-glass-plan (ikke none), og root-nøkler ligger ikke i vaulten de beskytter", () => {
    const special = PLATFORM_SEED_SPECS.filter((s) => s.risk_class === "special");
    expect(special.length).toBeGreaterThanOrEqual(3);
    for (const s of special) {
      expect(s.rotation_policy, s.slug).not.toBe("max_age");
      expect(s.break_glass_policy, s.slug).not.toBe("none");
      expect(s.storage, s.slug).not.toBe("platform_vault");
    }
  });

  it("alt som kan rotere på kalenderen har en klasse fra A-D, og D-klassen er den strengeste (30 dager) for tokens med skriverett", () => {
    for (const s of PLATFORM_SEED_SPECS) if (s.rotation_policy === "max_age") expect(["A", "B", "C", "D"], s.slug).toContain(s.risk_class);
    expect(PLATFORM_SEED_SPECS.find((s) => s.slug === "cloudflare-api-token")?.risk_class).toBe("D");
    expect(PLATFORM_SEED_SPECS.find((s) => s.slug === "github-token")?.risk_class).toBe("D");
  });

  it("A-L8 (designvalg, Q2): NØYAKTIG disse fem klasse A-D-oppføringene har ingen kalenderfrist (ikke-kalenderpolicy); alle andre A-D-oppføringer har en max_age-policy, og special aldri", () => {
    const noCalendar = PLATFORM_SEED_SPECS.filter((s) => s.risk_class !== "special" && s.rotation_policy !== "max_age").map((s) => `${s.risk_class}:${s.slug}:${s.rotation_policy}`).sort();
    expect(noCalendar).toEqual([
      "C:langfuse-init-secret-key:event_driven", "C:langfuse-init-user-password:event_driven", "D:docker-host-access:event_driven", "D:gce-refresh-token:provider_specific", "D:github-app-private-key:provider_specific"
    ]);
    for (const s of PLATFORM_SEED_SPECS.filter((e) => e.risk_class !== "special" && e.rotation_policy === "max_age")) expect(["A", "B", "C", "D"], s.slug).toContain(s.risk_class);
    // De fire special-oppføringene (root/master/recovery) har aldri kalenderrotasjon.
    expect(PLATFORM_SEED_SPECS.filter((s) => s.risk_class === "special").every((s) => s.rotation_policy !== "max_age")).toBe(true);
  });

  it("dekker kategoriene HF3 §5.2 kjenner fra repoet (identity, db, deploy, host, dns, monitoring); backup har ingen kjent credential i repoet (gap, ikke stille utelatt)", () => {
    const covered = new Set(PLATFORM_SEED_SPECS.map((s) => s.category));
    for (const c of ["identity", "db", "deploy", "host", "dns", "monitoring"] as const) expect(covered.has(c), c).toBe(true);
    expect(PLATFORM_CATEGORIES).toContain("backup");
    expect(covered.has("backup")).toBe(false);
  });

  it("de NYE plattformidentitetene (hvelv-klienthemmelighet og DB-passord) er med, uten gammel kopi, og tillater kun plattformprosesser", () => {
    for (const slug of ["infisical-platform-client-secret", "platform-db-password"]) {
      const s = PLATFORM_SEED_SPECS.find((x) => x.slug === slug);
      expect(s, slug).toBeDefined();
      expect(s).toMatchObject({ legacy_ref: null, storage: "host_env", legacy_runtime_exposure: "none" });
      expect([...(s?.allowed_services ?? [])].sort()).toEqual(["migrate", "platform-plane"]);
    }
  });

  it("utelatelsene har navn, art og grunn; ingen utelatelse er også med i listen", () => {
    expect(SEED_EXCLUSIONS.length).toBeGreaterThan(0);
    const included = new Set(PLATFORM_SEED_SPECS.map((s) => s.legacy_ref).filter((n): n is string => n !== null));
    const names = SEED_EXCLUSIONS.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const e of SEED_EXCLUSIONS) {
      expect(["non_secret", "tenant_plane"]).toContain(e.kind);
      expect(e.reason.length, e.name).toBeGreaterThan(10);
      expect(included.has(e.name), e.name).toBe(false);
    }
  });
});

describe("B: deterministisk og verdi-fri", () => {
  it("samme miljø gir byte-lik utdata hver gang, sortert på id; id-prefikset er miljøet", () => {
    const a = JSON.stringify(platformSeedRegistrations("prod"));
    const b = JSON.stringify(platformSeedRegistrations("prod"));
    expect(a).toBe(b);
    const ids = platformSeedRegistrations("prod").map((r) => String(r["platform_secret_id"]));
    expect(ids).toEqual([...ids].sort((x, y) => x.localeCompare(y)));
    expect(ids.every((id) => id.startsWith("prod."))).toBe(true);
    expect(ids.length).toBe(PLATFORM_SEED_SPECS.length);
    expect(seedIdFor({ slug: "x-y" }, "staging")).toBe("staging.x-y");
  });

  it("registreringen har kun metadata-felt (ingen verdi-kolonne finnes), og status er alltid not_migrated", () => {
    const allowed = new Set([
      "platform_secret_id", "environment", "category", "display_name", "purpose", "owner_role", "storage", "vault_path", "vault_key", "legacy_ref", "allowed_services", "risk_class", "rotation_policy",
      "break_glass_policy", "status"
    ]);
    for (const reg of platformSeedRegistrations("dev")) {
      expect(Object.keys(reg).filter((k) => !allowed.has(k))).toEqual([]);
      expect(reg["status"]).toBe("not_migrated");
    }
    expect(seedRegistrationFor(PLATFORM_SEED_SPECS[0]!, "recovery")["environment"]).toBe("recovery");
  });

  it("ingen verdi-lignende tekst i noe tekstfelt (validatoren avviser det, men seed-teksten skal være ren allerede)", () => {
    const text = JSON.stringify(PLATFORM_SEED_SPECS);
    expect(text).not.toMatch(/ghp_|sk-[A-Za-z0-9]{10}|AKIA[A-Z0-9]{8}|-----BEGIN|Bearer [A-Za-z0-9]/);
  });
});

describe("C: planen og anvendelsen mot et register (stubbet, uten database)", () => {
  const entryFor = (reg: Record<string, unknown>, over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry => ({
    ...(reg as unknown as PlatformSecretEntry), legacy_removed_at: null, max_age_days_override: null, rotation_due_reason: null, last_rotated_at: null, last_used_at: null, last_used_by_service: null,
    retired_at: null, version: 1, created_at: new Date(0), updated_at: new Date(0), created_by: "person:o", updated_by: "person:o", ...over
  });

  it("planen på et tomt register: alt create; på et fullt like register: alt unchanged; ingen skriving skjer (kun get)", async () => {
    const reads: string[] = [];
    const empty = { get: async (id: string) => { reads.push(id); return null; } };
    const plan = await planPlatformSeed(empty, "prod");
    expect(plan).toMatchObject({ schema: "platform-seed-plan/v1", environment: "prod", counts: { create: PLATFORM_SEED_SPECS.length, unchanged: 0, conflict: 0, retired: 0 } });
    expect(reads.length).toBe(PLATFORM_SEED_SPECS.length);
    const byId = new Map(platformSeedRegistrations("prod").map((r) => [String(r["platform_secret_id"]), entryFor(r)]));
    const full = { get: async (id: string) => byId.get(id) ?? null };
    expect((await planPlatformSeed(full, "prod")).counts).toEqual({ create: 0, unchanged: PLATFORM_SEED_SPECS.length, conflict: 0, retired: 0 });
  });

  it("en avvikende eksisterende oppføring er en conflict med FELTNAVN (aldri verdier); rekkefølgen i allowed_services spiller ingen rolle", async () => {
    const regs = platformSeedRegistrations("prod");
    const byId = new Map(regs.map((r) => [String(r["platform_secret_id"]), entryFor(r)]));
    const id = "prod.cloudflare-api-token";
    byId.set(id, { ...(byId.get(id) as PlatformSecretEntry), display_name: "Eierens eget navn", risk_class: "C" });
    const multi = "prod.infisical-platform-client-secret";
    byId.set(multi, { ...(byId.get(multi) as PlatformSecretEntry), allowed_services: ["platform-plane", "migrate"] });
    const plan = await planPlatformSeed({ get: async (x: string) => byId.get(x) ?? null }, "prod");
    expect(plan.counts).toEqual({ create: 0, unchanged: PLATFORM_SEED_SPECS.length - 1, conflict: 1, retired: 0 });
    expect(plan.entries.find((e) => e.action === "conflict")).toEqual({ platform_secret_id: id, action: "conflict", fields: ["display_name", "risk_class"] });
    expect(JSON.stringify(plan)).not.toContain("Eierens eget navn");
  });

  it("apply: created/unchanged/conflicts/rejected sorteres riktig; en konflikt overskrives aldri; uventede feil kastes videre", async () => {
    const calls: string[] = [];
    const registry = {
      register: async (reg: Record<string, unknown>) => {
        const id = String(reg["platform_secret_id"]);
        calls.push(id);
        if (id === "prod.cloudflare-api-token") throw new PlatformRegistryError("registration_conflict", { fields: ["purpose"] });
        if (id === "prod.vercel-token") throw new PlatformRegistryError("vault_ref_in_use");
        if (id === "prod.github-token") throw new PlatformRegistryError("validation_failed", { problems: [{ field: "purpose", code: "value_like" }] });
        return { created: id.endsWith("-key") || id.endsWith("-url"), entry: entryFor(reg) };
      }
    };
    const r = await applyPlatformSeed(registry as never, "prod", { kind: "person", id: "owner-1", source: "platform_cli" });
    expect(calls.length).toBe(PLATFORM_SEED_SPECS.length);
    expect(r.conflicts).toEqual([{ platform_secret_id: "prod.cloudflare-api-token", fields: ["purpose"] }]);
    expect(r.rejected).toEqual(expect.arrayContaining([{ platform_secret_id: "prod.vercel-token", code: "vault_ref_in_use" }, { platform_secret_id: "prod.github-token", code: "validation_failed" }]));
    expect(r.created.length + r.unchanged.length + r.conflicts.length + r.rejected.length).toBe(PLATFORM_SEED_SPECS.length);
    const boom = { register: async () => { throw new Error("db nede"); } };
    await expect(applyPlatformSeed(boom as never, "prod", { kind: "person", id: "owner-1", source: "platform_cli" })).rejects.toThrow("db nede");
  });
});

describe("D: eierens sjekkliste (BLOCKED_EXTERNAL) er eksakt og komplett", () => {
  it("S1-S10 i rekkefølge med tittel og detalj; ingen hemmelig verdi; nevner at ALDRI api/worker får plattformnøkler og at verdier roteres, ikke kopieres", () => {
    expect(PLATFORM_SEED_OWNER_CHECKLIST.map((s) => s.id)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10"]);
    for (const s of PLATFORM_SEED_OWNER_CHECKLIST) {
      expect(s.title.length).toBeGreaterThan(10);
      expect(s.detail.length).toBeGreaterThan(20);
    }
    const text = PLATFORM_SEED_OWNER_CHECKLIST.map((s) => `${s.title} ${s.detail}`).join(" ");
    expect(text).toContain("ALDRI i api- eller worker-miljøet");
    expect(text).toContain("roter, ikke kopier");
    expect(text).toMatch(/SEPARAT Infisical-prosjekt/);
  });

  it("B-L12: S1 nevner recovery-miljøet som INFISICAL_PLATFORM_ENV tillater, og S3 ber kun om describeSecret til MC9 kobler verdilesing (readValue først da)", () => {
    const step = (id: string) => PLATFORM_SEED_OWNER_CHECKLIST.find((s) => s.id === id);
    expect(step("S1")?.detail).toContain("recovery");
    expect(step("S3")?.detail).toMatch(/bare describeSecret/);
    expect(step("S3")?.detail).toMatch(/readValue gis først da/);
    expect(step("S3")?.detail).not.toMatch(/describeSecret og readValue/);
  });
});
