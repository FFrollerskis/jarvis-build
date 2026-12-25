/**
 * WP-OPS2b del B: smal git-lesing for kjøreren (sha, «dirty», historikk, base-ref). Kun lesende git-kommandoer, uten shell, med frist og begrenset utskrift.
 * `GIT_OPTIONAL_LOCKS=0` så et statuskall aldri tar indekslås fra en parallell git-prosess.
 */
import { spawnSync } from "node:child_process";
import { isSafeRef } from "./vocab.mjs";

const GIT_TIMEOUT_MS = 60_000;

/**
 * @param {string} root
 * @param {readonly string[]} args
 * @param {(file: string, args: readonly string[], options: object) => { status: number | null, stdout?: string }} [spawn]
 * @returns {{ ok: boolean, out: string }}
 */
export function git(root, args, spawn = spawnSync) {
  const res = spawn("git", args, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }
  });
  return { ok: res.status === 0, out: typeof res.stdout === "string" ? res.stdout.trim() : "" };
}

/**
 * Er historikken tilgjengelig? Falsk for «ikke et git-arbeidstre» OG for grunne kloner (fetch-depth 1 gir ikke en ærlig historikkvern).
 * @returns {boolean}
 */
export function hasGitHistory(root, spawn = spawnSync) {
  if (git(root, ["rev-parse", "--is-inside-work-tree"], spawn).out !== "true") return false;
  const shallow = git(root, ["rev-parse", "--is-shallow-repository"], spawn);
  return shallow.ok && shallow.out === "false";
}

/** Finnes ref-en som en commit? Ref-en MÅ være trygg (aldri et flagg); ellers nektes oppslaget. */
export function refExists(root, ref, spawn = spawnSync) {
  if (!isSafeRef(ref)) return false;
  return git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], spawn).ok;
}

/**
 * Git-fakta for beviset. Alt er `null` når det ikke kan fastslås (aldri en gjetning).
 * `dirty` teller også uversjonerte, ikke-ignorerte filer: de påvirker det som ble testet.
 * @returns {{ sha: string | null, dirty: boolean | null }}
 */
export function gitFacts(root, spawn = spawnSync) {
  const head = git(root, ["rev-parse", "HEAD"], spawn);
  const sha = head.ok && /^[0-9a-f]{40}$/.test(head.out) ? head.out : null;
  const status = git(root, ["status", "--porcelain"], spawn);
  return { sha, dirty: status.ok ? status.out.length > 0 : null };
}
