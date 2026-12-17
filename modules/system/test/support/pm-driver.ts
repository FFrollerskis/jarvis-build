// Guard driver (kun test): en egen prosess som eier en ProcessManager med en ekte gruppe (barn + barnebarn) og en registrert nødopprydding, og som
// avsluttes på ulike måter. Foreldreprosessen (process-manager.guard.test.ts) beviser at exit-kroken og SIGINT-/SIGTERM-håndterne rydder, at oppryddingen
// kjører høyst én gang, og at den vanlige stoppen (`stopAll` + `unhook`) ikke utløser den.
//   modus `exit`    : process.exit(0) uten noen stopp (krasj-/exit-stien)
//   modus `bare`    : som `exit`, men uten at driveren registrerer noen nødopprydding selv: det er ProcessManager som må ha installert exit-kroken
//   modus `wait`    : lever til foreldreprosessen sender SIGINT eller SIGTERM
//   modus `stopall` : den vanlige stoppen, deretter ren avslutning
import { appendFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessManager, onHardExit } from "../../src/process-manager.ts";
import { FakeWorld } from "../../src/world/fake-world.ts";

const [mode, dir] = process.argv.slice(2);
if (mode === undefined || dir === undefined) throw new Error("bruk: pm-driver.ts <exit|bare|wait|stopall> <mappe>");
const here = dirname(fileURLToPath(import.meta.url));

const world = await FakeWorld.start();
const procs = new ProcessManager(world, join(dir, "logs"));
// Nødoppryddingens kjøring telles i en fil (ikke i minnet): foreldreprosessen leser den etter at denne prosessen er borte.
// Modus `bare` registrerer ingen: kroken som dreper gruppen må da være installert av selve ProcessManager.
const unhook = mode === "bare" ? (): void => undefined : onHardExit(() => appendFileSync(join(dir, "cleanup-ran"), "x"));
const child = await procs.spawn({
  name: "driver-child",
  service: "api",
  entry: "idle-probe.mjs",
  entryPath: join(here, "idle-probe.mjs"),
  args: ["--grandchild"],
  env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir },
  cwd: dir,
  preload: false,
  readiness: { phrase: "GRANDCHILD_PID" }
});
const grandchild = Number(/GRANDCHILD_PID (\d+)/.exec(child.output())?.[1]);
writeSync(1, `${JSON.stringify({ ready: true, child: child.pid, grandchild })}\n`);

if (mode === "exit" || mode === "bare") process.exit(0);
if (mode === "stopall") {
  unhook();
  await procs.stopAll();
  await world.stop();
  process.exit(0);
}
setInterval(() => undefined, 1_000);
