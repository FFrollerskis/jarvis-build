import { domainToASCII } from "node:url";
import type { JsonValue } from "@jarvis/contracts";
import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { findCardCharacterProblem, sanitizeParameterValue } from "./display-text.ts";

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

export type BoundDetailDenial = "too_large_for_card" | "hidden_characters" | "too_complex_for_card";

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

/** Høyst så mange uvanlige tegn nevnes i merknaden; resten telles. */
const UNUSUAL_SHOWN_MAX = 8;
const NORWEGIAN_LETTERS = "æøåÆØÅ";

function collectStrings(value: JsonValue | undefined, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (typeof value === "object" && value !== null) for (const key of Object.keys(value).sort()) collectStrings((value as Record<string, JsonValue>)[key], out);
}

/** Domenet (e-post etter siste @, eller vertsnavnet i en nettadresse) i punycode-form, kun når domenet har tegn utenfor ASCII. */
function punycodeDomains(strings: string[]): string[] {
  const found: string[] = [];
  for (const text of strings) {
    for (const token of text.split(/[\s,;<>]+/u)) {
      let host: string | null = null;
      if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(token)) {
        const authority = (token.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "").split(/[/?#]/u)[0] ?? "");
        host = (authority.slice(authority.lastIndexOf("@") + 1).split(":")[0]) ?? null;
      } else if (token.includes("@")) host = token.slice(token.lastIndexOf("@") + 1);
      if (host === null || host === "" || ![...host].some((ch) => ch.codePointAt(0)! > 0x7f)) continue;
      const ascii = domainToASCII(host);
      found.push(ascii !== "" ? ascii : "ugyldig domene");
    }
  }
  return [...new Set(found)];
}

/**
 * WP-SECFIX1 fiksrunde 1 (F8): en mottaker-, mål- eller beløpsverdi med tegn utenfor ASCII og `æøåÆØÅ` (kyrillisk «а» i stedet for latinsk «a», fullbreddetall) ser lik ut men er noe annet. Kortet legger en FAST merknad på SAMME linje
 * (høyst åtte kodepunkter, resten telles), og domenet i en e-postadresse eller nettadresse vises også i punycode-form. Tom streng når verdien ikke har uvanlige tegn og ikke et domene utenfor ASCII.
 */
function unusualCharacterNote(value: JsonValue | undefined): string {
  const strings: string[] = [];
  collectStrings(value, strings);
  const unusual: string[] = [];
  for (const text of strings) {
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      if (code < 0x80 || NORWEGIAN_LETTERS.includes(ch)) continue;
      const label = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
      if (!unusual.includes(label)) unusual.push(label);
    }
  }
  let note = "";
  if (unusual.length > 0) {
    const shown = unusual.slice(0, UNUSUAL_SHOWN_MAX).join(", ");
    const more = unusual.length - UNUSUAL_SHOWN_MAX;
    note += ` [OBS: uvanlige tegn (${unusual.length}): ${shown}${more > 0 ? `, +${more} til` : ""}]`;
  }
  const domains = punycodeDomains(strings);
  if (domains.length > 0) note += ` [domene i punycode: ${domains.join(", ")}]`;
  return note;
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
  const problem = findCardCharacterProblem(parameters);
  if (problem !== null) return { ok: false, reason: problem };
  const lines: string[] = [];
  for (const key of orderedParameterKeys(parameters)) {
    const shownKey = sanitizeParameterValue(key, 80);
    const group = groupOf(key);
    const label = GROUP_LABEL[group];
    const note = group === 3 ? "" : unusualCharacterNote(parameters[key]);
    lines.push(`${label !== "" ? `${label} (${shownKey})` : shownKey}: ${valueText(parameters[key])}${note}`);
  }
  const detail = lines.length > 0 ? lines.join("\n") : "(ingen parametere)";
  if (detail.length > BOUND_DETAIL_MAX_CHARS) return { ok: false, reason: "too_large_for_card" };
  return { ok: true, detail, chars: detail.length };
}
