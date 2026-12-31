import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerEvalDossier, type EvalDeps, type RegisterEvalRequest } from "../src/evals.ts";
import { canonicalJson, suiteDigest, type EvalDossier, type SuiteDefinition } from "../src/expertise-adapter.ts";
import { TASK_CONTENT_CHANGED_CODE, acceptedSuiteEnvelope, applySuiteChain, parseAcceptedSuite, type AcceptedSuite } from "../src/suite-chain.ts";
import { AUTHOR_REF, candidate, contentFor, dossierFor, suiteDefinitions, type Candidate } from "./support/evidence.ts";
import { asApp, envelopeDigestOf, sha256, uid } from "./support/seed.ts";
import { P_A, T_A, T_B, actorOf, registerOk, startHarness, type Harness } from "./support/harness.ts";

/**
 * WP-EX0b del b, punkt 6 (eval-evidens): dossieret lagres kanonisk med avtrykk i en registerkonvolutt, portens utfall lagres som status, `previous_accepted` kommer fra registerets EGEN suite-kjede, `user:`-refer må løses, modeller må stå i den
 * lukkede katalogen, og alt nektes med en lukket kode. Ekte Postgres (jarvis_app), ekte tjenester; modellkatalogen er porten sin (adapteren over model-gateway testes i apps/api).
 */
let h: Harness;
let deps: EvalDeps;

const CATALOG = new Set(["anthropic/claude-sonnet-5-5", "openai/gpt-5"]);

beforeAll(async () => {
  h = await startHarness("ex0b-evals");
  deps = { ...h.write, models: { isRegistered: (provider, model) => CATALOG.has(`${provider}/${model}`) } };
}, 180_000);
afterAll(async () => {
  await h?.stop();
});

let counter = 0;
/** En fersk ekspert per test: egne avtrykk og egen suite-kjede. */
async function fresh(risk: "low" | "medium" | "high" = "low", extra: Parameters<typeof candidate>[1] = {}, dossierOpts: Parameters<typeof candidate>[2] = {}, suiteOpts: Parameters<typeof candidate>[3] = {}): Promise<Candidate & { expert_id: string }> {
  const expert_id = `eval-${(counter += 1)}`;
  const c = candidate(risk, { expert_id, variant: expert_id, ...extra }, dossierOpts, suiteOpts);
  await registerOk(h, T_A, c.draft);
  return { ...c, expert_id };
}

const req = (c: Candidate, over: Partial<RegisterEvalRequest> = {}): RegisterEvalRequest => ({ tenant_id: T_A, version_id: c.version_id, submission: c.submission, ...actorOf(), ...over });

const evalRows = async (expertId: string, rowKind = "dossier"): Promise<Array<Record<string, unknown>>> =>
  (await h.db.adminPool.query("SELECT * FROM expert_evals WHERE tenant_id = $1 AND expert_id = $2 AND row_kind = $3 ORDER BY created_at, eval_id", [T_A, expertId, rowKind])).rows;

const audits = async (type: string): Promise<Array<{ decision: string; reason: string | null; payload: Record<string, unknown> }>> =>
  (await h.db.adminPool.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [T_A, type])).rows;

/** Seeder et ledd i suite-kjeden slik publiseringstransaksjonen skriver det (samme konvolutt, kolonner og innholdsavtrykk). */
async function seedAccepted(expertId: string, versionId: string, def: SuiteDefinition, content: ReturnType<typeof contentFor>): Promise<void> {
  const link = acceptedSuiteEnvelope(def, content);
  await asApp(h.db, T_A, (client) =>
    client.query(
      `INSERT INTO expert_evals (tenant_id, eval_id, expert_id, version_id, memory_space_id, row_kind, envelope_json, envelope_digest, gate_codes, suite_id, suite_version, suite_digest, task_content_digest, actor_ref, source, idempotency_key)
       VALUES ($1, $2, $3, $4, 'business', 'suite_accepted', $5, $6, '{}', $7, $8, $9, $10, 'user:person-a', 'test', $11)`,
      [T_A, uid("suite"), expertId, versionId, link.envelope_json, envelopeDigestOf(link.envelope_json), def.suite_id, def.suite_version, link.suite_digest, link.task_content_digest, uid("key")]
    )
  );
}

describe("registerEvalDossier: et godkjennbart dossier", () => {
  it("lagres kanonisk i en konvolutt (dossier + innholdshash per oppgave) med portens utfall, avtrykk og revisjon", async () => {
    const c = await fresh();
    const r = await registerEvalDossier(deps, req(c));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.outcome).toBe("registered");
    expect(r.plan).toMatchObject({ expert_id: c.expert_id, version_id: c.version_id, gate_ok: true, gate_codes: [], suite_count: 3, task_count: 11, risk_class: "low" });
    const rows = await evalRows(c.expert_id);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row["eval_id"]).toBe(r.plan.eval_id);
    expect(row["gate_ok"]).toBe(true);
    expect(row["gate_codes"]).toEqual([]);
    expect(row["version_id"]).toBe(c.version_id);
    expect(row["memory_space_id"]).toBe("business");
    expect(row["actor_ref"]).toBe(`user:${P_A}`);
    const json = row["envelope_json"] as string;
    // avtrykket regnes på nytt av testen (samme domeneprefiks som databasen håndhever)
    expect(row["envelope_digest"]).toBe(envelopeDigestOf(json));
    expect(r.plan.envelope_digest).toBe(row["envelope_digest"]);
    const envelope = JSON.parse(json) as { envelope: string; version_id: string; dossier: Record<string, unknown>; task_content: Array<{ suite_id: string; task_id: string; content_sha256: string }> };
    expect(envelope.envelope).toBe("jarvis.expertise.eval-envelope/v1");
    expect(envelope.version_id).toBe(c.version_id);
    expect(envelope.task_content).toHaveLength(11);
    expect(canonicalJson(envelope)).toBe(json);
    // bibliotekets dossierskjema er ikke endret: dossieret i konvolutten er det innsendte (previous_accepted fra registeret: null uten kjede)
    expect(envelope.dossier).toMatchObject({ version_id: c.version_id });
    const audit = (await audits("expertise.eval_registered")).at(-1)!;
    expect(audit.decision).toBe("allow");
    expect(audit.payload).toMatchObject({ expert_id: c.expert_id, version_id: c.version_id, eval_id: r.plan.eval_id, envelope_digest: r.plan.envelope_digest, gate_ok: true, suite_count: 3, task_count: 11 });
  });

  it("samme innsending igjen er `already_registered` og gir ingen ny rad", async () => {
    const c = await fresh();
    const first = await registerEvalDossier(deps, req(c));
    const again = await registerEvalDossier(deps, req(c));
    expect(first.ok && again.ok).toBe(true);
    if (again.ok && first.ok) {
      expect(again.outcome).toBe("already_registered");
      expect(again.plan.eval_id).toBe(first.plan.eval_id);
    }
    expect(await evalRows(c.expert_id)).toHaveLength(1);
  });

  it("`already_registered` viser den LAGREDE portvurderingen, også når en ny vurdering ville gått bra", async () => {
    const later = new Date(h.clock.now().getTime() + 3 * 86_400_000);
    // resultatene er datert `later`: ved registreringen ligger de i framtiden, to dager senere gjør de ikke det
    const c = await fresh("low", {}, { now: later });
    const first = await registerEvalDossier(deps, req(c));
    expect(first).toMatchObject({ ok: true, outcome: "registered", plan: { gate_ok: false, gate_codes: ["result_in_future"] } });
    const afterwards = { ...deps, clock: { now: () => new Date(later.getTime() + 86_400_000) } };
    expect(await registerEvalDossier(afterwards, req(c))).toMatchObject({ ok: true, outcome: "already_registered", plan: { gate_ok: false, gate_codes: ["result_in_future"] } });
    expect(await evalRows(c.expert_id)).toHaveLength(1);
    // kontroll: en ny evaluering av samme innsending på det senere tidspunktet ville gått bra
    const other = await fresh("low", {}, { now: later });
    expect(await registerEvalDossier(afterwards, req(other))).toMatchObject({ ok: true, outcome: "registered", plan: { gate_ok: true } });
  });

  it("en nektet DRY-RUN skriver heller ingen nektrad", async () => {
    const c = await fresh();
    const before = (await audits("expertise.eval_denied")).length;
    expect(await registerEvalDossier(deps, req(c, { dry_run: true, submission: { ...c.submission, task_content: [] } }))).toMatchObject({ ok: false, code: "task_content_mismatch" });
    expect((await audits("expertise.eval_denied")).length).toBe(before);
  });

  it("samme idempotensnøkkel med et annet dossier er `idempotency_conflict`", async () => {
    const c = await fresh();
    expect((await registerEvalDossier(deps, req(c, { idempotency_key: "eval-key-1" }))).ok).toBe(true);
    const other = { ...c.submission, task_content: contentFor(c.definitions, "v2") };
    const r = await registerEvalDossier(deps, req(c, { submission: other, idempotency_key: "eval-key-1" }));
    expect(r).toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect(await evalRows(c.expert_id)).toHaveLength(1);
  });

  it("dry run kjører alle kontrollene og skriver ingenting (heller ikke revisjon)", async () => {
    const c = await fresh();
    const before = (await audits("expertise.eval_registered")).length;
    const r = await registerEvalDossier(deps, req(c, { dry_run: true }));
    expect(r).toMatchObject({ ok: true, outcome: "would_register", plan: { gate_ok: true } });
    expect(await evalRows(c.expert_id)).toEqual([]);
    expect((await audits("expertise.eval_registered")).length).toBe(before);
  });

  it("portens brudd lagres som status (gate_ok=false + koder): raden finnes, men er ikke godkjent", async () => {
    const c = await fresh("low", {}, { score: 0 });
    const r = await registerEvalDossier(deps, req(c));
    expect(r).toMatchObject({ ok: true, outcome: "registered", plan: { gate_ok: false, gate_codes: ["suite_failed"] } });
    const row = (await evalRows(c.expert_id))[0]!;
    expect(row["gate_ok"]).toBe(false);
    expect(row["gate_codes"]).toEqual(["suite_failed"]);
  });

  it("høy risiko uten menneskelig review får koden human_review_missing (bibliotekets port, strengthenPolicy)", async () => {
    const c = await fresh("high", { domain: "cyber_security" });
    const dossier = { ...c.submission.dossier, human_reviews: [] };
    const r = await registerEvalDossier(deps, req(c, { submission: { ...c.submission, dossier } }));
    expect(r).toMatchObject({ ok: true, plan: { gate_ok: false } });
    if (r.ok) expect(r.plan.gate_codes).toContain("human_review_missing");
  });
});

describe("registerEvalDossier: nekter med lukket kode og uten å lagre", () => {
  const refuse = async (c: Candidate & { expert_id: string }, submission: unknown, code: string, detail?: string): Promise<void> => {
    const r = await registerEvalDossier(deps, req(c, { submission }));
    expect(r.ok, JSON.stringify(r)).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe(code);
      if (detail !== undefined) expect(r.detail).toBe(detail);
    }
    expect(await evalRows(c.expert_id)).toEqual([]);
  };

  it("et dossier som ikke følger skjemaet er `dossier_invalid`", async () => {
    const c = await fresh();
    await refuse(c, { ...c.submission, dossier: { ...c.submission.dossier, extra: 1 } }, "dossier_invalid");
    await refuse(c, { ...c.submission, dossier: "not an object" }, "dossier_invalid");
    await refuse(c, { dossier: c.submission.dossier }, "invalid_input", "submission");
    await refuse(c, { ...c.submission, extra: true }, "invalid_input", "submission");
    await refuse(c, "x", "invalid_input", "submission");
  });

  it("et dossier for en annen versjon er `dossier_version_mismatch`", async () => {
    const a = await fresh();
    const b = await fresh();
    await refuse(a, b.submission, "dossier_version_mismatch");
  });

  it("ukjent versjon er `version_unknown`; en annen tenant ser ikke versjonen", async () => {
    const c = await fresh();
    const r = await registerEvalDossier(deps, req(c, { version_id: `exv1_${"0".repeat(64)}` }));
    expect(r).toMatchObject({ ok: false, code: "version_unknown" });
    const other = await registerEvalDossier(deps, { ...req(c), tenant_id: T_B, person_id: "person-b" });
    expect(other).toMatchObject({ ok: false, code: "version_unknown" });
  });

  it("innholdshashene må dekke NØYAKTIG hver oppgave én gang", async () => {
    const c = await fresh();
    const rows = c.submission.task_content;
    await refuse(c, { ...c.submission, task_content: rows.slice(1) }, "task_content_mismatch", "missing");
    await refuse(c, { ...c.submission, task_content: [...rows, rows[0]] }, "task_content_mismatch", "duplicate");
    await refuse(c, { ...c.submission, task_content: [...rows, { suite_id: "suite-coverage", task_id: "t-cov-99", content_sha256: sha256("x") }] }, "task_content_mismatch", "unknown_task");
    await refuse(c, { ...c.submission, task_content: [...rows, { suite_id: "suite-other", task_id: "t-cov-1", content_sha256: sha256("x") }] }, "task_content_mismatch", "unknown_task");
    await refuse(c, { ...c.submission, task_content: rows.map((r, i) => (i === 0 ? { ...r, content_sha256: "abc" } : r)) }, "invalid_input", "submission");
  });

  it("`user:`-refer i dossieret må løses av tenantens medlemskap; `professional:` er eier-attestert; alle andre prefikser nektes", async () => {
    const c = await fresh("high", { domain: "cyber_security" });
    const d = c.submission.dossier;
    const withRefs = (patch: (x: typeof d) => unknown) => ({ ...c.submission, dossier: patch(structuredClone(d)) });
    // hver av de fire stedene (og graderens forfatter) prøves for seg
    await refuse(c, withRefs((x) => ({ ...x, builder: { ...x.builder, human_author_refs: ["user:nobody"] } })), "ref_unresolvable", "human_author_refs");
    await refuse(c, withRefs((x) => ({ ...x, graders: x.graders.map((g) => ({ ...g, author_ref: "user:nobody" })) })), "ref_unresolvable", "grader_author_ref");
    await refuse(c, withRefs((x) => ({ ...x, suites: x.suites.map((s, i) => (i === 0 ? { ...s, review: s.review === null ? null : { ...s.review, reviewer_ref: "user:nobody" } } : s)) })), "ref_unresolvable", "suite_reviewer_ref");
    await refuse(c, withRefs((x) => ({ ...x, suites: x.suites.map((s) => ({ ...s, holdout_attestation: s.holdout_attestation === null ? null : { ...s.holdout_attestation, attested_by_ref: "user:nobody" } })) })), "ref_unresolvable", "attested_by_ref");
    await refuse(c, withRefs((x) => ({ ...x, human_reviews: x.human_reviews.map((r) => ({ ...r, reviewer_ref: "user:nobody" })) })), "ref_unresolvable", "human_reviewer_ref");
    await refuse(c, withRefs((x) => ({ ...x, human_reviews: x.human_reviews.map((r) => ({ ...r, reviewer_ref: "team:alpha" })) })), "ref_unresolvable", "human_reviewer_ref");
    // en medlem-referanse løses, og fagpersonens pseudonym er eier-attestert
    const ok = await registerEvalDossier(deps, req(c, { submission: withRefs((x) => ({ ...x, builder: { ...x.builder, human_author_refs: [AUTHOR_REF] } })) }));
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("modellfelt må stå i den lukkede katalogen (byggere og gradere), ellers `model_unregistered`", async () => {
    const c = await fresh();
    const d = c.submission.dossier;
    const withDossier = (dossier: unknown) => ({ ...c.submission, dossier });
    await refuse(c, withDossier({ ...d, builder: { ...d.builder, models: [{ provider: "acme", model: "made-up-1", model_family: "made-up" }] } }), "model_unregistered", "builder");
    await refuse(c, withDossier({ ...d, graders: [{ ...d.graders[0]!, model: "gpt-99" }] }), "model_unregistered", "grader");
    await refuse(c, withDossier({ ...d, graders: [{ ...d.graders[0]!, provider: "openai", model: null }] }), "model_unregistered", "grader");
    // en modellgrader uten noen modellfelt kan ikke kontrolleres mot katalogen
    await refuse(c, withDossier({ ...d, graders: [{ ...d.graders[0]!, provider: null, model: null, model_family: null }] }), "model_unregistered", "grader");
    // en regelgrader uten modellfelt er lov
    const rule = { grader_id: "g-rule", kind: "rule" as const, provider: null, model: null, model_family: null, author_ref: "professional:reviewer-1", derived_from_builder_output: false, graded_suite_ids: c.definitions.map((x) => x.suite_id) };
    // en regel- eller menneskegrader som OPPGIR modellfelt må også holde seg til katalogen
    await refuse(c, withDossier({ ...d, graders: [{ ...rule, provider: "acme", model: "made-up-1", model_family: "made-up" }] }), "model_unregistered", "grader");
    await refuse(c, withDossier({ ...d, graders: [{ ...rule, model_family: "made-up" }] }), "model_unregistered", "grader");
    const ok = await registerEvalDossier(deps, req(c, { submission: withDossier({ ...d, graders: [rule], builder: { ...d.builder, models: [{ provider: "anthropic", model: "claude-sonnet-5-5", model_family: "claude" }] } }) }));
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("hemmelighetsliknende tekst i dossieret nektes uten å gjentas", async () => {
    const c = await fresh();
    const secretShaped = ["sk", "-", "ant", "-", "api03", "-", "A".repeat(40)].join("");
    const dossier = { ...c.submission.dossier, human_reviews: [{ review_id: "r-9", reviewer_ref: `professional:${secretShaped}`, reviewer_kind: "human", reviewed_at: "2026-11-20T00:00:00.000Z", outcome: "approved", sampled_items: 1, scope: "initial" }] };
    const r = await registerEvalDossier(deps, req(c, { submission: { ...c.submission, dossier } }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_input");
    expect(JSON.stringify(r)).not.toContain(secretShaped);
    expect(await evalRows(c.expert_id)).toEqual([]);
    const all = await h.db.adminPool.query("SELECT payload::text AS t FROM audit_events");
    expect(all.rows.map((x) => x.t).join("\n")).not.toContain(secretShaped);
    // vakten går FØR skjemaet: også i et felt skjemaet ikke kjenner (ellers ville svaret vært `dossier_invalid`)
    const unknownField = { ...c.submission, dossier: { ...c.submission.dossier, note: secretShaped } };
    expect(await registerEvalDossier(deps, req(c, { submission: unknownField }))).toMatchObject({ ok: false, code: "invalid_input", detail: "secret_shaped" });
  });

  it("en nektet registrering gir en revisjonsrad med kun lukkede koder", async () => {
    const c = await fresh();
    const before = (await audits("expertise.eval_denied")).length;
    await registerEvalDossier(deps, req(c, { submission: { ...c.submission, task_content: [] } }));
    const rows = await audits("expertise.eval_denied");
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({ decision: "deny", reason: "task_content_mismatch", payload: { code: "task_content_mismatch", detail: "missing" } });
  });

  it("en konvolutt over tabellens grense nektes med en egen lukket kode (`pack_too_large`/envelope) og skriver ingenting", async () => {
    const c = await fresh("low", {}, {}, { coverage_tasks: 4000 });
    expect(await registerEvalDossier(deps, req(c))).toMatchObject({ ok: false, code: "pack_too_large", detail: "envelope" });
    expect(await evalRows(c.expert_id)).toEqual([]);
  }, 60_000);
});

describe("suite-kjeden: `previous_accepted` kommer fra registeret", () => {
  /** Publiserer «for hånd» ett sett suiter (samme rader som publiseringstransaksjonen skriver) og lager en ny versjon av samme ekspert. */
  async function accepted(risk: "low" | "medium" | "high" = "low"): Promise<{ c1: Candidate & { expert_id: string }; next: (suiteOpts?: Parameters<typeof candidate>[3], extra?: Parameters<typeof candidate>[1]) => Promise<Candidate & { expert_id: string }> }> {
    const c1 = await fresh(risk);
    for (const def of c1.definitions) await seedAccepted(c1.expert_id, c1.version_id, def, c1.submission.task_content);
    const next = async (suiteOpts: Parameters<typeof candidate>[3] = {}, extra: Parameters<typeof candidate>[1] = {}): Promise<Candidate & { expert_id: string }> => {
      const c2 = candidate(risk, { expert_id: c1.expert_id, variant: `${c1.expert_id}-b-${(counter += 1)}`, previous_version_id: c1.version_id, ...extra }, {}, suiteOpts);
      await registerOk(h, T_A, c2.draft);
      return { ...c2, expert_id: c1.expert_id };
    };
    return { c1, next };
  }
  const evaluate = (c: Candidate, submission: unknown = c.submission) => registerEvalDossier(deps, req(c, { submission }));

  it("uendrede suiter i en ny versjon får forrige godkjente definisjon fra kjeden (ikke fra innsenderen)", async () => {
    const { next } = await accepted();
    const c2 = await next();
    const r = await evaluate(c2);
    expect(r).toMatchObject({ ok: true, plan: { gate_ok: true } });
    const rows = await evalRows(c2.expert_id);
    const envelope = JSON.parse(rows.at(-1)!["envelope_json"] as string) as { dossier: { suites: Array<{ definition: SuiteDefinition; previous_accepted: SuiteDefinition | null }> } };
    for (const s of envelope.dossier.suites) expect(s.previous_accepted).toEqual(c2.definitions.find((d) => d.suite_id === s.definition.suite_id));
  });

  it("en innsendt previous_accepted som avviker fra kjeden nektes; lik kjeden går bra", async () => {
    const { next } = await accepted();
    const c2 = await next();
    const d = c2.submission.dossier;
    const easier = { ...d.suites[0]!.definition, tasks: d.suites[0]!.definition.tasks.map((t) => ({ ...t, threshold: 0 })) };
    const lying = { ...d, suites: d.suites.map((s, i) => (i === 0 ? { ...s, previous_accepted: easier } : s)) };
    expect(await evaluate(c2, { ...c2.submission, dossier: lying })).toMatchObject({ ok: false, code: "suite_chain_mismatch", detail: "suite-coverage" });
    const honest = { ...d, suites: d.suites.map((s) => ({ ...s, previous_accepted: s.definition })) };
    expect((await evaluate(c2, { ...c2.submission, dossier: honest })).ok).toBe(true);
  });

  it("previous_accepted uten kjede nektes (`suite_chain_missing`), og en versjon over 1 uten kjede likeså", async () => {
    const c = await fresh();
    const d = c.submission.dossier;
    const claimed = { ...d, suites: d.suites.map((s, i) => (i === 1 ? { ...s, previous_accepted: s.definition } : s)) };
    expect(await evaluate(c, { ...c.submission, dossier: claimed })).toMatchObject({ ok: false, code: "suite_chain_missing", detail: "suite-injection" });
    const bumped = await fresh("low", {}, {}, { version: 2 });
    expect(await evaluate(bumped)).toMatchObject({ ok: false, code: "suite_chain_missing" });
    expect(await evalRows(bumped.expert_id)).toEqual([]);
  });

  it("en suite-versjon som går ned nektes", async () => {
    const { next, c1 } = await accepted();
    const c2 = await next();
    // kjeden går videre til versjon 3 for coverage-suiten: en innsending med versjon 1 går ned
    await seedAccepted(c1.expert_id, c2.version_id, { ...c2.definitions[0]!, suite_version: 3 }, c2.submission.task_content);
    expect(await evaluate(c2)).toMatchObject({ ok: false, code: "suite_version_regressed", detail: "suite-coverage" });
  });

  it("endret oppgaveinnhold under samme suite-versjon nektes (samme definisjon, annet innhold)", async () => {
    const { next } = await accepted();
    const c2 = await next();
    const changed = { ...c2.submission, task_content: contentFor(c2.definitions, "v2") };
    expect(await evaluate(c2, changed)).toMatchObject({ ok: false, code: "suite_content_changed" });
    expect(await evalRows(c2.expert_id)).toEqual([]);
  });

  it("endret definisjon under samme suite-versjon nektes", async () => {
    const { next } = await accepted();
    const c2 = await next({ coverage_threshold: 0.6 });
    expect(await evaluate(c2)).toMatchObject({ ok: false, code: "suite_content_changed", detail: "suite-coverage" });
  });

  it("en suite i kjeden som mangler i det nye dossieret nektes (et nytt suite-navn kan ikke brukes til å slippe unna sammenligningen)", async () => {
    const { next } = await accepted();
    const c2 = await next();
    const d = c2.submission.dossier;
    const renamed = { ...d, suites: d.suites.filter((s) => s.definition.suite_id !== "suite-coverage") };
    const content = c2.submission.task_content.filter((r) => r.suite_id !== "suite-coverage");
    expect(await evaluate(c2, { dossier: renamed, task_content: content })).toMatchObject({ ok: false, code: "suite_chain_dropped", detail: "suite-coverage" });
  });

  it("endret innhold under HØYERE versjon krever en ny suite-review (ellers gate-kode), og går bra med en", async () => {
    const { next } = await accepted();
    const c2 = await next({ version: 2 });
    const changedContent = contentFor(c2.definitions, "v2");
    const r = await evaluate(c2, { ...c2.submission, task_content: changedContent });
    expect(r).toMatchObject({ ok: true, plan: { gate_ok: false } });
    if (r.ok) expect(r.plan.gate_codes).toEqual(["task_content_changed_without_review"]);
    // samme innhold under høyere versjon: ingen ny review nødvendig
    expect(await evaluate(c2)).toMatchObject({ ok: true, plan: { gate_ok: true } });
    // med en uavhengig godkjent review av akkurat de nye suitene er det greit
    const d = c2.submission.dossier;
    const reviewed = { ...d, suites: d.suites.map((s) => ({ ...s, review: { reviewer_ref: "professional:reviewer-1", reviewed_at: "2026-11-25T00:00:00.000Z", outcome: "approved" as const, suite_digest: suiteDigest(s.definition) } })) };
    expect(await evaluate(c2, { dossier: reviewed, task_content: changedContent })).toMatchObject({ ok: true, plan: { gate_ok: true } });
    // en review av en ANNEN definisjon (feil avtrykk) dekker ikke det endrede innholdet
    const stale = { ...d, suites: reviewed.suites.map((s) => ({ ...s, review: { ...s.review, suite_digest: "0".repeat(64) } })) };
    const other = await evaluate(c2, { dossier: stale, task_content: changedContent });
    expect(other).toMatchObject({ ok: true, plan: { gate_ok: false } });
    if (other.ok) expect(other.plan.gate_codes).toContain("task_content_changed_without_review");
  });
});

describe("suite-review av endret oppgaveinnhold (ren regel)", () => {
  const now = new Date("2026-12-01T00:00:00.000Z");
  const chain = (): AcceptedSuite[] => {
    const v1 = suiteDefinitions("low");
    const rows = contentFor(v1, "v1");
    return v1.map((d) => {
      const link = acceptedSuiteEnvelope(d, rows);
      return parseAcceptedSuite({ suite_id: d.suite_id, suite_version: d.suite_version, suite_digest: link.suite_digest, task_content_digest: link.task_content_digest, envelope_json: link.envelope_json })!;
    });
  };
  const v2 = suiteDefinitions("low", { version: 2 });
  const codes = (over: { reviewer_ref?: string; reviewed_at?: string; outcome?: "approved" | "rejected" }): readonly string[] => {
    const d = dossierFor(`exv1_${"a".repeat(64)}`, v2, "low", { now });
    const reviewed: EvalDossier = { ...d, suites: d.suites.map((s) => ({ ...s, review: { reviewer_ref: over.reviewer_ref ?? "professional:reviewer-1", reviewed_at: over.reviewed_at ?? "2026-11-25T00:00:00.000Z", outcome: over.outcome ?? "approved", suite_digest: suiteDigest(s.definition) } })) };
    const r = applySuiteChain(reviewed, contentFor(v2, "v2"), chain(), now);
    expect(r.ok).toBe(true);
    return r.ok ? r.codes : [];
  };

  it("en uavhengig, godkjent og fortidig review dekker endringen; byggerens egen, en fremtidsdatert og en avvist review dekker den ikke", () => {
    expect(codes({})).toEqual([]);
    expect(codes({ reviewer_ref: AUTHOR_REF })).toEqual([TASK_CONTENT_CHANGED_CODE]);
    expect(codes({ reviewed_at: "2027-01-01T00:00:00.000Z" })).toEqual([TASK_CONTENT_CHANGED_CODE]);
    expect(codes({ outcome: "rejected" })).toEqual([TASK_CONTENT_CHANGED_CODE]);
  });
});

describe("registerEvalDossier: tilbakekalt versjon og konkurranse", () => {
  it("en tilbakekalt versjon får ikke nye dossierer (`version_recalled`)", async () => {
    const c = await fresh();
    const rid = await asApp(h.db, T_A, async (client) => {
      const id = uid("recall");
      await client.query(
        `INSERT INTO expert_recall_events (tenant_id, recall_id, expert_id, version_id, memory_space_id, reason, plan_digest, impact_count, actor_ref, source, idempotency_key)
         VALUES ($1, $2, $3, $4, 'business', 'factual_defect', $5, 0, 'user:person-a', 'test', $6)`,
        [T_A, id, c.expert_id, c.version_id, sha256("plan"), `k-${id}`]
      );
      await client.query(
        `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, recall_reason, recall_id, actor_ref, source, idempotency_key)
         VALUES ($1, $2, $3, 'business', 'recalled', 'factual_defect', $4, 'user:person-a', 'test', $5)`,
        [T_A, c.expert_id, c.version_id, id, `t-${id}`]
      );
      return id;
    });
    expect(rid).toMatch(/^recall/);
    expect(await registerEvalDossier(deps, req(c))).toMatchObject({ ok: false, code: "version_recalled" });
  });
});
