import { scanForSecrets } from "@jarvis/core";

/**
 * WP-SECFIX3 (S-M2): vakt mot at en kodejobb publiserer en hemmelighet.
 *
 * Kodejobbens sandbox får modellnøkkelen i prosess-env (`jobEnv`), og det som agenten skriver (filer, commit-historikk, beskrivelse) blir en branch, en PR og et jobbresultat. Vakten stopper jobben (`secret_in_job_output`) FØR
 * commit/push og før PR-tekst/resultat lagres når teksten inneholder (i) en EKSAKT verdi fra `jobEnv` (alle verdier over 8 tegn - kortere verdier kan ikke skilles fra vanlig tekst) eller (ii) et `scanForSecrets`-treff.
 *
 * Feilen navngir fil og regel (`jobenv:<NAVN>` eller scannerens regeltype), ALDRI verdien: filnavnet redigeres selv, siden en agent kan oppkalle en fil etter nøkkelen. Verdier sammenlignes uten å logges.
 */

/** Verdier KORTERE enn dette sammenlignes ikke (grensen i bestillingen: «over 8 tegn»). */
export const MIN_JOB_ENV_SECRET_LENGTH = 9;
const MAX_SCANNED_CHARS = 32 * 1024 * 1024;
const MAX_FILE_LABEL = 120;

export interface JobOutputLeak {
  /** Fil (relativ sti), `description`, `commit-message` eller `commit-object` (rå commit-objekt). Allerede redigert og avkortet - trygg i en feilmelding. */
  file: string;
  /** `jobenv:<NAVN>` (eksakt verdi fra jobb-env) eller regeltypen fra `scanForSecrets`. */
  rule: string;
}

export interface JobOutputGuard {
  /** Eksakt `jobEnv`-verdi eller `scanForSecrets`-treff i en vanlig tekst (beskrivelse, PR-tekst). */
  checkText(label: string, text: string): JobOutputLeak | null;
  /** Skanner en unified-diff/`git log -p` (laget med `-U0 --text --no-renames`): kun TILLAGTE linjer + commit-meldinger + filnavn. `null` = ren. */
  checkPatch(patch: string): JobOutputLeak | null;
  /** Erstatter eksakte `jobEnv`-verdier i en tekst (til artefakter) - uavhengig av om teksten ellers er ren. */
  redact(text: string): string;
}

/**
 * Feilteksten navngir fil og regel, aldri verdien. Formatet er `<kode> file=<fil> rule=<regel>` (mellomrom, IKKE kolon etter koden): arbeideren lagrer feilteksten via `scanForSecrets` (`tasks.last_error`), og `secret_in_job_output:<verdi>`
 * ville blitt lest som `NAVN: verdi` (navnet inneholder «secret») og fått fil og regel redigert bort. En test låser at teksten overlever den lagrede redigeringen uendret.
 */
export function jobOutputLeakError(leak: JobOutputLeak): Error {
  return new Error(`secret_in_job_output file=${leak.file} rule=${leak.rule}`);
}

/**
 * Delene av en jobb-env-verdi som sammenlignes med tekst (fix1, F4), lengste først:
 *  - hele verdien;
 *  - verdien uten omkringliggende blanke (`trim`) når den er en annen tekst: en nøkkel som er lest fra en fil har ofte et avsluttende linjeskift som agenten ikke skriver videre;
 *  - for en flerlinjet verdi (f.eks. en nøkkelfil) hver linje for seg: en diff kan ha andre linjeskift enn verdien.
 * Hver del teller kun med minst `MIN_JOB_ENV_SECRET_LENGTH` tegn - også den trimmede og hver linje. Tom liste = verdien er for kort til å skilles fra vanlig tekst.
 */
export function needleParts(value: string): string[] {
  const parts = new Set<string>();
  const add = (part: string): void => {
    if (part.length >= MIN_JOB_ENV_SECRET_LENGTH) parts.add(part);
  };
  add(value);
  add(value.trim());
  if (value.includes("\n")) for (const line of value.split(/\r?\n/)) add(line.trim());
  return [...parts];
}

export function createJobOutputGuard(jobEnv: Readonly<Record<string, string>>): JobOutputGuard {
  const needles = Object.entries(jobEnv)
    .map(([name, value]) => ({ name, parts: needleParts(value) }))
    .filter((needle) => needle.parts.length > 0);

  const redact = (text: string): string => {
    let out = text;
    for (const needle of needles) {
      for (const part of needle.parts) out = out.split(part).join("[REDACTED]");
    }
    return out;
  };
  const fileLabel = (file: string): string => {
    // Forsvar i dybden: git siterer kontrolltegn i filnavn også med `core.quotePath=false`, så et rått linjeskift når normalt aldri hit gjennom diffen; etiketten blir likevel aldri flerlinjet i en feiltekst. Testet direkte via `checkText`.
    // eslint-disable-next-line no-control-regex
    const printable = file.replace(/[\u0000-\u001f\u007f]/g, "?");
    return scanForSecrets(redact(printable)).text.slice(0, MAX_FILE_LABEL);
  };
  const ruleFor = (text: string): string | null => {
    for (const needle of needles) {
      if (needle.parts.some((part) => text.includes(part))) return `jobenv:${needle.name}`;
    }
    if (text.length > MAX_SCANNED_CHARS) return "too_large_to_scan";
    const first = scanForSecrets(text).findings[0];
    return first ? first.kind : null;
  };
  const checkText = (label: string, text: string): JobOutputLeak | null => {
    const rule = ruleFor(text);
    return rule === null ? null : { file: fileLabel(label), rule };
  };

  const checkPatch = (patch: string): JobOutputLeak | null => {
    type Section = { file: string; lines: string[]; raw: boolean };
    const sections: Section[] = [];
    let current: Section | null = null;
    let mode: "meta" | "header" | "hunk" = "meta";
    const meta = (): Section => {
      if (current === null || !current.raw) {
        current = { file: "commit-message", lines: [], raw: true };
        sections.push(current);
      }
      return current;
    };
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ")) {
        current = { file: diffGitFile(line), lines: [], raw: false };
        sections.push(current);
        mode = "header";
        continue;
      }
      if (mode === "header" && current !== null) {
        if (line.startsWith("@@")) { mode = "hunk"; continue; }
        if (DIFF_HEADER_LINE.test(line)) {
          if (line.startsWith("+++ ")) {
            const name = headerFile(line.slice(4));
            if (name !== null) current.file = name;
          }
          continue;
        }
        mode = "meta"; // en linje som ikke er diff-hode: commit-hode/-melding fra `git log -p` (også etter en diff uten hunker)
      } else if (mode === "hunk" && current !== null) {
        if (line.startsWith("@@")) continue;
        if (line.startsWith("+")) { current.lines.push(line.slice(1)); continue; }
        if (line.startsWith("-") || line.startsWith("\\")) continue;
        mode = "meta"; // en linje som ikke kan være hunk-innhold med -U0: commit-hode eller -melding
      }
      meta().lines.push(line);
    }
    for (const section of sections) {
      const nameLeak = ruleFor(section.file);
      if (nameLeak !== null) return { file: fileLabel(section.file), rule: nameLeak };
      const rule = ruleFor(section.lines.join("\n"));
      if (rule !== null) return { file: fileLabel(section.file), rule };
    }
    return null;
  };

  return { checkText, checkPatch, redact };
}

/** Linjer som kan stå mellom `diff --git` og første hunk. */
const DIFF_HEADER_LINE = /^(index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |--- |\+\+\+ |Binary files |GIT binary patch)/;

/** `diff --git a/<sti> b/<sti>` -> best-effort `<sti>` (autoritativt navn kommer fra `+++`-linjen når den finnes). */
function diffGitFile(line: string): string {
  const rest = line.slice("diff --git ".length);
  const idx = rest.indexOf(" b/");
  return stripQuotes(idx >= 0 ? rest.slice(idx + 3) : rest);
}

/** `+++ b/<sti>` (evt. med tab + ekstra) -> `<sti>`; `/dev/null` (slettet fil) gir null. */
function headerFile(value: string): string | null {
  const name = stripQuotes(value.split("\t")[0] ?? value);
  if (name === "/dev/null") return null;
  return name.startsWith("b/") ? name.slice(2) : name;
}

function stripQuotes(name: string): string {
  return name.length >= 2 && name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name;
}
