import { z } from "zod";
import { IdSchema, IsoDateTimeSchema, isoToMs, stringSet } from "./primitives.ts";

/**
 * WP-EX0c (K17, X02, D-EX-11, plan kap. 2): DEPENDENCY-KONTRAKT. EX-fasenes estimater er BETINGEDE: hver MC/UA/EV-avhengighet registrerer `contract_version`, `verified_at` og en evidens-referanse.
 * En manglende eller ENDRET avhengighet BLOKKERER fasen eller tvinger eksplisitt re-estimering; den behandles aldri som et faktum fordi en annen plan sier at den kommer.
 *
 * Skjemaet er maskinlesbart og uavhengig av HF6-programindeksen (den eies av PGA; en senere adapter kan mappe hit). `evaluatePhaseGate(contracts, required)` er en REN funksjon uten I/O: den eier
 * ingen registre og kobler ikke til noe - den svarer kun «kan fasen starte, og hvis ikke, hvorfor og hva er reservelosningen?».
 */
export const SEMVER_PATTERN = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
export const EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:#-]{0,199}$/;

const SemverSchema = z.string().regex(SEMVER_PATTERN, "invalid_semver");

export const DependencyContractSchema = z
  .object({
    dependency_id: IdSchema,
    /** Kontraktversjonen avhengighetens eier erklaerer NAA. */
    contract_version: SemverSchema,
    /** Kontraktversjonen som faktisk ble VERIFISERT (null = aldri verifisert). */
    verified_contract_version: SemverSchema.nullable(),
    /** Naar verifiseringen skjedde (null = aldri). */
    verified_at: IsoDateTimeSchema.nullable(),
    /** Referanse til evidensen (et lenket artefakt; null = ingen evidens, og da er avhengigheten ikke verifisert). */
    evidence_ref: z.string().regex(EVIDENCE_REF_PATTERN, "invalid_evidence_ref").nullable(),
    /** Siste endring hos eieren (valgfri; er den nyere enn verifiseringen, er verifiseringen foreldet). */
    changed_at: IsoDateTimeSchema.nullable(),
    /** Andre avhengigheter DENNE avhengigheten selv hviler paa (transitiv blokkering). */
    depends_on: stringSet(IdSchema, { max: 50 })
  })
  .strict()
  .superRefine((c, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    if (c.depends_on.includes(c.dependency_id)) issue("depends_on", "self_dependency");
    if ((c.verified_at === null) !== (c.verified_contract_version === null)) issue("verified_contract_version", "verified_at_and_version_must_both_be_set_or_both_null");
  });
export type DependencyContract = z.infer<typeof DependencyContractSchema>;

export const FALLBACK_MODES = ["block_phase", "manual_curated_only", "manual_lookup_outside_tool_context", "manual_review_limited_low_risk", "manual_reverification_no_high_risk_auto_use"] as const;
export type FallbackMode = (typeof FALLBACK_MODES)[number];

/** Hva en fase krever av en avhengighet, og reservelosningen planen angir naar kravet ikke er oppfylt. */
export const PhaseRequirementSchema = z
  .object({
    dependency_id: IdSchema,
    /** Laveste kontraktversjon fasen er estimert mot (inklusiv). */
    min_version: SemverSchema,
    /** Hoeyeste kontraktversjon fasen er estimert mot (inklusiv); null = ingen oevre grense. */
    max_version: SemverSchema.nullable(),
    fallback: z.enum(FALLBACK_MODES)
  })
  .strict();
export type PhaseRequirement = z.infer<typeof PhaseRequirementSchema>;

export type BlockerCode =
  | "missing_dependency"
  | "invalid_record"
  | "duplicate_record"
  | "unverified"
  | "evidence_missing"
  | "verified_in_future"
  | "changed_after_verification"
  | "version_out_of_range"
  | "verification_expired"
  | "upstream_blocked"
  | "dependency_cycle"
  | "invalid_requirement";

export interface Blocker {
  dependency_id: string;
  code: BlockerCode;
  detail: string;
}

export interface PhaseGateDecision {
  /** Fasen kan starte. Krever null blokkeringer. */
  phase_allowed: boolean;
  /** En avhengighet er endret etter verifisering eller ligger utenfor estimert versjonsintervall: fasen maa re-estimeres eksplisitt. */
  reestimation_required: boolean;
  blockers: Blocker[];
  /** Reservelosning per blokkert avhengighet (aldri en stille fortsettelse). */
  fallbacks: Array<{ dependency_id: string; fallback: FallbackMode }>;
}

export interface PhaseGateOptions {
  now: Date;
  /** Maks alder paa en verifisering (dager) foer den regnes som utloept. Standard: ingen grense. */
  max_verification_age_days?: number;
}

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemver(value: string): Semver | null {
  if (!SEMVER_PATTERN.test(value)) return null;
  const [major, minor, patch] = value.split(".").map(Number) as [number, number, number];
  return { major, minor, patch };
}

export function compareSemver(a: Semver, b: Semver): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

const DAY_MS = 86_400_000;

/**
 * Vurderer om en fase kan starte. `contracts` er avhengighetsregisteret (ukjent input: hvert innslag valideres), `required` er hva fasen krever. Fail-closed i alle ledd:
 *  - ingen post for en paakrevd avhengighet = `missing_dependency`; to poster for samme id = `duplicate_record` (vi velger aldri mellom dem),
 *  - ikke verifisert / uten evidens = blokkert, en fram-i-tid-datert verifisering er ugyldig,
 *  - kontraktversjonen er endret siden verifisering (versjon eller `changed_at`) = `changed_after_verification` og krever re-estimering,
 *  - verifisert versjon utenfor fasens estimerte intervall = `version_out_of_range` (re-estimering),
 *  - en avhengighet er ikke bedre enn det den selv hviler paa (`depends_on`, transitivt, sykler avvises).
 */
export function evaluatePhaseGate(contracts: readonly unknown[], required: readonly unknown[], options: PhaseGateOptions): PhaseGateDecision {
  const blockers: Blocker[] = [];
  const fallbacks = new Map<string, FallbackMode>();
  const nowMs = options.now.getTime();

  const byId = new Map<string, DependencyContract[]>();
  contracts.forEach((raw, index) => {
    const parsed = DependencyContractSchema.safeParse(raw);
    if (!parsed.success) {
      const id = typeof raw === "object" && raw !== null && typeof (raw as { dependency_id?: unknown }).dependency_id === "string" ? (raw as { dependency_id: string }).dependency_id : `#${index}`;
      blockers.push({ dependency_id: id, code: "invalid_record", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`).join(";") });
      return;
    }
    byId.set(parsed.data.dependency_id, [...(byId.get(parsed.data.dependency_id) ?? []), parsed.data]);
  });

  /** Egenvurdering av en post (uten oppstroems): hvorfor er den ikke et verifisert faktum akkurat naa? */
  const ownProblems = (c: DependencyContract, range: { min: Semver; max: Semver | null } | null): Blocker[] => {
    const out: Blocker[] = [];
    const id = c.dependency_id;
    if (c.verified_at === null || c.verified_contract_version === null) out.push({ dependency_id: id, code: "unverified", detail: "never_verified" });
    if (c.evidence_ref === null) out.push({ dependency_id: id, code: "evidence_missing", detail: "no_evidence_ref" });
    if (c.verified_at !== null) {
      const verified = isoToMs(c.verified_at);
      if (verified === null || verified > nowMs) out.push({ dependency_id: id, code: "verified_in_future", detail: c.verified_at });
      else {
        if (options.max_verification_age_days !== undefined && nowMs - verified > options.max_verification_age_days * DAY_MS) out.push({ dependency_id: id, code: "verification_expired", detail: `older_than_${options.max_verification_age_days}_days` });
        const changed = c.changed_at === null ? null : isoToMs(c.changed_at);
        if (changed !== null && changed > verified) out.push({ dependency_id: id, code: "changed_after_verification", detail: `changed_at:${c.changed_at}` });
      }
    }
    if (c.verified_contract_version !== null && c.verified_contract_version !== c.contract_version) out.push({ dependency_id: id, code: "changed_after_verification", detail: `verified:${c.verified_contract_version};declared:${c.contract_version}` });
    if (range !== null && c.verified_contract_version !== null) {
      const v = parseSemver(c.verified_contract_version);
      if (v !== null && (compareSemver(v, range.min) < 0 || (range.max !== null && compareSemver(v, range.max) > 0))) out.push({ dependency_id: id, code: "version_out_of_range", detail: c.verified_contract_version });
    }
    return out;
  };

  /** Er en avhengighet (og alt den hviler paa) et verifisert faktum? Returnerer blokkeringer; `visiting` oppdager sykler. */
  const resolve = (id: string, range: { min: Semver; max: Semver | null } | null, visiting: readonly string[], memo: Map<string, Blocker[]>): Blocker[] => {
    if (visiting.includes(id)) return [{ dependency_id: id, code: "dependency_cycle", detail: [...visiting, id].join("->") }];
    const records = byId.get(id);
    if (records === undefined) return [{ dependency_id: id, code: "missing_dependency", detail: visiting.length === 0 ? "not_registered" : `required_by:${visiting[visiting.length - 1]}` }];
    if (records.length > 1) return [{ dependency_id: id, code: "duplicate_record", detail: `${records.length}_records` }];
    const record = records[0]!;
    const memoKey = range === null ? id : `${id}|${range.min.major}.${range.min.minor}.${range.min.patch}|${range.max === null ? "" : `${range.max.major}.${range.max.minor}.${range.max.patch}`}`;
    const hit = memo.get(memoKey);
    if (hit !== undefined) return hit;
    const out = ownProblems(record, range);
    for (const upstream of record.depends_on) {
      const sub = resolve(upstream, null, [...visiting, id], memo);
      if (sub.length > 0) {
        // Rotaarsaken (oppstroems avhengighet med egen id og kode) tas med, saa den ikke skjules bak en generell «upstream_blocked».
        out.push({ dependency_id: id, code: "upstream_blocked", detail: `via:${upstream}` });
        out.push(...sub);
      }
    }
    memo.set(memoKey, out);
    return out;
  };

  const memo = new Map<string, Blocker[]>();
  required.forEach((raw, index) => {
    const parsed = PhaseRequirementSchema.safeParse(raw);
    if (!parsed.success) {
      blockers.push({ dependency_id: `#${index}`, code: "invalid_requirement", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`).join(";") });
      return;
    }
    const req = parsed.data;
    const min = parseSemver(req.min_version)!;
    const max = req.max_version === null ? null : parseSemver(req.max_version);
    if (max !== null && compareSemver(min, max) > 0) {
      blockers.push({ dependency_id: req.dependency_id, code: "invalid_requirement", detail: "min_version_above_max_version" });
      fallbacks.set(req.dependency_id, req.fallback);
      return;
    }
    const found = resolve(req.dependency_id, { min, max }, [], memo);
    if (found.length > 0) {
      blockers.push(...found);
      fallbacks.set(req.dependency_id, req.fallback);
    }
  });

  // Stabil, deduplisert utdata.
  const seen = new Set<string>();
  const unique = blockers.filter((b) => {
    const k = `${b.dependency_id}|${b.code}|${b.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  unique.sort((a, b) => (a.dependency_id < b.dependency_id ? -1 : a.dependency_id > b.dependency_id ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : a.detail < b.detail ? -1 : a.detail > b.detail ? 1 : 0));
  return {
    phase_allowed: unique.length === 0,
    reestimation_required: unique.some((b) => b.code === "changed_after_verification" || b.code === "version_out_of_range"),
    blockers: unique,
    fallbacks: [...fallbacks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([dependency_id, fallback]) => ({ dependency_id, fallback }))
  };
}
