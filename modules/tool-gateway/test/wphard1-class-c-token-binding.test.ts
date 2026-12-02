import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * WP-HARD1 (review A, L2): med reservasjons-token PÅ (`JARVIS_TOOL_LEDGER_RESERVATION_BINDING`) skal en tapt/gammel generasjon aldri kunne frigi eller overskrive en NYERE reservasjon (ABA).
 * Klasse D sendte `reservation.at` til frigivelsene og før-tilstand-oppdateringene; klasse C-pipelinens fire kall (re-arm-blokk, før-tilstand etter replay-hopp, levende kontroll, manglende baseline) gjorde det ikke.
 * Kildevakt: HVERT kall til `releaseLedgerReservation(` / `updateLedgerBeforeState(` i `gateway.ts` sender `reservation.at` som siste argument (med flagget AV er `reservation.at` `undefined`: SQL er da som på main).
 */
const source = readFileSync(join(import.meta.dirname, "..", "src", "gateway.ts"), "utf8");
const calls = [...source.matchAll(/this\.(releaseLedgerReservation|updateLedgerBeforeState)\(([^;\n]*)\);/g)].map((m) => ({ fn: m[1]!, args: m[2]!, text: m[0]! }));

describe("klasse C og D: ledger-frigivelser og før-tilstand-oppdateringer er token-bundet", () => {
  it("minst 7 kall finnes (3 i klasse C-blokken, 2 til i klasse C-livekontrollen, 2 i klasse D), og HVERT sender reservation.at som siste argument", () => {
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const call of calls) expect(call.args.trim().endsWith("reservation.at"), `ikke token-bundet: ${call.text}`).toBe(true);
  });

  it("alle kall står enkeltlinje (vakten leser én linje per kall): ingen flerlinjede kall hopper forbi", () => {
    const occurrences = (source.match(/this\.(?:releaseLedgerReservation|updateLedgerBeforeState)\(/g) ?? []).length;
    expect(occurrences, "et kall over flere linjer ville ikke sett av regexen").toBe(calls.length);
  });
});
