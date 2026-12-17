/**
 * WP-OPS2b del B: forutsetninger («needs») for en port. En port hvis forutsetninger ikke er oppfylt KJØRES IKKE og får statusen `SKIPPED_UNMET`; det gjør totalen `INCOMPLETE`
 * (exit 3), aldri grønn. Sonder er injiserbare så logikken kan testes uten rot-bruker, uten verktøy og uten git-historikk.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { hasGitHistory, refExists } from "./git.mjs";

const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/;

/**
 * Slår opp et program på PATH uten å kjøre det. Tomme PATH-ledd ignoreres (de betyr «gjeldende mappe» i POSIX-skall: aldri ønsket her).
 * @returns {string | null} full sti eller null
 */
export function findOnPath(name, env = process.env, platform = process.platform) {
  if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) return null;
  const pathVar = env.PATH ?? env.Path ?? "";
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of pathVar.split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // ikke her; prøv neste
      }
    }
  }
  return null;
}

/**
 * Standardsonder mot det ekte miljøet. Hver sonde returnerer boolean (aldri kaster).
 * @param {{ root: string, baseRef: string, env?: NodeJS.ProcessEnv, platform?: string, getuid?: (() => number) | undefined }} options
 */
export function defaultProbes({ root, baseRef, env = process.env, platform = process.platform, getuid = process.getuid?.bind(process) }) {
  return {
    non_root: () => (typeof getuid === "function" ? getuid() !== 0 : true),
    git_history: () => hasGitHistory(root),
    git_base_ref: () => refExists(root, baseRef),
    tool: (name) => findOnPath(name, env, platform) !== null
  };
}

/**
 * Uoppfylte forutsetninger i den rekkefølgen de står. Ukjente forutsetninger regnes som uoppfylt (aldri stille oppfylt).
 * @param {readonly string[]} needs
 * @param {{ non_root: () => boolean, git_history: () => boolean, git_base_ref: () => boolean, tool: (name: string) => boolean }} probes
 * @returns {string[]}
 */
export function unmetNeeds(needs, probes) {
  const unmet = [];
  for (const need of needs) {
    let met = false;
    try {
      if (need === "non_root") met = probes.non_root();
      else if (need === "git_history") met = probes.git_history();
      else if (need === "git_base_ref") met = probes.git_base_ref();
      else if (need.startsWith("tool:")) met = probes.tool(need.slice(5));
    } catch {
      met = false;
    }
    if (met !== true) unmet.push(need);
  }
  return unmet;
}
