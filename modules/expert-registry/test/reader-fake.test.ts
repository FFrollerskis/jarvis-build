import type pg from "pg";
import { describe, expect, it } from "vitest";
import { GENESIS_HASH, transitionEntryHash, type ChainRow, type TransitionKind } from "../src/chain.ts";
import { anchorRecord, expertRef, type AnchorInput, type AnchorRecord, type AnchorRow } from "../src/anchors.ts";
import { packFacts, projectClaims, projectSources } from "../src/projections.ts";
import { buildCatalog, listExperts, registryStatus, showVersion, verifyRegistry } from "../src/reader.ts";
import type { ClaimDbRow, ExpertRow, SourceDbRow, TransitionDbRow, VersionRow } from "../src/store.ts";
import { compiled } from "./support/compile.ts";
import { NOW, companyScope, draftPack, sha } from "./support/fixtures.ts";

/**
 * WP-EX0b: leseren mot en FALSK pool (ingen database). Poolen svarer med rader fra BEGGE tenantene og ignorerer tenantfilteret i spørringene: slik ser det ut hvis forfilteret (`tenant_id = $1`) og RLS skulle svikte. Beviset er at leseren selv
 * fjerner fremmede rader, teller dem og skriver en revisjonsrad med KUN tellere (aldri radinnhold, aldri den andre tenantens id), og at ingen fremmed rad noensinne når resultatet. Databasesiden (RLS og vaktene) er bevist i `org-isolation.test.ts`.
 */
type ForVersion<T> = T & { readonly version_id: string };

interface Dataset {
  experts: ExpertRow[];
  versions: VersionRow[];
  claims: Array<ForVersion<ClaimDbRow>>;
  sources: Array<ForVersion<SourceDbRow>>;
  transitions: TransitionDbRow[];
  anchors?: AnchorRow[];
}

const AT = (n: number): string => `2026-11-26T12:00:0${n}.000000Z`;

function chainRow(prev: string, tenant: string, expertId: string, versionId: string, seq: number, kind: TransitionKind): TransitionDbRow {
  const base: ChainRow = {
    prev_hash: prev, tenant_id: tenant, expert_id: expertId, memory_space_id: "business", seq: String(seq), version_id: versionId, kind, freshness_outcome: null, recall_reason: null, recall_id: null, approval_nonce: null,
    request_digest: null, approver_device_id: null, policy_version: null, dossier_digest: null, constitution_version: null, constitution_digest: null, target_scope: null, actor_ref: "user:person-a", source: "cli", task_id: null,
    session_id: null, idempotency_key: `${kind}:${seq}`, at_text: AT(seq), ...(kind === "published" ? { approval_nonce: "nonce-0001abcd", request_digest: sha("req"), approver_device_id: "device-1", policy_version: 3, dossier_digest: sha("dossier"), constitution_version: 1, constitution_digest: sha("constitution"), target_scope: "company" } : {})
  };
  return { ...base, entry_hash: transitionEntryHash(base) };
}

interface Built {
  readonly data: Dataset;
  readonly version_id: string;
}

function build(tenant: string, expertId: string, opts: { variant?: string; kinds?: TransitionKind[] } = {}): Built {
  const c = compiled(draftPack({ expert_id: expertId, scope: companyScope(tenant), variant: opts.variant ?? "v1" }));
  const f = packFacts(c.pack);
  const expert: ExpertRow = {
    tenant_id: tenant, expert_id: expertId, memory_space_id: "business", domain: f.domain, jurisdictions: [...f.jurisdictions], scope_kind: f.scope_kind, scope_owner_ref: f.scope_owner_ref, scope_company_ref: f.scope_company_ref,
    scope_access_ref: f.scope_access_ref, owner_person_id: f.owner_person_id, acquisition_mode: f.acquisition_mode
  };
  const version: VersionRow = {
    tenant_id: tenant, version_id: c.version_id, expert_id: expertId, memory_space_id: "business", previous_version_id: f.previous_version_id, canonical_json: c.canonical, pack_schema_version: f.pack_schema_version, risk_class: f.risk_class,
    freshness_window_days: f.freshness_window_days, claim_count: f.claim_count, source_count: f.source_count, compile_report_digest: sha("report"), actor_ref: "user:person-a"
  };
  const claims = projectClaims(c.pack).map((p): ForVersion<ClaimDbRow> => ({ tenant_id: tenant, version_id: c.version_id, expert_id: expertId, memory_space_id: "business", ...p, evidence_refs: [...p.evidence_refs], derived_from: [...p.derived_from] }));
  const sources = projectSources(c.pack).map((p): ForVersion<SourceDbRow> => ({ tenant_id: tenant, version_id: c.version_id, expert_id: expertId, memory_space_id: "business", ...p }));
  const transitions: TransitionDbRow[] = [];
  let prev = GENESIS_HASH;
  (opts.kinds ?? ["registered"]).forEach((kind, i) => {
    const row = chainRow(prev, tenant, expertId, c.version_id, i + 1, kind);
    transitions.push(row);
    prev = row.entry_hash;
  });
  return { data: { experts: [expert], versions: [version], claims, sources, transitions }, version_id: c.version_id };
}

const merge = (...parts: Dataset[]): Dataset => ({
  experts: parts.flatMap((p) => p.experts), versions: parts.flatMap((p) => p.versions), claims: parts.flatMap((p) => p.claims), sources: parts.flatMap((p) => p.sources), transitions: parts.flatMap((p) => p.transitions),
  anchors: parts.flatMap((p) => p.anchors ?? [])
});

interface Call {
  readonly text: string;
  readonly params: readonly unknown[];
}

/** En pool som svarer fra minnet og IGNORERER tenantfilteret: radene fra begge tenantene kommer alltid tilbake (kun de ekstra filtrene på ekspert- og versjons-ID brukes). */
class FakeDb {
  readonly calls: Call[] = [];
  readonly audits: unknown[][] = [];
  failAudit = false;
  tablesPresent = true;
  brokenInDb: string | null = null;
  constructor(public data: Dataset) {}

  readonly pool = {
    connect: async () => ({ query: (text: string, params?: unknown[]) => this.query(text, params ?? []), release: () => undefined }),
    query: (text: string, params?: unknown[]) => this.query(text, params ?? [])
  } as unknown as pg.Pool;

  get writes(): Call[] {
    return this.calls.filter((c) => /^\s*(INSERT|UPDATE|DELETE)/i.test(c.text) && !c.text.includes("audit_events"));
  }

  private async query(text: string, params: readonly unknown[]): Promise<{ rows: unknown[]; rowCount: number }> {
    this.calls.push({ text, params });
    const rows = this.rowsFor(text.replace(/\s+/g, " ").trim(), params);
    return { rows, rowCount: rows.length };
  }

  private rowsFor(t: string, params: readonly unknown[]): unknown[] {
    const d = this.data;
    if (t === "BEGIN" || t === "COMMIT" || t === "ROLLBACK" || t.includes("set_config(")) return [];
    if (t.includes("INSERT INTO audit_events")) {
      if (this.failAudit) throw Object.assign(new Error("audit store unavailable"), { code: "57P01" });
      this.audits.push([...params]);
      return [];
    }
    if (t.includes("to_regclass")) return [{ present: this.tablesPresent }];
    if (t.includes("expert_version_transitions_verify")) return [{ broken: this.brokenInDb }];
    if (t.startsWith("SELECT (SELECT count(*) FROM experts")) {
      const own = (rows: ReadonlyArray<{ tenant_id: string }>): string => String(rows.filter((r) => r.tenant_id === params[0]).length);
      return [{ experts: own(d.experts), versions: own(d.versions), transitions: own(d.transitions) }];
    }
    if (t.includes("FROM experts WHERE tenant_id = $1 AND expert_id = $2")) return d.experts.filter((e) => e.expert_id === params[1]);
    if (t.includes("FROM experts WHERE tenant_id = $1 ORDER BY expert_id")) return [...d.experts].sort((a, b) => (a.expert_id < b.expert_id ? -1 : a.expert_id > b.expert_id ? 1 : 0));
    if (t.includes("FROM expert_versions WHERE tenant_id = $1 AND version_id = $2")) return d.versions.filter((v) => v.version_id === params[1]);
    if (t.includes("FROM expert_versions WHERE tenant_id = $1 ORDER BY expert_id")) {
      return d.versions.map((v) => ({
        tenant_id: v.tenant_id, version_id: v.version_id, expert_id: v.expert_id, memory_space_id: v.memory_space_id, previous_version_id: v.previous_version_id, risk_class: v.risk_class, freshness_window_days: v.freshness_window_days,
        claim_count: v.claim_count, source_count: v.source_count, compile_report_digest: v.compile_report_digest, created_at_text: AT(0)
      }));
    }
    if (t.includes("FROM expert_version_transitions t WHERE t.tenant_id = $1 AND t.expert_id = $2")) return d.transitions.filter((x) => x.expert_id === params[1]).sort((a, b) => Number(a.seq) - Number(b.seq));
    if (t.includes("FROM expert_version_transitions t WHERE t.tenant_id = $1 ORDER BY t.expert_id")) return [...d.transitions].sort((a, b) => (a.expert_id === b.expert_id ? Number(a.seq) - Number(b.seq) : a.expert_id < b.expert_id ? -1 : 1));
    if (t.includes("FROM expert_claims WHERE tenant_id = $1 AND version_id = $2")) return d.claims.filter((c) => c.version_id === params[1]);
    if (t.includes("FROM expert_sources WHERE tenant_id = $1 AND version_id = $2")) return d.sources.filter((s) => s.version_id === params[1]);
    if (t.includes("FROM audit_events WHERE tenant_id = $1 AND type = ANY($2::text[])")) return (d.anchors ?? []).filter((a) => params[2] === undefined || JSON.stringify((a.anchor as Partial<AnchorRecord> | null)?.expert) === params[2]);
    throw new Error(`unexpected SQL in the fake pool: ${t.slice(0, 90)}`);
  }
}

const clock = { now: (): Date => NOW };
const A = "tenant-a";
const B = "tenant-b";

/** Revisjonsraden slik `writeAudit` setter den inn (parameterrekkefølgen er fast i kjernen). */
function auditOf(row: unknown[]): { tenant: unknown; person: unknown; type: unknown; decision: unknown; reason: unknown; action: unknown; klass: unknown; kind: unknown; payload: Record<string, unknown> } {
  return { tenant: row[0], person: row[1], type: row[4], decision: row[5], reason: row[6], action: row[8], klass: row[9], kind: row[13], payload: JSON.parse(String(row[10])) as Record<string, unknown> };
}

const mixed = (): { a: Built; b: Built; db: FakeDb } => {
  const a = build(A, "pricing-a");
  const b = build(B, "pricing-b");
  return { a, b, db: new FakeDb(merge(b.data, a.data)) };
};

describe("registryStatus", () => {
  it("uten migrasjon 190: ingen transaksjon åpnes og ingenting skrives; med migrasjon: tellere kun for kallerens tenant", async () => {
    const { db } = mixed();
    db.tablesPresent = false;
    await expect(registryStatus({ pool: db.pool, clock }, A)).resolves.toEqual({ migration_applied: false, counts: null });
    expect(db.calls.some((c) => c.text === "BEGIN")).toBe(false);
    db.tablesPresent = true;
    await expect(registryStatus({ pool: db.pool, clock }, A)).resolves.toEqual({ migration_applied: true, counts: { experts: 1, versions: 1, transitions: 1 } });
    expect(db.audits).toEqual([]);
  });

  it("en ugyldig tenant avvises før noe sendes til databasen", async () => {
    const { db } = mixed();
    await expect(registryStatus({ pool: db.pool, clock }, "bad tenant")).rejects.toMatchObject({ code: "invalid_input" });
    expect(db.calls).toEqual([]);
  });
});

describe("tenantvakten når forfilteret svikter", () => {
  it("listExperts: fremmede rader fjernes og telles; revisjonen bærer kun tellere, går til kallerens tenant og nevner aldri den andre tenanten", async () => {
    const { b, db } = mixed();
    const out = await listExperts({ pool: db.pool, clock }, A);
    expect(out.map((e) => e.expert_id)).toEqual(["pricing-a"]);
    expect(out[0]?.versions).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain("pricing-b");
    expect(db.audits).toHaveLength(1);
    const audit = auditOf(db.audits[0]!);
    expect(audit).toMatchObject({ tenant: A, person: "system", type: "expertise.read_tenant_mismatch", decision: "deny", reason: "tenant_mismatch", action: "read", klass: "A", kind: "system" });
    expect(audit.payload).toEqual({ foreign_rows: 3, dropped_count: 0, dropped: [] });
    const text = JSON.stringify(db.audits);
    for (const secret of [B, "pricing-b", b.version_id]) expect(text, secret).not.toContain(secret);
    const tenantContexts = db.calls.filter((c) => c.text.includes("set_config('jarvis.tenant_id'")).map((c) => c.params[0]);
    expect(tenantContexts.length).toBeGreaterThan(0);
    expect(new Set(tenantContexts)).toEqual(new Set([A]));
    expect(db.writes).toEqual([]);
  });

  it("rene data gir ingen revisjonsrad, og leseren skriver aldri registerdata", async () => {
    const a = build(A, "pricing-a");
    const db = new FakeDb(a.data);
    await listExperts({ pool: db.pool, clock }, A);
    await verifyRegistry({ pool: db.pool, clock }, A);
    expect(db.audits).toEqual([]);
    expect(db.calls.some((c) => c.text.includes("INSERT INTO audit_events"))).toBe(false);
    expect(db.writes).toEqual([]);
  });

  it("en feil i revisjonsskrivingen maskerer aldri resultatet (best effort)", async () => {
    const { db } = mixed();
    db.failAudit = true;
    const out = await listExperts({ pool: db.pool, clock }, A);
    expect(out.map((e) => e.expert_id)).toEqual(["pricing-a"]);
    expect(db.calls.some((c) => c.text.includes("INSERT INTO audit_events"))).toBe(true);
    expect(db.audits).toEqual([]);
  });

  it("showVersion: en fremmed versjon er `version_unknown` (samme svar som en ukjent, ingen orakel) og telles", async () => {
    const { b, db } = mixed();
    await expect(showVersion({ pool: db.pool, clock }, A, b.version_id)).rejects.toMatchObject({ code: "version_unknown" });
    expect(auditOf(db.audits[0]!).payload).toMatchObject({ foreign_rows: 1 });
    db.audits.length = 0;
    await expect(showVersion({ pool: db.pool, clock }, A, `exv1_${"0".repeat(64)}`)).rejects.toMatchObject({ code: "version_unknown" });
    expect(db.audits).toEqual([]);
    await expect(showVersion({ pool: db.pool, clock }, A, "not-a-version")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("showVersion: samme ekspert-ID i to tenanter, med den fremmede raden først, gir aldri den andres data (fail closed)", async () => {
    const a = build(A, "pricing");
    const b = build(B, "pricing");
    expect(b.version_id).not.toBe(a.version_id);
    const db = new FakeDb(merge(b.data, a.data));
    await expect(showVersion({ pool: db.pool, clock }, A, a.version_id)).rejects.toMatchObject({ code: "integrity_failed", detail: "identity_mismatch" });
    expect(auditOf(db.audits[0]!).payload.foreign_rows).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(db.audits)).not.toContain(b.version_id);
  });

  it("revisjonsankrene følger samme tenantvakt: et fremmed tilbakekallingsanker merker aldri vår versjon og telles", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const full = (over: Partial<AnchorInput> = {}): AnchorRecord => anchorRecord({ expert_id: "pricing-a", version_id: a.version_id, seq: "1", entry_hash: sha("entry"), genesis_hash: sha("some-chain"), ...over });
    // et tilbakekallingsanker som KUN bærer ekspert og versjon (ingen sjekkpunktfelt)
    const recallOnly = { expert: expertRef("pricing-a"), version: full().version };
    const anchor = (tenant: string, type: string, value: unknown = recallOnly): AnchorRow => ({ tenant_id: tenant, type, anchor: value });
    const foreign = new FakeDb({ ...a.data, anchors: [anchor(B, "expertise.version_recalled")] });
    expect((await showVersion({ pool: foreign.pool, clock }, A, a.version_id)).state).toBe("published");
    expect(auditOf(foreign.audits[0]!).payload).toMatchObject({ foreign_rows: 1 });
    // vårt eget anker gjør versjonen tilbakekalt, selv uten tilbakekallingsrad
    const own = new FakeDb({ ...a.data, anchors: [anchor(A, "expertise.version_recalled")] });
    expect((await showVersion({ pool: own.pool, clock }, A, a.version_id)).state).toBe("recalled");
    expect((await buildCatalog({ pool: own.pool, clock }, A)).entries[0]).toMatchObject({ freshness: { recalled: true } });
    // et sjekkpunkt for denne kjeden som ikke stemmer: fail closed
    const genesis = a.data.transitions[0]!.entry_hash;
    const moved = new FakeDb({ ...a.data, anchors: [anchor(A, "expertise.version_published", full({ seq: "2", entry_hash: sha("other"), genesis_hash: genesis }))] });
    await expect(showVersion({ pool: moved.pool, clock }, A, a.version_id)).rejects.toMatchObject({ code: "chain_broken", detail: "checkpoint" });
    // et sjekkpunkt for en ANNEN kjede (annen genesis), en annen eksperts sjekkpunkt og et ufullstendig/uleselig anker teller ikke
    const here = full({ genesis_hash: genesis });
    const malformed = [
      null, "[REDACTED:openai_key]", [], {}, { ...here, seq: 0 }, { ...here, seq: "2" }, { ...here, entry: [1, 2, 3] }, { ...here, entry: [...here.entry.slice(1), 2 ** 32] }, { ...here, genesis: [...here.genesis.slice(1), 1.5] }, { ...here, expert: null }
    ];
    const other = new FakeDb({
      ...a.data,
      anchors: [
        anchor(A, "expertise.version_published", full({ seq: "7", genesis_hash: sha("another-chain") })),
        anchor(A, "expertise.version_published", anchorRecord({ expert_id: "pricing-b", version_id: a.version_id, seq: "9", entry_hash: sha("x"), genesis_hash: genesis })),
        ...malformed.map((value) => anchor(A, "expertise.version_published", value)),
        anchor(A, "expertise.version_recalled", { version: [1, 2] })
      ]
    });
    expect((await showVersion({ pool: other.pool, clock }, A, a.version_id)).state).toBe("published");
    // `verify` leser ankrene for HELE tenanten (uten ekspertfilter): en annen eksperts sjekkpunkt må ikke treffe denne eksperten
    expect((await verifyRegistry({ pool: other.pool, clock }, A)).experts.flatMap((e) => e.problems)).toEqual([]);
  });

  it("showVersion: en egen versjon gir kun et sammendrag (aldri pakketeksten), og tilstanden utledes av overgangene", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const db = new FakeDb(a.data);
    const shown = await showVersion({ pool: db.pool, clock }, A, a.version_id);
    expect(shown).toMatchObject({ expert_id: "pricing-a", version_id: a.version_id, state: "published", claim_count: 3, source_count: 2, memory_space_id: "business" });
    expect(shown.transitions.map((t) => t.kind)).toEqual(["registered", "published"]);
    expect(shown.canonical_bytes).toBe(Buffer.byteLength(a.data.versions[0]!.canonical_json, "utf8"));
    expect(JSON.stringify(shown)).not.toMatch(/list price|Statement|example\.org/);
    expect(db.audits).toEqual([]);
  });

  it("verifyRegistry: kun egen tenants eksperter verifiseres (databasekontrollen kalles kun for dem), fremmede rader gir revisjon", async () => {
    const { db } = mixed();
    const result = await verifyRegistry({ pool: db.pool, clock }, A);
    expect(result).toEqual({ ok: true, experts: [{ expert_id: "pricing-a", ok: true, versions_checked: 1, problems: [] }] });
    const verifyCalls = db.calls.filter((c) => c.text.includes("expert_version_transitions_verify")).map((c) => c.params);
    expect(verifyCalls).toEqual([[A, "pricing-a"]]);
    expect(auditOf(db.audits[0]!).payload.foreign_rows).toBe(3);
    await expect(verifyRegistry({ pool: db.pool, clock }, A, { expert_id: "pricing-b" })).rejects.toMatchObject({ code: "expert_unknown" });
    await expect(verifyRegistry({ pool: db.pool, clock }, A, { expert_id: "Bad Id" })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("verifyRegistry: en fremmed versjonsrad med samme versjons-ID gir `tenant_mismatch` og en revisjon, aldri ok", async () => {
    const a = build(A, "pricing");
    const clash = { ...a.data.versions[0]!, tenant_id: B };
    const db = new FakeDb({ ...a.data, versions: [clash, ...a.data.versions] });
    // sammendraget filtreres, men `findVersion` returnerer den fremmede raden først
    const result = await verifyRegistry({ pool: db.pool, clock }, A);
    expect(result.ok).toBe(false);
    expect(result.experts[0]?.problems.join(" ")).toContain("tenant_mismatch");
    expect(auditOf(db.audits[0]!).payload.foreign_rows).toBeGreaterThanOrEqual(1);
  });

  it("buildCatalog: den andre tenantens publiserte ekspert kommer aldri i katalogen, og fremmede rader gir revisjon", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const b = build(B, "pricing-b", { kinds: ["registered", "published"] });
    const db = new FakeDb(merge(b.data, a.data));
    const catalog = await buildCatalog({ pool: db.pool, clock }, A);
    expect(catalog.entries.map((e) => e.expert_id)).toEqual(["pricing-a"]);
    expect(catalog.entries[0]).toMatchObject({ version_id: a.version_id, published: true, freshness: { recalled: false, last_verified_at: null } });
    expect(catalog.dropped).toEqual([]);
    expect(auditOf(db.audits[0]!)).toMatchObject({ type: "expertise.read_tenant_mismatch", tenant: A });
    expect(JSON.stringify([catalog, db.audits])).not.toContain("pricing-b");
  });

  it("buildCatalog: en tilbakekalt nyeste versjon står med `recalled: true` (ingen reserve), og en ikke-publisert ekspert er ikke i katalogen", async () => {
    const recalled = build(A, "pricing-r", { kinds: ["registered", "published", "recalled"] });
    const draft = build(A, "pricing-d", { kinds: ["registered"] });
    const db = new FakeDb(merge(recalled.data, draft.data));
    const catalog = await buildCatalog({ pool: db.pool, clock }, A);
    expect(catalog.entries.map((e) => [e.expert_id, e.freshness.recalled])).toEqual([["pricing-r", true]]);
    expect(db.audits).toEqual([]);
  });

  it("buildCatalog: en versjon som ikke lar seg verifisere utelates med lukket årsak og en revisjon (fail closed)", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const tampered: Dataset = { ...a.data, versions: a.data.versions.map((v) => ({ ...v, canonical_json: `${v.canonical_json} ` })) };
    const db = new FakeDb(tampered);
    const catalog = await buildCatalog({ pool: db.pool, clock }, A);
    expect(catalog.entries).toEqual([]);
    expect(catalog.dropped).toEqual([{ expert_id: "pricing-a", reason: "canonical_mismatch" }]);
    expect(auditOf(db.audits[0]!)).toMatchObject({ type: "expertise.read_entry_dropped", decision: "deny", reason: "integrity_failed" });
    expect(auditOf(db.audits[0]!).payload).toEqual({ foreign_rows: 0, dropped_count: 1, dropped: [{ expert_id: "pricing-a", reason: "canonical_mismatch" }] });
  });

  it("buildCatalog: en ødelagt kjede utelater eksperten uten at andre eksperter påvirkes", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const ok = build(A, "pricing-ok", { variant: "v2", kinds: ["registered", "published"] });
    const broken: Dataset = { ...a.data, transitions: a.data.transitions.map((t, i) => (i === 1 ? { ...t, actor_ref: "user:intruder" } : t)) };
    const db = new FakeDb(merge(broken, ok.data));
    const catalog = await buildCatalog({ pool: db.pool, clock }, A);
    expect(catalog.entries.map((e) => e.expert_id)).toEqual(["pricing-ok"]);
    expect(catalog.dropped).toEqual([{ expert_id: "pricing-a", reason: "chain_broken" }]);
  });
});

describe("verifyRegistry oppdager endringer i TypeScript-leddet alene (uavhengig av databasevaktene)", () => {
  type Mutate = (d: Dataset) => Dataset;
  const label = (id: string): string => id.slice(0, 17);
  const cases: Array<[string, Mutate, (id: string) => string]> = [
    ["kjedelenke endret etter hashing", (d) => ({ ...d, transitions: d.transitions.map((t) => ({ ...t, actor_ref: "user:intruder" })) }), () => "chain_broken_ts:1"],
    ["teksten er gyldig JSON men ikke kanonisk", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, canonical_json: `${v.canonical_json} ` })) }), (id) => `${label(id)}:canonical_mismatch`],
    ["teksten er ikke JSON", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, canonical_json: "{not json" })) }), (id) => `${label(id)}:pack_not_json`],
    ["teksten har feil form", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, canonical_json: "{}" })) }), (id) => `${label(id)}:pack_shape`],
    ["risikoklassen er endret i kolonnen", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, risk_class: "high" })) }), (id) => `${label(id)}:column_mismatch`],
    ["antall claims er endret i kolonnen", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, claim_count: v.claim_count + 1 })) }), (id) => `${label(id)}:column_mismatch`],
    ["antall kilder er endret i kolonnen", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, source_count: v.source_count + 1 })) }), (id) => `${label(id)}:column_mismatch`],
    ["ferskhetsvinduet er endret i kolonnen", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, freshness_window_days: v.freshness_window_days + 1 })) }), (id) => `${label(id)}:column_mismatch`],
    ["forrige versjon er satt i kolonnen men ikke i teksten", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, previous_version_id: `exv1_${"c".repeat(64)}` })) }), (id) => `${label(id)}:column_mismatch`],
    ["skjemaversjonen i kolonnen avviker fra teksten", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, pack_schema_version: "expert-pack/2" })) }), (id) => `${label(id)}:column_mismatch`],
    ["versjons-ID-en er ikke innholdsavtrykket av teksten (kontrollen i leseren alene, uavhengig av CHECK-en i databasen)", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, version_id: `exv1_${"e".repeat(64)}` })) }), () => `exv1_${"e".repeat(12)}:version_id_mismatch`],
    ["minnerommet er endret på versjonen", (d) => ({ ...d, versions: d.versions.map((v) => ({ ...v, memory_space_id: "personal" as const })) }), (id) => `${label(id)}:space_mismatch`],
    ["ekspertens domene er endret", (d) => ({ ...d, experts: d.experts.map((e) => ({ ...e, domain: "other_domain" })) }), (id) => `${label(id)}:identity_mismatch`],
    ["en claim-projeksjon er endret", (d) => ({ ...d, claims: d.claims.map((c, i) => (i === 0 ? { ...c, statement_sha256: sha("other") } : c)) }), (id) => `${label(id)}:projection_mismatch`],
    ["en claim-projeksjon mangler", (d) => ({ ...d, claims: d.claims.slice(1) }), (id) => `${label(id)}:projection_mismatch`],
    ["en kilde-projeksjon er endret (eksportrett)", (d) => ({ ...d, sources: d.sources.map((s, i) => (i === 0 ? { ...s, rights_export: "denied" } : s)) }), (id) => `${label(id)}:projection_mismatch`],
    ["en fremmed claim-rad ligger blant versjonens claims", (d) => ({ ...d, claims: [...d.claims, { ...d.claims[0]!, tenant_id: B, claim_id: "c-foreign" }] }), (id) => `${label(id)}:projection_mismatch`],
    ["en claim-rad navngir en annen ekspert enn versjonens", (d) => ({ ...d, claims: d.claims.map((c, i) => (i === 0 ? { ...c, expert_id: "other-expert" } : c)) }), (id) => `${label(id)}:projection_mismatch`],
    ["en kilde-rad navngir en annen ekspert enn versjonens", (d) => ({ ...d, sources: d.sources.map((s, i) => (i === 0 ? { ...s, expert_id: "other-expert" } : s)) }), (id) => `${label(id)}:projection_mismatch`],
    ["registreringsovergangen mangler", (d) => ({ ...d, transitions: [] }), (id) => `${label(id)}:not_registered`]
  ];

  it.each(cases)("%s", async (_name, mutate, expected) => {
    const a = build(A, "pricing-a");
    const db = new FakeDb(mutate(a.data));
    const result = await verifyRegistry({ pool: db.pool, clock }, A);
    expect(result.ok).toBe(false);
    expect(result.experts[0]?.problems).toContain(expected(a.version_id));
    expect(JSON.stringify(result)).not.toMatch(/list price|Statement for|example\.org/);
  });

  it("databasens egen kjedekontroll gir `chain_broken_db`, og en kjede uten registrering gir `chain_without_registration`", async () => {
    const a = build(A, "pricing-a");
    const db = new FakeDb(a.data);
    db.brokenInDb = "1";
    const result = await verifyRegistry({ pool: db.pool, clock }, A);
    expect(result.experts[0]?.problems).toContain("chain_broken_db:1");
    const empty = new FakeDb({ ...a.data, transitions: [] });
    const r2 = await verifyRegistry({ pool: empty.pool, clock }, A);
    expect(r2.experts[0]?.problems).toContain("chain_without_registration");
  });

  it("en uberørt kjede og uberørte projeksjoner gir ok (kontrolltest for casene over)", async () => {
    const a = build(A, "pricing-a", { kinds: ["registered", "published"] });
    const db = new FakeDb(a.data);
    await expect(verifyRegistry({ pool: db.pool, clock }, A)).resolves.toEqual({ ok: true, experts: [{ expert_id: "pricing-a", ok: true, versions_checked: 1, problems: [] }] });
  });
});
