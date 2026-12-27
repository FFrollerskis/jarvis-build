/**
 * WP-SECFIX16: nivå og kanal for samtalehistorikken. To regler, begge uten flagg (personvern, ikke bare vakten):
 *  1. På en annen kanal enn eierflatene får modellen ikke begrensede meldinger som er skrevet et annet sted.
 *  2. Et svar bygget på data fra en tilkoblet tjeneste holder senere turer på minst PRIVATE (se `toolResultCarriesOwnerData`).
 * WP-SECFIX21: en brukerrad i en tur som ikke er ferdig avgjort (`turn_pending`), og et svar som hadde en annen turs slik rad i konteksten (`unsettled_context`), regnes som begrenset i regel 1.
 */
import { channelShowsProtectedData, type IdentityContext } from "@jarvis/contracts";
import { redactForLog, type MessageStore } from "@jarvis/core";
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
  /** `messages.turn_pending` (WP-SECFIX21): turen brukerraden hører til er ikke ferdig avgjort. */
  turn_pending?: boolean;
  /** `messages.unsettled_context` (WP-SECFIX21): svaret hadde en annen turs uferdige rad i konteksten. */
  unsettled_context?: boolean;
  /** `messages.channel`: kanalen raden ble skrevet på. `null` = eierflate (eller eldre rad). */
  channel?: string | null;
}

/**
 * WP-SECFIX27: raden bærer et nivå fra turen sin som ikke kan senkes: merket (`restricted`, `turn_restricted`), uferdig (`turn_pending`) eller bygd på en annen turs uferdige rad (`unsettled_context`). Uansett
 * begrenset-vakten. Brukes til å skjule raden på andre kanaler og til å holde minneuttrekk som får den på strengeste nivå.
 */
export function rowCarriesRestrictedTurn(row: Pick<ChannelRow, "restricted" | "turn_restricted" | "turn_pending" | "unsettled_context">): boolean {
  return row.restricted === true || row.turn_restricted === true || row.turn_pending === true || row.unsettled_context === true;
}

/**
 * WP-SECFIX27: svarene i `rows` (eldste først) som bare har ARVET merket: `turn_restricted` eller `unsettled_context` fordi turen fikk merkede eller uferdige rader i historikken, mens spørsmålet foran er umerket.
 * Ikke arvet: et svar der spørsmålet foran er merket eller uferdig (turen var selv begrenset, eller ikke avgjort), et `restricted` svar (vakten eller en begrenset jobb) og et svar uten spørsmål foran.
 */
export function inheritedReplies<T extends Pick<ChannelRow, "role" | "restricted" | "turn_restricted" | "turn_pending" | "unsettled_context">>(rows: ReadonlyArray<T>): Set<T> {
  const inherited = new Set<T>();
  let question: T | undefined;
  for (const row of rows) {
    if (row.role === "user") question = row;
    else if (row.role === "assistant" && row.restricted !== true && (row.turn_restricted === true || row.unsettled_context === true) && question !== undefined && !rowCarriesRestrictedTurn(question)) inherited.add(row);
  }
  return inherited;
}

/**
 * Radene en tur på `channel` får bruke. Eierflatene får alt, uendret. Andre kanaler får ikke begrensede meldinger skrevet et annet sted (merket rad, turen var begrenset eller er ikke ferdig avgjort, svaret hadde en uferdig rad i konteksten, eller teksten selv), sammen med paret og halen (samme regel som
 * `withholdSensitiveMessages`), så et utelatt svar aldri kan gjengis delvis. Meldinger skrevet på samme kanal beholdes alltid og starter ingen utelatelse.
 */
export function rowsVisibleOnChannel<T extends ChannelRow>(channel: IdentityContext["channel"], rows: ReadonlyArray<T>): { rows: T[]; hidden: number } {
  if (channelShowsProtectedData(channel)) return { rows: [...rows], hidden: 0 };
  const own = (row: T): boolean => row.channel === channel;
  const view = rows.map((row) => ({
    role: row.role,
    content: own(row) ? "" : row.role === "assistant" ? stripSystemNotes(row.content) : row.content,
    restricted: !own(row) && rowCarriesRestrictedTurn(row),
    row
  }));
  const withheld = new Set<T>(withholdSensitiveMessages(view).withheld.map((m) => m.row));
  const visible = rows.filter((row) => own(row) || !withheld.has(row));
  return { rows: visible, hidden: rows.length - visible.length };
}

/**
 * Brukerraden i turen som pågår.
 *  - `turn_restricted` (WP-SECFIX16): raden i en tur som behandles som begrenset merkes så snart turen blir det (`follow`), uansett vakt, så en annen kanal ikke får den med, heller ikke når turen ender uten svar, en annen tur går samtidig
 *    eller andre rader lander mellom spørsmål og svar. Fail-closed: kan raden ikke merkes, feiler turen.
 *  - `turn_pending` (WP-SECFIX21): raden lagres uferdig og frigjøres av `release` når turen er ferdig; til da får andre kanaler enn eierflatene den ikke. Ble turen avbrutt før nivået var avgjort (`decide` er ikke kalt), eller kan raden ikke
 *    merkes eller frigjøres, blir den stående skjult.
 * Eierflatene ser raden som før. Eneste virkning der er at en ANNEN turs uferdige rad gjør svaret `unsettled_context` (skjult for andre kanaler, men ikke arvet av senere svar) og holder minneuttrekk med raden i vinduet på strengeste nivå.
 */
export class UserRowRestriction {
  private marked = false;
  private decided = false;

  constructor(
    private readonly store: Pick<MessageStore, "markTurnRestricted" | "settleTurn">,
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

  /** Nivået for turen er avgjort. Det som kan begrense den videre (verktøysvar, reserven) går gjennom `follow`, og `release` kjører den en gang til. */
  decide(): void {
    this.decided = true;
  }

  /** Avgjørelsen gjelder ikke likevel (rådet falt gjennom: samtalen tar en ny). */
  reopen(): void {
    this.decided = false;
  }

  /** Turen er ferdig: merk raden om turen ble begrenset, og frigjør den. Kaster aldri (svaret er alt gitt); kan en av delene ikke gjøres, blir raden stående skjult. */
  async release(turn: { restricted?: true; memory_floor?: string }): Promise<void> {
    const id = this.userMessageId;
    if (!this.decided || typeof id !== "string" || id === "") return;
    try {
      await this.follow(turn);
      if ((await this.store.settleTurn(this.identity, id)) !== true) throw new Error("turn_release_failed");
    } catch (err) {
      console.error(JSON.stringify({ msg: "secfix21_turn_release_failed", error: redactForLog(err, 200) }));
    }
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
