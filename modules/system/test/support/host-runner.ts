import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Vertsløperen i OP-05 (se `host-runner-serve.mjs`). Den ligger UNDER systemets rotmappe (`TMPDIR`), fordi harnessens preload kun tillater Unix-sockets derfra.
 * git mot origin kjøres fra testprosessen (aldri fra api/worker, som ikke får starte prosesser).
 */
export interface HostRunner {
  readonly socketPath: string;
  readonly tokenFile: string;
  readonly originHead: string;
  agentCalls(): Array<{ goal: string; keyPresent: boolean; args: string[] }>;
  /** `git --git-dir <origin> ...`; kaster ved feil. */
  git(...args: string[]): string;
  stop(): Promise<void>;
}

const SERVE = fileURLToPath(new URL("./host-runner-serve.mjs", import.meta.url));

export async function startHostRunner(root: string, slug: string, files: Record<string, string>): Promise<HostRunner> {
  const dir = join(root, "runner");
  mkdirSync(dir, { recursive: true });
  const child: ChildProcess = spawn(process.execPath, [SERVE, JSON.stringify({ slug, files })], {
    env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, TMPDIR: dir, HOME: dir },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let output = "";
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => (errors += chunk.toString("utf8")));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const ready = await new Promise<{ socketPath: string; tokenFile: string; originDir: string; originHead: string; agentLog: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host_runner_start_timeout: ${errors.slice(-800)}`)), 60_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const line = output.split("\n").find((l) => l.startsWith('{"ready":true'));
      if (line === undefined) return;
      clearTimeout(timer);
      resolve(JSON.parse(line) as never);
    });
    child.once("exit", (code) => reject(new Error(`host_runner_exited:${code}: ${errors.slice(-800)}`)));
  });
  return {
    socketPath: ready.socketPath,
    tokenFile: ready.tokenFile,
    originHead: ready.originHead,
    agentCalls: () => (existsSync(ready.agentLog) ? readFileSync(ready.agentLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as never) : []),
    git: (...args) => {
      const result = spawnSync("git", ["--git-dir", ready.originDir, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
      return result.stdout.trim();
    },
    stop: async () => {
      child.stdin?.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(timer);
    }
  };
}
