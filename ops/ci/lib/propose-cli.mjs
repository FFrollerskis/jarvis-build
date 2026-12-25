import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadManifest } from "./manifest.mjs";
import { ProposalError, proposalState, renderProposal } from "./ci-proposal.mjs";
import { WorkflowParseError } from "./workflow.mjs";

/**
 * WP-OPS2b (B2): kommandolinjen til `ops/ci/propose-ci.mjs`. Holdt i en egen modul (inngangsfila er én linje) slik at testene kan peke `root` på en midlertidig kopi og aldri skriver i repoet.
 * Skriver KUN `ops/ci/ci.yml.proposed` (under `root`); `.github/` leses, aldri skrives. Exit: 0 ok · 1 forslaget er foreldet eller mangler · 2 bruksfeil/ukjent form.
 */
export const REAL_PATH = ".github/workflows/ci.yml";
export const PROPOSAL_PATH = "ops/ci/ci.yml.proposed";
export const USAGE = [
  "Bruk: node ops/ci/propose-ci.mjs [--write | --check | --help]",
  "  (uten flagg)  skriver forslaget til stdout",
  "  --write       skriver ops/ci/ci.yml.proposed (rører aldri .github/)",
  "  --check       exit 0 hvis forslaget er avledet av dagens ci.yml (current) eller ci.yml allerede ER forslaget (adopted); exit 1 hvis det er foreldet eller mangler",
  "  --help        denne teksten",
  "Forslaget kjører ikke i GitHub Actions før eieren selv kopierer det til .github/workflows/ci.yml (en beskyttet sti) og slår Actions på."
].join("\n");

/** @returns {number} exit-kode */
export function main(argv, { root, stdout = process.stdout, stderr = process.stderr } = {}) {
  const fail = (message, code = 2) => {
    stderr.write(`propose-ci: ${message}\n`);
    return code;
  };
  const flags = new Set(argv);
  for (const f of flags) if (!["--write", "--check", "--help"].includes(f)) return fail(`ukjent argument ${JSON.stringify(f)}\n${USAGE}`);
  if (flags.has("--help")) {
    if (flags.size > 1) return fail(`--help kan ikke kombineres\n${USAGE}`);
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (flags.has("--write") && flags.has("--check")) return fail("--write og --check kan ikke kombineres");
  try {
    const realText = readFileSync(join(root, REAL_PATH), "utf8");
    const manifest = loadManifest(join(root, "config/ci/gates.json"));
    const pins = JSON.parse(readFileSync(join(root, "config/ci/pins.json"), "utf8"));
    if (flags.has("--check")) {
      const proposalPath = join(root, PROPOSAL_PATH);
      if (!existsSync(proposalPath)) return fail(`${PROPOSAL_PATH} finnes ikke (kjør med --write)`, 1);
      const state = proposalState(realText, readFileSync(proposalPath, "utf8"), manifest, pins);
      stdout.write(`propose-ci: ${state}\n`);
      if (state === "stale") stderr.write(`propose-ci: ${PROPOSAL_PATH} er ikke lenger det generatoren lager av ${REAL_PATH}, config/ci/gates.json og config/ci/pins.json (kjør med --write)\n`);
      return state === "stale" ? 1 : 0;
    }
    const text = renderProposal(realText, manifest, pins);
    if (flags.has("--write")) {
      mkdirSync(dirname(join(root, PROPOSAL_PATH)), { recursive: true });
      writeFileSync(join(root, PROPOSAL_PATH), text);
      stdout.write(`propose-ci: skrev ${PROPOSAL_PATH} (${text.split("\n").length} linjer); ${REAL_PATH} er uendret\n`);
    } else stdout.write(text);
    return 0;
  } catch (err) {
    if (err instanceof ProposalError || err instanceof WorkflowParseError) return fail(err.message);
    return fail(err instanceof Error ? err.message : String(err));
  }
}
