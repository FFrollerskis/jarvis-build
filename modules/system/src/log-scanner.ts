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

/** Linjer som viser at en oppstart/handling feilet: `*_failed` som loggmelding eller `startup_failed`. */
const FAILURE_LINE = /"msg"\s*:\s*"[a-z0-9_]*_failed"|startup_failed|ToolManifestViolationError|UnhandledPromiseRejection|Uncaught(?:Exception)?\b/;

export class LogScanner {
  readonly #canaries = new Map<string, string>();

  /** Registrerer en test-hemmelighet (komponert i kjøretid): står den noensinne i en logg, er det et funn. Verdien lagres kun i minnet. */
  addCanary(name: string, value: string): this {
    if (value.length >= 8) this.#canaries.set(name, value);
    return this;
  }

  scanText(source: string, text: string): LogFinding[] {
    const findings: LogFinding[] = [];
    const { counts } = evidence.redact(text);
    for (const [rule, count] of Object.entries(counts)) findings.push({ source, rule, count });
    for (const [name, value] of this.#canaries) {
      if (text.includes(value)) findings.push({ source, rule: `canary:${name}`, count: text.split(value).length - 1 });
    }
    return findings;
  }

  scanFiles(files: readonly string[]): LogFinding[] {
    return files.filter((f) => existsSync(f)).flatMap((f) => this.scanText(f, readFileSync(f, "utf8")));
  }

  /** `*_failed`-/krasjlinjer i en loggtekst (maks 20, avkortet). */
  failureLines(text: string): string[] {
    return text
      .split("\n")
      .filter((line) => FAILURE_LINE.test(line))
      .slice(0, 20)
      .map((line) => line.slice(0, 300));
  }
}
