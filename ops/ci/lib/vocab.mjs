/**
 * WP-OPS2b del B: de LUKKEDE ordforrådene som manifestet, argument-parseren, kjøreren og beviset deler (en enkelt kilde, så de ikke kan drive fra hverandre).
 */
export const EVENTS = ["local", "push", "pull_request"];
export const ENVIRONMENTS = ["local", "github_actions"];
/** Faste forutsetninger («needs»); `tool:<navn>` kommer i tillegg (se `NEED_RE`). */
export const FIXED_NEEDS = ["non_root", "git_history", "git_base_ref"];
export const NEED_RE = /^(non_root|git_history|git_base_ref|tool:[a-z0-9][a-z0-9_.-]{0,40})$/;
export const PLACEHOLDERS = ["root", "tool_root", "base_ref"];
export const GATE_ID_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
export const SAFE_REF_RE = /^[A-Za-z0-9_@~^{}./+-]{1,200}$/;

/** Et git-ref som trygt kan gis til git som ett argument: ingen mellomrom/metategn, og aldri noe git kan lese som et flagg. */
export function isSafeRef(ref) {
  return typeof ref === "string" && SAFE_REF_RE.test(ref) && !ref.startsWith("-");
}
