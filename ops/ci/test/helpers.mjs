import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  // `stubborn.mjs [pid-fil]`: ignorerer SIGTERM; pid-en skrives ETTER at vernet er satt, så en test ikke vinner et kappløp mot oppstarten.
  writeFile(root, "stubborn.mjs", "import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => {});\nif (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 1000);\n");
  // `sleeper.mjs <pid-fil>`: ignorerer alle stoppsignaler (et barnebarn som overlever alt annet enn SIGKILL).
  writeFile(root, "sleeper.mjs", "import { writeFileSync } from 'node:fs';\nfor (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) process.on(s, () => {});\nwriteFileSync(process.argv[2], String(process.pid));\nsetInterval(() => {}, 1000);\n");
  // `orphan.mjs <pid-fil>`: porten selv (dør av SIGTERM; skriver sin pid til `<pid-fil>.child`) med et `sleeper`-barnebarn i samme prosessgruppe som ikke holder rørene.
  writeFile(
    root,
    "orphan.mjs",
    "import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nwriteFileSync(`${process.argv[2]}.child`, String(process.pid));\nspawn(process.execPath, [fileURLToPath(new URL('./sleeper.mjs', import.meta.url)), process.argv[2]], { stdio: 'ignore' });\nsetInterval(() => {}, 1000);\n"
  );
  // `escape.mjs <pid-fil>`: som `orphan.mjs`, men barnebarnet går ut av gruppen og arver rørene (kjøreren kan ikke nå det; den må likevel løse løftet og slippe rørene).
  writeFile(
    root,
    "escape.mjs",
    "import { spawn } from 'node:child_process';\nimport { fileURLToPath } from 'node:url';\nspawn(process.execPath, [fileURLToPath(new URL('./sleeper.mjs', import.meta.url)), process.argv[2]], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();\nsetInterval(() => {}, 1000);\n"
  );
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

/** Miljøet for en ekte barneprosess av kjøreren: uten GitHubs hendelsesvariabler, så testene oppfører seg likt i og utenfor Actions. */
export function localEnv(over = {}) {
  const env = { ...process.env, ...over };
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_EVENT_NAME;
  return env;
}

/** Lever prosessen? En zombie (drept, ikke høstet) regnes som borte. */
export function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Venter til pid-fila er skrevet (maks ~15 s) og gir pid-en. */
export async function waitForPid(file) {
  for (let i = 0; i < 300; i++) {
    try {
      const pid = Number(readFileSync(file, "utf8"));
      if (Number.isInteger(pid) && pid > 1) return pid;
    } catch {
      // ikke skrevet ennå
    }
    await sleep(50);
  }
  throw new Error(`ingen pid i ${file}`);
}

/** Venter til prosessen er borte (maks ~5 s). */
export async function waitGone(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(50);
  return !alive(pid);
}

/** Rydder KUN prosesser testen selv startet (kjent pid). */
export function killIfAlive(...pids) {
  for (const pid of pids) {
    if (typeof pid === "number" && pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
  }
}
