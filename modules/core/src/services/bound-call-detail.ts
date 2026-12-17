import { createHash } from "node:crypto";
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
  | { ok: true; detail: string; chars: number; /** Nøklene som vises som sammendragslinje (F9); utelatt for et fullt kort. */ bulk_digest_keys?: string[] }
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

/**
 * WP-SECFIX1 fiksrunde 1 (F9): MASSEINNHOLD. Et lite, eksplisitt register over (verktøy, felt) der selve poenget er å flytte en stor mengde innhold (filinnhold, regnearkverdier), ikke å si noe til en mottaker. Et slikt felt over
 * normalgrensen vises som ÉN linje med lengde, sha256 av de bundne bytene og de første 500 tegnene, og kortet sier uttrykkelig at resten ikke vises. KUN når turen er ren (ingen ubetrodd innhold) og kalleren slår det på
 * (`allowBulkDigest`, standard AV): rådets forslagsvei og `requestPending` forblir strenge. Meldings- og tekstfelt (body, text, message, subject, html, comment, description, title) og alle mottaker-, mål- og beløpsnøkler kan ALDRI stå
 * her (håndheves ved innlasting og av en test): en lang melding avvises alltid.
 */
export const BULK_CONTENT_FIELDS: ReadonlyArray<{ readonly tool_id: string; readonly action: string; readonly key: string }> = [
  { tool_id: "drive", action: "create_file", key: "content" },
  { tool_id: "drive", action: "update_content", key: "content" },
  { tool_id: "dropbox", action: "upload_file", key: "content" },
  { tool_id: "google_sheets", action: "update_range", key: "values" }
];
export const BULK_FORBIDDEN_KEYS: readonly string[] = ["body", "text", "message", "subject", "html", "comment", "description", "title", ...CARD_RECIPIENT_KEYS, ...CARD_TARGET_KEYS, ...CARD_AMOUNT_KEYS];
for (const field of BULK_CONTENT_FIELDS) {
  if (BULK_FORBIDDEN_KEYS.includes(field.key)) throw new Error(`bulk_register_forbidden_key:${field.tool_id}.${field.action}.${field.key}`);
}
/** Et registrert felt under dette (i tegn) vises som vanlig tekst; over det kan det bli en sammendragslinje. */
export const BULK_DIGEST_MIN_CHARS = 1000;
export const BULK_DIGEST_PREVIEW_CHARS = 500;

export interface DescribeBoundCallOptions {
  /** Tillat sammendragslinje for registrerte masseinnholdsfelt (krever `tool_id` og `action`). Standard AV. Skal bare slås på for agentveien i en REN tur. */
  allowBulkDigest?: boolean;
  tool_id?: string;
  action?: string;
}

/** Nøklene som er registrert som masseinnhold for dette verktøyet. */
export function bulkContentKeys(toolId: string, action: string): string[] {
  return BULK_CONTENT_FIELDS.filter((f) => f.tool_id === toolId && f.action === action).map((f) => f.key);
}

/**
 * Grunnene som IKKE gjør en tur uren: handlingsnivået i seg selv (`owner_action_tier`, satt av agentveien for hvert handlingsverktøy) og en låst tur (`restricted_turn`, satt når samtalemotoren har låst turen til lokal modell). Ingen av dem sier noe om
 * at beslutningsgrunnlaget inneholder ubetrodd materiale. Alle grunnstrenger som finnes i koden er gått gjennom (fiksrunde 2, F6): de to eneste `mark()`-stedene setter `untrusted_input:<flate>` og `untrusted_output:<verktøy>`; agentveien legger til de to
 * over; rådets forslagsvei (`council_proposal`) og eierens finansforespørsel (`owner_finance_action_request`) bærer aldri masseinnholdsvalget og står heller ikke her.
 */
const CLEAN_TURN_REASONS: ReadonlySet<string> = new Set(["owner_action_tier", "restricted_turn"]);

/**
 * Sant når HVER grunn er kjent som ren (ingen grunner = ren): bare da kan et masseinnholdsfelt få en sammendragslinje. En POSITIV liste, ikke en prefikssjekk: en ukjent eller fremtidig grunn, også en uten prefikset `untrusted_`, gir
 * en uren tur (fail-closed). Ny grunn som skal regnes som ren må føres inn i listen over, med test; ellers får kortet det strenge utseendet.
 */
export function turnIsClean(reasons: ReadonlyArray<string>): boolean {
  return reasons.every((r) => CLEAN_TURN_REASONS.has(r));
}

function bulkText(value: JsonValue | undefined): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function codePointCount(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    // ett kodepunkt per høyt surrogat sammen med det lave som følger
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) i += 1;
    n += 1;
  }
  return n;
}

function digestLine(key: string, value: JsonValue | undefined): { line: string; preview: string } {
  const text = bulkText(value);
  const bytes = createHash("sha256").update(text, "utf8").digest("hex");
  const preview = Array.from(text.slice(0, BULK_DIGEST_PREVIEW_CHARS * 2)).slice(0, BULK_DIGEST_PREVIEW_CHARS).join("");
  const shown = sanitizeParameterValue(preview, BULK_DIGEST_PREVIEW_CHARS);
  return {
    line: `Innhold (${sanitizeParameterValue(key, 80)}): ${codePointCount(text)} tegn, sha256 ${bytes}. Første ${BULK_DIGEST_PREVIEW_CHARS} tegn: «${shown}». RESTEN VISES IKKE PÅ KORTET.`,
    preview
  };
}

/** F10: en liste i et mottaker-, mål- eller beløpsfelt viser ANTALLET først («51 mottakere: [...]»), så en lang liste aldri kan skjule hvor mange som får handlingen. */
const LIST_NOUN: Record<0 | 1 | 2, readonly [string, string]> = { 0: ["mottaker", "mottakere"], 1: ["mål", "mål"], 2: ["beløp", "beløp"] };

function renderLine(key: string, value: JsonValue | undefined): string {
  const shownKey = sanitizeParameterValue(key, 80);
  const group = groupOf(key);
  const label = GROUP_LABEL[group];
  const note = group === 3 ? "" : unusualCharacterNote(value);
  const count = group !== 3 && Array.isArray(value) ? `${value.length} ${LIST_NOUN[group][value.length === 1 ? 0 : 1]}: ` : "";
  return `${label !== "" ? `${label} (${shownKey})` : shownKey}: ${count}${valueText(value)}${note}`;
}

function normalDetail(parameters: Record<string, JsonValue>): BoundDetailResult {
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
  for (const key of orderedParameterKeys(parameters)) lines.push(renderLine(key, parameters[key]));
  const detail = lines.length > 0 ? lines.join("\n") : "(ingen parametere)";
  if (detail.length > BOUND_DETAIL_MAX_CHARS) return { ok: false, reason: "too_large_for_card" };
  return { ok: true, detail, chars: detail.length };
}

/**
 * Se filhodet. Ren funksjon uten I/O. Uten `allowBulkDigest` (standard) er resultatet NØYAKTIG det strenge kortet. Med den, og bare når det strenge kortet ikke lar seg vise og verktøyet har registrerte masseinnholdsfelt over
 * `BULK_DIGEST_MIN_CHARS`, erstattes disse feltene av sammendragslinjer; alle andre felt går gjennom de samme strenge kontrollene som før, og forhåndsvisningen av masseinnholdet kontrolleres for usynlige tegn.
 */
export function describeBoundCall(parameters: Record<string, JsonValue>, options: DescribeBoundCallOptions = {}): BoundDetailResult {
  const strict = normalDetail(parameters);
  if (strict.ok || options.allowBulkDigest !== true || options.tool_id === undefined || options.action === undefined) return strict;
  const registered = bulkContentKeys(options.tool_id, options.action).filter((key) => key in parameters && codePointCount(bulkText(parameters[key])) > BULK_DIGEST_MIN_CHARS);
  if (registered.length === 0) return strict;
  // Fiksrunde 2 (F3): aldri tilordning `rest[key] = ...` på en nøkkel fra inndata. For `__proto__` (en vanlig egen nøkkel etter `JSON.parse`) er tilordningen en stille no-op, så nøkkelen slapp unna kontrollen under men ble likevel vist på kortet.
  // `Object.fromEntries` lager alltid en egen nøkkel, så ALLE ikke-registrerte nøkler går gjennom de samme strenge kontrollene.
  const rest: Record<string, JsonValue> = Object.fromEntries(Object.entries(parameters).filter(([key]) => !registered.includes(key)));
  const restResult = normalDetail(rest);
  if (!restResult.ok) return restResult;
  const digests = new Map<string, { line: string; preview: string }>();
  for (const key of registered) {
    const built = digestLine(key, parameters[key]);
    const problem = findCardCharacterProblem({ [key]: built.preview });
    if (problem !== null) return { ok: false, reason: problem };
    digests.set(key, built);
  }
  const lines: string[] = [];
  for (const key of orderedParameterKeys(parameters)) {
    const built = digests.get(key);
    lines.push(built !== undefined ? built.line : renderLine(key, parameters[key]));
  }
  const detail = lines.join("\n");
  if (detail.length > BOUND_DETAIL_MAX_CHARS) return { ok: false, reason: "too_large_for_card" };
  return { ok: true, detail, chars: detail.length, bulk_digest_keys: registered };
}
