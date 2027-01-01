import { createHash } from "node:crypto";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { GENESIS_HASH, TRANSITION_CHAIN_DOMAIN, firstBrokenSeq, stateOf, transitionEntryHash, type ChainRow, type StoredChainRow, type TransitionKind } from "../src/chain.ts";
import { REGISTRY_ERROR_CODES, RegistryError, isDriverError, mapDatabaseError, reasonFromDatabaseError } from "../src/errors.ts";
import { CanonicalizationError } from "../src/expertise-adapter.ts";
import { EXPERTISE_FLAG_NAME, parseExpertiseFlag } from "../src/flag.ts";
import { MAX_COLLAPSED_FIELDS, compileReportDigest, compiledWithoutRemovals, identityDifference, packFacts, projectClaims, projectSources, type ExpertIdentity } from "../src/projections.ts";
import { freshnessSnapshotOf, onlyTenant } from "../src/reader.ts";
import { companyRefOf } from "../src/scope-resolver.ts";
import { insertExpert, insertTransition, insertVersion } from "../src/store.ts";
import { actorMetaOf, actorRefOf, assertIdempotencyKey, assertTenantId, safeToken } from "../src/validate.ts";
import { compiled } from "./support/compile.ts";
import { companyScope, draftPack, privateScope, sha } from "./support/fixtures.ts";

/**
 * WP-EX0b: rene enhetstester (ingen database): hash-kjedens formel og feltfølsomhet, tilstandsutledning, projeksjoner, identitetssammenligning, flagget, feilkodene og inputformatene. Databasesiden av samme formel er bevist i `db-backstop.test.ts`.
 */
const US = String.fromCharCode(0x1f);
const STX = String.fromCharCode(0x02);

const baseRow = (over: Partial<ChainRow> = {}): ChainRow => ({
  prev_hash: GENESIS_HASH, tenant_id: "tenant-a", expert_id: "pricing", memory_space_id: "business", seq: "1", version_id: `exv1_${"a".repeat(64)}`, kind: "registered",
  freshness_outcome: null, recall_reason: null, recall_id: null, approval_nonce: null, request_digest: null, approver_device_id: null, policy_version: null, dossier_digest: null,
  constitution_version: null, constitution_digest: null, target_scope: null, actor_ref: "user:person-a", source: "cli", task_id: null, session_id: null, idempotency_key: "register:one", at_text: "2026-11-26T12:00:00.000000Z", ...over
});

const publishedRow = (over: Partial<ChainRow> = {}): ChainRow =>
  baseRow({
    kind: "published", approval_nonce: "nonce-0001abcd", request_digest: sha("request"), approver_device_id: "device-1", policy_version: 7, dossier_digest: sha("dossier"),
    constitution_version: 3, constitution_digest: sha("constitution"), target_scope: "company", idempotency_key: "publish:one", ...over
  });

describe("transitionEntryHash (formelen speilet i migrasjon 190)", () => {
  it("er SHA-256 over domeneprefiks og feltene i fast rekkefølge, skilt med US, og fravær (NULL) som STX", () => {
    const r = baseRow({ task_id: "task-1" });
    const text = [
      TRANSITION_CHAIN_DOMAIN, r.prev_hash, "tenant-a", "pricing", "business", "1", r.version_id, "registered", STX, STX, STX, STX, STX, STX, STX, STX, STX, STX, STX,
      "user:person-a", "cli", "task-1", STX, "register:one", "2026-11-26T12:00:00.000000Z"
    ].join(US);
    expect(transitionEntryHash(r)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    expect(TRANSITION_CHAIN_DOMAIN).toBe("jarvis.expertise.transition-chain/v1");
    expect(GENESIS_HASH).toBe("0".repeat(64));
  });

  it("alle 24 felt påvirker hashen (endring av hvert enkelt gir en ny hash)", () => {
    const base = publishedRow({ task_id: "task-1", session_id: "session-1", recall_id: null });
    const reference = transitionEntryHash(base);
    const changes: Partial<ChainRow>[] = [
      { prev_hash: "1".repeat(64) }, { tenant_id: "tenant-b" }, { expert_id: "other" }, { memory_space_id: "personal" }, { seq: "2" }, { version_id: `exv1_${"b".repeat(64)}` }, { kind: "recalled" },
      { freshness_outcome: "verified" }, { recall_reason: "factual_defect" }, { recall_id: "recall-1" }, { approval_nonce: "nonce-0002abcd" }, { request_digest: sha("other") }, { approver_device_id: "device-2" },
      { policy_version: 8 }, { dossier_digest: sha("other-dossier") }, { constitution_version: 4 }, { constitution_digest: sha("other-constitution") }, { target_scope: "global" }, { actor_ref: "user:person-b" },
      { source: "api" }, { task_id: "task-2" }, { session_id: "session-2" }, { idempotency_key: "publish:two" }, { at_text: "2026-11-26T12:00:00.000001Z" }
    ];
    expect(changes).toHaveLength(24);
    const hashes = new Set<string>([reference]);
    for (const change of changes) {
      const h = transitionEntryHash({ ...base, ...change });
      expect(h, JSON.stringify(change)).not.toBe(reference);
      hashes.add(h);
    }
    expect(hashes.size).toBe(25);
  });

  it("fravær og tom streng kan ikke forveksles, og feltrekkefølgen er bindende (byttede nabofelt gir en annen hash)", () => {
    expect(transitionEntryHash(baseRow({ task_id: null }))).not.toBe(transitionEntryHash(baseRow({ task_id: "" })));
    const a = publishedRow({ approval_nonce: "nonce-aaaaaaaa", approver_device_id: "device-bbbb" });
    const b = publishedRow({ approval_nonce: "device-bbbb", approver_device_id: "nonce-aaaaaaaa" });
    expect(transitionEntryHash(a)).not.toBe(transitionEntryHash(b));
    expect(transitionEntryHash(baseRow({ task_id: "x", session_id: null }))).not.toBe(transitionEntryHash(baseRow({ task_id: null, session_id: "x" })));
  });

  it("en ikke-ASCII verdi i et fritt felt hashes som UTF-8 (samme bytes som databasen)", () => {
    const r = baseRow({ actor_ref: `user:${String.fromCharCode(0xe6, 0xf8, 0xe5)}` });
    const text = [TRANSITION_CHAIN_DOMAIN, r.prev_hash, "tenant-a", "pricing", "business", "1", r.version_id, "registered", STX, STX, STX, STX, STX, STX, STX, STX, STX, STX, STX, r.actor_ref, "cli", STX, STX, "register:one", r.at_text].join(US);
    expect(transitionEntryHash(r)).toBe(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"));
  });
});

function chainOf(length: number): StoredChainRow[] {
  const rows: StoredChainRow[] = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= length; i += 1) {
    const row = baseRow({ seq: String(i), prev_hash: prev, kind: i === 1 ? "registered" : "freshness_checked", freshness_outcome: i === 1 ? null : "verified", idempotency_key: `key-${i}` });
    const stored = { ...row, entry_hash: transitionEntryHash(row) };
    rows.push(stored);
    prev = stored.entry_hash;
  }
  return rows;
}

describe("firstBrokenSeq", () => {
  it("en tom og en hel kjede er intakte", () => {
    expect(firstBrokenSeq([])).toBeNull();
    expect(firstBrokenSeq(chainOf(1))).toBeNull();
    expect(firstBrokenSeq(chainOf(5))).toBeNull();
  });

  it("peker på første ødelagte rad: endret felt, feil lenke, hull, omrokkering, feil start og feil seq-format", () => {
    const c = chainOf(4);
    expect(firstBrokenSeq(c.map((r, i) => (i === 1 ? { ...r, actor_ref: "user:intruder" } : r)))).toBe("2");
    expect(firstBrokenSeq(c.map((r, i) => (i === 2 ? { ...r, prev_hash: "9".repeat(64) } : r)))).toBe("3");
    expect(firstBrokenSeq([c[0]!, c[2]!, c[3]!])).toBe("3");
    expect(firstBrokenSeq([c[1]!, c[0]!, c[2]!])).toBe("2");
    expect(firstBrokenSeq(c.slice(1))).toBe("2");
    expect(firstBrokenSeq(c.map((r, i) => (i === 0 ? { ...r, entry_hash: "f".repeat(64) } : r)))).toBe("1");
    for (const seq of ["0", "01", "1.0", "-1", "1e3", "", "1".repeat(19)]) expect(firstBrokenSeq([{ ...c[0]!, seq }]), seq).toBe(seq);
  });

  it("en rad med riktig egen hash men feil lenke (omregnet entry_hash etter at prev_hash ble byttet) pekes ut av lenkekontrollen alene, og en omregnet rad uten at etterfølgeren følger med brekker kjeden", () => {
    const c = chainOf(4);
    const relinked = (index: number, prev_hash: string): StoredChainRow[] =>
      c.map((r, i) => {
        if (i !== index) return r;
        const row: ChainRow = { ...r, prev_hash };
        return { ...row, entry_hash: transitionEntryHash(row) };
      });
    // raden er selvkonsistent (entry_hash stemmer med innholdet), så kun `prev_hash`-sammenligningen kan peke den ut
    expect(firstBrokenSeq(relinked(2, "9".repeat(64)))).toBe("3");
    expect(firstBrokenSeq(relinked(1, GENESIS_HASH))).toBe("2");
    // første rad med en annen forgjenger enn genesis
    expect(firstBrokenSeq(relinked(0, "9".repeat(64)))).toBe("1");
    // en omregnet hash på en rad midt i kjeden uten at neste rad peker på den nye hashen: brudd ved NESTE rad
    const rehashed = c.map((r, i) => (i === 1 ? { ...r, actor_ref: "user:intruder", entry_hash: transitionEntryHash({ ...r, actor_ref: "user:intruder" }) } : r));
    expect(firstBrokenSeq(rehashed)).toBe("3");
  });

  it("en utelatt hale er en gyldig, kortere kjede (kjent begrensning uten eksternt sjekkpunkt)", () => {
    expect(firstBrokenSeq(chainOf(5).slice(0, 3))).toBeNull();
  });
});

describe("stateOf", () => {
  const k = (...kinds: TransitionKind[]): TransitionKind[] => kinds;
  it("tilbakekalt er endelig og vinner, deretter publisert, deretter registrert; ferskhetskontroller endrer ikke tilstanden", () => {
    expect(stateOf(k())).toBeNull();
    expect(stateOf(k("freshness_checked"))).toBeNull();
    expect(stateOf(k("registered"))).toBe("registered");
    expect(stateOf(k("registered", "freshness_checked"))).toBe("registered");
    expect(stateOf(k("registered", "published"))).toBe("published");
    expect(stateOf(k("registered", "published", "freshness_checked"))).toBe("published");
    expect(stateOf(k("registered", "published", "recalled"))).toBe("recalled");
    expect(stateOf(k("registered", "recalled"))).toBe("recalled");
    expect(stateOf(k("recalled", "published", "registered"))).toBe("recalled");
  });
});

describe("freshnessSnapshotOf (publisering setter aldri last_verified_at)", () => {
  const t = (kind: TransitionKind, outcome: "verified" | "failed" | "source_changed" | null, at: string) => ({ kind, freshness_outcome: outcome, at_text: at });
  it("utledes kun av overgangene i rekkefølge", () => {
    expect(freshnessSnapshotOf([], 90)).toEqual({ recalled: false, last_verified_at: null, window_days: 90, monitor_failed: false, source_changed_since_verified: false });
    expect(freshnessSnapshotOf([t("registered", null, "r"), t("published", null, "p")], 90).last_verified_at).toBeNull();
    const verified = freshnessSnapshotOf([t("freshness_checked", "verified", "v1")], 30);
    expect(verified).toMatchObject({ last_verified_at: "v1", monitor_failed: false });
    // en feilet kontroll gjør en tidligere verifisering ugyldig: ingen dato står igjen som kan leses som «nylig verifisert» (fiksrunde 1: dette er den ENESTE bevisste omskrivingen av en eksisterende forventning her)
    expect(freshnessSnapshotOf([t("freshness_checked", "verified", "v1"), t("freshness_checked", "failed", "f1")], 30)).toMatchObject({ last_verified_at: null, monitor_failed: true });
    expect(freshnessSnapshotOf([t("freshness_checked", "verified", "v1"), t("freshness_checked", "source_changed", "s1")], 30)).toMatchObject({ source_changed_since_verified: true, last_verified_at: "v1" });
    expect(freshnessSnapshotOf([t("freshness_checked", "failed", "f"), t("freshness_checked", "source_changed", "s"), t("freshness_checked", "verified", "v2")], 30)).toEqual({
      recalled: false, last_verified_at: "v2", window_days: 30, monitor_failed: false, source_changed_since_verified: false
    });
    expect(freshnessSnapshotOf([t("freshness_checked", "verified", "v1"), t("recalled", null, "x")], 30)).toMatchObject({ recalled: true, last_verified_at: "v1" });
  });

  /** Fullt uttrykt forventning (alle fem felt) for en rekkefølge av kontroller; vinduet er 30 dager i hele blokken. */
  const snap = (recalled: boolean, last: string | null, failed: boolean, changed: boolean) => ({ recalled, last_verified_at: last, window_days: 30, monitor_failed: failed, source_changed_since_verified: changed });
  const fc = (outcome: "verified" | "failed" | "source_changed", at: string) => t("freshness_checked", outcome, at);

  it("tabell over rekkefølger: en feilet kontroll nullstiller datoen, en ny verified gir ny dato og nullstiller begge flaggene, source_changed beholder datoen", () => {
    // verified -> failed -> verified: ny dato, flagget av
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("failed", "f1"), fc("verified", "v2")], 30)).toEqual(snap(false, "v2", false, false));
    // verified -> failed: ingen dato
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("failed", "f1")], 30)).toEqual(snap(false, null, true, false));
    // failed uten noen tidligere verified: ingen dato, flagget på
    expect(freshnessSnapshotOf([fc("failed", "f1")], 30)).toEqual(snap(false, null, true, false));
    // verified -> source_changed: datoen beholdes, kun kildeflagget på
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("source_changed", "s1")], 30)).toEqual(snap(false, "v1", false, true));
    // verified -> source_changed -> failed og verified -> failed -> source_changed: begge flagg på, ingen dato (rekkefølgen mellom de to spiller ingen rolle)
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("source_changed", "s1"), fc("failed", "f1")], 30)).toEqual(snap(false, null, true, true));
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("failed", "f1"), fc("source_changed", "s1")], 30)).toEqual(snap(false, null, true, true));
    // verified -> source_changed -> verified: ny dato, kildeflagget av
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("source_changed", "s1"), fc("verified", "v2")], 30)).toEqual(snap(false, "v2", false, false));
    // failed -> verified -> failed: den siste feilen nullstiller datoen fra den mellomliggende verified
    expect(freshnessSnapshotOf([fc("failed", "f1"), fc("verified", "v1"), fc("failed", "f2")], 30)).toEqual(snap(false, null, true, false));
    // flere feil på rad og flere verified på rad: siste verified gjelder, og én verified er nok til å slå feilen av
    expect(freshnessSnapshotOf([fc("failed", "f1"), fc("failed", "f2"), fc("verified", "v1")], 30)).toEqual(snap(false, "v1", false, false));
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("verified", "v2")], 30)).toEqual(snap(false, "v2", false, false));
    // registrering og publisering rører verken datoen eller flaggene
    expect(freshnessSnapshotOf([t("registered", null, "r"), fc("verified", "v1"), t("published", null, "p")], 30)).toEqual(snap(false, "v1", false, false));
    expect(freshnessSnapshotOf([t("registered", null, "r"), fc("failed", "f1"), t("published", null, "p")], 30)).toEqual(snap(false, null, true, false));
  });

  it("tilbakekalling er endelig og uavhengig av rekkefølgen: recalled står på uansett hvor i historikken den ligger, og de øvrige feltene utledes som uten den", () => {
    expect(freshnessSnapshotOf([t("recalled", null, "x")], 30)).toEqual(snap(true, null, false, false));
    expect(freshnessSnapshotOf([t("recalled", null, "x"), fc("verified", "v1")], 30)).toEqual(snap(true, "v1", false, false));
    expect(freshnessSnapshotOf([fc("verified", "v1"), t("recalled", null, "x")], 30)).toEqual(snap(true, "v1", false, false));
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("failed", "f1"), t("recalled", null, "x")], 30)).toEqual(snap(true, null, true, false));
    expect(freshnessSnapshotOf([fc("failed", "f1"), t("recalled", null, "x"), fc("verified", "v1")], 30)).toEqual(snap(true, "v1", false, false));
    expect(freshnessSnapshotOf([fc("verified", "v1"), t("recalled", null, "x"), fc("failed", "f1")], 30)).toEqual(snap(true, null, true, false));
    expect(freshnessSnapshotOf([fc("verified", "v1"), fc("source_changed", "s1"), t("recalled", null, "x")], 30)).toEqual(snap(true, "v1", false, true));
  });
});

describe("onlyTenant (tenantvakten på hver rad)", () => {
  it("beholder kun egen tenants rader og teller resten", () => {
    const tally = { foreign: 0 };
    const rows = [{ tenant_id: "a", id: 1 }, { tenant_id: "b", id: 2 }, { tenant_id: "a", id: 3 }, { tenant_id: "A", id: 4 }];
    expect(onlyTenant("a", rows, tally).map((r) => r.id)).toEqual([1, 3]);
    expect(tally.foreign).toBe(2);
    expect(onlyTenant("a", [], tally)).toEqual([]);
  });
});

describe("projeksjoner og identitet", () => {
  const company = compiled(draftPack({ expert_id: "pricing", scope: companyScope("tenant-a"), licensed: true })).pack;

  it("packFacts kopierer identiteten og nøkkelfaktaene (jurisdiksjoner sortert, eier kun for privat scope)", () => {
    expect(packFacts(company)).toMatchObject({ expert_id: "pricing", domain: "saas_pricing", jurisdictions: ["GLOBAL"], scope_kind: "company", owner_person_id: null, risk_class: "low", claim_count: 4, source_count: 3, previous_version_id: null, freshness_window_days: 180 });
    const priv = compiled(draftPack({ expert_id: "mine", scope: privateScope("person-a", "tenant-a"), jurisdictions: ["NO", "GLOBAL"] })).pack;
    expect(packFacts(priv)).toMatchObject({ scope_kind: "private", owner_person_id: "person-a", scope_owner_ref: "user:person-a", jurisdictions: ["GLOBAL", "NO"] });
  });

  it("projeksjonene er sorterte, bærer avtrykk (aldri tekst) og rettighetsfeltene", () => {
    const claims = projectClaims(company);
    expect(claims.map((c) => c.claim_id)).toEqual(["c-001", "c-002", "c-003", "c-lic"]);
    expect(claims[0]?.statement_sha256).toBe(createHash("sha256").update(company.claims.find((c) => c.claim_id === "c-001")!.statement, "utf8").digest("hex"));
    expect(JSON.stringify(claims)).not.toContain("list price");
    expect(claims[2]).toMatchObject({ claim_kind: "summary", derived_from: ["c-001", "c-002"], evidence_refs: [] });
    const sources = projectSources(company);
    expect(sources.map((s) => s.source_id)).toEqual(["src-gov", "src-lic", "src-std"]);
    expect(sources[1]).toMatchObject({ rights_export: "denied", rights_redistribution: "company", evidence_class: "licensed_restricted", source_kind: "licensed_database" });
    expect(JSON.stringify(sources)).not.toContain("example.org");
  });

  it("identityDifference navngir første avvik og ser bort fra rekkefølgen på jurisdiksjoner", () => {
    const facts = packFacts(company);
    const expert: ExpertIdentity = { memory_space_id: "business", domain: facts.domain, acquisition_mode: facts.acquisition_mode, jurisdictions: [...facts.jurisdictions], scope_kind: facts.scope_kind, scope_owner_ref: facts.scope_owner_ref, scope_company_ref: facts.scope_company_ref, scope_access_ref: facts.scope_access_ref };
    expect(identityDifference(expert, facts, "business")).toBeNull();
    expect(identityDifference(expert, facts, "personal")).toBe("memory_space");
    expect(identityDifference({ ...expert, domain: "x" }, facts, "business")).toBe("domain");
    expect(identityDifference({ ...expert, acquisition_mode: "swarm_acquisition" }, facts, "business")).toBe("acquisition_mode");
    expect(identityDifference({ ...expert, jurisdictions: ["GLOBAL", "NO"] }, facts, "business")).toBe("jurisdictions");
    expect(identityDifference({ ...expert, scope_kind: "global" }, facts, "business")).toBe("scope");
    expect(identityDifference({ ...expert, scope_owner_ref: "company:other" }, facts, "business")).toBe("scope");
    expect(identityDifference({ ...expert, scope_company_ref: null }, facts, "business")).toBe("scope");
    expect(identityDifference({ ...expert, scope_access_ref: "acl:x" }, facts, "business")).toBe("scope");
    const two = { ...facts, jurisdictions: ["EU", "NO"] };
    expect(identityDifference({ ...expert, jurisdictions: ["NO", "EU"] }, two, "business")).toBeNull();
  });

  it("compileReportDigest avhenger av hvert felt i rapporten og bærer aldri sti eller tekst", () => {
    const report = { fields_scanned: 10, invisible_stripped: 1, neutralized: [], rejected: [], security_event: false, verbatim_checked: true } as never;
    const base = compileReportDigest(report);
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    for (const change of [{ fields_scanned: 11 }, { invisible_stripped: 2 }, { neutralized: [{}] }, { rejected: [{}] }, { security_event: true }, { verbatim_checked: false }]) {
      expect(compileReportDigest({ ...(report as object), ...change } as never), JSON.stringify(change)).not.toBe(base);
    }
    expect(compileReportDigest({ ...(report as object), neutralized: [{ path: "claims.0.statement" }] } as never)).toBe(compileReportDigest({ ...(report as object), neutralized: [{}] } as never));
  });

  it("compiledWithoutRemovals: bare avtrykket av en kompilering uten fjerning godtas (flere tekstfelt i utkastet og sjekkede råkilder er lov)", () => {
    const stored = { fields_scanned: 10, invisible_stripped: 0, neutralized: [], rejected: [], security_event: false, verbatim_checked: false };
    const digestOf = (change: object): string => compileReportDigest({ ...stored, ...change } as never);
    for (const change of [{}, { fields_scanned: 12 }, { verbatim_checked: true }, { fields_scanned: 10 + MAX_COLLAPSED_FIELDS }]) {
      expect(compiledWithoutRemovals(digestOf(change), stored as never), JSON.stringify(change)).toBe(true);
    }
    for (const change of [{ invisible_stripped: 1 }, { neutralized: [{}] }, { security_event: true }, { fields_scanned: 9 }, { fields_scanned: 11 + MAX_COLLAPSED_FIELDS }]) {
      expect(compiledWithoutRemovals(digestOf(change), stored as never), JSON.stringify(change)).toBe(false);
    }
    // en lagret pakke der en ny kompilering selv fjerner noe, godtas aldri
    for (const change of [{ invisible_stripped: 1 }, { neutralized: [{}] }, { rejected: [{}] }]) {
      expect(compiledWithoutRemovals(digestOf(change), { ...stored, ...change } as never), JSON.stringify(change)).toBe(false);
    }
  });
});

describe("flagget JARVIS_EXPERTISE", () => {
  it("kun nøyaktig `true` er PÅ; usatt, tom og `false` er AV; alt annet er ugyldig (aldri en stille av/på)", () => {
    expect(EXPERTISE_FLAG_NAME).toBe("JARVIS_EXPERTISE");
    expect(parseExpertiseFlag({ JARVIS_EXPERTISE: "true" })).toBe("on");
    expect(parseExpertiseFlag({})).toBe("off");
    expect(parseExpertiseFlag({ JARVIS_EXPERTISE: undefined })).toBe("off");
    expect(parseExpertiseFlag({ JARVIS_EXPERTISE: "" })).toBe("off");
    expect(parseExpertiseFlag({ JARVIS_EXPERTISE: "false" })).toBe("off");
    for (const v of ["TRUE", "True", "1", "0", "yes", "no", "on", "off", "true ", " true", " ", "false ", "null", "enabled", "tru"]) expect(parseExpertiseFlag({ JARVIS_EXPERTISE: v }), JSON.stringify(v)).toBe("invalid");
  });
});

describe("feilkoder", () => {
  it("RegistryError bærer en lukket kode og et lukket detalj-token; fritekst erstattes", () => {
    expect(new RegistryError("invalid_input", "tenant_id")).toMatchObject({ code: "invalid_input", detail: "tenant_id", message: "invalid_input:tenant_id", name: "RegistryError" });
    expect(new RegistryError("secret_in_pack").detail).toBeNull();
    for (const bad of ["with space", "Upper", "x".repeat(61), "a;b", `${String.fromCharCode(0x1b)}[0m`, "", "line\nbreak"]) expect(new RegistryError("store_error", bad).detail, JSON.stringify(bad)).toBe("invalid");
    expect(new Set(REGISTRY_ERROR_CODES).size).toBe(REGISTRY_ERROR_CODES.length);
  });

  it("databasevaktenes årsaker oversettes; databasens egen tekst gjengis aldri", () => {
    expect(reasonFromDatabaseError({ message: "expert_registry:dossier_missing" })).toBe("dossier_missing");
    expect(reasonFromDatabaseError({ message: "ERROR: expert_registry:delete_forbidden experts" })).toBe("delete_forbidden");
    expect(reasonFromDatabaseError({ message: "expert_registry:nonsense" })).toBeNull();
    expect(reasonFromDatabaseError({ message: "plain" })).toBeNull();
    expect(reasonFromDatabaseError(null)).toBeNull();
    expect(reasonFromDatabaseError({ message: 5 })).toBeNull();
    const mapped = (e: unknown): RegistryError => mapDatabaseError(e) as RegistryError;
    expect(mapped({ code: "23514", message: "expert_registry:approval_missing secret-detail" }).code).toBe("approval_missing");
    expect(mapped({ code: "23505", constraint: "expert_version_transitions_approval_once", message: "dup" }).code).toBe("approval_replayed");
    for (const c of ["expert_version_transitions_idempotency_key", "expert_evals_idempotency_key", "expert_recall_events_idempotency_key"]) expect(mapped({ code: "23505", constraint: c, message: "dup" }).code).toBe("idempotency_conflict");
    expect(mapped({ code: "23505", constraint: "expert_versions_pkey", message: "dup" }).code).toBe("version_exists");
    // samme ekspert-id i det andre minnerommet: primærnøkkelen på experts er siste skanse og gir samme lukkede kode som oppslaget før skrivingen
    expect(mapped({ code: "23505", constraint: "experts_pkey", message: "dup" })).toMatchObject({ code: "expert_identity_mismatch", detail: "space" });
    expect(mapped({ code: "23505", constraint: "experts_space_key", message: "dup" }).code).toBe("concurrent_write");
    expect(mapped({ code: "23505", constraint: "something_else", message: "dup" }).code).toBe("concurrent_write");
    expect(mapped({ code: "23514", message: "check constraint violated with a value" }).code).toBe("database_constraint");
    expect(mapped({ code: "42501", message: "new row violates row-level security policy for table experts" }).code).toBe("tenant_mismatch");
    const other = mapped({ code: "23503", message: "insert or update on table violates foreign key constraint with value secret" });
    expect(other).toMatchObject({ code: "store_error", detail: "23503" });
    expect(other.message).not.toMatch(/secret|violates/);
    expect(mapped({ code: "ECONNREFUSED", message: "connect ECONNREFUSED 10.0.0.1:5432" })).toMatchObject({ code: "store_error", detail: "unknown" });
    expect(mapped({ code: "ECONNREFUSED", message: "connect ECONNREFUSED 10.0.0.1:5432" }).message).not.toMatch(/10\.0\.0\.1|5432/);
    expect(mapped({ code: 5, message: "x" })).toMatchObject({ code: "store_error", detail: "unknown" });
    const same = new RegistryError("version_unknown");
    expect(mapDatabaseError(same)).toBe(same);
  });

  it("isDriverError: kun objekter med en `code`-streng (programmeringsfeil maskeres aldri)", () => {
    expect(isDriverError({ code: "23505" })).toBe(true);
    expect(isDriverError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isDriverError(new TypeError("x"))).toBe(false);
    expect(isDriverError({ code: 42 })).toBe(false);
    expect(isDriverError(null)).toBe(false);
    expect(isDriverError("23505")).toBe(false);
  });

  it("isDriverError: SQLSTATE-formen (fem tegn, store bokstaver og siffer) og en lukket liste Node-koder er databasefeil, hver for seg", () => {
    for (const code of ["23505", "23514", "42501", "40001", "40P01", "57P01", "XX000", "08006", "0A000"]) expect(isDriverError({ code }), code).toBe(true);
    for (const code of ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED"]) {
      expect(isDriverError(Object.assign(new Error("x"), { code })), code).toBe(true);
    }
    // listen er lukket: en Node-kode utenfor den er ikke en databasefeil (med mindre den tilfeldigvis har SQLSTATE-formen)
    for (const code of ["ENOENT", "EACCES", "EMFILE", "ERR_INVALID_ARG_TYPE", "ECONNREFUSED2", "econnrefused", "ETIMEDOUT "]) expect(isDriverError({ code }), code).toBe(false);
  });

  it("isDriverError: en `code`-streng i en annen form er ikke en databasefeil (bibliotekfeil og programmeringsfeil skal komme høylytt frem)", () => {
    for (const code of ["lone_surrogate", "too_deep", "non_finite_number", "key_collision", "cycle", "version_unknown", "invalid_input", "23a05", "2350", "235055", "", " 23505", "23505 ", "23-05"]) {
      expect(isDriverError({ code }), JSON.stringify(code)).toBe(false);
    }
    expect(isDriverError(new CanonicalizationError("lone_surrogate", "claims.0.statement"))).toBe(false);
    for (const value of [undefined, 23505, true, [], { code: 23505 }, { code: null }, { code: undefined }, {}, Object.assign(new TypeError("x"), { code: 42 })]) expect(isDriverError(value), String(value)).toBe(false);
  });
});

describe("inputformater", () => {
  it("tenant, idempotensnøkkel og aktør valideres med lukkede mønstre uten å gjengi verdien", () => {
    expect(() => assertTenantId("tenant-a")).not.toThrow();
    for (const bad of ["", " ", "a b", "-a", "a/b", "x".repeat(97), 7, null, undefined]) {
      expect(() => assertTenantId(bad), String(bad)).toThrow(/invalid_input:tenant_id/);
    }
    expect(() => assertIdempotencyKey("register:abc.1-2")).not.toThrow();
    for (const bad of ["", "a b", ":a", "x".repeat(129), 1]) expect(() => assertIdempotencyKey(bad)).toThrow(/invalid_input:idempotency_key/);
    expect(actorMetaOf({ person_id: "person-a", source: "cli" })).toEqual({ actor_ref: "user:person-a", source: "cli", task_id: null, session_id: null });
    expect(actorMetaOf({ person_id: "system", source: "cli", task_id: "t:1", session_id: "s_1" })).toEqual({ actor_ref: "service:system", source: "cli", task_id: "t:1", session_id: "s_1" });
    expect(actorRefOf("person-a")).toBe("user:person-a");
    expect(() => actorMetaOf({ person_id: "bad person", source: "cli" })).toThrow(/person_id/);
    expect(() => actorMetaOf({ person_id: "person-a", source: "Cli" })).toThrow(/source/);
    expect(() => actorMetaOf({ person_id: "person-a", source: "cli", task_id: "bad task" })).toThrow(/task_id/);
    expect(() => actorMetaOf({ person_id: "person-a", source: "cli", session_id: "bad session" })).toThrow(/session_id/);
    try {
      assertTenantId("secret value with spaces");
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
    }
  });

  it("safeToken slipper kun korte, trygge tokens gjennom", () => {
    expect(safeToken("claims[0].statement", 40)).toBe("claims[0].statement");
    for (const bad of ["", "a b", `${String.fromCharCode(0x1b)}x`, "x".repeat(41), 5, null]) expect(safeToken(bad, 40), String(bad)).toBe("invalid");
  });

  it("companyRefOf gir `company:<tenant>` for en gyldig tenant og null ellers", () => {
    expect(companyRefOf("tenant-a")).toBe("company:tenant-a");
    expect(companyRefOf("bad tenant")).toBeNull();
    expect(companyRefOf("")).toBeNull();
  });
});

describe("sink-vakten i store.insertVersion (siste skanse etter service.ts)", () => {
  const { pack, canonical, version_id } = compiled(draftPack({ expert_id: "pricing", scope: companyScope("tenant-a") }));
  const meta = { actor_ref: "user:person-a", source: "cli", task_id: null, session_id: null };
  const input = (canonical_json: string) => ({ facts: packFacts(pack), version_id, canonical_json, space: "business" as const, compile_report_digest: sha("report"), meta });
  const recorder = (): { calls: string[]; client: pg.PoolClient } => {
    const calls: string[] = [];
    const client = { query: async (text: string) => { calls.push(text); return { rows: [], rowCount: 0 }; } };
    return { calls, client: client as unknown as pg.PoolClient };
  };

  it("en kanonisk tekst med en hemmelighet avvises FØR noen spørring, med en lukket kode, og funnet gjengis aldri", async () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const r = recorder();
    const error = await insertVersion(r.client, "tenant-a", input(`${canonical} ${marker}`)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(RegistryError);
    expect((error as RegistryError).code).toBe("secret_in_pack");
    expect((error as RegistryError).message).not.toContain("PRIVATE");
    expect(r.calls).toEqual([]);
  });

  it("en hemmelighet i metadataen (kilde) avvises også FØR noen spørring, med invalid_input", async () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const r = recorder();
    const error = await insertVersion(r.client, "tenant-a", { ...input(canonical), meta: { ...meta, source: marker } }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(RegistryError);
    expect((error as RegistryError).code).toBe("invalid_input");
    expect((error as RegistryError).message).not.toContain("PRIVATE");
    expect(r.calls).toEqual([]);
  });

  it("kontroll: den rene teksten gir nøyaktig én spørring (innsettingen i expert_versions), så avvisningen over skyldes hemmeligheten", async () => {
    const r = recorder();
    await insertVersion(r.client, "tenant-a", input(canonical));
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toContain("INSERT INTO expert_versions");
  });
});

describe("hemmelighetsvakten på alt en kaller bestemmer (aktør, kilde, oppgave, nøkkel) i hver skrivefunksjon som tar metadata", () => {
  // nøkkelformet verdi bygget ved kjøring (aldri en literal): prefiks, understrek og 36 tegn
  const keyShaped = `${["gh", "p"].join("")}_${sha("unit:key-shape").slice(0, 36)}`;
  const meta = { actor_ref: "user:person-a", source: "cli", task_id: null, session_id: null };
  const { pack, version_id } = compiled(draftPack({ expert_id: "pricing", scope: companyScope("tenant-a") }));
  const recorder = (): { calls: string[]; client: pg.PoolClient } => {
    const calls: string[] = [];
    const client = { query: async (text: string) => { calls.push(text); return { rows: [{}], rowCount: 1 }; } };
    return { calls, client: client as unknown as pg.PoolClient };
  };
  const transition = (over: { key?: string; source?: string } = {}) => ({
    expert_id: "pricing", version_id, space: "business" as const, kind: "freshness_checked" as const, idempotency_key: over.key ?? "freshness:one", meta: { ...meta, source: over.source ?? meta.source }
  });
  const rejection = (error: unknown): { code?: string; detail?: string | null; text: string } => ({ ...(error instanceof RegistryError ? { code: error.code, detail: error.detail } : {}), text: String((error as Error)?.message ?? "") });

  it("insertTransition avviser en nøkkelformet idempotensnøkkel og en nøkkelformet kilde FØR noen spørring, uten å gjengi verdien", async () => {
    for (const bad of [transition({ key: keyShaped }), transition({ source: keyShaped })]) {
      const r = recorder();
      const error = await insertTransition(r.client, "tenant-a", bad).then(() => null, (e: unknown) => e);
      expect(rejection(error)).toMatchObject({ code: "invalid_input", detail: "secret_shaped" });
      expect(rejection(error).text).not.toContain(keyShaped.slice(0, 12));
      expect(r.calls).toEqual([]);
    }
  });

  it("insertExpert avviser en nøkkelformet kilde FØR noen spørring", async () => {
    const r = recorder();
    const error = await insertExpert(r.client, "tenant-a", packFacts(pack), "business", { ...meta, source: keyShaped }).then(() => null, (e: unknown) => e);
    expect(rejection(error)).toMatchObject({ code: "invalid_input", detail: "secret_shaped" });
    expect(rejection(error).text).not.toContain(keyShaped.slice(0, 12));
    expect(r.calls).toEqual([]);
  });

  it("kontroll: samme kall med vanlige verdier gir nøyaktig én spørring hver, så avvisningene over skyldes det nøkkelformede", async () => {
    const t = recorder();
    await insertTransition(t.client, "tenant-a", transition());
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toContain("INSERT INTO expert_version_transitions");
    const e = recorder();
    await insertExpert(e.client, "tenant-a", packFacts(pack), "business", meta);
    expect(e.calls).toHaveLength(1);
    expect(e.calls[0]).toContain("INSERT INTO experts");
  });
});
