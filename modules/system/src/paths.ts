import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const SYSTEM_PKG_DIR = resolve(HERE, "..");
export const REPO_ROOT = resolve(SYSTEM_PKG_DIR, "..", "..");
export const API_SRC_DIR = join(REPO_ROOT, "apps", "api", "src");
export const PROFILES_DIR = join(REPO_ROOT, "infra", "local", "profiles");
export const FLOWS_JSON_PATH = join(REPO_ROOT, "config", "system", "flows.json");
export const SERVICE_ENV_PATH = join(REPO_ROOT, "infra", "local", "service-env.mjs");

/** Preloaden som node laster med `--import` i de spawnede api-/worker-/CLI-prosessene (kun testmiljø, L2). */
export const PRELOAD_PATH = join(HERE, "preload", "sys-preload.mjs");

/** Samme node-flagg som de ekte prosessinngangene startes med (ingen byggesteg, type-stripping). */
export const NODE_FLAGS: readonly string[] = ["--experimental-transform-types", "--no-warnings"];
