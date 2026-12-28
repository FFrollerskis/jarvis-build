// Guard probe (kun test): lever til den stoppes. Registrerer et langt intervall (preloaden skal huske det), svarer på PROBE_NOW over IPC
// og kan starte et barnebarn (`--grandchild`) for å bevise at hele prosessgruppen dør.
import { spawn } from "node:child_process";

// Referansen fanges ved oppstart (slik rategrensene i api-et gjør): den følger bare tidsflyttet når forskyvningen er installert FØR modulene lastes.
const capturedNow = Date.now;
// Uforskjøvet referanse (`process.hrtime` røres aldri av preloaden): veggtid for `Date`-sammenlikningene og forløpt tid for den monotone klokken.
const hrAtLoad = process.hrtime.bigint();
const epochAtLoad = performance.timeOrigin + performance.now();
const perfAtLoad = performance.now();
const elapsed = () => Number(process.hrtime.bigint() - hrAtLoad) / 1e6;
setInterval(() => console.log("INTERVAL_FIRED"), 60_000);
// Et langt intervall som ryddes med en gang skal ikke bli stående i preloadens register: `clearInterval` fjerner det (registered forblir 1).
clearInterval(setInterval(() => console.log("CLEARED_INTERVAL_FIRED"), 61_000));
setInterval(() => undefined, 1_000);
process.on("message", (message) => {
  if (message && message.type === "PROBE_NOW" && typeof process.send === "function") {
    // `now` = Date.now(), `ctor` = new Date(): begge skal følge tidsflyttet.
    // `mono` er hvor mye `performance.now()` har gått utover den ekte forløpte tiden (0 uten flytt av den monotone klokken).
    process.send({ type: "PROBE_NOW_RESULT", id: message.id, now: Date.now(), ctor: new Date().getTime(), captured: capturedNow(), real: epochAtLoad + elapsed(), mono: performance.now() - perfAtLoad - elapsed() });
  }
  // Et ekte, blokkert utgående forsøk på forespørsel: skal loggføres som egress (ikke som probe), også ETTER at selvtesten har kjørt.
  if (message && message.type === "PROBE_EGRESS" && typeof process.send === "function") {
    fetch("https://after-selftest.matrix.invalid/")
      .catch(() => undefined)
      .finally(() => process.send({ type: "PROBE_EGRESS_RESULT", id: message.id }));
  }
});
if (process.argv.includes("--grandchild")) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
  console.log(`GRANDCHILD_PID ${child.pid}`);
}
console.log("IDLE_PROBE_READY");
