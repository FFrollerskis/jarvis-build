import type { DataSensitivity, IdentityContext } from "@jarvis/contracts";
import type { ErasureMark } from "@jarvis/core";
import type { MemoryWriter } from "@jarvis/memory";

/**
 * D-283/D-300: samtalemotorens skrivevei til minnet (`ConversationDeps.memory.ingest`): eierens EGNE ord i denne samtalen skrives til minnet. Flyttet ut av `main.ts` (WP-SECFIX5, P10) så trust-valget
 * kan testes mot den ekte skriveveien uten å starte hele komposisjonsroten.
 *
 * `trust: "trusted"` = eieren som skriver direkte til Jarvis. Innlimt/lang tekst (`pasted`, JARVIS-013) er ikke eierens egne ord og går via karantene. `ref: identity.session_id` tagger kilden med sesjonen (regel 4).
 * WP-SECFIX5 (P10, F9-1): en TALT melding (`spoken`) er heller ikke eierens SKREVNE ord - en enhet er ikke en taler (STT kan komme fra en annen stemme eller en avspilling). Den får en egen ubetrodd kilde (`<økt>:spoken`): alle kandidater
 * havner i karantene som forslag eieren kan godkjenne på en skriftlig flate, og det lagres ingen ordrett episode (ubetrodde kilder får verken episode eller treff fra eksisterende minne, D-373).
 * Feil her svelges av kalleren (`conversation.ts`): en minnefeil skal aldri ødelegge selve samtalesvaret.
 */
export interface MemoryIngestOptions {
  pasted?: boolean;
  spoken?: boolean;
  recent_turns?: Array<{ role: "user" | "assistant"; content: string }>;
  /** WP-SECFIX5b: nivået uttrekket aldri klassifiseres lavere enn (samtalemotoren: rader bak «ny samtale», turens eget nivå). */
  min_sensitivity?: DataSensitivity;
  /** WP-SECFIX27: `recent_turns` bærer et nivå fra en begrenset tur (se `ExtractionContext.restricted_context`). */
  restricted_context?: true;
  /** WP-SECFIX15: turen er begrenset: faktaene og episoden lagres aldri lavere enn dette (samme regel som `memory.propose` i turen). */
  sensitivity_floor?: "special";
  /** Slettingene som var fullført da turen startet: en ny fullført sletting før skrivingen gjør at ingenting lagres. */
  erasure_mark?: ErasureMark;
}

/** Kilde-suffikset for talte meldinger: skiller dem fra eierens skrevne samtalekilde (samme mønster som `QUARANTINE_REF_SUFFIX`). */
export const SPOKEN_REF_SUFFIX = ":spoken";

export function createMemoryIngest(writer: Pick<MemoryWriter, "ingestText">): (identity: IdentityContext, text: string, opts?: MemoryIngestOptions) => Promise<unknown> {
  return (identity, text, opts) =>
    writer.ingestText(
      identity,
      // Del 3 (JARVIS-013): innlimt/lang tekst er ikke eierens egne ord -> untrusted (karantene), ikke aktivt betrodd minne. P10: det samme for talt tekst, med egen kilde.
      { kind: "conversation", ref: opts?.spoken === true && opts?.pasted !== true ? `${identity.session_id}${SPOKEN_REF_SUFFIX}` : identity.session_id, trust: opts?.pasted || opts?.spoken === true ? "untrusted" : "trusted" },
      text,
      // D-386: foregående turer som DATA til uttrekket (pronomen/svar på spørsmål) + kanal på episoden.
      { ...(opts?.recent_turns ? { recent_turns: opts.recent_turns } : {}), ...(opts?.min_sensitivity ? { min_sensitivity: opts.min_sensitivity } : {}), ...(opts?.restricted_context ? { restricted_context: true as const } : {}), ...(opts?.sensitivity_floor ? { sensitivity_floor: opts.sensitivity_floor } : {}), ...(opts?.erasure_mark ? { erasure_mark: opts.erasure_mark } : {}), channel: identity.channel }
    );
}
