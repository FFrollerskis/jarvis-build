import { z } from "zod";
import { PackScopeRefSchema, type PackScopeRef } from "./pack-schema.ts";
import { IdSchema, RefSchema, deepFreeze, refKind, safeIssueMessage } from "./primitives.ts";

/**
 * WP-EX0c (K16, X27, T15, D-EX-10, plan kap. 12): FINANSIERINGSVALIDATOR (ren). «Ingen anonym delt kostnad»: hver anskaffelses-/refresh-jobb har en regnskapseier og en finansieringskilde FOER
 * Authority Plane autoriserer kostnad. Jobb uten billing scope og funding owner starter ikke. Validatoren er ren (ingen I/O); selve koblingen til jobbstart og kostnadssporet er EX3.
 * Den oppfinner ingen regnskapsbehandling (N05): interne viderefakturering/chargeback er Finance/MC sin policy; her kreves kun at eier og kilde er NAVNGITT og at fordelingen er godkjent.
 *
 * Regler:
 *  - selskapspakke (selskap/BU/restricted): billing_scope_type=company, billing_scope_id = pakkens selskap, finansierende juridisk enhet = det selskapet,
 *  - Empire-delt pakke: billing_scope_type=empire (pakkens Empire) + ENTEN en navngitt sponsor (selskaps-enhet) ELLER en godkjent fordeling over minst to enheter (summerer til 10000 bp), aldri begge,
 *  - Global pakke: billing_scope_type=platform og finansierende enhet = plattformoperatoeren; en Global pakke belastes ALDRI et tenant-selskap, hverken stille eller eksplisitt,
 *  - privat pakke: selskapet pakken er knyttet til betaler; en privat pakke uten selskap har ingen betaler og starter ikke,
 *  - cost_center er alltid paakrevd.
 *
 * «Validert» betyr KONSISTENT, ikke AUTORISERT: validatoren sjekker at eier, kilde og fordeling er navngitt og passer pakkens scope (`validated_for`), ikke at sponsoren/medlemmene faktisk har samtykket eller har dekning.
 * Det verifiserer MC/Authority Plane (EX3 kaller `assertFundingMatches` foer kostnad autoriseres). Et ukjent/ugyldig pakke-scope er `schema_invalid` (aldri en stille godkjenning).
 */
export const BILLING_SCOPE_TYPES = Object.freeze(["company", "empire", "platform"] as const);
export type BillingScopeType = (typeof BILLING_SCOPE_TYPES)[number];

export const AllocationSchema = z
  .object({
    /** Referanse til den godkjente fordelingspolicyen (MC/Finance eier den). */
    policy_ref: RefSchema,
    /** Referanse til godkjenningen av fordelingen (evidens). */
    approved_by_ref: RefSchema,
    shares: z
      .array(z.object({ legal_entity_ref: RefSchema, basis_points: z.number().int().min(1).max(10_000) }).strict())
      .min(2)
      .max(50)
  })
  .strict();
export type Allocation = z.infer<typeof AllocationSchema>;

export const FundingInputSchema = z
  .object({
    billing_scope_type: z.enum(BILLING_SCOPE_TYPES),
    billing_scope_id: RefSchema,
    funding_legal_entity_id: RefSchema.nullable(),
    cost_center: IdSchema,
    allocation: AllocationSchema.nullable()
  })
  .strict();
export type FundingInput = z.infer<typeof FundingInputSchema>;

export type FundingIssueCode =
  | "funding_missing"
  | "schema_invalid"
  | "global_pack_must_be_platform_funded"
  | "scope_billing_mismatch"
  | "billing_id_mismatch"
  | "funding_entity_required"
  | "funding_entity_must_equal_billing_company"
  | "empire_requires_sponsor_or_allocation"
  | "sponsor_and_allocation_conflict"
  | "allocation_invalid"
  | "platform_requires_operator_entity"
  | "private_pack_without_company";

export interface FundingIssue {
  code: FundingIssueCode;
  path: string;
  detail: string;
}

declare const validatedBrand: unique symbol;

/** Normalisert og frosset finansiering som HAR passert validatoren. Kan ikke konstrueres utenom `evaluateJobFunding` (type- og kjoeretidssjekk). */
export interface ValidatedFunding {
  readonly [validatedBrand]: true;
  readonly billing_scope_type: BillingScopeType;
  readonly billing_scope_id: string;
  readonly funding_legal_entity_id: string | null;
  readonly cost_center: string;
  readonly allocation: Allocation | null;
  /** De juridiske enhetene som faktisk betaler (sponsor, fordelingens enheter, eller plattformoperatoeren). Sortert og unike. */
  readonly payers: readonly string[];
  /** Pakke-scopet finansieringen ble validert FOR (frosset kopi). En finansiering for selskap A sin pakke er ikke gyldig for en annen pakke: se `assertFundingMatches`. */
  readonly validated_for: Readonly<PackScopeRef>;
}

export type FundingDecision = { allowed: true; issues: []; funding: ValidatedFunding } | { allowed: false; issues: FundingIssue[]; funding: null };

const issued = new WeakSet<object>();

export function isValidatedFunding(value: unknown): value is ValidatedFunding {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** Paakrev validert finansiering (til EX3s jobbstart/Authority Plane-kall). Kaster hvis verdien ikke kommer fra `evaluateJobFunding`. */
export function requireValidatedFunding(value: unknown): ValidatedFunding {
  if (!isValidatedFunding(value)) throw new Error("funding_not_validated");
  return value;
}

/**
 * Krever at finansieringen er utstedt av `evaluateJobFunding` OG at den ble validert for NETTOPP dette pakke-scopet (art + alle referanser). Kaster `Error("funding_not_validated")` /
 * `Error("funding_scope_mismatch")`. Den som starter jobben (EX3) kaller denne med jobbens egen pakke foer Authority Plane faar kostnaden.
 */
export function assertFundingMatches(funding: unknown, packScope: PackScopeRef): ValidatedFunding {
  const f = requireValidatedFunding(funding);
  const want = PackScopeRefSchema.safeParse(packScope);
  const have = f.validated_for;
  if (!want.success || have.kind !== want.data.kind || have.owner_ref !== want.data.owner_ref || have.company_ref !== want.data.company_ref || have.access_ref !== want.data.access_ref) throw new Error("funding_scope_mismatch");
  return f;
}

const issue = (code: FundingIssueCode, path: string, detail: string): FundingIssue => ({ code, path, detail });

function seal(f: FundingInput, payers: string[], scope: PackScopeRef): ValidatedFunding {
  const out = deepFreeze({
    billing_scope_type: f.billing_scope_type,
    billing_scope_id: f.billing_scope_id,
    funding_legal_entity_id: f.funding_legal_entity_id,
    cost_center: f.cost_center,
    allocation: f.allocation === null ? null : { policy_ref: f.allocation.policy_ref, approved_by_ref: f.allocation.approved_by_ref, shares: [...f.allocation.shares].sort((a, b) => (a.legal_entity_ref < b.legal_entity_ref ? -1 : 1)).map((s) => ({ legal_entity_ref: s.legal_entity_ref, basis_points: s.basis_points })) },
    payers: [...new Set(payers)].sort(),
    validated_for: { kind: scope.kind, owner_ref: scope.owner_ref, company_ref: scope.company_ref, access_ref: scope.access_ref }
  }) as unknown as ValidatedFunding;
  issued.add(out);
  return out;
}

/**
 * Vurderer finansieringen for en jobb som skal produsere/oppdatere en pakke med `packScope`. Manglende finansiering (null/undefined) er `funding_missing`: jobben starter ikke. Alle funn rapporteres.
 * Kalles FOER Authority Plane: bare en `allowed`-beslutning gir en `ValidatedFunding`.
 */
export function evaluateJobFunding(input: unknown, rawPackScope: PackScopeRef): FundingDecision {
  // Pakke-scopet er typet, men valideres likevel: en ukjent art (`tenant`) ville ellers ikke gitt noen scope-feil i switchen under (fail-open).
  const scopeParsed = PackScopeRefSchema.safeParse(rawPackScope);
  if (!scopeParsed.success) return { allowed: false, issues: [issue("schema_invalid", "pack_scope", "invalid_pack_scope")], funding: null };
  const packScope = scopeParsed.data;
  if (input === null || input === undefined) return { allowed: false, issues: [issue("funding_missing", "", "no_billing_scope_and_funding_owner")], funding: null };
  const parsed = FundingInputSchema.safeParse(input);
  if (!parsed.success) return { allowed: false, issues: parsed.error.issues.map((i) => issue("schema_invalid", i.path.join("."), safeIssueMessage(i))), funding: null };
  const f = parsed.data;
  const issues: FundingIssue[] = [];
  const idKind = refKind(f.billing_scope_id);
  const entityKind = f.funding_legal_entity_id === null ? null : refKind(f.funding_legal_entity_id);
  const payers: string[] = [];

  // 1. Scope-/billing-sammenheng.
  switch (packScope.kind) {
    case "global":
      if (f.billing_scope_type !== "platform") issues.push(issue("global_pack_must_be_platform_funded", "billing_scope_type", `${f.billing_scope_type}`));
      break;
    case "empire":
      if (f.billing_scope_type !== "empire") issues.push(issue("scope_billing_mismatch", "billing_scope_type", `empire_pack_requires_empire_billing:${f.billing_scope_type}`));
      else if (f.billing_scope_id !== packScope.owner_ref) issues.push(issue("billing_id_mismatch", "billing_scope_id", "differs_from_pack_empire"));
      break;
    case "company":
    case "business_unit":
    case "restricted":
      if (f.billing_scope_type !== "company") issues.push(issue("scope_billing_mismatch", "billing_scope_type", `${packScope.kind}_pack_requires_company_billing:${f.billing_scope_type}`));
      else if (f.billing_scope_id !== packScope.company_ref) issues.push(issue("billing_id_mismatch", "billing_scope_id", "differs_from_pack_company"));
      break;
    case "private":
      if (packScope.company_ref === null) issues.push(issue("private_pack_without_company", "billing_scope_type", "no_company_to_pay"));
      else if (f.billing_scope_type !== "company") issues.push(issue("scope_billing_mismatch", "billing_scope_type", `private_pack_requires_company_billing:${f.billing_scope_type}`));
      else if (f.billing_scope_id !== packScope.company_ref) issues.push(issue("billing_id_mismatch", "billing_scope_id", "differs_from_pack_company"));
      break;
  }
  // Referansetypen maa passe billing-typen (en `company:`-id kan ikke vaere et plattform-scope).
  const expectedKind: Record<BillingScopeType, string> = { company: "company", empire: "empire", platform: "platform" };
  if (idKind !== expectedKind[f.billing_scope_type]) issues.push(issue("billing_id_mismatch", "billing_scope_id", `expected_${expectedKind[f.billing_scope_type]}_ref`));

  // 2. Finansieringskilde (alltid navngitt).
  switch (f.billing_scope_type) {
    case "company":
      if (f.allocation !== null) issues.push(issue("allocation_invalid", "allocation", "company_billing_has_no_allocation"));
      if (f.funding_legal_entity_id === null) issues.push(issue("funding_entity_required", "funding_legal_entity_id", "company_billing_requires_named_entity"));
      else if (f.funding_legal_entity_id !== f.billing_scope_id) issues.push(issue("funding_entity_must_equal_billing_company", "funding_legal_entity_id", "differs_from_billing_scope"));
      else payers.push(f.funding_legal_entity_id);
      break;
    case "platform":
      if (f.allocation !== null) issues.push(issue("allocation_invalid", "allocation", "platform_billing_has_no_allocation"));
      if (f.funding_legal_entity_id === null) issues.push(issue("funding_entity_required", "funding_legal_entity_id", "platform_billing_requires_operator_entity"));
      else if (entityKind !== "operator") issues.push(issue("platform_requires_operator_entity", "funding_legal_entity_id", `${entityKind ?? "?"}_is_not_operator`));
      else payers.push(f.funding_legal_entity_id);
      break;
    case "empire": {
      const hasSponsor = f.funding_legal_entity_id !== null;
      const hasAllocation = f.allocation !== null;
      if (hasSponsor && hasAllocation) issues.push(issue("sponsor_and_allocation_conflict", "allocation", "name_one_sponsor_or_one_allocation"));
      else if (!hasSponsor && !hasAllocation) issues.push(issue("empire_requires_sponsor_or_allocation", "funding_legal_entity_id", "no_sponsor_and_no_approved_allocation"));
      else if (hasSponsor) {
        if (entityKind !== "company") issues.push(issue("funding_entity_required", "funding_legal_entity_id", "sponsor_must_be_a_company_entity"));
        else payers.push(f.funding_legal_entity_id as string);
      } else if (f.allocation !== null) {
        const shares = f.allocation.shares;
        const refs = shares.map((s) => s.legal_entity_ref);
        if (new Set(refs).size !== refs.length) issues.push(issue("allocation_invalid", "allocation.shares", "duplicate_legal_entity"));
        if (refs.some((r) => refForeign(r))) issues.push(issue("allocation_invalid", "allocation.shares", "shares_must_be_company_entities"));
        if (shares.reduce((n, s) => n + s.basis_points, 0) !== 10_000) issues.push(issue("allocation_invalid", "allocation.shares", "basis_points_must_sum_to_10000"));
        payers.push(...refs);
      }
      break;
    }
  }

  if (issues.length > 0) return { allowed: false, issues, funding: null };
  return { allowed: true, issues: [], funding: seal(f, payers, packScope) };
}

const refForeign = (ref: string): boolean => refKind(ref) !== "company";
