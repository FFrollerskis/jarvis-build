/**
 * WP-SECFIX16: nivå og kanal for samtalehistorikken. To regler, begge uten flagg (personvern, ikke bare vakten):
 *  1. På en annen kanal enn eierflatene får modellen ikke begrensede meldinger som er skrevet et annet sted.
 *  2. Et svar bygget på data fra en tilkoblet tjeneste holder senere turer på minst PRIVATE (se `toolResultCarriesOwnerData`).
 */
import { OWNER_STEP_UP_CHANNELS, type IdentityContext } from "@jarvis/contracts";
import { withholdSensitiveMessages } from "@jarvis/model-gateway";
import { stripSystemNotes } from "./tool-turn-route.ts";

/** Sann linje til modellen når meldinger er utelatt på denne kanalen. Uten innhold. */
export const HIDDEN_ON_CHANNEL_NOTE = "Noen tidligere meldinger i samtalen vises ikke på denne kanalen. Ikke gjett hva de inneholdt.";

export interface ChannelRow {
  role: string;
  content: string;
  /** `messages.restricted` (merket av vakten eller av en begrenset jobb). */
  restricted?: boolean;
  /** `messages.turn_restricted`: svaret ble til i en tur på SECRET_RESTRICTED, uansett vakt. */
  turn_restricted?: boolean;
  /** `messages.channel`: kanalen raden ble skrevet på. `null` = eierflate (eller eldre rad). */
  channel?: string | null;
}

/**
 * Radene en tur på `channel` får bruke. Eierflatene får alt, uendret. Andre kanaler får ikke begrensede meldinger skrevet et annet sted (merket rad, turen var begrenset, eller teksten selv), sammen med paret og halen (samme regel som
 * `withholdSensitiveMessages`), så et utelatt svar aldri kan gjengis delvis. Meldinger skrevet på samme kanal beholdes alltid og starter ingen utelatelse.
 */
export function rowsVisibleOnChannel<T extends ChannelRow>(channel: IdentityContext["channel"], rows: ReadonlyArray<T>): { rows: T[]; hidden: number } {
  if (OWNER_STEP_UP_CHANNELS.has(channel)) return { rows: [...rows], hidden: 0 };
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

/** Resultater fra disse bærer ikke eierens private data: offentlige oppslag og kvitteringen for en startet bakgrunnsjobb. Alt annet, også statusverktøy og ukjente, regnes som eierens data (fail-closed). */
export const PUBLIC_RESULT_SERVICES: readonly string[] = ["brave_search", "tavily", "exa", "google_maps", "google_places", "google_routes"];
export const PUBLIC_RESULT_ACTIONS: readonly string[] = ["tasks.delegate_background_task"];

/** `source` er `<tjeneste>.<handling>` satt av executoren (aldri av modellen). */
export function toolResultCarriesOwnerData(source: string | undefined): boolean {
  if (source === undefined) return true;
  return !PUBLIC_RESULT_ACTIONS.includes(source) && !PUBLIC_RESULT_SERVICES.includes(source.split(".", 1)[0]!);
}
