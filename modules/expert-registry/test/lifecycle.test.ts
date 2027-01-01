import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { anchorRecord } from "../src/anchors.ts";
import { recordFreshnessCheck, recallVersion, recordUsageEvent } from "../src/lifecycle.ts";
import { preparePublication, publishVersion } from "../src/publish.ts";
import { buildCatalog, previewRoute, showVersion, verifyRegistry, type CatalogResult } from "../src/reader.ts";
import { registerVersion } from "../src/service.ts";
import { registerEvalDossier } from "../src/evals.ts";
import { candidate } from "./support/evidence.ts";
import { asApp, insertFreshness, insertRecall, insertRecalled, publishViaGate, tamper, uid } from "./support/seed.ts";
import { P_A, T_A, actorOf, startHarness, type Harness } from "./support/harness.ts";
import { commitWhileWaiting, createKit, prepared, publishRequest, type Kit, type Registered } from "./support/publish-kit.ts";
import type { RegistryClock } from "../src/ports.ts";

/**
 * WP-EX0b del b, punkt 8: ferskhetskontroll, tilbakekalling, bruksregister og tørrvalg (`previewRoute`), pluss revisjonsankrene som gjør at en kompromittert skriverrolle ikke kan angre en tilbakekalling ved å fjerne overgangsrader.
 * Overgangenes tid settes av databasen, så her brukes den ekte klokken (ferskhet fra en fast, eldre klokke ville vært «fra framtiden»).
 */
const liveClock: RegistryClock = { now: () => new Date() };
let h: Harness;
let kit: Kit;

beforeAll(async () => {
  h = await startHarness("ex0b-lifecycle");
  kit = createKit(h, liveClock);
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

const deps = () => ({ pool: h.db.appPool, clock: liveClock });
const readDeps = () => ({ pool: h.db.appPool, clock: liveClock, scopes: h.scopes });
const rows = async (table: string, versionId: string): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query(`SELECT * FROM ${table} WHERE tenant_id = $1 AND version_id = $2`, [T_A, versionId])).rows;
const transitions = async (expertId: string): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query("SELECT * FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY seq", [T_A, expertId])).rows;
const audits = async (type: string, versionId: string): Promise<Array<{ decision: string; capability_class: string; payload: Record<string, unknown> }>> =>
  (await h.db.adminPool.query("SELECT decision, capability_class, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 AND payload->>'version_id' = $3 ORDER BY audit_id", [T_A, type, versionId])).rows;
/** Ankeret slik det SKAL stå for denne overgangsraden (kjedens første rad er genesis). */
const anchorFor = async (c: Registered, row: Record<string, unknown>) =>
  anchorRecord({ expert_id: c.expert_id, version_id: row["version_id"] as string, seq: String(row["seq"]), entry_hash: row["entry_hash"] as string, genesis_hash: (await transitions(c.expert_id))[0]!["entry_hash"] as string });

const published = async (risk: "low" | "high" = "low", opts: Parameters<typeof prepared>[3] = {}): Promise<Registered> => {
  const c = await prepared(h, kit, risk, opts);
  const r = await publishVersion(kit.deps, publishRequest(c.version_id));
  if (!r.ok) throw new Error(`publish failed: ${r.code}:${String(r.detail)}`);
  return c;
};

/** En ny versjon av samme ekspert, registrert, vurdert og publisert. */
async function publishNext(previous: Registered, variant: string): Promise<Registered> {
  const c = candidate("low", { expert_id: previous.expert_id, variant, previous_version_id: previous.version_id }, { now: liveClock.now() });
  const reg = await registerVersion(h.write, { tenant_id: T_A, draft: c.draft, ...actorOf() });
  if (!reg.ok) throw new Error(`register: ${reg.code}`);
  const evals = await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: c.submission, ...actorOf() });
  if (!evals.ok) throw new Error(`eval: ${evals.code}`);
  const r = await publishVersion(kit.deps, publishRequest(c.version_id));
  if (!r.ok) throw new Error(`publish: ${r.code}:${String(r.detail)}`);
  return { ...c, expert_id: previous.expert_id };
}

const entryFor = (catalog: CatalogResult, expertId: string) => catalog.entries.find((e) => e.expert_id === expertId);
const droppedFor = (catalog: CatalogResult, expertId: string) => catalog.dropped.filter((d) => d.expert_id === expertId).map((d) => d.reason);
// WP-EX4: verifikasjonen er AV i disse testene (slik flagget står som standard); `verification-gate.test.ts` dekker PÅ.
const check = (versionId: string, outcome: string, over: Record<string, unknown> = {}) => recordFreshnessCheck({ ...deps(), verification: "off" }, { tenant_id: T_A, version_id: versionId, outcome, ...actorOf(), ...over });
const recall = (versionId: string, over: Record<string, unknown> = {}) => recallVersion(deps(), { tenant_id: T_A, version_id: versionId, reason: "factual_defect", ...actorOf(), ...over });

describe("ferskhetskontroll (LB8)", () => {
  it("publisering setter ALDRI `last_verified_at`; kun en revidert `verified`-kontroll gjør det, `failed` nullstiller og `source_changed` flagger", async () => {
    const c = await published();
    const fresh = async () => entryFor(await buildCatalog(readDeps(), T_A), c.expert_id)!.freshness;
    expect(await fresh()).toMatchObject({ recalled: false, last_verified_at: null, monitor_failed: false, source_changed_since_verified: false });

    const r = await check(c.version_id, "verified");
    expect(r).toMatchObject({ ok: true, outcome: "recorded", expert_id: c.expert_id, version_id: c.version_id });
    const verified = (await transitions(c.expert_id)).at(-1)!;
    expect(verified).toMatchObject({ kind: "freshness_checked", freshness_outcome: "verified", actor_ref: `user:${P_A}`, approval_nonce: null });
    expect((await fresh()).last_verified_at).not.toBeNull();
    const [audit] = await audits("expertise.freshness_recorded", c.version_id);
    expect(audit).toMatchObject({ decision: "allow", capability_class: "B", payload: { subject: { expert_id: c.expert_id }, outcome: "verified" } });
    expect(audit!.payload["anchor"]).toEqual(await anchorFor(c, verified));

    await check(c.version_id, "source_changed");
    expect(await fresh()).toMatchObject({ source_changed_since_verified: true, monitor_failed: false });
    await check(c.version_id, "failed");
    expect(await fresh()).toMatchObject({ monitor_failed: true, last_verified_at: null });
    await check(c.version_id, "verified");
    expect(await fresh()).toMatchObject({ monitor_failed: false, source_changed_since_verified: false });
  });

  it("ukjent utfall, ukjent versjon, tilbakekalt versjon og tuklet innhold nektes; dry run skriver ingenting", async () => {
    const c = await published();
    expect(await check(c.version_id, "maybe")).toMatchObject({ ok: false, code: "invalid_input", detail: "outcome" });
    expect(await check(`exv1_${"3".repeat(64)}`, "verified")).toMatchObject({ ok: false, code: "version_unknown" });
    const before = await transitions(c.expert_id);
    expect(await check(c.version_id, "verified", { dry_run: true })).toMatchObject({ ok: true, outcome: "would_record" });
    expect(await transitions(c.expert_id)).toEqual(before);
    const bad = await published();
    await tamper(h.db, "UPDATE expert_claims SET statement_sha256 = repeat('0', 64) WHERE tenant_id = $1 AND version_id = $2", [T_A, bad.version_id]);
    expect(await check(bad.version_id, "verified")).toMatchObject({ ok: false, code: "integrity_failed" });
    await recall(c.version_id);
    expect(await check(c.version_id, "verified")).toMatchObject({ ok: false, code: "version_recalled" });
  });

  it("idempotensnøkkel: samme kontroll to ganger gir én rad; et annet utfall under samme nøkkel nektes", async () => {
    const c = await published();
    const key = uid("fresh");
    expect(await check(c.version_id, "verified", { idempotency_key: key })).toMatchObject({ ok: true, outcome: "recorded" });
    expect(await check(c.version_id, "verified", { idempotency_key: key })).toMatchObject({ ok: true, outcome: "already_recorded" });
    expect(await check(c.version_id, "failed", { idempotency_key: key })).toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect((await transitions(c.expert_id)).filter((t) => t["kind"] === "freshness_checked")).toHaveLength(1);
  });

  it("en tilbakekalling som committes mens kontrollen eller eval-registreringen venter på ekspertlåsen, vinner", async () => {
    const recalledRow = (target: Registered) => async (client: pg.PoolClient): Promise<void> => {
      const ref = { tenant: T_A, expert_id: target.expert_id, version_id: target.version_id, space: "business" as const };
      await insertRecalled(client, ref, await insertRecall(client, ref, { key: uid("k") }));
    };
    const fresh = await published();
    const checked = await commitWhileWaiting(h, fresh.expert_id, recalledRow(fresh), () => check(fresh.version_id, "verified"));
    expect(checked.waited).toBe(true);
    expect(checked.result).toMatchObject({ ok: false, code: "version_recalled" });

    const pending = await prepared(h, kit, "low", {}, {}, {}, false);
    const evaluated = await commitWhileWaiting(h, pending.expert_id, recalledRow(pending), () => registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: pending.version_id, submission: pending.submission, ...actorOf() }));
    expect(evaluated.waited).toBe(true);
    expect(evaluated.result).toMatchObject({ ok: false, code: "version_recalled" });
    expect(await rows("expert_evals", pending.version_id)).toEqual([]);
  });
});

describe("tilbakekalling", () => {
  it("skriver en recall-hendelse og en endelig overgang med grunn, plan-avtrykk og antall berørte; katalogen merker den NYESTE og faller aldri tilbake", async () => {
    const v1 = await published();
    const v2 = await publishNext(v1, "newer");
    for (const event_id of [uid("u"), uid("u")]) {
      const r = await recordUsageEvent(deps(), {
        tenant_id: T_A, ...actorOf(),
        event: { event_id, expert_id: v1.expert_id, version_id: v2.version_id, kind: "decision", action_class: null, binding: false, risk_class: "low", company_ref: `company:${T_A}`, at: new Date().toISOString(), audit_ref: "audit-1" }
      });
      expect(r).toMatchObject({ ok: true, outcome: "recorded" });
    }
    const preview = await recall(v2.version_id, { dry_run: true });
    expect(preview).toMatchObject({ ok: true, outcome: "would_recall", impact_count: 2 });
    expect(await rows("expert_recall_events", v2.version_id)).toEqual([]);

    const r = await recall(v2.version_id, { reason: "rights_breach" });
    expect(r).toMatchObject({ ok: true, outcome: "recalled", impact_count: 2 });
    const [event] = await rows("expert_recall_events", v2.version_id);
    expect(event).toMatchObject({ reason: "rights_breach", impact_count: 2, actor_ref: `user:${P_A}` });
    expect(event!["plan_digest"]).toMatch(/^[a-f0-9]{64}$/);
    if (r.ok && r.outcome === "recalled") expect(r.plan_digest).toBe(event!["plan_digest"]);
    const last = (await transitions(v1.expert_id)).at(-1)!;
    expect(last).toMatchObject({ kind: "recalled", version_id: v2.version_id, recall_id: event!["recall_id"], recall_reason: "rights_breach" });
    const [audit] = await audits("expertise.version_recalled", v2.version_id);
    expect(audit).toMatchObject({ decision: "allow", capability_class: "B", payload: { subject: { expert_id: v1.expert_id }, reason: "rights_breach", impact_count: 2 } });
    expect(audit!.payload["anchor"]).toEqual(await anchorFor(v2, last));
    const entry = entryFor(await buildCatalog(readDeps(), T_A), v1.expert_id)!;
    expect(entry).toMatchObject({ version_id: v2.version_id, freshness: { recalled: true } });
    expect((await showVersion(readDeps(), T_A, v2.version_id)).state).toBe("recalled");
    expect((await showVersion(readDeps(), T_A, v1.version_id)).state).toBe("published");
  });

  it("en ELDRE versjon kan publiseres etter at en nyere er tilbakekalt, men planen, resultatet og publiseringsrevisjonen merker det", async () => {
    const older = await prepared(h, kit);
    const newer = candidate("low", { expert_id: older.expert_id, variant: "newer-then-recalled", previous_version_id: older.version_id }, { now: liveClock.now() });
    expect(await registerVersion(h.write, { tenant_id: T_A, draft: newer.draft, ...actorOf() })).toMatchObject({ ok: true });
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: newer.version_id, submission: newer.submission, ...actorOf() })).toMatchObject({ ok: true });
    expect(await publishVersion(kit.deps, publishRequest(newer.version_id))).toMatchObject({ ok: true, plan: { newer_recalled: [] } });
    await recall(newer.version_id);

    const request = { tenant_id: T_A, version_id: older.version_id, ...actorOf() };
    expect(await preparePublication(kit.deps, request)).toMatchObject({ ok: true, plan: { newer_recalled: [newer.version_id] } });
    expect(await publishVersion(kit.deps, publishRequest(older.version_id, { dry_run: true }))).toMatchObject({ ok: true, outcome: "would_publish", plan: { newer_recalled: [newer.version_id] } });
    expect(await publishVersion(kit.deps, publishRequest(older.version_id))).toMatchObject({ ok: true, outcome: "published", plan: { newer_recalled: [newer.version_id] } });
    const [audit] = await audits("expertise.version_published", older.version_id);
    // den tilbakekalte er ikke «publisert nå»: kun tilbakekallingsvarselet gjelder
    expect(audit!.payload).toMatchObject({ older_than_recalled: true, newer_recalled: [newer.version_id], older_than_published: false, newer_published: null });
    // og det er den eldre versjonen ruteren nå får (det er nettopp det eieren varsles om)
    expect(entryFor(await buildCatalog(readDeps(), T_A), older.expert_id)).toMatchObject({ version_id: older.version_id, freshness: { recalled: false } });
  });

  it("også når den tilbakekalte versjonen bare finnes i ankeret (alle rader slettet, den eldre registrert på nytt) varsles den", async () => {
    const older = await prepared(h, kit);
    const newer = candidate("low", { expert_id: older.expert_id, variant: "gone-with-its-rows", previous_version_id: older.version_id }, { now: liveClock.now() });
    expect(await registerVersion(h.write, { tenant_id: T_A, draft: newer.draft, ...actorOf() })).toMatchObject({ ok: true });
    await recall(newer.version_id);
    for (const table of ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions", "experts"]) {
      await tamper(h.db, `DELETE FROM ${table} WHERE tenant_id = $1 AND expert_id = $2`, [T_A, older.expert_id]);
    }
    expect(await registerVersion(h.write, { tenant_id: T_A, draft: older.draft, ...actorOf() })).toMatchObject({ ok: true });
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: older.version_id, submission: older.submission, ...actorOf() })).toMatchObject({ ok: true });
    expect(await preparePublication(kit.deps, { tenant_id: T_A, version_id: older.version_id, ...actorOf() })).toMatchObject({ ok: true, plan: { newer_recalled: [newer.version_id] } });
    // publiseringen leser ankrene på nytt under låsen: revisjonen merker det også
    expect(await publishVersion(kit.deps, publishRequest(older.version_id))).toMatchObject({ ok: true, outcome: "published", plan: { newer_recalled: [newer.version_id] } });
    const [audit] = await audits("expertise.version_published", older.version_id);
    expect(audit!.payload).toMatchObject({ older_than_recalled: true, newer_recalled: [newer.version_id], older_than_published: false, newer_published: null });
  });

  it("en ELDRE versjon enn den publiserte (ikke tilbakekalte) varsles og merkes; målestokken er versjonen ruteren bruker NÅ", async () => {
    const v1 = await prepared(h, kit);
    const register = async (variant: string): Promise<Registered> => {
      const c = candidate("low", { expert_id: v1.expert_id, variant, previous_version_id: v1.version_id }, { now: liveClock.now() });
      expect(await registerVersion(h.write, { tenant_id: T_A, draft: c.draft, ...actorOf() })).toMatchObject({ ok: true });
      expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: c.submission, ...actorOf() })).toMatchObject({ ok: true });
      return { ...c, expert_id: v1.expert_id };
    };
    const v2 = await register("second");
    const v3 = await register("third");
    const routed = async (): Promise<string | undefined> => entryFor(await buildCatalog(readDeps(), T_A), v1.expert_id)?.version_id;
    expect(await publishVersion(kit.deps, publishRequest(v3.version_id))).toMatchObject({ ok: true, plan: { newer_published: null, family: "business", professional_family: false } });

    const request = { tenant_id: T_A, version_id: v1.version_id, ...actorOf() };
    expect(await preparePublication(kit.deps, request)).toMatchObject({ ok: true, plan: { newer_published: v3.version_id, newer_recalled: [] } });
    expect(await publishVersion(kit.deps, publishRequest(v1.version_id, { dry_run: true }))).toMatchObject({ ok: true, outcome: "would_publish", plan: { newer_published: v3.version_id } });
    expect(await publishVersion(kit.deps, publishRequest(v1.version_id))).toMatchObject({ ok: true, outcome: "published", plan: { newer_published: v3.version_id } });
    const [older] = await audits("expertise.version_published", v1.version_id);
    expect(older!.payload).toMatchObject({ older_than_published: true, newer_published: v3.version_id, older_than_recalled: false, newer_recalled: [] });
    expect(await routed()).toBe(v1.version_id);

    // v2 er eldre enn den tidligere publiserte v3, men NYERE enn den ruteren bruker nå (v1): ingen advarsel
    expect(await publishVersion(kit.deps, publishRequest(v2.version_id))).toMatchObject({ ok: true, plan: { newer_published: null } });
    const [upgrade] = await audits("expertise.version_published", v2.version_id);
    expect(upgrade!.payload).toMatchObject({ older_than_published: false, newer_published: null });
    expect(await routed()).toBe(v2.version_id);
  });

  it("en tilbakekalt ELDRE versjon gir ingen advarsel når en nyere publiseres", async () => {
    const older = await published();
    await recall(older.version_id);
    const newer = candidate("low", { expert_id: older.expert_id, variant: "after-recalled-older", previous_version_id: older.version_id }, { now: liveClock.now() });
    expect(await registerVersion(h.write, { tenant_id: T_A, draft: newer.draft, ...actorOf() })).toMatchObject({ ok: true });
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: newer.version_id, submission: newer.submission, ...actorOf() })).toMatchObject({ ok: true });
    expect(await publishVersion(kit.deps, publishRequest(newer.version_id))).toMatchObject({ ok: true, plan: { newer_recalled: [] } });
    const [audit] = await audits("expertise.version_published", newer.version_id);
    expect(audit!.payload).toMatchObject({ older_than_recalled: false, newer_recalled: [] });
  });

  it("er idempotent: en ny tilbakekalling gir `already_recalled` uten nye rader", async () => {
    const c = await published();
    expect(await recall(c.version_id)).toMatchObject({ ok: true, outcome: "recalled" });
    const before = await transitions(c.expert_id);
    expect(await recall(c.version_id, { reason: "poisoned_source" })).toMatchObject({ ok: true, outcome: "already_recalled" });
    expect(await transitions(c.expert_id)).toEqual(before);
    expect(await rows("expert_recall_events", c.version_id)).toHaveLength(1);
  });

  it("kan tilbakekalle en upublisert og en tuklet versjon (stramming krever ingen integritet); etterpå er publisering umulig", async () => {
    const registered = await prepared(h, kit);
    expect(await recall(registered.version_id)).toMatchObject({ ok: true, outcome: "recalled" });
    expect(await publishVersion(kit.deps, publishRequest(registered.version_id))).toMatchObject({ ok: false, code: "version_recalled" });
    const bad = await published();
    await tamper(h.db, "UPDATE expert_claims SET statement_sha256 = repeat('0', 64) WHERE tenant_id = $1 AND version_id = $2", [T_A, bad.version_id]);
    expect(await recall(bad.version_id)).toMatchObject({ ok: true, outcome: "recalled" });
  });

  it("ugyldig grunn, ukjent versjon og ugyldig person nektes uten skriving", async () => {
    const c = await published();
    expect(await recall(c.version_id, { reason: "because" })).toMatchObject({ ok: false, code: "invalid_input", detail: "reason" });
    expect(await recall(`exv1_${"4".repeat(64)}`)).toMatchObject({ ok: false, code: "version_unknown" });
    expect(await rows("expert_recall_events", c.version_id)).toEqual([]);
  });
});

describe("revisjonsankrene: en skriver med slette-GUC-en kan ikke angre historikken", () => {
  const dropTransitions = (expertId: string, fromSeq: number): Promise<number> =>
    tamper(h.db, "DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND seq >= $3", [T_A, expertId, fromSeq]);

  it("fjernet tilbakekallingsrad: eksperten utelates fra katalogen, verify sier fra, og publisering nektes", async () => {
    const c = await published();
    await recall(c.version_id);
    const seq = Number((await transitions(c.expert_id)).at(-1)!["seq"]);
    expect(await dropTransitions(c.expert_id, seq)).toBe(1);
    const catalog = await buildCatalog(readDeps(), T_A);
    expect(entryFor(catalog, c.expert_id)).toBeUndefined();
    expect(droppedFor(catalog, c.expert_id)).toEqual(["chain_checkpoint"]);
    await expect(showVersion(readDeps(), T_A, c.version_id)).rejects.toMatchObject({ code: "chain_broken", detail: "checkpoint" });
    const verify = await verifyRegistry(readDeps(), T_A, { expert_id: c.expert_id });
    expect(verify.ok).toBe(false);
    expect(verify.experts[0]!.problems).toContain("chain_checkpoint_mismatch");
    expect(verify.experts[0]!.problems).toContain(`${c.version_id.slice(0, 17)}:recall_anchor_without_transition`);
    expect(await publishVersion(kit.deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "chain_broken" });
    expect(await check(c.version_id, "verified")).toMatchObject({ ok: false, code: "chain_broken" });
  });

  it("fjernet nyeste publisering: katalogen faller ALDRI tilbake til den eldre versjonen", async () => {
    const v1 = await published();
    await publishNext(v1, "newest");
    const seq = Number((await transitions(v1.expert_id)).find((t) => t["kind"] === "published" && t["version_id"] !== v1.version_id)!["seq"]);
    expect(await dropTransitions(v1.expert_id, seq)).toBe(1);
    const catalog = await buildCatalog(readDeps(), T_A);
    expect(entryFor(catalog, v1.expert_id)).toBeUndefined();
    expect(droppedFor(catalog, v1.expert_id)).toEqual(["chain_checkpoint"]);
  });

  it("en ERSTATTET rad på samme `seq` (kjeden er hel, men historikken er bygget om) oppdages av avtrykket i ankeret", async () => {
    const c = await published();
    await check(c.version_id, "verified");
    const seq = Number((await transitions(c.expert_id)).at(-1)!["seq"]);
    await dropTransitions(c.expert_id, seq);
    await asApp(h.db, T_A, (client) => insertFreshness(client, { tenant: T_A, expert_id: c.expert_id, version_id: c.version_id, space: "business" }, "failed"));
    expect((await transitions(c.expert_id)).map((t) => Number(t["seq"])).at(-1)).toBe(seq);
    expect(droppedFor(await buildCatalog(readDeps(), T_A), c.expert_id)).toEqual(["chain_checkpoint"]);
    await expect(showVersion(readDeps(), T_A, c.version_id)).rejects.toMatchObject({ code: "chain_broken", detail: "checkpoint" });
  });

  it("fjernet feilet kontroll: den gamle verifiseringen kommer ikke tilbake", async () => {
    const c = await published();
    await check(c.version_id, "verified");
    await check(c.version_id, "failed");
    const seq = Number((await transitions(c.expert_id)).at(-1)!["seq"]);
    await dropTransitions(c.expert_id, seq);
    expect(droppedFor(await buildCatalog(readDeps(), T_A), c.expert_id)).toEqual(["chain_checkpoint"]);
  });

  it("hele eksperten slettet og samme innhold registrert på nytt: versjonen er fortsatt tilbakekalt", async () => {
    const c = await published();
    await recall(c.version_id);
    for (const table of ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions", "experts"]) {
      await tamper(h.db, `DELETE FROM ${table} WHERE tenant_id = $1 AND expert_id = $2`, [T_A, c.expert_id]);
    }
    const again = await registerVersion(h.write, { tenant_id: T_A, draft: c.draft, ...actorOf() });
    expect(again).toMatchObject({ ok: true });
    expect((await showVersion(readDeps(), T_A, c.version_id)).state).toBe("recalled");
    expect(await publishVersion(kit.deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "version_recalled" });
    expect(await recall(c.version_id)).toMatchObject({ ok: true, outcome: "already_recalled" });
    // verken nye dossierer eller nye kontroller tas imot for en versjon som bare ankeret sier er tilbakekalt
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: c.submission, ...actorOf() })).toMatchObject({ ok: false, code: "version_recalled" });
    expect(await check(c.version_id, "verified")).toMatchObject({ ok: false, code: "version_recalled" });
    // og en `published`-rad skrevet utenom porten vinner ikke over ankeret: katalogen merker versjonen som tilbakekalt
    await publishViaGate(h.db, { tenant: T_A, expert_id: c.expert_id, version_id: c.version_id, space: "business" });
    expect(entryFor(await buildCatalog(readDeps(), T_A), c.expert_id)).toMatchObject({ version_id: c.version_id, freshness: { recalled: true } });
  });

  // REGRESJON (fiks-runde 1): ekspert-id-er som skanneren regnet som en del av en hemmelighet når de sto ved siden av avtrykkene i revisjonsraden (id-en, versjonen og sjekkpunktet ble lagret som [REDACTED])
  it.each(["sk-law", "law-bearer", "sk-pricing", "ya29.law", "glpat-law", "enr_law"])("%s: ankeret leses tilbake, så tilbakekallingen og sjekkpunktet holder selv når radene slettes og innholdet registreres på nytt", async (expert_id) => {
    const c = await published("low", { expert_id });
    const [publishedAudit] = await audits("expertise.version_published", c.version_id);
    expect(publishedAudit!.payload["anchor"]).toEqual(await anchorFor(c, (await transitions(expert_id)).find((t) => t["kind"] === "published")!));
    expect(await recall(c.version_id)).not.toHaveProperty("anchor_unverified");
    const [recalledAudit] = await audits("expertise.version_recalled", c.version_id);
    expect(recalledAudit!.payload["anchor"]).toEqual(await anchorFor(c, (await transitions(expert_id)).at(-1)!));
    // tilbakekallingsraden fjernes: sjekkpunktet og ankeret sier fra
    await dropTransitions(expert_id, Number((await transitions(expert_id)).at(-1)!["seq"]));
    expect(droppedFor(await buildCatalog(readDeps(), T_A), expert_id)).toEqual(["chain_checkpoint"]);
    expect((await verifyRegistry(readDeps(), T_A, { expert_id })).experts[0]!.problems).toContain(`${c.version_id.slice(0, 17)}:recall_anchor_without_transition`);
    // ALT om eksperten slettes og samme innhold registreres på nytt: fortsatt tilbakekalt, og aldri publiserbar
    for (const table of ["expert_version_transitions", "expert_usage_events", "expert_recall_events", "expert_evals", "expert_claims", "expert_sources", "expert_versions", "experts"]) {
      await tamper(h.db, `DELETE FROM ${table} WHERE tenant_id = $1 AND expert_id = $2`, [T_A, expert_id]);
    }
    expect(await registerVersion(h.write, { tenant_id: T_A, draft: c.draft, ...actorOf() })).toMatchObject({ ok: true });
    expect((await showVersion(readDeps(), T_A, c.version_id)).state).toBe("recalled");
    expect(await publishVersion(kit.deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "version_recalled" });
  });

  it("sjekkpunktet kontrolleres igjen UNDER ekspertlåsen: en overgang fjernet mens kontrollen venter, stopper den", async () => {
    const c = await published();
    await check(c.version_id, "verified");
    const dropNewest = async (client: pg.PoolClient): Promise<void> => {
      await client.query("SET LOCAL jarvis.erasure_in_progress = 'true'");
      const r = await client.query("DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND seq = (SELECT max(seq) FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2)", [T_A, c.expert_id]);
      expect(r.rowCount).toBe(1);
    };
    const raced = await commitWhileWaiting(h, c.expert_id, dropNewest, () => check(c.version_id, "failed"));
    expect(raced.waited).toBe(true);
    expect(raced.result).toMatchObject({ ok: false, code: "chain_broken" });
    expect((await transitions(c.expert_id)).map((t) => t["kind"])).toEqual(["registered", "published"]);
  });

  it("en publisering som committes mellom lesingen av ankrene og kjeden gir ikke falskt avvik (ankrene leses først)", async () => {
    const c = await published();
    let raced = false;
    const racingPool = {
      connect: async () => {
        const client = await h.db.appPool.connect();
        return new Proxy(client, {
          get(target, property) {
            if (property !== "query") {
              const value = Reflect.get(target, property) as unknown;
              return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            }
            return async (...args: unknown[]) => {
              const result = await (target.query as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              if (!raced && typeof args[0] === "string" && args[0].includes("FROM audit_events")) {
                raced = true;
                await check(c.version_id, "verified");
              }
              return result;
            };
          }
        });
      }
    } as unknown as pg.Pool;
    expect((await showVersion({ pool: racingPool, clock: liveClock }, T_A, c.version_id)).state).toBe("published");
    expect(raced).toBe(true);
  });
});

describe("revisjonsankeret leses tilbake i samme transaksjon (fail-closed mot en framtidig skannerregel)", () => {
  /** En test-trigger som ødelegger ankeret i revisjonsraden, slik en ny redigeringsregel ville gjort. */
  async function withMangledAnchor<T>(run: () => Promise<T>): Promise<T> {
    await h.db.adminPool.query(`CREATE FUNCTION test_mangle_anchor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.payload ? 'anchor' THEN NEW.payload := jsonb_set(NEW.payload, '{anchor}', '"[REDACTED:test]"'::jsonb); END IF; RETURN NEW; END $$`);
    await h.db.adminPool.query("CREATE TRIGGER test_mangle_anchor BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_mangle_anchor()");
    try {
      return await run();
    } finally {
      await h.db.adminPool.query("DROP TRIGGER test_mangle_anchor ON audit_events");
      await h.db.adminPool.query("DROP FUNCTION test_mangle_anchor()");
    }
  }

  it("publisering rulles tilbake med `anchor_unverified` og den forbrukte godkjenningen meldes som brent", async () => {
    const c = await prepared(h, kit);
    const result = await withMangledAnchor(() => publishVersion(kit.deps, publishRequest(c.version_id)));
    expect(result).toMatchObject({ ok: false, code: "anchor_unverified" });
    expect((await transitions(c.expert_id)).map((t) => t["kind"])).toEqual(["registered"]);
    expect(await audits("expertise.version_published", c.version_id)).toEqual([]);
    expect(await audits("expertise.approval_burned", c.version_id)).toEqual([expect.objectContaining({ decision: "deny", capability_class: "D", payload: { version_id: c.version_id, code: "anchor_unverified" } })]);
    // uten ødeleggelsen går den gjennom (en ny godkjenning)
    expect(await publishVersion(kit.deps, publishRequest(c.version_id))).toMatchObject({ ok: true });
  });

  it("`verified` (gjør ferskere) rulles tilbake; `failed` og `source_changed` (strammer) gjelder likevel og varsles", async () => {
    const c = await published();
    expect(await withMangledAnchor(() => check(c.version_id, "verified"))).toMatchObject({ ok: false, code: "anchor_unverified" });
    expect((await transitions(c.expert_id)).filter((t) => t["kind"] === "freshness_checked")).toEqual([]);
    expect(await audits("expertise.freshness_recorded", c.version_id)).toEqual([]);
    for (const outcome of ["failed", "source_changed"]) {
      expect(await withMangledAnchor(() => check(c.version_id, outcome)), outcome).toMatchObject({ ok: true, outcome: "recorded", anchor_unverified: true });
    }
    expect((await transitions(c.expert_id)).filter((t) => t["kind"] === "freshness_checked").map((t) => t["freshness_outcome"])).toEqual(["failed", "source_changed"]);
    const warnings = await audits("expertise.anchor_unverified", c.version_id);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ decision: "deny", payload: { version_id: c.version_id } });
  });

  it("tilbakekalling avbrytes ALDRI: den gjelder, og svaret og revisjonen sier at sjekkpunktet mangler", async () => {
    const c = await published();
    expect(await withMangledAnchor(() => recall(c.version_id))).toMatchObject({ ok: true, outcome: "recalled", anchor_unverified: true });
    expect((await showVersion(readDeps(), T_A, c.version_id)).state).toBe("recalled");
    expect(await audits("expertise.anchor_unverified", c.version_id)).toHaveLength(1);
  });
});

describe("bruksregisteret (for EX1)", () => {
  const event = (c: Registered, over: Record<string, unknown> = {}) => ({
    event_id: uid("e"), expert_id: c.expert_id, version_id: c.version_id, kind: "tool_action", action_class: "D", binding: true, risk_class: "high", company_ref: null, at: "2026-11-26T10:00:00.000Z", audit_ref: "audit-77", ...over
  });
  const record = (e: unknown) => recordUsageEvent(deps(), { tenant_id: T_A, event: e, ...actorOf() });

  it("validerer med bibliotekets skjema, krever audit_ref, er idempotent og ikke-overskrivbar", async () => {
    const c = await published();
    const e = event(c);
    expect(await record(e)).toMatchObject({ ok: true, outcome: "recorded", event_id: e.event_id });
    const [row] = await rows("expert_usage_events", c.version_id);
    expect(row).toMatchObject({ kind: "tool_action", action_class: "D", binding: true, occurred_at: "2026-11-26T10:00:00.000Z", audit_ref: "audit-77", actor_ref: `user:${P_A}` });
    expect(await record(e)).toMatchObject({ ok: true, outcome: "already_recorded" });
    expect(await record({ ...e, binding: false })).toMatchObject({ ok: false, code: "idempotency_conflict" });
    const withoutRef: Record<string, unknown> = event(c);
    delete withoutRef["audit_ref"];
    expect(await record(withoutRef)).toMatchObject({ ok: false, code: "invalid_input", detail: "usage_event" });
    expect(await record(event(c, { kind: "output" }))).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await record(event(c, { extra: 1 }))).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await record(event(c, { expert_id: "someone-else" }))).toMatchObject({ ok: false, code: "invalid_input", detail: "expert_id" });
    expect(await record(event(c, { version_id: `exv1_${"5".repeat(64)}` }))).toMatchObject({ ok: false, code: "version_unknown" });
    expect(await rows("expert_usage_events", c.version_id)).toHaveLength(1);
  });

  it("bruk etter tilbakekalling kan fortsatt registreres (konsekvensanalysen trenger den)", async () => {
    const c = await published();
    await recall(c.version_id);
    expect(await record(event(c))).toMatchObject({ ok: true, outcome: "recorded" });
  });
});

describe("previewRoute: tørrvalg uten pakketekst", () => {
  const task = (domain: string, risk: "low" | "medium" | "high") => ({ task_id: "preview-1", domains: [domain], jurisdictions: [], risk_class: risk });
  const preview = (domain: string, risk: "low" | "medium" | "high" = "low") => previewRoute(readDeps(), { tenant_id: T_A, person_id: P_A, task: task(domain, risk), output_scope: "private" });

  it("velger den publiserte versjonen; høy risiko først etter `verified`; tilbakekalt avvises uten reserve", async () => {
    const low = await published("low", { domain: "pricing" });
    const chosen = await preview("pricing");
    expect(chosen.selected.map((s) => s.version_id)).toContain(low.version_id);
    expect(JSON.stringify(chosen)).not.toContain("value delivered");

    const high = await published("high", { domain: "cyber_security", jurisdictions: ["NO"] });
    const highPreview = () => previewRoute(readDeps(), { tenant_id: T_A, person_id: P_A, task: { task_id: "preview-2", domains: ["cyber_security"], jurisdictions: ["NO"], risk_class: "high" }, output_scope: "private" });
    const before = await highPreview();
    expect(before.selected).toEqual([]);
    // LB8: publisering verifiserer ikke ferskheten; høy risiko blokkeres til en revidert kontroll
    expect(before.rejected.find((r) => r.version_id === high.version_id)?.codes).toEqual(["freshness_blocked"]);
    await check(high.version_id, "verified");
    expect((await highPreview()).selected.map((s) => s.version_id)).toContain(high.version_id);

    await recall(low.version_id);
    const after = await preview("pricing");
    expect(after.selected.map((s) => s.expert_id)).not.toContain(low.expert_id);
    expect(after.rejected.find((r) => r.version_id === low.version_id)?.codes).toContain("recalled");
  });

  it("en ugyldig oppgave nektes av ruteren (lukket), og en ukjent tenant gir et tomt valg", async () => {
    const bad = await previewRoute(readDeps(), { tenant_id: T_A, person_id: P_A, task: { task_id: "x", domains: ["pricing"], jurisdictions: [], risk_class: "extreme" }, output_scope: "private" });
    expect(bad.selected).toEqual([]);
    expect(bad.refusal).not.toBeNull();
    const empty = await previewRoute(readDeps(), { tenant_id: "tenant-unknown", person_id: P_A, task: task("pricing", "low"), output_scope: "private" });
    expect(empty.selected).toEqual([]);
  });
});
