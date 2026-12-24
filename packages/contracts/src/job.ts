import { z } from "zod";
import { JsonValueSchema } from "./capability.ts";

/** Tillitsnivå for inngangsdata (proveniens følger dataene hele veien). */
export const TrustLevelSchema = z.enum(["trusted", "internal", "untrusted"]);
export type TrustLevel = z.infer<typeof TrustLevelSchema>;

export const AgentProfileSchema = z.enum(["executive", "coding", "research", "verifier"]);
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

/**
 * Jobbkontrakt (CANONICAL_SPEC §5). Fase 1: kun kontrakten - ingen kø,
 * ingen worker-runtime. Task Service (fase 3) og Worker (fase 6) bygger på denne.
 */
export const JobContractSchema = z
  .object({
    task_id: z.string().min(1),
    owner_person_id: z.string().min(1),
    tenant_id: z.string().min(1),
    goal: z.string().min(1),
    /** Maskinelt sjekkbare akseptansekriterier. */
    acceptance_criteria: z.array(z.string().min(1)).min(1),
    input: z
      .object({
        data: z.record(JsonValueSchema),
        trust_level: TrustLevelSchema,
        provenance: z.string().min(1)
      })
      .strict(),
    /** Verktøy jobben har lov til å bruke (tool_id-er). */
    allowed_tools: z.array(z.string().min(1)),
    /** Datasoner/memory spaces jobben kan lese. */
    allowed_memory_spaces: z.array(z.string().min(1)),
    /** Eksplisitte nettverksmål (allowlist) for sandboxen. */
    allowed_network_targets: z.array(z.string()),
    agent_profile: AgentProfileSchema,
    /**
     * Budsjett i NOK-øre for modellkall knyttet til jobben.
     * WP-SECFIX6 (R10): øvre grense 20 000 øre (= serverens eget tak for reparasjonsjobber, `REPAIR_MODEL_BUDGET_CAP_ORE`; ingen annen kaller bruker mer).
     * HÅNDHEVELSE (WP-SECFIX7): for kodejobber med modellreléet på (`JARVIS_JOB_MODEL_RELAY=enforce`) er dette kostnadstaket for jobbens modellkall (0 = jobben kjøres ikke). Ellers leses tallet ikke: kun en øvre grense på hva en kontrakt kan love.
     */
    model_budget_ore: z.number().int().nonnegative().max(20_000),
    deadline: z.string().datetime().optional(),
    retry_policy: z
      .object({
        // D-446: øvre grenser - verdiene er brukerstyrt JSON og leses av køens SQL (`claim_next_task`) og `fail()`. En vilkårlig stor verdi har ingen reell bruk og er et driftsrisiko.
        // WP-SECFIX6 (R10): `max_attempts` er strammet fra 1000 til 3. Alle produksjonskallere bruker 1; 3 er det høyeste noen test/kaller bruker (retry med backoff).
        max_attempts: z.number().int().min(1).max(3),
        backoff_seconds: z.number().int().nonnegative().max(86_400)
      })
      .strict(),
    max_steps: z.number().int().min(1)
  })
  .strict();
export type JobContract = z.infer<typeof JobContractSchema>;
