// Guard probe (kun test): en «preload» som sender håndtrykket, men melder bare én hook. Harnessen må avbryte oppstarten (delvis installert
// preload = ingen bevist avskjerming), med en feilmelding som navngir hookene som mangler.
if (typeof process.send === "function") {
  process.send({ type: "SYS_PRELOAD_ACTIVE", name: "partial", pid: process.pid, hooks: ["fetch"] });
  process.on("message", () => undefined);
  if (process.channel && typeof process.channel.unref === "function") process.channel.unref();
}
setInterval(() => undefined, 1_000);
