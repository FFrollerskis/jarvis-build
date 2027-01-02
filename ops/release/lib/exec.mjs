import { spawn, spawnSync } from "node:child_process";

/**
 * WP-EV8 del b: liten underprosess-kjører for utgivelsesutføreren. ALLTID en argv-array (aldri shell). Utdata samles som BYTE og dekodes én gang til slutt
 * (en delvis dekoding midt i et tegn ville ødelagt `docker compose config` og git-blobber). Kaster aldri: spawn-feil, tidsavbrudd og avbrudd står i resultatet.
 * Utdata fra docker/git er UBETRODD tekst og kan inneholde hemmeligheter (compose-oppsettet): kalleren må aldri skrive den ut eller lagre den.
 */
const KILL_GRACE_MS = 10_000;

function killTree(child, signal) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal); // barnet er gruppeleder (detached): hele treet stoppes
  } catch {
    try { child.kill(signal); } catch { /* prosessen er allerede borte */ }
  }
}

/**
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, input?: string, timeoutMs?: number, inherit?: boolean, maxBytes?: number, abortSignal?: AbortSignal }} [options]
 * @returns {Promise<{ code: number | null, stdout: Buffer, stderr: string, timedOut: boolean, aborted: boolean, truncated: boolean, spawnError: string | null }>}
 */
export function run(file, args, options = {}) {
  const { cwd, env = process.env, input, timeoutMs = 0, inherit = false, maxBytes = 512 * 1024 * 1024, abortSignal } = options;
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;
    let timer;
    let killTimer;
    let child;
    const stop = () => {
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const done = (code, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      abortSignal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, timedOut, aborted, truncated, spawnError });
    };
    if (abortSignal?.aborted) {
      aborted = true;
      return done(null, null);
    }
    try {
      child = spawn(file, args, {
        cwd, env, shell: false, windowsHide: true, detached: process.platform !== "win32",
        stdio: inherit ? ["ignore", "inherit", "inherit"] : [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
      });
    } catch (error) {
      return done(null, error?.code ?? "spawn_failed");
    }
    child.on("error", (error) => done(null, error?.code ?? "spawn_failed"));
    child.stdout?.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        truncated = true;
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-64 * 1024);
    });
    child.on("close", (code) => done(code, null));
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined); // EPIPE når prosessen avslutter før alt er lest
      child.stdin.end(input);
    }
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
    }
  });
}
