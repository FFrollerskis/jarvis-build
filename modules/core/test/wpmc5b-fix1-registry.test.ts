import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretRefRegistry, SecretRefRegistryError, withTenantTransaction } from "../src/index.ts";
import { writeAudit } from "../src/services/audit-writer.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b fiksrunde 1 (B-L5, B-L6/A-L7, testhullene R03, R05, R12): nodbremsen (`requireRotationFor`) isolerer en rad som ikke lar seg flytte, kalenderforfallets dedupe er 23 timer og leser kun gyldige, ikke-framtidige `assessed_at`,
 * `rotating` er et levende ref i vurderingene, en 32-tegns ubrutt bokstav-/siffer-rad er verdi-lignende (31 er det ikke), og `change()` tar radlas (`FOR UPDATE`) FOR statusen leses.
 * Rod-forst: mot 4581553a stoppet nodbremsen pa ett ref (`transition_illegal` boblet opp), og en forhandsbesatt `9999-12-31`-rad slo av meldingen.
 */
const DAY = 86_400_000;
const A = "tenant-fix1-reg";
const OWNER = "person:owner-1";
const SYSTEM = "system:vault_cli";
const NOW = new Date("2026-12-01T12:00:00.000Z");
const daysAgo = (n: number): string => new Date(NOW.getTime() - n * DAY).toISOString();

let db: Mc3Db;
let seq = 0;

const input = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  seq += 1;
  const tenant = (over["tenant_id"] as string | undefined) ?? A;
  return {
    tenant_id: tenant, environment: "prod", purpose: "payments", connector_id: null, credential_ref: `FIX1_REF_${seq}`, vault_locator: `orgs/${tenant}/prod/FIX1_KEY_${seq}`, risk_class: "D", allowed_job_classes: ["interactive", "background_job"],
    last_rotated_at: daysAgo(3), ...over
  };
};
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "NO_ERROR";
  } catch (e) {
    return e instanceof SecretRefRegistryError ? e.code : `OTHER:${(e as Error).message}`;
  }
};
const newTenant = async (name: string): Promise<string> => {
  const t = `tenant-fix1-${name}`;
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
  return t;
};
const auditCount = async (t: string, id: string): Promise<number> =>
  (await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'vault.rotation_overdue' AND payload->>'secret_ref_id' = $2", [t, id])).rows[0].n as number;
const seedOverdueAudit = async (t: string, id: string, assessedAt: unknown): Promise<void> => {
  await withTenantTransaction(db.admin, t, (client) =>
    writeAudit(client, { tenant_id: t, person_id: "system" }, { type: "vault.rotation_overdue", decision: "ALLOW", payload: { secret_ref_id: id, assessed_at: assessedAt as string, rotation_status: "stale" } })
  );
};

beforeAll(async () => {
  db = await startMc3Db("mc5b-fix1-reg");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Fix1Reg', 'business')", [A]);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("B-L5: nodbremsen (requireRotationFor) isolerer en rad som ikke lar seg flytte", () => {
  it("transition_illegal/ref_not_found pa ett ref er `skipped` (lopa fortsetter), en uventet feil er `failed`; alle andre refs blir rotation_required", async () => {
    const t = await newTenant("brake");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const mk = async (name: string): Promise<string> => (await reg.register({ ...input({ tenant_id: t }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}` }, OWNER)).secret_ref_id;
    const ids = [await mk("BRAKE_1"), await mk("BRAKE_2"), await mk("BRAKE_3"), await mk("BRAKE_4"), await mk("BRAKE_5")];
    // feilinjeksjon i selve metoden (samme objekt): rad 2 er tilbakekalt midt i lopa, rad 4 gir en databasefeil
    const original = reg.markRotationRequired.bind(reg);
    (reg as unknown as { markRotationRequired: typeof original }).markRotationRequired = (tenant, id, trigger, actor, correlation) => {
      if (id === ids[1]) return Promise.reject(new SecretRefRegistryError("transition_illegal", ["revoked>rotation_required"]));
      if (id === ids[2]) return Promise.reject(new SecretRefRegistryError("ref_not_found"));
      if (id === ids[3]) return Promise.reject(new Error("connection reset"));
      return original(tenant, id, trigger, actor, correlation);
    };
    const out = await reg.requireRotationFor({ tenant_id: t, trigger: "leak" }, SYSTEM);
    expect(out).toEqual({ matched: 5, changed: 2, skipped: 2, failed: 1 });
    const status = async (id: string): Promise<string> => (await db.admin.query("SELECT status FROM secret_refs WHERE secret_ref_id = $1", [id])).rows[0].status as string;
    expect(await Promise.all(ids.map(status))).toEqual(["rotation_required", "active", "active", "active", "rotation_required"]);
  });

  it("et ref som en annen okt ALLEREDE flyttet til rotation_required (no-op) telles ikke som endret", async () => {
    const t = await newTenant("noop");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const mk = async (name: string): Promise<string> => (await reg.register({ ...input({ tenant_id: t }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}` }, OWNER)).secret_ref_id;
    const first = await mk("NOOP_1");
    const second = await mk("NOOP_2");
    const original = reg.markRotationRequired.bind(reg);
    (reg as unknown as { markRotationRequired: typeof original }).markRotationRequired = async (tenant, id, trigger, actor, correlation) => {
      if (id === first) await original(tenant, id, trigger, actor, correlation); // en annen okt er forst
      return original(tenant, id, trigger, actor, correlation);
    };
    expect(await reg.requireRotationFor({ tenant_id: t, trigger: "leak" }, SYSTEM)).toEqual({ matched: 2, changed: 1, skipped: 0, failed: 0 });
    expect((await reg.get(t, first))?.status).toBe("rotation_required");
    expect((await reg.get(t, second))?.status).toBe("rotation_required");
  });

  it("et ref som faktisk tilbakekalles ETTER at listen er lest, men FOR det oppdateres, hoppes over uten aa stoppe resten (samme transaksjonsvei som i drift)", async () => {
    const t = await newTenant("race");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const mk = async (name: string): Promise<string> => (await reg.register({ ...input({ tenant_id: t }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}` }, OWNER)).secret_ref_id;
    const first = await mk("RACE_1");
    const second = await mk("RACE_2");
    const original = reg.markRotationRequired.bind(reg);
    let revoked = false;
    (reg as unknown as { markRotationRequired: typeof original }).markRotationRequired = async (tenant, id, trigger, actor, correlation) => {
      if (!revoked) {
        revoked = true;
        await reg.revoke(t, second, "owner_decision", OWNER); // en annen okt tilbakekaller det andre refet midt i lopa
      }
      return original(tenant, id, trigger, actor, correlation);
    };
    const out = await reg.requireRotationFor({ tenant_id: t, trigger: "offboarding" }, SYSTEM);
    expect(out).toEqual({ matched: 2, changed: 1, skipped: 1, failed: 0 });
    expect((await reg.get(t, first))?.status).toBe("rotation_required");
    expect((await reg.get(t, second))?.status).toBe("revoked");
  });
});

describe("B-L6/A-L7: kalenderforfallets dedupe (23 timer, kun gyldige og ikke-framtidige assessed_at)", () => {
  const overdue = async (t: string, name: string): Promise<string> => (await new SecretRefRegistry(db.admin, { now: () => NOW }).register({ ...input({ tenant_id: t }), credential_ref: name, vault_locator: `orgs/${t}/prod/${name}`, last_rotated_at: daysAgo(40) }, OWNER)).secret_ref_id;

  it("et daglig sveip med klokkejitter melder HVER dag (ikke annenhver): 24 timer minus 10 minutter mellom sveipene", async () => {
    const t = await newTenant("jitter");
    const id = await overdue(t, "JITTER_1");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const day = (n: number, jitterMs: number): Date => new Date(NOW.getTime() + n * DAY + jitterMs);
    expect((await reg.sweepOverdue(t, day(0, 0))).reported).toBe(1);
    expect((await reg.sweepOverdue(t, day(1, -10 * 60_000))).reported).toBe(1);
    expect((await reg.sweepOverdue(t, day(2, -20 * 60_000))).reported).toBe(1);
    expect((await reg.sweepOverdue(t, day(3, -20 * 60_000))).reported).toBe(1);
    expect(await auditCount(t, id)).toBe(4);
    // men to sveip tett etter hverandre meldes ikke to ganger
    expect(await reg.sweepOverdue(t, new Date(day(3, -20 * 60_000).getTime() + 60_000))).toMatchObject({ reported: 0, already_reported: 1 });
  });

  it("en forhandsbesatt rad med en fjern dato (9999-12-31) eller en ugyldig/ikke-ISO assessed_at slaar IKKE av meldingen", async () => {
    const t = await newTenant("future");
    const id = await overdue(t, "FUTURE_1");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    for (const bad of ["9999-12-31T00:00:00.000Z", "2099-01-01T00:00:00.000Z", "zzz", "2026-12-01", "2026-12-01T11:00:00Z", 5, null]) await seedOverdueAudit(t, id, bad);
    expect(await reg.sweepOverdue(t, NOW)).toMatchObject({ assessed: 1, reported: 1, already_reported: 0 });
    // naa finnes en GYLDIG fersk melding: neste sveip er dedupet
    expect(await reg.sweepOverdue(t, new Date(NOW.getTime() + 60_000))).toMatchObject({ reported: 0, already_reported: 1 });
  });

  it("assessed_at opptil 5 minutter foran naa teller (klokkeskjev mellom to instanser); 6 minutter foran gjor ikke det", async () => {
    const t = await newTenant("skew");
    const near = await overdue(t, "SKEW_NEAR");
    const far = await overdue(t, "SKEW_FAR");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    await seedOverdueAudit(t, near, new Date(NOW.getTime() + 5 * 60_000).toISOString());
    await seedOverdueAudit(t, far, new Date(NOW.getTime() + 5 * 60_000 + 1).toISOString());
    const swept = await reg.sweepOverdue(t, NOW);
    expect(swept).toMatchObject({ assessed: 2, reported: 1, already_reported: 1 });
    expect(await auditCount(t, near)).toBe(1); // dedupet: ingen ny melding
    expect(await auditCount(t, far)).toBe(2); // meldt pa nytt
  });
});

describe("testhull R03, R05, R12", () => {
  it("R03: et ref MIDT i en rotasjon (rotating) er levende: det er med i vurderingene og i kalenderforfallet", async () => {
    const t = await newTenant("rotating");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const row = await reg.register({ ...input({ tenant_id: t }), credential_ref: "ROT_1", vault_locator: `orgs/${t}/prod/ROT_1`, last_rotated_at: daysAgo(70) }, OWNER);
    await reg.startRotation(t, row.secret_ref_id, OWNER);
    expect((await reg.get(t, row.secret_ref_id))?.status).toBe("rotating");
    const assessed = await reg.assessments(t, NOW);
    expect(assessed.map((a) => [a.ref.secret_ref_id, a.ref.status, a.rotation.status])).toEqual([[row.secret_ref_id, "rotating", "stale"]]);
    expect(await reg.sweepOverdue(t, NOW)).toEqual({ assessed: 1, reported: 1, already_reported: 0 });
  });

  it("R05: en ubrutt bokstav-/siffer-rad pa 32 tegn er verdi-lignende (avvist uten aa gjengis); 31 tegn er et vanlig navn", async () => {
    const ok = "ABCDEFGHJKLMNPQRSTUVWXYZABCDEFG"; // 31 tegn
    const long = `${ok}H`; // 32 tegn
    expect(ok.length).toBe(31);
    expect(long.length).toBe(32);
    const t = await newTenant("longrun");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: long, vault_locator: `orgs/${t}/prod/LONG_RUN_A` }, OWNER))).toBe("value_like");
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: `${long}X`, vault_locator: `orgs/${t}/prod/LONG_RUN_B` }, OWNER))).toBe("value_like");
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: ok, vault_locator: `orgs/${t}/prod/LONG_RUN_C` }, OWNER))).toBe("NO_ERROR");
    // en rad brutt av _ er aldri en lang rad
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: `${ok.slice(0, 20)}_${ok.slice(0, 20)}`, vault_locator: `orgs/${t}/prod/LONG_RUN_D` }, OWNER))).toBe("NO_ERROR");
    // lokatornavnet og formalet er med i kontrollen
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: null, vault_locator: `orgs/${t}/prod/${long}` }, OWNER))).toBe("value_like");
    expect(await codeOf(reg.register({ ...input({ tenant_id: t }), credential_ref: null, purpose: long.toLowerCase(), vault_locator: `orgs/${t}/prod/LONG_RUN_E` }, OWNER))).toBe("value_like");
  });

  it("R12: change() tar radlas (SELECT ... FOR UPDATE) FOR statusen leses: en samtidig lasing venter i SELECT-en, ikke forst i UPDATE-en", async () => {
    const t = await newTenant("lock");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const row = await reg.register({ ...input({ tenant_id: t }), credential_ref: "LOCK_1", vault_locator: `orgs/${t}/prod/LOCK_1` }, OWNER);
    const holder = await db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM secret_refs WHERE secret_ref_id = $1 FOR UPDATE", [row.secret_ref_id]);
      const pending = reg.markRotationRequired(t, row.secret_ref_id, "leak", SYSTEM);
      let waitingQuery = "";
      for (let i = 0; i < 100 && waitingQuery === ""; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        const res = await db.admin.query(
          "SELECT query FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE '%secret_refs%' ORDER BY query_start LIMIT 1"
        );
        waitingQuery = (res.rows[0]?.query as string | undefined) ?? "";
      }
      expect(waitingQuery).toMatch(/^SELECT .* FROM secret_refs .* FOR UPDATE$/s);
      await holder.query("ROLLBACK");
      expect((await pending).changed).toBe(true);
    } finally {
      holder.release();
    }
  });

  it("R12 (resultat): to samtidige utlosere gir ETT statusskifte og ETT no-op (aldri en brutt hendelseskjede)", async () => {
    const t = await newTenant("lock2");
    const reg = new SecretRefRegistry(db.admin, { now: () => NOW });
    const row = await reg.register({ ...input({ tenant_id: t }), credential_ref: "LOCK_2", vault_locator: `orgs/${t}/prod/LOCK_2` }, OWNER);
    const results = await Promise.all([1, 2, 3].map(() => reg.markRotationRequired(t, row.secret_ref_id, "leak", SYSTEM)));
    expect(results.filter((r) => r.changed).length).toBe(1);
    expect((await reg.events(t, row.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered", "rotation_required"]);
  });
});
