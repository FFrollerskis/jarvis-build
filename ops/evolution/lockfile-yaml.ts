// WP-OPS2b (B4): streng leser for den delmengden av YAML som pnpm 9.x/10.x skriver i `pnpm-lock.yaml`. HELE dokumentet leses, og alt som ikke er i delmengden kaster `SupplyFilesError` (aldri en delvis lesning):
// kommentarer, tabulatorer, kontrolltegn, ensom CR, U+2028/U+2029/U+0085, BOM midt i filen, flere dokumenter, ankre/alias/tagger, foldede blokker (`>`), merge-nøkler, dupliserte nøkler, uventet innrykk og
// ukvoterte verdier som YAML ville tolket som noe annet enn tekst (dato, desimaltall osv.). Målet, holdt ved en engangs differensialkjøring mot pnpm sin egen YAML-leser: lykkes denne leseren, er treet likt.
//
// Ingen avhengigheter og ingen kjøring av pnpm.

export class SupplyFilesError extends Error {}

export type LockNode = string | number | boolean | null | LockNode[] | Map<string, LockNode>;

/** pnpm skriver to mellomroms innrykk. */
const INDENT = 2;
const MAX_DEPTH = 24;
/** Aldri lov (CR i CRLF er fjernet før kontrollen): kontrolltegn (C0 inkl. TAB og ensom CR, DEL, C1 inkl. NEL), linje-/avsnittsskilletegn, BOM, ikke-tegn og løse surrogater. */
const FORBIDDEN_CHAR = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\uFEFF\uFFFE\uFFFF]/u;
/** Tegn en ukvotert skalar aldri begynner med (pnpm kvoterer slike). */
const INDICATOR_START = /^[-?:,[\]{}#&*!|>'"%@` ]/;
const FLOW_INDICATOR = /[,[\]{}]/;
/** Ukvoterte former YAML leser som noe annet enn tekst (utover `true`, `false`, `null`, `~` og vanlige heltall, som leses slik). */
const OTHER_IMPLICIT: readonly RegExp[] = [
  /^(?:Null|NULL|True|TRUE|False|FALSE|<<)$/,
  /^[-+]?(?:0b[01_]+|0o[0-7_]+|0x[0-9a-fA-F_]+|[0-9][0-9_]*)$/,
  /^[-+]?[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?$/,
  /^\.[0-9_]+(?:[eE][-+]?[0-9]+)?$/,
  /^[-+]?\.(?:inf|Inf|INF)$/,
  /^\.(?:nan|NaN|NAN)$/,
  /^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|[ ]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ ]*(?:Z|[-+]\d\d?(?::\d\d)?))?)?$/
];
const ESCAPES: Readonly<Record<string, string>> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029"
};
const HEX_LENGTH: Readonly<Record<string, number>> = { x: 2, u: 4, U: 8 };

interface Token { value: string; end: number }

/** `'...'` fra posisjon `from` (som peker på anførselstegnet); null hvis den ikke avsluttes. */
function readSingle(s: string, from: number): Token | null {
  let out = "";
  for (let i = from + 1; i < s.length; i++) {
    if (s[i] === "'") {
      if (s[i + 1] !== "'") return { value: out, end: i + 1 };
      i++;
    }
    out += s[i] as string;
  }
  return null;
}

/** `"..."` med YAML-escapes; null hvis den ikke avsluttes eller har en ukjent escape. */
function readDouble(s: string, from: number): Token | null {
  let out = "";
  for (let i = from + 1; i < s.length; i++) {
    const c = s[i] as string;
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== "\\") { out += c; continue; }
    const next = s[++i] ?? "";
    const hexLength = HEX_LENGTH[next];
    if (hexLength !== undefined) {
      const hex = s.slice(i + 1, i + 1 + hexLength);
      if (hex.length !== hexLength || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      const point = Number.parseInt(hex, 16);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return null;
      out += String.fromCodePoint(point);
      i += hexLength;
    } else {
      const escaped = ESCAPES[next];
      if (escaped === undefined) return null;
      out += escaped;
    }
  }
  return null;
}

const isQuote = (c: string | undefined): boolean => c === "'" || c === '"';
const readQuoted = (s: string, from: number): Token | null => (s[from] === "'" ? readSingle(s, from) : readDouble(s, from));

/** Er `s` en lovlig ukvotert skalar (i flow-samlinger er også `,[]{}` forbudt)? */
function isPlain(s: string, flow: boolean): boolean {
  if (s === "" || INDICATOR_START.test(s) || s.endsWith(" ") || s.endsWith(":") || s.includes(": ") || s.includes(" #")) return false;
  return !flow || !FLOW_INDICATOR.test(s);
}

/** Filen som linjer: ett ledende BOM og CRLF godtas; alle andre forbudte tegn kaster. */
function toLines(text: string): string[] {
  const parts = (text.startsWith("\uFEFF") ? text.slice(1) : text).split("\n");
  const last = parts.length - 1;
  const lines = parts.map((part, index) => (index < last && part.endsWith("\r") ? part.slice(0, -1) : part));
  if (lines[last] === "") lines.pop();
  lines.forEach((line, index) => {
    const bad = FORBIDDEN_CHAR.exec(line);
    if (bad) throw new SupplyFilesError(`pnpm-lock.yaml: ulovlig tegn U+${(bad[0].codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")} (linje ${index + 1})`);
  });
  return lines;
}

interface KeySplit { key: string; quoted: boolean; rest: string | null }

class Reader {
  private i = 0;
  private readonly lines: string[];

  constructor(lines: string[]) {
    this.lines = lines;
  }

  private fail(message: string): never {
    throw new SupplyFilesError(`pnpm-lock.yaml: ${message} (linje ${this.i + 1})`);
  }

  document(): Map<string, LockNode> {
    return this.mapping(0, 0);
  }

  /** Neste linje med innhold (tomme linjer hoppes over); null ved slutten. Linjer med mellomrom til slutt godtas aldri. */
  private peek(): { indent: number; text: string } | null {
    while (this.i < this.lines.length && this.lines[this.i] === "") this.i++;
    const line = this.lines[this.i];
    if (line === undefined) return null;
    if (line.endsWith(" ")) this.fail("mellomrom til slutt på linjen");
    let indent = 0;
    while (line[indent] === " ") indent++;
    return { indent, text: line.slice(indent) };
  }

  /** Verdien til en nøkkel uten verdi på linjen: en blokk med nøyaktig to mellomroms ekstra innrykk. */
  private block(indent: number, depth: number): LockNode {
    const line = this.peek();
    if (line === null || line.indent !== indent) this.fail("tom verdi eller uventet innrykk");
    return line.text.startsWith("- ") ? this.sequence(indent, depth) : this.mapping(indent, depth);
  }

  private mapping(indent: number, depth: number): Map<string, LockNode> {
    if (depth > MAX_DEPTH) this.fail("for dyp nøsting");
    const map = new Map<string, LockNode>();
    for (;;) {
      const line = this.peek();
      if (line === null || line.indent < indent) return map;
      if (line.indent > indent) this.fail("uventet innrykk");
      const [key, value] = this.entry(line.text, indent, depth);
      if (map.has(key)) this.fail(`nøkkelen ${JSON.stringify(key.slice(0, 60))} står to ganger`);
      map.set(key, value);
    }
  }

  private sequence(indent: number, depth: number): LockNode[] {
    if (depth > MAX_DEPTH) this.fail("for dyp nøsting");
    const out: LockNode[] = [];
    for (;;) {
      const line = this.peek();
      if (line === null || line.indent < indent) return out;
      if (line.indent > indent || !line.text.startsWith("- ")) this.fail("uventet linje i en liste");
      out.push(this.compact(line.text.slice(2), indent + INDENT, indent, depth));
    }
  }

  /** `nøkkel: verdi`, `nøkkel:` eller den eksplisitte formen `? nøkkel` / `: verdi` (nøkler over 1024 tegn). */
  private entry(text: string, indent: number, depth: number): [string, LockNode] {
    if (text.startsWith("? ")) {
      if (indent === 0) this.fail("eksplisitt nøkkel på toppnivå");
      const key = this.explicitKey(text.slice(2));
      this.i++;
      const next = this.lines[this.i];
      const marker = `${" ".repeat(indent)}:`;
      if (next === marker) {
        this.i++;
        return [key, this.block(indent + INDENT, depth + 1)];
      }
      if (next === undefined || !next.startsWith(`${marker} `) || next.endsWith(" ")) this.fail("eksplisitt nøkkel uten verdi");
      return [key, this.compact(next.slice(indent + INDENT), indent + INDENT, indent, depth)];
    }
    const split = this.splitKey(text);
    if (split === null) this.fail("uventet linje");
    if (indent === 0 && split.quoted) this.fail("sitert toppnøkkel");
    if (split.rest === null) {
      this.i++;
      return [split.key, this.block(indent + INDENT, depth + 1)];
    }
    return [split.key, this.inline(split.rest, indent, depth)];
  }

  private explicitKey(text: string): string {
    if (isQuote(text[0])) {
      const token = readQuoted(text, 0);
      if (token === null || token.end !== text.length) this.fail("ugyldig sitert nøkkel");
      this.checkKey(token.value, true);
      return token.value;
    }
    if (!isPlain(text, false)) this.fail("ugyldig nøkkel");
    this.checkKey(text, false);
    return text;
  }

  /** Deler en linje i nøkkel og verdi; null hvis den ikke er en `nøkkel: verdi`-linje. */
  private splitKey(text: string): KeySplit | null {
    let key: string;
    let end: number;
    const quoted = isQuote(text[0]);
    if (quoted) {
      const token = readQuoted(text, 0);
      if (token === null) this.fail("ulukket eller ugyldig sitert tekst");
      key = token.value;
      end = token.end;
      if (text[end] !== ":" || (end + 1 < text.length && text[end + 1] !== " ")) return null;
    } else {
      const separator = /:(?: |$)/.exec(text);
      if (separator === null) return null;
      end = separator.index;
      key = text.slice(0, end);
      if (!isPlain(key, false)) return null;
    }
    const rest = end + 1 === text.length ? null : text.slice(end + 2);
    if (rest !== null && rest.startsWith(" ")) this.fail("uventet mellomrom etter «:»");
    this.checkKey(key, quoted);
    return { key, quoted, rest };
  }

  private checkKey(key: string, quoted: boolean): void {
    if (key === "<<" || key === "__proto__") this.fail("ulovlig nøkkel");
    if (!quoted && this.resolve(key) !== key) this.fail("ukvotert nøkkel som ikke er tekst");
  }

  /** Verdien til en ukvotert skalar, slik YAML leser den. */
  private resolve(raw: string): LockNode {
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null" || raw === "~") return null;
    if (/^(?:0|[1-9][0-9]{0,14})$/.test(raw)) return Number(raw);
    // et tall som slutter på `_` er tekst også for YAML
    if (!raw.endsWith("_") && OTHER_IMPLICIT.some((r) => r.test(raw))) this.fail("tvetydig ukvotert verdi");
    return raw;
  }

  /** Resten etter `- ` eller `: `: første linje i en kompakt mapping (kolonne `column`) eller en verdi på linjen. */
  private compact(rest: string, column: number, base: number, depth: number): LockNode {
    if (rest.startsWith(" ") || rest === "-" || rest.startsWith("- ") || rest.startsWith("? ")) this.fail("uventet form");
    if (this.splitKey(rest) !== null) {
      this.lines[this.i] = `${" ".repeat(column)}${rest}`;
      return this.mapping(column, depth + 1);
    }
    return this.inline(rest, base, depth);
  }

  /** En verdi på samme linje: blokktekst, flow-samling eller skalar. `base` = innrykket blokkinnhold regnes fra. */
  private inline(text: string, base: number, depth: number): LockNode {
    if (text.startsWith("|")) return this.blockScalar(text, base);
    if (text.startsWith("{") || text.startsWith("[")) {
      const flow = this.flow(text, 0, depth + 1);
      if (flow.end !== text.length) this.fail("tekst etter en flow-samling");
      this.i++;
      return flow.value;
    }
    let value: LockNode;
    if (isQuote(text[0])) {
      const token = readQuoted(text, 0);
      if (token === null || token.end !== text.length) this.fail("ugyldig sitert tekst");
      value = token.value;
    } else {
      if (!isPlain(text, false)) this.fail("uventet verdi");
      value = this.resolve(text);
    }
    this.i++;
    return value;
  }

  private flow(s: string, from: number, depth: number): { value: LockNode; end: number } {
    if (depth > MAX_DEPTH) this.fail("for dyp nøsting");
    const isMap = s[from] === "{";
    const close = isMap ? "}" : "]";
    const map = new Map<string, LockNode>();
    const list: LockNode[] = [];
    let i = from + 1;
    if (s[i] === close) return { value: isMap ? map : list, end: i + 1 };
    for (;;) {
      if (isMap) {
        if (s.startsWith("? ", i)) i += 2;
        let key: string;
        const quoted = isQuote(s[i]);
        if (quoted) {
          const token = readQuoted(s, i);
          if (token === null) this.fail("ulukket eller ugyldig sitert tekst");
          key = token.value;
          i = token.end;
        } else {
          const end = s.indexOf(": ", i);
          if (end === -1) this.fail("nøkkel uten verdi i en flow-samling");
          key = s.slice(i, end);
          i = end;
          if (!isPlain(key, true)) this.fail("ugyldig nøkkel i en flow-samling");
        }
        if (s[i] !== ":" || s[i + 1] !== " ") this.fail("forventet «: » i en flow-samling");
        i += 2;
        this.checkKey(key, quoted);
        if (map.has(key)) this.fail(`nøkkelen ${JSON.stringify(key.slice(0, 60))} står to ganger`);
        const value = this.flowValue(s, i, depth);
        map.set(key, value.value);
        i = value.end;
      } else {
        const value = this.flowValue(s, i, depth);
        list.push(value.value);
        i = value.end;
      }
      if (s[i] === close) return { value: isMap ? map : list, end: i + 1 };
      if (s[i] !== "," || s[i + 1] !== " ") this.fail(`forventet «, » eller «${close}»`);
      i += 2;
    }
  }

  private flowValue(s: string, from: number, depth: number): { value: LockNode; end: number } {
    if (s[from] === "{" || s[from] === "[") return this.flow(s, from, depth + 1);
    if (isQuote(s[from])) {
      const token = readQuoted(s, from);
      if (token === null) this.fail("ulukket eller ugyldig sitert tekst");
      return token;
    }
    let end = from;
    while (end < s.length && !",]}".includes(s[end] as string)) end++;
    const raw = s.slice(from, end);
    if (!isPlain(raw, true)) this.fail("ugyldig verdi i en flow-samling");
    return { value: this.resolve(raw), end };
  }

  /** `|`, `|-`, `|+` (evt. med innrykksindikator 2): linjeskift og avsluttende tomme linjer som YAML. */
  private blockScalar(header: string, base: number): string {
    const m = /^\|(?:([1-9])?([-+])?|([-+])([1-9]))$/.exec(header);
    if (m === null) this.fail("ustøttet blokkhode");
    const digit = m[1] ?? m[4];
    const chomp = m[2] ?? m[3] ?? "";
    if (digit !== undefined && Number(digit) !== INDENT) this.fail("ustøttet innrykksindikator");
    const content = base + INDENT;
    this.i++;
    let value = "";
    let started = false;
    let empty = 0;
    for (; this.i < this.lines.length; this.i++) {
      const line = this.lines[this.i] as string;
      let n = 0;
      while (line[n] === " ") n++;
      const spacesOnly = n === line.length;
      if (spacesOnly && n <= content) { empty++; continue; }
      if (!spacesOnly && n < content) break;
      if (!started && digit === undefined && (n !== content || spacesOnly)) this.fail("tvetydig innrykk i en blokk");
      value += "\n".repeat(started ? 1 + empty : empty) + line.slice(content);
      started = true;
      empty = 0;
    }
    if (chomp === "+") value += "\n".repeat(started ? 1 + empty : empty);
    else if (chomp === "" && started) value += "\n";
    return value;
  }
}

/** Hele dokumentet som ett tre (toppnivået er alltid en mapping). */
export function parseLockYaml(text: string): Map<string, LockNode> {
  return new Reader(toLines(text)).document();
}
