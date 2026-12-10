import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { OwnerControlsTransport, ownerControlsToolDefinitions, REVOKE_ALL_CONFIRM, REVOKE_ALL_SCOPES, type OwnerControlsService, type RevokeAllDevicesRequest } from "../src/index.ts";

/**
 * WP-MC4a K6: verktøyflaten for «logg ut alle enheter» (`owner_controls.revoke_all_devices`), uten database. Flagg AV = verktøylisten er nøyaktig main sin; PÅ = ett verktøy til (klasse C som `revoke_device`, men med step-up i gatewayen og lav rate).
 * Skjemaet er strengt (ingen tenant/aktør i kroppen, bokstavelig bekreftelse), og transporten binder mål-tenanten og aktøren til den BETRODDE identiteten (D-68/D-175).
 */
const MAIN_ACTIONS = ["get_control_state", "activate_kill_switch", "deactivate_kill_switch", "freeze_connector", "unfreeze_connector", "revoke_credential", "restore_credential", "revoke_device", "set_connector_credential", "test_connector"];

function stubService(): { service: OwnerControlsService; calls: RevokeAllDevicesRequest[] } {
  const calls: RevokeAllDevicesRequest[] = [];
  const service = {
    revokeAllDevices: async (request: RevokeAllDevicesRequest) => {
      calls.push(request);
      return { scope: request.scope, correlation: "c", tenants: [], totals: { devices_revoked: 0, devices_already_revoked: 0, devices_keyless_skipped: 0, grants_revoked: 0, confirmations_expired: 0, enrollment_tickets_invalidated: 0 }, failed_tenants: [] };
    }
  } as unknown as OwnerControlsService;
  return { service, calls };
}

const identity: IdentityContext = { person_id: "p-owner", tenant_id: "t-home", memory_space_id: "business", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "signed" };
const valid = { scope: "person", person_id: "p-owner", reason: "mistenkt", confirm: REVOKE_ALL_CONFIRM };

describe("verktøylisten (flagg)", () => {
  it("uten alternativet er listen NØYAKTIG main sin (ti handlinger, ingen revoke_all_devices); med alternativet kommer ÉN handling til, sist", () => {
    const { service } = stubService();
    const transport = new OwnerControlsTransport(service);
    expect(ownerControlsToolDefinitions(transport).map((d) => d.action)).toEqual(MAIN_ACTIONS);
    expect(ownerControlsToolDefinitions(transport, {}).map((d) => d.action)).toEqual(MAIN_ACTIONS);
    expect(ownerControlsToolDefinitions(transport, { deviceTrust: false }).map((d) => d.action)).toEqual(MAIN_ACTIONS);
    expect(ownerControlsToolDefinitions(transport, { deviceTrust: undefined }).map((d) => d.action)).toEqual(MAIN_ACTIONS);
    expect(ownerControlsToolDefinitions(transport, { deviceTrust: true }).map((d) => d.action)).toEqual([...MAIN_ACTIONS, "revoke_all_devices"]);
    // Eksakt `true` (ikke «truthy»): en feiltolket verdi slår ikke på verktøyet.
    expect(ownerControlsToolDefinitions(transport, { deviceTrust: "true" as never }).map((d) => d.action)).toEqual(MAIN_ACTIONS);
  });

  it("definisjonen: klasse C (som revoke_device), eget scope-par, ikke reverserbar, step-up i gatewayen og lav rategrense", () => {
    const { service } = stubService();
    const defs = ownerControlsToolDefinitions(new OwnerControlsTransport(service), { deviceTrust: true });
    const def = defs.find((d) => d.action === "revoke_all_devices");
    const reference = defs.find((d) => d.action === "revoke_device");
    expect(def).toMatchObject({ tool_id: "owner_controls", capability_class: "C", scopes: ["owner_controls.device"], reversible: false, idempotent_external: true, step_up_required: true, rate_limit_per_minute: 5 });
    expect(def?.capability_class).toBe(reference?.capability_class);
    expect(def?.scopes).toEqual(reference?.scopes);
    expect(def?.description).toContain("REVOKE_ALL_DEVICES");
    expect(reference?.step_up_required).toBeUndefined();
  });
});

describe("skjemaet (strengt)", () => {
  const def = () => ownerControlsToolDefinitions(new OwnerControlsTransport(stubService().service), { deviceTrust: true }).find((d) => d.action === "revoke_all_devices");

  it("gyldige former: person med person_id, person_all_orgs, tenant uten person; person_id er valgfri i skjemaet (tjenesten avgjør)", () => {
    const schema = def()?.input_schema;
    for (const body of [valid, { ...valid, scope: "person_all_orgs" }, { scope: "tenant", reason: "x", confirm: REVOKE_ALL_CONFIRM }]) expect(schema?.safeParse(body).success, JSON.stringify(body)).toBe(true);
    expect([...REVOKE_ALL_SCOPES]).toEqual(["person", "person_all_orgs", "tenant"]);
  });

  it("avvises: manglende/feil bekreftelse, ukjente felt (tenant_id, actor_person_id, device_id), ukjent omfang, manglende begrunnelse", () => {
    const schema = def()?.input_schema;
    const bad: unknown[] = [
      { scope: "person", person_id: "p", reason: "x" }, { ...valid, confirm: "yes" }, { ...valid, confirm: "revoke_all_devices" }, { ...valid, confirm: true }, { ...valid, confirm: undefined },
      { ...valid, tenant_id: "t-annen" }, { ...valid, actor_person_id: "p-annen" }, { ...valid, device_id: "d1" }, { ...valid, scope: "all" }, { ...valid, scope: undefined }, { ...valid, reason: undefined }, { ...valid, reason: 5 }, { ...valid, person_id: 5 },
      {}, null, "x", []
    ];
    for (const body of bad) expect(schema?.safeParse(body).success, JSON.stringify(body)).toBe(false);
  });
});

describe("transporten binder tenant og aktør til den betrodde identiteten", () => {
  it("tjenesten får identity.tenant_id og identity.person_id (aldri fra parametrene), og person_id kun når den er oppgitt", async () => {
    const { service, calls } = stubService();
    const transport = new OwnerControlsTransport(service);
    await transport.invoke("revoke_all_devices", valid, "", { identity });
    await transport.invoke("revoke_all_devices", { scope: "tenant", reason: "alt", confirm: REVOKE_ALL_CONFIRM }, "", { identity });
    expect(calls).toEqual([
      { tenant_id: "t-home", scope: "person", person_id: "p-owner", reason: "mistenkt", actor_person_id: "p-owner" },
      { tenant_id: "t-home", scope: "tenant", reason: "alt", actor_person_id: "p-owner" }
    ]);
    // Selv om en kaller klarte å smugle et felt forbi skjemaet, brukes det aldri: transporten leser kun omfang, person, begrunnelse og bekreftelse.
    await transport.invoke("revoke_all_devices", { ...valid, tenant_id: "t-annen", actor_person_id: "p-annen" }, "", { identity });
    expect(calls[2]).toEqual({ tenant_id: "t-home", scope: "person", person_id: "p-owner", reason: "mistenkt", actor_person_id: "p-owner" });
  });

  it("mangler kontekst eller bekreftelse/omfang/begrunnelse, kastes feilen FØR tjenesten kalles", async () => {
    const { service, calls } = stubService();
    const transport = new OwnerControlsTransport(service);
    await expect(transport.invoke("revoke_all_devices", valid, "")).rejects.toThrow("owner_controls_missing_invocation_context");
    await expect(transport.invoke("revoke_all_devices", valid, "", { identity: { ...identity, tenant_id: undefined as never } })).rejects.toThrow("owner_controls_missing_invocation_context");
    await expect(transport.invoke("revoke_all_devices", { ...valid, confirm: "nei" }, "", { identity })).rejects.toThrow("revoke_all_confirmation_required");
    await expect(transport.invoke("revoke_all_devices", { ...valid, scope: "alt" }, "", { identity })).rejects.toThrow("revoke_all_scope_invalid");
    await expect(transport.invoke("revoke_all_devices", { ...valid, reason: "" }, "", { identity })).rejects.toThrow("missing_parameter:reason");
    expect(calls).toEqual([]);
  });
});
