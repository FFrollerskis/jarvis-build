import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Hjelpere for ops/ci-testene: syntetiske manifester og porter som kjører små node-skript i en midlertidig rot. Ingen ekte hemmeligheter, ingen nettverk. */
export function makeRoot(prefix = "ci-gates-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeFile(root, rel, text) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** Et gyldig portobjekt (kjører `{root}/ok.mjs`) med overstyringer. */
export function gate(overrides = {}) {
  return {
    id: "g-one",
    title: "Syntetisk port",
    argv: ["node", "{root}/ok.mjs"],
    job: null,
    status: "active",
    blocking: true,
    needs: [],
    timeout_minutes: 1,
    on: ["local"],
    ...overrides
  };
}

export function manifestOf(gates, jobs = { "job-a": { timeout_minutes: 60 } }) {
  return { schema: "ci-gates/v1", jobs, gates };
}

/** Standard skript: `ok.mjs` (exit 0), `fail.mjs` (exit 7), `say.mjs <tekst>` (skriver teksten og exit 0). */
export function seedScripts(root) {
  writeFile(root, "ok.mjs", "process.exit(0);\n");
  writeFile(root, "fail.mjs", "process.exit(7);\n");
  writeFile(root, "say0.mjs", "console.log(process.argv[2] ?? ''); process.exit(0);\n");
  writeFile(root, "say1.mjs", "console.log(process.argv[2] ?? ''); process.exit(1);\n");
  writeFile(root, "hang.mjs", "setInterval(() => {}, 1000);\n");
  writeFile(root, "stubborn.mjs", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n");
  // `family.mjs <pid-fil>`: starter et barnebarn i samme prosessgruppe (pid-en skrives til fila) og henger så selv.
  writeFile(
    root,
    "family.mjs",
    "import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nconst child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\nwriteFileSync(process.argv[2], String(child.pid));\nsetInterval(() => {}, 1000);\n"
  );
  return root;
}

export const PROBES_OK = { non_root: () => true, git_history: () => true, git_base_ref: () => true, tool: () => true };

/** Bytter forekomst nr. `nth` (0-basert) av `from` med `to`. Kaster hvis den ikke finnes: en mutasjon som ikke treffer er en tom test. */
export function sub(text, from, to, nth = 0) {
  let at = -1;
  for (let i = 0; i <= nth; i++) {
    at = text.indexOf(from, at + 1);
    if (at === -1) throw new Error(`mutasjonen traff ikke: ${JSON.stringify(from.slice(0, 60))}`);
  }
  return text.slice(0, at) + to + text.slice(at + from.length);
}

/** Fanger skrivinger til en strøm. */
export function sink() {
  const chunks = [];
  return { write: (s) => { chunks.push(String(s)); return true; }, text: () => chunks.join("") };
}
