import { findAuthorityKeys } from "./authority-keys.ts";
import { findVerbatimSourceText, neutralizeText, type QuarantinedText } from "./injection-port.ts";
import type { ExpertPack } from "./pack-schema.ts";
import { assertValidNow, sanitizeEcho } from "./primitives.ts";
import { parseExpertPack } from "./publication-gate.ts";

/**
 * WP-EX0a (K8, X17/X18, D-EX-06): KOMPILERINGSPORTEN for en pakke. Tar et UTKAST (typede felt bygget fra karantenekilder av en builder - EX5) og gir enten en gyldig pakke der ALLE tekstfelt er
 * nøytralisert, eller en strukturert feil. Rekkefoelgen er fast og feiler lukket i hvert steg:
 *   1. autoritetsnoekler/uskannbar struktur  ->  stage `authority_keys`,
 *   2. hvert tekstfelt (alle strengblader, ogsaa i lister): usynlige tegn fjernes, instruksjonslignende setninger FJERNES; et felt som ikke lar seg redde avviser kompileringen (`injection`),
 *   3. strengt skjema + kryssreferanser paa den RENSEDE pakken (`schema`),
 *   4. ingen ordrett kopiering av raa kildetekst fra karantenen (`raw_source_text`; et ukjent/forfalsket karantenehaandtak avviser kompileringen i stedet for aa bli hoppet over).
 * Porten er ren (ingen I/O, `now` kommer inn og maa vaere gyldig) og muterer aldri input. Rapporten er til intern revisjon/hendelsesproduksjon: `security_event` er sann naar et injeksjonsmoenster ble funnet,
 * og `verbatim_checked` sier om kontrollen mot raa kildetekst faktisk ble kjoert (den kjoeres kun naar karantenekilder er oppgitt og alle foregaaende steg bestod).
 * Hvert tekstfelt er begrenset til `MAX_COMPILE_FIELD_CHARS` tegn FOER skanning (kostnaden ved skanning er proporsjonal med lengden; ingen schemagrense er stoerre enn dette). Kravet om at et utkast ALLTID kompileres
 * foer publisering haandheves av registeret/publiseringsstien (EX0b), ikke her: porten kan ikke vite om en pakke den ikke har sett er kompilert (DEFERRED, D-forslag).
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
  /** Feltstiene der noe usynlig ble fjernet (med verifikasjon PÅ avvises slike utkast i stedet for å lagre en renset versjon). Inngår ikke i rapportens avtrykk. */
  stripped_paths: string[];
  neutralized: NeutralizedField[];
  rejected: RejectedField[];
  /** Et injeksjonsmoenster (`injection:*`) ble funnet i minst ett felt: gir sikkerhetshendelse i kallerens hendelsespipeline. */
  security_event: boolean;
  /** Kontrollen mot ordrett kopiering av raa kildetekst ble KJOERT (karantenekilder oppgitt og alle foregaaende steg bestod). `false` betyr IKKE «ingen kopi funnet», men «ikke sjekket». */
  verbatim_checked: boolean;
}

export type CompileResult = { ok: true; pack: ExpertPack; report: CompileReport } | { ok: false; violations: CompileViolation[]; report: CompileReport };

export interface CompileOptions {
  now: Date;
  /** Karantenekilder pakken er bygget fra: pakken kan ikke inneholde ordrette utdrag av dem. */
  quarantined?: readonly QuarantinedText[];
}

const MAX_DEPTH = 64;

/** Lengste tekstfelt (UTF-16-kodeenheter) som skannes. Lengre felt avvises FOER skanning (`field_too_long`): ingen pakketekst er lengre enn 2000 tegn, saa grensen aapner ikke for noe legitimt. */
export const MAX_COMPILE_FIELD_CHARS = 20_000;

function emptyReport(): CompileReport {
  return { fields_scanned: 0, invisible_stripped: 0, stripped_paths: [], neutralized: [], rejected: [], security_event: false, verbatim_checked: false };
}

export function compileDraftPack(draft: unknown, options: CompileOptions): CompileResult {
  assertValidNow(options.now);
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
      // Lengdegrensen gjelder FOER skanning: en 3 MB-streng skal ikke koste sekunder CPU for aa bli avvist av skjemaet etterpaa.
      if (value.length > MAX_COMPILE_FIELD_CHARS) {
        report.rejected.push({ path, findings: ["field_too_long"] });
        return value;
      }
      const r = neutralizeText(value, options.now);
      report.invisible_stripped += r.invisible_stripped;
      if (r.invisible_stripped > 0) report.stripped_paths.push(path);
      if (r.findings.some((f) => f.startsWith("injection:") || f.startsWith("structural:"))) report.security_event = true;
      if (r.action === "rejected") report.rejected.push({ path, findings: r.findings });
      else if (r.action === "neutralized") report.neutralized.push({ path, findings: r.findings, removed_sentences: r.removed_sentences });
      return r.action === "rejected" ? value : r.text;
    }
    if (depth > MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((v, i) => clean(v, path === "" ? String(i) : `${path}.${i}`, depth + 1));
    if (value !== null && typeof value === "object") {
      // `fromEntries` oppretter ALLE nøkler som egne egenskaper: en egen `__proto__`-nøkkel (fra `JSON.parse`) blir ikke svelget av prototype-setteren, men avvist av det strenge skjemaet under.
      // Stien (i rapport og funn) baerer aldri en raa noekkel fra ubetrodd innhold: hvert ledd sanitiseres og kuttes (A-L8).
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, path === "" ? sanitizeEcho(k) : `${path}.${sanitizeEcho(k)}`, depth + 1)]));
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
    // «Kjoert» betyr at HVERT oppgitt haandtak ble sjekket: et ukjent/forfalsket haandtak avviser kompileringen i stedet for aa vaere en kontroll som stille ikke ble utfoert.
    report.verbatim_checked = !copied.some((c) => c.reason === "unknown_handle");
    if (copied.length > 0) {
      return {
        ok: false,
        report,
        violations: copied.map((c) => ({ stage: "raw_source_text", path: c.path, detail: c.reason === "unknown_handle" ? `unknown_quarantine_handle:${c.source_id}` : `verbatim_from:${c.source_id}` }))
      };
    }
  }
  return { ok: true, pack: parsed.pack, report };
}
