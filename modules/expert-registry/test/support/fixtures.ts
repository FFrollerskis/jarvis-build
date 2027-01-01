import { createHash } from "node:crypto";

/**
 * WP-EX0b: egne, syntetiske pakkefixturer (ingen personnavn, selskapsnavn eller utdrag fra eierens planer: repoet er offentlig). Sjekksummer og andre hex-verdier bygges ved kjøring (aldri literale), så ingen fixtur ligner en hemmelighet.
 * Registerets tester importerer ALDRI bibliotekets egne fixturer: pakkeformen her er en uavhengig beskrivelse av hva en gyldig pakke er.
 */
export const NOW = new Date("2026-11-26T12:00:00.000Z");
export type Raw = Record<string, unknown>;

export const sha = (label: string): string => createHash("sha256").update(`ex0b-fixture:${label}`).digest("hex");
export const clone = <T>(value: T): T => structuredClone(value);

export function rights(over: Raw = {}): Raw {
  return {
    access: "granted",
    retention: "granted",
    retention_days: null,
    derivative: "granted",
    redistribution: "unrestricted",
    export: "granted",
    license_id: null,
    license_expires_at: null,
    review_due_at: null,
    ...over
  };
}

export function publicSource(id: string, over: Raw = {}): Raw {
  return {
    source_id: id,
    title: `Public source ${id}`,
    kind: "official_primary",
    primacy: "primary",
    locator: `https://example.org/${id}`,
    publisher: "Example Authority",
    published_at: "2025-06-01",
    retrieved_at: "2026-11-01T10:00:00.000Z",
    checksum_sha256: sha(`source:${id}`),
    quarantine_ref: `q-${id}`,
    evidence_class: "public_shareable",
    origin_ref: null,
    share_ref: null,
    rights: rights(),
    ...over
  };
}

/** En lisensiert kilde uten eksportrett (kan lagres og brukes internt, men aldri eksporteres). */
export function licensedSource(id: string, over: Raw = {}): Raw {
  return publicSource(id, {
    kind: "licensed_database",
    primacy: "secondary",
    evidence_class: "licensed_restricted",
    rights: rights({ license_id: "lic-001", redistribution: "company", export: "denied" }),
    ...over
  });
}

const publicTaint = (): Raw => ({ evidence_class: "public_shareable", origin_ref: null });

export function claim(id: string, over: Raw = {}): Raw {
  return {
    claim_id: id,
    kind: "fact",
    statement: `Statement for ${id}.`,
    jurisdictions: ["GLOBAL"],
    as_of: "2026-11-01",
    valid_from: null,
    valid_until: null,
    evidence_refs: ["src-gov"],
    derived_from: [],
    taint: publicTaint(),
    evidence_scope: "global",
    tags: ["pricing"],
    ...over
  };
}

export const GLOBAL_SCOPE: Raw = { kind: "global", owner_ref: null, company_ref: null, access_ref: null };
export const companyScope = (tenant: string): Raw => ({ kind: "company", owner_ref: `company:${tenant}`, company_ref: `company:${tenant}`, access_ref: null });
export const businessUnitScope = (tenant: string, unit: string): Raw => ({ kind: "business_unit", owner_ref: `bu:${unit}`, company_ref: `company:${tenant}`, access_ref: null });
export const restrictedScope = (tenant: string, access = "acl:board"): Raw => ({ kind: "restricted", owner_ref: `company:${tenant}`, company_ref: `company:${tenant}`, access_ref: access });
export const privateScope = (person: string, tenant: string | null = null): Raw => ({ kind: "private", owner_ref: `user:${person}`, company_ref: tenant === null ? null : `company:${tenant}`, access_ref: null });
export const empireScope = (empire = "empire:omega"): Raw => ({ kind: "empire", owner_ref: empire, company_ref: null, access_ref: null });

export interface DraftOptions {
  readonly expert_id?: string;
  readonly domain?: string;
  readonly jurisdictions?: string[];
  readonly risk_class?: "low" | "medium" | "high";
  readonly scope?: Raw;
  readonly previous_version_id?: string | null;
  /** Varierer teksten slik at innholdet (og dermed versjons-ID-en) blir ulikt. */
  readonly variant?: string;
  /** Legger til en lisensiert kilde uten eksportrett og en claim som hviler på den (evidens- og scope-klassen `company`). */
  readonly licensed?: boolean;
  readonly title?: string;
}

/**
 * Et gyldig utkast med alle seksjoner fylt. `expert_id`, scope, risiko og forgjenger styres av opsjonene; `variant` gir ulikt innhold.
 */
export function draftPack(opts: DraftOptions = {}): Raw {
  const variant = opts.variant ?? "v1";
  const licensed = opts.licensed === true;
  const sources: Raw[] = [publicSource("src-gov"), publicSource("src-std", { kind: "standard_body", title: "Public standard" })];
  const claims: Raw[] = [
    claim("c-001", { statement: `The list price follows the value delivered (${variant}).` }),
    claim("c-002", { statement: `A tier needs a clear buyer segment (${variant}).`, evidence_refs: ["src-std"], tags: ["pricing", "tiers"] }),
    claim("c-003", { kind: "summary", statement: `Price and tier are reviewed together (${variant}).`, evidence_refs: [], derived_from: ["c-001", "c-002"] })
  ];
  if (licensed) {
    sources.push(licensedSource("src-lic"));
    claims.push(claim("c-lic", { statement: `A licensed benchmark states the median tier count (${variant}).`, evidence_refs: ["src-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" }));
  }
  return {
    expert: {
      schema_version: "expert-pack/1",
      expert_id: opts.expert_id ?? "saas-pricing",
      title: opts.title ?? "SaaS pricing",
      domain: opts.domain ?? "saas_pricing",
      jurisdictions: opts.jurisdictions ?? ["GLOBAL"],
      risk_class: opts.risk_class ?? "low",
      acquisition_mode: "manual_curated",
      scope: opts.scope ?? GLOBAL_SCOPE,
      language: "en",
      freshness_window_days: 180,
      previous_version_id: opts.previous_version_id ?? null
    },
    sources,
    claims,
    procedures: [
      {
        procedure_id: "p-001",
        title: "Set a price",
        purpose: "Choose an initial list price.",
        jurisdictions: ["GLOBAL"],
        as_of: "2026-11-01",
        preconditions: ["The cost base is known."],
        steps: [
          { step_id: "s-1", text: "Estimate the value delivered to the customer.", claim_refs: ["c-001"] },
          { step_id: "s-2", text: "Compare with the nearest alternative.", claim_refs: ["c-002"] }
        ],
        claim_refs: ["c-003"],
        evidence_refs: [],
        taint: publicTaint(),
        evidence_scope: "global"
      }
    ],
    decision_trees: [],
    examples: [],
    checklists: [],
    tool_requirements: { requirements: [] },
    known_unknowns: [],
    evals: {
      suites: [
        { suite_id: "suite-coverage", suite_version: 1, suite_digest: sha("suite:coverage:1"), kind: "domain_coverage" },
        { suite_id: "suite-injection", suite_version: 1, suite_digest: sha("suite:injection:1"), kind: "security_injection" },
        { suite_id: "suite-scope", suite_version: 1, suite_digest: sha("suite:scope:1"), kind: "scope_rights" }
      ]
    },
    changelog: [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: claims.map((c) => c["claim_id"] as string), from_version_id: null }]
  };
}

/**
 * Et utkast som består kontrollen ved bruk (WP-EX4): claimene med evidens hviler på TO uavhengige kilder (ulik utgiver og domene). `draftPack` alene har én utgiver og ett domene, så den holdes tilbake med `JARVIS_EXPERT_VERIFY=on`.
 */
export function supportedDraft(opts: DraftOptions = {}): Raw {
  const draft = draftPack(opts);
  draft["sources"] = (draft["sources"] as Raw[]).map((s) => (s["source_id"] === "src-std" ? { ...s, publisher: "Example Standards Body", locator: "https://example.net/std" } : s));
  draft["claims"] = (draft["claims"] as Raw[]).map((c) => (c["claim_id"] === "c-001" || c["claim_id"] === "c-002" ? { ...c, evidence_refs: ["src-gov", "src-std"] } : c));
  return draft;
}
