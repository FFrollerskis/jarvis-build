import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { run as runProcess } from "./exec.mjs";

/**
 * WP-EV8 del b: det utføreren leser fra git. Alt Compose bygger og kjører hentes fra en EKSAKT eksport av en commit (`exportTree`), aldri fra arbeidskopien:
 * imagene inneholder nøyaktig det commiten inneholder (ingen utrackede eller ignorerte filer), og rollback bruker commitens egne compose-filer.
 */
export class GitError extends Error {
  constructor(code) {
    super(code);
    this.name = "GitError";
    this.code = code;
  }
}

const SHA = /^[0-9a-f]{40}$/;
const REGULAR = new Set(["100644", "100755"]);
/** Nøyaktig argumentene registerets klassifisering krever (`RAW_DIFF_GIT_ARGS` i diff-paths.ts; en test sammenligner dem): uten rename-deteksjon, med filmoduser og usiterte NUL-skilte stier. */
export const RAW_DIFF_GIT_ARGS = Object.freeze(["diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "--no-relative", "--raw", "-z"]);

export function createGit({ repo, run = runProcess, env = process.env }) {
  const git = async (args, options = {}) => {
    const result = await run("git", ["-C", repo, "-c", "core.quotepath=false", ...args], { env, timeoutMs: 300_000, ...options });
    if (result.spawnError !== null) throw new GitError("git_not_available");
    return result;
  };
  const checked = async (args, code, options) => {
    const result = await git(args, options);
    if (result.code !== 0) throw new GitError(/dubious ownership/.test(result.stderr) ? "git_unsafe_directory" : code);
    return result.stdout.toString("utf8");
  };
  return {
    /** Roten til arbeidskopien (også når `repo` peker på en underkatalog). */
    async root() {
      return (await checked(["rev-parse", "--show-toplevel"], "not_a_git_repository")).trim();
    },
    async head() {
      const sha = (await checked(["rev-parse", "--verify", "HEAD^{commit}"], "head_unreadable")).trim();
      if (!SHA.test(sha)) throw new GitError("head_unreadable");
      return sha;
    },
    /** Filer som ikke er nøyaktig commiten (endret, staget, utracket). Tom liste = ren. */
    async dirtyPaths() {
      const out = await checked(["status", "--porcelain", "--untracked-files=normal"], "status_failed");
      return out.split("\n").filter((line) => line !== "").map((line) => line.slice(3));
    },
    async hasCommit(sha) {
      if (!SHA.test(sha)) return false;
      return (await git(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
    },
    /** Endringen fra `base` til `head` slik porten klassifiserer den. */
    async rawDiff(base, head) {
      if (!SHA.test(base) || !SHA.test(head)) throw new GitError("sha_invalid");
      return checked([...RAW_DIFF_GIT_ARGS, base, head], "diff_unreadable");
    },
    /** Alle filer i commiten (valgfritt under en sti): `{ mode, type, oid, path }`. */
    async tree(sha, prefix) {
      if (!SHA.test(sha)) throw new GitError("sha_invalid");
      const out = await checked(["ls-tree", "-r", "-z", "--full-tree", sha, ...(prefix ? ["--", prefix] : [])], "tree_unreadable");
      return out.split("\0").filter((entry) => entry !== "").map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, type, oid] = entry.slice(0, tab).split(" ");
        return { mode, type, oid, path: entry.slice(tab + 1) };
      });
    },
    /** Innholdet i blob-ene (byte-eksakt), i ett `cat-file --batch`-kall. */
    async blobs(oids) {
      const wanted = [...new Set(oids)];
      const out = new Map();
      if (wanted.length === 0) return out;
      const result = await git(["cat-file", "--batch"], { input: `${wanted.join("\n")}\n` });
      if (result.code !== 0 || result.truncated) throw new GitError("blob_unreadable");
      const buffer = result.stdout;
      let offset = 0;
      for (const oid of wanted) {
        const newline = buffer.indexOf(10, offset);
        const header = newline < 0 ? [] : buffer.toString("utf8", offset, newline).split(" ");
        const size = Number(header[2]);
        if (header[0] !== oid || header[1] !== "blob" || !Number.isInteger(size)) throw new GitError("blob_unreadable");
        out.set(oid, buffer.subarray(newline + 1, newline + 1 + size));
        offset = newline + 1 + size + 1;
      }
      return out;
    },
    /** Skriver hele commiten til en NY katalog. Symlenker og submoduler støttes ikke (repoet har ingen): fail closed. */
    async exportTree(sha, dir) {
      const entries = await this.tree(sha);
      if (entries.length === 0) throw new GitError("tree_empty");
      if (entries.some((e) => e.type !== "blob" || !REGULAR.has(e.mode))) throw new GitError("tree_entry_unsupported");
      const root = resolve(dir);
      const blobs = await this.blobs(entries.map((e) => e.oid));
      mkdirSync(root, { recursive: false, mode: 0o700 });
      for (const entry of entries) {
        const target = resolve(join(root, entry.path));
        if (!target.startsWith(root + sep)) throw new GitError("tree_entry_unsupported");
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, blobs.get(entry.oid), { flag: "wx", mode: entry.mode === "100755" ? 0o755 : 0o644 });
      }
      return entries.length;
    }
  };
}
