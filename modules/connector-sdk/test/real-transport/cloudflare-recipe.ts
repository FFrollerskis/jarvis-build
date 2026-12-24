import type { JsonValue } from "@jarvis/contracts";
import { CloudflareTransport } from "@jarvis/tool-gateway";
import { CLOUDFLARE_MANIFEST } from "../../src/manifests/cloudflare.ts";
import { createCloudflareWorld, productionConnectorDefinitionsWith, type BridgeCompensation, type BridgeCompensationInput, type CloudflareWorld } from "../../src/testing.ts";
import type { BridgeRecipe, GatewayMode } from "./support.ts";

/**
 * WP-I2a: Cloudflare-oppskriften for `real_transport`-broen: den EKTE `CloudflareTransport` (med konto-id som produksjonen gir den, ellers uendret) og produksjonens `cloudflare`-definisjoner (inkl. `parameterAuthorizer` for den ene
 * sandbox-sonen, klasse D-kjeden og step-up) mot den falske leverandøren (`createCloudflareWorld`). Eksempelparametrene peker på eksempelmålene verdenen har (`world.fixtures`).
 *
 * KOMPENSASJONENE er manifestets `compensating_action`/`rollback_procedure`, og de leser «forrige verdier» fra LEDGERENS før-tilstand (`evidence.before`, den samme `before_state` som produksjonens recovery gjenoppretter fra) - aldri fra
 * leverandørmodellens interne tilstand. Hver kompensasjon er et NYTT kall gjennom den samme gatewayen.
 *
 * STEP-UP: alle skrivehandlinger har `step_up_required` (enhetssignert økt fra en eier-kanal), så oppskriften ber broen bruke `auth_strength: "signed"` for alle identitetene (kanalen er `api`, en eier-kanal). Tenant- og delegasjonsreglene
 * er uberørt: de avgjøres av policy og credential-binding, ikke av økt-styrken.
 */

const obj = (value: JsonValue | null | undefined): Record<string, JsonValue> | null => (value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : null);
const str = (value: JsonValue | undefined): string => (typeof value === "string" ? value : "");
const beforeOf = (call: BridgeCompensationInput): Record<string, JsonValue> | null => obj(call.evidence?.before ?? null);
const ruleOf = (call: BridgeCompensationInput): Record<string, JsonValue> | null => {
  const rules = beforeOf(call)?.["rules"];
  if (!Array.isArray(rules)) return null;
  for (const raw of rules) {
    const rule = obj(raw);
    if (rule !== null && rule["id"] === call.parameters["rule_id"]) return rule;
  }
  return null;
};
/** Kun feltene som finnes i `from` og er blant `keys` (kompensasjonen setter tilbake nøyaktig det handlingen endret). */
const pick = (from: Record<string, JsonValue>, keys: readonly string[], only?: Record<string, JsonValue>): Record<string, JsonValue> => {
  const out: Record<string, JsonValue> = {};
  for (const key of keys) {
    if (only !== undefined && only[key] === undefined) continue;
    const value = from[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
};

export function cloudflareRecipe(world: CloudflareWorld = createCloudflareWorld()): BridgeRecipe {
  const f = world.fixtures;
  const zone_id = f.zone_id;
  const phase = f.phase;
  const sampleParameters: Record<string, Record<string, JsonValue>> = {
    "cloudflare.check_token": {},
    "cloudflare.find_dns_records": { zone_id },
    "cloudflare.get_dns_record": { zone_id, record_id: f.record_id },
    "cloudflare.get_ruleset": { zone_id, phase },
    "cloudflare.get_zone": { zone_id },
    "cloudflare.get_zone_setting": { zone_id, setting_id: "ssl" },
    "cloudflare.list_account_members": {},
    "cloudflare.list_account_roles": {},
    "cloudflare.list_api_tokens": {},
    "cloudflare.list_audit_logs": {},
    "cloudflare.list_dns_records": { zone_id },
    "cloudflare.list_zone_settings": { zone_id },
    "cloudflare.list_zones": {},
    "cloudflare.create_dns_record": { zone_id, type: "A", name: `created.${f.zone_name}`, content: "192.0.2.20" },
    "cloudflare.create_waf_rule": { zone_id, phase, action: "log", expression: "http.request.uri.path eq \"/sample-created\"", description: "contract rule" },
    "cloudflare.delete_dns_record": { zone_id, record_id: f.doomed_record_id },
    "cloudflare.delete_waf_rule": { zone_id, phase, rule_id: f.doomed_rule_id },
    "cloudflare.purge_cache": { zone_id, mode: "everything" },
    "cloudflare.update_dns_record": { zone_id, record_id: f.record_id, content: "192.0.2.11" },
    "cloudflare.update_waf_rule": { zone_id, phase, rule_id: f.rule_id, description: "sample rule a updated" },
    "cloudflare.update_zone_setting": { zone_id, setting_id: "ssl", value: "strict" }
  };
  const compensations: Record<string, BridgeCompensation> = {
    "cloudflare.create_dns_record": ({ external_id }) => (external_id === undefined ? null : { action: "cloudflare.delete_dns_record", parameters: { zone_id, record_id: external_id } }),
    "cloudflare.create_waf_rule": ({ external_id }) => (external_id === undefined ? null : { action: "cloudflare.delete_waf_rule", parameters: { zone_id, phase, rule_id: external_id } }),
    "cloudflare.delete_dns_record": (call) => {
      const before = beforeOf(call);
      return before === null ? null : { action: "cloudflare.create_dns_record", parameters: { zone_id, ...pick(before, ["type", "name", "content", "ttl", "proxied", "comment", "priority"]) } };
    },
    "cloudflare.delete_waf_rule": (call) => {
      const rule = ruleOf(call);
      return rule === null ? null : { action: "cloudflare.create_waf_rule", parameters: { zone_id, phase, ...pick(rule, ["action", "expression", "description", "enabled", "ratelimit"]) } };
    },
    "cloudflare.update_dns_record": (call) => {
      const before = beforeOf(call);
      return before === null ? null : { action: "cloudflare.update_dns_record", parameters: { zone_id, record_id: str(call.parameters["record_id"]), ...pick(before, ["content", "ttl", "proxied", "comment", "priority"], call.parameters) } };
    },
    "cloudflare.update_waf_rule": (call) => {
      const rule = ruleOf(call);
      return rule === null ? null : { action: "cloudflare.update_waf_rule", parameters: { zone_id, phase, rule_id: str(call.parameters["rule_id"]), ...pick(rule, ["action", "expression", "description", "enabled"], call.parameters) } };
    },
    "cloudflare.update_zone_setting": (call) => {
      const before = beforeOf(call);
      return before === null || before["value"] === undefined ? null : { action: "cloudflare.update_zone_setting", parameters: { zone_id, setting_id: str(call.parameters["setting_id"]), value: before["value"] } };
    }
  };
  return {
    manifest: CLOUDFLARE_MANIFEST,
    world,
    transportClasses: [CloudflareTransport],
    definitions: (mode: GatewayMode) => productionConnectorDefinitionsWith({
      cloudTransports: { cloudflare: new CloudflareTransport({ accountId: async () => f.account_id }) },
      cloudflareMutationZones: new Set([zone_id]),
      classCExtensions: mode === "strictest"
    }).filter((d) => d.tool_id === "cloudflare"),
    credentialRef: "JARVIS_CLOUDFLARE_API_TOKEN",
    sampleParameters,
    compensations,
    authStrength: "signed",
    deviations: ["oppskrift (cloudflare): alle identiteter kjører med auth_strength `signed` (enhetssignert økt), så step-up-sperren på skrivehandlingene utøves aldri, og `proven` dekker ikke step-up for denne connectoren"]
  };
}
