/**
 * WP-OPS2b del B: streng argument-parser for `ops/ci/run-gates.mjs` (samme idiom som `ops/backup/schedule.mjs:parseArgs`).
 * Ukjente flagg og posisjonsargumenter er en BRUKSFEIL (exit 2), aldri noe som stille ignoreres: en skrivefeil som `--onyl lint` skal ikke gi en grønn kjøring av ingenting.
 */
import { EVENTS } from "./vocab.mjs";

export class UsageError extends Error {}

const VALUE_FLAGS = ["only", "job", "evidence-dir", "event", "manifest", "root"];
const BOOL_FLAGS = ["list", "json", "no-evidence", "help"];

/**
 * @param {readonly string[]} argv
 * @returns {{ only: string[], job: string | null, evidenceDir: string | null, event: string | null, manifest: string | null, root: string | null, list: boolean, json: boolean, noEvidence: boolean, help: boolean }}
 */
export function parseArgs(argv) {
  const out = { only: [], job: null, evidenceDir: null, event: null, manifest: null, root: null, list: false, json: false, noEvidence: false, help: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string" || !arg.startsWith("--")) throw new UsageError(`uventet argument: ${String(arg).slice(0, 40)}`);
    const key = arg.slice(2);
    if (BOOL_FLAGS.includes(key)) {
      out[key === "no-evidence" ? "noEvidence" : key] = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(key)) throw new UsageError(`ukjent flagg: --${key.slice(0, 40)}`);
    const next = argv[i + 1];
    if (next === undefined || next === "" || next.startsWith("--")) throw new UsageError(`--${key} krever en verdi`);
    i++;
    if (key === "only") {
      for (const id of next.split(",")) {
        if (id === "") throw new UsageError("--only: tom port-id");
        if (!out.only.includes(id)) out.only.push(id);
      }
      continue;
    }
    if (seen.has(key)) throw new UsageError(`--${key} er oppgitt to ganger`);
    seen.add(key);
    if (key === "job") out.job = next;
    else if (key === "evidence-dir") out.evidenceDir = next;
    else if (key === "event") {
      if (!EVENTS.includes(next)) throw new UsageError(`--event må være en av ${EVENTS.join(", ")}`);
      out.event = next;
    } else if (key === "manifest") out.manifest = next;
    else out.root = next;
  }
  return out;
}

export const USAGE = [
  "Bruk: node ops/ci/run-gates.mjs [--only <id>[,<id>]...] [--job <jobb>] [--list] [--json] [--evidence-dir <mappe>] [--no-evidence]",
  "                                [--event local|push|pull_request] [--manifest <fil>] [--root <mappe>]",
  "  (rot-skript: `pnpm ci:gates ...`)",
  "Exit: 0 = alle blokkerende porter bestod; 1 = minst én port feilet; 2 = bruksfeil/ugyldig manifest; 3 = INCOMPLETE (ingen feil, men en blokkerende port kunne ikke kjøres fullt ut).",
  "Porter med uoppfylte forutsetninger (SKIPPED_UNMET) gir aldri exit 0."
].join("\n");
