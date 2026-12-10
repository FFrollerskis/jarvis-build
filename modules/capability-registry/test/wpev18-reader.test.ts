import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PAGE_MAX, capabilityChainRowOfView, verifyCapabilityChain, type CapabilityReviewRequest } from "@jarvis/contracts";
import { PgCapabilityRegistryReader } from "../src/reader.ts";
import { auditRows, countRows, DISCOVERY, expectReason, key, register, specInput, startCtx, stateOfVersion, step, TENANT_A, TENANT_B, walkTo, type Ctx } from "./support/harness.ts";
import { exportChainRaw } from "./support/raw.ts";

/**
 * WP-EV18 K6: LESE-implementasjonen (`PgCapabilityRegistryReader`) mot ekte Postgres som app-rollen. Leseren har ingen skrivemetode for en tilstand; `requestReview` legger kun en forespørsel i en egen tabell.
 */
const EMPTY_TENANT = "tenant-empty";
let ctx: Ctx;
beforeAll(async () => {
  ctx = await startCtx("ev18-reader", [TENANT_A, TENANT_B, EMPTY_TENANT]);
}, 120_000);
afterAll(async () => {
  await ctx.db.stop();
});

const newVersion = (id: string, version: string, over: Record<string, unknown> = {}): Promise<unknown> =>
  ctx.service.registerVersion({ tenant_id: TENANT_A, actor: DISCOVERY, source: "ev.test", idempotency_key: key("ver"), ev_capability_id: id, version, spec: specInput(), source_ref: "radar.item-r", ...over } as never);

describe("get", () => {
  it("returnerer null for en ukjent id, en ugyldig id og en annen tenants skill", async () => {
    const r = await register(ctx, TENANT_A);
    expect(await ctx.reader.get(TENANT_A, "cap_" + "9".repeat(24))).toBeNull();
    expect(await ctx.reader.get(TENANT_A, "not-an-id")).toBeNull();
    expect(await ctx.reader.get(TENANT_A, "'; DROP TABLE capability_registry_skills; --")).toBeNull();
    expect(await ctx.reader.get(TENANT_B, r.id)).toBeNull();
  });

  it("viser versjonene i semver-rekkefølge (ikke tekstrekkefølge), med kanonisk spesifikasjon og hode", async () => {
    const r = await register(ctx, TENANT_A, { version: "1.0.0" });
    await newVersion(r.id, "1.2.0");
    await newVersion(r.id, "1.10.0");
    const view = await ctx.reader.get(TENANT_A, r.id);
    expect(view?.versions.map((v) => v.version)).toEqual(["1.0.0", "1.2.0", "1.10.0"]);
    const first = view!.versions[0]!;
    expect(first.spec).toMatchObject({ spec_version: 1, tool_refs: [{ action: "read_notes", tool_id: "notes" }] });
    expect(first.eval_suite_ref).toEqual({ suite_id: "golden-suite", digest: "a".repeat(64) });
    expect(first.risk_class).toBe("A");
    expect(first.head_seq).toMatch(/^\d+$/);
    expect(first.head_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(view?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });

  it("hodet følger versjonens siste overgang", async () => {
    const r = await register(ctx, TENANT_A);
    const before = (await ctx.reader.get(TENANT_A, r.id))!.versions[0]!;
    const done = await step(ctx, TENANT_A, r.id, r.version, "SANDBOX");
    const after = (await ctx.reader.get(TENANT_A, r.id))!.versions[0]!;
    expect(after.head_hash).toBe(done.entry.entry_hash);
    expect(after.head_hash).not.toBe(before.head_hash);
    expect(BigInt(after.head_seq)).toBeGreaterThan(BigInt(before.head_seq));
  });
});

describe("list", () => {
  it("er tom for en tenant uten skills", async () => {
    expect(await ctx.reader.list(EMPTY_TENANT)).toEqual({ skills: [], next_after: null });
    expect(await ctx.reader.head(EMPTY_TENANT)).toBeNull();
  });

  it("paginerer deterministisk på ev_capability_id uten hull eller dubletter", async () => {
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) made.push((await register(ctx, TENANT_B)).id);
    const seen: string[] = [];
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await ctx.reader.list(TENANT_B, { limit: 3, ...(after !== undefined ? { after } : {}) });
      pages += 1;
      seen.push(...page.skills.map((s) => s.ev_capability_id));
      if (page.next_after === null) break;
      after = page.next_after;
    }
    expect(seen.length).toBe(new Set(seen).size);
    expect(seen).toEqual([...seen].sort());
    for (const id of made) expect(seen).toContain(id);
    expect(pages).toBeGreaterThanOrEqual(3);
  });

  it("filtrerer på tilstand (virksom versjon) og origin", async () => {
    const a = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, a.id, a.version, "ACTIVE");
    const b = await register(ctx, TENANT_A, { actor: { kind: "owner", ref: "user:owner-1" } });
    const active = await ctx.reader.list(TENANT_A, { state: "ACTIVE", limit: CAPABILITY_PAGE_MAX });
    expect(active.skills.some((s) => s.ev_capability_id === a.id)).toBe(true);
    expect(active.skills.every((s) => s.effective_state === "ACTIVE")).toBe(true);
    expect(active.skills.some((s) => s.ev_capability_id === b.id)).toBe(false);
    const manual = await ctx.reader.list(TENANT_A, { origin: "manual", limit: CAPABILITY_PAGE_MAX });
    expect(manual.skills.some((s) => s.ev_capability_id === b.id)).toBe(true);
    expect(manual.skills.every((s) => s.origin === "manual")).toBe(true);
  });

  it("den virksomme versjonen er den aktive, ellers den høyeste", async () => {
    const r = await register(ctx, TENANT_A);
    await newVersion(r.id, "1.1.0");
    const draft = (await ctx.reader.list(TENANT_A, { limit: CAPABILITY_PAGE_MAX })).skills.find((s) => s.ev_capability_id === r.id);
    expect(draft).toMatchObject({ active_version: null, effective_version: "1.1.0", effective_state: "DISCOVERED" });
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    const active = (await ctx.reader.list(TENANT_A, { limit: CAPABILITY_PAGE_MAX })).skills.find((s) => s.ev_capability_id === r.id);
    expect(active).toMatchObject({ active_version: "1.0.0", effective_version: "1.0.0", effective_state: "ACTIVE" });
  });

  it("avviser en ugyldig sidestørrelse og kapper over taket", async () => {
    await expectReason(ctx.reader.list(TENANT_A, { limit: 0 }), "spec_invalid");
    await expectReason(ctx.reader.list(TENANT_A, { limit: -3 }), "spec_invalid");
    await expectReason(ctx.reader.list(TENANT_A, { limit: 1.5 }), "spec_invalid");
    const big = await ctx.reader.list(TENANT_A, { limit: 100_000 });
    expect(big.skills.length).toBeLessThanOrEqual(CAPABILITY_PAGE_MAX);
  });
});

describe("stateOf", () => {
  it("gir den virksomme versjonen uten versjonsargument, og en bestemt versjon med", async () => {
    const r = await register(ctx, TENANT_A);
    await newVersion(r.id, "1.1.0");
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "SANDBOX");
    expect(await ctx.reader.stateOf(TENANT_A, r.id)).toEqual({ ev_capability_id: r.id, version: "1.1.0", state: "DISCOVERED", active_version: null });
    expect(await ctx.reader.stateOf(TENANT_A, r.id, "1.0.0")).toEqual({ ev_capability_id: r.id, version: "1.0.0", state: "SANDBOX", active_version: null });
    await walkTo(ctx, TENANT_A, r.id, "1.0.0", "ACTIVE");
    expect(await ctx.reader.stateOf(TENANT_A, r.id)).toEqual({ ev_capability_id: r.id, version: "1.0.0", state: "ACTIVE", active_version: "1.0.0" });
    expect((await ctx.reader.stateOf(TENANT_A, r.id, "1.1.0"))?.active_version).toBe("1.0.0");
  });

  it("er null for ukjent skill, ukjent versjon, ugyldig id og ugyldig versjon", async () => {
    const r = await register(ctx, TENANT_A);
    expect(await ctx.reader.stateOf(TENANT_A, "cap_" + "8".repeat(24))).toBeNull();
    expect(await ctx.reader.stateOf(TENANT_A, r.id, "9.9.9")).toBeNull();
    expect(await ctx.reader.stateOf(TENANT_A, "nope")).toBeNull();
    expect(await ctx.reader.stateOf(TENANT_A, r.id, "v1")).toBeNull();
    expect(await ctx.reader.stateOf(TENANT_B, r.id)).toBeNull();
  });
});

describe("transitionsSince og head", () => {
  it("er en monoton, kjedet strøm uten hull som lar en konsument verifisere kjeden side for side", async () => {
    const r = await register(ctx, TENANT_B);
    await walkTo(ctx, TENANT_B, r.id, r.version, "ACTIVE");
    const all = (await ctx.reader.transitionsSince(TENANT_B, "0", CAPABILITY_PAGE_MAX)).entries;
    expect(all.length).toBeGreaterThan(5);
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => String(i + 1)));
    // en UAVHENGIG verifikator (rå SQL mot tabellene) og en KONSUMENT (kun visningene fra leseren) er enige: hver rad bærer tilstanden i skill- og versjonsraden som hashen binder, så en side kan verifiseres uten databasen
    const rows = await exportChainRaw(ctx.db.adminPool, TENANT_B);
    expect(verifyCapabilityChain(TENANT_B, rows).ok).toBe(true);
    const consumer = all.map((e) => capabilityChainRowOfView(TENANT_B, e));
    expect(verifyCapabilityChain(TENANT_B, consumer).ok).toBe(true);
    expect(consumer.map((r) => r.entry_hash)).toEqual(rows.map((r) => r.entry_hash));
    expect(all[0]?.bound).toEqual(expect.objectContaining({ slug: expect.any(String), origin: "discovered", activation_class: "E1", risk_class: "A" }));
    // side for side: hver side starter med forrige sides siste hash
    let after = "0";
    let prev = "0".repeat(64);
    let seq = 1n;
    let guardCount = 0;
    for (;;) {
      const page = await ctx.reader.transitionsSince(TENANT_B, after, 4);
      if (page.entries.length === 0) break;
      expect(page.entries[0]?.prev_hash).toBe(prev);
      expect(BigInt(page.entries[0]!.seq)).toBe(seq);
      prev = page.entries[page.entries.length - 1]!.entry_hash;
      seq += BigInt(page.entries.length);
      after = page.next_seq;
      guardCount += 1;
      if (!page.has_more) break;
      if (guardCount > 100) throw new Error("loop");
    }
    expect(prev).toBe((await ctx.reader.head(TENANT_B))?.entry_hash);
  });

  it("gir tom side og uendret markør når det ikke finnes nyere rader, og hodet er siste rad", async () => {
    const head = await ctx.reader.head(TENANT_A);
    expect(head).not.toBeNull();
    const none = await ctx.reader.transitionsSince(TENANT_A, head!.seq, 50);
    expect(none.entries).toEqual([]);
    expect(none.next_seq).toBe(head!.seq);
    expect(none.has_more).toBe(false);
    expect(none.head).toEqual(head);
    const empty = await ctx.reader.transitionsSince(EMPTY_TENANT, "0", 10);
    expect(empty).toEqual({ entries: [], next_seq: "0", head: null, has_more: false });
  });

  it("has_more og next_seq følger sidestørrelsen", async () => {
    const page = await ctx.reader.transitionsSince(TENANT_A, "0", 2);
    expect(page.entries).toHaveLength(2);
    expect(page.has_more).toBe(true);
    expect(page.next_seq).toBe(page.entries[1]?.seq);
  });

  it("has_more er falsk når siden akkurat tømmer strømmen, og sann når én rad gjenstår", async () => {
    const all = (await ctx.reader.transitionsSince(TENANT_B, "0", CAPABILITY_PAGE_MAX)).entries.length;
    expect(all).toBeGreaterThan(3);
    expect(all).toBeLessThan(CAPABILITY_PAGE_MAX);
    const exact = await ctx.reader.transitionsSince(TENANT_B, "0", all);
    expect(exact.entries).toHaveLength(all);
    expect(exact.has_more).toBe(false);
    const oneShort = await ctx.reader.transitionsSince(TENANT_B, "0", all - 1);
    expect(oneShort.entries).toHaveLength(all - 1);
    expect(oneShort.has_more).toBe(true);
  });

  it("avviser en ugyldig markør og sidestørrelse", async () => {
    await expectReason(ctx.reader.transitionsSince(TENANT_A, "abc"), "spec_invalid");
    await expectReason(ctx.reader.transitionsSince(TENANT_A, "-1"), "spec_invalid");
    await expectReason(ctx.reader.transitionsSince(TENANT_A, "1; DROP TABLE x"), "spec_invalid");
    await expectReason(ctx.reader.transitionsSince(TENANT_A, "0", 0), "spec_invalid");
  });

  it("lekker aldri en annen tenants rader", async () => {
    const a = (await ctx.reader.transitionsSince(TENANT_A, "0", CAPABILITY_PAGE_MAX)).entries.map((e) => e.entry_hash);
    const b = (await ctx.reader.transitionsSince(TENANT_B, "0", CAPABILITY_PAGE_MAX)).entries.map((e) => e.entry_hash);
    expect(a.filter((h) => b.includes(h))).toEqual([]);
  });
});

describe("requestReview: en forespørsel, aldri en overgang", () => {
  const request = (id: string, over: Partial<CapabilityReviewRequest> = {}): CapabilityReviewRequest => ({
    tenant_id: TENANT_A, ev_capability_id: id, requested_by: { kind: "learning_projection", ref: "service:learning-1" }, reason_code: "degraded_evidence", source: "ci.skill-learning", idempotency_key: key("rev"), ...over
  });

  it("legger en forespørsel og endrer verken tilstand, hode eller overgangslogg", async () => {
    const r = await register(ctx, TENANT_A);
    await walkTo(ctx, TENANT_A, r.id, r.version, "ACTIVE");
    const head = await ctx.reader.head(TENANT_A);
    const transitions = await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A);
    const result = await ctx.reader.requestReview(request(r.id, { version: "1.0.0", evidence_ref: "evidence.123", task_id: "task.rev-1" }));
    expect(result.inserted).toBe(true);
    expect(result.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await ctx.reader.head(TENANT_A)).toEqual(head);
    expect(await countRows(ctx.db.adminPool, "capability_registry_transitions", TENANT_A)).toBe(transitions);
    expect(await stateOfVersion(ctx, TENANT_A, r.id, r.version)).toBe("ACTIVE");
    const rows = await ctx.db.adminPool.query("SELECT * FROM capability_registry_review_requests WHERE tenant_id = $1 AND request_id = $2", [TENANT_A, result.request_id]);
    expect(rows.rows[0]).toMatchObject({ ev_capability_id: r.id, version: "1.0.0", requested_by_kind: "learning_projection", requested_by_ref: "service:learning-1", reason_code: "degraded_evidence", evidence_ref: "evidence.123", source: "ci.skill-learning", task_id: "task.rev-1" });
  });

  it("er idempotent på nøkkelen (ingen ny rad, samme request_id)", async () => {
    const r = await register(ctx, TENANT_A);
    const req = request(r.id);
    const first = await ctx.reader.requestReview(req);
    const again = await ctx.reader.requestReview(req);
    expect(again.inserted).toBe(false);
    expect(again.request_id).toBe(first.request_id);
    const n = await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_review_requests WHERE tenant_id = $1 AND idempotency_key = $2", [TENANT_A, req.idempotency_key]);
    expect(n.rows[0]?.n).toBe(1);
  });

  it("revideres (capability_registry.review_requested) kun ved en ny forespørsel", async () => {
    const r = await register(ctx, TENANT_A);
    const req = request(r.id, { requested_by: { kind: "owner", ref: "user:owner-1" }, reason_code: "owner_attention" });
    const before = (await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.review_requested")).length;
    await ctx.reader.requestReview(req);
    await ctx.reader.requestReview(req);
    const rows = await auditRows(ctx.db.adminPool, TENANT_A, "capability_registry.review_requested");
    expect(rows.length).toBe(before + 1);
    const last = rows[rows.length - 1]!;
    expect(last["person_id"]).toBe("owner-1");
    expect(last["reason"]).toBe("owner_attention");
    expect(last["decision"]).toBe("recorded");
  });

  it("seed-aktøren kan ikke be om gjennomgang; ukjent skill/versjon avvises; lukket vokabular", async () => {
    const r = await register(ctx, TENANT_A);
    await expectReason(ctx.reader.requestReview(request(r.id, { requested_by: { kind: "system_seed", ref: "service:capability-seed" } as never })), "review_actor_not_allowed");
    await expectReason(ctx.reader.requestReview(request("cap_" + "7".repeat(24))), "review_target_unknown");
    await expectReason(ctx.reader.requestReview(request(r.id, { version: "5.5.5" })), "review_target_unknown");
    await expectReason(ctx.reader.requestReview(request(r.id, { reason_code: "please activate this now" as never })), "spec_invalid");
    await expectReason(ctx.reader.requestReview({ ...request(r.id), extra_field: 1 } as never), "spec_invalid");
    await expectReason(ctx.reader.requestReview(request(r.id, { tenant_id: TENANT_B })), "review_target_unknown");
  });

  it("avviser en referanse som ligner en hemmelighet (aldri lagret)", async () => {
    const r = await register(ctx, TENANT_A);
    const secretLike = ["gh", "p_", "K5m6".repeat(6)].join("");
    const before = await countRows(ctx.db.adminPool, "capability_registry_review_requests", TENANT_A);
    await expectReason(ctx.reader.requestReview(request(r.id, { evidence_ref: secretLike })), "spec_invalid");
    expect(await countRows(ctx.db.adminPool, "capability_registry_review_requests", TENANT_A)).toBe(before);
  });

  it("en forespørsel kan ikke flytte en tilstand: leseren har ingen skrivemetode", () => {
    const methods = Object.getOwnPropertyNames(PgCapabilityRegistryReader.prototype).filter((m) => m !== "constructor").sort();
    expect(methods).toEqual(["get", "head", "list", "requestReview", "stateOf", "transitionsSince"]);
  });
});
