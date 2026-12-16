// Guard probe (kun test): lever til den stoppes. Registrerer et langt intervall (preloaden skal huske det), svarer på PROBE_NOW over IPC
// og kan starte et barnebarn (`--grandchild`) for å bevise at hele prosessgruppen dør.
import { spawn } from "node:child_process";

setInterval(() => console.log("INTERVAL_FIRED"), 60_000);
setInterval(() => undefined, 1_000);
process.on("message", (message) => {
  if (message && message.type === "PROBE_NOW" && typeof process.send === "function") {
    process.send({ type: "PROBE_NOW_RESULT", id: message.id, now: Date.now(), real: performance.timeOrigin + performance.now() });
  }
});
if (process.argv.includes("--grandchild")) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
  console.log(`GRANDCHILD_PID ${child.pid}`);
}
console.log("IDLE_PROBE_READY");
