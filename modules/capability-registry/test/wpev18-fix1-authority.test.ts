import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActivationApproval, ActivationAuthorityPort, ActivationBinding, ActivationVerdict } from "@jarvis/contracts";
import { detectDrift } from "../src/drift.ts";
import { CapabilityRegistryError, REGISTRY_ERROR_CODES } from "../src/errors.ts";
import type { RegistryClock } from "../src/ports.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { RecordingPublisher } from "./support/fakes.ts";
import { auditRows, expectReason, key, OWNER, RELEASE, register, specInput, startCtx, stateOfVersion, step, versionView, walkTo, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 1 (B-L1, B-L2, B2/T18): AUTORITETEN OVER EN AKTIVERING.
 *  (1) Svaret fra aktiveringsporten er INNDATA: det parses strengt til en frisk kopi, og alt annet enn en komplett, boolsk `ok` er et strukturert, revidert avslag (`approval_rejected`); portens egen tekst ekkoes aldri.
 *  (2) Klassen utledes på nytt mot dagens katalog ved APPROVED og ACTIVE (maks av lagret og utledet): en klasse som er hevet etter registreringen krever eierens signatur, og et verktøy som er borte er et avslag.
 *  (3) Godkjenningens utløp kontrolleres på nytt UNDER tenant-låsen, og en godkjenning kan bare brukes én gang, også i et løp mellom to skills.
 */
const T_PORT = "fx-port";
const T_CLASS = "fx-class";
const T_LOCK = "fx-lock";
const T_RACE = "fx-race";
const T_RACE2 = "fx-race2";
const T_SPEC = "fx-spec";
let ctx: Ctx;
beforeAll(async () => {
  ctx = await startCtx("ev18-fix1-authority", [T_PORT, T_CLASS, T_LOCK, T_RACE, T_RACE2, T_SPEC]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});

type TIn = Parameters<Ctx["service"]["transition"]>[0];

const iso = (ms: number): string => new Date(ms).toISOString();
const secretLike = (): string => ["gh", "p_", "Zx9Qw1Er2Ty3Ui4Op5As6Df7Gh8Jk9Lz0Xc1"].join("");

function svcWith(authority: ActivationAuthorityPort, clock: RegistryClock = ctx.clock): CapabilityLifecycleService {
  return new CapabilityLifecycleService({ pool: ctx.db.appPool, clock, authority, catalog: ctx.catalog, ids: ctx.ids, events: new RecordingPublisher() });
}

async function toVerified(tenant: string, over: { spec?: Record<string, unknown> } = {}) {
  const r = await register(ctx, tenant, over);
  await walkTo(ctx, tenant, r.id, r.version, "VERIFIED");
  return r;
}

const approvalInput = async (tenant: string, id: string, version: string, to: "APPROVED" | "ACTIVE", ref: string): Promise<TIn> => {
  const v = await versionView(ctx, tenant, id, version);
  return { tenant_id: tenant, actor: OWNER, source: "ev.test", idempotency_key: key("ap"), ev_capability_id: id, version, to_state: to, expected_prev_hash: v.head_hash, approval_ref: ref } as unknown as TIn;
};

const rowCount = async (tenant: string): Promise<number> => Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_transitions WHERE tenant_id = $1", [tenant])).rows[0]?.n);

/** En port som ALLTID sier ja, med bindingen den ble bedt om (en kompromittert/feil port: registeret må selv sammenligne). */
class YesMan implements ActivationAuthorityPort {
  calls = 0;
  constructor(
    private readonly clock: RegistryClock,
    private readonly mutate: (binding: ActivationBinding, ref: string) => Partial<Record<string, unknown>> = () => ({})
  ) {}

  async verify(ref: string, expected: ActivationBinding): Promise<ActivationVerdict> {
    this.calls += 1;
    const now = this.clock.now().getTime();
    return { ok: true, approval: { approval_ref: ref, binding: { ...expected }, approver_kind: "owner", approver_ref: OWNER.ref, issued_at: iso(now - 60_000), expires_at: iso(now + 180_000), ...this.mutate(expected, ref) } } as ActivationVerdict;
  }
}

// ---------------------------------------------------------------------------------------------------- (1) B-L1: portens svar parses strengt

describe("B-L1: svaret fra aktiveringsporten er inndata, ikke en godkjenning, før det er parset strengt", () => {
  const goodApproval = (binding: ActivationBinding, ref: string): ActivationApproval => ({
    approval_ref: ref, binding, approver_kind: "owner", approver_ref: OWNER.ref, issued_at: iso(ctx.clock.now().getTime() - 60_000), expires_at: iso(ctx.clock.now().getTime() + 180_000)
  });

  /** Det HELE svaret en port kan gi, for en gitt gyldig godkjenning: hver form er IKKE en godkjenning. */
  const malformed: Array<[string, (approval: ActivationApproval, ref: string) => unknown]> = [
    ["undefined", () => undefined],
    ["null", () => null],
    ["en streng", () => "granted"],
    ["et tall", () => 1],
    ["en tom liste", () => []],
    ["et tomt objekt", () => ({})],
    ["ok som strengen \"true\"", (approval) => ({ ok: "true", approval })],
    ["ok som tallet 1", (approval) => ({ ok: 1, approval })],
    ["ok som strengen \"false\" med en gyldig godkjenning (en sann streng)", (approval) => ({ ok: "false", approval })],
    ["ok: true uten godkjenning", () => ({ ok: true })],
    ["ok: false uten årsak", () => ({ ok: false })],
    ["ekstra felt på svaret", (approval) => ({ ok: true, approval, extra: 1 })],
    ["ekstra felt i godkjenningen", (approval) => ({ ok: true, approval: { ...approval, scope: "all" } })],
    ["ekstra felt i bindingen", (approval) => ({ ok: true, approval: { ...approval, binding: { ...approval.binding, extra: 1 } } })],
    ["issued_at som tall", (approval) => ({ ok: true, approval: { ...approval, issued_at: 12345 } })],
    ["tom approval_ref", (approval) => ({ ok: true, approval: { ...approval, approval_ref: "" } })],
    ["ok: false med en fritekst-årsak", () => ({ ok: false, reason: "free text from the port" })],
    ["ok: false med ekstra felt", () => ({ ok: false, reason: "revoked", extra: true })],
    ["en godkjenning som er arvet fra en prototype (ingen egne felt)", (approval) => Object.create({ ok: true, approval })]
  ];

  it.each(malformed.map(([name, build]) => ({ name, build })))("$name: et strukturert, revidert avslag (approval_rejected:malformed); tilstanden er uendret", async ({ build }) => {
    const r = await toVerified(T_PORT);
    const v = await versionView(ctx, T_PORT, r.id, r.version);
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: T_PORT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" };
    ctx.authority.setRaw(ref, build(goodApproval(binding, ref), ref));
    const rows0 = await rowCount(T_PORT);
    const audits0 = (await auditRows(ctx.db.adminPool, T_PORT, "capability_registry.transition_denied")).length;
    const err = await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approval_rejected");
    expect(err.detail).toBe("malformed");
    expect(err.code).toBe(REGISTRY_ERROR_CODES.approval_rejected);
    expect(await rowCount(T_PORT)).toBe(rows0);
    expect(await stateOfVersion(ctx, T_PORT, r.id, r.version)).toBe("VERIFIED");
    const audits = await auditRows(ctx.db.adminPool, T_PORT, "capability_registry.transition_denied");
    expect(audits.length).toBe(audits0 + 1);
    expect(audits[audits.length - 1]?.["reason"]).toBe("approval_rejected");
  });

  it("kontroll: det samme svaret i riktig form godtas (tabellen over er ikke tom av et annet avslag)", async () => {
    const r = await toVerified(T_PORT);
    const v = await versionView(ctx, T_PORT, r.id, r.version);
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: T_PORT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" };
    ctx.authority.setRaw(ref, { ok: true, approval: goodApproval(binding, ref) });
    const done = await step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true });
    expect(done.entry.to_state).toBe("APPROVED");
  });

  it("portens egne årsaker fra det lukkede ordforrådet bevares, og en fritekst-årsak ekkoes aldri (feil, detalj og revisjon)", async () => {
    const r = await toVerified(T_PORT);
    const known = key("appr");
    ctx.authority.reject(known, "revoked");
    expect((await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: known, skipGrant: true }), "approval_rejected")).detail).toBe("revoked");
    const token = secretLike();
    const echo = key("appr");
    ctx.authority.setRaw(echo, { ok: false, reason: `token ${token}` });
    const err = await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: echo, skipGrant: true }), "approval_rejected");
    expect(err.detail).toBe("malformed");
    expect(JSON.stringify({ message: err.message, detail: err.detail, code: err.code })).not.toContain(token);
    const audits = await ctx.db.adminPool.query("SELECT payload::text AS p, reason, person_id, session_id, task_id FROM audit_events WHERE tenant_id = $1", [T_PORT]);
    expect(JSON.stringify(audits.rows)).not.toContain(token);
  });

  it("en port som kaster (med et token i meldingen) er `unavailable`: aldri gjengitt i feil eller revisjon, og revidert", async () => {
    const r = await toVerified(T_PORT);
    const token = secretLike();
    const port: ActivationAuthorityPort = {
      verify: async () => {
        throw new Error(`token ${token}`);
      }
    };
    const audits0 = (await auditRows(ctx.db.adminPool, T_PORT, "capability_registry.transition_denied")).length;
    const err = await expectReason(svcWith(port).transition(await approvalInput(T_PORT, r.id, r.version, "APPROVED", key("appr"))), "approval_rejected");
    expect(err.detail).toBe("unavailable");
    expect(JSON.stringify(err)).not.toContain(token);
    expect(String(err.message)).not.toContain(token);
    const audits = await auditRows(ctx.db.adminPool, T_PORT, "capability_registry.transition_denied");
    expect(audits.length).toBe(audits0 + 1);
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  it("en port som returnerer et objekt hvis felt KASTER når de leses gir et avslag, aldri en rå TypeError", async () => {
    const r = await toVerified(T_PORT);
    const token = secretLike();
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "ok", {
      enumerable: true,
      get() {
        throw new Error(`token ${token}`);
      }
    });
    const ref = key("appr");
    ctx.authority.setRaw(ref, hostile);
    const err = await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approval_rejected");
    expect(err.detail).toBe("malformed");
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it("en getter som endrer verdi mellom lesinger har ingen effekt: svaret leses ÉN gang inn i en frisk kopi, og begge kontrollene (utenfor og under låsen) ser det samme", async () => {
    const r = await toVerified(T_PORT);
    const v = await versionView(ctx, T_PORT, r.id, r.version);
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: T_PORT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" };
    let reads = 0;
    const approval: Record<string, unknown> = { ...goodApproval(binding, ref) };
    delete approval["approver_ref"];
    Object.defineProperty(approval, "approver_ref", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? OWNER.ref : "user:someone-else";
      }
    });
    ctx.authority.setRaw(ref, { ok: true, approval });
    const done = await step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true });
    expect(done.entry.to_state).toBe("APPROVED");
    expect(done.entry.evidence).toMatchObject({ kind: "owner_approval", approver_ref: OWNER.ref });
    expect(reads).toBe(1);
  });

  it("en `__proto__`-nøkkel i svaret avvises (den blir en ukjent nøkkel i den strenge parsingen), og Object.prototype er urørt", async () => {
    const r = await toVerified(T_PORT);
    const v = await versionView(ctx, T_PORT, r.id, r.version);
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: T_PORT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" };
    const before = Object.getOwnPropertyNames(Object.prototype).sort();
    const polluted = JSON.parse(`{"ok":true,"approval":${JSON.stringify(goodApproval(binding, ref))},"__proto__":{"polluted":true}}`) as unknown;
    ctx.authority.setRaw(ref, polluted);
    const err = await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approval_rejected");
    expect(err.detail).toBe("malformed");
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("approver_kind uten eier gir fortsatt den PRESISE årsaken approver_not_owner (parsingen skjuler den ikke bak malformed)", async () => {
    const r = await toVerified(T_PORT);
    const v = await versionView(ctx, T_PORT, r.id, r.version);
    const ref = key("appr");
    const binding: ActivationBinding = { tenant_id: T_PORT, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" };
    ctx.authority.setRaw(ref, { ok: true, approval: { ...goodApproval(binding, ref), approver_kind: "service" } });
    await expectReason(step(ctx, T_PORT, r.id, r.version, "APPROVED", { approval_ref: ref, skipGrant: true }), "approver_not_owner");
  });

  it("en port som lyver om bindingen er fortsatt ikke nok: registeret sammenligner hvert felt (en port som alltid sier ja, med feil versjon)", async () => {
    const r = await toVerified(T_PORT);
    const err = await expectReason(svcWith(new YesMan(ctx.clock, (b) => ({ binding: { ...b, version: "9.9.9" } }))).transition(await approvalInput(T_PORT, r.id, r.version, "APPROVED", key("appr"))), "approval_binding_mismatch");
    expect(err.detail).toBe("version");
    expect(await stateOfVersion(ctx, T_PORT, r.id, r.version)).toBe("VERIFIED");
  });
});

// ---------------------------------------------------------------------------------------------------- (2) B-L2: klassen utledes på nytt

describe("B-L2: klassen utledes på nytt mot dagens katalog ved APPROVED og ACTIVE (maks av lagret og utledet)", () => {
  /** Kjører `fn` med en endret katalog og gjenoppretter den alltid (testene i filen deler konteksten). */
  async function withCatalog<T>(change: (entries: typeof ctx.catalog.catalogEntries) => typeof ctx.catalog.catalogEntries, fn: () => Promise<T>): Promise<T> {
    const saved = ctx.catalog.catalogEntries;
    ctx.catalog.catalogEntries = change(saved.map((e) => ({ ...e })));
    try {
      return await fn();
    } finally {
      ctx.catalog.catalogEntries = saved;
    }
  }

  const classAudit = async (tenant: string, id: string, action: string): Promise<string | null> => {
    const rows = await ctx.db.adminPool.query("SELECT capability_class FROM audit_events WHERE tenant_id = $1 AND type = 'capability_registry.transition' AND action = $2 AND payload->>'ev_capability_id' = $3", [tenant, action, id]);
    return (rows.rows[0] as { capability_class: string | null } | undefined)?.capability_class ?? null;
  };

  it("en E1-skill hvis verktøy er blitt et slette-verktøy (C/E2) siden registreringen: release-pipeline kan ikke aktivere, eieren kan (med signatur), og revisjonen bærer den effektive risikoen", async () => {
    const r = await register(ctx, T_CLASS, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T_CLASS, r.id, r.version, "APPROVED");
    const stored = await versionView(ctx, T_CLASS, r.id, r.version);
    expect(stored.activation_class).toBe("E1");
    expect(stored.risk_class).toBe("A");
    await withCatalog(
      (entries) => entries.map((e) => (e.action === "read_notes" ? { ...e, effect: "delete" as const, risk: "C" as const } : e)),
      async () => {
        const canary = { kind: "canary", canary_ref: key("canary"), result: "pass" };
        await expectReason(step(ctx, T_CLASS, r.id, r.version, "ACTIVE", { actor: RELEASE, evidence: canary }), "e2_requires_owner");
        expect(await stateOfVersion(ctx, T_CLASS, r.id, r.version)).toBe("APPROVED");
        // drift og aktivering er KONSISTENTE: driften melder den samme hevede klassen som aktiveringen krevde eierens signatur for
        const drift = await detectDrift(ctx.reader, T_CLASS, ctx.catalog);
        const finding = drift.findings.find((f) => f.ev_capability_id === r.id && f.version === r.version);
        expect(finding).toMatchObject({ kind: "class_raised", state: "APPROVED", stored: { risk_class: "A", activation_class: "E1" }, derived: { risk_class: "C", activation_class: "E2" } });
        // eieren kan, med en signert godkjenning bundet til nøyaktig denne overgangen
        const ref = key("appr");
        const binding: ActivationBinding = { tenant_id: T_CLASS, ev_capability_id: r.id, version: r.version, spec_hash: stored.spec_hash, target_state: "ACTIVE" };
        ctx.authority.grant(ref, binding, ctx.clock.now());
        const done = await ctx.service.transition((await approvalInput(T_CLASS, r.id, r.version, "ACTIVE", ref)) as TIn);
        expect(done.entry.to_state).toBe("ACTIVE");
        expect(await classAudit(T_CLASS, r.id, "APPROVED->ACTIVE")).toBe("C");
      }
    );
  });

  it("samme overgang med uendret katalog: release-pipeline aktiverer en E1 (kontroll: avslaget over skyldes den utledede klassen, ikke noe annet)", async () => {
    const r = await register(ctx, T_CLASS, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T_CLASS, r.id, r.version, "APPROVED");
    const done = await step(ctx, T_CLASS, r.id, r.version, "ACTIVE");
    expect(done.entry.to_state).toBe("ACTIVE");
    expect(await classAudit(T_CLASS, r.id, "APPROVED->ACTIVE")).toBe("A");
  });

  it("klassen er maks(lagret, utledet): et verktøy som er blitt tryggere senker aldri klassen (en E2 forblir E2)", async () => {
    const r = await register(ctx, T_CLASS, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) });
    await walkTo(ctx, T_CLASS, r.id, r.version, "APPROVED");
    expect((await versionView(ctx, T_CLASS, r.id, r.version)).activation_class).toBe("E2");
    const stored = await versionView(ctx, T_CLASS, r.id, r.version);
    expect(stored.risk_class).toBe("B");
    await withCatalog(
      (entries) => entries.map((e) => (e.action === "write_note" ? { ...e, effect: "read" as const, risk: "A" as const } : e)),
      async () => {
        await expectReason(step(ctx, T_CLASS, r.id, r.version, "ACTIVE", { actor: RELEASE, evidence: { kind: "canary", canary_ref: key("canary"), result: "pass" } }), "e2_requires_owner");
        expect(await stateOfVersion(ctx, T_CLASS, r.id, r.version)).toBe("APPROVED");
        // eieren kan aktivere (E2), og revisjonen bærer den høyeste risikoen (lagret B), ikke den utledede A
        const ref = key("appr");
        ctx.authority.grant(ref, { tenant_id: T_CLASS, ev_capability_id: r.id, version: r.version, spec_hash: stored.spec_hash, target_state: "ACTIVE" }, ctx.clock.now());
        expect((await ctx.service.transition((await approvalInput(T_CLASS, r.id, r.version, "ACTIVE", ref)) as TIn)).entry.to_state).toBe("ACTIVE");
      }
    );
    expect(await classAudit(T_CLASS, r.id, "APPROVED->ACTIVE")).toBe("B");
  });

  it("et verktøy som er borte fra katalogen: APPROVED og ACTIVE avvises fail-closed (tool_ref_unknown), uten at porten spørres, og tilstanden er uendret", async () => {
    const r = await register(ctx, T_CLASS, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) });
    await walkTo(ctx, T_CLASS, r.id, r.version, "VERIFIED");
    const calls0 = ctx.authority.calls.length;
    await withCatalog(
      (entries) => entries.filter((e) => e.action !== "list_notes"),
      async () => {
        await expectReason(step(ctx, T_CLASS, r.id, r.version, "APPROVED"), "tool_ref_unknown");
      }
    );
    expect(ctx.authority.calls.length).toBe(calls0);
    expect(await stateOfVersion(ctx, T_CLASS, r.id, r.version)).toBe("VERIFIED");
    await step(ctx, T_CLASS, r.id, r.version, "APPROVED");
    await withCatalog(
      (entries) => entries.filter((e) => e.action !== "list_notes"),
      async () => {
        await expectReason(step(ctx, T_CLASS, r.id, r.version, "ACTIVE"), "tool_ref_unknown");
      }
    );
    expect(await stateOfVersion(ctx, T_CLASS, r.id, r.version)).toBe("APPROVED");
    expect((await step(ctx, T_CLASS, r.id, r.version, "ACTIVE")).entry.to_state).toBe("ACTIVE");
  });

  it("et avslag på klassen revideres med fast kode (transition_denied), og den eldre kanten (SANDBOX, VERIFIED) bruker fortsatt den lagrede klassen uten katalogoppslag", async () => {
    const r = await register(ctx, T_CLASS, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) });
    await withCatalog(
      (entries) => entries.filter((e) => e.action !== "list_notes"),
      async () => {
        // SANDBOX og VERIFIED krever ingen aktivering: den lagrede klassen gjelder, katalogen er ikke med
        await walkTo(ctx, T_CLASS, r.id, r.version, "VERIFIED");
      }
    );
    const audits0 = (await auditRows(ctx.db.adminPool, T_CLASS, "capability_registry.transition_denied")).length;
    await withCatalog(
      (entries) => entries.filter((e) => e.action !== "list_notes"),
      async () => {
        await expectReason(step(ctx, T_CLASS, r.id, r.version, "APPROVED"), "tool_ref_unknown");
      }
    );
    const audits = await auditRows(ctx.db.adminPool, T_CLASS, "capability_registry.transition_denied");
    expect(audits.length).toBe(audits0 + 1);
    expect(audits[audits.length - 1]?.["reason"]).toBe("tool_ref_unknown");
  });

  it("en lagret spesifikasjon som er skrevet om (ikke lenger kanonisk) feiler lukket ved aktivering (spec_hash_mismatch), ikke med en stille bruk av den lagrede klassen", async () => {
    const r = await register(ctx, T_SPEC, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T_SPEC, r.id, r.version, "VERIFIED");
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("UPDATE capability_registry_versions SET spec = spec || ' ', spec_hash = encode(sha256(convert_to(spec || ' ', 'UTF8')), 'hex') WHERE tenant_id = $1 AND ev_capability_id = $2", [T_SPEC, r.id]);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    await expectReason(step(ctx, T_SPEC, r.id, r.version, "APPROVED"), "spec_hash_mismatch");
    expect(await stateOfVersion(ctx, T_SPEC, r.id, r.version)).toBe("VERIFIED");
  });
});

// ---------------------------------------------------------------------------------------------------- (3) utløp under låsen, engangsbruk

describe("godkjenningens utløp kontrolleres på nytt under tenant-låsen, og en godkjenning kan bare brukes én gang", () => {
  it("T18: en godkjenning som utløper MELLOM kontrollen utenfor låsen og kontrollen under den avvises (approval_expired) og forbruker ikke approval_ref", async () => {
    const r = await toVerified(T_LOCK);
    const v = await versionView(ctx, T_LOCK, r.id, r.version);
    const ref = key("appr");
    ctx.authority.grant(ref, { tenant_id: T_LOCK, ev_capability_id: r.id, version: r.version, spec_hash: v.spec_hash, target_state: "APPROVED" }, ctx.clock.now());
    const t0 = ctx.clock.now().getTime();
    let calls = 0;
    const scripted: RegistryClock = {
      now: () => {
        calls += 1;
        return calls === 1 ? new Date(t0) : new Date(t0 + 10 * 60_000);
      }
    };
    const err = await expectReason(svcWith(ctx.authority, scripted).transition(await approvalInput(T_LOCK, r.id, r.version, "APPROVED", ref)), "approval_expired");
    expect(err.code).toBe(REGISTRY_ERROR_CODES.approval_expired);
    expect(calls).toBeGreaterThanOrEqual(2);
    const used = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_transitions WHERE tenant_id = $1 AND approval_ref = $2", [T_LOCK, ref]);
    expect((used.rows[0] as { n: number }).n).toBe(0);
    expect(await stateOfVersion(ctx, T_LOCK, r.id, r.version)).toBe("VERIFIED");
  });

  it("en godkjenning som utløper mens kallet VENTER på tenant-låsen avvises (kontrollen gjentas under låsen), og approval_ref kan brukes når den ikke er utløpt", async () => {
    const r = await toVerified(T_LOCK);
    const v = await versionView(ctx, T_LOCK, r.id, r.version);
    const ref = key("appr");
    const svc = svcWith(new YesMan(ctx.clock, () => ({ issued_at: iso(ctx.clock.now().getTime() - 1000), expires_at: iso(ctx.clock.now().getTime() + 60_000) })));
    // en annen forbindelse holder tenantens advisory-lås
    const holder = await ctx.db.connect("app");
    let result: Promise<unknown> | null = null;
    let open = false;
    try {
      await holder.query("BEGIN");
      open = true;
      await holder.query("SELECT capability_registry_lock($1)", [T_LOCK]);
      result = svc
        .transition({ tenant_id: T_LOCK, actor: OWNER, source: "ev.test", idempotency_key: key("lk"), ev_capability_id: r.id, version: r.version, to_state: "APPROVED", expected_prev_hash: v.head_hash, approval_ref: ref } as unknown as TIn)
        .then(() => "OK", (e: unknown) => (e instanceof CapabilityRegistryError ? e.reason : `RAW:${String(e)}`));
      // vent til kallet faktisk står i kø på låsen (en advisory-lås som ikke er innvilget)
      const deadline = Date.now() + 15_000;
      for (;;) {
        const waiting = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0]?.n);
        if (waiting > 0) break;
        if (Date.now() > deadline) throw new Error("kallet nådde aldri låsen");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      ctx.clock.advance(5 * 60_000);
      await holder.query("COMMIT");
      open = false;
    } finally {
      if (open) await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    expect(await result).toBe("approval_expired");
    expect(await stateOfVersion(ctx, T_LOCK, r.id, r.version)).toBe("VERIFIED");
    // den utløpte referansen er ikke brukt opp
    const used = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_transitions WHERE tenant_id = $1 AND approval_ref = $2", [T_LOCK, ref]);
    expect((used.rows[0] as { n: number }).n).toBe(0);
  });

  it("samme approval_ref samtidig på to ULIKE skills i samme tenant: nøyaktig én vinner, den andre er approval_replayed", async () => {
    const a = await toVerified(T_RACE);
    const b = await toVerified(T_RACE);
    const ref = key("appr-same");
    const svc = svcWith(new YesMan(ctx.clock));
    const inputs = await Promise.all([approvalInput(T_RACE, a.id, a.version, "APPROVED", ref), approvalInput(T_RACE, b.id, b.version, "APPROVED", ref)]);
    const outs = await Promise.all(inputs.map((i) => svc.transition(i).then(() => "OK", (e: unknown) => (e instanceof CapabilityRegistryError ? e.reason : `RAW:${String(e)}`))));
    expect(outs.filter((o) => o === "OK")).toHaveLength(1);
    expect(outs.filter((o) => o === "approval_replayed")).toHaveLength(1);
    const used = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_transitions WHERE tenant_id = $1 AND approval_ref = $2", [T_RACE, ref]);
    expect((used.rows[0] as { n: number }).n).toBe(1);
  });

  it("samme approval_ref i to tenants er to uavhengige bruk (unik per tenant, ikke globalt)", async () => {
    const a = await toVerified(T_RACE);
    const b = await toVerified(T_RACE2);
    const ref = key("appr-x");
    const svc = svcWith(new YesMan(ctx.clock));
    expect((await svc.transition(await approvalInput(T_RACE, a.id, a.version, "APPROVED", ref))).entry.to_state).toBe("APPROVED");
    expect((await svc.transition(await approvalInput(T_RACE2, b.id, b.version, "APPROVED", ref))).entry.to_state).toBe("APPROVED");
  });

  it("en godkjenning for APPROVED kan ikke gjenbrukes for ACTIVE (måltilstanden er bundet)", async () => {
    const r = await toVerified(T_RACE, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) });
    const first = svcWith(new YesMan(ctx.clock, (b) => ({ binding: { ...b, target_state: "APPROVED" } })));
    const ref = key("appr");
    expect((await first.transition(await approvalInput(T_RACE, r.id, r.version, "APPROVED", ref))).entry.to_state).toBe("APPROVED");
    const err = await expectReason(first.transition(await approvalInput(T_RACE, r.id, r.version, "ACTIVE", key("appr2"))), "approval_binding_mismatch");
    expect(err.detail).toBe("target_state");
  });
});
