import { isCardNumber, mergeSecretSpans, notifySecretScanRedactions, scanCardData, scanForSecrets, scanSecretSpans, type SecretFinding, type SecretSpan } from "./secret-scan.ts";
import { CARD_MARKER } from "./secret-scan-card-data.ts";
import { classifyKey, isAuthCredential, isBenignSecretValue } from "./secret-scan-keys.ts";
import { redactCardFields } from "./secret-scan-card-fields.ts";

/**
 * WP-SEC2 (JARVIS-013/069, K2b/K3): hemmelighetsskanning av STRUKTURERT data (JSON-lignende: objekter, lister, strenger, tall). Brukes der teksten ikke er én streng - audit-nyttelaster, ledger-tilstand, verktøysvar.
 *
 *  1. HVER streng skannes (med hele `scanForSecrets`), men søsken-strenger i samme objekt/liste skannes SAMMEN (limt med linjeskift): `["ghp_", "A1b2…"]` og `{ a: "ghp_", b: "A1b2…" }` fanges, mens to uavhengige ord
 *     på hver sin linje røres ikke. Et funn som krysser en delgrense redigerer det overlappede spennet i HVER del (`[REDACTED:<type>]` i hver) og telles én gang.
 *  2. NØKKELNAVN-bevisst (`secret-scan-keys.ts`): ligner nøkkelen en hemmelighet (`password`, `passord`, `api_key`, `client_secret`, `Authorization`, `cookie` ...) redigeres VERDIEN uansett format (strenger; tall kun under sterke
 *     nøkler som passord/PIN/privat nøkkel), med unntak for teller-/metadatanøkler (`token_count`, `passwords_checked`, `token_type`, `expires_at` ...). En hemmelig nøkkel gjør at ALLE strenger under den (rekursivt) redigeres,
 *     bortsett fra under metadatanøkler (`type`, `name`, `id` ...). Selve nøkkelnavnene skannes også (en nøkkel kan være en hemmelighet).
 *  3. FAIL-CLOSED og begrenset: dybde over `STRUCTURED_MAX_DEPTH`, over `STRUCTURED_MAX_NODES` noder, sykliske referanser og noder som KASTER ved lesing (kastende getter, Proxy-felle, tilbakekalt Proxy, kastende `toJSON`)
 *     erstattes av `[REDACTED:structure_limit]` (funnet rapporteres) - aldri stakkoverflyt, aldri en uendelig løkke, aldri en kastet feil ut av skanningen. Tekst/verdier uten funn returneres UENDRET (samme referanse: kallere må ikke mutere resultatet).
 *     En `Error` skannes som et vanlig objekt (enumerable egenskaper som `config.headers.Authorization` serialiseres av `JSON.stringify`); `message`/`stack` er ikke enumerable og er ikke en del av en serialisert nyttelast.
 */
export interface StructuredScanResult {
  value: unknown;
  findings: SecretFinding[];
}

export const STRUCTURED_MAX_DEPTH = 64;
export const STRUCTURED_MAX_NODES = 500_000;
/** Søsken limes sammen til ett tekst-skann bare under denne størrelsen (ellers skannes hver streng for seg). */
export const STRUCTURED_JOIN_MAX_CHARS = 1_048_576;

const NAMED = "[REDACTED:named_secret]";
/** Alt utenfor synlig ASCII (+ linjeskift/tabulator): kan skjule en BEGIN-linje (fullbredde, nullbredde). */
const NON_ASCII = /[^\x20-\x7e\n\t\r]/;
/** «BEGIN», også med blanke eller linjeskift mellom bokstavene (lineær: én kjøring per B). */
const BEGIN_HINT = /B\s*E\s*G\s*I\s*N/;
const LIMIT = "[REDACTED:structure_limit]";
const CARD_NUMBER = "[REDACTED:card_number]";
/** Feltnavn som holder et kortnummer: et tall der (ikke bare en tekst) kan være hele nummeret. */
const CARD_NUMBER_KEY = /^(?:number|cardnumber|cardno|card|pan|ccnumber|creditcardnumber|kort|kortnummer|kortnr)$/;

interface State {
  nodes: number;
  counts: Map<string, number>;
  ancestors: Set<object>;
  /** En tekst i verdien har alt et kortmerke (WP-SECFIX14). */
  marker: boolean;
}

const bump = (state: State, kind: string, n = 1): void => {
  state.counts.set(kind, (state.counts.get(kind) ?? 0) + n);
};

const startsWithMarker = (text: string): boolean => text.startsWith("[REDACTED");

/**
 * Utløp og kode lest i hver tekst for seg, med tekstens egne kort (til objekter, der de ikke leses på tvers av feltene). Leses fra originalteksten FØR spennene slås sammen: et overlappende kort-treff kan ellers ha tatt måneden,
 * og da finnes ikke mønsteret igjen i utdataene. `spans` og `offsets` er i den limte tekstens koordinater. Lineær: ett gjennomløp over kortene.
 */
function cardDataPerText(spans: readonly SecretSpan[], texts: readonly string[], offsets: readonly number[]): SecretSpan[] {
  const cards = spans.filter((s) => s.kind === "card_number").sort((a, b) => a.start - b.start);
  const out: SecretSpan[] = [];
  let next = 0;
  texts.forEach((t, i) => {
    const from = offsets[i] as number;
    const own: SecretSpan[] = [];
    while (next < cards.length && (cards[next] as SecretSpan).start < from) next += 1;
    for (; next < cards.length && (cards[next] as SecretSpan).start < from + t.length; next += 1) {
      const card = cards[next] as SecretSpan;
      own.push({ ...card, start: card.start - from, end: Math.min(card.end - from, t.length) });
    }
    if (own.length > 0) for (const s of scanCardData(t, own)) out.push({ ...s, start: s.start + from, end: s.end + from });
  });
  return out;
}

/**
 * Skanner en gruppe søsken-strenger sammen (se 1. over). Returnerer nye tekster i samme rekkefølge. `replaced` er delene kalleren uansett erstatter helt (WP-SECFIX14): de er med som sammenheng for de andre,
 * men funn bare i dem telles ikke.
 */
function scanSiblings(texts: readonly string[], state: State, replaced: ReadonlySet<number> = new Set(), keyed = false): string[] {
  if (texts.length === 0) return [];
  if (!state.marker && texts.some((text) => text.includes(CARD_MARKER))) state.marker = true;
  const only = texts[0] as string;
  if (texts.length === 1) {
    if (replaced.has(0)) return [only];
    const r = scanForSecrets(only);
    for (const f of r.findings) bump(state, f.kind, f.count);
    return [r.text];
  }
  let total = texts.length - 1;
  for (const t of texts) total += t.length;
  if (total > STRUCTURED_JOIN_MAX_CHARS) {
    return texts.map((t, i) => {
      if (replaced.has(i)) return t;
      const r = scanForSecrets(t);
      for (const f of r.findings) bump(state, f.kind, f.count);
      return r.text;
    });
  }
  const offsets: number[] = [];
  let at = 0;
  for (const t of texts) {
    offsets.push(at);
    at += t.length + 1;
  }
  // WP-SECFIX14: i objekter sier feltnavnet hva et tall er, så utløp og kode leses ikke på tvers av feltene her (`redactCardFields` tar hver tekst og feltene for seg); i lister hører de sammen.
  const spans: SecretSpan[] = scanSecretSpans(texts.join("\n"), { noUnterminatedKey: true, cardData: !keyed });
  // En privat nøkkel uten avslutning i EN del gir ikke noe spenn i den limte teksten (den ville spist alle søsken): hver del med BEGIN (også med blanke mellom bokstavene) skannes for seg.
  texts.forEach((t, i) => {
    // A-L3: også en SKJULT/fullbredde BEGIN (`BE<ZWSP>GIN`, `－－－ＢＥＧＩＮ`) - rå tekst kan ikke avgjøre det, så all ikke-ASCII-tekst skannes for seg.
    if (!BEGIN_HINT.test(t) && !NON_ASCII.test(t)) return;
    for (const s of scanSecretSpans(t)) spans.push({ ...s, start: s.start + (offsets[i] as number), end: s.end + (offsets[i] as number) });
  });
  if (keyed) for (const s of cardDataPerText(spans, texts, offsets)) spans.push(s);
  if (spans.length === 0) return [...texts];
  const merged = mergeSecretSpans(spans);
  const ranges: Array<Array<{ start: number; end: number; kind: string }>> = texts.map(() => []);
  let part = 0;
  let counted = 0;
  for (const s of merged) {
    let kept = false;
    while (part > 0 && (offsets[part] as number) > s.start) part -= 1;
    for (let i = part; i < texts.length; i += 1) {
      const off = offsets[i] as number;
      const end = off + (texts[i] as string).length;
      if (off >= s.end) break;
      if (end <= s.start) {
        part = i;
        continue;
      }
      const from = Math.max(s.start, off) - off;
      const to = Math.min(s.end, end) - off;
      if (to <= from) continue;
      (ranges[i] as Array<{ start: number; end: number; kind: string }>).push({ start: from, end: to, kind: s.kind });
      kept ||= !replaced.has(i);
    }
    if (kept) {
      bump(state, s.kind);
      counted += 1;
    }
  }
  notifySecretScanRedactions(counted); // WP-H3: denne veien går ikke via `applySecretSpans`; ingen observatør = ingenting
  return texts.map((t, i) => {
    const rs = ranges[i] as Array<{ start: number; end: number; kind: string }>;
    if (rs.length === 0) return t;
    let out = "";
    let last = 0;
    for (const r of rs) {
      out += `${t.slice(last, r.start)}[REDACTED:${r.kind}]`;
      last = r.end;
    }
    return out + t.slice(last);
  });
}

/**
 * `secretCtx`: under en nøkkel grunnklassen gjør hemmelig. `addedCtx` (WP-SECFIX14): under en nøkkel bare ledd-etter-KEY-regelen gjør hemmelig (`KeyClass.base`). Den styrer bare hva som erstattes til slutt,
 * aldri hva som skannes sammen.
 */
function walk(value: unknown, depth: number, secretCtx: boolean, addedCtx: boolean, state: State): unknown {
  state.nodes += 1;
  if (state.nodes > STRUCTURED_MAX_NODES) {
    bump(state, "structure_limit");
    return LIMIT;
  }
  if (typeof value === "string") {
    if ((secretCtx || addedCtx) && value.length > 0 && !startsWithMarker(value)) {
      bump(state, "named_secret");
      return NAMED;
    }
    return scanSiblings([value], state)[0] as string;
  }
  if (typeof value !== "object" || value === null) return value;
  try {
    if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    if (depth >= STRUCTURED_MAX_DEPTH || state.ancestors.has(value)) {
      bump(state, "structure_limit");
      return LIMIT;
    }
    state.ancestors.add(value);
    try {
      if (Array.isArray(value)) return walkArray(value, depth, secretCtx, addedCtx, state);
      const toJson = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJson === "function") return walk((toJson as () => unknown).call(value), depth + 1, secretCtx, addedCtx, state);
      if (value instanceof Map || value instanceof Set) return value;
      return walkObject(value as Record<string, unknown>, depth, secretCtx, addedCtx, state);
    } finally {
      state.ancestors.delete(value);
    }
  } catch {
    // Fail-closed (A-L4): en node som kaster ved lesing (getter, Proxy-felle, tilbakekalt Proxy, toJSON) kan ikke skannes og erstattes; resten av strukturen skannes videre.
    bump(state, "structure_limit");
    return LIMIT;
  }
}

/** Setter inn skannede blader; blader i `replaced` erstattes helt. */
function placeLeaves(values: unknown[], leaves: readonly number[], texts: readonly string[], replaced: ReadonlySet<number>, state: State, keyed = false): void {
  const scanned = scanSiblings(texts, state, replaced, keyed);
  leaves.forEach((n, k) => {
    if (replaced.has(k)) {
      bump(state, "named_secret");
      values[n] = NAMED;
    } else values[n] = scanned[k];
  });
}

function walkArray(arr: unknown[], depth: number, secretCtx: boolean, addedCtx: boolean, state: State): unknown {
  const out: unknown[] = new Array<unknown>(arr.length);
  const leaves: number[] = [];
  const replaced = new Set<number>();
  for (let i = 0; i < arr.length; i += 1) {
    const v = arr[i];
    if (typeof v === "string" && !(secretCtx && v.length > 0 && !startsWithMarker(v))) {
      out[i] = v;
      if (addedCtx && v.length > 0 && !startsWithMarker(v)) replaced.add(leaves.length);
      leaves.push(i);
    } else out[i] = walk(v, depth + 1, secretCtx, addedCtx, state);
  }
  placeLeaves(out, leaves, leaves.map((i) => arr[i] as string), replaced, state);
  return out.every((v, i) => v === arr[i]) ? arr : out;
}

function walkObject(obj: Record<string, unknown>, depth: number, secretCtx: boolean, addedCtx: boolean, state: State): unknown {
  const keys = Object.keys(obj);
  const outKeys: string[] = [];
  const values: unknown[] = new Array<unknown>(keys.length);
  const leaves: number[] = [];
  const replaced = new Set<number>();
  for (let n = 0; n < keys.length; n += 1) {
    const key = keys[n] as string;
    const v = obj[key];
    const cls = classifyKey(key);
    const base = cls.base ?? cls;
    // Verdier under en hemmelig nøkkel (eller under en hemmelig forelder, bortsett fra metadatanøkler) er hemmeligheter uansett format.
    const redactAll = (base.secret || (secretCtx && !base.metadata)) && !base.safe;
    // WP-SECFIX14: det samme med tilleggsregelen. Det redigeres etter at søsknene er skannet, så regelen aldri fjerner et funn.
    const redactAdded = (cls.secret || ((secretCtx || addedCtx) && !cls.metadata)) && !cls.safe;
    if (typeof v === "string") {
      // `authorization_header: "Basic …"` (A-L6): verdien er en hemmelighet bare når den er en credential med skjema; et headernavn (`X-Api-Key`) og en plassholder røres ikke.
      if (base.authHeader && isAuthCredential(v)) {
        bump(state, "named_secret");
        values[n] = NAMED;
      } else if (redactAll && v.length > 0 && !startsWithMarker(v) && (secretCtx || base.strong || v.length >= 6) && !isBenignSecretValue(v, base)) {
        // (statusverdier og plassholdere som `required`/`YOUR_API_KEY` er ikke hemmeligheter, A-L9)
        bump(state, "named_secret");
        values[n] = NAMED;
      } else {
        values[n] = v;
        const added = (cls.authHeader && isAuthCredential(v)) || (redactAdded && v.length > 0 && !startsWithMarker(v) && (secretCtx || addedCtx || cls.strong || v.length >= 6) && !isBenignSecretValue(v, cls));
        if (added) replaced.add(leaves.length);
        leaves.push(n);
      }
    } else if (typeof v === "number" || typeof v === "bigint") {
      if (cls.secret && cls.strong) {
        bump(state, "named_secret");
        values[n] = NAMED;
      } else if (CARD_NUMBER_KEY.test(key.toLowerCase().replace(/[^a-z]/g, "")) && isCardNumber(String(v))) {
        bump(state, "card_number"); // WP-SECFIX14: kortnummeret er lagret som tall
        values[n] = CARD_NUMBER;
      } else values[n] = v;
    } else values[n] = walk(v, depth + 1, redactAll && (base.secret || secretCtx), redactAdded && (cls.secret || secretCtx || addedCtx), state);
    outKeys.push(key);
  }
  placeLeaves(values, leaves, leaves.map((n) => values[n] as string), replaced, state, true);
  // Nøkkelnavn kan selv være hemmeligheter (en token som nøkkel i et objekt): skann dem, og unngå kollisjoner når to nøkler blir like.
  const seen = new Set<string>();
  const nextSuffix = new Map<string, number>(); // A-M2: neste ledige suffiks per grunnnavn (ellers kvadratisk når mange nøkler får samme redigerte navn)
  let changed = false;
  const finalKeys = outKeys.map((key) => {
    let k = key;
    if (key.length >= 7) {
      const r = scanForSecrets(key);
      if (r.text !== key) {
        for (const f of r.findings) bump(state, f.kind, f.count);
        k = r.text;
        changed = true;
      }
    }
    let unique = k;
    if (seen.has(unique)) {
      let i = nextSuffix.get(k) ?? 2;
      while (seen.has(`${k}~${i}`)) i += 1;
      unique = `${k}~${i}`;
      nextSuffix.set(k, i + 1);
    }
    if (unique !== key) changed = true;
    seen.add(unique);
    return unique;
  });
  if (!changed && values.every((v, n) => v === obj[keys[n] as string])) return obj;
  const out: Record<string, unknown> = {};
  finalKeys.forEach((key, n) => {
    Object.defineProperty(out, key, { value: values[n], enumerable: true, writable: true, configurable: true });
  });
  return out;
}

/**
 * Skanner `value` (rekursivt) og returnerer en kopi med hemmeligheter redigert, pluss funnene (kun typer og antall). Se filhodet for reglene. Aldri en kastet feil på uventede former (fail-closed erstatning i stedet).
 */
export function scanStructuredForSecrets(value: unknown): StructuredScanResult {
  const state: State = { nodes: 0, counts: new Map(), ancestors: new Set(), marker: false };
  let out: unknown;
  let fields = 0;
  try {
    out = walk(value, 0, false, false, state);
    // WP-SECFIX14: et kort et sted i verdien gjør at utløps- og kodefelt (etter feltnavn) redigeres i hele verdien.
    if (state.marker || state.counts.has("card_number")) {
      const redacted = redactCardFields(out, STRUCTURED_MAX_DEPTH);
      out = redacted.value;
      fields = redacted.count;
      if (fields > 0) bump(state, "card_data", fields);
    }
  } catch {
    // (kun for det uventede: `walk` fanger selv kastende noder) - fail-closed, aldri en kastet feil.
    out = LIMIT;
    bump(state, "structure_limit");
  }
  notifySecretScanRedactions((state.counts.get("named_secret") ?? 0) + fields); // WP-H3: verdier under hemmelige nøkkelnavn er også fjerninger utført av skanneren (ingen observatør = ingenting)
  return { value: out, findings: [...state.counts.entries()].map(([kind, count]) => ({ kind, count })) };
}
