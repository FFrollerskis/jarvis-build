import { z } from "zod";
import { ID_PATTERN, IdSchema, IsoDateTimeSchema, assertValidNow, isoToMs, safeIssueMessage, stringSet } from "./primitives.ts";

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

/**
 * Reservelosninger, STRENGESTE FOERST (indeks 0 = strengest). Naar flere krav for samme avhengighet oppgir ulike reserver, velges den strengeste (ordreuavhengig): en svakere reserve kan aldri overstyre `block_phase`.
 * Rekkefoelgen er en standardverdi (D-forslag), ikke et faktum fra planen.
 */
export const FALLBACK_MODES = Object.freeze(["block_phase", "manual_curated_only", "manual_lookup_outside_tool_context", "manual_review_limited_low_risk", "manual_reverification_no_high_risk_auto_use"] as const);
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
  /** Reservelosning per blokkert avhengighet (aldri en stille fortsettelse). Ved flere krav for samme avhengighet: den STRENGESTE. */
  fallbacks: Array<{ dependency_id: string; fallback: FallbackMode }>;
}

export interface PhaseGateOptions {
  now: Date;
  /** Maks alder paa en verifisering (dager, endelig og > 0) foer den regnes som utloept. Standard: ingen grense. En ugyldig verdi (NaN, 0, negativ, uendelig) blokkerer fasen (`invalid_requirement`). */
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

/** Pseudo-avhengighetsid for feil i selve opsjonene (ingen ekte avhengighet har `#` i id-en: `IdSchema` tillater det ikke). */
const OPTIONS_ID = "#options";

type Range = { min: Semver; max: Semver | null } | null;

/**
 * Vurderer om en fase kan starte. `contracts` er avhengighetsregisteret (ukjent input: hvert innslag valideres), `required` er hva fasen krever. Fail-closed i alle ledd:
 *  - ugyldig `now` kaster `RangeError("invalid_now")` (NaN er false i hver sammenligning: en framtidsdatert verifisering og en utloept ville sett gyldige ut); en ugyldig `max_verification_age_days` blokkerer fasen,
 *  - ingen post for en paakrevd avhengighet = `missing_dependency`; to poster for samme id = `duplicate_record` (vi velger aldri mellom dem),
 *  - ikke verifisert / uten evidens = blokkert, en fram-i-tid-datert verifisering er ugyldig,
 *  - kontraktversjonen er endret siden verifisering (versjon eller `changed_at`) = `changed_after_verification` og krever re-estimering,
 *  - verifisert versjon utenfor fasens estimerte intervall = `version_out_of_range` (re-estimering),
 *  - en avhengighet er ikke bedre enn det den selv hviler paa (`depends_on`, transitivt, sykler avvises); traverseringen er ITERATIV (en kjede paa titusenvis av ledd gir en beslutning, ikke en RangeError),
 *  - flere krav for samme avhengighet med ulike reserver gir den STRENGESTE reserven, uansett rekkefoelge.
 */
export function evaluatePhaseGate(contracts: readonly unknown[], required: readonly unknown[], options: PhaseGateOptions): PhaseGateDecision {
  const nowMs = assertValidNow(options.now);
  const blockers: Blocker[] = [];
  const fallbacks = new Map<string, FallbackMode>();
  const strictness = (m: FallbackMode): number => FALLBACK_MODES.indexOf(m);
  const setFallback = (id: string, mode: FallbackMode): void => {
    const current = fallbacks.get(id);
    if (current === undefined || strictness(mode) < strictness(current)) fallbacks.set(id, mode);
  };

  const ageGiven = options.max_verification_age_days;
  const ageValid = ageGiven === undefined || (typeof ageGiven === "number" && Number.isFinite(ageGiven) && ageGiven > 0);
  if (!ageValid) blockers.push({ dependency_id: OPTIONS_ID, code: "invalid_requirement", detail: "invalid_max_verification_age_days" });
  const maxAge = ageValid ? ageGiven : undefined;

  const byId = new Map<string, DependencyContract[]>();
  contracts.forEach((raw, index) => {
    const parsed = DependencyContractSchema.safeParse(raw);
    if (!parsed.success) {
      // Navnet i rapporten er id-en KUN naar den er en gyldig id; ellers `#<indeks>` (F-B3: en ugyldig id kan vaere 200 000 tegn eller instruksjonslignende tekst og ekkoes aldri).
      const rawId = typeof raw === "object" && raw !== null ? (raw as { dependency_id?: unknown }).dependency_id : undefined;
      const id = typeof rawId === "string" && ID_PATTERN.test(rawId) ? rawId : `#${index}`;
      blockers.push({ dependency_id: id, code: "invalid_record", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`).join(";") });
      return;
    }
    byId.set(parsed.data.dependency_id, [...(byId.get(parsed.data.dependency_id) ?? []), parsed.data]);
  });

  /** Egenvurdering av en post (uten oppstroems): hvorfor er den ikke et verifisert faktum akkurat naa? */
  const ownProblems = (c: DependencyContract, range: Range): Blocker[] => {
    const out: Blocker[] = [];
    const id = c.dependency_id;
    if (c.verified_at === null || c.verified_contract_version === null) out.push({ dependency_id: id, code: "unverified", detail: "never_verified" });
    if (c.evidence_ref === null) out.push({ dependency_id: id, code: "evidence_missing", detail: "no_evidence_ref" });
    if (c.verified_at !== null) {
      const verified = isoToMs(c.verified_at);
      if (verified === null || verified > nowMs) out.push({ dependency_id: id, code: "verified_in_future", detail: c.verified_at });
      else {
        if (maxAge !== undefined && nowMs - verified > maxAge * DAY_MS) out.push({ dependency_id: id, code: "verification_expired", detail: `older_than_${maxAge}_days` });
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

  const memoKeyOf = (id: string, range: Range): string => (range === null ? id : `${id}|${range.min.major}.${range.min.minor}.${range.min.patch}|${range.max === null ? "" : `${range.max.major}.${range.max.minor}.${range.max.patch}`}`);

  interface Frame {
    id: string;
    key: string;
    upstream: readonly string[];
    next: number;
    blocked: boolean;
  }
  /** Er avhengigheten (og alt den hviler paa) blokkert? Blokkeringene samles i `blockers` (deduplisert til slutt). */
  const memo = new Map<string, boolean>();

  /**
   * ITERATIV dybde-foerst-traversering (eksplisitt stakk i stedet for rekursjon): en lang kjede gir O(V+E) tid og minne, og kan ikke velte kallestakken. Semantikken er den samme som den rekursive
   * (sykler oppdages paa den aktive stien, hver avhengighet ordnes en gang per (id, intervall), og en avhengighet er blokkert om den selv er det eller noe den hviler paa er det).
   */
  const resolveRoot = (rootId: string, rootRange: Range): boolean => {
    const path: string[] = [];
    const onPath = new Set<string>();
    const stack: Frame[] = [];

    /** Gaar inn i en node: gir et ferdig svar (true = blokkert) eller `null` etter aa ha lagt en ramme paa stakken. */
    const enter = (id: string, range: Range): boolean | null => {
      if (onPath.has(id)) {
        blockers.push({ dependency_id: id, code: "dependency_cycle", detail: [...path, id].join("->") });
        return true;
      }
      const records = byId.get(id);
      if (records === undefined) {
        blockers.push({ dependency_id: id, code: "missing_dependency", detail: path.length === 0 ? "not_registered" : `required_by:${path[path.length - 1]}` });
        return true;
      }
      if (records.length > 1) {
        blockers.push({ dependency_id: id, code: "duplicate_record", detail: `${records.length}_records` });
        return true;
      }
      const record = records[0]!;
      const key = memoKeyOf(id, range);
      const hit = memo.get(key);
      if (hit !== undefined) return hit;
      const own = ownProblems(record, range);
      blockers.push(...own);
      stack.push({ id, key, upstream: record.depends_on, next: 0, blocked: own.length > 0 });
      path.push(id);
      onPath.add(id);
      return null;
    };

    const first = enter(rootId, rootRange);
    if (first !== null) return first;
    for (;;) {
      const frame = stack[stack.length - 1]!;
      if (frame.next < frame.upstream.length) {
        const upstream = frame.upstream[frame.next]!;
        const settled = enter(upstream, null);
        if (settled === null) continue; // en ny ramme ligger paa stakken: ferdigstilles foer vi gaar videre her
        frame.next += 1;
        if (settled) {
          frame.blocked = true;
          // Rotaarsaken (oppstroems avhengighet med egen id og kode) er allerede samlet, saa den ikke skjules bak en generell «upstream_blocked».
          blockers.push({ dependency_id: frame.id, code: "upstream_blocked", detail: `via:${upstream}` });
        }
        continue;
      }
      stack.pop();
      path.pop();
      onPath.delete(frame.id);
      memo.set(frame.key, frame.blocked);
      const parent = stack[stack.length - 1];
      if (parent === undefined) return frame.blocked;
      const via = parent.upstream[parent.next]!;
      parent.next += 1;
      if (frame.blocked) {
        parent.blocked = true;
        blockers.push({ dependency_id: parent.id, code: "upstream_blocked", detail: `via:${via}` });
      }
    }
  };

  required.forEach((raw, index) => {
    const parsed = PhaseRequirementSchema.safeParse(raw);
    if (!parsed.success) {
      blockers.push({ dependency_id: `#${index}`, code: "invalid_requirement", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`).join(";") });
      return;
    }
    const req = parsed.data;
    const min = parseSemver(req.min_version)!;
    const max = req.max_version === null ? null : parseSemver(req.max_version);
    if (max !== null && compareSemver(min, max) > 0) {
      blockers.push({ dependency_id: req.dependency_id, code: "invalid_requirement", detail: "min_version_above_max_version" });
      setFallback(req.dependency_id, req.fallback);
      return;
    }
    if (resolveRoot(req.dependency_id, { min, max })) setFallback(req.dependency_id, req.fallback);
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
