import { describe, expect, it } from "vitest";
import {
  CHANGE_KINDS, KIND_MINIMUM_CLASS, buildConstitution, computeDeployUsage, decideAdvance, decideDeploy, decidePlan, earlierReleaseProblems, evidenceText, isDeployAuthorized, isOpenRelease, isReviewRef, manifestDigest, manifestProblems, releaseContent, releaseEventHash,
  utcDayStart, utcHourStart, MAX_EVIDENCE_CHARS, MIN_CANDIDATE_QUALITY, NEXT_STAGE, RELEASE_STAGES,
  needsCanary, type AdvanceFacts, type BudgetEvent, type ChangeKind, type DeployFacts, type EarlierRelease, type EvChangeClass, type ReleaseClass, type ReleaseStage, type SystemSignals
} from "../src/index.ts";
import { draftManifest } from "./ev0-draft-fixture.ts";

/** WP-EV8 del a: de rene reglene i utgivelsesregisteret (ingen database). Hver avvisningsårsak har en egen, positiv OG negativ kontroll. */
const CLEAN: SystemSignals = { incident_open: false, observability_ok: true, slo_breaches: 0, kill_switch_active: false };
const CAPS = { max_deploys_per_day: 3, max_deploys_per_hour: 1, max_auto_merges_per_day: 5 };
const SHA = "a".repeat(40);
const facts = (over: Partial<AdvanceFacts> = {}): AdvanceFacts => ({
  change_class: "E0", kind: "config", stage: "shadow", signals: CLEAN,
  constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: CAPS },
  usage: { deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 0 }, lkg_stored: true,
  evals: { ok: true, comparison_id: `evc_${"1".repeat(32)}` }, review_attested: false, expected_to: NEXT_STAGE[over.stage ?? "shadow"] ?? "full", rolled_back: false, abandoned: false, latest_health: null,
  canary: { deployed: false, healthy_after: false }, ...over
});
const reasons = (over: Partial<AdvanceFacts> = {}): string[] => decideAdvance(facts(over)).reasons;

describe("decidePlan: E3, typegulv og form", () => {
  it("en gyldig E0/E1/E2-plan godtas og sier om canary trengs", () => {
    expect(decidePlan({ git_sha: SHA, change_class: "E0", kind: "config" })).toEqual({ ok: true, git_sha: SHA, change_class: "E0", kind: "config", needs_canary: false });
    expect(decidePlan({ git_sha: SHA, change_class: "E1", kind: "prompt" })).toMatchObject({ ok: true, needs_canary: true });
    expect(decidePlan({ git_sha: SHA, change_class: "E2", kind: "schema" })).toMatchObject({ ok: true, needs_canary: true });
  });
  it("E3 avvises alltid", () => {
    for (const kind of CHANGE_KINDS) expect(decidePlan({ git_sha: SHA, change_class: "E3", kind }), kind).toEqual({ ok: false, reasons: expect.arrayContaining(["e3_forbidden"]) });
  });
  it("klassen kan aldri ligge under typens gulv (samme tabell som porten), for hver type og klasse", () => {
    const rank = { E0: 0, E1: 1, E2: 2 } as const;
    for (const kind of CHANGE_KINDS) {
      for (const cls of ["E0", "E1", "E2"] as const) {
        const floor = KIND_MINIMUM_CLASS[kind] as "E0" | "E1" | "E2";
        const got = decidePlan({ git_sha: SHA, change_class: cls, kind });
        if (rank[cls] >= rank[floor]) expect(got.ok, `${kind}/${cls}`).toBe(true);
        else expect(got, `${kind}/${cls}`).toEqual({ ok: false, reasons: [`kind_requires_at_least_${floor.toLowerCase()}`] });
      }
    }
  });
  it("ukjent form avvises med egne koder", () => {
    expect(decidePlan({ git_sha: "abc", change_class: "E0", kind: "config" })).toEqual({ ok: false, reasons: ["git_sha_invalid"] });
    expect(decidePlan({ git_sha: SHA.toUpperCase(), change_class: "E0", kind: "config" })).toMatchObject({ ok: false });
    expect(decidePlan({ git_sha: SHA, change_class: "E4", kind: "config" })).toEqual({ ok: false, reasons: ["class_invalid"] });
    expect(decidePlan({ git_sha: SHA, change_class: "E0", kind: "konfig" })).toEqual({ ok: false, reasons: ["kind_unknown"] });
  });
});

describe("decideAdvance: trinnrekkefølgen og kravene per klasse", () => {
  it("E0 konfig går nøyaktig ett trinn av gangen, og `full` kan ikke gå videre", () => {
    const path: ReleaseStage[] = [];
    for (const stage of RELEASE_STAGES) {
      const d = decideAdvance(facts({ stage }));
      if (d.allowed) path.push(d.target!);
      else expect(d.reasons).toEqual(["already_full"]);
    }
    expect(path).toEqual(["staging", "canary", "full"]);
    expect(Object.values(NEXT_STAGE)).toEqual(["staging", "canary", "full", null]);
    expect(decideAdvance(facts({ stage: "full" }))).toMatchObject({ allowed: false, target: null, reasons: ["already_full"] });
  });
  it("alt over E0 krever attestert uavhengig review", () => {
    expect(reasons({ change_class: "E1", kind: "prompt" })).toEqual(["independent_review_missing"]);
    expect(reasons({ change_class: "E1", kind: "prompt", review_attested: true })).toEqual([]);
  });
  it("E2 avvises alltid: ingen signert godkjenningsvei (`approval_flow_not_wired`), selv med alt annet i orden", () => {
    for (const stage of ["shadow", "staging", "canary"] as const) {
      const d = decideAdvance(facts({ change_class: "E2", kind: "schema", stage, review_attested: true, canary: { deployed: true, healthy_after: true } }));
      expect(d.allowed).toBe(false);
      expect(d.reasons).toEqual(["owner_approval_missing", "approval_flow_not_wired"]);
    }
  });
  it("manglende eller ikke-endelige målinger blokkerer (aldri «friskt»)", () => {
    expect(reasons({ signals: { ...CLEAN, kill_switch_active: null } })).toEqual(["freeze:kill_switch_unknown"]);
    expect(reasons({ signals: { ...CLEAN, incident_open: null } })).toEqual(["freeze:incident_state_unknown"]);
    expect(reasons({ signals: { ...CLEAN, observability_ok: false } })).toEqual(["freeze:observability_missing"]);
    expect(reasons({ signals: { ...CLEAN, slo_breaches: Number.NaN } })).toEqual(["freeze:observability_missing"]);
    expect(reasons({ signals: { ...CLEAN, slo_breaches: 1 } })).toEqual(["freeze:slo_breached"]);
    expect(reasons({ signals: { ...CLEAN, incident_open: true, kill_switch_active: true } })).toEqual(["freeze:kill_switch_active", "freeze:incident_open"]);
  });
  it("uten verifisert konstitusjon er budsjettet ukjent = frys", () => {
    const r = reasons({ constitution: { verified: false, code: "constitution_unsigned" } });
    expect(r).toEqual(["deploy_budget_exhausted", "deploy_hour_budget_exhausted", "freeze:constitution_unverified"]);
  });
  it("budsjettet: time- og døgngrensen hver for seg, og ikke-endelig forbruk blokkerer", () => {
    expect(reasons({ usage: { deploys_today: 2, deploys_this_hour: 0, auto_merges_today: 0 } })).toEqual([]);
    expect(reasons({ usage: { deploys_today: 3, deploys_this_hour: 0, auto_merges_today: 0 } })).toEqual(["deploy_budget_exhausted"]);
    expect(reasons({ usage: { deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 0 } })).toEqual(["deploy_hour_budget_exhausted"]);
    expect(reasons({ usage: { deploys_today: Number.NaN, deploys_this_hour: 0, auto_merges_today: 0 } })).toEqual(["deploy_budget_exhausted"]);
    expect(reasons({ change_class: "E1", kind: "prompt", review_attested: true, usage: { deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 5 } })).toEqual(["auto_merge_budget_exhausted"]);
    expect(reasons({ usage: { deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 5 } })).toEqual([]); // E0 har ingen auto-merge-grense
  });
  it("uten last-known-good, uten eval-evidens, etter rollback eller med dårlig helsedom går ingenting videre", () => {
    expect(reasons({ lkg_stored: false })).toEqual(["last_known_good_missing"]);
    expect(reasons({ evals: { ok: false, code: "eval_not_passed" } })).toEqual(["evals_not_passed", "eval_not_passed"]);
    expect(reasons({ rolled_back: true })).toEqual(["release_rolled_back"]);
    expect(reasons({ latest_health: "unhealthy" })).toEqual(["release_unhealthy"]);
    expect(reasons({ latest_health: "unknown" })).toEqual(["release_unhealthy"]);
    expect(reasons({ latest_health: "healthy" })).toEqual([]);
  });
  it("`--to` må være NØYAKTIG neste trinn; en gjentatt kommando flytter aldri to trinn; en utgivelse i `full` sier bare at den er ferdig", () => {
    for (const stage of ["shadow", "staging", "canary"] as const) {
      for (const expected_to of ["staging", "canary", "full"] as const) {
        const got = reasons({ stage, expected_to });
        expect(got, `${stage} -> ${expected_to}`).toEqual(expected_to === NEXT_STAGE[stage] ? [] : ["advance_stage_mismatch"]);
      }
    }
    expect(reasons({ stage: "full", expected_to: "full" })).toEqual(["already_full"]);
  });
  it("en forlatt utgivelse går aldri videre", () => {
    expect(reasons({ abandoned: true })).toEqual(["release_abandoned"]);
  });
  it("atferdsendringer (prompt/personlighet/ruting og alt over E0) når `full` kun etter registrert OG frisk canary", () => {
    for (const [change_class, kind] of [["E1", "prompt"], ["E1", "personality"], ["E1", "routing"], ["E1", "code"]] as Array<[ReleaseClass, ChangeKind]>) {
      const base = { change_class, kind, stage: "canary" as const, review_attested: true };
      expect(reasons(base), kind).toEqual(["canary_not_recorded"]);
      expect(reasons({ ...base, canary: { deployed: true, healthy_after: false } }), kind).toEqual(["canary_health_missing"]);
      expect(reasons({ ...base, canary: { deployed: true, healthy_after: true } }), kind).toEqual([]);
    }
    expect(reasons({ stage: "canary" })).toEqual([]); // E0 konfig krever ingen canary-evidens
    expect(reasons({ change_class: "E1", kind: "prompt", review_attested: true, stage: "staging" })).toEqual([]); // kravet gjelder overgangen til `full`
  });
});

describe("decideDeploy: porten foran utføreren (del b)", () => {
  const deployFacts = (over: Partial<DeployFacts> = {}): DeployFacts => ({
    change_class: "E0", kind: "config", release_stage: "canary", deploy_stage: "canary", rolled_back: false, abandoned: false, latest_health: null, lkg_stored: true, signals: CLEAN,
    constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: CAPS }, usage_after: { deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 0 },
    evals: { ok: true, comparison_id: `evc_${"1".repeat(32)}` }, review_attested: false, content: { change_class: "E0", release_plane: 0, migrations: 0 }, lkg_unchanged: true, ...over
  });
  const why = (over: Partial<DeployFacts> = {}): string[] => decideDeploy(deployFacts(over)).reasons;
  /** En utgivelse erklært `cls` (med review over E0) der innholdet er `content`. */
  const content = (cls: ReleaseClass, over: Partial<NonNullable<DeployFacts["content"]>> = {}): string[] =>
    why({ change_class: cls, review_attested: cls !== "E0", content: { change_class: cls, release_plane: 0, migrations: 0, ...over } });

  it("alt i orden: kun det autoriserte trinnet canary eller full", () => {
    expect(decideDeploy(deployFacts())).toEqual({ allowed: true, reasons: [] });
    expect(why({ release_stage: "full", deploy_stage: "full" })).toEqual([]);
    expect(why({ release_stage: "staging", deploy_stage: "staging" })).toEqual(["deploy_stage_not_supported"]);
    expect(why({ release_stage: "shadow", deploy_stage: "shadow" })).toEqual(["deploy_stage_not_supported"]);
    expect(why({ release_stage: "canary", deploy_stage: "full" })).toEqual(["deploy_stage_not_authorized"]);
    expect(why({ release_stage: "full", deploy_stage: "canary" })).toEqual(["deploy_stage_not_authorized"]);
    expect(why({ release_stage: "staging", deploy_stage: "canary" })).toEqual(["deploy_stage_not_authorized"]);
  });

  it("tilbakerullet, forlatt, E2, manglende review over E0 og dårlig helsedom stopper", () => {
    expect(why({ rolled_back: true })).toEqual(["release_rolled_back"]);
    expect(why({ abandoned: true })).toEqual(["release_abandoned"]);
    expect(why({ change_class: "E2", review_attested: true })).toEqual(["owner_approval_missing", "approval_flow_not_wired"]);
    expect(why({ change_class: "E1" })).toEqual(["independent_review_missing"]);
    expect(why({ change_class: "E1", review_attested: true })).toEqual([]);
    expect(why({ kind: "schema" })).toEqual(["kind_requires_at_least_e2"]);
    expect(why({ latest_health: "unhealthy" })).toEqual(["release_unhealthy"]);
    expect(why({ latest_health: "unknown" })).toEqual(["release_unhealthy"]);
    expect(why({ latest_health: "healthy" })).toEqual([]);
  });

  it("frys: hvert signal og uverifisert konstitusjon blokkerer (ukjent = frys)", () => {
    expect(why({ signals: { ...CLEAN, incident_open: true } })).toEqual(["freeze:incident_open"]);
    expect(why({ signals: { ...CLEAN, kill_switch_active: null } })).toEqual(["freeze:kill_switch_unknown"]);
    expect(why({ signals: { ...CLEAN, slo_breaches: 2 } })).toEqual(["freeze:slo_breached"]);
    expect(why({ signals: { ...CLEAN, observability_ok: false } })).toEqual(["freeze:observability_missing"]);
    expect(why({ constitution: { verified: false, code: "constitution_unsigned" } })).toEqual(["freeze:constitution_unverified", "deploy_budget_exhausted", "deploy_hour_budget_exhausted"]);
  });

  it("budsjettet etter tillegget: nøyaktig på grensen er lov, over er ikke; ikke-endelig eller negativt er aldri innenfor", () => {
    expect(why({ usage_after: { deploys_today: 3, deploys_this_hour: 1, auto_merges_today: 0 } })).toEqual([]);
    expect(why({ usage_after: { deploys_today: 4, deploys_this_hour: 1, auto_merges_today: 0 } })).toEqual(["deploy_budget_exhausted"]);
    expect(why({ usage_after: { deploys_today: 2, deploys_this_hour: 2, auto_merges_today: 0 } })).toEqual(["deploy_hour_budget_exhausted"]);
    expect(why({ usage_after: { deploys_today: Number.NaN, deploys_this_hour: 1, auto_merges_today: 0 } })).toEqual(["deploy_budget_exhausted"]);
    expect(why({ usage_after: { deploys_today: 1, deploys_this_hour: -1, auto_merges_today: 0 } })).toEqual(["deploy_hour_budget_exhausted"]);
    expect(why({ constitution: { verified: true, version: 1, digest: "d".repeat(64), caps: { ...CAPS, max_deploys_per_hour: 0 } } })).toEqual(["deploy_hour_budget_exhausted"]);
    const e1 = { change_class: "E1" as const, review_attested: true };
    expect(why({ ...e1, usage_after: { deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 4 } })).toEqual([]);
    expect(why({ ...e1, usage_after: { deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 5 } })).toEqual(["auto_merge_budget_exhausted"]);
    expect(why({ usage_after: { deploys_today: 1, deploys_this_hour: 1, auto_merges_today: 99 } })).toEqual([]); // E0 har ingen auto-merge-grense
  });

  it("uten eval-evidens eller last-known-good går ingenting ut", () => {
    expect(why({ evals: { ok: false, code: "eval_sha_has_failed_comparison" } })).toEqual(["evals_not_passed", "eval_sha_has_failed_comparison"]);
    expect(why({ lkg_stored: false })).toEqual(["last_known_good_missing"]);
  });

  it("innholdet avgjør klassen: ukjent innhold, innhold over erklært klasse, selve utgivelsesplanet og migrasjoner under E2 nektes", () => {
    expect(why({ content: null })).toEqual(["content_class_unknown"]);
    expect(content("E1")).toEqual([]);
    expect(content("E1", { change_class: "E0" })).toEqual([]); // å erklære høyere enn innholdet er lov
    for (const cls of ["E2", "E3"] as const) expect(content("E1", { change_class: cls })).toEqual(["declared_class_below_content"]);
    expect(content("E0", { change_class: "E1" })).toEqual(["declared_class_below_content"]);
    expect(content("E1", { release_plane: 1 })).toEqual(["release_plane_change_requires_manual_update"]);
    expect(content("E1", { migrations: 1 })).toEqual(["migrations_require_class_e2"]);
    expect(content("E2", { migrations: 1 })).toEqual(["owner_approval_missing", "approval_flow_not_wired"]); // E2 har uansett ingen godkjenningsvei
  });

  it("LKG byttet mellom diffen og porten: nekt (innholdet ble målt mot noe annet)", () => {
    expect(why({ lkg_unchanged: false })).toEqual(["lkg_changed_since_preflight"]);
    expect(why({ lkg_unchanged: false, content: null })).toEqual(["content_class_unknown"]);
  });
});

describe("releaseContent: hva utrullingen faktisk inneholder (rå git-diff mot LKG)", () => {
  const constitution = buildConstitution(draftManifest());
  const diff = (...entries: Array<[string, string?, string?]>): string => entries.map(([path, status = "M", mode = "100644"]) => `:100644 ${mode} 1111111 2222222 ${status}\0${path}\0`).join("");
  const of = (...entries: Array<[string, string?, string?]>) => releaseContent(constitution, diff(...entries));

  it("kun personlighetsfilen er E1, annen kode er E2, beskyttede stier og symlenker er E3, og utolkbar utdata er ukjent", () => {
    expect(of(["config/charlie-personality.json"])).toEqual({ change_class: "E1", release_plane: 0, migrations: 0 });
    expect(of(["config/charlie-personality.json"], ["apps/api/src/server.ts"])).toMatchObject({ change_class: "E2" });
    expect(of(["infra/local/docker-compose.yml"])).toMatchObject({ change_class: "E3" });
    expect(of(["config/charlie-personality.json", "T", "120000"])).toMatchObject({ change_class: "E3" });
    expect(releaseContent(constitution, "")).toMatchObject({ change_class: "E3" }); // tom diff er aldri «trygg»
    expect(releaseContent(constitution, "apps/api/src/server.ts\n")).toBeNull();
    expect(releaseContent(constitution, diff(["config/charlie-personality.json"]).slice(0, -1))).toBeNull(); // avkortet
  });

  it("selve utgivelsesplanet (porten, utføreren, konstitusjonen) gjenkjennes uansett skrivemåte, slettet eller ny", () => {
    const plane = [
      "ops/release/release-exec.mjs", "ops/release/lib/engine.mjs", "OPS/Release/x.mjs", "ops/nas/release.sh", "ops/nas/nightly.sh", "apps/api/src/release-cli.ts", "apps/api/src/release-signals.ts",
      "apps/api/src/release-main.ts", "modules/self-modification/src/evolution/release-register.ts", "modules/self-modification/src/evolution/release-gate.ts",
      "modules/self-modification/src/evolution/diff-paths.ts", "packages/contracts/src/change-freeze.ts", "config/evolution/constitution.v1.json"
    ];
    for (const path of plane) {
      for (const status of ["A", "M", "D"]) expect(of([path, status])?.release_plane, `${status} ${path}`).toBe(1);
    }
    expect(of(["apps/api/src/server.ts"], ["modules/self-modification/src/evolution/budget.ts"], ["apps/api/src/releases.ts"], ["docs/ops.md"])?.release_plane).toBe(0);
    expect(of(...plane.map((path): [string] => [path]))?.release_plane).toBe(plane.length);
  });

  it("nye, endrede eller slettede migrasjoner telles", () => {
    const dir = "modules/core/src/db/migrations";
    expect(of([`${dir}/289_x.sql`, "A"], [`${dir}/001_init.sql`, "M"], [`${dir}/002_y.sql`, "D"])).toEqual({ change_class: "E3", release_plane: 0, migrations: 3 });
    expect(of([`${dir}/README.md`, "A"], ["modules/core/src/db/migrate.ts"])?.migrations).toBe(0);
  });
});

describe("computeDeployUsage: UTC-time og UTC-døgn", () => {
  const now = new Date("2027-03-02T10:30:00.000Z");
  const ev = (over: Omit<Partial<BudgetEvent>, "at"> & { at: string | Date }, seq = 1): BudgetEvent => ({
    seq, event_type: "advanced", release_id: "r1", stage: "canary", change_class: "E0", ...over, at: new Date(over.at)
  });
  it("vinduene starter på hele UTC-timer og -døgn", () => {
    expect(utcHourStart(now).toISOString()).toBe("2027-03-02T10:00:00.000Z");
    expect(utcDayStart(now).toISOString()).toBe("2027-03-02T00:00:00.000Z");
  });
  it("time- og døgnskifte: 10:00:00.000 teller i timen, 09:59:59.999 kun i døgnet, forrige døgn teller ikke", () => {
    expect(computeDeployUsage([ev({ at: "2027-03-02T10:00:00.000Z" })], now)).toMatchObject({ deploys_this_hour: 1, deploys_today: 1 });
    expect(computeDeployUsage([ev({ at: "2027-03-02T09:59:59.999Z" })], now)).toMatchObject({ deploys_this_hour: 0, deploys_today: 1 });
    expect(computeDeployUsage([ev({ at: "2027-03-01T23:59:59.999Z" })], now)).toMatchObject({ deploys_this_hour: 0, deploys_today: 0 });
    const midnight = new Date("2027-03-02T00:00:00.000Z");
    expect(computeDeployUsage([ev({ at: "2027-03-01T23:59:59.999Z" })], midnight)).toMatchObject({ deploys_today: 0 });
    expect(computeDeployUsage([ev({ at: "2027-03-02T00:00:00.000Z" })], midnight)).toMatchObject({ deploys_today: 1, deploys_this_hour: 1 });
  });
  it("hendelser «fra fremtiden» (klokkeskjevhet) og uten klokke teller med: aldri for lite", () => {
    expect(computeDeployUsage([ev({ at: "2027-03-02T11:00:00.000Z" })], now)).toMatchObject({ deploys_this_hour: 1, deploys_today: 1 });
    expect(computeDeployUsage([ev({ at: new Date(Number.NaN) })], now)).toMatchObject({ deploys_this_hour: 1, deploys_today: 1 });
  });
  it("autorisasjon og registrert utrulling av samme trinn teller én gang; to registreringer to ganger; trinnene hver for seg", () => {
    const at = "2027-03-02T10:10:00.000Z";
    expect(computeDeployUsage([ev({ at }, 1), ev({ at, event_type: "deploy" }, 2)], now)).toMatchObject({ deploys_this_hour: 1 });
    expect(computeDeployUsage([ev({ at }, 1), ev({ at, event_type: "deploy" }, 2), ev({ at, event_type: "deploy" }, 3)], now)).toMatchObject({ deploys_this_hour: 2 });
    expect(computeDeployUsage([ev({ at }, 1), ev({ at, stage: "full" }, 2)], now)).toMatchObject({ deploys_this_hour: 2 });
    expect(computeDeployUsage([ev({ at, event_type: "deploy" }, 1)], now)).toMatchObject({ deploys_this_hour: 1 }); // en utrulling uten autorisasjon teller
    expect(computeDeployUsage([ev({ at, release_id: null, event_type: "deploy" }, 1), ev({ at, release_id: null, event_type: "deploy" }, 2)], now)).toMatchObject({ deploys_this_hour: 2 });
  });
  it("shadow og staging er ikke produksjon og bruker ikke av budsjettet", () => {
    const at = "2027-03-02T10:10:00.000Z";
    expect(computeDeployUsage([ev({ at, stage: "shadow" }, 1), ev({ at, stage: "staging" }, 2), ev({ at, stage: null }, 3)], now)).toEqual({ deploys_today: 0, deploys_this_hour: 0, auto_merges_today: 0 });
  });
  it("utgivelsen som vurderes teller ikke mot seg selv i auto-merge, men utrullingene dens teller alltid", () => {
    const at = "2027-03-02T10:10:00.000Z";
    const events = [ev({ at, change_class: "E1", release_id: "a" }, 1), ev({ at, change_class: "E1", release_id: "b" }, 2)];
    expect(computeDeployUsage(events, now, { excludeFromAutoMerge: "a" })).toEqual({ deploys_today: 2, deploys_this_hour: 2, auto_merges_today: 1 });
    expect(computeDeployUsage(events, now, { excludeFromAutoMerge: "ukjent" })).toMatchObject({ auto_merges_today: 2 });
    expect(computeDeployUsage(events, now)).toMatchObject({ auto_merges_today: 2 });
  });
  it("E1 auto-merge: antall ULIKE E1-utgivelser inn i et utrullingstrinn i døgnet", () => {
    const at = "2027-03-02T08:00:00.000Z";
    const events = [
      ev({ at, change_class: "E1", release_id: "a" }, 1), ev({ at, change_class: "E1", release_id: "a", stage: "full" }, 2),
      ev({ at, change_class: "E1", release_id: "b" }, 3), ev({ at, change_class: "E0", release_id: "c" }, 4), ev({ at: "2027-03-01T08:00:00.000Z", change_class: "E1", release_id: "d" }, 5)
    ];
    expect(computeDeployUsage(events, now).auto_merges_today).toBe(2);
  });
});

describe("evidens, manifester og review-referanser", () => {
  it("evidensteksten er kanonisk og kastes (kuttes aldri) over taket", () => {
    expect(evidenceText({ b: 1, a: { d: 2, c: 1 } })).toBe('{"a":{"c":1,"d":2},"b":1}');
    expect(() => evidenceText({ x: "y".repeat(MAX_EVIDENCE_CHARS) })).toThrow("release_evidence_too_large");
  });
  it("hash-formelen skiller tomt felt fra forskjøvet felt", () => {
    const base = { prev_hash: "0".repeat(64), seq: 1, event_type: "refused", actor: "person:a", evidence: "{}", at_text: "t" };
    expect(releaseEventHash({ ...base, release_id: null, stage: "x" })).not.toBe(releaseEventHash({ ...base, release_id: "x", stage: null }));
  });
  it("manifest: hver feilkode, og et LKG-merke krever frisk helsedom", () => {
    const ok = { release_id: null, git_sha: SHA, images: { api: `sha256:${"b".repeat(64)}` }, config_hash: "c".repeat(64), migration_head: "288_release_plane.sql", health: "healthy", lkg: true };
    expect(manifestProblems(ok)).toEqual([]);
    expect(manifestProblems({ ...ok, release_id: "nope" })).toEqual(["release_id_invalid"]);
    expect(manifestProblems({ ...ok, git_sha: "abc" })).toEqual(["git_sha_invalid"]);
    for (const images of [null, [], "x", {}, { Api: ok.images.api }, { api: "sha256:abc" }, { api: "b".repeat(64) }, { api: `sha256:${"B".repeat(64)}` }, { api: 1 }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`s${i}`, ok.images.api]))]) {
      expect(manifestProblems({ ...ok, images }), JSON.stringify(images).slice(0, 60)).toEqual(["images_invalid"]);
    }
    expect(manifestProblems({ ...ok, config_hash: "c".repeat(63) })).toEqual(["config_hash_invalid"]);
    expect(manifestProblems({ ...ok, migration_head: "release" })).toEqual(["migration_head_invalid"]);
    expect(manifestProblems({ ...ok, health: "ok" })).toEqual(["health_invalid", "lkg_requires_healthy"]);
    expect(manifestProblems({ ...ok, health: "ok", lkg: false })).toEqual(["health_invalid"]);
    expect(manifestProblems({ ...ok, lkg: "yes" })).toEqual(["lkg_invalid"]);
    expect(manifestProblems({ ...ok, health: "unhealthy" })).toEqual(["lkg_requires_healthy"]);
    expect(manifestProblems({ ...ok, health: "unknown", lkg: false })).toEqual([]);
  });
  it("manifestavtrykket endres av hver bestanddel", () => {
    const m = { release_id: null, git_sha: SHA, images: { api: `sha256:${"b".repeat(64)}` }, config_hash: "c".repeat(64), migration_head: "288_x", health: "healthy" as const, lkg: false };
    const digests = [m, { ...m, release_id: "r" }, { ...m, git_sha: "e".repeat(40) }, { ...m, images: { api: `sha256:${"d".repeat(64)}` } }, { ...m, config_hash: "e".repeat(64) }, { ...m, migration_head: "289_x" }, { ...m, health: "unknown" as const }, { ...m, lkg: true }].map(manifestDigest);
    expect(new Set(digests).size).toBe(digests.length);
  });
  it("en review-referanse er kort, uten mellomrom og aldri en hemmelighet", () => {
    for (const ok of ["pr-170", "review/2027-01#4", "ARKIV:r1_2.a"]) expect(isReviewRef(ok), ok).toBe(true);
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    for (const bad of ["", "-x", "med mellomrom", "x".repeat(201), token, 7, null]) expect(isReviewRef(bad), String(bad).slice(0, 20)).toBe(false);
  });
});

describe("regler på tvers av utgivelser av samme commit", () => {
  const earlier = (over: Partial<EarlierRelease> = {}): EarlierRelease => ({ change_class: "E0", stage: "shadow", abandoned: false, rolled_back: false, ...over });
  it("åpen = ikke i `full`, ikke forlatt og ikke stoppet av tilbakerulling", () => {
    for (const stage of ["shadow", "staging", "canary"] as const) expect(isOpenRelease(earlier({ stage })), stage).toBe(true);
    expect(isOpenRelease(earlier({ stage: "full" }))).toBe(false);
    expect(isOpenRelease(earlier({ abandoned: true }))).toBe(false);
    expect(isOpenRelease(earlier({ rolled_back: true }))).toBe(false);
  });
  it("en ny utgivelse nektes mens en annen står åpen, og kan aldri ha lavere klasse enn noen tidligere (også forlatte og tilbakerullede)", () => {
    expect(earlierReleaseProblems([], "E0")).toEqual([]);
    expect(earlierReleaseProblems([earlier({ stage: "canary" })], "E0")).toEqual(["sha_has_open_release"]);
    expect(earlierReleaseProblems([earlier({ stage: "full" }), earlier({ abandoned: true })], "E0")).toEqual([]);
    for (const closed of [{ stage: "full" }, { abandoned: true }, { rolled_back: true }] as Array<Partial<EarlierRelease>>) {
      expect(earlierReleaseProblems([earlier({ ...closed, change_class: "E2" })], "E0"), JSON.stringify(closed)).toEqual(["sha_requires_at_least_e2"]);
      expect(earlierReleaseProblems([earlier({ ...closed, change_class: "E2" })], "E1")).toEqual(["sha_requires_at_least_e2"]);
      expect(earlierReleaseProblems([earlier({ ...closed, change_class: "E2" })], "E2")).toEqual([]);
    }
    // Høyeste klasse gjelder uansett rekkefølgen.
    expect(earlierReleaseProblems([earlier({ abandoned: true, change_class: "E1" }), earlier({ abandoned: true, change_class: "E0" })], "E0")).toEqual(["sha_requires_at_least_e1"]);
    expect(earlierReleaseProblems([earlier({ abandoned: true, change_class: "E0" }), earlier({ abandoned: true, change_class: "E1" })], "E0")).toEqual(["sha_requires_at_least_e1"]);
    expect(earlierReleaseProblems([earlier({ change_class: "E1" })], "E0")).toEqual(["sha_has_open_release", "sha_requires_at_least_e1"]);
  });
  it("en utrulling er autorisert KUN i nettopp det trinnet og for en levende utgivelse", () => {
    const alive = { rolled_back: false, abandoned: false };
    expect(isDeployAuthorized("canary", "canary", alive)).toBe(true);
    expect(isDeployAuthorized("canary", "full", alive)).toBe(false);
    expect(isDeployAuthorized("canary", "canary", { ...alive, rolled_back: true })).toBe(false);
    expect(isDeployAuthorized("canary", "canary", { ...alive, abandoned: true })).toBe(false);
  });
  it("kvalitetsgulvet er et forslag over null og under full score", () => {
    expect(MIN_CANDIDATE_QUALITY).toBe(0.8);
  });
});

/** Klassene og typene registeret godtar stemmer med porten (ingen egen liste som kan drive). */
describe("konsistens med porten", () => {
  it("prompt, personlighet og ruting krever canary uansett klasse, og alt over E0 krever det (regelen står alene, uavhengig av typegulvet)", () => {
    for (const kind of ["prompt", "personality", "routing"] as const) expect(needsCanary(kind, "E0"), kind).toBe(true);
    for (const kind of ["config", "code"] as const) {
      expect(needsCanary(kind, "E0"), kind).toBe(false);
      for (const c of ["E1", "E2", "E3"] as const) expect(needsCanary(kind, c), `${kind} ${c}`).toBe(true);
    }
  });
  it("klassene er E0-E2, aldri E3", () => {
    const classes: EvChangeClass[] = ["E0", "E1", "E2", "E3"];
    expect(classes.filter((c) => decidePlan({ git_sha: SHA, change_class: c, kind: "code" }).ok)).toEqual(["E0", "E1", "E2"]);
  });
});
