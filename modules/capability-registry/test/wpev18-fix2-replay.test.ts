import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogEntry } from "@jarvis/contracts";
import { CapabilityRegistryError } from "../src/errors.ts";
import { standardCatalogEntries } from "./support/fakes.ts";
import { DISCOVERY, EVOLUTION, auditRows, countRows, key, nextSlug, specInput, startCtx, versionView, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 2: REPLAY (idempotens).
 *  A-L5: en replay av en REGISTRERING slår opp nøkkelen FØRST (som `transition`), uten katalogen: samme nøkkel gir den LAGREDE raden og de LAGREDE klassene tilbake, selv om verktøyet siden er fjernet, klassen hevet eller katalogen er nede. Før dette
 *        regnet registreringen klasser mot katalogen FØR replay-oppslaget, så en replay etter at verktøyet var fjernet ga `tool_ref_unknown` og en avslagsrevisjon (i strid med runbook §4).
 *  B-L5 (S22): `transition()` med en registreringsnøkkel (replay av opprettelsen) sender ingen hendelse (opprettelsen har ingen forrige tilstand).
 *  B-L5 (S28): en replay krever samme aktørTYPE, ikke bare samme ref (to tjenestetyper kan dele `service:`-ref).
 */
const T = "fx2-replay";
let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx("ev18-fix2-replay", [T]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});
beforeEach(() => {
  ctx.catalog.catalogEntries = standardCatalogEntries();
});

const without = (tool: string, action: string): CatalogEntry[] => standardCatalogEntries().filter((e) => !(e.tool_id === tool && e.action === action));
const registerInput = (over: Record<string, unknown> = {}) =>
  ({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rg"), slug: nextSlug("rp"), spec: specInput(), source_ref: "radar.1", ...over }) as never;

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "OK";
  } catch (error) {
    if (error instanceof CapabilityRegistryError) return `${error.reason}${error.detail !== null ? `:${error.detail}` : ""}`;
    throw error;
  }
};
const denials = async (): Promise<number> => (await auditRows(ctx.db.adminPool, T, "capability_registry.register_denied")).length;

describe("A-L5: replay av en registrering bruker den LAGREDE raden, aldri katalogen", () => {
  it("registerSkill: samme nøkkel etter at verktøyet er FJERNET gir den lagrede raden (replayed:true, lagrede klasser), ingen feil og ingen avslagsrevisjon", async () => {
    const input = registerInput();
    const first = await ctx.service.registerSkill(input);
    expect(first.replayed).toBe(false);
    const denied = await denials();
    const rows = await countRows(ctx.db.adminPool, "capability_registry_transitions", T);
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    const again = await ctx.service.registerSkill(input);
    expect(again).toMatchObject({ replayed: true, ev_capability_id: first.ev_capability_id, version: first.version, classes: first.classes });
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
    expect(await denials()).toBe(denied);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", T)).toBe(rows);
  });

  it("registerSkill: replay etter at klassen er HEVET gir de lagrede klassene (ikke de nye), og med en katalog som er NEDE gir fortsatt den lagrede raden", async () => {
    const input = registerInput();
    const first = await ctx.service.registerSkill(input);
    expect(first.classes).toEqual({ risk_class: "A", activation_class: "E1" });
    ctx.catalog.catalogEntries = standardCatalogEntries().map((e) => (e.action === "read_notes" ? { ...e, risk: "D" as const, effect: "delete" as const } : e));
    expect((await ctx.service.registerSkill(input)).classes).toEqual({ risk_class: "A", activation_class: "E1" });
    ctx.catalog.catalogEntries = [{ get tool_id(): string { throw new Error("nede"); } } as never];
    const down = await ctx.service.registerSkill(input);
    expect(down).toMatchObject({ replayed: true, ev_capability_id: first.ev_capability_id });
  });

  it("registerSkill: en NY registrering (ny nøkkel) bruker fortsatt katalogen: tool_ref_unknown når verktøyet er borte (kontroll)", async () => {
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    expect(await reasonOf(ctx.service.registerSkill(registerInput()))).toBe("tool_ref_unknown:notes.read_notes");
  });

  it("registerSkill: samme nøkkel med en ANNEN spesifikasjon, slug eller aktør er idempotency_conflict (også når katalogen har flyttet seg)", async () => {
    const input = registerInput() as Record<string, unknown>;
    await ctx.service.registerSkill(input as never);
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    expect(await reasonOf(ctx.service.registerSkill({ ...input, spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerSkill({ ...input, slug: nextSlug("other") } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerSkill({ ...input, actor: { kind: "evolution_pipeline", ref: DISCOVERY.ref } } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerSkill({ ...input, version: "2.0.0" } as never))).toBe("idempotency_conflict");
  });

  it("registerVersion: samme nøkkel etter at verktøyet er fjernet gir den lagrede versjonen (replayed:true), og en ny nøkkel gir tool_ref_unknown", async () => {
    const base = await ctx.service.registerSkill(registerInput());
    const input = { tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rv"), ev_capability_id: base.ev_capability_id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" } as never;
    const first = await ctx.service.registerVersion(input);
    expect(first.replayed).toBe(false);
    const denied = await denials();
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    const again = await ctx.service.registerVersion(input);
    expect(again).toMatchObject({ replayed: true, version: "2.0.0", classes: first.classes });
    expect(await denials()).toBe(denied);
    expect(await reasonOf(ctx.service.registerVersion({ ...(input as Record<string, unknown>), idempotency_key: key("rv"), version: "3.0.0" } as never))).toBe("tool_ref_unknown:notes.read_notes");
  });

  it("registerVersion: samme nøkkel for en ANNEN skill, versjon, spesifikasjon eller aktør er idempotency_conflict (også når katalogen har flyttet seg)", async () => {
    const base = await ctx.service.registerSkill(registerInput());
    const other = await ctx.service.registerSkill(registerInput());
    const input = { tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rvx"), ev_capability_id: base.ev_capability_id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" } as Record<string, unknown>;
    await ctx.service.registerVersion(input as never);
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    expect(await reasonOf(ctx.service.registerVersion({ ...input, ev_capability_id: other.ev_capability_id } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerVersion({ ...input, version: "3.0.0" } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerVersion({ ...input, spec: specInput({ tool_refs: [{ tool_id: "notes", action: "list_notes" }] }) } as never))).toBe("idempotency_conflict");
    expect(await reasonOf(ctx.service.registerVersion({ ...input, actor: { kind: "evolution_pipeline", ref: DISCOVERY.ref } } as never))).toBe("idempotency_conflict");
    expect((await ctx.service.registerVersion(input as never)).replayed).toBe(true);
  });

  it("transition (kontroll): replay returnerer den lagrede raden uavhengig av katalogen, som før", async () => {
    const reg = await ctx.service.registerSkill(registerInput());
    const v = await versionView(ctx, T, reg.ev_capability_id, "1.0.0");
    const input = {
      tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("tr"), ev_capability_id: reg.ev_capability_id, version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: v.head_hash,
      evidence: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" }
    } as never;
    const first = await ctx.service.transition(input);
    ctx.catalog.catalogEntries = without("notes", "read_notes");
    const again = await ctx.service.transition(input);
    expect(first.replayed).toBe(false);
    expect(again.replayed).toBe(true);
    expect(again.entry.entry_hash).toBe(first.entry.entry_hash);
  });

  it("to identiske, samtidige registreringer gir nøyaktig én rad og én replay (replay-oppslaget gjentas under låsen)", async () => {
    const input = registerInput();
    const [a, b] = await Promise.all([ctx.service.registerSkill(input), ctx.service.registerSkill(input)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.ev_capability_id).toBe(b.ev_capability_id);
    expect(a.entry.entry_hash).toBe(b.entry.entry_hash);
  });

  it("to identiske, samtidige registreringer av en NY VERSJON gir nøyaktig én rad og én replay", async () => {
    const base = await ctx.service.registerSkill(registerInput());
    const input = { tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("rvc"), ev_capability_id: base.ev_capability_id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" } as never;
    const [a, b] = await Promise.all([ctx.service.registerVersion(input), ctx.service.registerVersion(input)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(a.entry.entry_hash).toBe(b.entry.entry_hash);
  });
});

describe("B-L5 (S22): en replay av opprettelsen gjennom transition() sender ingen hendelse", () => {
  it("transition(to_state DISCOVERED) med registreringens nøkkel gir replayed:true og events = [] (ingen falsk published:false-rapport), og ingenting publiseres", async () => {
    const reg = await ctx.service.registerSkill(registerInput({ idempotency_key: "s22.reg" }));
    const head = (await versionView(ctx, T, reg.ev_capability_id, reg.version)).head_hash;
    const before = ctx.publisher.events.length;
    const out = await ctx.service.transition({
      tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: "s22.reg", ev_capability_id: reg.ev_capability_id, version: reg.version, to_state: "DISCOVERED", expected_prev_hash: head
    } as never);
    expect(out.replayed).toBe(true);
    expect(out.events).toEqual([]);
    expect(out.entry.from_state).toBeNull();
    expect(ctx.publisher.events.length).toBe(before);
  });
});

describe("B-L5 (S28): en replay krever samme aktørTYPE, ikke bare samme ref", () => {
  const sandbox = (id: string, version: string, headHash: string, actor: { kind: string; ref: string }, idempotency_key: string) =>
    ({
      tenant_id: T, actor, source: "ev.test", idempotency_key, ev_capability_id: id, version, to_state: "SANDBOX", expected_prev_hash: headHash, evidence: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" }
    }) as never;

  it("to tjenestetyper med samme service:-ref: gjentakelse med samme type er en replay, med en annen type idempotency_conflict", async () => {
    const reg = await ctx.service.registerSkill(registerInput());
    const head = (await versionView(ctx, T, reg.ev_capability_id, reg.version)).head_hash;
    const k = key("kind");
    const first = await ctx.service.transition(sandbox(reg.ev_capability_id, reg.version, head, DISCOVERY, k));
    expect(first.replayed).toBe(false);
    const same = await ctx.service.transition(sandbox(reg.ev_capability_id, reg.version, head, DISCOVERY, k));
    expect(same.replayed).toBe(true);
    const otherKind = { kind: EVOLUTION.kind, ref: DISCOVERY.ref };
    expect(await reasonOf(ctx.service.transition(sandbox(reg.ev_capability_id, reg.version, head, otherKind, k)))).toBe("idempotency_conflict");
    // og en annen REF med samme type er også en konflikt (uendret)
    expect(await reasonOf(ctx.service.transition(sandbox(reg.ev_capability_id, reg.version, head, { kind: DISCOVERY.kind, ref: "service:radar-9" }, k)))).toBe("idempotency_conflict");
  });
});
