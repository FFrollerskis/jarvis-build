import type { IdentityContext } from "@jarvis/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { assertGrantIdentity, assertGrantableBinding } from "../src/autonomy-grant-guard.ts";

/**
 * WP-AUTONOMY1: motorens egne regler for å GI autonomi, prøvd direkte (uten de tidligere vaktene foran). Klasse C/D er allerede stengt ved binding (`autonomy_bindable` finnes bare på A/B), så denne porten er et ekstra lag -
 * og må derfor bevises for seg.
 */
const identity = (extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: "p1", tenant_id: "t1", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed", ...extra
});
const schema = z.object({ message: z.string(), tenant_id: z.string().optional(), person_id: z.string().optional(), actor_person_id: z.string().optional() }).strict();
const definition = (capability_class: unknown, input_schema: unknown = schema) => ({ capability_class, input_schema });
const expected = { tenant_id: "t1", person_id: "p1" };

describe("assertGrantIdentity: kun eieren selv, aldri delegat, kun signert skriftlig eierflate", () => {
  it("de fire skriftlige eierflatene slipper gjennom; alle andre nektes", () => {
    for (const channel of ["web", "desktop", "api", "mobile"] as const) expect(() => assertGrantIdentity(identity({ channel }), "p1"), channel).not.toThrow();
    for (const channel of ["voice", "telegram", "watch"] as const) expect(() => assertGrantIdentity(identity({ channel }), "p1"), channel).toThrow(`autonomy_grant_refused:step_up_required:channel_${channel}_not_allowed`);
    expect(() => assertGrantIdentity(identity({ auth_strength: "active" }), "p1")).toThrow("autonomy_grant_refused:step_up_required:signed_device_session");
    expect(() => assertGrantIdentity(undefined, "p1")).toThrow("autonomy_grant_refused:identity_missing");
    expect(() => assertGrantIdentity(identity({ person_id: "p2" }), "p1")).toThrow("autonomy_grant_refused:identity_mismatch");
    expect(() => assertGrantIdentity(identity(), undefined)).toThrow("autonomy_grant_refused:identity_mismatch");
    expect(() => assertGrantIdentity(identity({ delegation_id: "del" }), "p1")).toThrow("autonomy_grant_refused:delegated_identity");
  });
});

describe("assertGrantableBinding: kun klasse A/B, egne identitetsfelt og parametre som består målets skjema", () => {
  const call = (capability_class: unknown, rendered: Record<string, string | null>, input_schema?: unknown) =>
    () => assertGrantableBinding("verktoy", "handling", input_schema === undefined ? definition(capability_class) : definition(capability_class, input_schema), rendered, expected);

  it("klasse A og B kan bindes; C, D, ukjent og manglende klasse kan aldri", () => {
    for (const risk of ["A", "B"]) expect(call(risk, { message: "m" }), risk).not.toThrow();
    for (const risk of ["C", "D", "E", "a", "", undefined, null, 1]) expect(call(risk, { message: "m" }), String(risk)).toThrow("situation_autonomy_action_forbidden:action_not_bindable:verktoy.handling");
    expect(() => assertGrantableBinding("verktoy", "handling", undefined, { message: "m" }, expected)).toThrow("action_not_bindable");
  });

  it("identitetsfelt må være bindingens egne (tenant og person); tom verdi teller ikke som en annen", () => {
    expect(call("A", { message: "m", tenant_id: "t1", person_id: "p1", actor_person_id: "p1" })).not.toThrow();
    expect(call("A", { message: "m", tenant_id: null })).toThrow("bad_parameters:tenant_id:invalid_type");
    for (const field of ["tenant_id", "person_id", "actor_person_id"]) {
      expect(call("A", { message: "m", [field]: "annen" }), field).toThrow(`autonomy_grant_refused:parameters_scope_mismatch:${field}`);
    }
  });

  it("parametre som ikke består målets skjema avslås med sti og feiltype, aldri verdien; uten skjema avslås alt", () => {
    expect(call("A", {})).toThrow("autonomy_grant_refused:bad_parameters:message:invalid_type");
    expect(call("A", { message: "m", ekstra: "HEMMELIG-VERDI" })).toThrow("autonomy_grant_refused:bad_parameters:parameters:unrecognized_keys");
    expect(call("A", { message: "m" }, {})).toThrow("autonomy_grant_refused:target_schema_unavailable");
    try {
      call("A", { message: "m", ekstra: "HEMMELIG-VERDI" })();
    } catch (error) {
      expect((error as Error).message).not.toContain("HEMMELIG-VERDI");
    }
  });
});
