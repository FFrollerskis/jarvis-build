import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SecretRefRegistry } from "@jarvis/core";
import { scheduledJobScopesActive } from "@jarvis/tool-gateway";
import { startMc3Db, type Mc3Db } from "../../../modules/core/test/support/wpmc3-fix1-db.ts";
import { VAULT_ROTATION_SWEEP_TIMEOUT_MS, VAULT_V2_OFF, startVaultV2 } from "../src/vault-v2-wiring.ts";

/**
 * WP-MC5b fiksrunde 1 (wiring): (A-L9) den daglige rotasjonsmalingen er under en tidsgrense (en hengende database holder aldri det daglige sveipet), (A-M1) en rad med ugyldig tid logges (kun id og kolonnenavn, hoyst en gang pr ref og time),
 * og (B-M1) jobbskopet rundt planlagte sveip aktiveres KUN med flagget PA og frigis av `dispose()` (flagg AV rorer ingenting).
 */
const FLAG = "JARVIS_MC_VAULT_V2";
const T = "tenant-fix1-wiring";
let db: Mc3Db;

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix1-wiring");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Fix1Wiring', 'business')", [T]);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);
afterEach(() => {
  // aldri la en aktivering lekke mellom testene (hver test frigir sin)
  expect(scheduledJobScopesActive()).toBe(false);
});

describe("A-L9: rotasjonsmalingen er under en tidsgrense", () => {
  it("en hengende database gir `failed: TimeoutError` innen tidsgrensen (aldri en hengende maling), og tidsgrensen er 60 s som standard", async () => {
    expect(VAULT_ROTATION_SWEEP_TIMEOUT_MS).toBe(60_000);
    const lines: Array<Record<string, unknown>> = [];
    const hanging = { query: async () => ({ rows: [] }), connect: () => new Promise<never>(() => undefined) } as never;
    const rt = await startVaultV2({ pool: hanging, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: (l) => lines.push(l), rotationSweepTimeoutMs: 80 });
    try {
      const t0 = Date.now();
      const out = await rt.rotationSweep("tenant-hang");
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(out).toEqual({ ran: true, assessed: 0, reported: 0, already_reported: 0, failed: "TimeoutError" });
      expect(lines).toContainEqual({ msg: "vault_rotation_sweep_failed", error_class: "TimeoutError" });
    } finally {
      rt.dispose();
    }
  });

  it("en maling som svarer i tide er uendret (ingen forsinkelse, ingen feil), og en feil fra databasen er fortsatt kun feilklassen", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: (l) => lines.push(l), rotationSweepTimeoutMs: 5_000 });
    try {
      expect(await rt.rotationSweep(T)).toEqual({ ran: true, assessed: 0, reported: 0, already_reported: 0, failed: null });
    } finally {
      rt.dispose();
    }
    const failing = { query: async () => ({ rows: [] }), connect: async () => { throw Object.assign(new Error("password authentication failed for user x"), { name: "PgError" }); } } as never;
    const rt2 = await startVaultV2({ pool: failing, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: (l) => lines.push(l) });
    try {
      const out = await rt2.rotationSweep(T);
      expect(out.failed).toBe("PgError");
      expect(JSON.stringify(lines)).not.toContain("password authentication");
    } finally {
      rt2.dispose();
    }
  });
});

describe("A-M1: en rad med ugyldig tid logges (kun id og kolonnenavn), hoyst en gang pr ref og time", () => {
  it("resolveren og EV-17-kilden meldingen via loggen; samme ref meldes ikke to ganger; en ny ref meldes", async () => {
    const reg = new SecretRefRegistry(db.admin);
    const mk = async (name: string): Promise<string> =>
      (await reg.register({ tenant_id: T, environment: "prod", purpose: "payments", credential_ref: name, vault_locator: `orgs/${T}/prod/${name}`, risk_class: "D", allowed_job_classes: ["interactive"], last_rotated_at: new Date().toISOString() }, "person:owner-1")).secret_ref_id;
    const poison = async (id: string): Promise<void> => {
      const client = await db.admin.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("UPDATE secret_refs SET last_used_at = 'infinity' WHERE secret_ref_id = $1", [id]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    const first = await mk("WIRE_POISON_1");
    const second = await mk("WIRE_POISON_2");
    await poison(first);
    await poison(second);
    const lines: Array<Record<string, unknown>> = [];
    const rt = await startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "prod" }, log: (l) => lines.push(l) });
    try {
      const request = (ref: string) => ({ credentialRef: ref, identity: { tenant_id: T, person_id: "person-1" } });
      expect(await rt.resolver!.resolve(request(first))).toEqual({ kind: "legacy" }); // observe: aldri en endret atferd
      await rt.resolver!.resolve(request(first));
      const invalid = () => lines.filter((l) => l["msg"] === "mc_vault_v2_secret_ref_invalid");
      expect(invalid()).toEqual([{ msg: "mc_vault_v2_secret_ref_invalid", secret_ref_id: first, kind: "time_invalid", columns: ["last_used_at"] }]);
      await rt.resolver!.resolve(request(second));
      expect(invalid().map((l) => l["secret_ref_id"])).toEqual([first, second]);
      // EV-17-kilden leser ALLE levende rader og melder samme to refs: allerede meldt siste time, sa ingen nye linjer (og malingen feiler ikke)
      const measured = await rt.credentialAges!.measure({ tenant_id: T, now: new Date(), subjects: [{ ref: "c1", connector_id: "c1", credential_refs: ["WIRE_POISON_1"] }] });
      expect(measured.get("c1")?.status).toBe("ok"); // baselinen er gyldig: en ugyldig last_used_at paavirker ikke rotasjonsmalingen
      expect(invalid().map((l) => l["secret_ref_id"])).toEqual([first, second]);
    } finally {
      rt.dispose();
    }
  });
});

describe("B-M1: jobbskopet rundt planlagte sveip aktiveres kun med flagget PA", () => {
  it("AV rorer ingenting; observe og enforce aktiverer; dispose() frigir (en no-op med flagget AV)", async () => {
    expect(scheduledJobScopesActive()).toBe(false);
    const off = await startVaultV2({ pool: { query: () => { throw new Error("pool_touched"); } } as never, processKind: "api", env: {} });
    expect(off).toBe(VAULT_V2_OFF);
    expect(scheduledJobScopesActive()).toBe(false);
    off.dispose();
    for (const mode of ["observe", "enforce"] as const) {
      const rt = await startVaultV2({ pool: db.app, processKind: "worker", env: { [FLAG]: mode, JARVIS_ENV: "dev", INFISICAL_ENV: "dev" }, log: () => undefined });
      expect(scheduledJobScopesActive(), mode).toBe(true);
      rt.dispose();
      expect(scheduledJobScopesActive(), mode).toBe(false);
      rt.dispose(); // idempotent
      expect(scheduledJobScopesActive(), mode).toBe(false);
    }
  });

  it("en ugyldig konfigurasjon eller manglende migrasjon aktiverer ingenting (aktiveringen skjer sist, rett for retur)", async () => {
    await expect(startVaultV2({ pool: db.app, processKind: "api", env: { [FLAG]: "enforce", JARVIS_ENV: "prod" } })).rejects.toThrow("vault_v2_config_invalid");
    expect(scheduledJobScopesActive()).toBe(false);
    const missing = { query: async () => { throw Object.assign(new Error('relation "secret_refs" does not exist'), { code: "42P01" }); } } as never;
    await expect(startVaultV2({ pool: missing, processKind: "api", env: { [FLAG]: "observe", JARVIS_ENV: "dev" }, log: () => undefined })).rejects.toThrow("does not exist");
    expect(scheduledJobScopesActive()).toBe(false);
  });
});
