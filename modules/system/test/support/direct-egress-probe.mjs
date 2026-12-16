// Guard probe (kun test): starter under preloaden UTEN ManagedProcess (ofte uten IPC og uten leverandørtabell). Forsøker det argv[2] ber om og skriver
// `PROBE_RESULT <json>`. Brukes for å bevise egenskaper ved selve preloaden som harnessen normalt dekker over:
//   double      to preload-installasjoner i samme prosess må gi nøyaktig ÉN hendelse per blokkert kall
//   vendor      en leverandørvert i rutetabellen uten FakeWorld-url må likevel blokkeres (ikke feile på «Invalid URL»)
//   one_fetch   ett blokkert fetch (til kanalbeviset: kun loggfil, eller kun IPC)
//   unix_noroot en unix-sokkel som ligger åpent i en mappe vi eier, men preloaden har ingen `unix`-rot: ingen unix-sokler er tillatt (argv[3] = sokkelsti)
const mode = process.argv[2] ?? "one_fetch";
const results = {};

async function attempt(name, fn) {
  try {
    results[name] = { ok: true, value: await fn() };
  } catch (error) {
    results[name] = { ok: false, code: (error && (error.code ?? (error.cause && error.cause.code))) ?? String(error && error.message).slice(0, 80) };
  }
}

if (mode === "vendor") {
  await attempt("vendor_without_world", async () => (await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: "{}" })).status);
} else if (mode === "spawn_allow") {
  // preloaden slipper kun kommandoen i `spawnAllow` gjennom (node selv); alt annet er blokkert
  const { spawn } = await import("node:child_process");
  await attempt(
    "allowed",
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      })
  );
  await attempt("other", async () => {
    spawn("sys-allow-other", []);
    return "spawned";
  });
} else if (mode === "unix_noroot") {
  const net = await import("node:net");
  const path = process.argv[3];
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  await attempt(
    "unix_without_root",
    () =>
      new Promise((resolve, reject) => {
        const socket = net.connect({ path });
        socket.once("connect", () => {
          socket.destroy();
          resolve("connected");
        });
        socket.once("error", reject);
      })
  );
  server.close();
} else if (mode === "double") {
  await attempt("double", async () => (await fetch("https://double.matrix.invalid/x")).status);
} else {
  await attempt("one_fetch", async () => (await fetch("https://channel.matrix.invalid/x")).status);
}
console.log(`PROBE_RESULT ${JSON.stringify(results)}`);
// IPC-meldinger tømmes før avslutning
setTimeout(() => process.exit(0), 300);
