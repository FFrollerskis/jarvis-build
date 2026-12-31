import type { Instruction } from "./adapter.ts";
import type { ResponseCode } from "./contract.ts";
import { EMERGENCY_TEXT } from "./emergency.ts";

/** Faste setninger til innringeren. Aldri modellgenerert, aldri personlige data. AI-opplysningen kommer FØRST i hilsenen. */
export const GREETING = "Hei. Du snakker med Jarvis, en AI-assistent, ikke et menneske. Samtalen tas ikke opp. Ved fare for liv eller helse, ring 113. Hva gjelder det?";
const LIFE_AT_RISK = "Ved fare for liv eller helse, ring 113.";

const TEXTS: Readonly<Record<Exclude<ResponseCode, "greet_gather" | "acknowledge">, string>> = Object.freeze({
  emergency_transfer: `${EMERGENCY_TEXT} Jeg setter deg over til et menneske nå.`,
  emergency_callback: `${EMERGENCY_TEXT} Ring nødnummeret nå, ikke vent på at noen ringer tilbake.`,
  handoff_transfer: `Jeg setter deg over til et menneske. ${LIFE_AT_RISK}`,
  handoff_callback: `Jeg kan ikke hjelpe deg videre selv. Jeg har registrert at du ringte, så noen kan ta kontakt. ${LIFE_AT_RISK}`,
  overflow_transfer: `Alle linjer er opptatt. Jeg setter deg over. ${LIFE_AT_RISK}`,
  overflow_callback: `Alle linjer er opptatt. Jeg har registrert at du ringte, så noen kan ta kontakt. ${LIFE_AT_RISK}`,
  brake_callback: `Tjenesten er satt på pause. Jeg har registrert at du ringte. ${LIFE_AT_RISK}`,
  goodbye: "Takk for samtalen."
});

/** En overføring uten mål (nummeret mistet overføringsnummeret, eller bremsen er på) blir til tilbakeringingsvarianten: aldri en tom overføring. */
const WITHOUT_TRANSFER: Partial<Record<ResponseCode, ResponseCode>> = Object.freeze({
  emergency_transfer: "emergency_callback",
  handoff_transfer: "handoff_callback",
  overflow_transfer: "overflow_callback"
});

export function instructionsFor(code: ResponseCode, transferTo: string | null): Instruction[] {
  if (code === "acknowledge") return [];
  if (code === "greet_gather") return [{ kind: "say", text: GREETING }, { kind: "gather_speech" }];
  const fallback = WITHOUT_TRANSFER[code];
  if (fallback !== undefined) return transferTo === null ? instructionsFor(fallback, null) : [{ kind: "say", text: TEXTS[code] }, { kind: "transfer", to: transferTo }];
  return [{ kind: "say", text: TEXTS[code] }, { kind: "hangup" }];
}
