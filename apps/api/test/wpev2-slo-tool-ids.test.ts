import { describe, expect, it } from "vitest";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { INTEGRATION_TOOL_IDS, LEDGER_ACTIONS } from "../src/slo-extended-source.ts";
import { productionDefinitions } from "./support/production-registry.ts";

/** Verktøy der skrivehandlingene bare endrer Jarvis sin egen tilstand (ingen leverandør bak gatewayen). */
const INTERNAL = ["business", "consent", "contract", "eval_lab", "executive", "finance_spend", "governance", "growth", "knowledge", "memory", "operations", "owner_controls", "product", "run_rate", "situations", "support", "tasks"];
/** Leverandørverktøy som bevisst ikke måles (runbooken, «Ikke målt»). */
const NOT_MEASURED = ["comms", "telephony"];
/** Handlinger i interne verktøy med leverandør-nøkkel: de kjører en annen gateway-handling, som journalføres og måles under sitt eget verktøy (`support.reply` sender med `email.send`). */
const MEASURED_ELSEWHERE = ["support.reply"];

/** Hele produksjonsregisteret (alle fabrikker, alle flagg på), kun skrivehandlinger (klasse B-D): det er disse gatewayen journalfører. */
const writes = productionDefinitions().filter((d) => d.capability_class !== "A");
const name = (d: { tool_id: string; action: string }): string => `${d.tool_id}.${d.action}`;
const internalRef = (d: (typeof writes)[number]): boolean => d.credential_ref === BUSINESS_INTERNAL_CREDENTIAL_REF && !d.credential_ref_resolver;

describe("integrasjonsmålets verktøy mot det registrerte registeret", () => {
  it("hvert verktøy med en skrivehandling måles, er internt eller er dokumentert som ikke målt", () => {
    const known = new Set([...INTEGRATION_TOOL_IDS, ...INTERNAL, ...NOT_MEASURED]);
    expect([...new Set(writes.map((d) => d.tool_id))].filter((id) => !known.has(id)).sort()).toEqual([]);
  });

  it("unntakslistene peker på registrerte verktøy og overlapper ikke de målte", () => {
    const registered = new Set(writes.map((d) => d.tool_id));
    expect([...INTERNAL, ...NOT_MEASURED].filter((id) => !registered.has(id) || INTEGRATION_TOOL_IDS.includes(id))).toEqual([]);
  });

  it("et internt verktøy har ingen skrivehandling med leverandør-nøkkel, unntatt de som måles under et annet verktøy", () => {
    expect(writes.filter((d) => INTERNAL.includes(d.tool_id) && !internalRef(d)).map(name)).toEqual(MEASURED_ELSEWHERE);
  });

  it("hovedbokshandlingene på de målte verktøyene er utelatt, og ingen leverandørhandling er det", () => {
    const measured = writes.filter((d) => INTEGRATION_TOOL_IDS.includes(d.tool_id));
    expect(measured.filter(internalRef).map(name).filter((a) => !LEDGER_ACTIONS.includes(a))).toEqual([]);
    expect(measured.filter((d) => !internalRef(d)).map(name).filter((a) => LEDGER_ACTIONS.includes(a))).toEqual([]);
  });
});
