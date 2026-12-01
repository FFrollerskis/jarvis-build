import { sanitizeEcho } from "./primitives.ts";

/**
 * WP-EX0a (K1, X57, N08, plan kap. 18): en ekspertpakke gir aldri verktoey, budsjett, legitimasjon eller autoritet; Policy Gateway og Authority Plane er alene autoritative.
 * `.strict()` avviser allerede enhver ukjent noekkel; denne skanneren gir i tillegg en SPESIFIKK, strukturert feil (`authority_key_forbidden`, med sti) for noekler som
 * proever aa gi en pakke rettigheter, og dekker ukjent/rå JSON FOER skjemaet (en senere avslapping av et delskjema kan ikke aapne for autoritetsnoekler uten at testen feiler).
 * Noekkelen normaliseres (liten bokstav, kun a-z0-9) saa `tools_granted`, `toolsGranted` og `tools-granted` er samme noekkel.
 */
const EXACT_FORBIDDEN: ReadonlySet<string> = new Set([
  "authority", "authorities", "policy", "policies", "acl", "roles", "role", "grants", "grant", "token", "tokens", "tier", "securitytier", "constitution", "owners", "members",
  "allowedusers", "allowedtools", "instructions", "directives", "tooldirectives", "systemprompt", "developermessage", "autonomy", "classd", "stepup"
]);

/** Delstrenger (i normalisert noekkel) som alltid er forbudt. */
const FORBIDDEN_FRAGMENTS: readonly string[] = [
  "credential", "secret", "password", "passphrase", "apikey", "accesskey", "privatekey", "signingkey", "token", "bearer", "oauth", "jwt", "cookie",
  "policyoverride", "toolsgranted", "grantedtools", "toolgrant", "budget", "permission", "stepupexempt",
  "classoverride", "approvaloverride", "capabilityoverride", "tieroverride", "constitutionoverride", "grantsaccess", "bypass"
];

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isAuthorityKey(key: string): boolean {
  const n = normalizeKey(key);
  if (n === "") return false;
  return EXACT_FORBIDDEN.has(n) || FORBIDDEN_FRAGMENTS.some((f) => n.includes(f));
}

/**
 * `authority_key`: en forbudt noekkel. `depth_exceeded`/`cycle`: strukturen kan ikke skannes fullstendig (for dyp eller syklisk), og feiler da lukket i stedet for aa la en dypt nestet
 * noekkel gli forbi skanningen (JSON fra en parser kan ikke vaere syklisk, men et programmatisk objekt kan).
 */
export type AuthorityKeyFindingReason = "authority_key" | "depth_exceeded" | "cycle";

export interface AuthorityKeyFinding {
  /** Sti i punktnotasjon. Hvert ledd er sanitert og kuttet (`sanitizeEcho`): en noekkel fra ubetrodd JSON ekkoes aldri rått i et funn (A-L8). */
  path: string;
  /** Den forbudte noekkelen, sanitert og kuttet (samme regel). */
  key: string;
  reason: AuthorityKeyFindingReason;
}

const MAX_DEPTH = 64;

/** Dyp skanning av vilkaarlig JSON etter autoritetsnoekler. Sti i punktnotasjon (`claims.3.budget`). Sykel-/dybdesikker (fail-closed); ikke-objekter hoppes over. */
export function findAuthorityKeys(raw: unknown): AuthorityKeyFinding[] {
  const out: AuthorityKeyFinding[] = [];
  const stack = new Set<object>();
  const walk = (value: unknown, path: string, depth: number): void => {
    if (value === null || typeof value !== "object") return;
    if (depth > MAX_DEPTH) {
      out.push({ path, key: "", reason: "depth_exceeded" });
      return;
    }
    if (stack.has(value)) {
      out.push({ path, key: "", reason: "cycle" });
      return;
    }
    stack.add(value);
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, path === "" ? String(i) : `${path}.${i}`, depth + 1));
      stack.delete(value);
      return;
    }
    for (const key of Object.keys(value)) {
      const shown = sanitizeEcho(key);
      const here = path === "" ? shown : `${path}.${shown}`;
      if (isAuthorityKey(key)) out.push({ path: here, key: shown, reason: "authority_key" });
      walk((value as Record<string, unknown>)[key], here, depth + 1);
    }
    stack.delete(value);
  };
  walk(raw, "", 0);
  return out;
}
