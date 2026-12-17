// Guard probe (kun test): en «preload» som sender håndtrykket med sju av ni hooks (mangler `dgram` og `binding`). Grensen for «delvis installert»
// er én manglende hook, ikke «de fleste»: harnessen må avbryte oppstarten og navngi nøyaktig de to.
if (typeof process.send === "function") {
  const hooks = ["fetch", "net", "unix", "listen", "dns", "spawn", "worker"];
  process.send({ type: "SYS_PRELOAD_ACTIVE", name: "two-missing", pid: process.pid, hooks });
  process.on("message", () => undefined);
  if (process.channel && typeof process.channel.unref === "function") process.channel.unref();
}
setInterval(() => undefined, 1_000);
