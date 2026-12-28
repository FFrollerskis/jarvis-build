import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ERASURE_CATALOGUE_VERSION, ERASURE_DERIVED_TABLES, ERASURE_PLAN_CONTRACT_VERSION, ERASURE_PLAN_KIND, ERASURE_RETAINED,
  buildErasurePlanView, erasurePlanDigest, erasureScopeView, type ErasureScope
} from "../src/index.ts";

/**
 * WP-H3 (JARVIS-060): slettplanen som eieren ser FØR en bekreftet sletting. Ren funksjon over `ErasurePreview` (ingen database): kontrakt, klassifisering (innhold/avledet), den faste katalogen over det som BEHOLDES, og digesten som
 * binder bekreftelsen til akkurat denne planen. Katalogen er en lukket liste: en tabell som ikke slettes skal stå her med begrunnelse (aldri stille utelatt), og dokumentreferansene i den skal finnes.
 */
const TENANT = "tenant-plan-1";
const PERSON: ErasureScope = { type: "person", tenant_id: TENANT, person_id: "person-plan-1" };
const TENANT_SCOPE: ErasureScope = { type: "tenant", tenant_id: TENANT };
const SPACE_SCOPE: ErasureScope = { type: "memory_space", tenant_id: TENANT, memory_space_id: "business" };
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const affected = { memory_items: 3, embeddings: 3, memory_versions: 1, sessions: 2, messages: 14, summaries: 0, decisions: 0 };

describe("buildErasurePlanView: kontrakt og klassifisering", () => {
  const plan = buildErasurePlanView(PERSON, { affected, blockers: [] });

  it("har en stabil, versjonert kontrakt og skriver aldri", () => {
    expect(plan.contract_version).toBe(ERASURE_PLAN_CONTRACT_VERSION);
    expect(plan.kind).toBe(ERASURE_PLAN_KIND);
    expect(plan.catalogue_version).toBe(ERASURE_CATALOGUE_VERSION);
    expect(plan.kind).toBe("jarvis.erasure_plan");
    expect(plan.writes).toBe(false);
    expect(plan.scope).toEqual({ type: "person", tenant_id: TENANT, person_id: "person-plan-1", memory_space: null });
    expect(plan.plan_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("deler tabellene i slettes (med antall og klasse) og sjekket-tom; avledet data er merket som avledet", () => {
    expect(plan.deleted).toEqual([
      { table: "embeddings", count: 3, class: "derived" }, { table: "memory_items", count: 3, class: "content" }, { table: "memory_versions", count: 1, class: "derived" },
      { table: "messages", count: 14, class: "content" }, { table: "sessions", count: 2, class: "content" }
    ]);
    expect(plan.checked_empty).toEqual(["decisions", "summaries"]);
    expect(plan.totals).toEqual({ tables_with_rows: 5, content_rows: 19, derived_rows: 4 });
    for (const t of ["embeddings", "memory_versions", "summaries", "memory_profiles", "memory_links", "entities", "commitment_events", "commitment_source_links", "commitment_command_keys"]) expect(ERASURE_DERIVED_TABLES.has(t), t).toBe(true);
    for (const t of ["memory_items", "messages", "sessions", "decisions", "commitment_items"]) expect(ERASURE_DERIVED_TABLES.has(t), t).toBe(false);
  });

  it("forklarer omfanget og sier tydelig at øktene slettes (person og tenant) - og at området sletter mer enn minner", () => {
    expect(plan.explanation_no).toContain("logge inn på nytt");
    expect(buildErasurePlanView(TENANT_SCOPE, { affected, blockers: [] }).explanation_no).toContain("logge inn på nytt");
    expect(buildErasurePlanView(SPACE_SCOPE, { affected, blockers: [] }).explanation_no).toContain("domenedata");
    expect(plan.derived_note_no).toContain("Avledet data");
  });

  it("tar med deterministiske merknader fra forhåndsvisningen og gjør ikke-endelige/negative tellinger til 0 (aldri NaN i en plan)", () => {
    const empty = buildErasurePlanView(PERSON, { affected: { memory_items: 0, messages: 0 }, blockers: ["scope_matches_nothing"] });
    expect(empty.blockers).toEqual(["scope_matches_nothing"]);
    expect(empty.deleted).toEqual([]);
    expect(empty.totals).toEqual({ tables_with_rows: 0, content_rows: 0, derived_rows: 0 });
    const odd = buildErasurePlanView(PERSON, { affected: { a_table: Number.NaN, b_table: -4, c_table: Number.POSITIVE_INFINITY, d_table: 2.9 }, blockers: [] });
    expect(odd.deleted).toEqual([{ table: "d_table", count: 2, class: "content" }]);
    expect(odd.checked_empty).toEqual(["a_table", "b_table", "c_table"]);
  });

  it("er ren: samme inndata gir samme plan, og inndata endres ikke", () => {
    const input = { affected: { ...affected }, blockers: ["x"] };
    const a = buildErasurePlanView(PERSON, input);
    const b = buildErasurePlanView(PERSON, input);
    expect(a).toEqual(b);
    expect(input).toEqual({ affected, blockers: ["x"] });
  });

  it("bærer kun tabellnavn, antall og fast tekst - ingen innhold, ingen identitet utover omfanget", () => {
    const text = JSON.stringify(plan);
    expect(text).not.toMatch(/Eieren liker/);
    expect(Object.keys(plan).sort()).toEqual(["blockers", "catalogue_version", "checked_empty", "contract_version", "deleted", "derived_note_no", "explanation_no", "kind", "plan_digest", "restored", "retained", "scope", "totals", "writes"]);
  });

  it("andres data som gjøres aktive igjen vises for seg: ikke som slettet, ikke i summene og ikke som «sjekket tom»; digesten dekker dem", () => {
    const view = buildErasurePlanView(PERSON, { affected: { memory_items: 2, memory_items_reactivated: 3, messages: 0 }, blockers: [] });
    expect(view.restored).toEqual([{ table: "memory_items_reactivated", count: 3 }]);
    expect(view.deleted.map((d) => d.table)).toEqual(["memory_items"]);
    expect(view.totals).toEqual({ tables_with_rows: 1, content_rows: 2, derived_rows: 0 });
    expect(view.checked_empty).toEqual(["messages"]);
    expect(view.plan_digest).not.toBe(buildErasurePlanView(PERSON, { affected: { memory_items: 2, messages: 0 }, blockers: [] }).plan_digest);
    expect(buildErasurePlanView(PERSON, { affected: { memory_items_reactivated: 0 }, blockers: [] })).toMatchObject({ restored: [], deleted: [], checked_empty: [] });
  });
});

describe("erasurePlanDigest: bekreftelsen er bundet til akkurat denne planen", () => {
  it("er uavhengig av rekkefølgen tellingene kommer i, men ikke av noe annet", () => {
    const a = erasurePlanDigest(PERSON, { memory_items: 3, messages: 14 });
    const b = erasurePlanDigest(PERSON, { messages: 14, memory_items: 3 });
    expect(a).toBe(b);
  });

  it("endres av omfanget (type, tenant, person, område), av hver telling og av en ny tabell (også med 0)", () => {
    const base = erasurePlanDigest(PERSON, { memory_items: 3 });
    expect(erasurePlanDigest({ ...PERSON, person_id: "person-plan-2" }, { memory_items: 3 })).not.toBe(base);
    expect(erasurePlanDigest({ ...PERSON, tenant_id: "tenant-plan-2" }, { memory_items: 3 })).not.toBe(base);
    expect(erasurePlanDigest(TENANT_SCOPE, { memory_items: 3 })).not.toBe(base);
    expect(erasurePlanDigest(SPACE_SCOPE, { memory_items: 3 })).not.toBe(erasurePlanDigest({ ...SPACE_SCOPE, memory_space_id: "personal" }, { memory_items: 3 }));
    expect(erasurePlanDigest(PERSON, { memory_items: 4 })).not.toBe(base);
    expect(erasurePlanDigest(PERSON, { memory_items: 3, messages: 0 })).not.toBe(base);
  });

  it("buildErasurePlanView bruker den: en plan der én telling er endret gir en annen digest", () => {
    const a = buildErasurePlanView(PERSON, { affected, blockers: [] });
    const b = buildErasurePlanView(PERSON, { affected: { ...affected, messages: 15 }, blockers: [] });
    expect(a.plan_digest).not.toBe(b.plan_digest);
    expect(a.plan_digest).toBe(erasurePlanDigest(PERSON, affected));
  });
});

describe("erasureScopeView", () => {
  it("viser kun identifikatorene som hører til omfanget", () => {
    expect(erasureScopeView(PERSON)).toEqual({ type: "person", tenant_id: TENANT, person_id: "person-plan-1", memory_space: null });
    expect(erasureScopeView(TENANT_SCOPE)).toEqual({ type: "tenant", tenant_id: TENANT, person_id: null, memory_space: null });
    expect(erasureScopeView(SPACE_SCOPE)).toEqual({ type: "memory_space", tenant_id: TENANT, person_id: null, memory_space: "business" });
  });
});

describe("katalogen over det som beholdes", () => {
  it("er lukket og velformet: unike id-er, begrunnelse og dokumentreferanse på hver, kun kjente omfang", () => {
    const ids = ERASURE_RETAINED.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ERASURE_RETAINED) {
      expect(r.reason_no.length, r.id).toBeGreaterThan(40);
      expect(r.doc.length, r.id).toBeGreaterThan(5);
      expect(r.tables.length, r.id).toBeGreaterThan(0);
      for (const s of r.scopes ?? []) expect(["person", "tenant", "memory_space", "knowledge_source", "knowledge_document", "conversation"], r.id).toContain(s);
    }
  });

  it("dokumentreferansene finnes i repoet (ingen råtten kilde): hver sti før «§» eller «;» er en ekte fil", () => {
    for (const r of ERASURE_RETAINED) {
      for (const part of r.doc.split(";")) {
        const path = part.trim().split(/\s+/)[0] as string;
        expect(path.startsWith("docs/") || path.startsWith("modules/"), `${r.id}: ${path}`).toBe(true);
        expect(existsSync(`${REPO_ROOT}${path}`), `${r.id}: ${path}`).toBe(true);
      }
    }
  });

  it("filtreres på omfang: person-omfang har sine egne grupper, tenant-omfang har tenant-raden, minneområde har ingen av dem - og alt annet gjelder alle", () => {
    const ids = (scope: ErasureScope): string[] => buildErasurePlanView(scope, { affected, blockers: [] }).retained.map((r) => r.id);
    const personOnly = ["person_scope_knowledge", "person_scope_tasks", "person_scope_unlinked", "person_scope_shared_data"];
    for (const id of personOnly) {
      expect(ids(PERSON), id).toContain(id);
      expect(ids(TENANT_SCOPE), id).not.toContain(id);
      expect(ids(SPACE_SCOPE), id).not.toContain(id);
    }
    // Samtaler har ikke noe minneområde: minneområde-planen sier at de beholdes; person og tenant sletter dem.
    expect(ids(SPACE_SCOPE)).toContain("conversation_history");
    for (const scope of [PERSON, TENANT_SCOPE]) expect(ids(scope), scope.type).not.toContain("conversation_history");
    expect(ids(PERSON)).not.toContain("tenant_row");
    expect(ids(TENANT_SCOPE)).toContain("tenant_row");
    expect(ids(SPACE_SCOPE)).not.toContain("tenant_row");
    expect(ids(PERSON)).not.toContain("tasks_and_tool_state"); // person-omfanget fjerner jobbinnholdet og har sin egen oppføring
    for (const scope of [TENANT_SCOPE, SPACE_SCOPE]) expect(ids(scope), scope.type).toContain("tasks_and_tool_state");
    for (const always of [
      "append_only_evidence", "deletion_ledger", "identity_scaffold", "memory_source_pointers", "external_traces", "backups",
      "identity_links_and_devices", "secret_pointers_and_recovery", "infra_and_deploy_journal", "owner_policies_and_markers", "short_lived_operational_state"
    ]) {
      for (const scope of [PERSON, TENANT_SCOPE, SPACE_SCOPE]) expect(ids(scope), `${always}/${scope.type}`).toContain(always);
    }
    // WP-SECFIX33: CRM slettes med området og tenanten, og står derfor bare som beholdt for omfang som ikke sletter det.
    expect(ids(PERSON)).toContain("crm_core");
    for (const scope of [TENANT_SCOPE, SPACE_SCOPE]) expect(ids(scope), scope.type).not.toContain("crm_core");
  });

  it("katalogen sier ærlig at sikkerhetskopier og eksterne spor ikke er berørt, og at revisjonssporet beholdes", () => {
    const byId = new Map(ERASURE_RETAINED.map((r) => [r.id, r]));
    expect(byId.get("backups")?.reason_no).toMatch(/sikkerhetskopi/);
    expect(byId.get("external_traces")?.reason_no).toMatch(/ikke berørt|ingen slettevei/);
    expect(byId.get("append_only_evidence")?.reason_no).toMatch(/append-only/);
    expect(byId.get("deletion_ledger")?.reason_no).toMatch(/kvittering/);
  });

  it("person-omfanget: minnelagene står ikke som beholdt - det som står igjen er navngitt med begrunnelse", () => {
    const retained = buildErasurePlanView(PERSON, { affected, blockers: [] }).retained;
    const named = new Set(retained.flatMap((r) => r.tables));
    for (const gone of ["memory_items", "memory_versions", "memory_episodes", "memory_vectors", "summaries", "memory_profiles", "messages", "sessions", "artifacts"]) expect(named.has(gone), gone).toBe(false);
    const unlinked = retained.find((r) => r.id === "person_scope_unlinked");
    expect([...(unlinked?.tables ?? [])].sort()).toEqual(["commitments", "deadlines", "decisions", "entities", "relations"]);
    expect(retained.find((r) => r.id === "person_scope_tasks")?.reason_no).toContain("tasks_content");
    expect(retained.find((r) => r.id === "person_scope_shared_data")?.reason_no).toMatch(/minneområde- eller tenant-omfanget/);
  });
});

describe("kildevakt: ren funksjon", () => {
  it("memory-data-plan.ts importerer verken filsystem, database eller prosess", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/memory-data-plan.ts", import.meta.url)), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./erasure-service.ts", "./scope.ts", "node:crypto"]);
    expect(source).not.toMatch(/\bimport\(|\brequire\(/); // ingen dynamiske innlastinger utenom de tre statiske importene over
  });
});
