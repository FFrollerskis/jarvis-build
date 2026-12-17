import type { IdentityContext } from "@jarvis/contracts";
import type { MemoryWriter } from "@jarvis/memory";

/**
 * D-283/D-300: samtalemotorens skrivevei til minnet (`ConversationDeps.memory.ingest`): eierens EGNE ord i denne samtalen skrives til minnet. Flyttet ut av `main.ts` (WP-SECFIX5, P10) så trust-valget
 * kan testes mot den ekte skriveveien uten å starte hele komposisjonsroten; oppførselen er uendret.
 *
 * `trust: "trusted"` = eieren som skriver direkte til Jarvis. Innlimt/lang tekst (`pasted`, JARVIS-013) er ikke eierens egne ord og går via karantene. `ref: identity.session_id` tagger kilden med sesjonen (regel 4).
 * Feil her svelges av kalleren (`conversation.ts`): en minnefeil skal aldri ødelegge selve samtalesvaret.
 */
export interface MemoryIngestOptions {
  pasted?: boolean;
  recent_turns?: Array<{ role: "user" | "assistant"; content: string }>;
}

export function createMemoryIngest(writer: Pick<MemoryWriter, "ingestText">): (identity: IdentityContext, text: string, opts?: MemoryIngestOptions) => Promise<unknown> {
  return (identity, text, opts) =>
    writer.ingestText(
      identity,
      // Del 3 (JARVIS-013): innlimt/lang tekst er ikke eierens egne ord -> untrusted (karantene), ikke aktivt betrodd minne.
      { kind: "conversation", ref: identity.session_id, trust: opts?.pasted ? "untrusted" : "trusted" },
      text,
      // D-386: foregående turer som DATA til uttrekket (pronomen/svar på spørsmål) + kanal på episoden.
      { ...(opts?.recent_turns ? { recent_turns: opts.recent_turns } : {}), channel: identity.channel }
    );
}
