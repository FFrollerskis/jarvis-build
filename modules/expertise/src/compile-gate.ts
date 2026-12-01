import { findAuthorityKeys } from "./authority-keys.ts";
import { findVerbatimSourceText, neutralizeText, type QuarantinedText } from "./injection-port.ts";
import type { ExpertPack } from "./pack-schema.ts";
import { parseExpertPack } from "./publication-gate.ts";

/**
 * WP-EX0a (K8, X17/X18, D-EX-06): KOMPILERINGSPORTEN for en pakke. Tar et UTKAST (typede felt bygget fra karantenekilder av en builder - EX5) og gir enten en gyldig pakke der ALLE tekstfelt er
 * nøytralisert, eller en strukturert feil. Rekkefoelgen er fast og feiler lukket i hvert steg:
 *   1. autoritetsnoekler/uskannbar struktur  ->  stage `authority_keys`,
 *   2. hvert tekstfelt (alle strengblader, ogsaa i lister): usynlige tegn fjernes, instruksjonslignende setninger FJERNES; et felt som ikke lar seg redde avviser kompileringen (`injection`),
 *   3. strengt skjema + kryssreferanser paa den RENSEDE pakken (`schema`),
 *   4. ingen ordrett kopiering av raa kildetekst fra karantenen (`raw_source_text`).
 * Porten er ren (ingen I/O, `now` kommer inn) og muterer aldri input. Rapporten er til intern revisjon/hendelsesproduksjon: `security_event` er sann naar et injeksjonsmoenster ble funnet.
 */
export type CompileStage = "authority_keys" | "injection" | "schema" | "raw_source_text";

export interface CompileViolation {
  stage: CompileStage;
  path: string;
  detail: string;
}

export interface NeutralizedField {
  path: string;
  findings: string[];
  removed_sentences: number;
}

export interface RejectedField {
  path: string;
  findings: string[];
}

export interface CompileReport {
  /** Antall strengblader som ble vurdert. */
  fields_scanned: number;
  /** Totalt antall usynlige tegn fjernet fra alle felt. */
  invisible_stripped: number;
  neutralized: NeutralizedField[];
  rejected: RejectedField[];
  /** Et injeksjonsmoenster (`injection:*`) ble funnet i minst ett felt: gir sikkerhetshendelse i kallerens hendelsespipeline. */
  security_event: boolean;
}

export type CompileResult = { ok: true; pack: ExpertPack; report: CompileReport } | { ok: false; violations: CompileViolation[]; report: CompileReport };

export interface CompileOptions {
  now: Date;
  /** Karantenekilder pakken er bygget fra: pakken kan ikke inneholde ordrette utdrag av dem. */
  quarantined?: readonly QuarantinedText[];
}

const MAX_DEPTH = 64;

function emptyReport(): CompileReport {
  return { fields_scanned: 0, invisible_stripped: 0, neutralized: [], rejected: [], security_event: false };
}

export function compileDraftPack(draft: unknown, options: CompileOptions): CompileResult {
  const report = emptyReport();

  const structural = findAuthorityKeys(draft);
  if (structural.length > 0) {
    return {
      ok: false,
      report,
      violations: structural.map((k) => ({ stage: "authority_keys", path: k.path, detail: k.reason === "authority_key" ? `forbidden_key:${k.key}` : `structure_${k.reason}` }))
    };
  }

  const clean = (value: unknown, path: string, depth: number): unknown => {
    if (typeof value === "string") {
      report.fields_scanned += 1;
      const r = neutralizeText(value, options.now);
      report.invisible_stripped += r.invisible_stripped;
      if (r.findings.some((f) => f.startsWith("injection:") || f.startsWith("structural:"))) report.security_event = true;
      if (r.action === "rejected") report.rejected.push({ path, findings: r.findings });
      else if (r.action === "neutralized") report.neutralized.push({ path, findings: r.findings, removed_sentences: r.removed_sentences });
      return r.action === "rejected" ? value : r.text;
    }
    if (depth > MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((v, i) => clean(v, path === "" ? String(i) : `${path}.${i}`, depth + 1));
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = clean(v, path === "" ? k : `${path}.${k}`, depth + 1);
      return out;
    }
    return value;
  };
  const cleaned = clean(draft, "", 0);

  if (report.rejected.length > 0) {
    return { ok: false, report, violations: report.rejected.map((r) => ({ stage: "injection", path: r.path, detail: r.findings.join(",") })) };
  }

  const parsed = parseExpertPack(cleaned);
  if (!parsed.ok) return { ok: false, report, violations: parsed.violations.map((v) => ({ stage: "schema", path: v.path, detail: `${v.rule}:${v.detail}` })) };

  if (options.quarantined !== undefined && options.quarantined.length > 0) {
    const copied = findVerbatimSourceText(parsed.pack, options.quarantined);
    if (copied.length > 0) return { ok: false, report, violations: copied.map((c) => ({ stage: "raw_source_text", path: c.path, detail: `verbatim_from:${c.source_id}` })) };
  }
  return { ok: true, pack: parsed.pack, report };
}
