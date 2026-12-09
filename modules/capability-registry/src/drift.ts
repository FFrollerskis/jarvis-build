import { createHash } from "node:crypto";
import {
  CAPABILITY_PAGE_MAX, CatalogEntrySchema, canonicalStringify, type CapabilityCatalogPort, type CapabilityClass, type CapabilityEClass, type CapabilityRegistryReader, type CapabilityReviewReason, type CapabilityReviewRequest,
  type CapabilitySkillView, type CapabilityState, type CatalogEntry, type JsonValue
} from "@jarvis/contracts";
import { CapabilityRegistryError } from "./errors.ts";
import { deriveClasses, eRank, maxE, maxRisk, riskRank, type ToolFacts } from "./risk.ts";
import { parseSkillSpec } from "./skill.ts";

/**
 * WP-EV18 K8: DRIFT mellom registeret og katalogen (verktøyregisteret/connector-manifestene), som en ren beregning over DATA. Registeret er ikke en kopi av katalogens sannhet: det peker på `(tool_id, action)` og lagrer klassen den ble
 * registrert med. Når katalogen siden har flyttet seg, er det SYNLIG, aldri stille:
 *   - `tool_missing`: en ikke-avviklet versjon peker på et verktøy som ikke lenger finnes i katalogen;
 *   - `class_raised` / `class_lowered`: klassen utledet av katalogens NÅVÆRENDE fakta er høyere/lavere enn den lagrede (høyere er det alvorlige tilfellet: skillen kan ha mer kapabilitet enn godkjent);
 *   - `spec_unreadable`: den lagrede spesifikasjonen lar seg ikke lese som en skill (tegn på tukling, siden den er uforanderlig og hashet);
 *   - `unregistered_tool`: et verktøy i katalogen som ingen skill (i noen tilstand) peker på.
 * Drift ENDRER ingenting: en tilstand flyttes kun av overgangskoden. `reviewRequestsForDrift` bygger gjennomgangsforespørslene (`requestReview`, som heller aldri endrer en tilstand) slik at eier/pipeline ser dem.
 */
export const DRIFT_KINDS = Object.freeze(["tool_missing", "class_raised", "class_lowered", "spec_unreadable", "unregistered_tool"] as const);
export type DriftKind = (typeof DRIFT_KINDS)[number];

export interface DriftClasses {
  readonly risk_class: CapabilityClass;
  readonly activation_class: CapabilityEClass;
}

export interface DriftFinding {
  readonly kind: DriftKind;
  readonly ev_capability_id: string | null;
  readonly slug: string | null;
  readonly version: string | null;
  readonly state: CapabilityState | null;
  /** `tool_id.action` for funn som gjelder ett verktøy. */
  readonly tool_ref: string | null;
  readonly stored: DriftClasses | null;
  readonly derived: DriftClasses | null;
}

export interface DriftReport {
  readonly findings: readonly DriftFinding[];
  readonly checked_skills: number;
  readonly checked_versions: number;
  readonly catalog_entries: number;
}

const keyOf = (e: { tool_id: string; action: string }): string => `${e.tool_id}.${e.action}`;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Klassen utledet fra katalogens nåværende fakta, slik registreringen regnet den (maks av utledet og påstått), men uten å kaste: drift er en rapport, ikke en avvisning. */
function classesNow(spec: ReturnType<typeof parseSkillSpec>, facts: readonly ToolFacts[]): DriftClasses {
  const derived = deriveClasses(spec, facts);
  return {
    risk_class: spec.claimed.risk_class === null ? derived.risk_class : maxRisk(derived.risk_class, spec.claimed.risk_class),
    activation_class: spec.claimed.activation_class === null ? derived.activation_class : maxE(derived.activation_class, spec.claimed.activation_class)
  };
}

/** Rent: sammenligner registerets skills (med versjoner) mot katalogens oppføringer. Rekkefølgen på funnene er deterministisk. */
export function computeDrift(skills: readonly CapabilitySkillView[], catalog: readonly CatalogEntry[]): DriftReport {
  const byKey = new Map<string, ToolFacts>();
  for (const entry of catalog) {
    const { source: _source, ...facts } = entry;
    byKey.set(keyOf(entry), facts);
  }
  const referenced = new Set<string>();
  const findings: DriftFinding[] = [];
  let versions = 0;
  for (const skill of skills) {
    for (const v of skill.versions) {
      versions += 1;
      let spec: ReturnType<typeof parseSkillSpec>;
      try {
        spec = parseSkillSpec(v.spec);
      } catch (error) {
        if (!(error instanceof CapabilityRegistryError)) throw error;
        if (v.state !== "DEPRECATED") {
          findings.push({ kind: "spec_unreadable", ev_capability_id: skill.ev_capability_id, slug: skill.slug, version: v.version, state: v.state, tool_ref: null, stored: { risk_class: v.risk_class, activation_class: v.activation_class }, derived: null });
        }
        continue;
      }
      for (const ref of spec.tool_refs) referenced.add(keyOf(ref));
      if (v.state === "DEPRECATED") continue;
      const present: ToolFacts[] = [];
      for (const ref of spec.tool_refs) {
        const facts = byKey.get(keyOf(ref));
        if (facts === undefined) {
          findings.push({ kind: "tool_missing", ev_capability_id: skill.ev_capability_id, slug: skill.slug, version: v.version, state: v.state, tool_ref: keyOf(ref), stored: { risk_class: v.risk_class, activation_class: v.activation_class }, derived: null });
        } else {
          present.push(facts);
        }
      }
      // Er ett av verktøyene borte, er resten av utledningen ufullstendig: klasse-drift meldes bare for en skill der ALLE referansene finnes.
      if (present.length !== spec.tool_refs.length) continue;
      const now = classesNow(spec, present);
      const raised = riskRank(now.risk_class) > riskRank(v.risk_class) || eRank(now.activation_class) > eRank(v.activation_class);
      const lowered = riskRank(now.risk_class) < riskRank(v.risk_class) || eRank(now.activation_class) < eRank(v.activation_class);
      if (raised || lowered) {
        findings.push({
          kind: raised ? "class_raised" : "class_lowered", ev_capability_id: skill.ev_capability_id, slug: skill.slug, version: v.version, state: v.state, tool_ref: null,
          stored: { risk_class: v.risk_class, activation_class: v.activation_class }, derived: now
        });
      }
    }
  }
  for (const entry of catalog) {
    if (!referenced.has(keyOf(entry))) {
      findings.push({ kind: "unregistered_tool", ev_capability_id: null, slug: null, version: null, state: null, tool_ref: keyOf(entry), stored: null, derived: null });
    }
  }
  // funn om en skill først (sortert på skill-id og versjon), verktøy uten skill sist: deterministisk og uavhengig av inndatarekkefølgen
  const unbound = (f: DriftFinding): number => (f.ev_capability_id === null ? 1 : 0);
  findings.sort((a, b) => unbound(a) - unbound(b) || cmp(a.ev_capability_id ?? "", b.ev_capability_id ?? "") || cmp(a.version ?? "", b.version ?? "") || cmp(a.kind, b.kind) || cmp(a.tool_ref ?? "", b.tool_ref ?? ""));
  return { findings, checked_skills: skills.length, checked_versions: versions, catalog_entries: catalog.length };
}

/** Leser ALLE skills i tenanten gjennom lese-grensesnittet (side for side) og sammenligner dem mot katalogen. Kun lesing: registeret endres ikke. */
export async function detectDrift(reader: CapabilityRegistryReader, tenantId: string, catalog: CapabilityCatalogPort): Promise<DriftReport> {
  const entries: CatalogEntry[] = [];
  for (const raw of await catalog.entries()) {
    const parsed = CatalogEntrySchema.safeParse(raw);
    if (!parsed.success) throw new CapabilityRegistryError("catalog_invalid", parsed.error.issues[0]?.path.map(String).join(".") || "entry");
    entries.push(parsed.data);
  }
  const skills: CapabilitySkillView[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await reader.list(tenantId, { limit: CAPABILITY_PAGE_MAX, ...(after !== undefined ? { after } : {}) });
    for (const summary of page.skills) {
      const view = await reader.get(tenantId, summary.ev_capability_id);
      if (view !== null) skills.push(view);
    }
    if (page.next_after === null) break;
    after = page.next_after;
  }
  return computeDrift(skills, entries);
}

const REVIEW_REASON: Readonly<Record<Exclude<DriftKind, "unregistered_tool">, CapabilityReviewReason>> = Object.freeze({
  tool_missing: "tool_missing",
  class_raised: "class_changed",
  class_lowered: "class_changed",
  spec_unreadable: "drift_detected"
});

/**
 * Bygger gjennomgangsforespørslene for funnene som gjelder en eksisterende skill (`unregistered_tool` har ingen skill å peke på og hører til seeding). Nøkkelen er avledet av funnet OG katalogens innhold, så samme drift gir
 * samme nøkkel (ingen duplikater ved gjentatt kjøring), mens en ny drift får en ny nøkkel.
 */
export function reviewRequestsForDrift(
  tenantId: string,
  report: DriftReport,
  requester: { readonly kind: CapabilityReviewRequest["requested_by"]["kind"]; readonly ref: string },
  source: string
): CapabilityReviewRequest[] {
  const out: CapabilityReviewRequest[] = [];
  for (const f of report.findings) {
    if (f.kind === "unregistered_tool" || f.ev_capability_id === null || f.version === null) continue;
    const digest = createHash("sha256").update(canonicalStringify({ kind: f.kind, id: f.ev_capability_id, version: f.version, tool: f.tool_ref, derived: f.derived as unknown as JsonValue }), "utf8").digest("hex");
    out.push({
      tenant_id: tenantId,
      ev_capability_id: f.ev_capability_id,
      version: f.version,
      requested_by: { kind: requester.kind, ref: requester.ref },
      reason_code: REVIEW_REASON[f.kind],
      source,
      idempotency_key: `drift.${digest.slice(0, 40)}`
    });
  }
  return out;
}
