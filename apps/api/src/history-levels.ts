/**
 * WP-SECFIX16: nivå og kanal for samtalehistorikken. To regler, begge uten flagg (personvern, ikke bare vakten):
 *  1. På en annen kanal enn eierflatene får modellen ikke begrensede meldinger som er skrevet et annet sted.
 *  2. Et svar bygget på data fra en tilkoblet tjeneste holder senere turer på minst PRIVATE (se `toolResultCarriesOwnerData`).
 */
import { channelShowsProtectedData, type IdentityContext } from "@jarvis/contracts";
import type { MessageStore } from "@jarvis/core";
import { withholdSensitiveMessages } from "@jarvis/model-gateway";
import { stripSystemNotes } from "./tool-turn-route.ts";

/** Sann linje til modellen når meldinger er utelatt på denne kanalen. Uten innhold. */
export const HIDDEN_ON_CHANNEL_NOTE = "Noen tidligere meldinger i samtalen vises ikke på denne kanalen. Ikke gjett hva de inneholdt.";

export interface ChannelRow {
  role: string;
  content: string;
  /** `messages.restricted` (merket av vakten eller av en begrenset jobb). */
  restricted?: boolean;
  /** `messages.turn_restricted`: raden hører til en begrenset tur (spørsmålet eller svaret), uansett vakt. */
  turn_restricted?: boolean;
  /** `messages.channel`: kanalen raden ble skrevet på. `null` = eierflate (eller eldre rad). */
  channel?: string | null;
}

/**
 * Radene en tur på `channel` får bruke. Eierflatene får alt, uendret. Andre kanaler får ikke begrensede meldinger skrevet et annet sted (merket rad, turen var begrenset, eller teksten selv), sammen med paret og halen (samme regel som
 * `withholdSensitiveMessages`), så et utelatt svar aldri kan gjengis delvis. Meldinger skrevet på samme kanal beholdes alltid og starter ingen utelatelse.
 */
export function rowsVisibleOnChannel<T extends ChannelRow>(channel: IdentityContext["channel"], rows: ReadonlyArray<T>): { rows: T[]; hidden: number } {
  if (channelShowsProtectedData(channel)) return { rows: [...rows], hidden: 0 };
  const own = (row: T): boolean => row.channel === channel;
  const view = rows.map((row) => ({
    role: row.role,
    content: own(row) ? "" : row.role === "assistant" ? stripSystemNotes(row.content) : row.content,
    restricted: !own(row) && (row.restricted === true || row.turn_restricted === true),
    row
  }));
  const withheld = new Set<T>(withholdSensitiveMessages(view).withheld.map((m) => m.row));
  const visible = rows.filter((row) => own(row) || !withheld.has(row));
  return { rows: visible, hidden: rows.length - visible.length };
}

/**
 * Brukerraden i en turen som behandles som begrenset merkes `turn_restricted`, så en annen kanal ikke får den med, heller ikke når turen ender uten svar, en annen tur går samtidig eller andre rader lander mellom
 * spørsmål og svar. Gjelder uansett vakt. Ingen virkning på eierflatene (verken ruting eller visning leser merket der). Fail-closed: kan raden ikke merkes, feiler turen.
 */
export class UserRowRestriction {
  private marked = false;

  constructor(
    private readonly store: Pick<MessageStore, "markTurnRestricted">,
    private readonly identity: IdentityContext,
    private readonly userMessageId: unknown
  ) {}

  /** Kalles etter hvert sted der turen kan bli begrenset (samme betingelse som resten av turen bruker: `restricted` eller minnegulvet `special`). */
  async follow(turn: { restricted?: true; memory_floor?: string }): Promise<void> {
    if (this.marked || (turn.restricted !== true && turn.memory_floor !== "special")) return;
    if (typeof this.userMessageId !== "string" || this.userMessageId === "") throw new Error("restricted_marking_no_message_id");
    if ((await this.store.markTurnRestricted(this.identity, this.userMessageId)) !== true) throw new Error("restricted_marking_failed");
    this.marked = true;
  }
}

/** Resultater fra disse bærer ikke eierens private data: offentlige oppslag og kvitteringer for en startet bakgrunnsjobb og et minneforslag. Alt annet, også statusverktøy og ukjente, regnes som eierens data (fail-closed). */
export const PUBLIC_RESULT_SERVICES: readonly string[] = ["brave_search", "tavily", "exa", "google_maps", "google_places", "google_routes"];
export const PUBLIC_RESULT_ACTIONS: readonly string[] = ["tasks.delegate_background_task", "memory.propose"];

/** `source` er `<tjeneste>.<handling>` satt av executoren (aldri av modellen). */
export function toolResultCarriesOwnerData(source: string | undefined): boolean {
  if (source === undefined) return true;
  return !PUBLIC_RESULT_ACTIONS.includes(source) && !PUBLIC_RESULT_SERVICES.includes(source.split(".", 1)[0]!);
}
