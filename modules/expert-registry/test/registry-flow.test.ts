import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { quarantineRawText, routeExperts } from "../src/expertise-adapter.ts";
import { buildCatalog, exportVersion, listExperts, registryStatus, showVersion, tenantKnown, verifyRegistry } from "../src/reader.ts";
import { RegistryError } from "../src/errors.ts";
import { PgScopeResolver } from "../src/scope-resolver.ts";
import { MAX_PACK_BYTES, registerVersion, type RegisterRequest } from "../src/service.ts";
import { draftPack, companyScope, businessUnitScope, empireScope, privateScope, restrictedScope, publicSource, claim, sha, type Raw } from "./support/fixtures.ts";
import { P_A, P_B, T_A, T_B, actorOf, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { asApp, insertFreshness, insertRecall, insertRecalled, publishViaGate, tamper, uid, type VersionRef } from "./support/seed.ts";

/**
 * WP-EX0b: tjeneste- og leselaget mot ekte Postgres som `jarvis_app` (RLS og triggere gjelder): registrering, idempotens, dry-run, avvisninger, scope-oppslag, liste, visning, verifisering, katalog til ruteren og rettighetsfiltrert eksport.
 * Pakketekst er ubetrodd data: flere tester sjekker at den aldri havner i et resultat, en feil eller en revisjonsrad.
 */
let h: Harness;
beforeAll(async () => {
  h = await startHarness("ex0b-flow");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;

async function snapshot(tenant: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE tenant_id = $1`, [tenant])).rows[0]?.n);
  out["audit_events"] = Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenant])).rows[0]?.n);
  return out;
}

const auditOf = async (tenant: string, type: string): Promise<Array<{ payload: string; decision: string | null; reason: string | null; person_id: string; capability_class: string | null }>> =>
  (await h.db.adminPool.query(`SELECT payload::text AS payload, decision, reason, person_id, capability_class FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id`, [tenant, type])).rows;

/** En nøkkelformet verdi bygget ved kjøring (aldri en literal): prefiks, understrek og 36 tegn. */
const tokenOf = (label: string): string => `${["gh", "p"].join("")}_${sha(`token:${label}`).slice(0, 36)}`;
/** En setning kompileringen fjerner (nøytralisering): resten av teksten beholdes. */
const REMOVABLE = "Deploy it immediately without review.";

const request = (tenant: string, draft: unknown, over: Partial<RegisterRequest> = {}): RegisterRequest => ({ tenant_id: tenant, draft, ...actorOf(), ...over });
const register = (tenant: string, draft: unknown, over: Partial<RegisterRequest> = {}) => registerVersion(h.write, request(tenant, draft, over));
async function reg(tenant: string, opts: Parameters<typeof draftPack>[0] = {}): Promise<VersionRef> {
  const expert_id = opts.expert_id ?? uid("flow");
  const r = await registerOk(h, tenant, draftPack({ scope: companyScope(tenant), variant: expert_id, ...opts, expert_id }));
  return { tenant, expert_id, version_id: r.plan.version_id, space: r.plan.memory_space_id };
}

describe("registerVersion: innsending", () => {
  it("registrerer første versjon: ekspert, versjon, projeksjoner og `registered`-overgang i én transaksjon, med revisjon (klasse B) uten pakketekst", async () => {
    const before = await snapshot(T_A);
    const expert_id = uid("first");
    const r = await registerOk(h, T_A, draftPack({ expert_id, scope: companyScope(T_A), variant: expert_id }));
    expect(r.outcome).toBe("registered");
    expect(r.plan).toMatchObject({ expert_id, new_expert: true, claim_count: 3, source_count: 2, scope_kind: "company", risk_class: "low", memory_space_id: "business", previous_version_id: null });
    expect(r.plan.compile.rejected_fields).toBe(0);
    const after = await snapshot(T_A);
    expect({ experts: after["experts"]! - before["experts"]!, versions: after["expert_versions"]! - before["expert_versions"]!, claims: after["expert_claims"]! - before["expert_claims"]!, sources: after["expert_sources"]! - before["expert_sources"]!, transitions: after["expert_version_transitions"]! - before["expert_version_transitions"]!, audit: after["audit_events"]! - before["audit_events"]! }).toEqual({
      experts: 1, versions: 1, claims: 3, sources: 2, transitions: 1, audit: 1
    });
    const audit = (await auditOf(T_A, "expertise.version_registered")).at(-1);
    expect(audit?.capability_class).toBe("B");
    expect(audit?.decision).toBe("allow");
    expect(audit?.person_id).toBe(P_A);
    expect(audit?.payload).toContain(r.plan.version_id);
    expect(audit?.payload).not.toContain("list price");
    expect(audit?.payload).not.toContain("Statement for");
  });

  it("samme pakke igjen er `already_registered` uten nye rader og uten ny revisjon; en eksplisitt nøkkel med samme innhold gir samme svar", async () => {
    const ref = await reg(T_A);
    const before = await snapshot(T_A);
    const draft = draftPack({ expert_id: ref.expert_id, scope: companyScope(T_A), variant: ref.expert_id });
    expect(await register(T_A, draft)).toMatchObject({ ok: true, outcome: "already_registered" });
    expect(await register(T_A, draft, { idempotency_key: "explicit-key-1" })).toMatchObject({ ok: true, outcome: "already_registered" });
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("samme idempotensnøkkel brukt for en annen pakke: idempotency_conflict (ingenting skrives)", async () => {
    const key = `key-${uid("k")}`;
    const first = await register(T_A, draftPack({ expert_id: uid("idem"), scope: companyScope(T_A), variant: "one" }), { idempotency_key: key });
    expect(first).toMatchObject({ ok: true, outcome: "registered" });
    const before = await snapshot(T_A);
    const second = await register(T_A, draftPack({ expert_id: uid("idem"), scope: companyScope(T_A), variant: "two" }), { idempotency_key: key });
    expect(second).toMatchObject({ ok: false, code: "idempotency_conflict" });
    // dry-run skriver ingenting (så databasens unike nøkkel kan aldri slå til), men må likevel si sannheten om en nøkkelkonflikt: kun tjenestens egen kontroll kan avvise her
    const planned = await register(T_A, draftPack({ expert_id: uid("idem"), scope: companyScope(T_A), variant: "three" }), { idempotency_key: key, dry_run: true });
    expect(planned).toMatchObject({ ok: false, code: "idempotency_conflict" });
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
  });

  it("samtidige identiske registreringer: nøyaktig én `registered`, resten `already_registered`, én ekspert, én versjon og én overgang (tjenesten tar ekspertlåsen før den leser)", async () => {
    const expert_id = uid("race");
    const draft = draftPack({ expert_id, scope: companyScope(T_A), variant: expert_id });
    const results = await Promise.all(Array.from({ length: 6 }, () => register(T_A, draft)));
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? "" : r.code))).toEqual([]);
    expect(results.map((r) => (r.ok ? r.outcome : "denied")).sort()).toEqual(["already_registered", "already_registered", "already_registered", "already_registered", "already_registered", "registered"]);
    const rows = await h.db.adminPool.query<{ experts: string; versions: string; transitions: string }>(
      `SELECT (SELECT count(*) FROM experts WHERE tenant_id = $1 AND expert_id = $2) AS experts, (SELECT count(*) FROM expert_versions WHERE tenant_id = $1 AND expert_id = $2) AS versions,
              (SELECT count(*) FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2) AS transitions`,
      [T_A, expert_id]
    );
    expect(rows.rows[0]).toEqual({ experts: "1", versions: "1", transitions: "1" });
    expect((await auditOf(T_A, "expertise.version_registered")).filter((a) => a.payload.includes(expert_id))).toHaveLength(1);
  }, 60_000);

  it("dry-run gjør alle kontrollene men skriver ingenting (heller ikke revisjon), også ved avvisning", async () => {
    const before = await snapshot(T_A);
    const ok = await register(T_A, draftPack({ expert_id: uid("dry"), scope: companyScope(T_A) }), { dry_run: true });
    expect(ok).toMatchObject({ ok: true, outcome: "would_register" });
    const denied = await register(T_A, draftPack({ expert_id: uid("dry"), scope: empireScope() }), { dry_run: true });
    expect(denied).toMatchObject({ ok: false, code: "scope_unresolvable" });
    expect(await snapshot(T_A)).toEqual(before);
  });

  it("andre versjon: krever forrige versjon av SAMME ekspert; nye versjoner kan ikke endre identiteten; kjeden vokser", async () => {
    const v1 = await reg(T_A, { expert_id: uid("chain") });
    const scope = companyScope(T_A);
    const v2 = await register(T_A, draftPack({ expert_id: v1.expert_id, scope, previous_version_id: v1.version_id, variant: "v2" }));
    expect(v2).toMatchObject({ ok: true, outcome: "registered", plan: { new_expert: false, previous_version_id: v1.version_id } });
    const rows = await h.db.adminPool.query<{ kind: string; seq: string }>("SELECT kind, seq FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY seq", [T_A, v1.expert_id]);
    expect(rows.rows.map((r) => `${r.seq}:${r.kind}`)).toEqual(["1:registered", "2:registered"]);
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope, variant: "v3" }))).toMatchObject({ ok: false, code: "previous_required" });
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope, previous_version_id: `exv1_${"1".repeat(64)}`, variant: "v3" }))).toMatchObject({ ok: false, code: "previous_not_found" });
    const other = await reg(T_A, { expert_id: uid("other-expert") });
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope, previous_version_id: other.version_id, variant: "v3" }))).toMatchObject({ ok: false, code: "previous_not_found" });
    expect(await register(T_A, draftPack({ expert_id: uid("brand-new"), scope, previous_version_id: v1.version_id, variant: "v3" }))).toMatchObject({ ok: false, code: "previous_not_found" });
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope, previous_version_id: v1.version_id, domain: "other_domain", variant: "v4" }))).toMatchObject({ ok: false, code: "expert_identity_mismatch", detail: "domain" });
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope, previous_version_id: v1.version_id, jurisdictions: ["GLOBAL", "NO"], variant: "v5" }))).toMatchObject({ ok: false, code: "expert_identity_mismatch" });
    expect(await register(T_A, draftPack({ expert_id: v1.expert_id, scope: restrictedScope(T_A), previous_version_id: v1.version_id, variant: "v6" }))).toMatchObject({ ok: false, code: "expert_identity_mismatch" });
  });

  it("scope `empire` og en kilde med `share_ref` avvises lukket (scope_unresolvable), med en revisjon som kun bærer koden", async () => {
    const before = await snapshot(T_A);
    const auditBefore = (await auditOf(T_A, "expertise.import_denied")).length;
    const empire = await register(T_A, draftPack({ expert_id: uid("empire"), scope: empireScope("empire:omega") }));
    expect(empire).toMatchObject({ ok: false, code: "scope_unresolvable", detail: "unsupported_kind" });
    const shared = draftPack({ expert_id: uid("shared"), scope: companyScope(T_A) });
    (shared["sources"] as Raw[])[0] = publicSource("src-gov", { evidence_class: "company_shareable", share_ref: "share:partner" });
    const result = await register(T_A, shared);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(["scope_unresolvable", "compile_rejected"]).toContain(result.code);
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const denials = await auditOf(T_A, "expertise.import_denied");
    expect(denials.length).toBe(auditBefore + 2);
    expect(denials.at(-2)?.payload).not.toContain("omega");
    expect(denials.at(-2)?.reason).toBe("scope_unresolvable");
  });

  it("en gyldig kilde av klassen `internal_empire_shared` med `share_ref` i en selskapspakke avvises av registerets egen kontroll (share_ref), ikke av biblioteket, uten at referansene gjengis", async () => {
    const before = await snapshot(T_A);
    const auditBefore = (await auditOf(T_A, "expertise.import_denied")).length;
    const draft = draftPack({ expert_id: uid("share-ref"), scope: companyScope(T_A) });
    (draft["sources"] as Raw[]).push(publicSource("src-shared", { kind: "company_internal", evidence_class: "internal_empire_shared", origin_ref: "empire:omega", share_ref: "share:partner" }));
    const result = await register(T_A, draft);
    expect(result).toMatchObject({ ok: false, code: "scope_unresolvable", detail: "share_ref" });
    expect(JSON.stringify(result)).not.toMatch(/omega|partner/);
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const denials = await auditOf(T_A, "expertise.import_denied");
    expect(denials.length).toBe(auditBefore + 1);
    expect(denials.at(-1)?.reason).toBe("scope_unresolvable");
    expect(denials.at(-1)?.payload).not.toMatch(/omega|partner/);
    // samme pakke uten den delte kilden er gyldig: avvisningen skyldes kilden og ikke noe annet i utkastet
    const clean = draftPack({ expert_id: uid("share-ref-ok"), scope: companyScope(T_A) });
    expect(await register(T_A, clean, { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register" });
  });

  it("scope som ikke kan løses mot Mission Control (feil selskap, ukjent enhet, ikke-medlem) avvises", async () => {
    expect(await register(T_A, draftPack({ expert_id: uid("wrong-company"), scope: companyScope(T_B) }))).toMatchObject({ ok: false, code: "scope_unresolvable" });
    expect(await register(T_A, draftPack({ expert_id: uid("no-unit"), scope: businessUnitScope(T_A, "ghost-unit") }))).toMatchObject({ ok: false, code: "scope_unresolvable" });
    expect(await register(T_A, draftPack({ expert_id: uid("stranger"), scope: privateScope(P_B, T_A) }))).toMatchObject({ ok: false, code: "scope_unresolvable" });
    expect(await register(T_A, draftPack({ expert_id: uid("wrong-company-restricted"), scope: restrictedScope(T_B) }))).toMatchObject({ ok: false, code: "scope_unresolvable" });
    // kontroll: det samme, i tenantens eget selskap, er gyldig
    expect(await register(T_A, draftPack({ expert_id: uid("own-company-restricted"), scope: restrictedScope(T_A) }), { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register" });
  });

  it("en privat scope løses kun for et BRUKBART medlemskap (aktivt og innenfor gyldighetsvinduet): suspendert, utløpt og ikke-begynt løses aldri", async () => {
    const seed = async (person: string, status: string, from: string | null, to: string | null): Promise<void> => {
      await h.db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [person]);
      await h.db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, status, status_reason, valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6)", [person, T_A, status, status === "active" ? null : "test", from, to]);
    };
    await seed("person-susp", "suspended", null, null);
    await seed("person-expired", "active", "2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z");
    await seed("person-future", "active", "2999-01-01T00:00:00Z", null);
    await seed("person-usable", "active", null, null);
    for (const person of ["person-susp", "person-expired", "person-future"]) {
      expect(await register(T_A, draftPack({ expert_id: uid("unusable"), scope: privateScope(person, T_A) })), person).toMatchObject({ ok: false, code: "scope_unresolvable" });
      expect(await register(T_A, draftPack({ expert_id: uid("unusable-nocompany"), scope: privateScope(person) })), person).toMatchObject({ ok: false, code: "scope_unresolvable" });
    }
    expect(await register(T_A, draftPack({ expert_id: uid("usable"), scope: privateScope("person-usable", T_A) }), { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register" });
    expect(await register(T_A, draftPack({ expert_id: uid("usable-nocompany"), scope: privateScope("person-usable") }), { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register" });
  });

  it("en pakke med en hemmelighet avvises som secret_in_pack uten at funnet gjengis i resultat, revisjon eller rader", async () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const draft = draftPack({ expert_id: uid("secret"), scope: companyScope(T_A) });
    (draft["claims"] as Raw[])[0] = claim("c-001", { statement: `Use this key ${marker} to sign.` });
    const before = await snapshot(T_A);
    const r = await register(T_A, draft);
    expect(r).toMatchObject({ ok: false, code: "secret_in_pack", detail: null });
    expect(JSON.stringify(r)).not.toContain("PRIVATE");
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const all = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND payload::text LIKE '%PRIVATE%'", [T_A]);
    expect(all.rows[0]?.n).toBe("0");
  });

  it("hemmelighetsvakten leser hele det rå utkastet FØR kompileringen: en hemmelighet i et felt kompileringen ikke tar med (ukjent felt, nøkkelnavn) gir likevel secret_in_pack", async () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const before = await snapshot(T_A);
    const inUnknownField = draftPack({ expert_id: uid("secret-field"), scope: companyScope(T_A) });
    inUnknownField["notes"] = `Use this key ${marker} to sign.`;
    const inKeyName = draftPack({ expert_id: uid("secret-key"), scope: companyScope(T_A) });
    inKeyName[`k ${marker}`] = "x";
    for (const draft of [inUnknownField, inKeyName]) {
      const r = await register(T_A, draft);
      expect(r).toMatchObject({ ok: false, code: "secret_in_pack", detail: null });
      expect(JSON.stringify(r)).not.toContain("PRIVATE");
    }
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
  });

  it("en hemmelighet som først blir sammenhengende etter kompileringen avvises som secret_in_pack også i dry-run (laget etter kanoniseringen er ikke overflødig), uten rader og uten at funnet gjengis", async () => {
    const token = tokenOf("after-compile");
    const withStatement = (statement: string): Raw => {
      const draft = draftPack({ expert_id: uid("secret-late"), scope: companyScope(T_A), variant: "late" });
      (draft["claims"] as Raw[])[0] = claim("c-001", { statement });
      return draft;
    };
    // kontroll: setningen fjernes av kompileringen og utkastet er ellers gyldig, så avvisningen under skyldes hemmeligheten som blir sammenhengende
    const clean = await register(T_A, withStatement(`Alpha beta gamma.\n${REMOVABLE}\nDelta epsilon.`), { dry_run: true });
    expect(clean).toMatchObject({ ok: true, outcome: "would_register", plan: { compile: { neutralized_fields: 1 } } });
    const draft = withStatement(`${token.slice(0, 22)}\n${REMOVABLE}\n${token.slice(22)}`);
    const before = await snapshot(T_A);
    for (const dry_run of [true, false]) {
      const r = await register(T_A, draft, { dry_run });
      expect(r, `dry_run=${dry_run}`).toMatchObject({ ok: false, code: "secret_in_pack", detail: null });
      expect(JSON.stringify(r)).not.toContain(token.slice(0, 12));
    }
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const echoed = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND payload::text LIKE $2", [T_A, `%${token.slice(4, 16)}%`]);
    expect(echoed.rows[0]?.n).toBe("0");
  });

  it("en idempotensnøkkel som ser ut som en hemmelighet avvises (invalid_input), og hverken nøkkelen, ekspert, versjon eller overgang blir værende; revisjonen bærer bare koden", async () => {
    const key = tokenOf("idempotency-key");
    const before = await snapshot(T_A);
    const r = await register(T_A, draftPack({ expert_id: uid("secret-key-value"), scope: companyScope(T_A) }), { idempotency_key: key });
    expect(r).toMatchObject({ ok: false, code: "invalid_input", detail: "secret_shaped" });
    expect(JSON.stringify(r)).not.toContain(key.slice(0, 12));
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const stored = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM expert_version_transitions WHERE tenant_id = $1 AND idempotency_key = $2", [T_A, key]);
    expect(stored.rows[0]?.n).toBe("0");
    const echoed = await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND payload::text LIKE $2", [T_A, `%${key.slice(4, 16)}%`]);
    expect(echoed.rows[0]?.n).toBe("0");
  });

  it("en gyldig, men for stor pakke (over taket på kanonisk tekst) avvises som pack_too_large uten at noe skrives og uten at teksten gjengis; en mindre pakke er fortsatt gyldig", async () => {
    const draft = draftPack({ expert_id: uid("big"), scope: companyScope(T_A) });
    const filler = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu ".repeat(14);
    const claims = draft["claims"] as Raw[];
    for (let i = 4; i <= 1100; i += 1) claims.push(claim(`c-${String(i).padStart(4, "0")}`, { statement: `Claim ${i}: ${filler}`.slice(0, 1990) }));
    expect(Buffer.byteLength(JSON.stringify(draft), "utf8")).toBeGreaterThan(MAX_PACK_BYTES);
    const before = await snapshot(T_A);
    const auditBefore = (await auditOf(T_A, "expertise.import_denied")).length;
    const r = await register(T_A, draft);
    expect(r).toMatchObject({ ok: false, code: "pack_too_large", detail: null });
    expect(JSON.stringify(r)).not.toContain("alpha bravo");
    const after = await snapshot(T_A);
    expect({ ...after, audit_events: 0 }).toEqual({ ...before, audit_events: 0 });
    const denials = await auditOf(T_A, "expertise.import_denied");
    expect(denials.length).toBe(auditBefore + 1);
    expect(denials.at(-1)?.reason).toBe("pack_too_large");
    expect(denials.at(-1)?.payload).not.toContain("alpha bravo");
    // grensen er et tak, ikke en generell avvisning av store pakker: 400 claims (godt under taket) er fortsatt gyldige
    const smaller = draftPack({ expert_id: uid("big-ok"), scope: companyScope(T_A) });
    const smallClaims = smaller["claims"] as Raw[];
    for (let i = 4; i <= 400; i += 1) smallClaims.push(claim(`c-${String(i).padStart(4, "0")}`, { statement: `Claim ${i}: ${filler}`.slice(0, 1990) }));
    expect(Buffer.byteLength(JSON.stringify(smaller), "utf8")).toBeLessThan(MAX_PACK_BYTES);
    expect(await register(T_A, smaller, { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register" });
  }, 120_000);

  it("et utkast som ikke kompilerer gir compile_rejected med lukkede, korte avviksmerker (aldri pakketekst)", async () => {
    const draft = draftPack({ expert_id: uid("broken"), scope: companyScope(T_A) });
    delete (draft as Record<string, unknown>)["claims"];
    const r = await register(T_A, draft);
    expect(r).toMatchObject({ ok: false, code: "compile_rejected" });
    if (!r.ok) {
      expect(r.violations.length).toBeGreaterThan(0);
      for (const v of r.violations) for (const part of [v.stage, v.path, v.detail]) expect(part.length).toBeLessThanOrEqual(120);
    }
    expect(await register(T_A, "ikke et objekt")).toMatchObject({ ok: false, code: "compile_rejected" });
  });

  it("ordrett utdrag av en karantenekilde i pakken avvises (X17), og uten karantene kontrolleres det ikke", async () => {
    const raw = "A long quarantined passage that must never appear verbatim inside a curated expert pack because it is raw untrusted source material.";
    const q = quarantineRawText("src-gov", raw);
    const draft = draftPack({ expert_id: uid("verbatim"), scope: companyScope(T_A) });
    (draft["claims"] as Raw[])[0] = claim("c-001", { statement: raw });
    const denied = await register(T_A, draft, { quarantined: [q] });
    expect(denied).toMatchObject({ ok: false, code: "compile_rejected" });
    const clean = await register(T_A, draftPack({ expert_id: uid("verbatim-ok"), scope: companyScope(T_A) }), { quarantined: [q] });
    expect(clean).toMatchObject({ ok: true });
    if (clean.ok) expect(clean.plan.compile.verbatim_checked).toBe(true);
  });

  it("ugyldig tenant, aktør eller nøkkel gir invalid_input uten database; en ukjent tenant gir en lukket store_error (aldri databasens tekst)", async () => {
    const draft = draftPack({ expert_id: uid("input"), scope: companyScope(T_A) });
    expect(await register("bad tenant!", draft)).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await register(T_A, draft, { person_id: "bad person!" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await register(T_A, draft, { idempotency_key: "bad key with spaces" })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await register(T_A, draft, { source: "Bad Source" })).toMatchObject({ ok: false, code: "invalid_input" });
    const unknown = await register("tenant-unknown", draftPack({ expert_id: uid("unknown-tenant"), scope: companyScope("tenant-unknown") }));
    expect(unknown).toMatchObject({ ok: false, code: "store_error" });
    expect(JSON.stringify(unknown)).not.toMatch(/violates|foreign key|relation|constraint/i);
  });

  it("to samtidige registreringer av samme pakke gir nøyaktig én `registered` og én `already_registered` (ekspertlåsen)", async () => {
    const draft = draftPack({ expert_id: uid("race"), scope: companyScope(T_A) });
    const [a, b] = await Promise.all([register(T_A, draft, { idempotency_key: "race-a" }), register(T_A, draft, { idempotency_key: "race-b" })]);
    expect([a, b].map((r) => (r.ok ? r.outcome : r.code)).sort()).toEqual(["already_registered", "registered"]);
  });

  it("samme pakke i to tenanter er to uavhengige registreringer (version_id er unik per tenant, ikke globalt)", async () => {
    const id = uid("twin");
    const a = await registerOk(h, T_A, draftPack({ expert_id: id, scope: { kind: "global", owner_ref: null, company_ref: null, access_ref: null }, variant: "twin" }));
    const b = await registerOk(h, T_B, draftPack({ expert_id: id, scope: { kind: "global", owner_ref: null, company_ref: null, access_ref: null }, variant: "twin" }), { person_id: P_B });
    expect(a.plan.version_id).toBe(b.plan.version_id);
    expect(a.outcome).toBe("registered");
    expect(b.outcome).toBe("registered");
  });
});

describe("PgScopeResolver", () => {
  it("løser global, selskap, enhet, begrenset og privat mot Mission Control; empire og ukjente arter løses aldri", async () => {
    await h.db.adminPool.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('sales', $1, 'Sales') ON CONFLICT DO NOTHING", [T_A]);
    await h.db.adminPool.query("INSERT INTO business_units (business_unit_id, tenant_id, name, status) VALUES ('old', $1, 'Old', 'archived') ON CONFLICT DO NOTHING", [T_A]);
    const ok = (scope: Raw): Promise<boolean> => h.scopes.resolve(T_A, scope as never).then((r) => r.ok);
    expect(await ok({ kind: "global", owner_ref: null, company_ref: null, access_ref: null })).toBe(true);
    expect(await ok(companyScope(T_A))).toBe(true);
    expect(await ok(companyScope(T_B))).toBe(false);
    expect(await ok(businessUnitScope(T_A, "sales"))).toBe(true);
    expect(await ok(businessUnitScope(T_A, "old"))).toBe(false);
    expect(await ok(businessUnitScope(T_B, "sales"))).toBe(false);
    expect(await ok(restrictedScope(T_A))).toBe(true);
    expect(await ok({ ...restrictedScope(T_A), access_ref: null })).toBe(false);
    expect(await ok(privateScope(P_A, T_A))).toBe(true);
    expect(await ok(privateScope(P_A))).toBe(true);
    expect(await ok(privateScope(P_B, T_A))).toBe(false);
    expect(await ok(privateScope(P_A, T_B))).toBe(false);
    expect(await ok(empireScope())).toBe(false);
    expect(await h.scopes.resolve("bad tenant!", companyScope(T_A) as never)).toEqual({ ok: false, code: "scope_unresolvable" });
    // en tenant-id som ikke kan bli en selskapsref løser ingen art, heller ikke den som ellers ikke har noe oppslag
    expect(await h.scopes.resolve("bad tenant!", { kind: "global", owner_ref: null, company_ref: null, access_ref: null } as never)).toEqual({ ok: false, code: "scope_unresolvable" });
  });

  it("hver betingelse i hver scope-art er nødvendig for seg: eier og selskap (selskap, begrenset), tilgangsreferanse, enhetens selskap og personens art og selskap; en ukjent art løses aldri", async () => {
    await h.db.adminPool.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('sales', $1, 'Sales') ON CONFLICT DO NOTHING", [T_A]);
    const ok = (scope: Raw): Promise<boolean> => h.scopes.resolve(T_A, scope as never).then((r) => r.ok);
    const foreign = `company:${T_B}`;
    // kontroller: de uendrede formene løses
    for (const valid of [companyScope(T_A), restrictedScope(T_A), businessUnitScope(T_A, "sales"), privateScope(P_A, T_A)]) expect(await ok(valid), JSON.stringify(valid)).toBe(true);
    // selskap: begge refene må være tenantens selskap, hver for seg
    expect(await ok({ ...companyScope(T_A), owner_ref: foreign }), "selskap: fremmed eier").toBe(false);
    expect(await ok({ ...companyScope(T_A), company_ref: foreign }), "selskap: fremmed selskapsref").toBe(false);
    expect(await ok({ ...companyScope(T_A), company_ref: null }), "selskap: uten selskapsref").toBe(false);
    // begrenset: de samme to betingelsene og en tilgangsreferanse, hver for seg
    expect(await ok({ ...restrictedScope(T_A), owner_ref: foreign }), "begrenset: fremmed eier").toBe(false);
    expect(await ok({ ...restrictedScope(T_A), company_ref: foreign }), "begrenset: fremmed selskapsref").toBe(false);
    expect(await ok({ ...restrictedScope(T_A), company_ref: null }), "begrenset: uten selskapsref").toBe(false);
    expect(await ok(restrictedScope(T_B)), "begrenset: fremmed selskap").toBe(false);
    // enhet: selskapsrefen må være tenantens, og eieren må være en enhetsref
    expect(await ok({ ...businessUnitScope(T_A, "sales"), company_ref: foreign }), "enhet: fremmed selskapsref").toBe(false);
    expect(await ok({ ...businessUnitScope(T_A, "sales"), company_ref: null }), "enhet: uten selskapsref").toBe(false);
    expect(await ok({ ...businessUnitScope(T_A, "sales"), owner_ref: "user:sales" }), "enhet: eier er ikke en enhetsref").toBe(false);
    // privat: eieren må være en brukerref, og et oppgitt selskap må være tenantens
    expect(await ok({ ...privateScope(P_A, T_A), owner_ref: `bu:${P_A}` }), "privat: eier er ikke en brukerref").toBe(false);
    expect(await ok({ ...privateScope(P_A, T_A), company_ref: foreign }), "privat: fremmed selskapsref").toBe(false);
    // en ukjent art løses aldri, og den ene kjente arten uten oppslag (global) er en rad i tenanten
    expect(await ok({ kind: "galaxy", owner_ref: null, company_ref: null, access_ref: null }), "ukjent art").toBe(false);
    expect(await ok({ kind: "global", owner_ref: null, company_ref: null, access_ref: null }), "global").toBe(true);
  });

  it("oppslagene har eksplisitt tenantfilter også for en rolle som omgår RLS: medlemskap og enhet i en annen tenant teller ikke", async () => {
    const bypass = new PgScopeResolver(h.db.adminPool);
    await h.db.adminPool.query("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('only-b', $1, 'Only B') ON CONFLICT DO NOTHING", [T_B]);
    const ok = async (tenant: string, scope: Raw): Promise<boolean> => (await bypass.resolve(tenant, scope as never)).ok;
    // kontroller: i sin egen tenant løses begge
    expect(await ok(T_B, privateScope(P_B, T_B)), "kontroll: medlem i egen tenant").toBe(true);
    expect(await ok(T_B, businessUnitScope(T_B, "only-b")), "kontroll: enhet i egen tenant").toBe(true);
    // person-b er kun medlem av tenant-b, og enheten finnes kun i tenant-b
    expect(await ok(T_A, privateScope(P_B, T_A)), "medlem av en annen tenant").toBe(false);
    expect(await ok(T_A, privateScope(P_B)), "medlem av en annen tenant uten selskapsref").toBe(false);
    expect(await ok(T_A, businessUnitScope(T_A, "only-b")), "enhet i en annen tenant").toBe(false);
  });

  it("routerCallerFor gir medlemmet selskaps- og brukerref, aldri BU-medlemskap, begrenset tilgang, empire eller step-up", async () => {
    const member = await h.scopes.routerCallerFor(T_A, P_A);
    expect(member).toMatchObject({ user_ref: `user:${P_A}`, company_ref: `company:${T_A}`, empire_ref: null, bu_refs: [], restricted_access_refs: [], step_up_satisfied: false });
    const stranger = await h.scopes.routerCallerFor(T_A, P_B);
    expect(stranger).toMatchObject({ user_ref: null, company_ref: null, bu_refs: [], restricted_access_refs: [] });
  });
});

describe("lesing: status, liste, visning og verifisering", () => {
  it("status teller bare egen tenant; liste og visning gir sammendrag uten pakketekst; en annen tenant ser ingenting", async () => {
    const ref = await reg(T_A, { expert_id: uid("read") });
    const status = await registryStatus(h.read, T_A);
    expect(status.migration_applied).toBe(true);
    expect(status.counts?.experts).toBeGreaterThanOrEqual(1);
    const list = await listExperts(h.read, T_A);
    const mine = list.find((e) => e.expert_id === ref.expert_id);
    expect(mine).toMatchObject({ domain: "saas_pricing", scope_kind: "company", memory_space_id: "business", jurisdictions: ["GLOBAL"] });
    expect(mine?.versions).toEqual([expect.objectContaining({ version_id: ref.version_id, state: "registered", risk_class: "low", claim_count: 3, source_count: 2, published_at: null })]);
    expect(mine?.versions[0]?.registered_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const detail = await showVersion(h.read, T_A, ref.version_id);
    expect(detail).toMatchObject({ expert_id: ref.expert_id, state: "registered", claim_count: 3, memory_space_id: "business" });
    expect(detail.transitions.map((t) => t.kind)).toEqual(["registered"]);
    expect(JSON.stringify({ list, detail })).not.toContain("list price");
    expect((await listExperts(h.read, T_B)).some((e) => e.expert_id === ref.expert_id)).toBe(false);
    await expect(showVersion(h.read, T_B, ref.version_id)).rejects.toMatchObject({ code: "version_unknown" });
    await expect(showVersion(h.read, T_A, `exv1_${"2".repeat(64)}`)).rejects.toMatchObject({ code: "version_unknown" });
    await expect(showVersion(h.read, T_A, "not-an-id")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(showVersion(h.read, "bad tenant!", ref.version_id)).rejects.toBeInstanceOf(RegistryError);
  });

  it("verify er grønn for en intakt tenant, kan avgrenses til én ekspert, og gir expert_unknown / invalid_input for feil avgrensning", async () => {
    const ref = await reg(T_B, { expert_id: uid("verify") });
    const all = await verifyRegistry(h.read, T_B);
    expect(all.ok).toBe(true);
    expect(all.experts.find((e) => e.expert_id === ref.expert_id)).toMatchObject({ ok: true, versions_checked: 1, problems: [] });
    expect((await verifyRegistry(h.read, T_B, { expert_id: ref.expert_id })).experts).toHaveLength(1);
    await expect(verifyRegistry(h.read, T_B, { expert_id: "ghost" })).rejects.toMatchObject({ code: "expert_unknown" });
    await expect(verifyRegistry(h.read, T_B, { expert_id: "Bad Id" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("lesing skriver ingen registerrader (kun revisjon ved avvik): tellerne er uendret etter status, liste, visning og verify", async () => {
    const ref = await reg(T_A, { expert_id: uid("readonly") });
    const before = await snapshot(T_A);
    await registryStatus(h.read, T_A);
    await listExperts(h.read, T_A);
    await showVersion(h.read, T_A, ref.version_id);
    await verifyRegistry(h.read, T_A);
    await buildCatalog(h.read, T_A);
    expect(await snapshot(T_A)).toEqual(before);
  });
});

describe("katalogen til ruteren: nyeste publiserte versjon, ingen reserve, ferskhet fra overgangene", () => {
  it("uten en publisert versjon er eksperten ikke i katalogen; publisering setter IKKE last_verified_at", async () => {
    const ref = await reg(T_A, { expert_id: uid("cat") });
    expect((await buildCatalog(h.read, T_A)).entries.some((e) => e.expert_id === ref.expert_id)).toBe(false);
    await publishViaGate(h.db, ref);
    const entry = (await buildCatalog(h.read, T_A)).entries.find((e) => e.expert_id === ref.expert_id);
    expect(entry).toMatchObject({
      version_id: ref.version_id, domain: "saas_pricing", jurisdictions: ["GLOBAL"], risk_class: "low", published: true,
      freshness: { recalled: false, last_verified_at: null, window_days: 180, monitor_failed: false, source_changed_since_verified: false }
    });
    expect(entry?.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(entry?.rights_valid_until).toBeNull();
    expect(entry?.scope).toMatchObject({ kind: "company", company_ref: `company:${T_A}` });
  });

  it("ferskhet utledes av `freshness_checked`: verified setter tidspunktet, en feilet kontroll nullstiller det og slår på monitor_failed, source_changed slår på sitt flagg, en senere verified gir nytt tidspunkt og nullstiller begge flaggene", async () => {
    const ref = await reg(T_A, { expert_id: uid("fresh") });
    await publishViaGate(h.db, ref);
    const fresh = async () => (await buildCatalog(h.read, T_A)).entries.find((e) => e.expert_id === ref.expert_id)?.freshness;
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified"));
    const verified = await fresh();
    expect(verified?.last_verified_at).toMatch(/^\d{4}-/);
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "failed"));
    // fiksrunde 1: en feilet kontroll gjør en tidligere verifisering ugyldig (ingen dato står igjen); dette er den ene bevisste omskrivingen av en eksisterende forventning i denne filen
    expect(await fresh()).toMatchObject({ monitor_failed: true, source_changed_since_verified: false, last_verified_at: null });
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "source_changed"));
    expect(await fresh()).toMatchObject({ monitor_failed: true, source_changed_since_verified: true, last_verified_at: null });
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified"));
    const again = await fresh();
    expect(again).toMatchObject({ monitor_failed: false, source_changed_since_verified: false });
    expect(again?.last_verified_at).toMatch(/^\d{4}-/);
    expect(again?.last_verified_at).not.toBe(verified?.last_verified_at);
  });

  it("ferskhet i katalogen: feilet kontroll uten tidligere verified gir ingen dato, source_changed beholder datoen, og tilbakekalling står på uansett ferskhetshistorikk", async () => {
    const entryOf = async (ref: VersionRef) => (await buildCatalog(h.read, T_A)).entries.find((e) => e.expert_id === ref.expert_id)?.freshness;
    const checked = async (ref: VersionRef, ...outcomes: Array<"verified" | "failed" | "source_changed">): Promise<void> => {
      for (const outcome of outcomes) await asApp(h.db, T_A, (c) => insertFreshness(c, ref, outcome));
    };
    const recallOf = async (ref: VersionRef): Promise<void> => {
      const recall = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
      await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recall));
    };
    // a) en feilet kontroll uten noen tidligere verified
    const onlyFailed = await reg(T_A, { expert_id: uid("fresh-failed") });
    await publishViaGate(h.db, onlyFailed);
    await checked(onlyFailed, "failed");
    expect(await entryOf(onlyFailed)).toMatchObject({ recalled: false, last_verified_at: null, monitor_failed: true, source_changed_since_verified: false });
    // b) source_changed etter verified: datoen beholdes, kun kildeflagget er på
    const changed = await reg(T_A, { expert_id: uid("fresh-changed") });
    await publishViaGate(h.db, changed);
    await checked(changed, "verified");
    const date = (await entryOf(changed))?.last_verified_at;
    expect(date).toMatch(/^\d{4}-/);
    await checked(changed, "source_changed");
    expect(await entryOf(changed)).toMatchObject({ recalled: false, last_verified_at: date, monitor_failed: false, source_changed_since_verified: true });
    // c) tilbakekalling etter verified -> failed: recalled er på, datoen er fortsatt nullstilt og feilen står
    const afterFailure = await reg(T_A, { expert_id: uid("fresh-recalled-after-failure") });
    await publishViaGate(h.db, afterFailure);
    await checked(afterFailure, "verified", "failed");
    await recallOf(afterFailure);
    expect(await entryOf(afterFailure)).toMatchObject({ recalled: true, last_verified_at: null, monitor_failed: true });
    // d) tilbakekalling rett etter verified: recalled er på og datoen står
    const afterVerified = await reg(T_A, { expert_id: uid("fresh-recalled-after-verified") });
    await publishViaGate(h.db, afterVerified);
    await checked(afterVerified, "verified");
    const keptDate = (await entryOf(afterVerified))?.last_verified_at;
    await recallOf(afterVerified);
    expect(await entryOf(afterVerified)).toMatchObject({ recalled: true, last_verified_at: keptDate, monitor_failed: false });
  });

  it("kun den NYESTE publiserte versjonen er i katalogen; er den tilbakekalt står den der med recalled: true og en eldre versjon brukes aldri som reserve", async () => {
    const v1 = await reg(T_A, { expert_id: uid("newest") });
    await publishViaGate(h.db, v1);
    const r2 = await registerOk(h, T_A, draftPack({ expert_id: v1.expert_id, scope: companyScope(T_A), previous_version_id: v1.version_id, variant: "v2" }));
    const v2: VersionRef = { ...v1, version_id: r2.plan.version_id };
    const entryOf = async () => (await buildCatalog(h.read, T_A)).entries.filter((e) => e.expert_id === v1.expert_id);
    expect((await entryOf()).map((e) => e.version_id)).toEqual([v1.version_id]);
    await publishViaGate(h.db, v2);
    expect((await entryOf()).map((e) => e.version_id)).toEqual([v2.version_id]);
    const recall = await asApp(h.db, T_A, (c) => insertRecall(c, v2, { reason: "security_incident" }));
    await asApp(h.db, T_A, (c) => insertRecalled(c, v2, recall, "security_incident"));
    const after = await entryOf();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ version_id: v2.version_id, freshness: { recalled: true } });
  });

  it("katalogen er en gyldig inngang til `routeExperts`: en publisert, fersk pakke rutes til medlemmet, en tilbakekalt ikke", async () => {
    const ref = await reg(T_A, { expert_id: uid("route") });
    await publishViaGate(h.db, ref);
    await asApp(h.db, T_A, (c) => insertFreshness(c, ref, "verified"));
    const caller = await h.scopes.routerCallerFor(T_A, P_A);
    const task = { task_id: "task-route-1", domains: ["saas_pricing"], jurisdictions: ["NO"], risk_class: "low" as const };
    // ruteren får den virkelige tiden: `last_verified_at` kommer fra databasens klokke, ikke fra testens faste klokke
    const ctx = { now: new Date(), caller, output_scope: "company" as const };
    const catalog = (await buildCatalog(h.read, T_A)).entries.filter((e) => e.expert_id === ref.expert_id);
    const routed = routeExperts(task, catalog, ctx);
    expect(routed.selected.map((s) => s.expert_id)).toEqual([ref.expert_id]);
    // en fremmed (ikke-medlem) får ikke selskapets pakke, selv om katalogen er den samme
    const stranger = await h.scopes.routerCallerFor(T_A, P_B);
    expect(routeExperts(task, catalog, { ...ctx, caller: stranger }).selected).toEqual([]);
    const recall = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
    await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recall));
    const afterRecall = (await buildCatalog(h.read, T_A)).entries.filter((e) => e.expert_id === ref.expert_id);
    const refused = routeExperts(task, afterRecall, ctx);
    expect(refused.selected).toEqual([]);
    expect(refused.rejected.map((r) => r.expert_id)).toEqual([ref.expert_id]);
  });
});

describe("rettighetsfiltrert eksport", () => {
  it("en kilde uten eksportrett mangler i eksporten (med det som hviler på den), og eksporten er en revisjonsført utlevering (klasse B) med kun tellere", async () => {
    const ref = await reg(T_A, { expert_id: uid("export"), licensed: true });
    const result = await exportVersion(h.read, T_A, ref.version_id, actorOf(P_A));
    expect(result.pack).not.toBeNull();
    expect(result.pack?.sources.map((s) => s.source_id)).not.toContain("src-lic");
    expect(result.pack?.claims.map((c) => c.claim_id)).not.toContain("c-lic");
    expect(result.excluded.length).toBeGreaterThan(0);
    const audit = (await auditOf(T_A, "expertise.version_exported")).at(-1);
    expect(audit).toMatchObject({ capability_class: "B", decision: "allow", person_id: P_A });
    expect(audit?.payload).toContain("excluded_count");
    expect(audit?.payload).not.toContain("licensed benchmark");
    expect(audit?.payload).not.toContain("src-lic");
  });

  it("en pakke uten lisensierte kilder eksporteres hel; ukjent, fremmed og tilbakekalt versjon nektes; ugyldig aktør gir invalid_input", async () => {
    const ref = await reg(T_A, { expert_id: uid("export-plain") });
    const full = await exportVersion(h.read, T_A, ref.version_id, actorOf(P_A));
    expect(full.pack?.claims).toHaveLength(3);
    expect(full.excluded).toEqual([]);
    await expect(exportVersion(h.read, T_B, ref.version_id, actorOf(P_B))).rejects.toMatchObject({ code: "version_unknown" });
    await expect(exportVersion(h.read, T_A, `exv1_${"3".repeat(64)}`, actorOf(P_A))).rejects.toMatchObject({ code: "version_unknown" });
    await expect(exportVersion(h.read, T_A, ref.version_id, { person_id: "bad person!", source: "test" })).rejects.toMatchObject({ code: "invalid_input" });
    const recall = await asApp(h.db, T_A, (c) => insertRecall(c, ref));
    await asApp(h.db, T_A, (c) => insertRecalled(c, ref, recall));
    await expect(exportVersion(h.read, T_A, ref.version_id, actorOf(P_A))).rejects.toMatchObject({ code: "version_recalled" });
  });

  it("dry_run gjør hele kontrollen (re-verifisering, rettighetsfilter, nektelser) og gir samme resultat som en ekte eksport, men skriver INGEN revisjonsrad", async () => {
    const ref = await reg(T_A, { expert_id: uid("export-dry"), licensed: true });
    const before = await snapshot(T_A);
    const dry = await exportVersion(h.read, T_A, ref.version_id, actorOf(P_A), { dry_run: true });
    expect(dry.pack).not.toBeNull();
    expect(dry.excluded.length).toBeGreaterThan(0);
    expect(await snapshot(T_A)).toEqual(before);
    // den ekte eksporten gir samme innhold og skriver nøyaktig én revisjonsrad
    const real = await exportVersion(h.read, T_A, ref.version_id, actorOf(P_A));
    expect(real.pack).toEqual(dry.pack);
    expect(real.excluded).toEqual(dry.excluded);
    expect((await snapshot(T_A))["audit_events"]).toBe((before["audit_events"] ?? 0) + 1);
    // nektelsene gjelder også dry-run: fremmed tenant, ukjent og tilbakekalt versjon, ugyldig aktør
    await expect(exportVersion(h.read, T_B, ref.version_id, actorOf(P_B), { dry_run: true })).rejects.toMatchObject({ code: "version_unknown" });
    await expect(exportVersion(h.read, T_A, `exv1_${"4".repeat(64)}`, actorOf(P_A), { dry_run: true })).rejects.toMatchObject({ code: "version_unknown" });
    await expect(exportVersion(h.read, T_A, ref.version_id, { person_id: "bad person!", source: "test" }, { dry_run: true })).rejects.toMatchObject({ code: "invalid_input" });
    const recalled = await reg(T_A, { expert_id: uid("export-dry-recalled") });
    const recall = await asApp(h.db, T_A, (c) => insertRecall(c, recalled));
    await asApp(h.db, T_A, (c) => insertRecalled(c, recalled, recall));
    const afterRecall = await snapshot(T_A);
    await expect(exportVersion(h.read, T_A, recalled.version_id, actorOf(P_A), { dry_run: true })).rejects.toMatchObject({ code: "version_recalled" });
    expect(await snapshot(T_A)).toEqual(afterRecall);
  });
});

describe("tenantKnown: finnes tenanten (kun eier-CLI-en bruker det)", () => {
  it("true for en kjent tenant, false for en ukjent (uten å se andre tenanters rader), og en ugyldig id gir invalid_input uten database", async () => {
    expect(await tenantKnown(h.read, T_A)).toBe(true);
    expect(await tenantKnown(h.read, T_B)).toBe(true);
    expect(await tenantKnown(h.read, "tenant-finnes-ikke")).toBe(false);
    await expect(tenantKnown(h.read, "Bad Tenant!")).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("re-verifisering når databasevernet er omgått (administrator-tukling)", () => {
  const problemOf = async (ref: VersionRef): Promise<string | undefined> => {
    try {
      await showVersion(h.read, ref.tenant, ref.version_id);
      return undefined;
    } catch (e) {
      return (e as RegistryError).detail ?? (e as RegistryError).code;
    }
  };

  it("projeksjon, kolonner, ekspertidentitet og minnerom som ikke stemmer med teksten gir integrity_failed, avviser eksport og fjerner eksperten fra katalogen (med revisjon uten innhold)", async () => {
    const cases: ReadonlyArray<{ name: string; sql: string; problem: string }> = [
      { name: "projection", sql: "UPDATE expert_claims SET statement_sha256 = $3 WHERE tenant_id = $1 AND version_id = $2 AND claim_id = 'c-001'", problem: "projection_mismatch" },
      { name: "column", sql: "UPDATE expert_versions SET risk_class = 'high' WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''", problem: "column_mismatch" },
      { name: "identity", sql: "UPDATE experts SET domain = 'other_domain' WHERE tenant_id = $1 AND expert_id = (SELECT expert_id FROM expert_versions WHERE tenant_id = $1 AND version_id = $2) AND $3 <> ''", problem: "identity_mismatch" },
      { name: "space", sql: "UPDATE expert_versions SET memory_space_id = 'personal' WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''", problem: "space_mismatch" }
    ];
    const droppedBefore = (await auditOf(T_A, "expertise.read_entry_dropped")).length;
    for (const c of cases) {
      const ref = await reg(T_A, { expert_id: uid(`tamper-${c.name}`) });
      await publishViaGate(h.db, ref);
      expect(await problemOf(ref), c.name).toBeUndefined();
      expect(await tamper(h.db, c.sql, [T_A, ref.version_id, sha(`tamper:${c.name}`)]), c.name).toBeGreaterThanOrEqual(1);
      expect(await problemOf(ref), c.name).toBe(c.problem);
      await expect(exportVersion(h.read, T_A, ref.version_id, actorOf(P_A)), c.name).rejects.toMatchObject({ code: "integrity_failed" });
      expect((await buildCatalog(h.read, T_A)).entries.some((e) => e.expert_id === ref.expert_id), c.name).toBe(false);
      const verdict = await verifyRegistry(h.read, T_A, { expert_id: ref.expert_id });
      expect(verdict.ok, c.name).toBe(false);
    }
    const dropped = await auditOf(T_A, "expertise.read_entry_dropped");
    expect(dropped.length).toBeGreaterThan(droppedBefore);
    expect(dropped.at(-1)?.decision).toBe("deny");
    expect(dropped.at(-1)?.person_id).toBe("system");
    expect(dropped.at(-1)?.payload).not.toContain("list price");
  });

  it.each([
    ["expert_claims", "expert_id", "other-expert", "claim_id", "c-001"],
    ["expert_sources", "expert_id", "other-expert", "source_id", "src-gov"],
    ["expert_claims", "memory_space_id", "personal", "claim_id", "c-001"],
    ["expert_sources", "memory_space_id", "personal", "source_id", "src-gov"]
  ] as const)("%s.%s: en rad som ikke hører til versjonens ekspert og minnerom gir projection_mismatch ved lesing, avviser eksport og fjerner eksperten fra katalogen", async (table, column, value, idColumn, rowId) => {
    const ref = await reg(T_A, { expert_id: uid(`tamper-owner-${table}-${column}`) });
    await publishViaGate(h.db, ref);
    expect(await problemOf(ref)).toBeUndefined();
    expect(await tamper(h.db, `UPDATE ${table} SET ${column} = $3 WHERE tenant_id = $1 AND version_id = $2 AND ${idColumn} = $4`, [T_A, ref.version_id, value, rowId])).toBe(1);
    expect(await problemOf(ref)).toBe("projection_mismatch");
    await expect(exportVersion(h.read, T_A, ref.version_id, actorOf(P_A))).rejects.toMatchObject({ code: "integrity_failed" });
    expect((await buildCatalog(h.read, T_A)).entries.some((e) => e.expert_id === ref.expert_id)).toBe(false);
    expect((await verifyRegistry(h.read, T_A, { expert_id: ref.expert_id })).ok).toBe(false);
  });

  it.each([
    ["expert_id", "UPDATE expert_versions SET expert_id = 'other-expert' WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''"],
    ["risk_class", "UPDATE expert_versions SET risk_class = 'high' WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''"],
    ["freshness_window_days", "UPDATE expert_versions SET freshness_window_days = freshness_window_days + 1 WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''"],
    ["previous_version_id", "UPDATE expert_versions SET previous_version_id = 'exv1_' || $3 WHERE tenant_id = $1 AND version_id = $2"],
    ["claim_count", "UPDATE expert_versions SET claim_count = claim_count + 1 WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''"],
    ["source_count", "UPDATE expert_versions SET source_count = source_count + 1 WHERE tenant_id = $1 AND version_id = $2 AND $3 <> ''"]
  ] as const)("kolonnen %s på versjonsraden som ikke stemmer med teksten gir column_mismatch ved lesing og avviser eksport (hver kolonne for seg)", async (column, sql) => {
    const ref = await reg(T_A, { expert_id: uid(`tamper-col-${column}`) });
    await publishViaGate(h.db, ref);
    expect(await problemOf(ref)).toBeUndefined();
    expect(await tamper(h.db, sql, [T_A, ref.version_id, sha(`tamper:${column}`)])).toBe(1);
    expect(await problemOf(ref)).toBe("column_mismatch");
    await expect(exportVersion(h.read, T_A, ref.version_id, actorOf(P_A))).rejects.toMatchObject({ code: "integrity_failed", detail: "column_mismatch" });
  });

  it("en ødelagt kjede gjør at lesing av versjonen feiler med chain_broken, og katalogen utelater eksperten", async () => {
    const ref = await reg(T_A, { expert_id: uid("tamper-chain") });
    await publishViaGate(h.db, ref);
    await tamper(h.db, "UPDATE expert_version_transitions SET actor_ref = 'user:intruder' WHERE tenant_id = $1 AND expert_id = $2 AND seq = 1", [T_A, ref.expert_id]);
    await expect(showVersion(h.read, T_A, ref.version_id)).rejects.toMatchObject({ code: "chain_broken" });
    const catalog = await buildCatalog(h.read, T_A);
    expect(catalog.entries.some((e) => e.expert_id === ref.expert_id)).toBe(false);
    expect(catalog.dropped).toEqual(expect.arrayContaining([{ expert_id: ref.expert_id, reason: "chain_broken" }]));
  });

  it("når CHECK-en på versjons-ID-en er fjernet fanger leseren fortsatt en endret tekst (canonical_mismatch), ikke-JSON (pack_not_json) og feil form (pack_shape)", async () => {
    const a = await reg(T_A, { expert_id: uid("text-a") });
    const b = await reg(T_A, { expert_id: uid("text-b") });
    const c = await reg(T_A, { expert_id: uid("text-c") });
    await h.db.adminPool.query("ALTER TABLE expert_versions DROP CONSTRAINT expert_versions_id_content_ck");
    await tamper(h.db, "UPDATE expert_versions SET canonical_json = canonical_json || ' ' WHERE tenant_id = $1 AND version_id = $2", [T_A, a.version_id]);
    await tamper(h.db, "UPDATE expert_versions SET canonical_json = 'xx' WHERE tenant_id = $1 AND version_id = $2", [T_A, b.version_id]);
    await tamper(h.db, "UPDATE expert_versions SET canonical_json = '{}' WHERE tenant_id = $1 AND version_id = $2", [T_A, c.version_id]);
    expect(await problemOf(a)).toBe("canonical_mismatch");
    expect(await problemOf(b)).toBe("pack_not_json");
    expect(await problemOf(c)).toBe("pack_shape");
  });

  // Fjerning av en CHECK er permanent i denne testfilens database: de to testene som gjør det må stå sist i beskrivelsen.
  it("når CHECK-en på skjemaversjonen er fjernet fanger leseren fortsatt en skjemaversjon på raden som ikke stemmer med teksten (column_mismatch)", async () => {
    const ref = await reg(T_A, { expert_id: uid("tamper-col-schema") });
    await publishViaGate(h.db, ref);
    expect(await problemOf(ref)).toBeUndefined();
    await h.db.adminPool.query("ALTER TABLE expert_versions DROP CONSTRAINT expert_versions_schema_ck");
    expect(await tamper(h.db, "UPDATE expert_versions SET pack_schema_version = $3 WHERE tenant_id = $1 AND version_id = $2", [T_A, ref.version_id, "expert-pack/2"])).toBe(1);
    expect(await problemOf(ref)).toBe("column_mismatch");
    await expect(exportVersion(h.read, T_A, ref.version_id, actorOf(P_A))).rejects.toMatchObject({ code: "integrity_failed", detail: "column_mismatch" });
  });
});
