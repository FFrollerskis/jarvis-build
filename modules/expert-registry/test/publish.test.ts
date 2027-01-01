import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { anchorRecord } from "../src/anchors.ts";
import { registerEvalDossier } from "../src/evals.ts";
import { newerPublishedVersion, newerRecalledVersions, preparePublication, publishVersion } from "../src/publish.ts";
import { buildCatalog, showVersion } from "../src/reader.ts";
import { candidate, contentFor } from "./support/evidence.ts";
import { asApp, envelopeDigestOf, insertRecall, insertRecalled, tamper, uid } from "./support/seed.ts";
import { T_A, actorOf, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { CONSTITUTION_DIGEST, approvalOf, commitWhileWaiting, createKit, prepared, publishRequest, type Kit, type Registered } from "./support/publish-kit.ts";

/**
 * WP-EX0b del b, punkt 7: `publishVersion` i FAST rekkefølge, hver nekt med egen kode og revisjon. (i) konstitusjon, (ii) lagret tekst re-verifiseres, (iii) `evaluatePublication`, (iv) eval-port med registerets suite-kjede, (v) fagpersonregelen,
 * (vi) autoritetsporten, (vii) forbruk + `published` + suite-kjede + revisjon i én transaksjon. Ekte Postgres (jarvis_app) og ekte tjenester; portene er fakes som husker rekkefølgen (ekte adaptere testes i apps/api).
 */
let h: Harness;
let kit: Kit;

beforeAll(async () => {
  h = await startHarness("ex0b-publish");
}, 180_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(() => {
  kit = createKit(h);
});

const transitions = async (expertId: string, kind = "published"): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query("SELECT * FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND kind = $3 ORDER BY seq", [T_A, expertId, kind])).rows;
const accepted = async (expertId: string): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query("SELECT * FROM expert_evals WHERE tenant_id = $1 AND expert_id = $2 AND row_kind = 'suite_accepted' ORDER BY suite_id, created_at", [T_A, expertId])).rows;
const audits = async (type: string): Promise<Array<{ decision: string; reason: string | null; payload: Record<string, unknown>; capability_class: string }>> =>
  (await h.db.adminPool.query("SELECT decision, reason, payload, capability_class FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [T_A, type])).rows;
const approvals = async (nonce: string): Promise<number> => (await h.db.adminPool.query("SELECT 1 FROM approvals WHERE nonce = $1", [nonce])).rowCount ?? 0;

const publish = (c: Registered, over: Parameters<typeof publishRequest>[1] = {}) => publishVersion(kit.deps, publishRequest(c.version_id, over));

const nothingPublished = async (c: Registered): Promise<void> => {
  expect(await transitions(c.expert_id)).toEqual([]);
  expect(await accepted(c.expert_id)).toEqual([]);
};

/** Et nekt: kode og detalj, ingen `published`-rad, og en revisjonsrad med samme lukkede kode. */
async function refused(c: Registered, code: string, detail?: string | null, over: Parameters<typeof publishRequest>[1] = {}): Promise<void> {
  const before = (await audits("expertise.publish_denied")).length;
  const r = await publish(c, over);
  expect(r.ok, JSON.stringify(r)).toBe(false);
  if (!r.ok) {
    expect(r.code).toBe(code);
    if (detail !== undefined) expect(r.detail).toBe(detail);
  }
  const rows = await audits("expertise.publish_denied");
  expect(rows).toHaveLength(before + 1);
  expect(rows.at(-1)).toMatchObject({ decision: "deny", reason: code, capability_class: "D", payload: { code } });
}

describe("den lykkelige veien", () => {
  it("publiserer med bevis på raden, suite-kjeden og revisjonen i samme transaksjon; katalogen får den", async () => {
    const c = await prepared(h, kit);
    const approval = approvalOf();
    const r = await publish(c, { approval });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.outcome).toBe("published");
    expect(kit.log).toEqual(["constitution", "authority"]);
    const [row] = await transitions(c.expert_id);
    expect(row).toBeDefined();
    const dossier = (await h.db.adminPool.query("SELECT envelope_digest FROM expert_evals WHERE tenant_id = $1 AND version_id = $2 AND row_kind = 'dossier'", [T_A, c.version_id])).rows[0] as { envelope_digest: string };
    // forespørselen autoriteten fikk, bindes til NØYAKTIG denne versjonen, scopet, dossieret og konstitusjonen
    expect(kit.requests).toEqual([{ tenant_id: T_A, expert_id: c.expert_id, version_id: c.version_id, target_scope: "global", dossier_digest: dossier.envelope_digest, constitution_version: 3, constitution_digest: kit.constitution.digest }]);
    expect(row).toMatchObject({
      version_id: c.version_id, approval_nonce: approval.nonce, request_digest: kit.authority.requestDigest(kit.requests[0]!), approver_device_id: "device-1", policy_version: 7,
      dossier_digest: dossier.envelope_digest, constitution_version: 3, constitution_digest: kit.constitution.digest, target_scope: "global"
    });
    const links = await accepted(c.expert_id);
    expect(links.map((l) => l["suite_id"])).toEqual(["suite-coverage", "suite-injection", "suite-scope"]);
    for (const link of links) expect(link).toMatchObject({ version_id: c.version_id, suite_version: 1, gate_ok: null, gate_codes: [] });
    const [audit] = (await audits("expertise.version_published")).filter((a) => a.payload["version_id"] === c.version_id);
    expect(audit).toMatchObject({
      decision: "allow", capability_class: "D",
      payload: { subject: { expert_id: c.expert_id }, version_id: c.version_id, older_than_recalled: false, newer_recalled: [], older_than_published: false, newer_published: null, target_scope: "global", dossier_digest: dossier.envelope_digest, constitution_version: 3, policy_version: 7 }
    });
    const genesis = (await h.db.adminPool.query("SELECT entry_hash FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND seq = 1", [T_A, c.expert_id])).rows[0] as { entry_hash: string };
    expect(audit!.payload["anchor"]).toEqual(anchorRecord({ expert_id: c.expert_id, version_id: c.version_id, seq: String(row!["seq"]), entry_hash: row!["entry_hash"] as string, genesis_hash: genesis.entry_hash }));
    expect((await showVersion(h.read, T_A, c.version_id)).state).toBe("published");
    const catalog = await buildCatalog(h.read, T_A);
    expect(catalog.entries.find((e) => e.expert_id === c.expert_id)).toMatchObject({ version_id: c.version_id, published: true });
  });

  it("samme godkjenning en gang til er `nonce_already_used`; en ny godkjenning er `already_published` og brennes ikke", async () => {
    const c = await prepared(h, kit);
    const approval = approvalOf();
    expect((await publish(c, { approval })).ok).toBe(true);
    kit.log.length = 0;
    await refused(c, "authority_denied", "nonce_already_used", { approval });
    const fresh = approvalOf();
    await refused(c, "already_published", null, { approval: fresh });
    expect(kit.log).toEqual(["constitution", "constitution"]);
    expect(await approvals(fresh.nonce)).toBe(0);
    expect(await transitions(c.expert_id)).toHaveLength(1);
  });

  it("preparePublication gir samme forespørsel som publiseringen bruker, uten å kalle autoriteten og uten å skrive noe", async () => {
    const c = await prepared(h, kit);
    const p = await preparePublication(kit.deps, { tenant_id: T_A, version_id: c.version_id, ...actorOf() });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(c);
    const r = await publish(c);
    expect(r.ok).toBe(true);
    if (p.ok) expect(kit.requests[0]).toEqual(p.publication);
  });

  it("dry run kjører (i)-(v) og stopper før autoriteten", async () => {
    const c = await prepared(h, kit);
    const r = await publishVersion(kit.deps, publishRequest(c.version_id, { dry_run: true }));
    expect(r).toMatchObject({ ok: true, outcome: "would_publish" });
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(c);
  });
});

describe("(i) konstitusjonen verifiseres FERSKT i hvert kall", () => {
  it("ikke verifisert = `constitution_not_verified`, og ingenting annet skjer", async () => {
    const c = await prepared(h, kit);
    kit.constitution.ok = false;
    await refused(c, "constitution_not_verified");
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(c);
  });

  it("verifisert en gang gjelder ikke neste kall (aldri cachet oppstartsstatus)", async () => {
    const c1 = await prepared(h, kit);
    const c2 = await prepared(h, kit);
    expect((await publish(c1)).ok).toBe(true);
    kit.constitution.ok = false;
    await refused(c2, "constitution_not_verified");
    expect(kit.log.filter((x) => x === "constitution")).toHaveLength(2);
  });

  it("en port som kaster er også et nekt (lukket), aldri en publisering", async () => {
    const c = await prepared(h, kit);
    const deps = { ...kit.deps, constitution: { verify: async (): Promise<never> => { throw new Error("boom"); } } };
    const r = await publishVersion(deps, publishRequest(c.version_id));
    expect(r).toMatchObject({ ok: false, code: "constitution_not_verified" });
    await nothingPublished(c);
  });
});

describe("(ii) den lagrede teksten lastes og re-verifiseres", () => {
  it("ukjent versjon, tilbakekalt versjon og tuklet tekst nektes før noe annet", async () => {
    const c = await prepared(h, kit);
    await refused({ ...c, version_id: `exv1_${"1".repeat(64)}` }, "version_unknown");
    const recalled = await prepared(h, kit);
    await asApp(h.db, T_A, async (client) => {
      const ref = { tenant: T_A, expert_id: recalled.expert_id, version_id: recalled.version_id, space: "business" as const };
      await insertRecalled(client, ref, await insertRecall(client, ref));
    });
    await refused(recalled, "version_recalled");
    const tampered = await prepared(h, kit);
    // databasens egen CHECK binder teksten til versjons-ID-en, så tuklingen gjøres på en projeksjonsrad (leseren sammenligner den med teksten)
    expect(await tamper(h.db, "UPDATE expert_claims SET statement_sha256 = repeat('0', 64) WHERE tenant_id = $1 AND version_id = $2", [T_A, tampered.version_id])).toBeGreaterThan(0);
    await refused(tampered, "integrity_failed");
    expect(kit.log.filter((x) => x === "authority")).toEqual([]);
  });
});

describe("(iii) publiseringsporten for målscopet", () => {
  it("en pakke som ikke er berettiget til sitt scope nektes med regelen (`publication_rejected`)", async () => {
    // global pakke med en lisensiert kilde (videredeling kun innen selskapet)
    const c = await prepared(h, kit, "low", { licensed: true });
    await refused(c, "publication_rejected");
    const audit = (await audits("expertise.publish_denied")).at(-1)!;
    expect(audit.payload["rules"]).toContain("restricted_redistribution");
    expect(audit.payload["violation_count"]).toBeGreaterThan(0);
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(c);
    // svaret til kalleren er uendret for dette avslaget: regelnavnene står i revisjonen, ikke i svaret
    expect(await publishVersion(kit.deps, publishRequest(c.version_id))).not.toHaveProperty("rules");
  });

  it("målscopet er pakkens eget: et annet scope nektes (`target_scope_mismatch`)", async () => {
    const c = await prepared(h, kit);
    for (const target of ["company", "private", "empire", "nonsense"]) await refused(c, "target_scope_mismatch", null, { target_scope: target });
    const r = await publish(c, { target_scope: "global" });
    expect(r.ok).toBe(true);
  });
});

describe("(iv) eval-porten med registerets egen kjede og nå-tid", () => {
  it("uten dossier: `dossier_missing`", async () => {
    const c = await prepared(h, kit, "low", {}, {}, {}, false);
    await refused(c, "dossier_missing");
  });

  it("det NYESTE dossieret gjelder: en ny, feilende evaluering kan ikke dekkes av en eldre godkjent", async () => {
    const c = await prepared(h, kit);
    const failing = { ...c.submission, dossier: { ...c.submission.dossier, suites: c.submission.dossier.suites.map((s) => ({ ...s, result: s.result === null ? null : { ...s.result, results: s.result.results.map((x) => ({ ...x, score: 0 })) } })) } };
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: failing, ...actorOf() })).toMatchObject({ ok: true, plan: { gate_ok: false } });
    await refused(c, "eval_gate_failed", "suite_failed");
    await nothingPublished(c);
  });

  it("porten vurderes på nytt NÅ: et menneskelig review som er for gammelt ved publisering nektes", async () => {
    const c = await prepared(h, kit, "high", { domain: "cyber_security" });
    const later = createKit(h, { now: () => new Date(kit.deps.clock.now().getTime() + 200 * 86_400_000) });
    const r = await publishVersion(later.deps, publishRequest(c.version_id));
    expect(r).toMatchObject({ ok: false, code: "eval_gate_failed", detail: "human_review_stale" });
    expect(later.log).toEqual(["constitution"]);
    expect((await publish(c)).ok).toBe(true);
  });

  it("kjeden håndheves på nytt ved publisering: et dossier registrert FØR forrige publisering med annet innhold nektes", async () => {
    const c1 = await prepared(h, kit);
    const c2 = candidate("low", { expert_id: c1.expert_id, variant: "second", previous_version_id: c1.version_id }, { now: kit.deps.clock.now() }, { version: 1 });
    await registerOk(h, T_A, c2.draft);
    const other = { ...c2.submission, task_content: contentFor(c2.definitions, "v2") };
    // ingen kjede ennå: registreringen går bra
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: other, ...actorOf() })).toMatchObject({ ok: true, plan: { gate_ok: true } });
    expect((await publish(c1)).ok).toBe(true);
    kit.log.length = 0;
    expect(await publishVersion(kit.deps, publishRequest(c2.version_id))).toMatchObject({ ok: false, code: "suite_content_changed" });
    expect(kit.log).toEqual(["constitution"]);
    // et dossier med det godkjente innholdet går bra, og kjeden rykker frem med den nye versjonen
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: c2.submission, ...actorOf() })).toMatchObject({ ok: true });
    expect((await publish(c2 as Registered)).ok).toBe(true);
    expect((await accepted(c1.expert_id)).map((l) => l["version_id"]).filter((v) => v === c2.version_id)).toHaveLength(3);
  });

  it("endret innhold under samme suite-versjon etter en publisering nektes (kjeden), og en ny suite-versjon går bra", async () => {
    const c1 = await prepared(h, kit);
    expect((await publish(c1)).ok).toBe(true);
    const c2 = candidate("low", { expert_id: c1.expert_id, variant: "third", previous_version_id: c1.version_id }, { now: kit.deps.clock.now() });
    await registerOk(h, T_A, c2.draft);
    const changed = { ...c2.submission, task_content: contentFor(c2.definitions, "v2") };
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: changed, ...actorOf() })).toMatchObject({ ok: false, code: "suite_content_changed" });
  });

  it("medlemskap og modellkatalog sjekkes på nytt ved publisering", async () => {
    const c = await prepared(h, kit);
    const strict = { ...kit.deps, models: { isRegistered: () => false } };
    expect(await publishVersion(strict, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "model_unregistered" });
    const noMember = { ...kit.deps, scopes: { resolve: async () => ({ ok: false as const, code: "scope_unresolvable" as const }), routerCallerFor: h.scopes.routerCallerFor.bind(h.scopes) } };
    expect(await publishVersion(noMember, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "ref_unresolvable" });
    await nothingPublished(c);
  });
});

describe("(v) fagpersonregelen", () => {
  it("høy risiko + jus med `reviewer_kind = human` gir `professional_review_required`; med fagperson publiseres den", async () => {
    const human = await prepared(h, kit, "high", { domain: "contract_law", jurisdictions: ["NO"] }, { reviewer_kind: "human" });
    await refused(human, "professional_review_required", "initial");
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(human);
    const pro = await prepared(h, kit, "high", { domain: "tax", jurisdictions: ["NO"] });
    expect((await publish(pro)).ok).toBe(true);
  });

  it("en fagperson må være `professional:`-pseudonym (ikke et `user:`-medlem som kaller seg fagperson)", async () => {
    const c = await prepared(h, kit, "high", { domain: "medicine" }, { reviewer_ref: "user:person-a", author_refs: ["professional:author-9"] });
    await refused(c, "professional_review_required", "initial");
  });

  it("den NYESTE gjennomgangen må også være av en fagperson", async () => {
    const definitions = candidate("high").definitions;
    const c = await prepared(h, kit, "high", { domain: "law" }, {}, {}, false);
    const base = candidate("high", { expert_id: c.expert_id, variant: c.expert_id, domain: "law" }, { now: kit.deps.clock.now() });
    expect(base.version_id).toBe(c.version_id);
    expect(definitions).toHaveLength(4);
    const now = kit.deps.clock.now().getTime();
    const dossier = {
      ...base.submission.dossier,
      human_reviews: [
        ...base.submission.dossier.human_reviews,
        { review_id: "r-002", reviewer_ref: "user:person-a", reviewer_kind: "human" as const, reviewed_at: new Date(now - 3_600_000).toISOString(), outcome: "approved" as const, sampled_items: 3, scope: "periodic" as const }
      ],
      builder: { ...base.submission.dossier.builder, human_author_refs: ["professional:author-9"] }
    };
    const reg = await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: { ...base.submission, dossier }, ...actorOf() });
    expect(reg).toMatchObject({ ok: true, plan: { gate_ok: true } });
    await refused(c, "professional_review_required", "newest");
  });

  it("et høyrisiko-domene utenfor katalogen nektes (`domain_unclassified`); lav risiko påvirkes ikke", async () => {
    const unknown = await prepared(h, kit, "high", { domain: "astrology" });
    await refused(unknown, "domain_unclassified");
    const low = await prepared(h, kit, "low", { domain: "astrology" });
    expect((await publish(low)).ok).toBe(true);
    const proto = await prepared(h, kit, "high", { domain: "constructor" });
    await refused(proto, "domain_unclassified");
  });
});

describe("(vi) autoritetsporten", () => {
  it("nekter porten, skrives ingenting; portens kode går videre som lukket detalj", async () => {
    const c = await prepared(h, kit);
    kit.authority.deny = "approval_expired";
    await refused(c, "authority_denied", "approval_expired");
    kit.authority.deny = "Not A Code <script>";
    await refused(c, "authority_denied", "invalid");
    await nothingPublished(c);
  });

  it("en port som kaster er et nekt, aldri en publisering", async () => {
    const c = await prepared(h, kit);
    const deps = { ...kit.deps, authority: { authorize: async (): Promise<never> => { throw new Error("boom"); } } };
    expect(await publishVersion(deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "authority_denied", detail: "error" });
    await nothingPublished(c);
  });

  it("en engangs-ID som databasen ikke kan lagre (starter med tegn utenfor bokstav/tall) nektes FØR autoriteten, så godkjenningen ikke brennes", async () => {
    const c = await prepared(h, kit);
    const approval = approvalOf("_abcdefghijklmnop123");
    await refused(c, "approval_nonce_unsupported", null, { approval });
    expect(kit.log).toEqual(["constitution"]);
    expect(await approvals(approval.nonce)).toBe(0);
    const device = approvalOf("abcdefghijklmnop123", "-bad device");
    await refused(c, "approval_nonce_unsupported", "device", { approval: device });
  });
});

describe("(vii) skrivingen", () => {
  it("publiseringssperren i databasen er siste skanse: uten en forbrukt godkjenningsrad skrives ingenting", async () => {
    const c = await prepared(h, kit);
    kit.authority.approvalRow = false;
    await refused(c, "approval_missing");
    await nothingPublished(c);
    // alt i transaksjonen rulles tilbake: heller ingen allow-revisjon
    expect((await audits("expertise.version_published")).filter((a) => a.payload["version_id"] === c.version_id)).toEqual([]);
  });

  it("feiler skrivingen etter forbruket, er godkjenningen brent: samme godkjenning avvises (dokumentert)", async () => {
    const c = await prepared(h, kit);
    const approval = approvalOf();
    // simuler en samtidig ny evaluering etter at autoriteten har svart: skrivingen må oppdage at det nyeste dossieret er byttet
    const deps = {
      ...kit.deps,
      authority: {
        authorize: async (request: Parameters<typeof kit.deps.authority.authorize>[0], a: unknown) => {
          const result = await kit.deps.authority.authorize(request, a);
          await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c.version_id, submission: { ...c.submission, task_content: contentFor(c.definitions, "v9") }, ...actorOf() });
          return result;
        }
      }
    };
    expect(await publishVersion(deps, publishRequest(c.version_id, { approval }))).toMatchObject({ ok: false, code: "concurrent_write", detail: "dossier" });
    await nothingPublished(c);
    expect(await approvals(approval.nonce)).toBe(1);
    // en egen revisjonsrad sier at godkjenningen er brent og at en ny må signeres
    const burned = (await audits("expertise.approval_burned")).filter((a) => a.payload["version_id"] === c.version_id);
    expect(burned).toEqual([expect.objectContaining({ decision: "deny", reason: "concurrent_write", capability_class: "D", payload: { version_id: c.version_id, code: "concurrent_write" } })]);
  });

  it("en nektet publisering som IKKE har forbrukt noe, sier ikke at en godkjenning er brent", async () => {
    const c = await prepared(h, kit);
    kit.authority.deny = "approval_expired";
    await refused(c, "authority_denied", "approval_expired");
    expect((await audits("expertise.approval_burned")).filter((a) => a.payload["version_id"] === c.version_id)).toEqual([]);
  });

  it("en tilbakekalling som committes mens publiseringen venter på ekspertlåsen, vinner (`version_recalled`)", async () => {
    const c = await prepared(h, kit);
    const ref = { tenant: T_A, expert_id: c.expert_id, version_id: c.version_id, space: "business" as const };
    const { result, waited } = await commitWhileWaiting(h, c.expert_id, async (client) => insertRecalled(client, ref, await insertRecall(client, ref, { key: uid("k") })), () => publish(c));
    expect(waited).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "version_recalled" });
    await nothingPublished(c);
  });

  it("en fjernet rad i historikken som oppdages ETTER at autoriteten har svart stopper skrivingen (`chain_broken`/checkpoint)", async () => {
    const c1 = await prepared(h, kit);
    const c2 = candidate("low", { expert_id: c1.expert_id, variant: "after-tamper", previous_version_id: c1.version_id }, { now: kit.deps.clock.now() });
    await registerOk(h, T_A, c2.draft);
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: c2.submission, ...actorOf() })).toMatchObject({ ok: true });
    expect((await publish(c1)).ok).toBe(true);
    const deps = {
      ...kit.deps,
      authority: {
        authorize: async (request: Parameters<typeof kit.deps.authority.authorize>[0], a: unknown) => {
          const result = await kit.deps.authority.authorize(request, a);
          // den SISTE raden (publiseringen av forrige versjon) fjernes: kjeden som er igjen er hel, men revisjonsankeret finnes
          expect(await tamper(h.db, "DELETE FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 AND kind = 'published'", [T_A, c1.expert_id])).toBe(1);
          return result;
        }
      }
    };
    expect(await publishVersion(deps, publishRequest(c2.version_id))).toMatchObject({ ok: false, code: "chain_broken", detail: "checkpoint" });
    expect(await transitions(c1.expert_id)).toEqual([]);
  });

  it("en endret rad i historikken som oppdages ETTER at autoriteten har svart stopper skrivingen (`chain_broken`)", async () => {
    const c = await prepared(h, kit);
    const deps = {
      ...kit.deps,
      authority: {
        authorize: async (request: Parameters<typeof kit.deps.authority.authorize>[0], a: unknown) => {
          const result = await kit.deps.authority.authorize(request, a);
          expect(await tamper(h.db, "UPDATE expert_version_transitions SET actor_ref = 'user:person-b' WHERE tenant_id = $1 AND expert_id = $2 AND seq = 1", [T_A, c.expert_id])).toBe(1);
          return result;
        }
      }
    };
    const r = await publishVersion(deps, publishRequest(c.version_id));
    expect(r).toMatchObject({ ok: false, code: "chain_broken", detail: null });
    expect(await transitions(c.expert_id)).toEqual([]);
  });

  it("to samtidige publiseringer av samme versjon: nøyaktig én vinner, den andre får `already_published`", async () => {
    const c = await prepared(h, kit);
    const [a, b] = await Promise.all([publish(c), publish(c)]);
    const results = [a, b].map((r) => (r.ok ? "ok" : r.code)).sort();
    expect(results).toEqual(["already_published", "ok"]);
    expect(await transitions(c.expert_id)).toHaveLength(1);
    expect(await accepted(c.expert_id)).toHaveLength(3);
  });

  it("en annen versjons publisering mellom vurderingen og skrivingen flytter kjeden: skrivingen nektes", async () => {
    const c1 = await prepared(h, kit);
    const c2 = candidate("low", { expert_id: c1.expert_id, variant: "parallel", previous_version_id: c1.version_id }, { now: kit.deps.clock.now() });
    await registerOk(h, T_A, c2.draft);
    await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: c2.submission, ...actorOf() });
    const deps = {
      ...kit.deps,
      authority: {
        authorize: async (request: Parameters<typeof kit.deps.authority.authorize>[0], a: unknown) => {
          const result = await kit.deps.authority.authorize(request, a);
          expect((await publish(c1)).ok).toBe(true);
          return result;
        }
      }
    };
    expect(await publishVersion(deps, publishRequest(c2.version_id))).toMatchObject({ ok: false, code: "concurrent_write", detail: "suite_chain" });
    expect((await transitions(c1.expert_id)).map((t) => t["version_id"])).toEqual([c1.version_id]);
  });
});

describe("ubetrodde eller skadede svar og lagrede bevis gir nekt, aldri publisering", () => {
  interface Envelope {
    version_id: string;
    dossier: { version_id: string };
    task_content: unknown[];
    definition: { tasks: Array<{ threshold: number }> };
  }
  const stored = async (versionId: string, rowKind: string, suiteId: string | null = null) =>
    (await h.db.adminPool.query<{ eval_id: string; envelope_json: string }>("SELECT eval_id, envelope_json FROM expert_evals WHERE tenant_id = $1 AND version_id = $2 AND row_kind = $3 AND ($4::text IS NULL OR suite_id = $4)", [T_A, versionId, rowKind, suiteId])).rows[0]!;
  /** Skriver om en lagret konvolutt MED gyldig avtrykk (databasens CHECK binder teksten til avtrykket, så en administrator må endre begge). */
  const rewrite = async (evalId: string, json: string): Promise<void> => {
    expect(await tamper(h.db, "UPDATE expert_evals SET envelope_json = $3, envelope_digest = $4 WHERE tenant_id = $1 AND eval_id = $2", [T_A, evalId, json, envelopeDigestOf(json)])).toBe(1);
  };

  it.each([
    ["avtrykket er ikke hex", { ok: true, version: 3, digest: "nei" }],
    ["versjon 0", { ok: true, version: 0, digest: CONSTITUTION_DIGEST }],
    ["brøkversjon", { ok: true, version: 1.5, digest: CONSTITUTION_DIGEST }],
    ["ikke ok, men med versjon og avtrykk", { ok: false, code: "constitution_not_verified", version: 3, digest: CONSTITUTION_DIGEST }]
  ])("konstitusjonsporten svarer at %s: `constitution_not_verified`", async (_name, answer) => {
    const c = await prepared(h, kit);
    const deps = { ...kit.deps, constitution: { verify: async () => answer as never } };
    expect(await publishVersion(deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "constitution_not_verified" });
    await nothingPublished(c);
  });

  it.each([
    ["approval_nonce", "x"],
    ["request_digest", "Z".repeat(64)],
    ["approver_device_id", "bad device"],
    ["policy_version", -1],
    ["policy_version", 1.5]
  ])("autoritetsporten svarer med ugyldig %s (%s): `authority_denied`/proof", async (field, value) => {
    const c = await prepared(h, kit);
    const proof = { approval_nonce: "nonce-abcdefgh12345678", request_digest: "a".repeat(64), approver_device_id: "device-1", policy_version: 7, [field]: value };
    const deps = { ...kit.deps, authority: { authorize: async () => ({ ok: true as const, proof }) } };
    expect(await publishVersion(deps, publishRequest(c.version_id))).toMatchObject({ ok: false, code: "authority_denied", detail: "proof" });
    await nothingPublished(c);
  });

  it("et dossier som ble lagret som underkjent nektes FØR autoriteten, selv om porten ville gått bra nå (ingen godkjenning brennes)", async () => {
    const c = await prepared(h, kit);
    expect(await tamper(h.db, "UPDATE expert_evals SET gate_ok = false, gate_codes = '{suite_failed}' WHERE tenant_id = $1 AND version_id = $2 AND row_kind = 'dossier'", [T_A, c.version_id])).toBe(1);
    await refused(c, "eval_gate_failed", "suite_failed");
    expect(kit.log).toEqual(["constitution"]);
    await nothingPublished(c);
  });

  it.each([
    ["en annen versjons-ID i konvolutten", (e: Envelope) => void (e.version_id = `exv1_${"3".repeat(64)}`), "integrity_failed", "dossier"],
    ["et dossier for en annen versjon", (e: Envelope) => void (e.dossier.version_id = `exv1_${"4".repeat(64)}`), "integrity_failed", "dossier"],
    ["manglende oppgaveinnhold", (e: Envelope) => void e.task_content.pop(), "task_content_mismatch", "missing"]
  ])("et lagret dossier med %s nektes lukket", async (_name, change, code, detail) => {
    const c = await prepared(h, kit);
    const row = await stored(c.version_id, "dossier");
    const envelope = JSON.parse(row.envelope_json) as Envelope;
    change(envelope);
    await rewrite(row.eval_id, JSON.stringify(envelope));
    await refused(c, code, detail);
    expect(kit.log).toEqual(["constitution"]);
  });

  it("et tuklet ledd i suite-kjeden (lettere terskel, gyldig konvoluttavtrykk) nektes (`integrity_failed`/suite_chain)", async () => {
    const c1 = await prepared(h, kit);
    expect((await publish(c1)).ok).toBe(true);
    const c2 = { ...candidate("low", { expert_id: c1.expert_id, variant: "chain-tamper", previous_version_id: c1.version_id }, { now: kit.deps.clock.now() }), expert_id: c1.expert_id };
    await registerOk(h, T_A, c2.draft);
    expect(await registerEvalDossier(kit.deps, { tenant_id: T_A, version_id: c2.version_id, submission: c2.submission, ...actorOf() })).toMatchObject({ ok: true });
    const row = await stored(c1.version_id, "suite_accepted", "suite-coverage");
    const link = JSON.parse(row.envelope_json) as Envelope;
    for (const task of link.definition.tasks) task.threshold = 0.1;
    await rewrite(row.eval_id, JSON.stringify(link));
    await refused(c2, "integrity_failed", "suite_chain");
    expect((await transitions(c1.expert_id)).map((t) => t["version_id"])).toEqual([c1.version_id]);
  });

  it("en versjons-ID i fritekst gjengis aldri i revisjonen", async () => {
    const text = "<script>alert(1)</script>";
    expect(await publishVersion(kit.deps, publishRequest(text))).toMatchObject({ ok: false, code: "invalid_input", detail: "version_id" });
    const last = (await audits("expertise.publish_denied")).at(-1)!;
    expect(last.payload).not.toHaveProperty("version_id");
    expect(JSON.stringify(last)).not.toContain("script");
  });
});

describe("rekkefølgen er låst", () => {
  it("når flere ledd feiler, vinner det TIDLIGSTE: (i) før (ii) før (iii) før (iv) før (v) før (vi)", async () => {
    // (i) slår (ii): ukjent versjon og uverifisert konstitusjon
    const unknown = `exv1_${"2".repeat(64)}`;
    kit.constitution.ok = false;
    expect(await publishVersion(kit.deps, publishRequest(unknown))).toMatchObject({ code: "constitution_not_verified" });
    kit.constitution.ok = true;
    // (ii) slår (iii): tilbakekalt og ikke publiseringsberettiget (lisensiert global pakke)
    const both = await prepared(h, kit, "low", { licensed: true });
    await asApp(h.db, T_A, async (client) => {
      const ref = { tenant: T_A, expert_id: both.expert_id, version_id: both.version_id, space: "business" as const };
      await insertRecalled(client, ref, await insertRecall(client, ref, { key: uid("k") }));
    });
    expect(await publishVersion(kit.deps, publishRequest(both.version_id))).toMatchObject({ code: "version_recalled" });
    // (iii) slår (iv): ikke berettiget og uten dossier
    const noDossier = await prepared(h, kit, "low", { licensed: true }, {}, {}, false);
    expect(await publishVersion(kit.deps, publishRequest(noDossier.version_id))).toMatchObject({ code: "publication_rejected" });
    // (iv) slår (v): porten feiler og fagpersonregelen ville feilet
    const gate = await prepared(h, kit, "high", { domain: "law" }, { reviewer_kind: "human", score: 0 });
    expect(await publishVersion(kit.deps, publishRequest(gate.version_id))).toMatchObject({ code: "eval_gate_failed" });
    // (v) slår (vi): fagpersonregelen nekter før autoriteten spørres
    const pro = await prepared(h, kit, "high", { domain: "law" }, { reviewer_kind: "human" });
    kit.log.length = 0;
    kit.authority.deny = "approval_expired";
    expect(await publishVersion(kit.deps, publishRequest(pro.version_id))).toMatchObject({ code: "professional_review_required" });
    expect(kit.log).toEqual(["constitution"]);
    // (iv) NÅ-vurderingen slår (v): lagret port er godkjent, men gjennomgangen er for gammel nå (og fagpersonregelen ville feilet)
    const aged = await prepared(h, kit, "high", { domain: "law" }, { reviewer_kind: "human" });
    const later = createKit(h, { now: () => new Date(kit.deps.clock.now().getTime() + 200 * 86_400_000) });
    expect(await publishVersion(later.deps, publishRequest(aged.version_id))).toMatchObject({ code: "eval_gate_failed", detail: "human_review_stale" });
    // (vi) slår (vii): autoriteten nekter, ingen skriving
    const last = await prepared(h, kit);
    expect(await publishVersion(kit.deps, publishRequest(last.version_id))).toMatchObject({ code: "authority_denied" });
    await nothingPublished(last);
  });
});

describe("newerRecalledVersions (ren regel)", () => {
  const row = (seq: string, kind: string, version_id: string) => ({ seq, kind, version_id });
  const chain = [row("1", "registered", "a"), row("2", "registered", "b"), row("3", "recalled", "a"), row("4", "registered", "c"), row("5", "recalled", "c")];

  it("tar kun tilbakekalte versjoner registrert ETTER kandidaten (eller uten registreringsrad), sortert, aldri kandidaten selv", () => {
    expect(newerRecalledVersions(chain, new Set(), "b")).toEqual(["c"]);
    expect(newerRecalledVersions(chain, new Set(), "a")).toEqual(["c"]);
    expect(newerRecalledVersions(chain, new Set(), "c")).toEqual([]);
    // en versjon kun ankeret kjenner (radene er slettet) varsles, uansett rekkefølge
    expect(newerRecalledVersions(chain, new Set(["z", "d", "a"]), "c")).toEqual(["d", "z"]);
    expect(newerRecalledVersions([row("1", "registered", "a")], new Set(["a"]), "a")).toEqual([]);
  });
});

describe("newerPublishedVersion (ren regel)", () => {
  const row = (seq: string, kind: string, version_id: string) => ({ seq, kind, version_id });
  const registered = [row("1", "registered", "a"), row("2", "registered", "b"), row("3", "registered", "c")];
  const published = [...registered, row("4", "published", "c"), row("5", "published", "b")];

  it("sammenligner med versjonen ruteren bruker NÅ (siste `published`) og bare når den er nyere enn kandidaten", () => {
    expect(newerPublishedVersion(registered, new Set(), "a")).toBeNull();
    expect(newerPublishedVersion(published, new Set(), "a")).toBe("b");
    expect(newerPublishedVersion(published, new Set(), "b")).toBeNull();
    // `c` er nyere enn den ruteren bruker: ingen advarsel
    expect(newerPublishedVersion(published, new Set(), "c")).toBeNull();
  });

  it("en tilbakekalt versjon er ikke «publisert nå», enten raden eller bare ankeret sier det", () => {
    expect(newerPublishedVersion([...published, row("6", "recalled", "b")], new Set(), "a")).toBeNull();
    expect(newerPublishedVersion(published, new Set(["b"]), "a")).toBeNull();
  });
});
