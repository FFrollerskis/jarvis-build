import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ensurePlatformRole } from "../src/services/platform-role.ts";
import {
  PLATFORM_AUDIT_EVENTS, PLATFORM_AUDIT_FIELDS, PLATFORM_BREAK_GLASS_POLICIES, PLATFORM_CATEGORIES, PLATFORM_ENVIRONMENTS, PLATFORM_OWNER_ROLES, PLATFORM_RISK_CLASSES, PLATFORM_ROTATION_POLICIES,
  PLATFORM_DENIAL_REASONS, PLATFORM_ROTATION_REASONS, PLATFORM_SERVICES, PLATFORM_STATUSES, PLATFORM_STORAGES, PlatformRegistryError, PlatformSecretRegistry, REASON_CODE_RE, ROTATION_CLOCK_SKEW_MS, validateRegistration, type PlatformSecretEntry
} from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K3): PlatformSecretRegistry mot EKTE Postgres, som den EGNE platform-rollen (aldri jarvis_app, aldri en global pool). CRUD paa metadata med revisjon i SAMME transaksjon (hvem/hva/naar,
 * aldri verdier), idempotent registrering, rotasjonsmerking (kalender + hendelse), to-person-review for special, avvikling, bruksregistrering med coalescing, og drift-vakter mot skjemaet.
 */
const DAY = 86_400_000;
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let platformPool: pg.Pool;
let port = 0;

const clock = { current: new Date("2026-12-01T12:00:00.000Z") };
const now = (): Date => new Date(clock.current.getTime());
const daysAgo = (n: number): Date => new Date(clock.current.getTime() - n * DAY);
const OWNER = { kind: "person" as const, id: "owner-1", source: "owner_cli", task_id: "task-1", session_id: "session-1" };
const SECOND = { kind: "person" as const, id: "reviewer-1", source: "owner_cli" };
const SYSTEM = { kind: "system" as const, id: "sweep", source: "sweep" };

let registry: PlatformSecretRegistry;
let seq = 0;

/** Syntetisk, gyldig registrering med unik id/noekkel. */
function input(over: Record<string, unknown> = {}): Record<string, unknown> {
  seq += 1;
  return {
    platform_secret_id: `prod.t${seq}-token`, environment: "prod", category: "dns", display_name: `Test token ${seq}`, purpose: "Syntetisk testoppforing", owner_role: "platform_owner",
    storage: "platform_vault", vault_path: "/dns", vault_key: `T${seq}_TOKEN`, legacy_ref: `JARVIS_T${seq}_TOKEN`, allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age",
    break_glass_policy: "none", ...over
  };
}

async function registerActive(over: Record<string, unknown> = {}, rotatedDaysAgo = 1): Promise<PlatformSecretEntry> {
  // En platform_vault-oppfoering kan kun registreres som active med eksplisitt attestasjon av vault-verifisering (B-L4); testene bruker den som snarvei til en levende oppfoering.
  const r = await registry.register(input({ status: "active", last_rotated_at: daysAgo(rotatedDaysAgo), ...over }), OWNER, { vault_verified: true });
  return r.entry;
}

const auditRows = async (id: string) => (await admin.query("SELECT event_type, from_status, to_status, reason_code, changed_fields, registry_version, actor_kind, actor_id, source, service, task_id, session_id FROM platform_secret_audit WHERE platform_secret_id = $1 ORDER BY at, registry_version NULLS LAST, (event_type IN ('rotation_event_noted', 'use_denied')), event_type", [id])).rows as Array<Record<string, unknown>>;

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "NO_ERROR";
  } catch (e) {
    return e instanceof PlatformRegistryError ? e.code : `OTHER:${(e as Error).message}`;
  }
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-reg-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "pw", max: 3 });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await ensurePlatformRole(admin, { user: "jarvis_platform_reg", password: "RegistryPassw0rd-AAAAAAAAAAAAAA" });
  platformPool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_platform_reg", password: "RegistryPassw0rd-AAAAAAAAAAAAAA", max: 4 });
  platformPool.on("error", () => undefined);
  registry = new PlatformSecretRegistry(platformPool, { now });
}, 240_000);

afterAll(async () => {
  await platformPool?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

describe("register: idempotent, revidert, verdi-fri", () => {
  it("oppretter (created=true) med revisjonsrad v1 merket med aktoer/kilde/task/session; ingen verdi finnes noe sted", async () => {
    const { created, entry } = await registry.register(input({ platform_secret_id: "prod.reg-a", vault_key: "REG_A" }), OWNER);
    expect(created).toBe(true);
    expect(entry).toMatchObject({ platform_secret_id: "prod.reg-a", status: "not_migrated", version: 1, created_by: "person:owner-1", updated_by: "person:owner-1", last_rotated_at: null });
    expect(await auditRows("prod.reg-a")).toEqual([{
      event_type: "registered", from_status: null, to_status: "not_migrated", reason_code: null, changed_fields: [], registry_version: 1, actor_kind: "person", actor_id: "owner-1", source: "owner_cli", service: null,
      task_id: "task-1", session_id: "session-1"
    }]);
  });

  it("idempotent: samme registrering igjen gir created=false, ingen ny versjon og ingen ny revisjonsrad", async () => {
    const same = input({ platform_secret_id: "prod.reg-idem", vault_key: "REG_IDEM" });
    const first = await registry.register(same, OWNER);
    const second = await registry.register({ ...same, allowed_services: ["platform-plane"] }, SYSTEM);
    expect(second.created).toBe(false);
    expect(second.entry).toEqual(first.entry);
    expect((await auditRows("prod.reg-idem")).length).toBe(1);
  });

  it("samme id med ANNEN metadata er en konflikt (rekkefoelgen i allowed_services spiller ingen rolle): feltnavn, aldri verdier; ingenting endres", async () => {
    const base = input({ platform_secret_id: "prod.reg-conflict", vault_key: "REG_CONFLICT", allowed_services: ["migrate", "platform-plane"] });
    await registry.register(base, OWNER);
    await expect(registry.register({ ...base, allowed_services: ["platform-plane", "migrate"] }, OWNER)).resolves.toMatchObject({ created: false });
    const err = await registry.register({ ...base, display_name: "Annet navn", risk_class: "C" }, OWNER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlatformRegistryError);
    expect((err as PlatformRegistryError).code).toBe("registration_conflict");
    expect((err as PlatformRegistryError).fields).toEqual(["display_name", "risk_class"]);
    expect((err as Error).message).not.toContain("Annet navn");
    expect((await registry.get("prod.reg-conflict"))?.display_name).toBe(base["display_name"]);
    expect((await auditRows("prod.reg-conflict")).length).toBe(1);
  });

  it("ugyldig input/aktoer kaster validation_failed/invalid_actor uten aa skrive noe og uten aa gjengi verdien", async () => {
    const secretLike = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const e1 = await registry.register(input({ platform_secret_id: "prod.reg-bad", vault_key: "REG_BAD", display_name: secretLike }), OWNER).catch((e: unknown) => e);
    expect((e1 as PlatformRegistryError).code).toBe("validation_failed");
    expect((e1 as PlatformRegistryError).problems).toEqual([{ field: "display_name", code: "invalid_pattern" }]);
    expect(JSON.stringify(e1) + String((e1 as Error).message)).not.toContain(secretLike);
    expect(await registry.get("prod.reg-bad")).toBeNull();
    expect(await code(registry.register(input({ platform_secret_id: "prod.reg-bad2", vault_key: "REG_BAD2" }), { kind: "robot", id: "x", source: "s" } as never))).toBe("invalid_actor");
    expect(await registry.get("prod.reg-bad2")).toBeNull();
  });

  it("samme vault-referanse for en ANNEN id avvises (vault_ref_in_use); andre miljoe med samme sti/noekkel er lov", async () => {
    await registry.register(input({ platform_secret_id: "prod.reg-ref1", vault_key: "REG_REF", vault_path: "/refs" }), OWNER);
    expect(await code(registry.register(input({ platform_secret_id: "prod.reg-ref2", vault_key: "REG_REF", vault_path: "/refs" }), OWNER))).toBe("vault_ref_in_use");
    expect(await code(registry.register(input({ platform_secret_id: "staging.reg-ref1", environment: "staging", vault_key: "REG_REF", vault_path: "/refs" }), OWNER))).toBe("NO_ERROR");
  });

  it("registrering kan aldri tillate en tenant-runtime-tjeneste (kode og skjema): validation_failed, ingen rad", async () => {
    expect(await code(registry.register(input({ platform_secret_id: "prod.reg-svc", vault_key: "REG_SVC", allowed_services: ["platform-plane", "worker"] }), OWNER))).toBe("validation_failed");
    expect(await registry.get("prod.reg-svc")).toBeNull();
  });
});

describe("get/list", () => {
  it("get gir null for ukjent/ugyldig id (aldri en feil som gjengir id-en), list filtrerer paa miljoe/status/kategori og er deterministisk sortert", async () => {
    expect(await registry.get("prod.does-not-exist")).toBeNull();
    expect(await registry.get("not a valid id")).toBeNull();
    const all = await registry.list();
    expect(all.map((e) => e.platform_secret_id)).toEqual([...all.map((e) => e.platform_secret_id)].sort());
    expect((await registry.list({ environment: "staging" })).map((e) => e.platform_secret_id)).toEqual(["staging.reg-ref1"]);
    expect((await registry.list({ status: "active" })).every((e) => e.status === "active")).toBe(true);
    expect((await registry.list({ category: "dns", status: "not_migrated", environment: "prod" })).length).toBeGreaterThan(0);
  });
});

describe("updateMetadata: kun metadata, revidert, optimistisk laas", () => {
  it("endrer etikett/formaal: ny versjon, revisjon med kun FELTNAVN; ingen endring er en no-op (ingen versjon/revisjon)", async () => {
    const e = await registerActive({ platform_secret_id: "prod.upd-a", vault_key: "UPD_A" });
    const u = await registry.updateMetadata(e.platform_secret_id, { display_name: "Nytt navn", purpose: "Nytt formaal" }, OWNER);
    expect(u).toMatchObject({ version: 2, display_name: "Nytt navn", updated_by: "person:owner-1" });
    const rows = await auditRows("prod.upd-a");
    expect(rows[rows.length - 1]).toMatchObject({ event_type: "updated", registry_version: 2, changed_fields: ["display_name", "purpose"] });
    const same = await registry.updateMetadata(e.platform_secret_id, { display_name: "Nytt navn" }, OWNER);
    expect(same.version).toBe(2);
    expect((await auditRows("prod.upd-a")).length).toBe(2);
  });

  it("allowed_services sorteres/dedupes, og et forsoek paa aa tillate en tenant-tjeneste avvises uten endring", async () => {
    const e = await registerActive({ platform_secret_id: "prod.upd-svc", vault_key: "UPD_SVC" });
    const u = await registry.updateMetadata(e.platform_secret_id, { allowed_services: ["platform-plane", "migrate", "migrate"] }, OWNER);
    expect(u.allowed_services).toEqual(["migrate", "platform-plane"]);
    expect(await code(registry.updateMetadata(e.platform_secret_id, { allowed_services: ["platform-plane", "api"] }, OWNER))).toBe("validation_failed");
    expect((await registry.get(e.platform_secret_id))?.allowed_services).toEqual(["migrate", "platform-plane"]);
  });

  it("verdi-lignende innhold avvises (felt:kode) og raden er uendret; ukjente/uforanderlige felt (id, miljoe, status, last_rotated_at ...) avvises som unknown_field", async () => {
    const e = await registerActive({ platform_secret_id: "prod.upd-bad", vault_key: "UPD_BAD" });
    const token = ["sk", "-ant-", "api03-abcdefghij1234567890"].join("");
    const err = await registry.updateMetadata(e.platform_secret_id, { purpose: `bruk ${token}` }, OWNER).catch((x: unknown) => x);
    expect((err as PlatformRegistryError).code).toBe("validation_failed");
    expect(String((err as Error).message) + JSON.stringify(err)).not.toContain(token);
    for (const field of ["platform_secret_id", "environment", "status", "last_rotated_at", "version", "created_by", "rotation_due_reason", "retired_at", "last_used_at"]) {
      expect(await code(registry.updateMetadata(e.platform_secret_id, { [field]: "x" } as never, OWNER)), field).toBe("unknown_field");
    }
    expect((await registry.get(e.platform_secret_id))?.version).toBe(1);
  });

  it("optimistisk laas: feil expectedVersion gir version_conflict; riktig virker; ukjent id gir not_found; retired kan ikke endres", async () => {
    const e = await registerActive({ platform_secret_id: "prod.upd-lock", vault_key: "UPD_LOCK" });
    expect(await code(registry.updateMetadata(e.platform_secret_id, { purpose: "Ett" }, OWNER, 5))).toBe("version_conflict");
    expect(await code(registry.updateMetadata(e.platform_secret_id, { purpose: "Ett" }, OWNER, 1))).toBe("NO_ERROR");
    expect(await code(registry.updateMetadata("prod.nope-nope", { purpose: "Ett" }, OWNER))).toBe("not_found");
    await registry.retire(e.platform_secret_id, OWNER, "decommissioned");
    expect(await code(registry.updateMetadata(e.platform_secret_id, { purpose: "To" }, OWNER))).toBe("entry_retired");
  });

  it("risikoklasse/rotasjonspolicy kan endres (revidert) men special krever fortsatt en ikke-kalenderpolicy, og override kan bare stramme", async () => {
    const e = await registerActive({ platform_secret_id: "prod.upd-class", vault_key: "UPD_CLASS", risk_class: "B" });
    expect(await code(registry.updateMetadata(e.platform_secret_id, { risk_class: "special" }, OWNER))).toBe("validation_failed");
    const u = await registry.updateMetadata(e.platform_secret_id, { risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "two_person" }, OWNER);
    expect(u).toMatchObject({ risk_class: "special", rotation_policy: "runbook_only" });
    const d = await registerActive({ platform_secret_id: "prod.upd-ovr", vault_key: "UPD_OVR", risk_class: "D" });
    expect(await code(registry.updateMetadata(d.platform_secret_id, { max_age_days_override: 31 }, OWNER))).toBe("validation_failed");
    expect((await registry.updateMetadata(d.platform_secret_id, { max_age_days_override: 7 }, OWNER)).max_age_days_override).toBe(7);
  });
});

describe("markMigrated / confirmLegacyRemoved", () => {
  it("platform_vault krever vault-verifisering; host_env tar eierbekreftelse; setter aktiv + rotasjonsgrunnlag; revisjon `migrated` med bevistype", async () => {
    const v = (await registry.register(input({ platform_secret_id: "prod.mig-vault", vault_key: "MIG_VAULT" }), OWNER)).entry;
    expect(await code(registry.markMigrated(v.platform_secret_id, OWNER, { rotated_at: daysAgo(2), evidence: "owner_confirmed" }))).toBe("vault_verification_required");
    const m = await registry.markMigrated(v.platform_secret_id, OWNER, { rotated_at: daysAgo(2), evidence: "vault_verified" });
    expect(m).toMatchObject({ status: "active", version: 2 });
    expect(m.last_rotated_at?.toISOString()).toBe(daysAgo(2).toISOString());
    expect((await auditRows(v.platform_secret_id)).at(-1)).toMatchObject({ event_type: "migrated", from_status: "not_migrated", to_status: "active", reason_code: "vault_verified", changed_fields: ["status", "last_rotated_at"] });
    const h = (await registry.register(input({ platform_secret_id: "prod.mig-host", storage: "host_env", vault_path: null, vault_key: null }), OWNER)).entry;
    expect((await registry.markMigrated(h.platform_secret_id, OWNER, { rotated_at: daysAgo(10), evidence: "owner_confirmed" })).status).toBe("active");
  });

  it("avvises: fremtidig dato, ugyldig dato, feil status, ukjent bevistype, ukjent id", async () => {
    const e = (await registry.register(input({ platform_secret_id: "prod.mig-bad", vault_key: "MIG_BAD" }), OWNER)).entry;
    expect(await code(registry.markMigrated(e.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime() + DAY), evidence: "vault_verified" }))).toBe("rotated_at_in_future");
    expect(await code(registry.markMigrated(e.platform_secret_id, OWNER, { rotated_at: new Date("x"), evidence: "vault_verified" }))).toBe("rotated_at_invalid");
    expect(await code(registry.markMigrated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(1), evidence: "trust_me" as never }))).toBe("invalid_evidence");
    await registry.markMigrated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(1), evidence: "vault_verified" });
    expect(await code(registry.markMigrated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(1), evidence: "vault_verified" }))).toBe("invalid_transition");
    expect(await code(registry.markMigrated("prod.nope-nope", OWNER, { rotated_at: daysAgo(1), evidence: "vault_verified" }))).toBe("not_found");
  });

  it("confirmLegacyRemoved: kun aktive platform_vault-oppforinger med legacy_ref; idempotent; revidert", async () => {
    const e = await registerActive({ platform_secret_id: "prod.leg-a", vault_key: "LEG_A" });
    const c = await registry.confirmLegacyRemoved(e.platform_secret_id, OWNER);
    expect(c.legacy_removed_at?.toISOString()).toBe(clock.current.toISOString());
    expect((await auditRows(e.platform_secret_id)).at(-1)).toMatchObject({ event_type: "legacy_removed", changed_fields: ["legacy_removed_at"] });
    expect((await registry.confirmLegacyRemoved(e.platform_secret_id, OWNER)).version).toBe(c.version);
    const noRef = await registerActive({ platform_secret_id: "prod.leg-b", vault_key: "LEG_B", legacy_ref: null });
    expect(await code(registry.confirmLegacyRemoved(noRef.platform_secret_id, OWNER))).toBe("no_legacy_ref");
    const pending = (await registry.register(input({ platform_secret_id: "prod.leg-c", vault_key: "LEG_C" }), OWNER)).entry;
    expect(await code(registry.confirmLegacyRemoved(pending.platform_secret_id, OWNER))).toBe("invalid_transition");
  });
});

describe("markRotated: rotasjonsmerking", () => {
  it("aktiv -> nytt rotasjonsgrunnlag (standard naa); rotation_due -> aktiv med aarsak fjernet; revisjon `rotated`", async () => {
    const e = await registerActive({ platform_secret_id: "prod.rot-a", vault_key: "ROT_A" }, 20);
    const r = await registry.markRotated(e.platform_secret_id, OWNER);
    expect(r.last_rotated_at?.toISOString()).toBe(clock.current.toISOString());
    expect((await auditRows(e.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotated", from_status: "active", to_status: "active", changed_fields: ["last_rotated_at"] });
    await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
    expect((await registry.get(e.platform_secret_id))?.status).toBe("rotation_due");
    const after = await registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(0) });
    expect(after).toMatchObject({ status: "active", rotation_due_reason: null });
    expect((await auditRows(e.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotated", from_status: "rotation_due", to_status: "active", changed_fields: ["status", "rotation_due_reason"] });
  });

  it("avvises: ikke etter fremtiden, ikke foer forrige rotasjon, ikke for not_migrated/retired", async () => {
    const e = await registerActive({ platform_secret_id: "prod.rot-b", vault_key: "ROT_B" }, 5);
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime() + 1000) }))).toBe("rotated_at_in_future");
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(6) }))).toBe("rotated_at_not_after_previous");
    const pending = (await registry.register(input({ platform_secret_id: "prod.rot-c", vault_key: "ROT_C" }), OWNER)).entry;
    expect(await code(registry.markRotated(pending.platform_secret_id, OWNER))).toBe("invalid_transition");
    await registry.retire(e.platform_secret_id, OWNER, "replaced");
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER))).toBe("entry_retired");
  });

  it("special + break_glass two_person krever BÅDE attestert testet prosedyre og en ANNEN person som reviewer: to revisjonsrader (utfoerer + reviewer); samme person avvises", async () => {
    const e = await registerActive({ platform_secret_id: "prod.rot-sp", vault_key: "ROT_SP", risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "two_person", category: "backup" }, 100);
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER))).toBe("tested_procedure_required");
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { procedure_tested: true }))).toBe("two_person_review_required");
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { procedure_tested: true, reviewer: OWNER }))).toBe("two_person_review_required");
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { procedure_tested: true, reviewer: { kind: "robot" } as never }))).toBe("invalid_actor");
    const r = await registry.markRotated(e.platform_secret_id, OWNER, { procedure_tested: true, reviewer: SECOND });
    expect(r.version).toBe(2);
    const rows = (await auditRows(e.platform_secret_id)).filter((x) => x["registry_version"] === 2);
    expect(rows.map((x) => `${x["event_type"]}:${x["actor_id"]}:${x["reason_code"]}`).sort()).toEqual(["rotated:owner-1:tested_procedure", "rotated:reviewer-1:second_review"]);
  });

  it("HF3 ss 5.4 «der mulig»: en ENEEIER kan rotere special uten reviewer (kun testet-prosedyre-attestasjon), og to_person krever reviewer ogsaa for en vanlig klasse", async () => {
    const solo = await registerActive({ platform_secret_id: "prod.rot-solo", vault_key: "ROT_SOLO", risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "offline_escrow", category: "backup" }, 100);
    expect(await code(registry.markRotated(solo.platform_secret_id, OWNER))).toBe("tested_procedure_required");
    expect(await code(registry.markRotated(solo.platform_secret_id, OWNER, { procedure_tested: false }))).toBe("tested_procedure_required");
    expect(await code(registry.markRotated(solo.platform_secret_id, OWNER, { procedure_tested: true }))).toBe("NO_ERROR");
    const rows = (await auditRows(solo.platform_secret_id)).filter((x) => x["registry_version"] === 2);
    expect(rows.map((x) => `${x["event_type"]}:${x["actor_id"]}:${x["reason_code"]}`)).toEqual(["rotated:owner-1:tested_procedure"]);
    const d = await registerActive({ platform_secret_id: "prod.rot-2p", vault_key: "ROT_2P", break_glass_policy: "two_person" }, 3);
    expect(await code(registry.markRotated(d.platform_secret_id, OWNER))).toBe("two_person_review_required");
    expect(await code(registry.markRotated(d.platform_secret_id, OWNER, { reviewer: SECOND }))).toBe("NO_ERROR");
  });

  it("en valgfri reviewer (ikke two_person) maa vaere en ANNEN person, og registreres som andre revisjonsrad; en vanlig klasse krever ikke testet prosedyre", async () => {
    const e = await registerActive({ platform_secret_id: "prod.rot-opt", vault_key: "ROT_OPT" }, 10);
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { reviewer: OWNER }))).toBe("reviewer_must_differ");
    const r = await registry.markRotated(e.platform_secret_id, OWNER, { reviewer: SECOND });
    expect(r.version).toBe(2);
    const rows = (await auditRows(e.platform_secret_id)).filter((x) => x["registry_version"] === 2);
    expect(rows.map((x) => `${x["event_type"]}:${x["actor_id"]}:${x["reason_code"]}`).sort()).toEqual(["rotated:owner-1:null", "rotated:reviewer-1:second_review"]);
  });
});

describe("requireRotation: hendelsesstyrt rotasjon (D-MC-36)", () => {
  it("D + incident og A + owner_change krever rotasjon; A + offboarding er kun notert; max_age er ikke en hendelse", async () => {
    const d = await registerActive({ platform_secret_id: "prod.ev-d", vault_key: "EV_D", risk_class: "D" });
    const r = await registry.requireRotation(d.platform_secret_id, "incident", OWNER);
    expect(r).toMatchObject({ required: true, applied: true, entry: { status: "rotation_due", rotation_due_reason: "incident", version: 2 } });
    expect((await auditRows(d.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotation_required", from_status: "active", to_status: "rotation_due", reason_code: "incident", changed_fields: ["status", "rotation_due_reason"] });
    const a = await registerActive({ platform_secret_id: "prod.ev-a", vault_key: "EV_A", risk_class: "A" });
    expect(await registry.requireRotation(a.platform_secret_id, "offboarding", OWNER)).toMatchObject({ required: false, applied: false, entry: { status: "active", version: 1 } });
    expect((await auditRows(a.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotation_event_noted", reason_code: "offboarding", registry_version: 1 });
    expect(await registry.requireRotation(a.platform_secret_id, "owner_change", OWNER)).toMatchObject({ required: true, applied: true });
    expect(await code(registry.requireRotation(a.platform_secret_id, "max_age" as never, OWNER))).toBe("invalid_reason");
    expect(await code(registry.requireRotation(a.platform_secret_id, "bogus" as never, OWNER))).toBe("invalid_reason");
  });

  it("en hendelse overstyrer kalender-forfall; en senere hendelse paa en allerede hendelsesforfalt oppfoering noteres uten aa endre aarsaken; retired/not_migrated noteres bare", async () => {
    const e = await registerActive({ platform_secret_id: "prod.ev-over", vault_key: "EV_OVER", risk_class: "D" }, 40);
    await registry.syncRotationStatus(SYSTEM);
    expect((await registry.get(e.platform_secret_id))).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age" });
    const first = await registry.requireRotation(e.platform_secret_id, "compromise_suspected", OWNER);
    expect(first).toMatchObject({ required: true, applied: true, entry: { rotation_due_reason: "compromise_suspected" } });
    const second = await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
    expect(second).toMatchObject({ required: true, applied: false, entry: { rotation_due_reason: "compromise_suspected" } });
    expect((await auditRows(e.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotation_event_noted", reason_code: "leak_suspected" });
    const pending = (await registry.register(input({ platform_secret_id: "prod.ev-pend", vault_key: "EV_PEND" }), OWNER)).entry;
    expect(await registry.requireRotation(pending.platform_secret_id, "leak_suspected", OWNER)).toMatchObject({ required: true, applied: false, entry: { status: "not_migrated" } });
    await registry.retire(pending.platform_secret_id, OWNER, "decommissioned");
    expect(await code(registry.requireRotation(pending.platform_secret_id, "leak_suspected", OWNER))).toBe("entry_retired");
  });
});

describe("syncRotationStatus + rotasjonspolicy (konfigurerbar, kun stramming)", () => {
  it("aktive oppforinger forbi fristen blir rotation_due(max_age); idempotent; foer fristen og special/event_driven roeres ikke", async () => {
    const late = await registerActive({ platform_secret_id: "prod.syn-late", vault_key: "SYN_LATE", risk_class: "C" }, 91);
    const ok = await registerActive({ platform_secret_id: "prod.syn-ok", vault_key: "SYN_OK", risk_class: "C" }, 89);
    const root = await registerActive({ platform_secret_id: "prod.syn-root", vault_key: "SYN_ROOT", risk_class: "special", rotation_policy: "runbook_only" }, 2000);
    const ev = await registerActive({ platform_secret_id: "prod.syn-ev", vault_key: "SYN_EV", rotation_policy: "event_driven" }, 2000);
    const changed = await registry.syncRotationStatus(SYSTEM);
    expect(changed).toContain(late.platform_secret_id);
    for (const id of [ok.platform_secret_id, root.platform_secret_id, ev.platform_secret_id]) expect(changed, id).not.toContain(id);
    expect(await registry.get(late.platform_secret_id)).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age", version: 2 });
    expect((await auditRows(late.platform_secret_id)).at(-1)).toMatchObject({ event_type: "rotation_required", reason_code: "max_age", actor_kind: "system", actor_id: "sweep", source: "sweep" });
    expect(await registry.syncRotationStatus(SYSTEM)).not.toContain(late.platform_secret_id);
    expect((await registry.get(ok.platform_secret_id))?.status).toBe("active");
  });

  it("kalendersvepet roerer KUN aktive oppforinger: en hendelsesforfalt (rotation_due) beholder aarsak og versjon, og not_migrated/retired roeres ikke (ingen ny revisjon, ikke i listen over endrede)", async () => {
    const ev = await registerActive({ platform_secret_id: "prod.syn-event", vault_key: "SYN_EVENT", risk_class: "D" }, 5);
    await registry.requireRotation(ev.platform_secret_id, "leak_suspected", OWNER);
    const eventBefore = await registry.get(ev.platform_secret_id);
    expect(eventBefore).toMatchObject({ status: "rotation_due", rotation_due_reason: "leak_suspected", version: 2 });
    const pending = (await registry.register(input({ platform_secret_id: "prod.syn-pending", vault_key: "SYN_PENDING" }), OWNER)).entry;
    const retired = await registerActive({ platform_secret_id: "prod.syn-retired", vault_key: "SYN_RETIRED", risk_class: "D" }, 400);
    await registry.retire(retired.platform_secret_id, OWNER, "decommissioned");
    const before = { pending: await registry.get(pending.platform_secret_id), retired: await registry.get(retired.platform_secret_id) };
    const auditCount = async (): Promise<number> => Number(((await admin.query("SELECT count(*) AS n FROM platform_secret_audit")).rows[0] as { n: string }).n);
    const auditBefore = await auditCount();
    const changed = await registry.syncRotationStatus(SYSTEM);
    for (const id of [ev.platform_secret_id, pending.platform_secret_id, retired.platform_secret_id]) expect(changed, id).not.toContain(id);
    expect(await registry.get(ev.platform_secret_id)).toEqual(eventBefore);
    expect(await registry.get(pending.platform_secret_id)).toEqual(before.pending);
    expect(await registry.get(retired.platform_secret_id)).toEqual(before.retired);
    // revisjonen vokste kun med det svepet faktisk endret (andre aktive oppforinger fra tidligere tester kan ha forfalt): ingen rad for disse tre
    expect(await auditCount()).toBe(auditBefore + changed.length);
    expect((await auditRows(ev.platform_secret_id)).filter((r) => r.reason_code === "max_age")).toEqual([]);
  });

  it("policytabellen kan stramme (A til 100: en 120 dager gammel A-hemmelighet forfaller), ikke lempe over planen, og endringen revideres; get gir planens verdier som standard", async () => {
    expect(await registry.getRotationPolicy()).toEqual({ A: 365, B: 180, C: 90, D: 30 });
    const e = await registerActive({ platform_secret_id: "prod.pol-a", vault_key: "POL_A", risk_class: "A" }, 120);
    expect(await registry.syncRotationStatus(SYSTEM)).not.toContain(e.platform_secret_id);
    await registry.setRotationPolicy("A", 100, OWNER);
    expect(await registry.getRotationPolicy()).toMatchObject({ A: 100 });
    expect(await registry.syncRotationStatus(SYSTEM)).toContain(e.platform_secret_id);
    const rows = (await admin.query("SELECT event_type, platform_secret_id, reason_code, changed_fields, actor_id FROM platform_secret_audit WHERE event_type = 'rotation_policy_changed'")).rows;
    expect(rows).toEqual([{ event_type: "rotation_policy_changed", platform_secret_id: null, reason_code: "class_a", changed_fields: ["max_age_days"], actor_id: "owner-1" }]);
    expect(await code(registry.setRotationPolicy("A", 366, OWNER))).toBe("policy_above_plan_ceiling");
    expect(await code(registry.setRotationPolicy("D", 31, OWNER))).toBe("policy_above_plan_ceiling");
    expect(await code(registry.setRotationPolicy("A", 0, OWNER))).toBe("invalid_policy");
    expect(await code(registry.setRotationPolicy("special" as never, 10, OWNER))).toBe("invalid_policy");
    expect(await code(registry.setRotationPolicy("A", 1.5, OWNER))).toBe("invalid_policy");
    await registry.setRotationPolicy("A", 100, OWNER); // uendret: ingen ny revisjon
    expect((await admin.query("SELECT count(*)::int AS n FROM platform_secret_audit WHERE event_type = 'rotation_policy_changed'")).rows[0]).toEqual({ n: 1 });
    await registry.setRotationPolicy("A", 365, OWNER);
  });
});

describe("recordUse / recordDenied: bruk er revidert, men coalesced", () => {
  it("registrerer siste bruk + tjeneste; samme tjeneste innen intervallet coalesces; en annen tjeneste eller etter intervallet registreres; kun tillatte tjenester", async () => {
    const e = await registerActive({ platform_secret_id: "prod.use-a", vault_key: "USE_A", allowed_services: ["migrate", "platform-plane"] });
    const first = await registry.recordUse(e.platform_secret_id, "platform-plane", SYSTEM);
    expect(first).toMatchObject({ recorded: true, entry: { last_used_by_service: "platform-plane", version: 2 } });
    expect(first.entry.last_used_at?.toISOString()).toBe(clock.current.toISOString());
    clock.current = new Date(clock.current.getTime() + 30 * 60_000);
    expect(await registry.recordUse(e.platform_secret_id, "platform-plane", SYSTEM)).toMatchObject({ recorded: false, entry: { version: 2 } });
    expect(await registry.recordUse(e.platform_secret_id, "migrate", SYSTEM)).toMatchObject({ recorded: true, entry: { last_used_by_service: "migrate", version: 3 } });
    clock.current = new Date(clock.current.getTime() + 61 * 60_000);
    expect(await registry.recordUse(e.platform_secret_id, "migrate", SYSTEM)).toMatchObject({ recorded: true, entry: { version: 4 } });
    expect(await code(registry.recordUse(e.platform_secret_id, "worker", SYSTEM))).toBe("service_not_allowed");
    expect(await code(registry.recordUse(e.platform_secret_id, "not-listed", SYSTEM))).toBe("service_not_allowed");
    const uses = (await auditRows(e.platform_secret_id)).filter((x) => x["event_type"] === "used");
    expect(uses.map((x) => [x["service"], x["registry_version"]])).toEqual([["platform-plane", 2], ["migrate", 3], ["migrate", 4]]);
  });

  it("not_migrated/retired kan ikke brukes (not_available); recordDenied revideres uten aa roere registeret (ukjent id lagres som NULL)", async () => {
    const p = (await registry.register(input({ platform_secret_id: "prod.use-b", vault_key: "USE_B" }), OWNER)).entry;
    expect(await code(registry.recordUse(p.platform_secret_id, "platform-plane", SYSTEM))).toBe("not_available");
    expect(await code(registry.recordUse("prod.nope-nope", "platform-plane", SYSTEM))).toBe("not_found");
    await registry.recordDenied(p.platform_secret_id, "platform-plane", "not_available", SYSTEM);
    await registry.recordDenied("prod.never-registered", "worker", "unknown_secret", SYSTEM);
    expect((await registry.get(p.platform_secret_id))?.version).toBe(1);
    expect((await auditRows(p.platform_secret_id)).at(-1)).toMatchObject({ event_type: "use_denied", reason_code: "not_available", service: "platform-plane", registry_version: null });
    const orphan = (await admin.query("SELECT platform_secret_id, reason_code, service FROM platform_secret_audit WHERE event_type = 'use_denied' AND reason_code = 'unknown_secret'")).rows;
    expect(orphan).toEqual([{ platform_secret_id: null, reason_code: "unknown_secret", service: "worker" }]);
    expect(await code(registry.recordDenied(p.platform_secret_id, "Bad Service", "x", SYSTEM))).toBe("validation_failed");
  });

  it("nektelsesgrunnen er en LUKKET liste (ingen fritekst i revisjonen): alle listede grunner revideres, alt annet - ogsaa et velformet kodenavn - er validation_failed og skriver ingenting", async () => {
    const p = (await registry.register(input({ platform_secret_id: "prod.use-c", vault_key: "USE_C" }), OWNER)).entry;
    expect([...PLATFORM_DENIAL_REASONS].sort()).toEqual(["environment_mismatch", "not_available", "not_in_vault", "not_migrated", "no_vault_reference", "retired", "service_not_allowed", "unknown_secret"].sort());
    for (const reason of PLATFORM_DENIAL_REASONS) {
      expect(REASON_CODE_RE.test(reason), `${reason} er et gyldig revisjonsmoenster (SQL-CHECK)`).toBe(true);
      await registry.recordDenied(p.platform_secret_id, "platform-plane", reason, SYSTEM);
    }
    expect((await auditRows(p.platform_secret_id)).filter((r) => r.event_type === "use_denied").map((r) => r.reason_code).sort()).toEqual([...PLATFORM_DENIAL_REASONS].sort());
    const before = Number(((await admin.query("SELECT count(*) AS n FROM platform_secret_audit")).rows[0] as { n: string }).n);
    for (const bad of ["some_other_reason", "invalid_service", "invalid_actor", "x", "UNKNOWN_SECRET", "unknown_secret ", "", "see: dokument", "hunter2=abc"]) {
      let problems: unknown;
      try {
        await registry.recordDenied(p.platform_secret_id, "platform-plane", bad, SYSTEM);
      } catch (e) {
        problems = e instanceof PlatformRegistryError ? { code: e.code, problems: e.problems } : "OTHER";
      }
      expect(problems, `«${bad}»`).toEqual({ code: "validation_failed", problems: [{ field: "reason_code", code: "invalid_enum" }] });
    }
    expect(Number(((await admin.query("SELECT count(*) AS n FROM platform_secret_audit")).rows[0] as { n: string }).n)).toBe(before);
    expect(await code(registry.recordDenied(p.platform_secret_id, "platform-plane", undefined as never, SYSTEM))).toBe("validation_failed");
  });

  it("recordDenied: et UGYLDIG tjenestenavn (med gyldig grunn) er validation_failed paa feltet service (aldri en DB-feil) og skriver ingenting; en velformet tenant-tjeneste kan revideres som nektet bruk", async () => {
    const p = (await registry.register(input({ platform_secret_id: "prod.use-d", vault_key: "USE_D" }), OWNER)).entry;
    const total = async (): Promise<number> => Number(((await admin.query("SELECT count(*) AS n FROM platform_secret_audit")).rows[0] as { n: string }).n);
    const before = await total();
    const mixed20 = ["k3j9", "x2m7", "q1w8", "e4r6", "t5y0"].join("");
    const hex24 = ["a1b2c3", "d4e5f6", "a1b2c3", "d4e5f6"].join("");
    for (const bad of ["Bad Service", "a b", "API", "a".repeat(25), mixed20, hex24, "", undefined as never]) {
      let problems: unknown;
      try {
        await registry.recordDenied(p.platform_secret_id, bad, "service_not_allowed", SYSTEM);
      } catch (e) {
        problems = e instanceof PlatformRegistryError ? { code: e.code, problems: e.problems } : "OTHER";
      }
      expect(problems, String(bad)).toEqual({ code: "validation_failed", problems: [{ field: "service", code: "invalid_pattern" }] });
    }
    expect(await total()).toBe(before);
    await registry.recordDenied(p.platform_secret_id, "api", "service_not_allowed", SYSTEM);
    expect(await total()).toBe(before + 1);
  });
});

describe("retire", () => {
  it("avvikler en oppfoering (irreversibelt): retired_at settes, aarsak fra lukket liste, revidert; videre handlinger avvises; dobbel avvikling er en feil", async () => {
    const e = await registerActive({ platform_secret_id: "prod.ret-a", vault_key: "RET_A" });
    await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
    const r = await registry.retire(e.platform_secret_id, OWNER, "compromised");
    expect(r).toMatchObject({ status: "retired", rotation_due_reason: null, version: 3 });
    expect(r.retired_at?.toISOString()).toBe(clock.current.toISOString());
    expect((await auditRows(e.platform_secret_id)).at(-1)).toMatchObject({ event_type: "retired", from_status: "rotation_due", to_status: "retired", reason_code: "compromised", changed_fields: ["status", "rotation_due_reason", "retired_at"] });
    expect(await code(registry.retire(e.platform_secret_id, OWNER, "decommissioned"))).toBe("entry_retired");
    expect(await code(registry.retire((await registerActive({ platform_secret_id: "prod.ret-b", vault_key: "RET_B" })).platform_secret_id, OWNER, "because" as never))).toBe("invalid_reason");
    expect(await code(registry.retire("prod.nope-nope", OWNER, "decommissioned"))).toBe("not_found");
  });
});

describe("listStale / staleReport mot databasen", () => {
  it("bruker policytabellen og gir en sanert rapport uten pekere", async () => {
    const stale = await registerActive({ platform_secret_id: "prod.stl-a", vault_key: "STL_A_KEY", vault_path: "/stale-path", risk_class: "B" }, 400);
    const findings = await registry.listStale();
    expect(findings.find((f) => f.platform_secret_id === stale.platform_secret_id && f.kind === "rotation_overdue")).toMatchObject({ risk_class: "B", severity: "medium", days: 220 });
    const report = await registry.staleReport();
    const text = JSON.stringify(report);
    expect(report.schema).toBe("platform-stale-report/v1");
    expect(report.counts.total).toBeGreaterThan(10);
    for (const forbidden of ["STL_A_KEY", "/stale-path", "JARVIS_T", "Test token", "Syntetisk testoppforing", "platform-plane"]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("samtidighet", () => {
  it("to samtidige markRotated paa samme rad serialiseres (FOR UPDATE): versjon +2, to revisjonsrader, ingen tapt oppdatering", async () => {
    const e = await registerActive({ platform_secret_id: "prod.con-a", vault_key: "CON_A" }, 10);
    const [a, b] = await Promise.all([registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(3) }), registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(2) })]).catch(async (err) => {
      // den ene kan tape paa «ikke foer forrige rotasjon» hvis den kjoerer sist: da er raden fortsatt konsistent
      expect((err as PlatformRegistryError).code).toBe("rotated_at_not_after_previous");
      return [null, null];
    });
    const row = (await registry.get(e.platform_secret_id)) as PlatformSecretEntry;
    expect(row.version).toBe(a === null || b === null ? 2 : 3);
    expect((await auditRows(e.platform_secret_id)).filter((x) => x["event_type"] === "rotated").length).toBe(row.version - 1);
  });
});

describe("drift-vakter: kode-vokabularer og monstre mot skjemaet", () => {
  /** Leser `= ANY (ARRAY['a'::text, ...])`-listen fra en CHECK-definisjon (pg_get_constraintdef normaliserer IN-lister slik). */
  async function enumOf(table: string, constraint: string): Promise<string[]> {
    const r = await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2", [`public.${table}`, constraint]);
    const def = (r.rows[0] as { def: string } | undefined)?.def ?? "";
    return [...def.matchAll(/'([^']*)'::text/g)].map((m) => m[1] as string).sort();
  }

  it("alle lukkede vokabularer i koden er NOYAKTIG CHECK-listene i skjemaet", async () => {
    const reg = (c: string) => enumOf("platform_secret_registry", c);
    expect(await reg("platform_secret_registry_environment_ck")).toEqual([...PLATFORM_ENVIRONMENTS].sort());
    expect(await reg("platform_secret_registry_category_ck")).toEqual([...PLATFORM_CATEGORIES].sort());
    expect(await reg("platform_secret_registry_owner_role_ck")).toEqual([...PLATFORM_OWNER_ROLES].sort());
    expect(await reg("platform_secret_registry_storage_ck")).toEqual([...PLATFORM_STORAGES].sort());
    expect(await reg("platform_secret_registry_risk_class_ck")).toEqual([...PLATFORM_RISK_CLASSES].sort());
    expect(await reg("platform_secret_registry_rotation_policy_ck")).toEqual([...PLATFORM_ROTATION_POLICIES].sort());
    expect(await reg("platform_secret_registry_break_glass_ck")).toEqual([...PLATFORM_BREAK_GLASS_POLICIES].sort());
    expect(await reg("platform_secret_registry_status_ck")).toEqual([...PLATFORM_STATUSES].sort());
    expect(await reg("platform_secret_registry_due_reason_enum_ck")).toEqual([...PLATFORM_ROTATION_REASONS].sort());
    expect(await reg("platform_secret_registry_services_ck")).toEqual([...PLATFORM_SERVICES].sort());
    expect(await reg("platform_secret_registry_last_used_by_ck")).toEqual([...PLATFORM_SERVICES].sort());
    const aud = (c: string) => enumOf("platform_secret_audit", c);
    expect(await aud("platform_secret_audit_event_type_ck")).toEqual([...PLATFORM_AUDIT_EVENTS].sort());
    expect(await aud("platform_secret_audit_changed_fields_ck")).toEqual([...PLATFORM_AUDIT_FIELDS].sort());
    expect(await aud("platform_secret_audit_actor_kind_ck")).toEqual(["person", "service", "system"]);
    expect(await aud("platform_secret_audit_from_status_ck")).toEqual([...PLATFORM_STATUSES].sort());
  });

  it("TS-validatoren avviser ALT SQL avviser (aldri en DB-feil i stedet for en tydelig feil), og er lik for rene moenster-tilfeller; kun skanner/entropi-regler er strengere i TS", async () => {
    const base = (id: number, over: Record<string, unknown>): Record<string, unknown> => ({
      platform_secret_id: `prod.diff${id}-token`, environment: "prod", category: "dns", display_name: "Diff test", purpose: "Syntetisk", owner_role: "platform_owner", storage: "platform_vault", vault_path: "/diff",
      vault_key: `DIFF_${id}_KEY`, legacy_ref: null, allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age", break_glass_policy: "none", status: "not_migrated", ...over
    });
    // [feltoverstyring, forventet TS-ok, forventet SQL-ok]. SQL-ok=true og TS-ok=false er LOV kun for skanner/entropi (TS strengere); TS-ok=true og SQL-ok=false er ALDRI lov.
    const corpus: Array<[Record<string, unknown>, boolean, boolean]> = [
      [{}, true, true],
      [{ display_name: "ÆØÅ test (nøkkel)" }, true, true],
      [{ display_name: "a" }, false, false], [{ display_name: " lead" }, false, false], [{ display_name: "trail " }, false, false], [{ display_name: "a=b" }, false, false],
      [{ display_name: `x${"y".repeat(25)} z` }, false, false], [{ display_name: `x${"y".repeat(23)} z` }, true, true],
      [{ purpose: "Slutter med punktum." }, true, true], [{ purpose: "Slutter med komma," }, false, false],
      [{ vault_path: "/" }, true, true], [{ vault_path: "/a/b-c/d_e.f" }, true, true], [{ vault_path: "/a/.b" }, false, false], [{ vault_path: "/a//b" }, false, false], [{ vault_path: "//" }, false, false],
      [{ vault_key: "ABC" }, true, true], [{ vault_key: "AB" }, false, false], [{ vault_key: "B".repeat(16) }, true, true], [{ vault_key: "B".repeat(17) }, false, false], [{ vault_key: "A_1_" + "9".repeat(17) }, false, false],
      [{ legacy_ref: "JARVIS_X_Y" }, true, true], [{ legacy_ref: "jarvis_x" }, false, false],
      // LUKKET tjenestevokabular (A-F2): kun PLATFORM_SERVICES er lov i begge lag; alt annet (ogsaa velformede navn) avvises i begge
      [{ allowed_services: ["migrate"] }, true, true], [{ allowed_services: [...PLATFORM_SERVICES] }, true, true], [{ allowed_services: ["ab"] }, false, false], [{ allowed_services: ["a"] }, false, false],
      [{ allowed_services: ["a-b-c", "d-e"] }, false, false], [{ allowed_services: ["voice-gateway"] }, false, false], [{ allowed_services: ["platform-plane", "tenant-runtime"] }, false, false],
      [{ allowed_services: ["x".repeat(42)] }, false, false], [{ allowed_services: ["x".repeat(41)] }, false, false],
      // radtak og navnelengde (A-F2)
      [{ vault_path: `/${"g".repeat(25)}` }, false, false], [{ vault_path: `/${"g".repeat(24)}` }, true, true], [{ vault_path: `/${"a-".repeat(32)}b` }, false, false],
      [{ vault_key: `${"G".repeat(16)}_${"H".repeat(16)}_${"I".repeat(16)}_${"J".repeat(13)}` }, true, true], [{ vault_key: `${"G".repeat(16)}_${"H".repeat(16)}_${"I".repeat(16)}_${"J".repeat(14)}` }, false, false],
      [{ platform_secret_id: "prod.ab" }, true, true], [{ platform_secret_id: "prod.a" }, false, false], [{ platform_secret_id: `prod.${"a".repeat(21)}` }, false, false], [{ platform_secret_id: `prod.${"a".repeat(20)}` }, true, true],
      [{ platform_secret_id: `prod.${"a".repeat(10)}-${"b".repeat(10)}-${"c".repeat(10)}` }, true, true],
      // kun TS strengere (skanner/entropi): disse er SQL-gyldige mønstre men verdi-lignende
      [{ display_name: "Zk3q9Xv2LmN8bT5rY7uW" }, false, true],
      [{ purpose: "password is Hunter2Hunter2" }, false, true]
    ];
    let i = 0;
    for (const [over, tsOk, sqlOk] of corpus) {
      i += 1;
      const values = base(i, over);
      const r = validateRegistration(values);
      expect(r.ok, `TS ${JSON.stringify(over).slice(0, 80)}`).toBe(tsOk);
      const keys = Object.keys(values);
      const client = await admin.connect();
      let sqlAccepted = true;
      try {
        await client.query("BEGIN");
        await client.query(`INSERT INTO platform_secret_registry (${keys.join(", ")}, created_by, updated_by) VALUES (${keys.map((_, k) => `$${k + 1}`).join(", ")}, 'system:diff', 'system:diff')`, keys.map((k) => values[k]));
        await client.query("INSERT INTO platform_secret_audit (event_type, platform_secret_id, registry_version, actor_kind, actor_id, source) VALUES ('registered', $1, 1, 'system', 'diff', 'diff')", [values["platform_secret_id"]]);
        await client.query("COMMIT");
      } catch {
        sqlAccepted = false;
        await client.query("ROLLBACK").catch(() => undefined);
      } finally {
        client.release();
      }
      expect(sqlAccepted, `SQL ${JSON.stringify(over).slice(0, 80)}`).toBe(sqlOk);
      expect(!(tsOk && !sqlOk), "TS godtar aldri det SQL avviser").toBe(true);
    }
  });
});

describe("fiks-runde 1: tilstandsmaskin, bakdatering, ventende oppfoeringer og avvikling (B-L2..B-L7, B-M2)", () => {
  const waitingEntry = async (over: Record<string, unknown> = {}): Promise<PlatformSecretEntry> => (await registry.register(input(over), OWNER)).entry;

  it("B-L2: en hendelsesforfalt (lekkasje) kan ikke nulles med et bakdatert rotasjonstidspunkt; rotasjon datert paa/etter hendelsen virker; kalenderforfall er upaavirket", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const e = await registerActive({ platform_secret_id: "prod.f1-backdate", vault_key: "F1_BACKDATE", risk_class: "D" }, 20);
      await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
      expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(5) }))).toBe("rotated_at_before_event");
      expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: daysAgo(30) }))).toBe("rotated_at_not_after_previous");
      expect(await registry.get(e.platform_secret_id)).toMatchObject({ status: "rotation_due", rotation_due_reason: "leak_suspected" });
      // en senere (ogsaa notert) hendelse flytter grensen: rotasjonen maa vaere etter DEN
      clock.current = new Date(t0.getTime() + 60_000);
      await registry.requireRotation(e.platform_secret_id, "compromise_suspected", OWNER);
      expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: t0 }))).toBe("rotated_at_before_event");
      expect(await registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime()) })).toMatchObject({ status: "active", rotation_due_reason: null });
      // kalenderforfall (max_age) har ingen hendelse: et tidspunkt etter forrige rotasjon er lov
      const cal = await registerActive({ platform_secret_id: "prod.f1-backdate-cal", vault_key: "F1_BACKDATE_CAL", risk_class: "D" }, 40);
      await registry.syncRotationStatus(SYSTEM);
      expect(await registry.get(cal.platform_secret_id)).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age" });
      expect(await registry.markRotated(cal.platform_secret_id, OWNER, { rotated_at: daysAgo(35) })).toMatchObject({ status: "active" });
    } finally {
      clock.current = t0;
    }
  });

  it("B-M2/B-L2: en paakrevd hendelse paa en VENTENDE (not_migrated) oppfoering er synlig (migration_pending, hoey, EV-17 utloept), og mark-migrated med et bakdatert grunnlag besvarer den ikke", async () => {
    const w = await waitingEntry({ platform_secret_id: "prod.f1-wait", vault_key: "F1_WAIT" });
    const quiet = await waitingEntry({ platform_secret_id: "prod.f1-quiet", vault_key: "F1_QUIET" });
    const before = await registry.staleReport();
    expect(before.findings.filter((f) => f.platform_secret_id === w.platform_secret_id)).toEqual([]);
    const r = await registry.requireRotation(w.platform_secret_id, "leak_suspected", OWNER);
    expect(r).toMatchObject({ required: true, applied: false, entry: { status: "not_migrated" } });
    const report = await registry.staleReport();
    expect(report.findings.filter((f) => f.platform_secret_id === w.platform_secret_id)).toEqual([{ platform_secret_id: w.platform_secret_id, environment: "prod", category: "dns", risk_class: "D", kind: "migration_pending", severity: "high", days: 0 }]);
    expect(report.findings.filter((f) => f.platform_secret_id === quiet.platform_secret_id)).toEqual([]);
    const states = (await registry.ev17Export()).states;
    expect(states.find((s) => s.ref === w.platform_secret_id)).toMatchObject({ expires_at: new Date(clock.current.getTime() - 1).toISOString() });
    expect(states.find((s) => s.ref === quiet.platform_secret_id)).toBeUndefined();
    expect(await code(registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: daysAgo(3), evidence: "vault_verified" }))).toBe("rotated_at_before_event");
    expect(await registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime()), evidence: "vault_verified" })).toMatchObject({ status: "active" });
    expect((await registry.staleReport()).findings.filter((f) => f.platform_secret_id === w.platform_secret_id)).toEqual([]);
    // en hendelse som IKKE krever rotasjon for klassen (A: offboarding) er kun notert og gir ingen funn
    const a = await waitingEntry({ platform_secret_id: "prod.f1-wait-a", vault_key: "F1_WAIT_A", risk_class: "A" });
    expect(await registry.requireRotation(a.platform_secret_id, "offboarding", OWNER)).toMatchObject({ required: false, applied: false });
    expect((await registry.staleReport()).findings.filter((f) => f.platform_secret_id === a.platform_secret_id)).toEqual([]);
  });

  it("B-M2: en gammel ventende oppfoering (over 30 dager fra opprettelse) gir migration_pending (medium for D) uten hendelse", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const w = await waitingEntry({ platform_secret_id: "prod.f1-wait-old", vault_key: "F1_WAIT_OLD" });
      clock.current = new Date(t0.getTime() + 31 * DAY);
      expect((await registry.listStale()).filter((f) => f.platform_secret_id === w.platform_secret_id)).toEqual([{ platform_secret_id: w.platform_secret_id, environment: "prod", category: "dns", risk_class: "D", kind: "migration_pending", severity: "medium", days: 31 }]);
    } finally {
      clock.current = t0;
    }
  });

  it("B-L3: en avviklet oppfoering kan ikke registreres paa nytt med samme id (entry_retired, ikke stille created:false); en NY id kan bruke den frigjorte vault-referansen; en LEVENDE referanse er fortsatt opptatt", async () => {
    const e = await waitingEntry({ platform_secret_id: "prod.f1-retire", vault_key: "F1_RETIRE", vault_path: "/f1retire" });
    await registry.retire(e.platform_secret_id, OWNER, "replaced");
    expect(await code(registry.register(input({ platform_secret_id: "prod.f1-retire", vault_key: "F1_RETIRE", vault_path: "/f1retire" }), OWNER))).toBe("entry_retired");
    const again = await registry.register(input({ platform_secret_id: "prod.f1-retire-2", vault_key: "F1_RETIRE", vault_path: "/f1retire" }), OWNER);
    expect(again.created).toBe(true);
    expect(await code(registry.register(input({ platform_secret_id: "prod.f1-retire-3", vault_key: "F1_RETIRE", vault_path: "/f1retire" }), OWNER))).toBe("vault_ref_in_use");
    expect(await registry.get("prod.f1-retire")).toMatchObject({ status: "retired" });
  });

  it("B-L4: register(active) for platform_vault krever eksplisitt vault_verified-attestasjon (audit-aarsak vault_verified); host_env kan registreres aktiv med eierbekreftelse", async () => {
    const v = input({ platform_secret_id: "prod.f1-active-vault", vault_key: "F1_ACTIVE_VAULT", status: "active", last_rotated_at: daysAgo(1) });
    expect(await code(registry.register(v, OWNER))).toBe("vault_verification_required");
    expect(await registry.get("prod.f1-active-vault")).toBeNull();
    const ok = await registry.register(v, OWNER, { vault_verified: true });
    expect(ok.entry).toMatchObject({ status: "active" });
    expect((await auditRows("prod.f1-active-vault")).at(-1)).toMatchObject({ event_type: "registered", reason_code: "vault_verified" });
    const host = await registry.register(input({ platform_secret_id: "prod.f1-active-host", storage: "host_env", vault_path: null, vault_key: null, status: "active", last_rotated_at: daysAgo(1) }), OWNER);
    expect(host.entry).toMatchObject({ status: "active", storage: "host_env" });
    expect((await auditRows("prod.f1-active-host")).at(-1)).toMatchObject({ event_type: "registered", reason_code: "owner_confirmed" });
  });

  it("B-L4: en LEVENDE oppfoering kan ikke flyttes (storage/vault-referanse) eller svekkes (lavere klasse, lengre/borte kalenderfrist) via updateMetadata; stramming er lov; en ventende (not_migrated) kan endres fritt", async () => {
    const d = await registerActive({ platform_secret_id: "prod.f1-live", vault_key: "F1_LIVE", vault_path: "/f1live", risk_class: "D", max_age_days_override: 7 });
    const moved = async (patch: Record<string, unknown>): Promise<{ code: string; fields: string[] | undefined }> => {
      try {
        await registry.updateMetadata(d.platform_secret_id, patch as never, OWNER);
        return { code: "NO_ERROR", fields: undefined };
      } catch (e) {
        return e instanceof PlatformRegistryError ? { code: e.code, fields: e.fields } : { code: "OTHER", fields: undefined };
      }
    };
    expect(await moved({ vault_path: "/annet" })).toEqual({ code: "live_entry_location_fixed", fields: ["vault_path"] });
    expect(await moved({ vault_key: "F1_ANNEN" })).toEqual({ code: "live_entry_location_fixed", fields: ["vault_key"] });
    expect(await moved({ storage: "host_env", vault_path: null, vault_key: null })).toEqual({ code: "live_entry_location_fixed", fields: ["storage", "vault_path", "vault_key"] });
    expect(await moved({ risk_class: "A", max_age_days_override: null })).toEqual({ code: "live_entry_weakening", fields: ["risk_class"] });
    expect(await moved({ max_age_days_override: 20 })).toEqual({ code: "live_entry_weakening", fields: ["max_age_days_override"] });
    expect(await moved({ max_age_days_override: null })).toEqual({ code: "live_entry_weakening", fields: ["max_age_days_override"] });
    expect(await moved({ rotation_policy: "event_driven", max_age_days_override: null })).toEqual({ code: "live_entry_weakening", fields: ["rotation_policy", "max_age_days_override"] });
    expect(await moved({ max_age_days_override: 3 })).toEqual({ code: "NO_ERROR", fields: undefined }); // stramming
    expect(await moved({ display_name: "Nytt navn", purpose: "Nytt formaal" })).toEqual({ code: "NO_ERROR", fields: undefined });
    // klassen opp (A -> D) er lov; en rotation_due-oppfoering er like beskyttet
    const a = await registerActive({ platform_secret_id: "prod.f1-live-a", vault_key: "F1_LIVE_A", vault_path: "/f1livea", risk_class: "A" });
    expect(await registry.updateMetadata(a.platform_secret_id, { risk_class: "D" }, OWNER)).toMatchObject({ risk_class: "D" });
    await registry.requireRotation(a.platform_secret_id, "incident", OWNER);
    expect(await code(registry.updateMetadata(a.platform_secret_id, { risk_class: "B" }, OWNER))).toBe("live_entry_weakening");
    expect(await code(registry.updateMetadata(a.platform_secret_id, { vault_path: "/flyttet" }, OWNER))).toBe("live_entry_location_fixed");
    // en ventende oppfoering er ikke levende: alt kan endres
    const w = await waitingEntry({ platform_secret_id: "prod.f1-live-w", vault_key: "F1_LIVE_W", vault_path: "/f1livew", risk_class: "D" });
    expect(await registry.updateMetadata(w.platform_secret_id, { risk_class: "A", vault_path: "/f1livew2" }, OWNER)).toMatchObject({ risk_class: "A", vault_path: "/f1livew2" });
  });

  it("B-L5: recordUse uten endring (intervall 0, samme tidsstempel) er {recorded:false, entry} uten versjon eller revisjonsrad - aldri recorded:true med null", async () => {
    const strict = new PlatformSecretRegistry(platformPool, { now, usageMinIntervalMs: 0 });
    const e = await registerActive({ platform_secret_id: "prod.f1-use0", vault_key: "F1_USE0" });
    const first = await strict.recordUse(e.platform_secret_id, "platform-plane", OWNER);
    expect(first).toMatchObject({ recorded: true, entry: { version: 2, last_used_by_service: "platform-plane" } });
    const second = await strict.recordUse(e.platform_secret_id, "platform-plane", OWNER);
    expect(second.recorded).toBe(false);
    expect(second.entry).toMatchObject({ platform_secret_id: e.platform_secret_id, version: 2 });
    expect((await auditRows(e.platform_secret_id)).filter((r) => r.event_type === "used")).toHaveLength(1);
  });

  it("B-L6: hendelsesforfall (days) regnes fra revisjonsraden rotation_required, ikke fra updated_at som bruk bumper", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const e = await registerActive({ platform_secret_id: "prod.f1-days", vault_key: "F1_DAYS", risk_class: "D" }, 10);
      await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
      clock.current = new Date(t0.getTime() + 5 * DAY);
      await registry.recordUse(e.platform_secret_id, "platform-plane", OWNER); // bumper updated_at
      const f = (await registry.listStale()).find((x) => x.platform_secret_id === e.platform_secret_id && x.kind === "rotation_overdue");
      expect(f).toMatchObject({ days: 5, severity: "high" });
    } finally {
      clock.current = t0;
    }
  });

  it("B-L2: et KALENDERforfall med en gammel, BESVART hendelse i revisjonen godtar en rotasjon datert etter forrige rotasjon (hendelsessjekken er ubetinget, men den gamle hendelsen blokkerer ikke)", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const e = await registerActive({ platform_secret_id: "prod.f1-cal-after-event", vault_key: "F1_CAL_EVENT", risk_class: "D" }, 10);
      await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
      clock.current = new Date(t0.getTime() + 60_000);
      await registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime()) }); // besvarer hendelsen
      clock.current = new Date(t0.getTime() + 40 * DAY);
      await registry.syncRotationStatus(SYSTEM);
      expect(await registry.get(e.platform_secret_id)).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age" });
      expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: new Date(t0.getTime() + 30_000) }))).toBe("rotated_at_not_after_previous");
      expect(await registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: new Date(clock.current.getTime() - DAY) })).toMatchObject({ status: "active", rotation_due_reason: null });
      // en NY hendelse paa en kalenderforfalt oppfoering oppgraderer aarsaken (og blokkerer bakdatering)
      const f = await registerActive({ platform_secret_id: "prod.f1-cal-upgrade", vault_key: "F1_CAL_UP", risk_class: "D" }, 40);
      await registry.syncRotationStatus(SYSTEM);
      expect(await registry.get(f.platform_secret_id)).toMatchObject({ status: "rotation_due", rotation_due_reason: "max_age" });
      expect(await registry.requireRotation(f.platform_secret_id, "compromise_suspected", OWNER)).toMatchObject({ required: true, applied: true, entry: { rotation_due_reason: "compromise_suspected" } });
      expect(await code(registry.markRotated(f.platform_secret_id, OWNER, { rotated_at: daysAgo(35) }))).toBe("rotated_at_before_event");
    } finally {
      clock.current = t0;
    }
  });

  it("B-L6/B-M2: dager for en ventende hendelse regnes fra den SISTE notert hendelsen (ikke den eldste)", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const w = await waitingEntry({ platform_secret_id: "prod.f1-wait-two", vault_key: "F1_WAIT_TWO" });
      await registry.requireRotation(w.platform_secret_id, "leak_suspected", OWNER);
      clock.current = new Date(t0.getTime() + 3 * DAY);
      await registry.requireRotation(w.platform_secret_id, "compromise_suspected", OWNER);
      clock.current = new Date(t0.getTime() + 4 * DAY);
      const finding = (await registry.listStale()).find((f) => f.platform_secret_id === w.platform_secret_id);
      expect(finding).toMatchObject({ kind: "migration_pending", severity: "high", days: 1 });
    } finally {
      clock.current = t0;
    }
  });

  it("A-F2: recordUse avviser et UGYLDIG tjenestenavn (validation_failed, ingen revisjon, ingen versjon) FOER tillatt-sjekken; et velformet men ikke tillatt navn gir service_not_allowed", async () => {
    const e = await registerActive({ platform_secret_id: "prod.f1-use-names", vault_key: "F1_USE_NAMES" });
    const before = (await auditRows(e.platform_secret_id)).length;
    const mixed20 = ["k3j9", "x2m7", "q1w8", "e4r6", "t5y0"].join("");
    const hex24 = ["a1b2c3", "d4e5f6", "a1b2c3", "d4e5f6"].join("");
    for (const bad of ["API", "a b", "x".repeat(41), "a".repeat(25), mixed20, hex24, ""]) {
      expect(await code(registry.recordUse(e.platform_secret_id, bad, OWNER)), bad).toBe("validation_failed");
    }
    expect(await code(registry.recordUse(e.platform_secret_id, "migrate", OWNER))).toBe("service_not_allowed");
    expect(await code(registry.recordUse(e.platform_secret_id, "api", OWNER))).toBe("service_not_allowed");
    expect((await auditRows(e.platform_secret_id)).length).toBe(before);
    expect(await registry.get(e.platform_secret_id)).toMatchObject({ version: e.version });
  });

  it("B-L7: «en annen person» sammenlignes paa id uavhengig av kind (system:eier er ikke en annen enn person:eier)", async () => {
    const e = await registerActive({ platform_secret_id: "prod.f1-twoperson", vault_key: "F1_TWO", risk_class: "D", break_glass_policy: "two_person" });
    const sameId = { kind: "system" as const, id: OWNER.id, source: "owner_cli" };
    expect(await code(registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: now(), reviewer: sameId }))).toBe("two_person_review_required");
    const plain = await registerActive({ platform_secret_id: "prod.f1-oneperson", vault_key: "F1_ONE", risk_class: "D" });
    expect(await code(registry.markRotated(plain.platform_secret_id, OWNER, { rotated_at: now(), reviewer: sameId }))).toBe("reviewer_must_differ");
    expect(await registry.markRotated(e.platform_secret_id, OWNER, { rotated_at: now(), reviewer: SECOND })).toMatchObject({ status: "active" });
  });
});

describe("fiks-runde 2: fremtidsdaterte rader (A-N1), SQL-filter foer tak (B-N3), nodprosedyre (B-N2), ventende hendelse (B-N4) og XG16", () => {
  const SKEW = ROTATION_CLOCK_SKEW_MS;
  const ahead = (ms: number): PlatformSecretRegistry => new PlatformSecretRegistry(platformPool, { now: () => new Date(clock.current.getTime() + ms) });
  const waitingEntry = async (over: Record<string, unknown> = {}): Promise<PlatformSecretEntry> => (await registry.register(input(over), OWNER)).entry;
  const future = async (id: string) => (await registry.listStale()).filter((f) => f.platform_secret_id === id && f.kind === "future_dated_event");
  const insertAudit = async (id: string, at: string, eventType: string, reason: string | null): Promise<void> => {
    await platformPool.query(
      "INSERT INTO public.platform_secret_audit (at, event_type, platform_secret_id, registry_version, reason_code, actor_kind, actor_id, source) VALUES ($1::timestamptz, $2, $3, 1, $4, 'system', 'forger', 'test')", [at, eventType, id, reason]
    );
  };

  it("A-N1 (F3a-b): en hendelse fra en klokke som gaar 2 dager FOR blokkerer ikke rotasjon; den meldes som future_dated_event (hoey, 2 dager), og funnet forsvinner naar klokken har passert raden", async () => {
    const e = await registerActive({ platform_secret_id: "prod.f2-skew", vault_key: "F2_SKEW", risk_class: "D" }, 5);
    expect(await ahead(2 * DAY).requireRotation(e.platform_secret_id, "leak_suspected", OWNER)).toMatchObject({ applied: true });
    expect(await future(e.platform_secret_id)).toEqual([{ platform_secret_id: e.platform_secret_id, environment: "prod", category: "dns", risk_class: "D", kind: "future_dated_event", severity: "high", days: 2 }]);
    expect(await registry.markRotated(e.platform_secret_id, OWNER)).toMatchObject({ status: "active", rotation_due_reason: null });
    expect(await future(e.platform_secret_id)).toHaveLength(1); // raden er append-only: den ligger der og er fortsatt synlig
    const t0 = new Date(clock.current.getTime());
    try {
      clock.current = new Date(t0.getTime() + 2 * DAY + 1000);
      expect(await future(e.platform_secret_id)).toEqual([]);
    } finally {
      clock.current = t0;
    }
  });

  it("A-N1: grensen er INKLUSIV og toleransen er ROTATION_CLOCK_SKEW_MS: en rad datert noeyaktig now + toleranse (og en innenfor) teller og blokkerer, en rad 1 ms utover hoppes over; markRotated og markMigrated likt", async () => {
    expect(SKEW).toBe(300_000);
    let i = 0;
    for (const [label, offset, blocks] of [["paa grensen", SKEW, true], ["1 ms utover", SKEW + 1, false], ["innenfor", 60_000, true]] as const) {
      i += 1;
      const live = await registerActive({ platform_secret_id: `prod.f2-edge-r${i}`, vault_key: `F2_EDGE_R${i}`, risk_class: "D" }, 5);
      await ahead(offset).requireRotation(live.platform_secret_id, "leak_suspected", OWNER);
      expect(await code(registry.markRotated(live.platform_secret_id, OWNER, { rotated_at: now() })), `markRotated ${label}`).toBe(blocks ? "rotated_at_before_event" : "NO_ERROR");
      const waiting = await waitingEntry({ platform_secret_id: `prod.f2-edge-m${i}`, vault_key: `F2_EDGE_M${i}`, risk_class: "D" });
      await ahead(offset).requireRotation(waiting.platform_secret_id, "leak_suspected", OWNER);
      expect(await code(registry.markMigrated(waiting.platform_secret_id, OWNER, { rotated_at: now(), evidence: "vault_verified" })), `markMigrated ${label}`).toBe(blocks ? "rotated_at_before_event" : "NO_ERROR");
      // funnet folger SAMME grense: kun rader utover toleransen er future_dated_event
      expect((await future(live.platform_secret_id)).length, `funn ${label}`).toBe(blocks ? 0 : 1);
    }
  });

  it("A-N1 (F3d-f): en forfalsket rad datert 2099 satt inn direkte som platform-rollen blokkerer ikke, meldes (hoey for en rotasjonshendelse, middels ellers) og kan ikke fjernes (append-only); infinity gir dagtall 0, -infinity telles ikke", async () => {
    const w = await waitingEntry({ platform_secret_id: "prod.f2-forged", vault_key: "F2_FORGED" });
    await insertAudit(w.platform_secret_id, "2099-01-01T00:00:00Z", "rotation_event_noted", "leak_suspected");
    const days = Math.floor((Date.parse("2099-01-01T00:00:00Z") - clock.current.getTime()) / DAY);
    // KUN future_dated_event (raden telles ikke som ubesvart hendelse: ingen migration_pending)
    expect((await registry.listStale()).filter((f) => f.platform_secret_id === w.platform_secret_id)).toEqual([
      { platform_secret_id: w.platform_secret_id, environment: "prod", category: "dns", risk_class: "D", kind: "future_dated_event", severity: "high", days }
    ]);
    expect(await registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: now(), evidence: "vault_verified" })).toMatchObject({ status: "active" });
    await expect(admin.query("DELETE FROM platform_secret_audit WHERE platform_secret_id = $1", [w.platform_secret_id])).rejects.toThrow(/append_only_table/);
    const used = await registerActive({ platform_secret_id: "prod.f2-forged-used", vault_key: "F2_FORGED_USED" });
    await insertAudit(used.platform_secret_id, "2099-01-01T00:00:00Z", "used", null);
    expect(await future(used.platform_secret_id)).toEqual([expect.objectContaining({ kind: "future_dated_event", severity: "medium", days })]);
    const inf = await registerActive({ platform_secret_id: "prod.f2-forged-inf", vault_key: "F2_FORGED_INF" });
    await insertAudit(inf.platform_secret_id, "infinity", "rotation_event_noted", "leak_suspected");
    expect(await future(inf.platform_secret_id)).toEqual([expect.objectContaining({ kind: "future_dated_event", severity: "high", days: 0 })]);
    expect(await registry.markRotated(inf.platform_secret_id, OWNER, { rotated_at: now() })).toMatchObject({ status: "active" });
    const minus = await waitingEntry({ platform_secret_id: "prod.f2-forged-minus", vault_key: "F2_FORGED_MINUS" });
    await insertAudit(minus.platform_secret_id, "-infinity", "rotation_event_noted", "leak_suspected");
    expect((await registry.listStale()).filter((f) => f.platform_secret_id === minus.platform_secret_id)).toEqual([]); // ingen TypeError, ingen ventende hendelse uten brukbar tid
    expect(await registry.markMigrated(minus.platform_secret_id, OWNER, { rotated_at: daysAgo(1), evidence: "vault_verified" })).toMatchObject({ status: "active" });
    // en retired oppfoering med en slik rad er aldri stale
    const gone = await waitingEntry({ platform_secret_id: "prod.f2-forged-gone", vault_key: "F2_FORGED_GONE" });
    await insertAudit(gone.platform_secret_id, "2099-01-01T00:00:00Z", "rotation_event_noted", "leak_suspected");
    await registry.retire(gone.platform_secret_id, OWNER, "decommissioned");
    expect(await future(gone.platform_secret_id)).toEqual([]);
  });

  it("A-N1: en fremtidsdatert rad flytter heller ikke hendelsesdagene (required_at) og er ikke den ventende hendelsen (pending_event): funnene regnes fra den ekte raden", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const e = await registerActive({ platform_secret_id: "prod.f2-reqat", vault_key: "F2_REQAT", risk_class: "D" }, 1);
      await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
      const w = await waitingEntry({ platform_secret_id: "prod.f2-pendat", vault_key: "F2_PENDAT", risk_class: "D" });
      await registry.requireRotation(w.platform_secret_id, "leak_suspected", OWNER);
      await insertAudit(e.platform_secret_id, "2099-01-01T00:00:00Z", "rotation_required", "leak_suspected");
      await insertAudit(w.platform_secret_id, "2099-01-01T00:00:00Z", "rotation_event_noted", "leak_suspected");
      clock.current = new Date(t0.getTime() + 5 * DAY);
      const stale = await registry.listStale();
      expect(stale.find((f) => f.platform_secret_id === e.platform_secret_id && f.kind === "rotation_overdue")).toMatchObject({ severity: "high", days: 5 });
      expect(stale.find((f) => f.platform_secret_id === w.platform_secret_id && f.kind === "migration_pending")).toMatchObject({ severity: "high", days: 5 });
    } finally {
      clock.current = t0;
    }
  });

  it("B-N3: 201 nyere IKKE-paakrevde notater skjuler ikke en paakrevd hendelse (SQL-filter foer tak): et bakdatert markMigrated avvises fortsatt, mens et tidspunkt etter hendelsen er lov", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const w = await waitingEntry({ platform_secret_id: "prod.f2-201", vault_key: "F2_201", risk_class: "D" });
      clock.current = new Date(t0.getTime() - 60 * 60_000);
      await registry.requireRotation(w.platform_secret_id, "leak_suspected", OWNER);
      clock.current = t0;
      await platformPool.query(
        `INSERT INTO public.platform_secret_audit (at, event_type, platform_secret_id, registry_version, reason_code, actor_kind, actor_id, source)
         SELECT $2::timestamptz + g * interval '1 second', 'rotation_event_noted', $1, 1, 'offboarding', 'system', 'noise', 'test' FROM generate_series(1, 201) g`,
        [w.platform_secret_id, new Date(t0.getTime() - 30 * 60_000)]
      );
      expect((await admin.query("SELECT count(*)::int AS n FROM platform_secret_audit WHERE platform_secret_id = $1 AND reason_code = 'offboarding'", [w.platform_secret_id])).rows[0]).toEqual({ n: 201 });
      expect(await code(registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: new Date(t0.getTime() - 90 * 60_000), evidence: "vault_verified" }))).toBe("rotated_at_before_event");
      expect(await registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: new Date(t0.getTime() - 50 * 60_000), evidence: "vault_verified" })).toMatchObject({ status: "active" });
    } finally {
      clock.current = t0;
    }
  });

  it("B-N2: nodprosedyren kan ikke svekkes paa en levende oppfoering (two_person -> noe annet, hva som helst -> none); stramming og runbook <-> offline_escrow er lov; en ventende oppfoering kan endres fritt", async () => {
    const moved = async (id: string, patch: Record<string, unknown>): Promise<string> => {
      try {
        await registry.updateMetadata(id, patch as never, OWNER);
        return "NO_ERROR";
      } catch (e) {
        return e instanceof PlatformRegistryError ? `${e.code}:${e.fields?.join(",")}` : "OTHER";
      }
    };
    const strong = await registerActive({ platform_secret_id: "prod.f2-glass-two", vault_key: "F2_GLASS_TWO", risk_class: "D", break_glass_policy: "two_person" });
    for (const weaker of ["none", "runbook", "offline_escrow"]) expect(await moved(strong.platform_secret_id, { break_glass_policy: weaker }), weaker).toBe("live_entry_weakening:break_glass_policy");
    expect(await moved(strong.platform_secret_id, { break_glass_policy: "two_person" })).toBe("NO_ERROR");
    expect((await registry.get(strong.platform_secret_id))?.break_glass_policy).toBe("two_person");
    const mid = await registerActive({ platform_secret_id: "prod.f2-glass-rb", vault_key: "F2_GLASS_RB", risk_class: "D", break_glass_policy: "runbook" });
    expect(await moved(mid.platform_secret_id, { break_glass_policy: "none" })).toBe("live_entry_weakening:break_glass_policy");
    expect(await moved(mid.platform_secret_id, { break_glass_policy: "offline_escrow" })).toBe("NO_ERROR");
    expect(await moved(mid.platform_secret_id, { break_glass_policy: "runbook" })).toBe("NO_ERROR");
    expect(await moved(mid.platform_secret_id, { break_glass_policy: "two_person" })).toBe("NO_ERROR");
    const none = await registerActive({ platform_secret_id: "prod.f2-glass-none", vault_key: "F2_GLASS_NONE", risk_class: "D", break_glass_policy: "none" });
    expect(await moved(none.platform_secret_id, { break_glass_policy: "offline_escrow" })).toBe("NO_ERROR");
    const waiting = await waitingEntry({ platform_secret_id: "prod.f2-glass-w", vault_key: "F2_GLASS_W", risk_class: "D", break_glass_policy: "two_person" });
    expect(await moved(waiting.platform_secret_id, { break_glass_policy: "none" })).toBe("NO_ERROR");
  });

  it("B-N2: oppgradering av en levende D-oppfoering til special er et BEVISST, revidert unntak (kalenderfristen forsvinner per definisjon): den blir aldri rotation_overdue paa alder, og endringen staar som updated med feltnavnene", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const up = await registerActive({ platform_secret_id: "prod.f2-special", vault_key: "F2_SPECIAL", risk_class: "D" }, 1);
      const stay = await registerActive({ platform_secret_id: "prod.f2-stay-d", vault_key: "F2_STAY_D", risk_class: "D" }, 1);
      expect(await registry.updateMetadata(up.platform_secret_id, { risk_class: "special", rotation_policy: "runbook_only" }, OWNER)).toMatchObject({ risk_class: "special", rotation_policy: "runbook_only", status: "active" });
      expect((await auditRows(up.platform_secret_id)).at(-1)).toMatchObject({ event_type: "updated", changed_fields: ["risk_class", "rotation_policy"] });
      clock.current = new Date(t0.getTime() + 40 * DAY);
      const overdue = (await registry.listStale()).filter((f) => f.kind === "rotation_overdue" && [up.platform_secret_id, stay.platform_secret_id].includes(f.platform_secret_id));
      expect(overdue.map((f) => f.platform_secret_id)).toEqual([stay.platform_secret_id]);
    } finally {
      clock.current = t0;
    }
  });

  it("B-N4: en ubesvart paakrevd hendelse paa en VENTENDE oppfoering laaser risikoklassen (rotation_event_pending), baade senking (D -> C) og et skifte som ville fjernet kravet (B -> D); uendret klasse, en ikke-paakrevd notat og besvart hendelse er fine", async () => {
    const w = await waitingEntry({ platform_secret_id: "prod.f2-pend", vault_key: "F2_PEND", risk_class: "D" });
    await registry.requireRotation(w.platform_secret_id, "incident", OWNER);
    expect(await code(registry.updateMetadata(w.platform_secret_id, { risk_class: "C" }, OWNER))).toBe("rotation_event_pending");
    expect((await registry.get(w.platform_secret_id))?.risk_class).toBe("D");
    expect((await registry.listStale()).find((f) => f.platform_secret_id === w.platform_secret_id)).toMatchObject({ kind: "migration_pending", severity: "high" });
    expect(await code(registry.updateMetadata(w.platform_secret_id, { risk_class: "D", display_name: "Nytt navn her" }, OWNER))).toBe("NO_ERROR");
    // en endring UTEN risk_class i patchen er ikke en klasseendring: den laases ikke av den ventende hendelsen
    expect(await code(registry.updateMetadata(w.platform_secret_id, { purpose: "Annet formaal uten klassebytte" }, OWNER))).toBe("NO_ERROR");
    const b = await waitingEntry({ platform_secret_id: "prod.f2-pend-b", vault_key: "F2_PEND_B", risk_class: "B" });
    await registry.requireRotation(b.platform_secret_id, "offboarding", OWNER);
    expect(await code(registry.updateMetadata(b.platform_secret_id, { risk_class: "D" }, OWNER))).toBe("rotation_event_pending");
    const a = await waitingEntry({ platform_secret_id: "prod.f2-pend-a", vault_key: "F2_PEND_A", risk_class: "A" });
    expect(await registry.requireRotation(a.platform_secret_id, "offboarding", OWNER)).toMatchObject({ required: false });
    expect(await code(registry.updateMetadata(a.platform_secret_id, { risk_class: "B" }, OWNER))).toBe("NO_ERROR");
    expect(await registry.markMigrated(w.platform_secret_id, OWNER, { rotated_at: now(), evidence: "vault_verified" })).toMatchObject({ status: "active" });
    expect(await code(registry.updateMetadata(w.platform_secret_id, { risk_class: "C" }, OWNER))).toBe("live_entry_weakening");
  });

  it("XG16: hendelsesdagene regnes fra siste rotation_required-rad; et SENERE notat (rotation_event_noted) flytter dem ikke", async () => {
    const t0 = new Date(clock.current.getTime());
    try {
      const e = await registerActive({ platform_secret_id: "prod.f2-days", vault_key: "F2_DAYS", risk_class: "D" }, 1);
      await registry.requireRotation(e.platform_secret_id, "leak_suspected", OWNER);
      clock.current = new Date(t0.getTime() + 5 * DAY);
      expect(await registry.requireRotation(e.platform_secret_id, "owner_change", OWNER)).toMatchObject({ required: true, applied: false });
      clock.current = new Date(t0.getTime() + 10 * DAY);
      expect((await registry.listStale()).find((f) => f.platform_secret_id === e.platform_secret_id && f.kind === "rotation_overdue")).toMatchObject({ severity: "high", days: 10 });
    } finally {
      clock.current = t0;
    }
  });
});
