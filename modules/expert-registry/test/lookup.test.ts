import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readExpertPack, searchExpertPacks, verificationAtUse, type LookupCaller, type LookupDeps, type LookupUse, type ReadOutcome, type SearchOutcome } from "../src/lookup.ts";
import { parseExpertPack, type SupportEvaluator } from "../src/expertise-adapter.ts";
import { systemClock } from "../src/ports.ts";
import { T_A, T_B, P_A, P_B, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { asApp, insertFreshness, insertRecall, insertRecalled, publishViaGate, tamper, type VersionRef } from "./support/seed.ts";
import { NOW, claim, companyScope, draftPack, privateScope, publicSource, rights, supportedDraft, type Raw } from "./support/fixtures.ts";

/**
 * WP-EX1: oppslaget mot det ekte registeret (embedded Postgres, RLS, hash-kjeden). Alt som ikke kan bevises publisert, gjeldende, synlig og gyldig nå, feiler lukket med en lukket årsak og uten innhold.
 */
const PERSON_2 = "person-a2";

let h: Harness;
const refs = new Map<string, VersionRef>();

interface Recorder {
  readonly uses: LookupUse[];
  readonly deps: LookupDeps;
}

function recorder(over: Partial<LookupDeps> = {}): Recorder {
  const uses: LookupUse[] = [];
  return {
    uses,
    deps: {
      pool: h.db.appPool,
      clock: systemClock,
      scopes: h.scopes,
      recordUse: async (use) => {
        uses.push(use);
        return true;
      },
      ...over
    }
  };
}

const caller = (over: Partial<LookupCaller> = {}): LookupCaller => ({ tenant_id: T_A, person_id: P_A, memory_space: "business", protected_channel: true, task_id: null, session_id: null, ...over });

const read = (expert_id: string, over: Record<string, unknown> = {}, who: Partial<LookupCaller> = {}, deps: LookupDeps = recorder().deps): Promise<ReadOutcome> =>
  readExpertPack(deps, caller(who), { expert_id, section: "claims", ...over });
const search = (over: Record<string, unknown> = {}, who: Partial<LookupCaller> = {}): Promise<SearchOutcome> => searchExpertPacks(recorder().deps, caller(who), over);
const foundIds = (r: SearchOutcome): string[] => (r.ok ? r.results.map((x) => x.expert_id).sort() : []);

async function publish(name: string, draft: Raw, over: { tenant?: string; space?: "business" | "personal"; verified?: boolean } = {}): Promise<VersionRef> {
  const tenant = over.tenant ?? T_A;
  const r = await registerOk(h, tenant, draft);
  const ref: VersionRef = { tenant, expert_id: r.plan.expert_id, version_id: r.plan.version_id, space: over.space ?? "business" };
  await publishViaGate(h.db, ref);
  if (over.verified === true) await asApp(h.db, tenant, (c) => insertFreshness(c, ref, "verified"));
  refs.set(name, ref);
  return ref;
}

const pack = (expert_id: string, over: Parameters<typeof draftPack>[0] = {}): Raw => draftPack({ expert_id, domain: expert_id.replaceAll("-", "_"), ...over });

beforeAll(async () => {
  h = await startHarness("ex1lk");
  await h.db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [PERSON_2]);
  await h.db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [PERSON_2, T_A]);
  await publish("pricing", pack("pricing", { title: "Pricing basics" }));
  await publish("tax-no", pack("tax-no", { risk_class: "high", jurisdictions: ["NO"] }), { verified: true });
  await publish("stale-high", pack("stale-high", { risk_class: "high", jurisdictions: ["NO"] }));
  await publish("co-pack", pack("co-pack", { scope: companyScope(T_A) }));
  await publish("my-pack", pack("my-pack", { scope: privateScope(P_A, T_A) }), { space: "personal" });
  await publish("tenant-b-pack", pack("tenant-b-pack"), { tenant: T_B });
  const unpublished = await registerOk(h, T_A, pack("unpublished-pack"));
  refs.set("unpublished", { tenant: T_A, expert_id: unpublished.plan.expert_id, version_id: unpublished.plan.version_id, space: "business" });
  const recalled = await publish("recalled", pack("recalled-pack"));
  const recallId = await asApp(h.db, T_A, (c) => insertRecall(c, recalled));
  await asApp(h.db, T_A, (c) => insertRecalled(c, recalled, recallId));
  const v1 = await publish("sup-v1", pack("sup-pack"));
  await publish("sup-v2", pack("sup-pack", { previous_version_id: v1.version_id, variant: "v2" }));
  const n1 = await publish("newest-v1", pack("newest-pack"));
  const n2 = await publish("newest-v2", pack("newest-pack", { previous_version_id: n1.version_id, variant: "v2" }));
  const n2Recall = await asApp(h.db, T_A, (c) => insertRecall(c, n2));
  await asApp(h.db, T_A, (c) => insertRecalled(c, n2, n2Recall));
  const expired = draftPack({ expert_id: "expired-claims", domain: "expired_claims" });
  expired["claims"] = [claim("c-001", { valid_until: "2025-12-31" })];
  expired["procedures"] = [];
  expired["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-001"], from_version_id: null }];
  await publish("expired-claims", expired);
  const licence = draftPack({ expert_id: "expired-licence", domain: "expired_licence" });
  licence["sources"] = [publicSource("src-gov", { rights: rights({ license_id: "lic-9", license_expires_at: "2026-01-01T00:00:00.000Z" }) }), publicSource("src-std", { kind: "standard_body" })];
  await publish("expired-licence", licence);
}, 240_000);

afterAll(async () => {
  await h.stop();
});

describe("lese innhold", () => {
  it("publisert, global lavrisikopakke: typet innhold med ferskhet, og bruken registreres FØR levering", async () => {
    const rec = recorder();
    const r = await readExpertPack(rec.deps, caller(), { expert_id: "pricing", section: "claims" });
    expect(r).toMatchObject({
      ok: true,
      expert: { expert_id: "pricing", version_id: refs.get("pricing")!.version_id, title: "Pricing basics", domain: "pricing", jurisdictions: ["GLOBAL"], risk_class: "low", scope: "global", protected: false, language: "en" },
      section: "claims", offset: 0, total_units: 3, next_offset: null,
      freshness: { state: "unknown", warning: "unknown", last_verified_at: null, window_days: 180, confidence: 0.5 }
    });
    if (!r.ok) throw new Error(r.refused);
    expect(r.units.map((u) => u.ref)).toEqual(["c-001", "c-002", "c-003"]);
    expect(r.high_risk).toBeUndefined();
    expect(r.removed_units).toBeUndefined();
    expect(rec.uses).toEqual([{ tenant_id: T_A, person_id: P_A, memory_space: "business", task_id: null, session_id: null, expert_id: "pricing", version_id: refs.get("pricing")!.version_id, section: "claims", units: 3, risk_class: "low", company_ref: `company:${T_A}` }]);
  });

  it("brukslogg som ikke kan skrives (false eller unntak) gir INGEN innhold", async () => {
    for (const recordUse of [async () => false, async () => { throw new Error("db down"); }]) {
      const r = await read("pricing", {}, {}, recorder({ recordUse }).deps);
      expect(r).toEqual({ ok: false, refused: "usage_not_recorded" });
    }
  });

  it("ukjent, upublisert, fremmed tenants og usynlig ekspert gir nøyaktig samme svar (ingen orakel)", async () => {
    const answers = [await read("nothing-here"), await read("unpublished-pack"), await read("tenant-b-pack"), await read("co-pack", {}, { memory_space: "personal" })];
    for (const a of answers) expect(a).toEqual({ ok: false, refused: "not_available" });
    const rec = recorder();
    await readExpertPack(rec.deps, caller(), { expert_id: "unpublished-pack", section: "claims" });
    expect(rec.uses).toEqual([]);
  });

  it("tenant B leser kun sitt eget", async () => {
    const asB = { tenant_id: T_B, person_id: P_B };
    expect(await read("tenant-b-pack", {}, asB)).toMatchObject({ ok: true, expert: { expert_id: "tenant-b-pack" } });
    expect(await read("pricing", {}, asB)).toEqual({ ok: false, refused: "not_available" });
    expect(foundIds(await search({}, asB))).toEqual(["tenant-b-pack"]);
    expect(foundIds(await search())).not.toContain("tenant-b-pack");
  });

  it("tilbakekalt versjon lastes aldri, og den nyeste tilbakekalte gir ikke en eldre i stedet", async () => {
    expect(await read("recalled-pack")).toEqual({ ok: false, refused: "recalled" });
    expect(await read("newest-pack")).toEqual({ ok: false, refused: "recalled" });
    expect(await read("newest-pack", { version_id: refs.get("newest-v1")!.version_id })).toEqual({ ok: false, refused: "version_not_current" });
  });

  it("en tilbakekalling mellom katalog og lasting stoppes av lastingen selv (forsvar mot kappløp)", async () => {
    const ref = await publish("race", pack("race-pack"));
    let connects = 0;
    // 1. tilkobling = katalogen, 2. = lastingen: tilbakekall akkurat mellom dem
    const racing = {
      connect: async () => {
        connects += 1;
        if (connects === 2) {
          const recallId = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
          await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recallId));
        }
        return h.db.appPool.connect();
      }
    } as unknown as LookupDeps["pool"];
    const rec = recorder({ pool: racing });
    expect(await readExpertPack(rec.deps, caller(), { expert_id: "race-pack", section: "claims" })).toEqual({ ok: false, refused: "recalled" });
    expect(connects).toBe(2);
    expect(rec.uses).toEqual([]);
  });

  it("kun den nyeste publiserte versjonen kan leses", async () => {
    expect(await read("sup-pack", { version_id: refs.get("sup-v1")!.version_id })).toEqual({ ok: false, refused: "version_not_current" });
    const newest = await read("sup-pack", { version_id: refs.get("sup-v2")!.version_id });
    expect(newest).toMatchObject({ ok: true, expert: { version_id: refs.get("sup-v2")!.version_id } });
    expect(JSON.stringify(newest)).toContain("(v2)");
  });

  it("alle claims utløpt gir `expired`; utløpt lisens gir `rights` (hele versjonen)", async () => {
    expect(await read("expired-claims")).toEqual({ ok: false, refused: "expired" });
    expect(await read("expired-licence")).toEqual({ ok: false, refused: "rights" });
    expect(foundIds(await search())).not.toEqual(expect.arrayContaining(["expired-claims"]));
  });

  it("en tuklet rad i databasen leveres ikke", async () => {
    await publish("tampered", pack("tampered-pack"));
    const ref = refs.get("tampered")!;
    expect(await read("tampered-pack")).toMatchObject({ ok: true });
    // en administrator som tukler med projeksjonen (databasens egne bindinger stopper endring av selve pakketeksten)
    expect(await tamper(h.db, "UPDATE expert_claims SET statement_sha256 = repeat('a', 64) WHERE tenant_id = $1 AND version_id = $2 AND claim_id = 'c-001'", [T_A, ref.version_id])).toBe(1);
    expect(await read("tampered-pack")).toEqual({ ok: false, refused: "not_available" });
    expect(foundIds(await search({ domains: ["tampered_pack"] }))).toEqual([]);
  });

  it("ugyldige argumenter nektes uten databasearbeid", async () => {
    for (const q of [{ expert_id: "Bad Id!", section: "claims" }, { expert_id: "pricing", section: "tool_requirements" }, { expert_id: "pricing", section: "claims", offset: -1 }, { expert_id: "pricing", section: "claims", limit: 0 }, { expert_id: "pricing", section: "claims", limit: 21 }]) {
      expect(await readExpertPack(recorder().deps, caller(), q as never), JSON.stringify(q)).toEqual({ ok: false, refused: "invalid_query" });
    }
  });
});

describe("høyrisiko", () => {
  it("krever jurisdiksjon, riktig jurisdiksjon og fersk verifisering; svaret bærer jurisdiksjon, dato, ferskhet, konfidens og eskalering", async () => {
    expect(await read("tax-no")).toEqual({ ok: false, refused: "jurisdiction_required" });
    expect(await read("tax-no", { jurisdictions: ["SE"] })).toEqual({ ok: false, refused: "jurisdiction_mismatch" });
    const r = await read("tax-no", { jurisdictions: ["NO"] });
    expect(r).toMatchObject({ ok: true, freshness: { state: "fresh", warning: null, confidence: 1 }, high_risk: { jurisdictions: ["NO"], as_of: "2026-11-01", confidence: 1, escalation: "professional_verification" } });
    if (r.ok) expect(r.high_risk!.last_verified_at).toEqual(r.freshness.last_verified_at);
    expect(await read("stale-high", { jurisdictions: ["NO"] })).toEqual({ ok: false, refused: "not_fresh" });
  });

  it("ved høy risiko må ALLE spurte jurisdiksjoner være dekket: svaret gjentar aldri en jurisdiksjon pakken ikke dekker", async () => {
    const rec = recorder();
    for (const jurisdictions of [["NO", "SE"], ["SE", "NO"], ["NO", "DK", "SE"]]) {
      expect(await readExpertPack(rec.deps, caller(), { expert_id: "tax-no", section: "claims", jurisdictions }), jurisdictions.join()).toEqual({ ok: false, refused: "jurisdiction_mismatch" });
    }
    expect(rec.uses).toEqual([]);
    // en underjurisdiksjon av en dekket er dekket
    expect(await read("tax-no", { jurisdictions: ["NO", "NO-03"] })).toMatchObject({ ok: true, high_risk: { jurisdictions: ["NO", "NO-03"] } });
    // ved lav risiko holder det at pakken dekker noe av det spurte (den globale pakken dekker alt)
    expect(await read("pricing", { jurisdictions: ["NO", "SE"] })).toMatchObject({ ok: true });
  });

  it("et høyrisiko-spørsmål kan ikke besvares fra en lavrisikopakke", async () => {
    expect(await read("pricing", { risk_class: "high", jurisdictions: ["NO"] })).toEqual({ ok: false, refused: "risk_below_task" });
  });

  it("søk: høyrisiko krever jurisdiksjon; en lavrisiko-oppgave viser høyrisikopakken merket `requires_jurisdiction`", async () => {
    expect(await search({ risk_class: "high" })).toMatchObject({ ok: false, refused: "jurisdiction_required" });
    const r = await search({ domains: ["tax_no"] });
    expect(r.ok && r.results.map((x) => [x.expert_id, x.requires_jurisdiction])).toEqual([["tax-no", true]]);
    const high = await search({ domains: ["tax_no", "pricing"], risk_class: "high", jurisdictions: ["NO"] });
    expect(high.ok && high.results.map((x) => x.expert_id)).toEqual(["tax-no"]);
  });
});

describe("synlighet per rom og kanal", () => {
  it("selskapspakke: kun i business-rommet på en kanal som viser beskyttede data", async () => {
    expect(await read("co-pack")).toMatchObject({ ok: true, expert: { protected: true, scope: "company" } });
    for (const who of [{ memory_space: "personal" }, { memory_space: "home" }, { protected_channel: false }]) {
      expect(await read("co-pack", {}, who), JSON.stringify(who)).toEqual({ ok: false, refused: "not_available" });
      expect(foundIds(await search({}, who)), JSON.stringify(who)).not.toContain("co-pack");
    }
  });

  it("privat pakke: kun eieren av den, i personlig rom, på beskyttet kanal", async () => {
    const own = { memory_space: "personal" };
    expect(await read("my-pack", {}, own)).toMatchObject({ ok: true, expert: { protected: true, scope: "private" } });
    for (const who of [{ memory_space: "business" }, { ...own, protected_channel: false }, { ...own, person_id: PERSON_2 }]) {
      expect(await read("my-pack", {}, who), JSON.stringify(who)).toEqual({ ok: false, refused: "not_available" });
    }
  });

  it("uten brukbart medlemskap finnes ingenting", async () => {
    expect(await read("pricing", {}, { person_id: "person-ghost" })).toEqual({ ok: false, refused: "not_available" });
    expect(await search({}, { person_id: "person-ghost" })).toEqual({ ok: true, results: [], uncovered_domains: [], uncovered_jurisdictions: [] });
  });

  it("annet medlem i samme tenant får globale og selskapspakker, ikke den private", async () => {
    const ids = foundIds(await search({ limit: 5, domains: ["pricing", "co_pack", "my_pack"] }, { person_id: PERSON_2 }));
    expect(ids).toEqual(["co-pack", "pricing"]);
  });
});

describe("bruk-tids-porten `excludeAtUse` (lasterens ene kontrollpunkt; EX4-kontrollen kobles på her)", () => {
  const nothing = { pack_blocked: false, sources: [], items: [] };
  const gated = (excludeAtUse: NonNullable<LookupDeps["excludeAtUse"]>): LookupDeps => recorder({ excludeAtUse }).deps;
  const searched = (deps: LookupDeps): Promise<SearchOutcome> => searchExpertPacks(deps, caller(), { domains: ["pricing"] });

  it("spørres for hver versjon som skal vises, både i søk og lesing, med pakken, klokken og versjons-ID-en", async () => {
    const asked: unknown[] = [];
    const deps = gated((pack, now, version) => {
      asked.push([pack.expert.expert_id, now instanceof Date, version]);
      return nothing;
    });
    await searched(deps);
    await read("pricing", {}, {}, deps);
    const version = { expert_id: "pricing", version_id: refs.get("pricing")!.version_id, canonical_json: expect.stringContaining('"pricing"'), compile_report_digest: expect.stringMatching(/\S/) };
    expect(asked).toEqual([["pricing", true, version], ["pricing", true, version]]);
  });

  it("`pack_blocked` holder hele versjonen tilbake: ikke i søket, ikke lesbar, ingen bruk registrert", async () => {
    const rec = recorder({ excludeAtUse: () => ({ ...nothing, pack_blocked: true }) });
    expect(await readExpertPack(rec.deps, caller(), { expert_id: "pricing", section: "claims" })).toEqual({ ok: false, refused: "unsafe_content" });
    expect(await searched(rec.deps)).toMatchObject({ ok: true, results: [] });
    expect(rec.uses).toEqual([]);
  });

  it("en utelukket kilde tar med seg alt som hviler på den, i lesing og tellere", async () => {
    const deps = gated(() => ({ ...nothing, sources: ["src-gov"] }));
    const claims = await read("pricing", {}, {}, deps);
    expect(claims.ok && claims.units.map((u) => u.ref)).toEqual(["c-002"]);
    const sources = await read("pricing", { section: "sources" }, {}, deps);
    expect(sources.ok && sources.units.map((u) => u.ref)).toEqual(["src-std"]);
    const found = await searched(deps);
    expect(found.ok && found.results[0]?.counts).toMatchObject({ claims: 1, procedures: 0, sources: 1 });
  });

  it("et utelukket element fjernes; utelukkes alle claims, nektes versjonen", async () => {
    const noProcedure = gated(() => ({ ...nothing, items: [{ kind: "procedure" as const, id: "p-001" }] }));
    const found = await searched(noProcedure);
    expect(found.ok && found.results[0]?.counts).toMatchObject({ claims: 3, procedures: 0 });
    const noClaim = gated(() => ({ ...nothing, items: [{ kind: "claim" as const, id: "c-001" }, { kind: "claim" as const, id: "c-002" }] }));
    expect(await read("pricing", {}, {}, noClaim)).toEqual({ ok: false, refused: "unsafe_content" });
  });

  it("en port som kaster eller svarer med ukjent form lukker: intet innhold og ingen bruk", async () => {
    const answers: unknown[] = [undefined, null, {}, { pack_blocked: "no", sources: [], items: [] }, { pack_blocked: false, sources: [1], items: [] }, { pack_blocked: false, sources: [], items: [{ kind: "claim" }] }, { pack_blocked: false, sources: [], items: [{ kind: "step", id: "s-1" }] }, { pack_blocked: false, sources: [], items: [null] }, Promise.resolve(nothing)];
    const ports = [() => { throw new Error("boom"); }, ...answers.map((a) => () => a)];
    for (const port of ports) {
      const rec = recorder({ excludeAtUse: port as never });
      expect(await readExpertPack(rec.deps, caller(), { expert_id: "pricing", section: "claims" }), String(port)).toEqual({ ok: false, refused: "unsafe_content" });
      expect(rec.uses).toEqual([]);
    }
  });
});

describe("søk", () => {
  it("sammendrag av synlige, gyldige pakker - ingen innholdstekst, ingen avslagsgrunner", async () => {
    const r = await search({ domains: ["pricing", "co_pack"], limit: 5 });
    if (!r.ok) throw new Error(r.refused);
    expect(r.results.map((x) => x.expert_id)).toEqual(["pricing", "co-pack"]);
    expect(r.results[0]).toEqual({
      expert_id: "pricing", version_id: refs.get("pricing")!.version_id, title: "Pricing basics", domain: "pricing", jurisdictions: ["GLOBAL"], risk_class: "low", scope: "global", protected: false,
      freshness_state: "unknown", confidence: 0.5, warnings: ["unknown"], requires_jurisdiction: false,
      counts: { claims: 3, procedures: 1, checklists: 0, decision_trees: 0, examples: 0, known_unknowns: 0, sources: 2 }
    });
    expect(JSON.stringify(r)).not.toContain("list price");
    expect(JSON.stringify(r)).not.toMatch(/rejected|dropped/);
    expect(r.uncovered_domains).toEqual([]);
  });

  it("uten domener søkes alle synlige domener; `limit` begrenser; ukjent domene meldes udekket", async () => {
    const all = await search({ limit: 5 });
    expect(foundIds(all)).toEqual(["co-pack", "pricing", "sup-pack", "tax-no"]);
    const two = await search({ limit: 2 });
    expect(two.ok && two.results.length).toBe(2);
    // en valgt, men ikke visbar pakke (utløpte claims) teller ikke mot grensen
    const none = await search({ domains: ["quantum_law"] });
    expect(none).toMatchObject({ ok: true, results: [], uncovered_domains: ["quantum_law"] });
  });

  it("tilbakekalte, upubliserte, utløpte og rettighetsugyldige pakker er ikke i søket", async () => {
    const r = await search({ domains: ["recalled_pack", "unpublished_pack", "expired_claims", "expired_licence", "newest_pack"] });
    expect(r).toMatchObject({ ok: true, results: [] });
  });

  it("dekningen regnes av ALLE pakker som kan åpnes, ikke bare de som vises, og svaret sier fra når det finnes flere", async () => {
    const many = await search({ domains: ["pricing", "co_pack", "sup_pack", "tax_no", "quantum_law"], limit: 3 });
    expect(many).toMatchObject({ ok: true, more_results: true, uncovered_domains: ["quantum_law"] });
    expect(many.ok && many.results.length).toBe(3);
    expect(await search({ limit: 2 })).toMatchObject({ ok: true, more_results: true, uncovered_domains: [] });
    const one = await search({ domains: ["pricing"] });
    expect(one.ok && "more_results" in one).toBe(false);
  });

  it("bruken merkes med rommet lesingen skjedde i", async () => {
    const rec = recorder();
    expect(await readExpertPack(rec.deps, caller({ memory_space: "personal" }), { expert_id: "pricing", section: "claims" })).toMatchObject({ ok: true });
    expect(rec.uses).toMatchObject([{ memory_space: "personal" }]);
  });

  it("jurisdiksjoner som dekkes av en pakke utenfor lista meldes ikke som udekket", async () => {
    await publish("tax-se", pack("tax-se", { risk_class: "high", jurisdictions: ["SE"] }), { verified: true });
    const asked = { domains: ["tax_no", "tax_se"], risk_class: "high" as const };
    const first = await search({ ...asked, jurisdictions: ["SE", "NO"], limit: 1 });
    expect(first).toMatchObject({ ok: true, more_results: true, uncovered_domains: [], uncovered_jurisdictions: [] });
    expect(first.ok && first.results.length).toBe(1);
    const all = await search({ ...asked, jurisdictions: ["SE", "NO", "DK"], limit: 5 });
    expect(all).toMatchObject({ ok: true, uncovered_jurisdictions: ["DK"] });
    expect(all.ok && "more_results" in all).toBe(false);
  });
});

// Egne pakker publiseres inne i testene her (nederst), så søkene over ikke påvirkes av dem.
describe("vakter rundt lesingen", () => {
  it("en selskapspakke hvis kilder bare kan deles i selskapet kan leses og søkes i business-rommet, aldri i personal", async () => {
    const draft = draftPack({ expert_id: "co-internal", domain: "co_internal", scope: companyScope(T_A) });
    draft["sources"] = [publicSource("src-int", { kind: "company_internal", evidence_class: "internal_company", origin_ref: `company:${T_A}`, rights: rights({ redistribution: "company", export: "denied" }) })];
    draft["claims"] = [claim("c-001", { evidence_refs: ["src-int"], taint: { evidence_class: "internal_company", origin_ref: `company:${T_A}` }, evidence_scope: "company" })];
    draft["procedures"] = [];
    draft["changelog"] = [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-001"], from_version_id: null }];
    await publish("co-internal", draft);
    const business = await read("co-internal");
    expect(business).toMatchObject({ ok: true, expert: { protected: true, scope: "company" } });
    if (business.ok) expect(business.units.map((u) => [u.ref, u.protected])).toEqual([["c-001", true]]);
    expect(foundIds(await search({ domains: ["co_internal"] }))).toEqual(["co-internal"]);
    expect(await read("co-internal", {}, { memory_space: "personal" })).toEqual({ ok: false, refused: "not_available" });
  });

  it("høyrisikosvaret bærer den ELDSTE datoen blant claimene, og bruksraden den effektive risikoen", async () => {
    const draft = draftPack({ expert_id: "tax-dated", domain: "tax_dated", risk_class: "high", jurisdictions: ["NO"] });
    (draft["claims"] as Raw[])[1] = claim("c-002", { statement: "A tier needs a clear buyer segment (v1).", evidence_refs: ["src-std"], as_of: "2026-09-15" });
    await publish("tax-dated", draft, { verified: true });
    const rec = recorder();
    const r = await readExpertPack(rec.deps, caller(), { expert_id: "tax-dated", section: "claims", jurisdictions: ["NO"] });
    expect(r).toMatchObject({ ok: true, high_risk: { as_of: "2026-09-15" } });
    expect(rec.uses).toMatchObject([{ risk_class: "high" }]);
  });

  it("utelatte enheter meldes (`removed_units`)", async () => {
    const branches = Array.from({ length: 20 }, (_, i) => ({ when: { fact: "tiers", op: "in", value: Array.from({ length: 10 }, (_, j) => `option ${i}-${j} ${"x".repeat(40)}`) }, next_node_id: "n-2" }));
    const draft = draftPack({ expert_id: "big-tree", domain: "big_tree" });
    draft["decision_trees"] = [{ tree_id: "t-1", title: "Tree", root_node_id: "n-1", jurisdictions: ["GLOBAL"], as_of: "2026-11-01", nodes: [{ node_id: "n-1", kind: "question", text: "How many tiers?", branches, escalation: "none" }, { node_id: "n-2", kind: "outcome", text: "One tier.", branches: [], escalation: "none" }], claim_refs: ["c-001"], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global" }];
    await publish("big-tree", draft);
    expect(await read("big-tree", { section: "decision_trees" })).toMatchObject({ ok: true, units: [], total_units: 3, removed_units: 3 });
  });

  it("en tilbakekalling mellom lasting og levering stopper leveringen", async () => {
    const ref = await publish("race-late", pack("race-late-pack"));
    const rec = recorder({
      recordUse: async () => {
        const recallId = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
        await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recallId));
        return true;
      }
    });
    expect(await readExpertPack(rec.deps, caller(), { expert_id: "race-late-pack", section: "claims" })).toEqual({ ok: false, refused: "recalled" });
  });

  it("ved høy risiko teller GLOBAL ikke for de spurte: en pakke for GLOBAL og NO besvarer ikke et spørsmål om NO og SE", async () => {
    await publish("tax-global", draftPack({ expert_id: "tax-global", domain: "tax_global", risk_class: "high", jurisdictions: ["GLOBAL", "NO"] }), { verified: true });
    const rec = recorder();
    expect(await readExpertPack(rec.deps, caller(), { expert_id: "tax-global", section: "claims", jurisdictions: ["NO", "SE"] })).toEqual({ ok: false, refused: "jurisdiction_mismatch" });
    expect(rec.uses).toEqual([]);
    // samme pakke besvarer det den dekker (testen over er ikke vakuøs)
    expect(await read("tax-global", { jurisdictions: ["NO"] })).toMatchObject({ ok: true, high_risk: { jurisdictions: ["NO"] } });
  });

  it("delene av en delt gruppe merkes `group_ok` kun når `cloudSafeUnit` sier ja; uten den eller ved kast aldri, og lesingen går likevel", async () => {
    const marks = async (cloudSafeUnit: LookupDeps["cloudSafeUnit"]) => {
      const r = await read("pricing", { section: "procedures", limit: 2 }, {}, recorder(cloudSafeUnit === undefined ? {} : { cloudSafeUnit }).deps);
      if (!r.ok) throw new Error(r.refused);
      return r.units.map((u) => [u.ref, u.partial === true, u.group_ok === true]);
    };
    expect(await marks(() => true)).toEqual([["p-001", true, true], ["pre-1", true, true]]);
    for (const none of [undefined, () => false, () => { throw new Error("predicate failed"); }]) {
      expect(await marks(none)).toEqual([["p-001", true, false], ["pre-1", true, false]]);
    }
  });

  it("kan tilstanden ikke leses på nytt etter registreringen, leveres ingenting", async () => {
    let registered = false;
    let afterwards = 0;
    // databasen faller bort etter at bruken er registrert: den nye lesingen av tilstanden kan ikke gjennomføres
    const failing = { connect: async () => { if (registered) { afterwards += 1; throw new Error("db down"); } return h.db.appPool.connect(); } } as unknown as LookupDeps["pool"];
    const rec = recorder({ pool: failing, recordUse: async () => { registered = true; return true; } });
    expect(await readExpertPack(rec.deps, caller(), { expert_id: "pricing", section: "claims" })).toEqual({ ok: false, refused: "integrity" });
    expect(afterwards).toBeGreaterThan(0);
  });
});

// Egne pakker igjen (nederst): den ekte Q-26-regelen prøves i apps/api; her er støtteregelen en stubb, så det er koblingen til kontrollen som testes.
describe("verifikasjonen ved bruk (`verificationAtUse`, WP-EX4 koblet på lasteren)", () => {
  const met: SupportEvaluator = () => ({ met: true, reason: "ok" });
  const twoSources: SupportEvaluator = (evidence) => (evidence.length >= 2 ? { met: true, reason: "ok" } : { met: false, reason: "rule_not_met" });
  const none: SupportEvaluator = () => ({ met: false, reason: "rule_not_met" });
  const gated = (support: SupportEvaluator): Recorder => recorder({ excludeAtUse: verificationAtUse(support) });
  const search1 = (rec: Recorder, domain: string): Promise<SearchOutcome> => searchExpertPacks(rec.deps, caller(), { domains: [domain] });

  beforeAll(async () => {
    const mixed = draftPack({ expert_id: "vfy-mixed", domain: "vfy_mixed" });
    (mixed["claims"] as Raw[])[0] = claim("c-001", { statement: "Backed by two sources.", evidence_refs: ["src-gov", "src-std"] });
    await publish("vfy-mixed", mixed);
    const soft = draftPack({ expert_id: "vfy-removed", domain: "vfy_removed" });
    (soft["claims"] as Raw[])[0] = claim("c-001", { statement: `The fee is fix${String.fromCodePoint(0x00ad)}ed.` });
    await publish("vfy-removed", soft);
    await publish("vfy-ok", supportedDraft({ expert_id: "vfy-ok", domain: "vfy_ok" }));
    const point = draftPack({ expert_id: "vfy-point", domain: "vfy_point" });
    (point["claims"] as Raw[])[0] = claim("c-001", { kind: "heuristic", statement: "Backed by two sources.", evidence_refs: ["src-gov", "src-std"] });
    (point["claims"] as Raw[])[1] = claim("c-002", { kind: "heuristic", statement: "Backed by one source.", evidence_refs: ["src-std"] });
    (point["claims"] as Raw[]).push(claim("c-004", { statement: "Also backed by two sources.", evidence_refs: ["src-gov", "src-std"] }));
    point["known_unknowns"] = [{ unknown_id: "u-dis", kind: "disputed", description: "Public sources disagree.", jurisdictions: ["GLOBAL"], claim_refs: ["c-001", "c-002"], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global" }];
    (point["changelog"] as Raw[])[0]!["affected_ids"] = ["c-001", "c-002", "c-003", "c-004"];
    await publish("vfy-point", point);
  });

  it("faller en claim i et omstridt punkt på verifikasjonen, holdes de andre i punktet tilbake også (aldri uten forbeholdet)", async () => {
    const r = await read("vfy-point", {}, {}, gated(twoSources).deps);
    expect(r.ok && r.units.map((u) => u.ref)).toEqual(["c-004"]);
    const found = await search1(gated(twoSources), "vfy_point");
    expect(found.ok && found.results[0]?.counts).toMatchObject({ claims: 1, known_unknowns: 0 });
    const open = await read("vfy-point");
    expect(open.ok && open.units.map((u) => u.ref)).toEqual(["c-001", "c-002", "c-003", "c-004"]);
  });

  it("kan kompileringskontrollen ikke kjøres, holdes hele versjonen tilbake (aldri «ingen innvending»)", async () => {
    const loaded = await read("vfy-ok");
    if (!loaded.ok) throw new Error(loaded.refused);
    const pack = parseExpertPack(supportedDraft({ expert_id: "vfy-ok", domain: "vfy_ok" }));
    if (!pack.ok) throw new Error("fixture does not parse");
    expect(verificationAtUse(met)(pack.pack, NOW, { expert_id: "vfy-ok", version_id: loaded.expert.version_id, canonical_json: "{", compile_report_digest: "x" })).toEqual({ pack_blocked: true, sources: [], items: [] });
  });

  it("består alt, er svaret identisk med uten porten (lesing og søk)", async () => {
    for (const section of ["claims", "sources", "procedures"]) {
      const rec = gated(met);
      expect(await read("vfy-ok", { section }, {}, rec.deps)).toEqual(await read("vfy-ok", { section }));
      expect(rec.uses).toHaveLength(1);
    }
    const rec = gated(met);
    expect(await search1(rec, "vfy_ok")).toEqual(await search({ domains: ["vfy_ok"] }));
  });

  it("claims uten tilstrekkelig støtte holdes tilbake (med alt som hviler på dem), resten leveres", async () => {
    const r = await read("vfy-mixed", {}, {}, gated(twoSources).deps);
    expect(r.ok && r.units.map((u) => u.ref)).toEqual(["c-001"]);
    const found = await search1(gated(twoSources), "vfy_mixed");
    expect(found.ok && found.results[0]?.counts).toMatchObject({ claims: 1, procedures: 0 });
    // uten porten er alt tre claims (testen over er ikke vakuøs)
    const open = await read("vfy-mixed");
    expect(open.ok && open.units.map((u) => u.ref)).toEqual(["c-001", "c-002", "c-003"]);
  });

  it("er ingen claim støttet, nektes versjonen: ikke i søket, ikke lesbar, ingen bruk registrert", async () => {
    const rec = gated(none);
    expect(await read("vfy-ok", {}, {}, rec.deps)).toEqual({ ok: false, refused: "unsafe_content" });
    expect(await search1(rec, "vfy_ok")).toMatchObject({ ok: true, results: [] });
    expect(rec.uses).toEqual([]);
  });

  it("en lagret versjon der kompileringen fjernet noe (`compile_changed`) holdes tilbake i sin helhet, som ved publisering og eksport", async () => {
    const rec = gated(met);
    expect(await read("vfy-removed", {}, {}, rec.deps)).toEqual({ ok: false, refused: "unsafe_content" });
    expect(await search1(rec, "vfy_removed")).toMatchObject({ ok: true, results: [] });
    expect(rec.uses).toEqual([]);
    expect(await read("vfy-removed")).toMatchObject({ ok: true });
  });

  it("kaster støtteregelen, nektes versjonen", async () => {
    const rec = gated(() => {
      throw new Error("rule failed");
    });
    expect(await read("vfy-ok", {}, {}, rec.deps)).toEqual({ ok: false, refused: "unsafe_content" });
    expect(rec.uses).toEqual([]);
  });
});
