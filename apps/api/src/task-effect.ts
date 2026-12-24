import { JobContractSchema } from "@jarvis/contracts";
import { jobContractAllows, type ToolDefinition } from "@jarvis/tool-gateway";

/**
 * WP-SECFIX6 (R4): hvilken EKSTERN effekt kan en innsendt jobbkontrakt ha? `/tasks/submit` bruker svaret til å velge porten FØR kontrakten køes:
 *  - `null`: ren analyse eller lesing (grant er nok, som før),
 *  - `coding_agent`: en kodejobb (agent_profile `coding`) kloner, endrer og kan åpne en PR,
 *  - `tools_write`: verktøyjobb (`tools` er en sann verdi, som i kjøretiden: ikke bare boolsken `true`) som kan bruke minst ett verktøy utenfor klasse A,
 *  - `tools_unverified`: verktøyjobb der allowlisten ikke lar seg bevise som ren lesing (ukjent verktøy eller ingen verktøyregister).
 * Alt som ikke er `null` krever den suverene eieren og step-up (signert enhetsøkt). Funksjonen er ren (ingen I/O) og feiler lukket: tvil gir en effekt, aldri `null`.
 * En kontrakt som ikke parser gir `null`: `TaskService.submit` avviser den som før, uten at noe køes.
 */
export type TaskExternalEffect = "coding_agent" | "tools_write" | "tools_unverified";

/** Det porten trenger fra verktøyregisteret: `ToolGateway.list()` (og testdobler) leverer akkurat dette. */
export interface ToolRegistryView {
  list(): readonly Pick<ToolDefinition, "tool_id" | "action" | "capability_class">[];
}

export function taskContractExternalEffect(contractInput: unknown, registry: ToolRegistryView | undefined): TaskExternalEffect | null {
  const parsed = JobContractSchema.safeParse(contractInput);
  if (!parsed.success) return null;
  const contract = parsed.data;
  if (contract.agent_profile === "coding") return "coding_agent";
  const data = contract.input.data as Record<string, unknown>;
  // `tools` leses som sannhetsverdi, nøyaktig som kjøretiden (`executive.ts`: `if (input.tools && opts.tools)`) og `TaskService.submit`: en sann verdi slår verktøyløkka på, så den MÅ gi porten (ikke bare boolsken `true`).
  if (!data["tools"]) return null;
  // `TaskService.submit` avviser en verktøyjobb uten allowlist (job_tools_require_allowlist): ingenting køes, så ingen effekt å gate.
  if (contract.allowed_tools.length === 0) return null;
  if (registry === undefined) return "tools_unverified";
  let listed: unknown;
  try {
    listed = registry.list();
  } catch {
    return "tools_unverified";
  }
  // En registerlesing som ikke gir en liste kan ikke bevise at allowlisten er ren lesing: feiler lukket, likt som når lesingen kaster.
  if (!Array.isArray(listed)) return "tools_unverified";
  const definitions = listed as readonly Pick<ToolDefinition, "tool_id" | "action" | "capability_class">[];
  let unverified = false;
  for (const entry of contract.allowed_tools) {
    const covered = definitions.filter((definition) => jobContractAllows([entry], definition.tool_id, definition.action));
    if (covered.length === 0) unverified = true;
    else if (covered.some((definition) => definition.capability_class !== "A")) return "tools_write";
  }
  return unverified ? "tools_unverified" : null;
}
