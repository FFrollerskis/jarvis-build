import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitFacts, hasGitHistory, refExists } from "../lib/git.mjs";
import { defaultProbes, findOnPath, unmetNeeds } from "../lib/needs.mjs";
import { makeRoot, writeFile } from "./helpers.mjs";

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

function repoWithCommits(count) {
  const dir = makeRoot("ci-needs-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  for (let i = 0; i < count; i++) {
    writeFile(dir, `f${i}.txt`, `${i}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `c${i}`);
  }
  return dir;
}

/** WP-OPS2b del B: forutsetninger («needs»). Uoppfylt = porten kjøres ikke (SKIPPED_UNMET), aldri stille oppfylt. */
describe("findOnPath", () => {
  it("finner en kjørbar fil på PATH og ignorerer tomme ledd, ikke-kjørbare filer og mapper", () => {
    const bin = makeRoot("ci-bin-");
    const exe = join(bin, "mytool");
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o755);
    writeFileSync(join(bin, "plain"), "x");
    chmodSync(join(bin, "plain"), 0o644);
    mkdirSync(join(bin, "adir"));
    const env = { PATH: ["", bin].join(delimiter) };
    expect(findOnPath("mytool", env, "linux")).toBe(exe);
    expect(findOnPath("plain", env, "linux")).toBeNull();
    expect(findOnPath("adir", env, "linux")).toBeNull();
    expect(findOnPath("nonexistent-tool-xyz", env, "linux")).toBeNull();
  });

  it("tomt PATH-ledd betyr aldri «gjeldende mappe»", () => {
    const cwd = makeRoot("ci-bin-");
    writeFileSync(join(cwd, "localtool"), "#!/bin/sh\n");
    chmodSync(join(cwd, "localtool"), 0o755);
    const before = process.cwd();
    process.chdir(cwd);
    try {
      expect(findOnPath("localtool", { PATH: "" }, "linux")).toBeNull();
      expect(findOnPath("localtool", { PATH: `${delimiter}${delimiter}` }, "linux")).toBeNull();
    } finally {
      process.chdir(before);
    }
  });

  it("avviser navn med sti eller metategn (aldri et oppslag)", () => {
    const env = { PATH: "/usr/bin:/bin" };
    for (const name of ["../x", "a/b", "a b", "", "-x", "a;b", "x".repeat(60), 5, null, undefined]) expect(findOnPath(name, env, "linux"), String(name)).toBeNull();
  });

  it("på Windows prøves PATHEXT-endelser", () => {
    const bin = makeRoot("ci-bin-");
    writeFileSync(join(bin, "tool.EXE"), "x");
    chmodSync(join(bin, "tool.EXE"), 0o755); // på Windows er X_OK det samme som «finnes»; her etterlignes det
    expect(findOnPath("tool", { PATH: bin, PATHEXT: ".EXE;.CMD" }, "win32")).toBe(join(bin, "tool.EXE"));
    expect(findOnPath("tool", { PATH: bin, PATHEXT: ".CMD" }, "win32")).toBeNull();
  });
});

describe("unmetNeeds", () => {
  const probes = (over = {}) => ({ non_root: () => true, git_history: () => true, git_base_ref: () => true, tool: () => true, ...over });

  it("alt oppfylt gir tom liste", () => {
    expect(unmetNeeds(["non_root", "git_history", "git_base_ref", "tool:age"], probes())).toEqual([]);
  });

  it("returnerer de uoppfylte i den rekkefølgen de står", () => {
    const p = probes({ non_root: () => false, tool: (name) => name !== "age" });
    expect(unmetNeeds(["non_root", "git_history", "tool:age", "tool:psql"], p)).toEqual(["non_root", "tool:age"]);
  });

  it("en sonde som kaster, eller returnerer noe annet enn true, regnes som uoppfylt", () => {
    expect(unmetNeeds(["git_history"], probes({ git_history: () => { throw new Error("x"); } }))).toEqual(["git_history"]);
    expect(unmetNeeds(["non_root"], probes({ non_root: () => "yes" }))).toEqual(["non_root"]);
    expect(unmetNeeds(["non_root"], probes({ non_root: () => undefined }))).toEqual(["non_root"]);
  });

  it("ukjente forutsetninger regnes som uoppfylt", () => {
    expect(unmetNeeds(["something_else", "tool"], probes())).toEqual(["something_else", "tool"]);
  });
});

describe("defaultProbes", () => {
  it("non_root: rot (uid 0) er uoppfylt; andre er oppfylt; uten getuid (Windows) er det oppfylt", () => {
    const base = { root: makeRoot(), baseRef: "origin/main" };
    expect(defaultProbes({ ...base, getuid: () => 0 }).non_root()).toBe(false);
    expect(defaultProbes({ ...base, getuid: () => 1000 }).non_root()).toBe(true);
    expect(defaultProbes({ ...base, getuid: undefined }).non_root()).toBe(true);
  });

  it("tool: slår opp på den oppgitte PATH-en", () => {
    const bin = makeRoot("ci-bin-");
    writeFileSync(join(bin, "tool-a"), "#!/bin/sh\n");
    chmodSync(join(bin, "tool-a"), 0o755);
    const p = defaultProbes({ root: makeRoot(), baseRef: "origin/main", env: { PATH: bin }, platform: "linux" });
    expect(p.tool("tool-a")).toBe(true);
    expect(p.tool("tool-b")).toBe(false);
  });
});

describe("git: historikk og base-ref", () => {
  it("et ikke-git-arbeidstre har ingen historikk", () => {
    expect(hasGitHistory(makeRoot())).toBe(false);
  });

  it("et vanlig repo har historikk; en grunn klon har det IKKE (fetch-depth 1 gir ikke en ærlig vakt)", () => {
    const full = repoWithCommits(2);
    expect(hasGitHistory(full)).toBe(true);
    const shallow = makeRoot("ci-shallow-");
    git(shallow, "clone", "-q", "--depth", "1", `file://${full}`, "klon");
    expect(hasGitHistory(join(shallow, "klon"))).toBe(false);
  });

  it("refExists: ekte ref ja, ukjent ref nei, og farlige ref-er nektes uten å nå git", () => {
    const dir = repoWithCommits(1);
    expect(refExists(dir, "HEAD")).toBe(true);
    expect(refExists(dir, "main")).toBe(true);
    expect(refExists(dir, "finnes-ikke")).toBe(false);
    let calls = 0;
    const spy = () => { calls++; return { status: 0, stdout: "" }; };
    for (const ref of ["--output=x", "-x", "a b", "a;b", "", "x".repeat(300), "$(id)"]) expect(refExists(dir, ref, spy), ref).toBe(false);
    expect(calls).toBe(0);
  });

  it("gitFacts: sha, og dirty teller også uversjonerte filer; ikke-git gir null", () => {
    const dir = repoWithCommits(1);
    const clean = gitFacts(dir);
    expect(clean.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(clean.dirty).toBe(false);
    writeFile(dir, "ny.txt", "x");
    expect(gitFacts(dir).dirty).toBe(true);
    expect(gitFacts(makeRoot())).toEqual({ sha: null, dirty: null });
  });

  it("base_ref-sonden bruker rotens repo", () => {
    const dir = repoWithCommits(1);
    expect(defaultProbes({ root: dir, baseRef: "main" }).git_base_ref()).toBe(true);
    expect(defaultProbes({ root: dir, baseRef: "origin/main" }).git_base_ref()).toBe(false);
    expect(defaultProbes({ root: dir, baseRef: "main" }).git_history()).toBe(true);
  });
});
