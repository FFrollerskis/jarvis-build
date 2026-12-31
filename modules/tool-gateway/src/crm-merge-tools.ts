import { z } from "zod";
import type { JsonValue } from "@jarvis/contracts";
import type { ToolDefinition, ToolTransport } from "./gateway.ts";

/**
 * WP-JX4b del a: eierens verktøy for duplikatkandidater og REVERSIBEL sammenslåing/oppdeling av selskaper og kontakter. Registreres KUN av API-komposisjonen når `JARVIS_CRM_IMPORT` er eksakt `on`
 * (`apps/api/src/main.ts`); uten flagget finnes de ikke og registeret er identisk med før. Alt er eierens (`owner_only`); merge og split fra modell-flaten krever en bundet eier-bekreftelse (handlingsnivået).
 * Implementasjonen ligger i `BusinessTransport`/`BusinessMergeService` (denne pakken importerer aldri `@jarvis/business`).
 */
const record = (shape: z.ZodRawShape) => z.object(shape).strict() as unknown as z.ZodType<Record<string, JsonValue>>;

const ID = z.string().min(1).max(128);
const NAME = z.string().min(1).max(500);
const BASE = { tenant_id: z.string(), memory_space: z.string().optional() } as const;
const KEY = z.string().min(8).max(128).optional();

export const CRM_MERGE_TOOL_KEYS: readonly string[] = Object.freeze(["business.list_duplicate_candidates", "business.merge_records", "business.split_merge"]);

export function crmMergeToolDefinitions(transport: ToolTransport): ToolDefinition[] {
  const common = { timeout_ms: 10_000, credential_ref: "JARVIS_BUSINESS_INTERNAL_TOKEN", transport, owner_only: true } as const;
  return [
    {
      ...common, scopes: ["business.read"],
      tool_id: "business", action: "list_duplicate_candidates",
      description: "List mulige duplikater blant selskaper og kontakter (lik e-post, telefon, domene eller navn i samme selskap) og sammenslåingene som kan deles opp. Kun lesing - ingenting slås sammen av seg selv.",
      input_schema: record({ ...BASE, entity_type: z.enum(["company", "contact"]).optional(), limit: z.number().int().min(1).max(200).optional() }),
      capability_class: "A", reversible: true, rollback_procedure: "ingen (lesing)", idempotent_external: true, rate_limit_per_minute: 30,
      // Navn og adresser kan komme fra importerte kilder (ekstern tekst).
      output_trust: "untrusted"
    },
    {
      ...common, scopes: ["business.write"],
      tool_id: "business", action: "merge_records",
      description: "Slå sammen to selskaper eller to kontakter (source går inn i target). Alle koblinger flyttes, ingen felter slås sammen, og det kan deles opp igjen med split_merge. Oppgi navnene slik de står i listen. Krever eierens bekreftelse.",
      input_schema: record({ ...BASE, entity_type: z.enum(["company", "contact"]), source_id: ID, target_id: ID, source_name: NAME, target_name: NAME, idempotency_key: KEY }),
      capability_class: "C", reversible: true, preflight_action: "inspect_merge", idempotent_external: true, rate_limit_per_minute: 10,
      rollback_procedure: "business.split_merge med merge_id fra resultatet (flytter tilbake nøyaktig radene som ble flyttet)",
      output_trust: "internal"
    },
    {
      ...common, scopes: ["business.write"],
      tool_id: "business", action: "split_merge",
      description: "Del opp en tidligere sammenslåing (merge_id): radene som ble flyttet og fortsatt peker på målet flyttes tilbake; endrede rader rapporteres og røres ikke. Krever eierens bekreftelse.",
      input_schema: record({ ...BASE, merge_id: ID, source_name: NAME, target_name: NAME, idempotency_key: KEY }),
      capability_class: "C", reversible: true, preflight_action: "inspect_split", idempotent_external: true, rate_limit_per_minute: 10,
      rollback_procedure: "business.merge_records på nytt med de samme to radene",
      output_trust: "internal"
    }
  ];
}
