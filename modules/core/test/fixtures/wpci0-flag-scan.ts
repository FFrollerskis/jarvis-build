import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * WP-CI0 K6 / H6-CI41 (fiks-runde 1, F1): TESTBIBLIOTEK som feller et PÅSLÅTT læringsflagg (`JARVIS_LEARNING_*`, `JARVIS_RELATIONAL_LEARNING_*`, `JARVIS_CI_*`) i de tre kildene som kan gi et flagg en standardverdi: compose-filer, `infra/local/service-env.mjs`
 * og `.env.example`. Skanneren er på samme nivå som JX0-aktiveringsvakten: en KOPI (ikke en import: pakkene skal ikke kobles) av tokenizeren i `wpjx0-activation-lib.ts` (WP-JX0 K6, kopiert uendret der det ikke står noe annet), med tre tillegg som CI0 trenger fordi
 * flaggene ikke er en fast liste: (1) flaggnavnene OPPDAGES fra de tre prefiksene i selve teksten (uavhengig av store/små bokstaver, utenfor kommentarer), (2) et prefiks uten navn (`JARVIS_LEARNING_${X}`, `"JARVIS_CI_" + x`) er et funn (flaggnavnet bygges dynamisk og kan ikke leses),
 * og (3) et EVALUERT lag over `service-env.mjs`: modulens data (nøkler, `NAVN=verdi`-strenger, to-elements-lister) leses som data, så beregnede nøkler og sammensatte navn ikke slipper unna tekstskanneren.
 *
 * REGLENE (som JX0): en verdi er AV kun hvis den er tom, `off`, `false`, `0`, `no` eller `disabled` (uavhengig av store/små bokstaver); ALT annet er PÅ, også `enforce`, `observe`, `yes`, `enabled`, `auto`, `ON`, `2`. Linjeskift normaliseres (CRLF, CR, U+2028/2029).
 * Skanneren er en KONSERVATIV tokenizer som FELLER ved tvil: hver forekomst av et flaggnavn må kunne leses som en kjent form med en AV-verdi, et rent navn uten verdi eller en referanse uten standardverdi; flow-mapping/-liste, flerlinjeverdier, nøstede interpolasjoner,
 * andre variabler, blokk-skalarer, anker/alias, uttrykk (`!== "false"`, `??`, `||`), tilordning (`e.NAVN = "true"`), backtick-strenger og beregnede nøkler er enten leste verdier eller «ukjent form» (funn). Ren tekstanalyse: ingen kjøring, ingen nettverk (unntatt det evaluerte laget, som kun leser modulens eksporterte data).
 * Utenfor omfang (DEFERRED, se runbooken): koden som LESER flagget (`apps/*`), skall-skript og kjøreflagg på en `docker run`; et flaggnavn satt sammen av fragmenter som aldri står som ett prefiks i teksten finnes bare i det evaluerte laget.
 */
export const LEARNING_FLAG_PREFIXES: readonly string[] = Object.freeze(["JARVIS_LEARNING", "JARVIS_RELATIONAL_LEARNING", "JARVIS_CI"]);
const FAMILY = "(?:JARVIS_LEARNING|JARVIS_RELATIONAL_LEARNING|JARVIS_CI)";
/** Det kanoniske navnet (store bokstaver). Skanningen under er uavhengig av store/små bokstaver (en Windows-vert slår opp variabler uten å skille dem). */
export const LEARNING_FLAG_NAME = new RegExp(`^${FAMILY}_[A-Z0-9_]+$`);
export const LEARNING_FLAG_NAME_ANY_CASE = new RegExp(`^${FAMILY}_[A-Za-z0-9_]+$`, "i");
const DISCOVER_NAME = new RegExp(`(?<![A-Za-z0-9_])${FAMILY}_[A-Za-z0-9_]+`, "gi");
const DISCOVER_PREFIX_ONLY = new RegExp(`(?<![A-Za-z0-9_])${FAMILY}_(?![A-Za-z0-9_])`, "gi");

export const OFF_VALUES: ReadonlySet<string> = new Set(["", "off", "false", "0", "no", "disabled"]);
export const isOffValue = (v: string): boolean => OFF_VALUES.has(v.trim().toLowerCase());

export interface Assignment {
  source: string;
  line: number;
  flag: string;
  value: string;
  form: string;
  /** Forekomsten har en form skanneren ikke kan lese som AV (konservativt: feller). */
  unknown?: boolean;
}

export type SourceKind = "compose" | "service-env" | "env-example";

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const NEWLINES = new RegExp(`\\r\\n|\\r|${cp(0x2028)}|${cp(0x2029)}`, "g");
/** CRLF, CR og Unicode-linjeskilletegn blir ett «\n»: `.` og `$` i regulære uttrykk matcher ikke `\r`, så en fil med Windows-linjeskift ellers ville gitt blindsoner (reviewerens CRLF-funn). */
export const normalizeNewlines = (text: string): string => text.replace(NEWLINES, "\n");

const isWs = (c: string | undefined): boolean => c === " " || c === "\t";
const skipWs = (t: string, i: number): number => {
  let k = i;
  while (k < t.length && isWs(t[k])) k += 1;
  return k;
};
const skipWsNl = (t: string, i: number): number => {
  let k = i;
  while (k < t.length && (isWs(t[k]) || t[k] === "\n")) k += 1;
  return k;
};
const lineEnd = (t: string, i: number): number => {
  const e = t.indexOf("\n", i);
  return e < 0 ? t.length : e;
};

/**
 * YAML-kommentarer (`#` først på linja eller etter mellomrom, utenfor anførselstegn) blir til mellomrom; tegnposisjoner og linjeskift bevares. Anførselstegn følges på tvers av linjer (en flerlinjet streng kan
 * inneholde linjer som ser ut som kommentarer), og innholdet i blokk-skalarer (`|` og `>`) røres ikke (der er `#` vanlig tekst).
 */
export function blankYamlComments(text: string): string {
  const out = text.split("");
  const n = text.length;
  let quote = "";
  let blockIndent = -1;
  let i = 0;
  while (i < n) {
    const ls = i;
    const le = lineEnd(text, ls);
    if (quote === "" && blockIndent >= 0) {
      const line = text.slice(ls, le);
      const indent = line.length - line.trimStart().length;
      if (line.trim() === "" || indent > blockIndent) {
        i = le + 1;
        continue;
      }
      blockIndent = -1;
    }
    let j = ls;
    let prev = "";
    while (j < le) {
      const ch = text[j] as string;
      if (quote === '"') {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === '"') quote = "";
        j += 1;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") {
          if (text[j + 1] === "'") {
            j += 2;
            continue;
          }
          quote = "";
        }
        j += 1;
        continue;
      }
      if (ch === "#" && (j === ls || isWs(text[j - 1]))) {
        for (let k = j; k < le; k += 1) out[k] = " ";
        break;
      }
      if ((ch === '"' || ch === "'") && (prev === "" || ":-,[{=(".includes(prev))) {
        quote = ch;
        prev = ch;
        j += 1;
        continue;
      }
      if (!isWs(ch)) prev = ch;
      j += 1;
    }
    if (quote === "") {
      const code = out.slice(ls, le).join("").trimEnd();
      if (/(?::|-)[ \t]+[|>][1-9+-]*$/.test(code)) blockIndent = text.slice(ls, le).length - text.slice(ls, le).trimStart().length;
    }
    i = le + 1;
  }
  return out.join("");
}

/** JS-kommentarer (`//` og blokkommentarer) blir til mellomrom; strenger (', ", `) følges slik at `//` i en URL-streng ikke teller som kommentar. */
export function blankJsComments(text: string): string {
  const out = text.split("");
  const n = text.length;
  let quote = "";
  let i = 0;
  while (i < n) {
    const ch = text[i] as string;
    if (quote !== "") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote || (ch === "\n" && quote !== "`")) quote = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const stop = close < 0 ? n : close + 2;
      for (let k = i; k < stop; k += 1) if (text[k] !== "\n") out[k] = " ";
      i = stop;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

/** `.env.example` kopieres til `.env`: en kommentarlinje som BEGYNNER med en tilordning (`# FLAG=true`) regnes som en tilordning; prosa-kommentarer fjernes. Linjetallet bevares. */
function prepEnvExample(text: string): { text: string; commented: Set<number> } {
  const commented = new Set<number>();
  const lines = text.split("\n").map((raw, idx) => {
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith("#")) return raw;
    const body = trimmed.replace(/^#+[ \t]*/, "");
    if (/^(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/.test(body)) {
      commented.add(idx + 1);
      return " ".repeat(raw.length - body.length) + body;
    }
    return "";
  });
  return { text: lines.join("\n"), commented };
}

interface Interp {
  type: "ref" | "default" | "alt" | "required" | "bad";
  value: string;
  end: number;
  name: string;
}
/** `${NAVN}`, `${NAVN:-x}`, `${NAVN-x}`, `${NAVN:=x}`, `${NAVN=x}`, `${NAVN:+x}`, `${NAVN+x}`, `${NAVN:?x}`, `${NAVN?x}` fra posisjonen til `$`. Klammer i standardverdien telles (nøstede interpolasjoner). */
function parseInterpolation(t: string, at: number): Interp {
  const bad = (name = ""): Interp => ({ type: "bad", value: "", end: at + 2, name });
  if (t[at] !== "$" || t[at + 1] !== "{") return bad();
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(t.slice(at + 2, at + 2 + 120));
  if (m === null) return bad();
  const name = m[0];
  let p = at + 2 + name.length;
  if (t[p] === "}") return { type: "ref", value: "", end: p + 1, name };
  const ops: Array<[string, Interp["type"]]> = [[":-", "default"], [":=", "default"], [":+", "alt"], [":?", "required"], ["-", "default"], ["=", "default"], ["+", "alt"], ["?", "required"]];
  const found = ops.find(([op]) => t.startsWith(op, p));
  if (found === undefined) return bad(name);
  p += found[0].length;
  const from = p;
  let depth = 1;
  while (p < t.length && depth > 0) {
    if (t[p] === "{") depth += 1;
    else if (t[p] === "}") depth -= 1;
    if (depth > 0) p += 1;
  }
  if (depth !== 0) return bad(name);
  return { type: found[1], value: t.slice(from, p), end: p + 1, name };
}

interface Scalar {
  value: string;
  end: number;
  quoted: boolean;
}
/** Er posisjonen inne i en ÅPEN flow-konstruksjon (`{` eller `[`) som begynte på samme linje? (Flerlinjede flow-konstruksjoner leses som blokk, som er det konservative.) */
function inFlow(t: string, at: number): boolean {
  const ls = t.lastIndexOf("\n", at - 1) + 1;
  let depth = 0;
  let quote = "";
  for (let k = ls; k < at; k += 1) {
    const ch = t[k] as string;
    if (quote !== "") {
      if (ch === "\\") k += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return depth > 0;
}

/** Leser ÉN enkel verdi: en anførselsstreng på samme linje (backtick uten `${`), eller en ukvotert verdi. Alt annet (blokk-skalar, anker, alias, tagg, nøstet samling, uttrykk) gir null = «kan ikke leses». */
function parseScalar(kind: SourceKind, t: string, at: number, flow: boolean): Scalar | null {
  const c = t[at];
  if (c === undefined) return kind === "service-env" ? null : { value: "", end: at, quoted: false };
  if (c === '"' || c === "'" || c === "`") {
    let j = at + 1;
    while (j < t.length) {
      const ch = t[j] as string;
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "\n" && c !== "`") return null;
      if (ch === c) break;
      j += 1;
    }
    if (j >= t.length) return null;
    const inner = t.slice(at + 1, j);
    if (c === "`" && inner.includes("${")) return null;
    // JS: en streng som fortsetter i et uttrykk (`"off" + x`, `"0" || y`) er ikke en enkel verdi
    if (kind === "service-env") {
      const after = t[skipWs(t, j + 1)];
      if (after !== undefined && !",}]);\n".includes(after)) return null;
    }
    return { value: inner, end: j + 1, quoted: true };
  }
  if ("|>&*!{[(%@".includes(c)) return null;
  if (kind === "service-env") {
    const m = /^(?:true|false|null|undefined|NaN|[+-]?[0-9][0-9._]*)(?![A-Za-z0-9_$.])/.exec(t.slice(at, at + 40));
    if (m === null) return null;
    const after = t[skipWs(t, at + m[0].length)];
    if (after !== undefined && !",}]);\n".includes(after)) return null;
    return { value: m[0], end: at + m[0].length, quoted: false };
  }
  const e = lineEnd(t, at);
  let raw = t.slice(at, e);
  if (kind === "env-example") raw = raw.replace(/[ \t]+#.*$/, "");
  else if (flow) {
    const stop = raw.search(/[,}\]]/);
    if (stop >= 0) raw = raw.slice(0, stop);
  }
  return { value: raw.trim(), end: at + raw.length, quoted: false };
}

interface Found {
  items: Array<{ value: string; form: string; unknown?: boolean }>;
  coverTo: number;
}

/** Tolker en verdi-tekst som skal være flaggets verdi: en ren interpolasjon av SAMME flagg gir standardverdien (tom uten standard); alt som refererer til en annen variabel eller er sammensatt er ukjent. */
function interpretValue(s: string, flag: string): { value: string; unknown: boolean; form: string } {
  if (!s.includes("$")) return { value: s, unknown: false, form: "bokstavelig verdi" };
  if (s.trim().toLowerCase() === `$${flag}`.toLowerCase()) return { value: "", unknown: false, form: "referanse uten standardverdi" };
  const p = parseInterpolation(s, s.indexOf("${"));
  const whole = s.startsWith("${") && p.type !== "bad" && p.end === s.length && p.name.toLowerCase() === flag.toLowerCase();
  if (!whole) return { value: "?", unknown: true, form: "verdien er sammensatt eller peker på en annen variabel" };
  if (p.type === "default") return p.value.includes("$") || p.value.includes("`") ? { value: "?", unknown: true, form: "interpolasjon med sammensatt standardverdi" } : { value: p.value, unknown: false, form: "interpolasjon" };
  return { value: "", unknown: false, form: "interpolasjon uten standardverdi" };
}

/**
 * `["NAVN", verdi]` og `hent("NAVN", standard)` i service-env (CI0-tillegg; JX0 leser begge som et rent navn): en liste med NØYAKTIG to elementer der det første er flaggnavnet er en navn-verdi-tuple, og i et kall er andre argument standardverdien.
 * Verdien er en enkel verdi eller et uttrykk som ikke kan leses (funn). En liste med flere elementer er en navneliste (slike lister er vanlige og har dusinvis av navn). Null = ikke en av formene.
 */
function pairValue(t: string, nameStart: number, comma: number): Found | null {
  let b = nameStart - 2;
  while (b >= 0 && (isWs(t[b]) || t[b] === "\n")) b -= 1;
  const opener = t[b];
  if (opener !== "[" && opener !== "(") return null;
  const second = skipWsNl(t, comma + 1);
  let p = second;
  let depth = 0;
  let quote = "";
  while (p < t.length) {
    const ch = t[p] as string;
    if (quote !== "") {
      if (ch === "\\") {
        p += 2;
        continue;
      }
      if (ch === quote) quote = "";
      p += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (ch === "," && depth === 0) break;
    p += 1;
  }
  const stop = t[p];
  // En liste har nøyaktig to elementer (ellers er det en navneliste); et kall kan ha flere argumenter (andre argument er standardverdien).
  if (opener === "[" ? stop !== "]" : stop !== ")" && stop !== ",") return null;
  if (t.slice(second, p).trim() === "") return null;
  const form = opener === "[" ? "to-elements-liste" : "kall med standardverdi";
  const sc = parseScalar("service-env", t, second, false);
  if (sc !== null && t[skipWs(t, sc.end)] === stop) return { items: [{ value: sc.value, form }], coverTo: sc.end };
  return { items: [{ value: "?", form: `${form} med et uttrykk som verdi`, unknown: true }], coverTo: p };
}

/** Klassifiserer ÉN forekomst av flaggnavnet (posisjon `start`). Tom `items` = trygg (rent navn eller referanse uten standardverdi). */
function classify(kind: SourceKind, t: string, start: number, flag: string): Found {
  const end = start + flag.length;
  const bad = (form: string, to: number = end): Found => ({ items: [{ value: "?", form, unknown: true }], coverTo: to });
  const safe = (to: number = end): Found => ({ items: [], coverTo: to });
  const withValue = (raw: string, to: number): Found => {
    const v = interpretValue(raw, flag);
    return v.unknown ? bad(v.form, to) : { items: [{ value: v.value, form: v.form }], coverTo: to };
  };
  // ${FLAGG...}: interpolasjon av flagget selv
  if (t.slice(start - 2, start) === "${") {
    const p = parseInterpolation(t, start - 2);
    if (p.type === "bad") return bad("interpolasjon som ikke kan leses", p.end);
    if (p.type === "default") {
      if (p.value.includes("$") || p.value.includes("`")) return bad("interpolasjon med sammensatt standardverdi", p.end);
      return { items: [{ value: p.value, form: "interpolasjon" }], coverTo: p.end };
    }
    return safe(p.end);
  }
  if (t[start - 1] === "$") return safe();
  // navnet kan stå i anførselstegn og/eller som nøkkel i klammer: "FLAGG", ["FLAGG"], env["FLAGG"], get("FLAGG")
  const before = t[start - 1];
  const q = before === '"' || before === "'" || before === "`" ? before : "";
  let j = end;
  if (q !== "" && t[j] === q) j += 1;
  let k = skipWs(t, j);
  while ((t[k] === "]" || t[k] === ")") && q !== "") k = skipWs(t, k + 1);
  const c = t[k];
  const c2 = t.slice(k, k + 2);
  const c3 = t.slice(k, k + 3);
  // sammenligninger (JS): `=== "x"` er et eksplisitt påslag (trygt når verdien ikke er AV), alt annet er PÅ som standard eller tvetydig
  if (c3 === "===" || c3 === "!==" || c2 === "==" || c2 === "!=") {
    const op = c3 === "===" || c3 === "!==" ? c3 : c2;
    const v = parseScalar("service-env", t, skipWs(t, k + op.length), false);
    if (op.startsWith("!")) return bad(`sammenligning (${op}) er PÅ som standard`, v?.end ?? k + op.length);
    if (v === null) return bad("sammenligning med et uttrykk", k + op.length);
    return isOffValue(v.value) ? bad(`sammenligning (${op}) med en AV-verdi er tvetydig`, v.end) : safe(v.end);
  }
  // standardverdi i kode (JS): FLAGG ?? "x", FLAGG || "x", FLAGG ??= "x", FLAGG ||= "x"
  if (c2 === "??" || c2 === "||") {
    const opLen = t[k + 2] === "=" ? 3 : 2;
    const v = parseScalar("service-env", t, skipWs(t, k + opLen), false);
    if (v === null) return bad("standardverdi som er et uttrykk", k + opLen);
    return { items: [{ value: v.value, form: "standardverdi i kode" }], coverTo: v.end };
  }
  // nøkkel: verdi (YAML-mapping, JS-objekt, flow-mapping, beregnet nøkkel)
  if (c === ":" && t[k + 1] !== ":") {
    let v = skipWs(t, k + 1);
    let multiline = false;
    if (v >= t.length || t[v] === "\n") {
      v = skipWsNl(t, v);
      multiline = true;
    }
    if (v >= t.length) return bad("nøkkelen har ingen verdi", k + 1);
    if (multiline && kind !== "service-env") {
      // `FLAGG:` etterfulgt av en ny linje: verdien er neste skalar; er neste linje selv en nøkkel eller et listeelement, er verdien null eller en nøstet samling (kan ikke leses)
      if (t[v] === "-" && (t[v + 1] === " " || t[v + 1] === "\n")) return bad("nøkkelen har ingen verdi på samme linje (listeelement)", v);
      if (/^(?:"[^"\n]*"|'[^'\n]*'|[^\s"'#,{}[\]][^:\n]*?)[ \t]*:(?:[ \t]|$)/.test(t.slice(v, lineEnd(t, v)))) return bad("nøkkelen har ingen verdi på samme linje (neste linje er en ny nøkkel)", v);
    }
    const sc = parseScalar(kind, t, v, inFlow(t, start));
    if (sc === null) return bad("verdien er ikke en enkel verdi (blokk-skalar, anker, alias, nøstet samling eller uttrykk)", Math.min(lineEnd(t, v), t.length));
    return withValue(sc.value, sc.end);
  }
  // NAVN=verdi (liste-element, .env-linje, JS-tilordning), også inne i en streng: "NAVN=verdi". Står navnet i en LUKKET streng (`e["NAVN"] = "1"`) er det en vanlig tilordning, ikke en streng som inneholder `NAVN=verdi` (CI0-rettelse av JX0-kopien: der ble verdien lest som tom).
  if (c === "=" && t[k + 1] !== "=" && t[k + 1] !== ">") {
    const v = k + 1;
    if (q !== "" && t[end] !== q) {
      let e = v;
      while (e < t.length && t[e] !== q && t[e] !== "\n") e += t[e] === "\\" ? 2 : 1;
      if (t[e] !== q) return bad("tilordning i en anførselsstreng som ikke kan leses", e);
      return withValue(t.slice(v, e), e + 1);
    }
    const sc = parseScalar(kind, t, skipWs(t, v), inFlow(t, start));
    if (sc === null) return bad("verdien er ikke en enkel verdi (blokk-skalar, anker, alias, nøstet samling eller uttrykk)", lineEnd(t, v));
    return withValue(sc.value, sc.end);
  }
  // `["NAVN", verdi]` og `hent("NAVN", standard)` (JS): en navn-verdi-tuple eller et kall med standardverdi (CI0-tillegg)
  if (kind === "service-env" && q !== "" && c === ",") {
    const pair = pairValue(t, start, k);
    if (pair !== null) return pair;
  }
  // rent navn uten verdi: liste-element (`- NAVN`), `[NAVN, ANNET]`, navneliste i JS, argument
  if (c === undefined || c === "\n" || c === "," || c === ")" || c === "]" || c === "}" || c === ";") return safe(k);
  return bad("forekomsten har en form skanneren ikke kan lese som AV");
}

/** Teksten slik skanneren leser den: linjeskift normalisert, kommentarer blanket (compose, service-env), eller kommenterte tilordninger gjort til tilordninger (`.env.example`). */
function prepared(kind: SourceKind, rawText: string): { text: string; commented: Set<number> } {
  const normalized = normalizeNewlines(rawText);
  if (kind === "compose") return { text: blankYamlComments(normalized), commented: new Set() };
  if (kind === "service-env") return { text: blankJsComments(normalized), commented: new Set() };
  return prepEnvExample(normalized);
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

function scanPrepared(kind: SourceKind, source: string, text: string, commented: Set<number>, flags: Iterable<string>): Assignment[] {
  const out: Assignment[] = [];
  for (const flag of flags) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRe(flag)}(?![A-Za-z0-9_])`, "gi");
    let coveredTo = -1;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      if (start < coveredTo) continue;
      const found = classify(kind, text, start, flag);
      coveredTo = Math.max(coveredTo, found.coverTo);
      const line = lineAt(text, start);
      for (const it of found.items) {
        const form = kind === "env-example" && commented.has(line) ? "kommentert eksempel" : kind === "env-example" && it.form === "bokstavelig verdi" ? "tilordning" : it.form;
        out.push({ source, line, flag, value: it.value, form, ...(it.unknown === true ? { unknown: true } : {}) });
      }
    }
  }
  return out;
}

export interface SourceFile {
  label: string;
  kind: SourceKind;
  text: string;
}

/** Alle forekomster av de GITTE flaggnavnene (en liste, som JX0): brukes til positive kontroller på de virkelige filene (parserne leser faktisk filene). */
export function flagAssignments(source: SourceFile, flags: Iterable<string>): Assignment[] {
  const p = prepared(source.kind, source.text);
  return scanPrepared(source.kind, source.label, p.text, p.commented, flags);
}

/** Flaggnavnene (store bokstaver, unike, sortert) som står i kilden utenfor kommentarer: de tre prefiksene fulgt av et navn. */
export function discoverLearningFlags(source: SourceFile): string[] {
  const p = prepared(source.kind, source.text);
  return [...new Set([...p.text.matchAll(DISCOVER_NAME)].map((m) => m[0].toUpperCase()))].sort();
}

/** ALLE læringsflagg-forekomster i en kilde, klassifisert (verdi, form, ukjent), pluss et funn for hvert prefiks uten navn (dynamisk bygget flaggnavn). */
export function learningFlagAssignments(source: SourceFile): Assignment[] {
  const p = prepared(source.kind, source.text);
  const names = [...new Set([...p.text.matchAll(DISCOVER_NAME)].map((m) => m[0].toUpperCase()))].sort();
  const out = scanPrepared(source.kind, source.label, p.text, p.commented, names);
  for (const m of p.text.matchAll(DISCOVER_PREFIX_ONLY)) {
    out.push({ source: source.label, line: lineAt(p.text, m.index ?? 0), flag: m[0], value: "?", form: "flaggnavnet bygges dynamisk (prefiks uten navn)", unknown: true });
  }
  return out.sort((a, b) => a.line - b.line || a.flag.localeCompare(b.flag));
}

export function onViolations(assignments: readonly Assignment[]): string[] {
  const out: string[] = [];
  for (const a of assignments) {
    if (a.unknown === true) out.push(`${a.source}:${a.line}: ${a.flag} forekommer i en form vakten ikke kan lese som AV (${a.form}); skriv det som en enkel tilordning med standardverdi AV (tom, off, false, 0, no eller disabled)`);
    else if (!isOffValue(a.value)) out.push(`${a.source}:${a.line}: ${a.flag} har standardverdien «${a.value}» (${a.form}); læringsflagg skal stå AV (tom, off, false, 0, no eller disabled)`);
  }
  return out;
}

/** Funnene (melding per forekomst) i alle kildene. Tom liste = ingen læringsflagg står PÅ eller i en form som ikke kan leses. */
export function learningFlagViolations(sources: readonly SourceFile[]): string[] {
  return sources.flatMap((s) => onViolations(learningFlagAssignments(s)));
}

/** Navn på compose-filer: `docker-compose*.yml|yaml` og `compose*.yml|yaml` (docker compose leser begge). */
export const COMPOSE_FILE_RE = /^(?:docker-)?compose.*\.ya?ml$/;

/** Alle kilder som kan gi et flagg en standardverdi: compose-filene under infra/, `infra/local/service-env.mjs` og `.env.example`. */
export function loadFlagSources(root: string): SourceFile[] {
  const out: SourceFile[] = [];
  const stack = [join(root, "infra")];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      const abs = join(d, n);
      if (statSync(abs).isDirectory()) stack.push(abs);
      else if (COMPOSE_FILE_RE.test(n)) out.push({ label: relative(root, abs).split("\\").join("/"), kind: "compose", text: readFileSync(abs, "utf8") });
    }
  }
  const svc = join(root, "infra/local/service-env.mjs");
  if (existsSync(svc)) out.push({ label: "infra/local/service-env.mjs", kind: "service-env", text: readFileSync(svc, "utf8") });
  const envExample = join(root, ".env.example");
  if (existsSync(envExample)) out.push({ label: ".env.example", kind: "env-example", text: readFileSync(envExample, "utf8") });
  return out;
}

// ------------------------------------------------------------------ ERKLÆRTE læringsflagg (en bygget pakke)

/**
 * Læringsflaggene en BYGGET pakke har erklært (WP-CI1a: `JARVIS_CI_EXPERIENCE`, AV som standard; eieren slår det på selv). Hver erklæring har de KANONISKE linjene per kilde, i rekkefølge; enhver annen forekomst av navnet (en ny linje,
 * en eksplisitt nøkkel, en annen compose-fil, en annen verdi) er et funn selv om verdien skulle leses som AV. Alle andre læringsnavn er fortsatt forbudt i kildene (`discoverLearningFlags` skal gi nøyaktig de erklærte).
 */
export const DECLARED_LEARNING_FLAGS: readonly { flag: string; lines: Readonly<Record<string, readonly string[]>> }[] = Object.freeze([
  {
    flag: "JARVIS_CI_EXPERIENCE",
    // To tjenester får flagget: `migrate` (eier-CLI-en) og `api`; rekkefølgen er filens.
    lines: {
      "infra/local/docker-compose.yml": ['      JARVIS_CI_EXPERIENCE: "${JARVIS_CI_EXPERIENCE:-}"', '      JARVIS_CI_EXPERIENCE: "${JARVIS_CI_EXPERIENCE:-}"'],
      "infra/local/service-env.mjs": ['    "JARVIS_CI_EXPERIENCE",', '    "JARVIS_CI_EXPERIENCE",'],
      ".env.example": ["# JARVIS_CI_EXPERIENCE=off"]
    }
  }
]);

/** De erklærte flaggnavnene kilden skal ha (tom for alle andre kilder, for eksempel de øvrige compose-filene). */
export const declaredFlagsIn = (label: string): string[] => DECLARED_LEARNING_FLAGS.filter((d) => d.lines[label] !== undefined).map((d) => d.flag).sort();

/** Linjene (råteksten, uten avsluttende mellomrom) som nevner navnet utenfor kommentarer (uavhengig av store/små bokstaver). */
function linesNaming(source: SourceFile, flag: string): string[] {
  const raw = normalizeNewlines(source.text).split("\n");
  return prepared(source.kind, source.text).text.split("\n").flatMap((line, i) => (line.toUpperCase().includes(flag) ? [(raw[i] ?? "").trimEnd()] : []));
}

/** Funnene for de erklærte flaggene: navnet står nøyaktig som erklært (og ingen andre steder), og compose-filene har ingen escape-sekvenser som kunne skjule et navn. Tom liste = i orden. */
export function declaredFlagLineViolations(sources: readonly SourceFile[]): string[] {
  const out: string[] = [];
  for (const source of sources) {
    for (const declared of DECLARED_LEARNING_FLAGS) {
      const want = declared.lines[source.label] ?? [];
      const got = linesNaming(source, declared.flag);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        out.push(`${source.label}: ${declared.flag} skal ${want.length === 0 ? "ikke stå her" : `stå nøyaktig ${want.length} gang(er) på de kanoniske linjene`}, fant: ${got.join(" | ").slice(0, 200) || "ingen linje"}`);
      }
    }
    if (source.kind === "compose" && /\\[xuU]/.test(source.text)) out.push(`${source.label}: escape-sekvenser (\\x, \\u, \\U) i compose kan skjule et flaggnavn`);
  }
  return out;
}

// ------------------------------------------------------------------ EVALUERT lag (service-env.mjs som DATA)

const ON_VALUE = (value: unknown): boolean => {
  if (value === undefined || value === null || value === false || value === 0) return false;
  return !isOffValue(String(value));
};

/**
 * Leser `service-env.mjs`-modulens EKSPORTERTE DATA (ikke teksten): hver nøkkel i et objekt som er et læringsflagg må ha en AV-verdi, hver `NAVN=verdi`-streng og hver to-elements-liste `[NAVN, verdi]` likeså, og et navn uten verdi (pass-through) er trygt.
 * Fanger det tekstskanneren ikke ser fordi navnet eller verdien er BEREGNET (sammensatt nøkkel, mal-streng, spredning): resultatet er allerede evaluert. En eksport som ikke er data (funksjon) er ikke lest; selve filen er ren data i dag, og en funksjon feller `service_env_function`.
 */
export function evaluatedServiceEnvViolations(moduleExports: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  const isFlag = (name: unknown): name is string => typeof name === "string" && LEARNING_FLAG_NAME_ANY_CASE.test(name.trim());
  const walk = (value: unknown, path: string, depth: number): void => {
    if (depth > 8) {
      out.push(`${path}: nesting dypere enn 8 nivåer kan ikke leses`);
      return;
    }
    if (typeof value === "function") {
      out.push(`${path}: service_env_function: en funksjon i service-env.mjs kan ikke leses som data`);
      return;
    }
    if (Array.isArray(value)) {
      // En liste med NØYAKTIG to elementer der det første er et læringsflagg er en navn-verdi-tuple (som tekstlaget): det andre elementet må være AV.
      if (value.length === 2 && isFlag(value[0])) {
        if (typeof value[1] === "object" && value[1] !== null) out.push(`${path}: ${String(value[0])} har en samling som verdi (to-elements-liste)`);
        else if (ON_VALUE(value[1])) out.push(`${path}: ${String(value[0])} har verdien «${String(value[1])}» (to-elements-liste)`);
      }
      value.forEach((item, index) => {
        if (typeof item === "string") {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=([\s\S]*)$/.exec(item);
          if (m !== null && isFlag(m[1]) && ON_VALUE(m[2])) out.push(`${path}[${index}]: ${m[1]} har verdien «${(m[2] as string).trim()}» (NAVN=verdi)`);
        } else walk(item, `${path}[${index}]`, depth + 1);
      });
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (!isFlag(key)) walk(child, `${path}.${key}`, depth + 1);
        else if (typeof child === "function") out.push(`${path}.${key}: en funksjon som verdi kan ikke leses som AV`);
        else if (child !== null && typeof child === "object") out.push(`${path}.${key}: en samling som verdi kan ikke leses som AV`);
        else if (ON_VALUE(child)) out.push(`${path}.${key}: har verdien «${String(child)}»`);
      }
    }
  };
  for (const [name, value] of Object.entries(moduleExports)) walk(value, name, 0);
  return out;
}
