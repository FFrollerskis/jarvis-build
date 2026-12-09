import { createHash } from "node:crypto";
import { z } from "zod";
import {
  CAPABILITY_ID_FORMAT, CAPABILITY_MEMORY_SPACES, CAPABILITY_MODEL_FLAGS, CAPABILITY_REGISTRABLE_CLASSES, CAPABILITY_SHA256_FORMAT, CAPABILITY_SLUG_FORMAT, CapabilityClassSchema, CapabilityToolRefSchema,
  canonicalStringify, type CapabilityToolRef, type JsonValue
} from "@jarvis/contracts";
import { CapabilityRegistryError } from "./errors.ts";

/**
 * WP-EV18 K1: SKILL-MODELLEN. En skill har en stabil, opak identitet (`ev_capability_id`), en lesbar `slug` og en `origin`; den UFORANDERLIGE delen er en VERSJON (semver) med en spesifikasjon (`spec`):
 *   - `tool_refs`: REFERANSER `(tool_id, action)` til verktøyregisteret/`ToolManifestEntry`/connector-manifestene, aldri en kopi av klassetabellen (risiko, effekt, nett og sensitivitet hentes fra katalogen),
 *   - `permissions`: scopes, minnerom (les/skriv) og utgående domener. MINSTE PRIVILEGIUM: en tilgang som ikke er deklarert er ingen tilgang (alle lister er tomme som standard),
 *   - `model_requirements`: flagg fra modellprofilene,
 *   - `eval_suite_ref`: suite + digest i `suiteDigest`-format (SHA-256, `modules/self-modification/src/evolution/evals.ts`); påkrevd for å nå VERIFIED, men kan mangle på et utkast,
 *   - `io_schema`: digest av inn-/ut-skjemaene (selve skjemaene kopieres ikke hit),
 *   - `claimed`: klassene spesifikasjonen PÅSTÅR. En skill kan ikke hevde lavere klasse enn den utledede (`risk.ts`); den kan hevde høyere.
 * `spec_hash` er SHA-256 over den KANONISKE JSON-teksten (sorterte nøkler, sorterte og dedupliserte lister), så to like spesifikasjoner alltid gir samme hash og lagres som tekst som databasen selv kan hashe på nytt.
 * Ingen fritekst: hvert felt har et låst format, så en oppdaget (ubetrodd) spesifikasjon aldri kan bære en instruks eller en hemmelighet inn i registeret (CLAUDE.md regel 7).
 */

/** Lengste kanoniske spesifikasjon (byte). Registeret er kontrollplan, ikke et dokumentlager. */
export const MAX_SPEC_BYTES = 32 * 1024;
export const MAX_TOOL_REFS = 150;

/** Flatene en skill kan erklære at den rører (E3 hvis noen er erklært: avvises ved registrering). */
export const PROTECTED_SURFACES = Object.freeze(["protected_paths", "policy", "authority", "credentials"] as const);
export type ProtectedSurface = (typeof PROTECTED_SURFACES)[number];

const ScopeLabel = z.string().regex(/^[a-z][a-z0-9_.:-]{1,79}$/);
/** Vertsnavn (aldri URL, port, sti, IP eller jokertegn): minst to etiketter og en bokstav-TLD (2-24). */
const Domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/);
const SuiteId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);
const Sha256 = z.string().regex(CAPABILITY_SHA256_FORMAT);

const sortUnique = <T extends string>(items: T[]): T[] => [...new Set(items)].sort();
const MemorySpaceList = z.array(z.enum(CAPABILITY_MEMORY_SPACES)).max(CAPABILITY_MEMORY_SPACES.length).default([]).transform(sortUnique);

export const SkillPermissionsSchema = z
  .object({
    /** Jarvis' EGNE scope-etiketter (som `ToolDefinition.scopes`), ikke leverandørens OAuth-tillatelser. */
    scopes: z.array(ScopeLabel).max(50).default([]).transform(sortUnique),
    memory: z.object({ read: MemorySpaceList, write: MemorySpaceList }).strict().default({ read: [], write: [] }),
    outbound_domains: z.array(Domain).max(50).default([]).transform(sortUnique),
    /** Erklærte berøringsflater som gjør en skill til E3 (se `risk.ts`). */
    protected_surfaces: z.array(z.enum(PROTECTED_SURFACES)).max(PROTECTED_SURFACES.length).default([]).transform(sortUnique)
  })
  .strict();
export type SkillPermissions = z.output<typeof SkillPermissionsSchema>;

export const MODEL_LOCALITIES = Object.freeze(["any", "local", "cloud"] as const);

export const ModelRequirementsSchema = z
  .object({
    capabilities: z.array(z.enum(CAPABILITY_MODEL_FLAGS)).max(CAPABILITY_MODEL_FLAGS.length).default([]).transform(sortUnique),
    locality: z.enum(MODEL_LOCALITIES).default("any"),
    min_context_tokens: z.number().int().min(0).max(2_000_000).nullable().default(null)
  })
  .strict();
export type ModelRequirements = z.output<typeof ModelRequirementsSchema>;

export const EvalSuiteRefSchema = z.object({ suite_id: SuiteId, digest: Sha256 }).strict();
export type EvalSuiteRef = z.infer<typeof EvalSuiteRefSchema>;

const toolKey = (ref: CapabilityToolRef): string => `${ref.tool_id}.${ref.action}`;
const dedupeToolRefs = (refs: CapabilityToolRef[]): CapabilityToolRef[] => {
  const byKey = new Map<string, CapabilityToolRef>();
  for (const ref of refs) byKey.set(toolKey(ref), { tool_id: ref.tool_id, action: ref.action });
  return [...byKey.values()].sort((a, b) => (toolKey(a) < toolKey(b) ? -1 : toolKey(a) > toolKey(b) ? 1 : 0));
};

export const SkillSpecSchema = z
  .object({
    spec_version: z.literal(1).default(1),
    tool_refs: z.array(CapabilityToolRefSchema).min(1).max(MAX_TOOL_REFS).transform(dedupeToolRefs),
    permissions: SkillPermissionsSchema.default({}),
    model_requirements: ModelRequirementsSchema.default({}),
    eval_suite_ref: EvalSuiteRefSchema.nullable().default(null),
    io_schema: z.object({ input_digest: Sha256.nullable().default(null), output_digest: Sha256.nullable().default(null) }).strict().default({}),
    claimed: z
      .object({ risk_class: CapabilityClassSchema.nullable().default(null), activation_class: z.enum(CAPABILITY_REGISTRABLE_CLASSES).nullable().default(null) })
      .strict()
      .default({})
  })
  .strict();
export type SkillSpec = z.output<typeof SkillSpecSchema>;

/** Første problem som et trygt token (feltstien), aldri verdien. */
function firstIssuePath(error: z.ZodError): string {
  const path = error.issues[0]?.path.map(String).join(".") ?? "";
  return path.length > 0 ? path : "spec";
}

/** Validerer og normaliserer en spesifikasjon (lister sorteres og dedupliseres, standarder fylles inn). Kaster `spec_invalid` med feltstien. */
export function parseSkillSpec(input: unknown): SkillSpec {
  const parsed = SkillSpecSchema.safeParse(input);
  if (!parsed.success) throw new CapabilityRegistryError("spec_invalid", firstIssuePath(parsed.error));
  canonicalSpecText(parsed.data);
  return parsed.data;
}

/** Den kanoniske teksten som lagres og hashes: nøkler sortert rekursivt. Kaster `spec_invalid:too_large` over taket. */
export function canonicalSpecText(spec: SkillSpec): string {
  const text = canonicalStringify(spec as unknown as JsonValue);
  if (Buffer.byteLength(text, "utf8") > MAX_SPEC_BYTES) throw new CapabilityRegistryError("spec_invalid", "too_large");
  return text;
}

/** SHA-256 (hex) over den kanoniske teksten. Databasen hasher den lagrede teksten på nytt (`spec_hash` må stemme). */
export function hashSpecText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function specHash(spec: SkillSpec): string {
  return hashSpecText(canonicalSpecText(spec));
}

/** Leser en lagret spesifikasjon tilbake og krever at teksten er nøyaktig kanonisk (ellers er raden endret utenfor registeret). */
export function specFromStoredText(text: string): SkillSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CapabilityRegistryError("spec_invalid", "not_json");
  }
  const spec = parseSkillSpec(raw);
  if (canonicalSpecText(spec) !== text) throw new CapabilityRegistryError("spec_hash_mismatch", "non_canonical");
  return spec;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Identitet og versjon
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const slugForTool = (ref: CapabilityToolRef): string => `${ref.tool_id}.${ref.action}`;

export function assertSlug(slug: string): void {
  if (!CAPABILITY_SLUG_FORMAT.test(slug)) throw new CapabilityRegistryError("spec_invalid", "slug");
}

/** Stabil id for en seedet skill: utledet av sluggen (samme verktøy gir alltid samme id, så en ny seeding er idempotent). */
export function grandfatheredCapabilityId(slug: string): string {
  assertSlug(slug);
  return `cap_${createHash("sha256").update(`grandfathered:${slug}`, "utf8").digest("hex").slice(0, 24)}`;
}

/** Id fra 12 tilfeldige byte (heksadesimale tegn): `cap_` + 24 tegn. */
export function capabilityIdFromRandomHex(hex24: string): string {
  const id = `cap_${hex24}`;
  if (!CAPABILITY_ID_FORMAT.test(id)) throw new CapabilityRegistryError("spec_invalid", "capability_id");
  return id;
}

export type ParsedVersion = readonly [number, number, number];

export function parseVersion(version: string): ParsedVersion {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (m === null) throw new CapabilityRegistryError("spec_invalid", "version");
  return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
}

/** Negativ/null/positiv som semver-rekkefølge (tall-triplettene sammenlignes én og én). */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] as number) - (pb[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}
