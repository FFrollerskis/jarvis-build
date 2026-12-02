import type { CapabilityClass } from "@jarvis/contracts";
import { findAuthorityKeys, normalizeKey } from "./authority-keys.ts";
import { ToolRequirementsSchema, type ExpertPack } from "./pack-schema.ts";
import { safeIssueMessage, sanitizeEcho } from "./primitives.ts";

/**
 * WP-EX0a (K7, X20, D-EX-06, plan kap. 10/18): validering av DEKLARATIVE verktoykrav (`tools/requirements.json`). Et krav er et par `(tool_id, action)` + `necessity`: «denne ekspertisen
 * forutsetter at verktoeyet finnes». Det er ALDRI en rettighet, et direktiv eller en instruksjon: Policy Gateway er autoritativ for om en handling faktisk er tillatt, hver gang.
 *
 * Valideringen sjekker kun at kravet (1) er rent deklarativt (ingen fritekst, ingen direktiv-/autoritetsnoekler) og (2) peker paa en handling som finnes i capability-registeret. Registeret
 * injiseres som en LESE-port (`CapabilityCatalog`) - pakken importerer ikke tool-gateway (syklusvern: expertise -> self-modification -> tool-gateway). Formen speiler `ToolManifestEntry`
 * og tabellen `capabilities` (`tool_id`, `action`, klasse A-D), saa en senere adapter kan sende `[...manifest.values()]` rett inn uten konvertering.
 *
 * Resultatet har BEVISST ingen felt som kan leses som en tillatelse (ingen `allowed`/`granted`): `ok` betyr kun «kravene er velformede og kjente».
 */
export interface CapabilityCatalogEntry {
  readonly tool_id: string;
  readonly action: string;
  readonly risk: CapabilityClass;
  readonly effect?: string;
  readonly step_up_required?: boolean;
}

export interface CapabilityCatalog {
  lookup(tool_id: string, action: string): CapabilityCatalogEntry | null;
}

const catalogKey = (tool_id: string, action: string): string => JSON.stringify([tool_id, action]);

/** Katalog bygget av oppfoeringer. Map-basert: nokler som `constructor`/`__proto__` er helt vanlige verdier og treffer aldri prototypen. Duplikat (tool_id, action) er en feil i kilden. */
export function catalogFromEntries(entries: Iterable<CapabilityCatalogEntry>): CapabilityCatalog {
  const map = new Map<string, CapabilityCatalogEntry>();
  for (const e of entries) {
    const key = catalogKey(e.tool_id, e.action);
    if (map.has(key)) throw new Error(`duplicate_capability:${e.tool_id}.${e.action}`);
    map.set(key, Object.freeze({ ...e }));
  }
  return { lookup: (tool_id, action) => map.get(catalogKey(tool_id, action)) ?? null };
}

export type ToolRequirementFindingCode =
  | "schema_invalid"
  | "authority_key_forbidden"
  | "free_text_directive"
  | "unknown_capability"
  | "risk_unknown"
  | "risk_above_limit"
  | "structure_unscannable";

export interface ToolRequirementFinding {
  code: ToolRequirementFindingCode;
  path: string;
  detail: string;
}

export interface ResolvedToolRequirement {
  tool_id: string;
  action: string;
  necessity: "required" | "optional";
  /** Finnes (tool_id, action) i registeret? */
  known: boolean;
  risk: CapabilityClass | null;
  effect: string | null;
  step_up_required: boolean | null;
}

export interface ToolRequirementsValidation {
  /** Kravene er velformede, deklarative og peker paa kjente handlinger. Gir INGEN rettighet. */
  ok: boolean;
  findings: ToolRequirementFinding[];
  resolved: ResolvedToolRequirement[];
}

export interface ToolRequirementsOptions {
  /** Hoeyeste risikoklasse en pakke i dette scopet faar kreve (A < B < C < D). Standard: ingen grense (policyen eies av kalleren/Policy Gateway). */
  max_risk?: CapabilityClass;
}

const RISK_RANK: Readonly<Record<CapabilityClass, number>> = Object.freeze({ A: 0, B: 1, C: 2, D: 3 });

/** Rang for en risikoklasse, eller `null` naar verdien ikke er A-D (en ukjent klasse er aldri «lav»: `RISK_RANK[x]` ville gitt `undefined`, og `undefined > n` er false = fail-open). */
const riskRank = (risk: unknown): number | null => (typeof risk === "string" && Object.hasOwn(RISK_RANK, risk) ? RISK_RANK[risk as CapabilityClass] : null);

/** Noekler som signaliserer fritekst-verktoyveiledning/-direktiver (spesifikk feil i tillegg til `.strict()`). Normalisert (a-z0-9). */
const DIRECTIVE_KEY_FRAGMENTS: readonly string[] = ["directive", "instruction", "guidance", "hint", "prompt", "howto", "usage", "note", "comment", "toolcall", "invoke", "command", "script", "payload"];
const ALLOWED_REQUIREMENT_KEYS: ReadonlySet<string> = new Set(["tool_id", "action", "necessity"]);

function looksLikeDirective(key: string): boolean {
  const n = normalizeKey(key);
  return DIRECTIVE_KEY_FRAGMENTS.some((f) => n.includes(f));
}

/** Uventede noekler som ser ut som fritekstveiledning/-direktiver faar en egen, spesifikk feilkode (andre uventede noekler rapporteres av skjemaet). */
function directiveFindings(raw: unknown): ToolRequirementFinding[] {
  const out: ToolRequirementFinding[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const top = raw as Record<string, unknown>;
  for (const key of Object.keys(top)) {
    if (key !== "requirements" && looksLikeDirective(key)) out.push({ code: "free_text_directive", path: sanitizeEcho(key), detail: `directive_key:${sanitizeEcho(key)}` });
  }
  const list = top["requirements"];
  if (Array.isArray(list)) {
    list.forEach((item, i) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return;
      for (const key of Object.keys(item)) {
        if (!ALLOWED_REQUIREMENT_KEYS.has(key) && looksLikeDirective(key)) out.push({ code: "free_text_directive", path: `requirements.${i}.${sanitizeEcho(key)}`, detail: `directive_key:${sanitizeEcho(key)}` });
      }
    });
  }
  return out;
}

/**
 * Validerer rae verktoykrav. Rekkefoelgen: autoritetsnoekler -> fritekst-direktiver -> skjema (`.strict()`, mønstre, ingen duplikater) -> oppslag i registeret. Alle funn rapporteres
 * (ikke bare det foerste). `ok` krever null funn.
 */
export function validateToolRequirements(raw: unknown, catalog: CapabilityCatalog, options: ToolRequirementsOptions = {}): ToolRequirementsValidation {
  const findings: ToolRequirementFinding[] = [];
  for (const k of findAuthorityKeys(raw)) {
    findings.push(
      k.reason === "authority_key"
        ? { code: "authority_key_forbidden", path: k.path, detail: `forbidden_key:${k.key}` }
        : { code: "structure_unscannable", path: k.path, detail: k.reason }
    );
  }
  const reported = new Set(findings.map((f) => f.path));
  for (const f of directiveFindings(raw)) if (!reported.has(f.path)) findings.push(f);

  const parsed = ToolRequirementsSchema.safeParse(raw);
  if (!parsed.success) {
    const already = new Set(findings.map((f) => f.path));
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") {
        // Noekler som allerede har et spesifikt funn (autoritetsnoekkel/direktiv) rapporteres ikke to ganger (funnenes stier er sanitert, saa sammenligningen bruker den sanitiserte noekkelen).
        const unreported = issue.keys.filter((k) => !already.has([...issue.path, sanitizeEcho(k)].join(".")));
        if (unreported.length > 0) findings.push({ code: "schema_invalid", path: issue.path.join("."), detail: safeIssueMessage({ ...issue, keys: unreported }) });
        continue;
      }
      findings.push({ code: "schema_invalid", path: issue.path.join("."), detail: safeIssueMessage(issue) });
    }
    return { ok: false, findings, resolved: [] };
  }

  // Skjemaet sorterer kravene; funn peker likevel paa posisjonen i INPUT (duplikater er avvist, saa (tool_id, action) er entydig).
  const rawList = (raw as { requirements: Array<{ tool_id: string; action: string }> }).requirements;
  const resolved: ResolvedToolRequirement[] = [];
  // En katalog som slaar opp i et JS-`Map` svarer `undefined` (ikke `null`) for ukjent: begge betyr ukjent verktoey (aldri `known: true`).
  const limit = options.max_risk === undefined ? undefined : (riskRank(options.max_risk) ?? -1);
  parsed.data.requirements.forEach((r) => {
    const i = rawList.findIndex((x) => x.tool_id === r.tool_id && x.action === r.action);
    const entry = catalog.lookup(r.tool_id, r.action) ?? null;
    const rank = entry === null ? null : riskRank(entry.risk);
    resolved.push({
      tool_id: r.tool_id,
      action: r.action,
      necessity: r.necessity,
      known: entry !== null,
      risk: rank === null ? null : (entry?.risk ?? null),
      effect: entry?.effect ?? null,
      step_up_required: entry?.step_up_required ?? null
    });
    if (entry === null) findings.push({ code: "unknown_capability", path: `requirements.${i}`, detail: `${r.tool_id}.${r.action}` });
    else if (rank === null) findings.push({ code: "risk_unknown", path: `requirements.${i}`, detail: `${r.tool_id}.${r.action}` });
    else if (limit !== undefined && rank > limit) {
      findings.push({ code: "risk_above_limit", path: `requirements.${i}`, detail: `${r.tool_id}.${r.action}:${entry.risk}>${String(options.max_risk)}` });
    }
  });
  return { ok: findings.length === 0, findings, resolved };
}

/** Valideringen for en parset pakke (bruker pakkens egne krav). Gir ingen rettighet; kun velformethet + kjent handling. */
export function validatePackToolRequirements(pack: ExpertPack, catalog: CapabilityCatalog, options: ToolRequirementsOptions = {}): ToolRequirementsValidation {
  return validateToolRequirements(pack.tool_requirements, catalog, options);
}
