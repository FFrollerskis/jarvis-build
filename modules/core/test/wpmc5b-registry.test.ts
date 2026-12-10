import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROTATION_TRIGGERS, SECRET_REF_ID_RE } from "@jarvis/contracts";
import { FakeOrgVaultReader, InMemoryMachineIdentityProvider, RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import { OrgSecretResolver, PgSecretRefReader, PgVaultAuditSink, SecretRefRegistry, SecretRefRegistryError, newSecretRefId, toSecretRefRow, withTenantTransaction } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b (K2/K6/K8): `SecretRefRegistry` (skriveside, admin-pool), `PgSecretRefReader` (runtime-rollen) og resolveren mot EKTE Postgres. Hver operasjon er EN transaksjon med statusendring, hendelse og revisjon; signaler etter commit; refs som
 * er tilbakekalt styrer navnet; kalenderforfall males uten a endre status; og hele kjeden (register -> resolver -> hvelv-fake) virker med runtime-rollen og ekte RLS. Alt sammensatt ved kjoring; ingen verdier som ligner hemmeligheter i filen.
 */
const DAY = 86_400_000;
const A = "tenant-a";
const B = "tenant-b";
const OWNER = "person:owner-1";
const SYSTEM = "system:vault_cli";
// En fast klokke FOR den faktiske tiden: databasevakten sjekker `last_rotated_at` mot databasens egen klokke (ikke registerets), sa en frossen NOW i fremtiden ville gitt rotation_in_future.
const NOW = new Date("2026-12-01T12:00:00.000Z");
const daysAgo = (n: number): string => new Date(NOW.getTime() - n * DAY).toISOString();

let db: Mc3Db;
let registry: SecretRefRegistry;
let signals: RecordingVaultSignalSink;
let seq = 0;

const input = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  seq += 1;
  const tenant = (over["tenant_id"] as string | undefined) ?? A;
  const environment = (over["environment"] as string | undefined) ?? "prod";
  return {
    tenant_id: tenant, environment, purpose: "payments", connector_id: "stripe", credential_ref: `REG_REF_${seq}`, vault_locator: `orgs/${tenant}/${environment}/REG_KEY_${seq}`, risk_class: "D", allowed_job_classes: ["interactive", "background_job"],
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
const auditRows = async (type: string, tenant = A): Promise<Array<{ decision: string | null; reason: string | null; payload: Record<string, unknown>; person_id: string }>> =>
  (await db.admin.query("SELECT decision, reason, payload, person_id FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type])).rows as never;

beforeAll(async () => {
  db = await startMc3Db("mc5b-reg");
  await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
  signals = new RecordingVaultSignalSink();
  registry = new SecretRefRegistry(db.admin, {
    signals, now: () => NOW, knownConnectorIds: new Set(["stripe", "vipps", "fiken"]), reservedCredentialRefs: new Set(["RESERVED_INTERNAL_REF"]), connectorCredentialRefs: new Map([["fiken", new Set(["FIKEN_TOKEN", "FIKEN_COMPANY"])]])
  });
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("newSecretRefId", () => {
  it("er ugjennomsiktig (tilfeldig), har riktig form og kan ikke avledes av noe", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const id = newSecretRefId();
      expect(SECRET_REF_ID_RE.test(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(500);
  });
  it("faste byte gir en fast id (kodingen er standard base32 uten padding) og feil lengde avvises", () => {
    expect(newSecretRefId(new Uint8Array(16))).toBe(`sref_${"a".repeat(26)}`);
    // 128 enere = 25 grupper a 5 bit (tegnet 7) og en rest pa 3 bit (111) som fylles med nuller: 11100 = 28 = tegnet 4
    expect(newSecretRefId(new Uint8Array(16).fill(255))).toBe(`sref_${"7".repeat(25)}${"4"}`);
    expect(() => newSecretRefId(new Uint8Array(15))).toThrow("secret_ref_id_needs_16_bytes");
    expect(() => newSecretRefId(new Uint8Array(17))).toThrow("secret_ref_id_needs_16_bytes");
  });
});

describe("toSecretRefRow validerer raden strengt", () => {
  const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    secret_ref_id: newSecretRefId(), tenant_id: A, environment: "prod", purpose: "payments", connector_id: null, credential_ref: null, vault_locator: `orgs/${A}/prod/K`, risk_class: "D", rotation_max_age_days: 30, status: "active",
    allowed_job_classes: ["interactive"], created_at: new Date(NOW), last_rotated_at: null, last_used_at: null, status_changed_at: new Date(NOW), ...over
  });
  it("godtar en gyldig rad og normaliserer datoer", () => {
    const row = toSecretRefRow(raw({ last_rotated_at: new Date(NOW) }));
    expect(row.created_at).toBe(NOW.toISOString());
    expect(row.last_rotated_at).toBe(NOW.toISOString());
    expect(row.last_used_at).toBeNull();
  });
  it.each([
    ["ukjent status", { status: "frozen" }], ["ukjent miljo", { environment: "production" }], ["ukjent klasse", { risk_class: "E" }], ["id med feil form", { secret_ref_id: "sref_x" }], ["tom jobbklasseliste", { allowed_job_classes: [] }],
    ["ukjent jobbklasse", { allowed_job_classes: ["cron"] }], ["feil statisk ref", { credential_ref: "lower" }], ["frist 0", { rotation_max_age_days: 0 }], ["frist som tekst", { rotation_max_age_days: "30" }],
    ["dato som tull", { created_at: "i gaar" }], ["mangler opprettet", { created_at: null }], ["tenant som tall", { tenant_id: 5 }]
  ])("avviser %s", (_l, over) => {
    expect(() => toSecretRefRow(raw(over))).toThrow("secret_ref_row_invalid");
  });
});

describe("register (K2)", () => {
  it("registrerer for hver risikoklasse med hendelse og revisjon i samme transaksjon; aldri verdi eller lokator i revisjonen", async () => {
    for (const [risk, max] of [["A", 365], ["B", 180], ["C", 90], ["D", 30]] as const) {
      const row = await registry.register(input({ risk_class: risk }), OWNER, "task-1");
      expect(row).toMatchObject({ tenant_id: A, environment: "prod", risk_class: risk, rotation_max_age_days: max, status: "active", last_used_at: null });
      expect(SECRET_REF_ID_RE.test(row.secret_ref_id)).toBe(true);
      const events = await registry.events(A, row.secret_ref_id);
      expect(events).toEqual([expect.objectContaining({ event_type: "registered", from_status: null, to_status: "active", reason_code: "registered", actor: OWNER, correlation: "task-1" })]);
    }
    const special = await registry.register(input({ risk_class: "special" }), SYSTEM);
    expect(special.rotation_max_age_days).toBeNull();
    const audit = await auditRows("vault.ref_registered");
    expect(audit.length).toBe(5);
    expect(JSON.stringify(audit)).not.toContain("orgs/");
    expect(audit[0]!.payload).toMatchObject({ environment: "prod", risk_class: "A", purpose: "payments", connector_id: "stripe", actor: OWNER });
    expect(String(audit[0]!.payload["locator_hash"])).toMatch(/^[0-9a-f]{12}$/);
    expect(audit[0]!.person_id).toBe("owner-1");
    expect(audit[4]!.person_id).toBe("system");
  });

  it("avviser ugyldig input med KUN problemkoder (aldri verdien)", async () => {
    const outcomes: Array<[string, Record<string, unknown>, string]> = [
      ["lokator for annen tenant", { vault_locator: `orgs/${B}/prod/X` }, "locator_tenant_mismatch"], ["lokator for annet miljo", { vault_locator: `orgs/${A}/dev/X` }, "locator_environment_mismatch"],
      ["lokator med ..", { vault_locator: `orgs/${A}/prod/a..b` }, "locator_invalid"], ["frist over tabellen", { risk_class: "D", rotation_max_age_days: 31 }, "max_age_exceeds_class"],
      ["special med frist", { risk_class: "special", rotation_max_age_days: 10 }, "special_has_no_calendar"], ["rotasjon i fremtiden", { last_rotated_at: new Date(NOW.getTime() + DAY).toISOString() }, "last_rotated_in_future"]
    ];
    for (const [label, over, problem] of outcomes) {
      try {
        await registry.register(input(over), OWNER);
        throw new Error(`skulle feile: ${label}`);
      } catch (e) {
        expect(e).toBeInstanceOf(SecretRefRegistryError);
        expect((e as SecretRefRegistryError).code).toBe("input_invalid");
        expect((e as SecretRefRegistryError).problems).toContain(problem);
        expect((e as Error).message).not.toContain("orgs/");
      }
    }
    expect(await codeOf(registry.register({ ...input(), secret_value: "x" }, OWNER))).toBe("input_invalid");
    expect(await codeOf(registry.register("tekst", OWNER))).toBe("input_invalid");
  });

  it("verdi-lignende tekst avvises (value_like) uten a gjengis: i formal, statisk ref, lokatornavn og aktor", async () => {
    const tokenLike = `ghp_${"aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lO6".slice(0, 36)}`;
    const longRun = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4a1";
    for (const over of [{ purpose: tokenLike.toLowerCase().replace(/[^a-z0-9_]/g, "_") }, { purpose: longRun.replace(/[0-9]/g, "x").slice(0, 38) }, { vault_locator: `orgs/${A}/prod/${longRun}` }, { credential_ref: `X${longRun.toUpperCase()}` }]) {
      const outcome = await codeOf(registry.register(input(over), OWNER));
      expect(outcome, JSON.stringify(Object.keys(over))).toMatch(/^(value_like|input_invalid)$/);
    }
    expect(await codeOf(registry.register(input({ vault_locator: `orgs/${A}/prod/${longRun}` }), OWNER))).toBe("value_like");
    expect(await codeOf(registry.register(input(), `person:${longRun}`))).toBe("actor_invalid");
    try {
      await registry.register(input({ vault_locator: `orgs/${A}/prod/${longRun}` }), OWNER);
    } catch (e) {
      expect((e as Error).message).not.toContain(longRun);
    }
  });

  it("aktor, korrelasjon, connector og reservert ref kontrolleres", async () => {
    expect(await codeOf(registry.register(input(), "owner"))).toBe("actor_invalid");
    expect(await codeOf(registry.register(input(), "person:"))).toBe("actor_invalid");
    expect(await codeOf(registry.register(input(), OWNER, "has space"))).toBe("correlation_invalid");
    expect(await codeOf(registry.register(input({ connector_id: "unknown_conn" }), OWNER))).toBe("connector_unknown");
    expect(await codeOf(registry.register(input({ connector_id: null }), OWNER))).toBe("NO_ERROR");
    expect(await codeOf(registry.register(input({ credential_ref: "RESERVED_INTERNAL_REF" }), OWNER))).toBe("credential_ref_reserved");
  });

  it("en statisk ref under en connector MA vaere en av connectorens egne (lukket liste); uten connector, uten ref eller uten liste for connectoren er det ingen kontroll", async () => {
    expect(await codeOf(registry.register(input({ connector_id: "fiken", credential_ref: "STRIPE_TOKEN" }), OWNER))).toBe("connector_ref_mismatch");
    expect(await codeOf(registry.register(input({ connector_id: "fiken", credential_ref: "FIKEN_TOKEN" }), OWNER))).toBe("NO_ERROR");
    expect(await codeOf(registry.register(input({ connector_id: "fiken", credential_ref: "FIKEN_COMPANY" }), OWNER))).toBe("NO_ERROR");
    expect(await codeOf(registry.register(input({ connector_id: "fiken", credential_ref: null }), OWNER))).toBe("NO_ERROR");
    expect(await codeOf(registry.register(input({ connector_id: null, credential_ref: "STRIPE_TOKEN" }), OWNER))).toBe("NO_ERROR");
    expect(await codeOf(registry.register(input({ connector_id: "vipps", credential_ref: "ANY_REF_NAME" }), OWNER))).toBe("NO_ERROR");
    // en avvist registrering etterlater ingen rad
    const mismatched = await db.admin.query("SELECT 1 FROM secret_refs WHERE tenant_id = $1 AND connector_id = 'fiken' AND credential_ref = 'STRIPE_TOKEN'", [A]);
    expect(mismatched.rowCount).toBe(0);
  });

  it("samme lokator eller statiske navn mens det forste lever er conflict; ukjent tenant er tenant_not_found", async () => {
    const first = await registry.register(input(), OWNER);
    expect(await codeOf(registry.register(input({ vault_locator: first.vault_locator }), OWNER))).toBe("conflict");
    expect(await codeOf(registry.register(input({ credential_ref: first.credential_ref }), OWNER))).toBe("conflict");
    expect(await codeOf(registry.register(input({ tenant_id: "tenant-zzz", vault_locator: "orgs/tenant-zzz/prod/X1" }), OWNER))).toBe("tenant_not_found");
  });
});

describe("hendelsesstyrt rotasjon (K6)", () => {
  it("hver utloser setter rotation_required med statusendring, hendelse, revisjon og signal; allerede satt er en no-op", async () => {
    for (const trigger of ROTATION_TRIGGERS) {
      const row = await registry.register(input(), OWNER);
      const before = signals.signals.length;
      const res = await registry.markRotationRequired(A, row.secret_ref_id, trigger, SYSTEM, `corr-${trigger}`);
      expect(res.changed).toBe(true);
      expect(res.row.status).toBe("rotation_required");
      const events = await registry.events(A, row.secret_ref_id);
      expect(events.map((e) => [e.event_type, e.from_status, e.to_status, e.reason_code, e.correlation])).toEqual([["registered", null, "active", "registered", null], ["rotation_required", "active", "rotation_required", trigger, `corr-${trigger}`]]);
      const audit = (await auditRows("vault.rotation_required")).filter((a) => a.payload["secret_ref_id"] === row.secret_ref_id);
      expect(audit.length).toBe(1);
      expect(audit[0]).toMatchObject({ decision: "ALLOW", reason: trigger });
      expect(signals.signals.length).toBe(before + 1);
      expect(signals.signals.at(-1)).toMatchObject({ kind: "rotation_required", tenant_id: A, code: trigger, secret_ref_id: row.secret_ref_id, environment: "prod" });
      const again = await registry.markRotationRequired(A, row.secret_ref_id, trigger, SYSTEM);
      expect(again.changed).toBe(false);
      expect((await registry.events(A, row.secret_ref_id)).length).toBe(2);
      expect(signals.signals.length).toBe(before + 1);
    }
  });

  it("ugyldig utloser, ukjent ref og et tilbakekalt ref avvises", async () => {
    const row = await registry.register(input(), OWNER);
    expect(await codeOf(registry.markRotationRequired(A, row.secret_ref_id, "max_age" as never, SYSTEM))).toBe("trigger_invalid");
    expect(await codeOf(registry.markRotationRequired(A, newSecretRefId(), "leak", SYSTEM))).toBe("ref_not_found");
    expect(await codeOf(registry.markRotationRequired(A, "ikke-en-id", "leak", SYSTEM))).toBe("ref_not_found");
    expect(await codeOf(registry.markRotationRequired(B, row.secret_ref_id, "leak", SYSTEM))).toBe("ref_not_found");
    await registry.revoke(A, row.secret_ref_id, "leak", OWNER);
    expect(await codeOf(registry.markRotationRequired(A, row.secret_ref_id, "leak", SYSTEM))).toBe("transition_illegal");
  });

  it("en utloser midt i en rotasjon sender refet tilbake (rotation_failed), og en feilet rotasjon beholder kravet", async () => {
    const row = await registry.register(input(), OWNER);
    await registry.startRotation(A, row.secret_ref_id, OWNER);
    expect((await registry.markRotationRequired(A, row.secret_ref_id, "incident_suspected", SYSTEM)).row.status).toBe("rotation_required");
    expect((await registry.events(A, row.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered", "rotation_started", "rotation_failed"]);
    await registry.startRotation(A, row.secret_ref_id, OWNER);
    expect((await registry.failRotation(A, row.secret_ref_id, OWNER)).row.status).toBe("rotation_required");
    expect(await codeOf(registry.failRotation(A, row.secret_ref_id, OWNER))).toBe("transition_illegal");
  });

  it("en rotasjon kan bare MISLYKKES mens den pagar: failRotation pa et aktivt ref er ulovlig (tilstandsmaskinen alene ville latt active > rotation_required passere)", async () => {
    const row = await registry.register(input(), OWNER);
    expect(await codeOf(registry.failRotation(A, row.secret_ref_id, OWNER))).toBe("transition_illegal");
    expect((await registry.get(A, row.secret_ref_id))!.status).toBe("active");
    expect((await registry.events(A, row.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered"]);
  });

  it("requireRotationFor treffer ogsa refs MIDT i en rotasjon (rotating > rotation_required): kravet gjelder den nye verdien", async () => {
    const t = "tenant-bulk-rotating";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'BulkRotating', 'business')", [t]);
    const active = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULKR_1` }), OWNER);
    const rotating = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULKR_2` }), OWNER);
    await registry.startRotation(t, rotating.secret_ref_id, OWNER);
    expect(await registry.requireRotationFor({ tenant_id: t, trigger: "offboarding" }, SYSTEM)).toEqual({ matched: 2, changed: 2, skipped: 0, failed: 0 });
    expect((await registry.get(t, active.secret_ref_id))!.status).toBe("rotation_required");
    expect((await registry.get(t, rotating.secret_ref_id))!.status).toBe("rotation_required");
    expect((await registry.events(t, rotating.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered", "rotation_started", "rotation_failed"]);
  });

  it("requireRotationFor treffer kun levende refs som passer filteret", async () => {
    const t = "tenant-bulk";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Bulk', 'business')", [t]);
    const a1 = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULK_1`, connector_id: "stripe" }), OWNER);
    const a2 = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULK_2`, connector_id: "stripe" }), OWNER);
    const v1 = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULK_3`, connector_id: "vipps" }), OWNER);
    const dead = await registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/BULK_4`, connector_id: "stripe" }), OWNER);
    await registry.revoke(t, dead.secret_ref_id, "leak", OWNER);
    expect(await registry.requireRotationFor({ tenant_id: t, trigger: "leak", connector_id: "stripe" }, SYSTEM)).toEqual({ matched: 2, changed: 2, skipped: 0, failed: 0 });
    expect((await registry.get(t, a1.secret_ref_id))!.status).toBe("rotation_required");
    expect((await registry.get(t, a2.secret_ref_id))!.status).toBe("rotation_required");
    expect((await registry.get(t, v1.secret_ref_id))!.status).toBe("active");
    expect((await registry.get(t, dead.secret_ref_id))!.status).toBe("revoked");
    expect(await registry.requireRotationFor({ tenant_id: t, trigger: "tenant_change" }, SYSTEM)).toEqual({ matched: 1, changed: 1, skipped: 0, failed: 0 });
    expect(await codeOf(registry.requireRotationFor({ tenant_id: t, trigger: "nope" as never }, SYSTEM))).toBe("trigger_invalid");
  });

  it("samtidige utlosere er serialisert: ett statusskifte, en hendelse", async () => {
    const row = await registry.register(input(), OWNER);
    const results = await Promise.all([1, 2, 3, 4].map(() => registry.markRotationRequired(A, row.secret_ref_id, "leak", SYSTEM)));
    expect(results.filter((r) => r.changed).length).toBe(1);
    expect((await registry.events(A, row.secret_ref_id)).filter((e) => e.event_type === "rotation_required").length).toBe(1);
  });
});

describe("rotasjonsforlopet og avvikling", () => {
  it("ferdig rotasjon flytter baseline og apner refet igjen; bakover/fremtid avvises; en rotasjon uten start er lov fra rotation_required", async () => {
    const row = await registry.register(input({ last_rotated_at: daysAgo(40) }), OWNER);
    await registry.startRotation(A, row.secret_ref_id, OWNER);
    expect((await registry.startRotation(A, row.secret_ref_id, OWNER)).changed).toBe(false);
    expect(await codeOf(registry.completeRotation(A, row.secret_ref_id, new Date(NOW.getTime() + DAY), OWNER))).toBe("rotated_at_invalid");
    expect(await codeOf(registry.completeRotation(A, row.secret_ref_id, new Date(daysAgo(50)), OWNER))).toBe("rotated_at_invalid");
    expect(await codeOf(registry.completeRotation(A, row.secret_ref_id, new Date("ugyldig"), OWNER))).toBe("rotated_at_invalid");
    const done = await registry.completeRotation(A, row.secret_ref_id, new Date(daysAgo(0)), OWNER);
    expect(done.row.status).toBe("active");
    expect(done.row.last_rotated_at).toBe(daysAgo(0));
    expect((await registry.events(A, row.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered", "rotation_started", "rotation_completed"]);
    expect(await codeOf(registry.completeRotation(A, row.secret_ref_id, new Date(daysAgo(0)), OWNER))).toBe("transition_illegal");
    const req = await registry.register(input(), OWNER);
    await registry.markRotationRequired(A, req.secret_ref_id, "owner_change", OWNER);
    expect((await registry.completeRotation(A, req.secret_ref_id, new Date(NOW.getTime() - 1000), OWNER)).row.status).toBe("active");
  });

  it("revoke/retire: lukkede arsaker, no-op ved gjentakelse, revisjon, og et tilbakekalt ref styrer fortsatt navnet mens et avviklet frigir det", async () => {
    const row = await registry.register(input({ credential_ref: "GOV_NAME_X" }), OWNER);
    expect(await codeOf(registry.revoke(A, row.secret_ref_id, "no_longer_needed", OWNER))).toBe("reason_invalid");
    expect(await codeOf(registry.revoke(A, row.secret_ref_id, "tekst" as never, OWNER))).toBe("reason_invalid");
    // eierens egen beslutning er en lovlig arsak til tilbakekalling (ikke bare en utloser), men `superseded` hører til avvikling
    expect(await codeOf(registry.revoke(A, row.secret_ref_id, "superseded", OWNER))).toBe("reason_invalid");
    const decided = await registry.register(input(), OWNER);
    expect((await registry.revoke(A, decided.secret_ref_id, "owner_decision", OWNER)).row.status).toBe("revoked");
    expect((await registry.events(A, decided.secret_ref_id)).map((e) => e.reason_code)).toEqual(["registered", "owner_decision"]);
    expect((await registry.revoke(A, row.secret_ref_id, "leak", OWNER)).changed).toBe(true);
    expect((await registry.revoke(A, row.secret_ref_id, "leak", OWNER)).changed).toBe(false);
    expect((await auditRows("vault.ref_revoked")).filter((a) => a.payload["secret_ref_id"] === row.secret_ref_id).length).toBe(1);
    expect(await codeOf(registry.register(input({ credential_ref: "GOV_NAME_X" }), OWNER))).toBe("conflict");
    expect(await codeOf(registry.retire(A, row.secret_ref_id, "leak", OWNER))).toBe("reason_invalid");
    expect((await registry.retire(A, row.secret_ref_id, "superseded", OWNER)).row.status).toBe("retired");
    expect((await registry.retire(A, row.secret_ref_id, "superseded", OWNER)).changed).toBe(false);
    expect((await auditRows("vault.ref_retired")).filter((a) => a.payload["secret_ref_id"] === row.secret_ref_id).length).toBe(1);
    expect(await codeOf(registry.startRotation(A, row.secret_ref_id, OWNER))).toBe("transition_illegal");
    expect(await codeOf(registry.register(input({ credential_ref: "GOV_NAME_X" }), OWNER))).toBe("NO_ERROR");
    expect((await registry.events(A, row.secret_ref_id)).map((e) => e.event_type)).toEqual(["registered", "revoked", "retired"]);
  });
});

describe("rotasjonsvurdering og kalenderforfall (K6, mater EV-17)", () => {
  it("assessments males per levende ref og endrer ingenting; sweepOverdue reviderer overdue/stale hoyst en gang per dogn uten a endre status", async () => {
    const t = "tenant-sweep";
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'Sweep', 'business')", [t]);
    const mk = (n: string, over: Record<string, unknown>) => registry.register(input({ tenant_id: t, vault_locator: `orgs/${t}/prod/SW_${n}`, connector_id: null, credential_ref: null, ...over }), OWNER);
    const ok = await mk("OK", { risk_class: "D", last_rotated_at: daysAgo(2) });
    const soon = await mk("SOON", { risk_class: "D", last_rotated_at: daysAgo(25) });
    const overdue = await mk("OVER", { risk_class: "D", last_rotated_at: daysAgo(40) });
    const stale = await mk("STALE", { risk_class: "D", last_rotated_at: daysAgo(70) });
    const unknown = await mk("NONE", { risk_class: "C", last_rotated_at: null });
    const special = await mk("SPEC", { risk_class: "special", last_rotated_at: daysAgo(4000) });
    const dead = await mk("DEAD", { risk_class: "D", last_rotated_at: daysAgo(500) });
    await registry.revoke(t, dead.secret_ref_id, "leak", OWNER);
    const byId = new Map((await registry.assessments(t, NOW)).map((a) => [a.ref.secret_ref_id, a.rotation.status]));
    expect([ok, soon, overdue, stale, unknown, special].map((r) => byId.get(r.secret_ref_id))).toEqual(["ok", "due_soon", "overdue", "stale", "stale", "special"]);
    expect(byId.has(dead.secret_ref_id)).toBe(false);
    const before = signals.signals.length;
    const first = await registry.sweepOverdue(t, NOW);
    expect(first).toEqual({ assessed: 6, reported: 3, already_reported: 0 });
    expect((await auditRows("vault.rotation_overdue", t)).length).toBe(3);
    expect(signals.signals.slice(before).map((s) => [s.kind, s.code])).toEqual([["rotation_overdue", "overdue"], ["rotation_overdue", "stale"], ["rotation_overdue", "stale"]]);
    expect(await registry.sweepOverdue(t, NOW)).toEqual({ assessed: 6, reported: 0, already_reported: 3 });
    // vinduet er 23 timer pa vurderingsklokken (B-L6: ikke 24, sa et daglig sveip med klokkejitter melder hver dag og ikke annenhver): 23 t minus 1 ms senere er det fortsatt meldt, noyaktig 23 timer senere meldes det pa nytt
    expect(await registry.sweepOverdue(t, new Date(NOW.getTime() + 23 * 3_600_000 - 1))).toEqual({ assessed: 6, reported: 0, already_reported: 3 });
    expect((await auditRows("vault.rotation_overdue", t)).length).toBe(3);
    expect(await registry.sweepOverdue(t, new Date(NOW.getTime() + 23 * 3_600_000))).toMatchObject({ reported: 3 });
    expect((await auditRows("vault.rotation_overdue", t)).length).toBe(6);
    // to timer etter siste melding er alt dedupet igjen; 23 timer etter den meldes det pa nytt
    expect(await registry.sweepOverdue(t, new Date(NOW.getTime() + 25 * 3_600_000))).toMatchObject({ reported: 0, already_reported: 3 });
    expect(await registry.sweepOverdue(t, new Date(NOW.getTime() + 46 * 3_600_000))).toMatchObject({ reported: 3 });
    // kalenderen er en maaling, ikke en sperre: ingen statusendring
    for (const r of [overdue, stale, unknown]) expect((await registry.get(t, r.secret_ref_id))!.status).toBe("active");
    expect(JSON.stringify(await auditRows("vault.rotation_overdue", t))).not.toContain("orgs/");
  });
});

describe("PgSecretRefReader og resolveren mot ekte RLS (runtime-rollen)", () => {
  it("leser kun egen tenant, ekskluderer avviklede refs fra navneoppslaget, og skriver last_used_at grovt (aldri for dode refs)", async () => {
    const reader = new PgSecretRefReader(db.app);
    const a = await registry.register(input({ credential_ref: "PG_NAME_A" }), OWNER);
    const b = await registry.register(input({ tenant_id: B, vault_locator: `orgs/${B}/prod/PG_B_1`, credential_ref: "PG_NAME_A" }), OWNER);
    expect((await reader.findById(A, a.secret_ref_id))?.secret_ref_id).toBe(a.secret_ref_id);
    expect(await reader.findById(A, b.secret_ref_id)).toBeNull();
    expect(await reader.findById(B, a.secret_ref_id)).toBeNull();
    expect((await reader.findByCredentialRef(A, "prod", "PG_NAME_A"))?.secret_ref_id).toBe(a.secret_ref_id);
    expect((await reader.findByCredentialRef(B, "prod", "PG_NAME_A"))?.secret_ref_id).toBe(b.secret_ref_id);
    expect(await reader.findByCredentialRef(A, "dev", "PG_NAME_A")).toBeNull();
    expect(await reader.touchUse(A, a.secret_ref_id, 3_600_000)).toBe(true);
    expect(await reader.touchUse(A, a.secret_ref_id, 3_600_000)).toBe(false);
    expect(await reader.touchUse(B, a.secret_ref_id, 0)).toBe(false);
    expect(await reader.touchUse(A, a.secret_ref_id, 0)).toBe(true);
    await registry.revoke(A, a.secret_ref_id, "leak", OWNER);
    expect(await reader.touchUse(A, a.secret_ref_id, 0)).toBe(false);
    expect((await reader.findByCredentialRef(A, "prod", "PG_NAME_A"))?.status).toBe("revoked");
    await registry.retire(A, a.secret_ref_id, "superseded", OWNER);
    expect(await reader.findByCredentialRef(A, "prod", "PG_NAME_A")).toBeNull();
    // en rad rort utenom tjenesten er en FEIL, ikke en stille tolkning
    await db.admin.query("ALTER TABLE secret_refs DISABLE TRIGGER secret_refs_update_guard");
    await db.admin.query("ALTER TABLE secret_refs DISABLE TRIGGER secret_refs_requires_event_trg");
    try {
      await db.admin.query("UPDATE secret_refs SET status = 'ukjent' WHERE secret_ref_id = $1", [b.secret_ref_id]).catch(() => undefined);
    } finally {
      await db.admin.query("ALTER TABLE secret_refs ENABLE TRIGGER secret_refs_update_guard");
      await db.admin.query("ALTER TABLE secret_refs ENABLE TRIGGER secret_refs_requires_event_trg");
    }
    expect((await reader.findById(B, b.secret_ref_id))?.status).toBe("active");
  });

  it("ende til ende: register (admin) -> resolver (runtime, ekte RLS, ekte revisjon) -> hvelv-fake; verdien lekker aldri; kryss-tenant gir ref_not_registered", async () => {
    const value = `pw_${"k3Zt".repeat(5)}_${Date.now().toString(36)}`;
    const row = await registry.register(input({ credential_ref: "E2E_NAME", vault_locator: `orgs/${A}/prod/E2E_KEY`, allowed_job_classes: ["interactive", "background_job"] }), OWNER);
    const vault = new FakeOrgVaultReader("prod");
    vault.set(`orgs/${A}/prod/E2E_KEY`, value);
    const identity = new InMemoryMachineIdentityProvider();
    const sink = new RecordingVaultSignalSink();
    const resolver = new OrgSecretResolver({ mode: "enforce", environment: "prod", defaultJobClass: "interactive", registry: new PgSecretRefReader(db.app), audit: new PgVaultAuditSink(db.app), signals: sink, identity, vault });
    const ok = await resolver.resolve({ credentialRef: row.secret_ref_id, identity: { tenant_id: A, person_id: "person-1" }, tool: { tool_id: "payments", action: "charge" } });
    expect(ok).toEqual({ kind: "value", value });
    expect((await resolver.resolve({ credentialRef: "E2E_NAME", identity: { tenant_id: A, person_id: "person-1" } })).kind).toBe("value");
    expect((await registry.get(A, row.secret_ref_id))!.last_used_at).not.toBeNull();
    // bruk revideres hoyst en gang i timen (coalesced)
    expect((await auditRows("vault.resolved")).filter((r) => r.payload["secret_ref_id"] === row.secret_ref_id).length).toBe(1);
    // kryss-tenant med gjettet id: RLS skjuler raden
    expect(await resolver.resolve({ credentialRef: row.secret_ref_id, identity: { tenant_id: B, person_id: "person-2" } })).toEqual({ kind: "denied", reason: "credential_unavailable" });
    const denied = await auditRows("vault.denied", B);
    expect(denied.at(-1)).toMatchObject({ decision: "DENY", reason: "ref_not_registered" });
    expect(sink.signals.at(-1)).toMatchObject({ kind: "denied", tenant_id: B, code: "ref_not_registered" });
    // tilbakekalt -> nektet, ikke legacy
    await registry.revoke(A, row.secret_ref_id, "leak", OWNER);
    expect(await resolver.resolve({ credentialRef: "E2E_NAME", identity: { tenant_id: A, person_id: "person-1" } })).toEqual({ kind: "denied", reason: "credential_unavailable" });
    // ingen audit-rad (heller ikke for resolved/denied) inneholder verdien eller lokatoren
    const all = await db.admin.query("SELECT payload::text AS p, coalesce(reason, '') AS r FROM audit_events WHERE type LIKE 'vault.%'");
    expect(JSON.stringify(all.rows)).not.toContain(value);
    expect(JSON.stringify(all.rows)).not.toContain("orgs/");
    // observe mot samme rad: legacy + would_deny
    const observer = new OrgSecretResolver({ mode: "observe", environment: "prod", defaultJobClass: "interactive", registry: new PgSecretRefReader(db.app), audit: new PgVaultAuditSink(db.app), signals: sink });
    expect(await observer.resolve({ credentialRef: row.secret_ref_id, identity: { tenant_id: A, person_id: "person-1" } })).toEqual({ kind: "legacy" });
    expect((await auditRows("vault.would_deny")).at(-1)).toMatchObject({ decision: "ALLOW", reason: "ref_not_active" });
    void withTenantTransaction;
  });
});
