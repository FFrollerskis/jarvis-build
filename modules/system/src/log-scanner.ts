import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";

interface RecordEvidenceModule {
  redact(text: string): { text: string; counts: Record<string, number> };
}

// Samme hemmelighetsmønstre som evidensopptakeren bruker for `--scan` (ops/acceptance/record-evidence.mjs): ett regelsett, ingen kopi.
const evidence = (await import(pathToFileURL(join(REPO_ROOT, "ops", "acceptance", "record-evidence.mjs")).href)) as RecordEvidenceModule;

export interface LogFinding {
  readonly source: string;
  /** Regelnavn (aldri den funnede verdien) eller `canary:<navn>` for en kjent test-hemmelighet. */
  readonly rule: string;
  readonly count: number;
}

/**
 * Linjer som viser at noe feilet, uansett kanal: loggmeldinger som ender på `_failed`, `_failure`, `_error`, `_unhandled*` eller
 * `_refusing_to_start`, `startup_failed`, og krasjmønstre. Produksjonskoden logger feil som `console.error(JSON.stringify({ msg }))`, og mange
 * heter ikke `*_failed` (`drain_error`, `route_unhandled_error`, `pg_pool_idle_client_error`, ...).
 */
const FAILURE_LINE = /"msg"\s*:\s*"[a-z0-9_-]*(?:_failed|_failure|_error|_unhandled[a-z_]*|_refusing_to_start)"|startup_failed|ToolManifestViolationError|UnhandledPromiseRejection|Uncaught(?:Exception)?\b/;

/**
 * En tillatt stderr-linje. Produksjonskoden skriver feil og advarsler som JSON på stderr, og i en ren kjøring skal stderr være TOM: hver linje
 * som ikke dekkes av en regel her er en feil (en brutt kobling som bare logger `x_something` og går videre er ellers usynlig). Reglene er
 * smale (melding + nøkkelfelter) og hver har en begrunnelse; en flyt som med vilje utløser en feil tillater den selv, med årsak.
 */
export interface StderrAllow {
  readonly msg: string;
  /** Alle disse feltene må være like for at regelen gjelder (uten: alle linjer med denne meldingen). */
  readonly match?: Readonly<Record<string, string | number | boolean | null>>;
  /** Hvorfor linjen er forventet (minst 12 tegn): leses av de som gjennomgår flyten. */
  readonly reason: string;
  /** Kun for produksjonslinjer som ikke er JSON: `msg` er da HELE linjen, sammenlignet tegn for tegn (aldri prefiks eller mønster). */
  readonly wholeLine?: true;
}

function parseObject(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function allowed(line: string, rules: readonly StderrAllow[]): boolean {
  if (rules.some((rule) => rule.wholeLine === true && rule.msg === line)) return true;
  const parsed = parseObject(line);
  if (parsed === undefined || typeof parsed["msg"] !== "string") return false;
  return rules.some((rule) => rule.wholeLine !== true && rule.msg === parsed["msg"] && Object.entries(rule.match ?? {}).every(([key, value]) => parsed[key] === value));
}

export interface CanaryOptions {
  /**
   * Kilder (loggfilstier) kanarien ikke letes i: den ene prosessen som LEGITIMT skriver verdien (CLI-en som viser en engangsbillett for eieren).
   * Alle andre logger er fortsatt dekket.
   */
  readonly except?: (source: string) => boolean;
}

/** Det en hemmelighets-eier trenger for å melde fra om en test-hemmelighet: `LogScanner` er standardimplementasjonen. */
export interface SecretSink {
  addCanary(name: string, value: string, options?: CanaryOptions): unknown;
}

export class LogScanner implements SecretSink {
  readonly #canaries = new Map<string, { readonly value: string; readonly except: ((source: string) => boolean) | undefined }>();

  /**
   * Registrerer en test-hemmelighet (komponert i kjøretid): står den noensinne i en logg, er det et funn. Verdien lagres kun i minnet. Den som lager en
   * hemmelighet (databasepassord, innrulleringsbillett, enhetsnøkkel, grant) melder den selv fra her, i samme øyeblikk den lages.
   */
  addCanary(name: string, value: string, options: CanaryOptions = {}): this {
    if (value.length >= 8) this.#canaries.set(name, { value, except: options.except });
    return this;
  }

  /** Navnene (aldri verdiene) på de registrerte kanariene: vaktene og flytene beviser at de riktige hemmelighetene er dekket. */
  canaryNames(): string[] {
    return [...this.#canaries.keys()];
  }

  scanText(source: string, text: string): LogFinding[] {
    const findings: LogFinding[] = [];
    const { counts } = evidence.redact(text);
    for (const [rule, count] of Object.entries(counts)) findings.push({ source, rule, count });
    for (const [name, canary] of this.#canaries) {
      if (canary.except?.(source) === true) continue;
      if (text.includes(canary.value)) findings.push({ source, rule: `canary:${name}`, count: text.split(canary.value).length - 1 });
    }
    return findings;
  }

  scanFiles(files: readonly string[]): LogFinding[] {
    return files.filter((f) => existsSync(f)).flatMap((f) => this.scanText(f, readFileSync(f, "utf8")));
  }

  /**
   * Feillinjer i en prosess' utdata (maks 20, avkortet, uten duplikater): (1) alle linjer (stdout og stderr) som matcher feilmønsteret, og
   * (2) ALLE linjer på stderr (JSON eller ikke) som ikke dekkes av en tillatelsesregel. Tillatte linjer teller aldri, heller ikke ved mønstertreff.
   */
  failures(input: { readonly all: string; readonly stderr: string }, allow: readonly StderrAllow[] = []): string[] {
    const found: string[] = [];
    const add = (raw: string): void => {
      const line = raw.slice(0, 300);
      if (!found.includes(line)) found.push(line);
    };
    for (const raw of input.all.split("\n")) {
      const line = raw.trim();
      if (line !== "" && FAILURE_LINE.test(line) && !allowed(line, allow)) add(line);
    }
    for (const raw of input.stderr.split("\n")) {
      const line = raw.trim();
      if (line !== "" && !allowed(line, allow)) add(line);
    }
    return found.slice(0, 20);
  }

  /** `*_failed`-/krasjlinjer i en loggtekst (kun mønsteret, ingen kanalregel): for kallere som bare har én tekst. */
  failureLines(text: string): string[] {
    return this.failures({ all: text, stderr: "" });
  }
}
