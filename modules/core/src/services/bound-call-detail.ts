import type { JsonValue } from "@jarvis/contracts";
import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { containsHiddenCharacters, sanitizeParameterValue } from "./display-text.ts";

/**
 * WP-SECFIX1 (F1-1, L1/L2): ÉN ren, delt byggekloss som lager teksten eieren leser når hen godkjenner en bundet handling. Brukes av ALLE flater som viser en bekreftelse: agentveien (`MeshToolExecutor`, chatten), rådets
 * forslagsvei (`CouncilProposalGate`) og kortets lagrede sammendrag (`summarizeCall`, dashbordet). Teksten bygges av TRUSTED kode fra de BUNDNE parameterne (de samme som hashes i bekreftelsen), aldri fra modellens fritekst.
 *
 * Innhold: mottaker, mål og beløp FØRST (alle nøkler i `CARD_*_KEYS`, ikke bare første treff), deretter ALLE øvrige nøkler i sortert rekkefølge, hver med sin FULLE verdi. Hemmeligheter er redigert av den eksisterende skanneren
 * (`sanitizeParameterValue` kjører `scanForSecrets`), verdiene er ren tekst (ingen lenke-/bilde-/HTML-tegn), og linjene er skilt med linjeskift slik at en flate kan folde en lang verdi per linje uten å skjule en annen nøkkel.
 *
 * INGEN STILLE AVKORTING (L2): kan parametersettet ikke vises i sin helhet innenfor `BOUND_DETAIL_MAX_CHARS`, eller inneholder det usynlige/styrende tegn (da er det eieren leser ikke det som utføres), returneres en AVVISNING med
 * en egen kode i stedet for en kuttet tekst. Kalleren legger ingenting frem for eieren i det tilfellet.
 */
export const BOUND_DETAIL_MAX_CHARS = 4000;
/** Flater som folder sammen en lang verdi viser høyst så mange tegn av linjen før «N tegn totalt»-merket; hele teksten skal alltid kunne åpnes. */
export const BOUND_DETAIL_FOLD_CHARS = 200;

export type BoundDetailDenial = "too_large_for_card" | "hidden_characters";

export type BoundDetailResult =
  | { ok: true; detail: string; chars: number }
  | { ok: false; reason: BoundDetailDenial };

type Group = 0 | 1 | 2 | 3;

function groupOf(key: string): Group {
  if (CARD_RECIPIENT_KEYS.includes(key)) return 0;
  if (CARD_TARGET_KEYS.includes(key)) return 1;
  if (CARD_AMOUNT_KEYS.includes(key)) return 2;
  return 3;
}

const GROUP_LABEL: Record<Group, string> = { 0: "Mottaker", 1: "Mål", 2: "Beløp", 3: "" };

/**
 * Nøkkelrekkefølgen kortet viser (mottaker-, mål- og beløpsnøkler først, deretter resten, alfabetisk innen hver gruppe). Eksportert slik at forhåndsvisningen i det lagrede sammendraget bruker NØYAKTIG samme rekkefølge som teksten:
 * et effektbærende felt står aldri bak et langt felt som ikke er det.
 */
export function orderedParameterKeys(parameters: Record<string, JsonValue>): string[] {
  return Object.keys(parameters).sort((a, b) => groupOf(a) - groupOf(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Hvor mye rå tekst som i det hele tatt vurderes: renseren kutter stille over `max × 8`, så et parametersett som er langt større enn taket avvises FØR rensing. */
const RAW_INPUT_LIMIT = BOUND_DETAIL_MAX_CHARS * 2;

function valueText(value: JsonValue | undefined): string {
  if (value === undefined || value === null) return "null";
  if (typeof value === "string") return sanitizeParameterValue(value, BOUND_DETAIL_MAX_CHARS + 1);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => valueText(item)).join(", ")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${sanitizeParameterValue(key, 80)}: ${valueText((value as Record<string, JsonValue>)[key])}`).join(", ")}}`;
}

/** Se filhodet. Ren funksjon uten I/O. */
export function describeBoundCall(parameters: Record<string, JsonValue>): BoundDetailResult {
  let serialized: string;
  try {
    serialized = JSON.stringify(parameters);
  } catch {
    return { ok: false, reason: "too_large_for_card" };
  }
  if (serialized === undefined || serialized.length > RAW_INPUT_LIMIT) return { ok: false, reason: "too_large_for_card" };
  if (containsHiddenCharacters(parameters)) return { ok: false, reason: "hidden_characters" };
  const lines: string[] = [];
  for (const key of orderedParameterKeys(parameters)) {
    const shownKey = sanitizeParameterValue(key, 80);
    const label = GROUP_LABEL[groupOf(key)];
    lines.push(`${label !== "" ? `${label} (${shownKey})` : shownKey}: ${valueText(parameters[key])}`);
  }
  const detail = lines.length > 0 ? lines.join("\n") : "(ingen parametere)";
  if (detail.length > BOUND_DETAIL_MAX_CHARS) return { ok: false, reason: "too_large_for_card" };
  return { ok: true, detail, chars: detail.length };
}
