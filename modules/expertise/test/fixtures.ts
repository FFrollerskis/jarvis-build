import { createHash } from "node:crypto";

/**
 * Felles fixturer for WP-EX0a/EX0c. Alle verdier er syntetiske og generiske (ingen personnavn, selskapsnavn eller utdrag fra eierens planer - repoet er offentlig).
 * Sjekksummer og andre hex-verdier bygges ved kjoering (aldri literale), saa ingen fixtur ligner en hemmelighet.
 */
export const NOW = new Date("2026-11-26T12:00:00.000Z");
export const NOW_ISO = NOW.toISOString();

export const sha = (label: string): string => createHash("sha256").update(`fixture:${label}`).digest("hex");

export type Raw = Record<string, unknown>;

export function clone<T>(value: T): T {
  return structuredClone(value);
}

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

export function licensedSource(id: string, over: Raw = {}): Raw {
  return publicSource(id, {
    kind: "licensed_database",
    primacy: "secondary",
    evidence_class: "licensed_restricted",
    rights: rights({ license_id: "lic-001", redistribution: "company", export: "denied" }),
    ...over
  });
}

export function internalSource(id: string, company = "company:alpha", over: Raw = {}): Raw {
  return publicSource(id, {
    kind: "company_internal",
    primacy: "primary",
    locator: `internal:${id}`,
    publisher: null,
    published_at: null,
    evidence_class: "internal_company",
    origin_ref: company,
    rights: rights({ redistribution: "company" }),
    ...over
  });
}

export function empireSharedSource(id: string, empire = "empire:omega", over: Raw = {}): Raw {
  return publicSource(id, {
    kind: "company_internal",
    primacy: "primary",
    locator: `internal:${id}`,
    publisher: null,
    published_at: null,
    evidence_class: "internal_empire_shared",
    origin_ref: empire,
    share_ref: "share:grant-001",
    rights: rights({ redistribution: "empire" }),
    ...over
  });
}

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
    taint: { evidence_class: "public_shareable", origin_ref: null },
    evidence_scope: "global",
    tags: ["pricing"],
    ...over
  };
}

/** Frisk etikett per kall: et delt objekt ville aliase flere stier i pakken (en mutasjon paa en sti slo ut paa alle). */
const publicTaint = (): Raw => ({ evidence_class: "public_shareable", origin_ref: null });

/** En gyldig, global, lavrisiko-pakke med alle seksjoner fylt (claims, prosedyre, beslutningstre, eksempel, sjekkliste, kjent ukjent, verktoykrav, endringslogg). */
export function validPack(over: Raw = {}): Raw {
  return {
    expert: {
      schema_version: "expert-pack/1",
      expert_id: "saas-pricing",
      title: "SaaS pricing",
      domain: "saas_pricing",
      jurisdictions: ["GLOBAL"],
      risk_class: "low",
      acquisition_mode: "manual_curated",
      scope: { kind: "global", owner_ref: null, company_ref: null, access_ref: null },
      language: "en",
      freshness_window_days: 180,
      previous_version_id: null
    },
    sources: [publicSource("src-gov"), publicSource("src-std", { kind: "standard_body", title: "Public standard" })],
    claims: [
      claim("c-001"),
      claim("c-002", { evidence_refs: ["src-std"], tags: ["pricing", "tiers"] }),
      claim("c-003", { kind: "summary", evidence_refs: [], derived_from: ["c-001", "c-002"] })
    ],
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
    decision_trees: [
      {
        tree_id: "t-001",
        title: "Tier choice",
        root_node_id: "n-root",
        jurisdictions: ["GLOBAL"],
        as_of: "2026-11-01",
        nodes: [
          {
            node_id: "n-root",
            kind: "question",
            text: "Is the buyer an enterprise?",
            branches: [
              { when: { fact: "buyer_type", op: "eq", value: "enterprise" }, next_node_id: "n-ent" },
              { when: { fact: "buyer_type", op: "neq", value: "enterprise" }, next_node_id: "n-smb" }
            ],
            escalation: "none"
          },
          { node_id: "n-ent", kind: "outcome", text: "Offer the enterprise tier.", branches: [], escalation: "none" },
          { node_id: "n-smb", kind: "outcome", text: "Offer the standard tier.", branches: [], escalation: "owner_confirmation" }
        ],
        claim_refs: ["c-001"],
        evidence_refs: [],
        taint: publicTaint(),
        evidence_scope: "global"
      }
    ],
    examples: [{ example_id: "e-001", title: "Worked example", text: "A product at 40 units and a unit cost of 5 has a margin of 35 per unit.", claim_refs: ["c-001"], evidence_refs: [], taint: publicTaint(), evidence_scope: "global" }],
    checklists: [
      {
        checklist_id: "k-001",
        title: "Pricing review",
        items: [
          { item_id: "i-1", text: "Cost base documented.", claim_refs: ["c-001"] },
          { item_id: "i-2", text: "Alternative compared.", claim_refs: ["c-002"] }
        ],
        claim_refs: [],
        evidence_refs: ["src-gov"],
        taint: publicTaint(),
        evidence_scope: "global"
      }
    ],
    tool_requirements: { requirements: [{ tool_id: "knowledge", action: "search", necessity: "optional" }] },
    known_unknowns: [{ unknown_id: "u-001", kind: "gap", description: "Regional price sensitivity is not covered.", jurisdictions: ["GLOBAL"], claim_refs: ["c-001"], evidence_refs: [], taint: publicTaint(), evidence_scope: "global" }],
    evals: {
      suites: [
        { suite_id: "suite-coverage", suite_version: 1, suite_digest: sha("suite:coverage:1"), kind: "domain_coverage" },
        { suite_id: "suite-injection", suite_version: 1, suite_digest: sha("suite:injection:1"), kind: "security_injection" },
        { suite_id: "suite-scope", suite_version: 1, suite_digest: sha("suite:scope:1"), kind: "scope_rights" }
      ]
    },
    changelog: [{ change_id: "ch-001", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: ["c-001", "c-002", "c-003"], from_version_id: null }],
    ...over
  };
}

export const GLOBAL_SCOPE: Raw = { kind: "global", owner_ref: null, company_ref: null, access_ref: null };
export const companyScope = (company = "company:alpha"): Raw => ({ kind: "company", owner_ref: company, company_ref: company, access_ref: null });
export const empireScope = (empire = "empire:omega"): Raw => ({ kind: "empire", owner_ref: empire, company_ref: null, access_ref: null });
export const privateScope = (user = "user:u1", company: string | null = null): Raw => ({ kind: "private", owner_ref: user, company_ref: company, access_ref: null });

/** Minimal, gyldig pakke med valgfritt scope, kilder og claims (bare det som trengs for aa teste proveniens, rettigheter og porter). */
export function minimalPack(opts: { scope?: Raw; sources: Raw[]; claims: Raw[]; risk?: string; expert?: Raw }): Raw {
  const claimIds = opts.claims.map((c) => c["claim_id"] as string);
  return {
    expert: {
      schema_version: "expert-pack/1",
      expert_id: "minimal-pack",
      title: "Minimal pack",
      domain: "minimal",
      jurisdictions: ["GLOBAL"],
      risk_class: opts.risk ?? "low",
      acquisition_mode: "manual_curated",
      scope: opts.scope ?? GLOBAL_SCOPE,
      language: "en",
      freshness_window_days: 90,
      previous_version_id: null,
      ...(opts.expert ?? {})
    },
    sources: opts.sources,
    claims: opts.claims,
    procedures: [],
    decision_trees: [],
    examples: [],
    checklists: [],
    tool_requirements: { requirements: [] },
    known_unknowns: [],
    evals: { suites: [] },
    changelog: [{ change_id: "ch-1", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: claimIds, from_version_id: null }]
  };
}

/** Company-scoped variant: the pack belongs to `company:alpha` and may carry that company's internal evidence. */
export function companyPack(over: Raw = {}): Raw {
  const pack = validPack();
  (pack["expert"] as Raw)["expert_id"] = "alpha-pricing";
  (pack["expert"] as Raw)["scope"] = { kind: "company", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null };
  return { ...pack, ...over };
}

/** Seeded PRNG (mulberry32) so property tests are deterministic and need no extra dependency. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Collects every path to a leaf (string/number/boolean/null) of a JSON value. */
export function leafPaths(value: unknown, prefix: Array<string | number> = []): Array<Array<string | number>> {
  if (value === null || typeof value !== "object") return [prefix];
  const out: Array<Array<string | number>> = [];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...leafPaths(v, [...prefix, i])));
  else for (const k of Object.keys(value)) out.push(...leafPaths((value as Raw)[k], [...prefix, k]));
  return out;
}

/** Collects every path to an object (record) node of a JSON value. */
export function objectPaths(value: unknown, prefix: Array<string | number> = []): Array<Array<string | number>> {
  if (value === null || typeof value !== "object") return [];
  const out: Array<Array<string | number>> = [];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...objectPaths(v, [...prefix, i])));
  else {
    out.push(prefix);
    for (const k of Object.keys(value)) out.push(...objectPaths((value as Raw)[k], [...prefix, k]));
  }
  return out;
}

export function getAt(root: unknown, path: ReadonlyArray<string | number>): unknown {
  let cur: unknown = root;
  for (const p of path) cur = (cur as Record<string | number, unknown>)[p];
  return cur;
}

export function setAt(root: unknown, path: ReadonlyArray<string | number>, value: unknown): void {
  if (path.length === 0) throw new Error("cannot set root");
  const parent = getAt(root, path.slice(0, -1)) as Record<string | number, unknown>;
  parent[path[path.length - 1] as string | number] = value;
}
