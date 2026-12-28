/**
 * OP-05: starter den EKTE vertstjenesten (`ops/job-runner/server.mjs`, via testriggen dens) som egen prosess: ekte HTTP over Unix-socket og ekte git mot et lokalt bare-repo, med FAKE docker
 * (testriggens `createFakeDocker`, som kjører `exec` på verten i jobbkatalogen) og en fake `claude` (agenten er en ytre modellgrense). Prosessen avsluttes når stdin lukkes.
 * Agentens oppførsel styres av målet (`-p`): «ødelegg» gir feil kode, «lekk» skriver modellnøkkelen i en fil, «arbeidsflyt» endrer en CI-arbeidsflyt, «bytt» får containeren til å legge til en commit
 * etter at workeren har skannet; ellers en riktig retting. Hvert agentkall noteres i `<root>/agent-calls.jsonl`.
 */
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHarness } from "../../../../ops/job-runner/test/support/harness.mjs";

const { slug, files } = JSON.parse(process.argv[2] ?? "{}");
const h = await createHarness({ slugs: [slug], origins: { [slug]: { files } } });
const agentLog = join(h.root, "agent-calls.jsonl");
/** Containere der en «kompromittert» container legger til en commit ETTER at workeren har skannet (rett før bundlen lages). */
const tamper = new Set();

h.fake.state.onExec = async ({ container, argv, cwd }) => {
  if (argv[0] === "git" && argv.includes("bundle") && argv.includes("create") && tamper.delete(container.name)) {
    const extra = spawnSync("git", ["commit", "--quiet", "--allow-empty", "-m", "sys-op05: lagt til etter skannet"], {
      cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...container.env },
      encoding: "utf8"
    });
    if (extra.status !== 0) throw new Error(`tamper_commit_failed: ${extra.stderr}`);
    return undefined;
  }
  if (argv[0] !== "claude") return undefined;
  const goal = argv[argv.indexOf("-p") + 1] ?? "";
  const key = container.env.ANTHROPIC_API_KEY ?? "";
  await appendFile(agentLog, `${JSON.stringify({ goal, keyPresent: key !== "", args: argv.slice(1).filter((a) => a !== goal) })}\n`);
  await writeFile(join(cwd, "sum.mjs"), `export const sum = (a, b) => ${goal.includes("ødelegg") ? "a * b" : "a + b"};\n`);
  if (goal.includes("lekk")) await writeFile(join(cwd, "notes.txt"), `nøkkel=${key}\n`);
  if (goal.includes("arbeidsflyt")) {
    await mkdir(join(cwd, ".github", "workflows"), { recursive: true });
    await writeFile(join(cwd, ".github", "workflows", "sys.yml"), "name: sys\non: push\njobs: {}\n");
  }
  if (goal.includes("bytt")) tamper.add(container.name);
  return { status: 0, stdout: Buffer.from(JSON.stringify({ result: "sys-op05: oppdaterte sum.mjs" })), stderr: Buffer.alloc(0) };
};

process.stdout.write(`${JSON.stringify({ ready: true, socketPath: h.socketPath, tokenFile: h.tokenFile, originDir: h.origins[slug].dir, originHead: h.origins[slug].head, agentLog })}\n`);
const stop = async () => {
  await h.close();
  process.exit(0);
};
process.stdin.resume();
process.stdin.on("end", stop);
process.on("SIGTERM", stop);
