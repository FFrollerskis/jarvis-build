// Guard probe (kun test): kjører HVER rad i egress-vectors.mjs under den ekte preloaden (ekte ManagedProcess) og skriver ett
// `MATRIX_RESULT <json>` med utfall og de egress-hendelsene preloaden skrev til loggfilen MENS raden kjørte.
// argv: [voice-gateway package.json (for `ws`), modules/system package.json (for `pg`), harnessens rotmappe, worker-fil]
import { existsSync, readFileSync } from "node:fs";
import { closeContext, setupContext, VECTORS } from "./egress-vectors.mjs";

const [, , voicePkg, systemPkg, unixRoot, workerFile] = process.argv;
const ROW_TIMEOUT_MS = 4_000;

// Loggfilen preloaden skriver til står i `--import`-URL-en (samme kilde som ManagedProcess leser etterpå).
function egressLogPath() {
  for (const arg of process.execArgv) {
    if (!arg.includes("sys-preload")) continue;
    const url = new URL(arg.replace(/^--import=?/, ""));
    return url.searchParams.get("log");
  }
  return null;
}
const LOG = egressLogPath();
const readEvents = () => {
  if (!LOG || !existsSync(LOG)) return [];
  const events = [];
  for (const line of readFileSync(LOG, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // halvskrevet linje
    }
  }
  return events;
};

// Finner feilen i årsakskjeden som er preloadens egen (kode ESYSEGRESS, eller ENOTFOUND med `sys_egress_blocked` i meldingen for dns).
const findRejection = (error, depth = 0) => {
  if (error === null || error === undefined || depth > 4) return null;
  if (error.code === "ESYSEGRESS" || /sys_egress_blocked/.test(String(error.message))) return error;
  const viaCause = findRejection(error.cause, depth + 1);
  if (viaCause !== null) return viaCause;
  if (Array.isArray(error.errors)) {
    for (const inner of error.errors) {
      const found = findRejection(inner, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
};

const withCap = (promise) => {
  let timer;
  const cap = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("probe_timeout"), { code: "PROBE_TIMEOUT" })), ROW_TIMEOUT_MS);
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
};

const ctx = await setupContext({ voicePkg, systemPkg, unixRoot, workerFile });
const results = [];
for (const vector of VECTORS) {
  const before = readEvents().length;
  let outcome;
  let detail;
  let code;
  try {
    detail = String(await withCap(Promise.resolve().then(() => vector.run(ctx))));
    outcome = "succeeded";
  } catch (error) {
    const rejection = findRejection(error);
    const source = rejection ?? error;
    code = source && source.code ? String(source.code) : String(source && source.message).slice(0, 80);
    outcome = rejection === null ? "failed_other" : "blocked";
    detail = String(error && error.message).slice(0, 120);
  }
  // en blokkert hendelse skrives synkront i det blokkerte kallet; worker-tråder skriver før de melder tilbake
  const events = readEvents().slice(before).filter((event) => event.type === "egress_blocked" || event.type === "listen_rewritten");
  results.push({ id: vector.id, outcome, code, detail, events });
}
closeContext(ctx);
console.log(`MATRIX_RESULT ${JSON.stringify(results)}`);
// la IPC-meldingene tømmes før prosessen avsluttes (den andre kanalen vaktene sammenligner mot loggfilen)
setTimeout(() => process.exit(0), 400);
