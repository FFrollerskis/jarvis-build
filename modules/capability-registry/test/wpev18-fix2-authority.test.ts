import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ActivationAuthorityPort, ActivationBinding } from "@jarvis/contracts";
import { CapabilityRegistryError } from "../src/errors.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { OWNER, RELEASE, auditRows, countRows, key, register, specInput, startCtx, versionView, walkTo, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 2: AUTORITET OG AKTIVERING.
 *  B-L1: bindingen porten får er en FROSSET KOPI, og registeret sammenligner svaret med sin EGEN, private binding. En port som (feilaktig eller ondsinnet) skriver over argumentet kan ikke få en annen skills godkjenning godtatt.
 *  B-L2: KLASSEN ved aktivering avgjøres PÅ NYTT under tenantens lås (TOCTOU): katalogen kan ha flyttet seg mens kallet ventet på låsen. Hurtigavvisningen utenfor låsen er kun en optimalisering.
 */
const T = "fx2-authority";
let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx("ev18-fix2-authority", [T]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});
beforeEach(() => {
  ctx.catalog.catalogEntries = standardCatalogEntries();
});

const mkService = (authority: ActivationAuthorityPort): CapabilityLifecycleService =>
  new CapabilityLifecycleService({ pool: ctx.db.appPool, clock: ctx.clock, authority, catalog: ctx.catalog, ids: ctx.ids, events: ctx.publisher });

const approvalFor = (ref: string, binding: ActivationBinding): Record<string, unknown> => ({
  approval_ref: ref, binding: { ...binding }, approver_kind: "owner", approver_ref: OWNER.ref, issued_at: new Date(ctx.clock.now().getTime() - 60_000).toISOString(), expires_at: new Date(ctx.clock.now().getTime() + 180_000).toISOString()
});

async function twoVerified(): Promise<{ a: { id: string; version: string }; b: { id: string; version: string } }> {
  const a = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
  const b = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) });
  await walkTo(ctx, T, a.id, a.version, "VERIFIED");
  await walkTo(ctx, T, b.id, b.version, "VERIFIED");
  return { a, b };
}

async function approveWith(service: CapabilityLifecycleService, target: { id: string; version: string }, ref: string): Promise<unknown> {
  const v = await versionView(ctx, T, target.id, target.version);
  return service.transition({
    tenant_id: T, actor: OWNER, source: "ev.test", idempotency_key: key("ap"), ev_capability_id: target.id, version: target.version, to_state: "APPROVED", expected_prev_hash: v.head_hash, approval_ref: ref
  } as never);
}

const reasonOf = async (p: Promise<unknown>): Promise<{ reason: string; detail: string | null }> => {
  try {
    await p;
  } catch (error) {
    if (error instanceof CapabilityRegistryError) return { reason: error.reason, detail: error.detail };
    throw error;
  }
  return { reason: "OK", detail: null };
};

describe("B-L1: porten får en frosset kopi av bindingen; registeret sammenligner mot sin egen", () => {
  it("en port som skriver over argumentet med en ANNEN skills binding og svarer med den skillens godkjenning: avvist (approval_rejected:unavailable), ingen overgang", async () => {
    const { a, b } = await twoVerified();
    const va = await versionView(ctx, T, a.id, a.version);
    const bindingA: ActivationBinding = { tenant_id: T, ev_capability_id: a.id, version: a.version, spec_hash: va.spec_hash, target_state: "APPROVED" };
    const evil = mkService({
      verify: async (ref: string, expected: ActivationBinding) => {
        Object.assign(expected, bindingA);
        return { ok: true, approval: approvalFor(ref, bindingA) } as never;
      }
    });
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", T);
    expect(await reasonOf(approveWith(evil, b, key("evil")))).toEqual({ reason: "approval_rejected", detail: "unavailable" });
    expect((await versionView(ctx, T, b.id, b.version)).state).toBe("VERIFIED");
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", T)).toBe(rows);
  });

  it("samme port, men skrivefeilen svelges: svaret hører til en annen skill og avvises mot registerets EGEN binding (approval_binding_mismatch), ikke mot det porten skrev", async () => {
    const { a, b } = await twoVerified();
    const va = await versionView(ctx, T, a.id, a.version);
    const bindingA: ActivationBinding = { tenant_id: T, ev_capability_id: a.id, version: a.version, spec_hash: va.spec_hash, target_state: "APPROVED" };
    const swallowing = mkService({
      verify: async (ref: string, expected: ActivationBinding) => {
        try {
          Object.assign(expected, bindingA);
        } catch {
          // svelges med vilje
        }
        return { ok: true, approval: approvalFor(ref, bindingA) } as never;
      }
    });
    expect(await reasonOf(approveWith(swallowing, b, key("swallow")))).toEqual({ reason: "approval_binding_mismatch", detail: "ev_capability_id" });
    expect((await versionView(ctx, T, b.id, b.version)).state).toBe("VERIFIED");
  });

  it("porten får et FROSSET objekt med nøyaktig de ventede feltene, og en NY kopi per kall (aldri registerets eget objekt)", async () => {
    const { a, b } = await twoVerified();
    const seen: ActivationBinding[] = [];
    const spy = mkService({
      verify: async (ref: string, expected: ActivationBinding) => {
        seen.push(expected);
        return { ok: true, approval: approvalFor(ref, expected) } as never;
      }
    });
    await approveWith(spy, a, key("spy"));
    await approveWith(spy, b, key("spy"));
    expect(seen).toHaveLength(2);
    for (const binding of seen) {
      expect(Object.isFrozen(binding)).toBe(true);
      expect(Object.keys(binding).sort()).toEqual(["ev_capability_id", "spec_hash", "target_state", "tenant_id", "version"]);
      expect(binding.tenant_id).toBe(T);
      expect(binding.target_state).toBe("APPROVED");
    }
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen[0]?.ev_capability_id).toBe(a.id);
    expect(seen[1]?.ev_capability_id).toBe(b.id);
    expect((await versionView(ctx, T, a.id, a.version)).state).toBe("APPROVED");
    expect((await versionView(ctx, T, b.id, b.version)).state).toBe("APPROVED");
  });

  it("det samme gjelder aktiveringen (eierens ACTIVE): bindingen er frosset også da", async () => {
    const e2 = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) });
    await walkTo(ctx, T, e2.id, e2.version, "APPROVED");
    let frozen: boolean | null = null;
    let target: string | null = null;
    const spy = mkService({
      verify: async (ref: string, expected: ActivationBinding) => {
        frozen = Object.isFrozen(expected);
        target = expected.target_state;
        return { ok: true, approval: approvalFor(ref, expected) } as never;
      }
    });
    const v = await versionView(ctx, T, e2.id, e2.version);
    await spy.transition({ tenant_id: T, actor: OWNER, source: "ev.test", idempotency_key: key("act"), ev_capability_id: e2.id, version: e2.version, to_state: "ACTIVE", expected_prev_hash: v.head_hash, approval_ref: key("a") } as never);
    expect(frozen).toBe(true);
    expect(target).toBe("ACTIVE");
  });
});

/** Tar tenantens lås i en egen tilkobling, starter kallet (som da står i kø), lar `whileQueued` endre verden og slipper låsen. Returnerer utfallet av kallet. */
async function queuedBehindLock<R>(start: () => Promise<R>, whileQueued: () => void): Promise<{ ok: true; value: R } | { ok: false; error: unknown }> {
  const holder = await ctx.db.connect("app");
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT set_config('jarvis.tenant_id', $1, true)", [T]);
    await holder.query("SELECT capability_registry_lock($1)", [T]);
    const settled = start().then(
      (value) => ({ ok: true, value }) as const,
      (error: unknown) => ({ ok: false, error }) as const
    );
    let waiting = 0;
    for (let i = 0; i < 400 && waiting === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0]?.n);
    }
    expect(waiting, "kallet må stå i kø på tenant-låsen").toBeGreaterThan(0);
    whileQueued();
    await holder.query("COMMIT");
    return await settled;
  } finally {
    await holder.end();
  }
}

const canary = (): unknown => ({ kind: "canary", canary_ref: key("can"), result: "pass" });
const pipelineActivate = async (id: string, version: string): Promise<unknown> =>
  ctx.service.transition({
    tenant_id: T, actor: RELEASE, source: "ev.test", idempotency_key: key("pipe"), ev_capability_id: id, version, to_state: "ACTIVE", expected_prev_hash: (await versionView(ctx, T, id, version)).head_hash, evidence: canary()
  } as never);

describe("B-L2: klassen avgjøres på nytt under tenantens lås (TOCTOU)", () => {
  async function e1Approved(): Promise<{ id: string; version: string }> {
    const s = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T, s.id, s.version, "APPROVED");
    expect((await versionView(ctx, T, s.id, s.version)).activation_class).toBe("E1");
    return s;
  }
  const raise = (): void => {
    ctx.catalog.catalogEntries = ctx.catalog.catalogEntries.map((e) =>
      e.tool_id === "notes" && e.action === "read_notes" ? { ...e, risk: "D" as const, effect: "delete" as const, network: "vendor" as const, sensitivity: "restricted" as const, step_up_required: true } : e
    );
  };

  it("kontroll: uten endring i katalogen går pipeline-aktiveringen gjennom også når den står i kø på låsen", async () => {
    const s = await e1Approved();
    const outcome = await queuedBehindLock(() => pipelineActivate(s.id, s.version), () => undefined);
    expect(outcome.ok).toBe(true);
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("ACTIVE");
  });

  it("katalogen HEVES mens kallet venter på låsen: pipeline-aktiveringen avvises (e2_requires_owner), tilstanden er uendret, og avslaget er revidert", async () => {
    const s = await e1Approved();
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", T);
    const denied = (await auditRows(ctx.db.adminPool, T, "capability_registry.transition_denied")).length;
    const outcome = await queuedBehindLock(() => pipelineActivate(s.id, s.version), raise);
    expect(outcome.ok).toBe(false);
    expect((outcome as { error: unknown }).error).toBeInstanceOf(CapabilityRegistryError);
    expect(((outcome as { error: CapabilityRegistryError }).error).reason).toBe("e2_requires_owner");
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("APPROVED");
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", T)).toBe(rows);
    const after = await auditRows(ctx.db.adminPool, T, "capability_registry.transition_denied");
    expect(after.length).toBe(denied + 1);
    expect(after[after.length - 1]?.["reason"]).toBe("e2_requires_owner");
  });

  it("verktøyet FORSVINNER fra katalogen mens kallet venter: tool_ref_unknown (aldri en stille bruk av den gamle klassen), tilstanden er uendret", async () => {
    const s = await e1Approved();
    const outcome = await queuedBehindLock(
      () => pipelineActivate(s.id, s.version),
      () => {
        ctx.catalog.catalogEntries = ctx.catalog.catalogEntries.filter((e) => !(e.tool_id === "notes" && e.action === "read_notes"));
      }
    );
    expect(outcome.ok).toBe(false);
    expect(((outcome as { error: CapabilityRegistryError }).error).reason).toBe("tool_ref_unknown");
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("APPROVED");
  });

  it("eierens aktivering (godkjenning) går gjennom når klassen heves under låsen, og revisjonen bærer den EFFEKTIVE risikoklassen fra avgjørelsen under låsen (D), ikke den gamle (A)", async () => {
    const s = await e1Approved();
    const v = await versionView(ctx, T, s.id, s.version);
    const ref = key("own");
    ctx.authority.grant(ref, { tenant_id: T, ev_capability_id: s.id, version: s.version, spec_hash: v.spec_hash, target_state: "ACTIVE" }, ctx.clock.now());
    const outcome = await queuedBehindLock(
      () =>
        ctx.service.transition({
          tenant_id: T, actor: OWNER, source: "ev.test", idempotency_key: key("ownact"), ev_capability_id: s.id, version: s.version, to_state: "ACTIVE", expected_prev_hash: v.head_hash, approval_ref: ref
        } as never),
      raise
    );
    expect(outcome.ok).toBe(true);
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("ACTIVE");
    const audit = (await auditRows(ctx.db.adminPool, T, "capability_registry.transition")).filter((r) => (r["payload"] as { ev_capability_id?: string }).ev_capability_id === s.id && r["action"] === "APPROVED->ACTIVE");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.["capability_class"]).toBe("D");
  });

  it("hurtigavvisningen utenfor låsen gjelder fortsatt (ingen kø): en katalog som allerede er hevet avvises uten å vente på låsen", async () => {
    const s = await e1Approved();
    raise();
    expect((await reasonOf(pipelineActivate(s.id, s.version))).reason).toBe("e2_requires_owner");
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("APPROVED");
  });

  it("hurtigavvisningen (klassen) kommer FØR beviset: en hevet klasse gir e2_requires_owner selv når canary-beviset er ugyldig, mens samme bevis uten endring i katalogen gir canary_failed", async () => {
    const s = await e1Approved();
    const failing = { kind: "canary", canary_ref: key("can"), result: "fail" };
    const activate = async (): Promise<{ reason: string; detail: string | null }> =>
      reasonOf(
        ctx.service.transition({
          tenant_id: T, actor: RELEASE, source: "ev.test", idempotency_key: key("pipe"), ev_capability_id: s.id, version: s.version, to_state: "ACTIVE", expected_prev_hash: (await versionView(ctx, T, s.id, s.version)).head_hash, evidence: failing
        } as never)
      );
    expect((await activate()).reason).toBe("canary_failed");
    raise();
    expect((await activate()).reason).toBe("e2_requires_owner");
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("APPROVED");
  });

  const grant = async (s: { id: string; version: string }, target: "APPROVED" | "ACTIVE"): Promise<string> => {
    const v = await versionView(ctx, T, s.id, s.version);
    const ref = key("g");
    ctx.authority.grant(ref, { tenant_id: T, ev_capability_id: s.id, version: s.version, spec_hash: v.spec_hash, target_state: target }, ctx.clock.now());
    return ref;
  };
  const ownerMove = async (s: { id: string; version: string }, to: "APPROVED" | "ACTIVE", ref: string): Promise<unknown> =>
    ctx.service.transition({
      tenant_id: T, actor: OWNER, source: "ev.test", idempotency_key: key("om"), ev_capability_id: s.id, version: s.version, to_state: to, expected_prev_hash: (await versionView(ctx, T, s.id, s.version)).head_hash, approval_ref: ref
    } as never);
  const removeReadNotes = (): void => {
    ctx.catalog.catalogEntries = ctx.catalog.catalogEntries.filter((e) => !(e.tool_id === "notes" && e.action === "read_notes"));
  };

  it("APPROVED: verktøyet forsvinner mens eierens kall venter på låsen: tool_ref_unknown avgjøres under låsen (porten ble spurt FØR køen), og tilstanden er uendret", async () => {
    const s = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T, s.id, s.version, "VERIFIED");
    const ref = await grant(s, "APPROVED");
    const calls = ctx.authority.calls.length;
    const outcome = await queuedBehindLock(() => ownerMove(s, "APPROVED", ref), removeReadNotes);
    expect(outcome.ok).toBe(false);
    expect(((outcome as { error: CapabilityRegistryError }).error).reason).toBe("tool_ref_unknown");
    expect(ctx.authority.calls.length).toBe(calls + 1);
    expect((await versionView(ctx, T, s.id, s.version)).state).toBe("VERIFIED");
  });

  it("hurtigavvisningen kommer FØR aktiveringsautoriteten: et verktøy som er borte avvises for eierens APPROVED og ACTIVE uten at porten spørres", async () => {
    const approved = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    await walkTo(ctx, T, approved.id, approved.version, "VERIFIED");
    const refApproved = await grant(approved, "APPROVED");
    const e2 = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }) });
    await walkTo(ctx, T, e2.id, e2.version, "APPROVED");
    const refActive = await grant(e2, "ACTIVE");
    const calls = ctx.authority.calls.length;
    ctx.catalog.catalogEntries = ctx.catalog.catalogEntries.filter((e) => !(e.tool_id === "notes" && (e.action === "read_notes" || e.action === "write_note")));
    expect((await reasonOf(ownerMove(approved, "APPROVED", refApproved))).reason).toBe("tool_ref_unknown");
    expect((await reasonOf(ownerMove(e2, "ACTIVE", refActive))).reason).toBe("tool_ref_unknown");
    expect(ctx.authority.calls.length).toBe(calls);
    expect((await versionView(ctx, T, approved.id, approved.version)).state).toBe("VERIFIED");
    expect((await versionView(ctx, T, e2.id, e2.version)).state).toBe("APPROVED");
  });
});

describe("B-I1: en port som aldri svarer holder verken en databasetilkobling eller en lås", () => {
  it("kallet henger (ingen tidsavbrudd, EV18c bør injisere et tak), men ingen klient og ingen advisory-lås holdes, og andre overganger går", async () => {
    const hangs = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "read_notes" }] }) });
    const other = await register(ctx, T, { spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) });
    await walkTo(ctx, T, hangs.id, hangs.version, "VERIFIED");
    const hanging = mkService({ verify: () => new Promise<never>(() => undefined) } as never);
    const pending = approveWith(hanging, hangs, key("hang")).then(() => "settled", () => "settled");
    const raced = await Promise.race([pending, new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 1500))]);
    expect(raced).toBe("pending");
    const pool = ctx.db.appPool;
    expect(pool.totalCount - pool.idleCount, "aktive klienter mens porten henger").toBe(0);
    expect(Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).rows[0]?.n)).toBe(0);
    await walkTo(ctx, T, other.id, other.version, "SANDBOX");
    expect((await versionView(ctx, T, other.id, other.version)).state).toBe("SANDBOX");
    expect((await versionView(ctx, T, hangs.id, hangs.version)).state).toBe("VERIFIED");
  });
});
