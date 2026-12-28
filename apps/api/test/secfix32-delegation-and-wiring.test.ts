import { describe, expect, it } from "vitest";
import { delegationFailureReply } from "../src/chat-jobs.ts";
import { classifyFailureReason } from "../src/control-center/integration.ts";
import { securityGatewayOptions } from "../src/security-gateway-wiring.ts";

/** WP-SECFIX32: ukjent utfall i bakgrunnsbestillingen, koblingen av ledger-bindingen i api og worker og feilkategorien for et nullstilt brudd. */
describe("bakgrunnsbestilling som ikke kom bekreftet igjennom", () => {
  it.each(["tool_failed:tool_timeout", "tool_failed:outcome_unknown:transport_reset", "postcondition_unverified:ledger_finalize_failed", "execution_in_flight_or_outcome_unknown"])("%s: sier at det er ukjent om jobben ble startet", (reason) => {
    expect(delegationFailureReply(reason)).toEqual({ started: false, reply: "Jeg vet ikke om bakgrunnsjobben ble startet. Sjekk jobblisten før du prøver igjen.", cloud: false });
  });

  it.each(["tool_failed:boom", "policy_denied:x", "rate_limited"])("%s: et sikkert avslag gir ingen egen tekst", (reason) => {
    expect(delegationFailureReply(reason)).toBeNull();
  });
});

describe("api og worker", () => {
  it("binder alltid ferdigstillingen av en ledger-rad til kallets egen reservasjon", () => {
    expect(securityGatewayOptions({ classD: {}, owner_person_id: "p", owner_tenants: ["t"] }).ledgerReservationBinding).toBe(true);
  });

  it("et nullstilt brudd etter sending er en nettverksfeil", () => {
    expect(classifyFailureReason("tool_failed:outcome_unknown:transport_reset")).toBe("network");
  });
});
