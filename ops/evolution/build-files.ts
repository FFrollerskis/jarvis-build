// WP-EV7: byggfilene (Dockerfile, compose, skall-skript, arbeidsflyter, env-filer, package.json, Makefile og systemd-enheter): gjenkjenning, logiske linjer og
// containerbildereferanser. Rene funksjoner uten avhengigheter og uten nettverk; brukes av SBOM-en (`ops/supply/sbom.ts`) og av avhengighetsporten.
// Søket er mønsterbasert. Former det ikke kan tolke sikkert blir funn (`unparsed`), og alle mønstre holder lineær tid også på fiendtlige linjer.
import { posix } from "node:path";

export type BuildFileKind = "dockerfile" | "compose" | "shell" | "workflow" | "env" | "manifest" | "make" | "unit";

const KIND_BY_NAME: readonly (readonly [BuildFileKind, RegExp])[] = [
  ["dockerfile", /^(?:dockerfile|containerfile)(?:[.-].+)?$|\.(?:dockerfile|containerfile)$/],
  ["compose", /^(?:docker-)?compose(?:[.-].*)?\.ya?ml$|\.compose\.ya?ml$/],
  ["shell", /\.(?:sh|bash|ps1|cmd|bat)$/],
  ["env", /^\.env(?:\..+)?$|\.env$/],
  ["manifest", /^package\.json$/],
  ["make", /^(?:gnu)?makefile$|\.mk$/],
  ["unit", /\.(?:service|timer)$/]
];

/** Hva slags byggfil stien er, eller null. Arbeidsflyter: YAML under `.github/`, og forslag/jobbfiler (`*.yml.proposed`, `*.job.yml`). */
export function buildFileKind(path: string): BuildFileKind | null {
  const lower = path.toLowerCase();
  if (lower.split("/").includes("node_modules")) return null;
  const name = posix.basename(lower);
  // `.corepack.env` leses av avhengighetsporten selv (enhver endring krever eieren); en ekstra byggfil-regel ville bare gitt dobbeltfunn.
  if (name === ".corepack.env") return null;
  if ((lower.startsWith(".github/") && /\.ya?ml$/.test(name)) || /\.ya?ml\.proposed$|\.job\.ya?ml$/.test(name)) return "workflow";
  return KIND_BY_NAME.find(([, re]) => re.test(name))?.[0] ?? null;
}

/** Testmapper og fixturer: ikke en del av det som bygges (brukes kun av SBOM-en). */
export const isTestPath = (path: string): boolean => /(?:^|\/)(?:test|tests|fixtures|__fixtures__)\//i.test(path);

export interface LogicalLine {
  /** 1-basert linjenummer der den logiske linjen starter. */
  line: number;
  text: string;
}

const rawLines = (text: string): string[] => text.replace(/^\uFEFF/, "").split(/\r?\n/);

/** Går gjennom en linje fra en gitt anførselstilstand: hvilket tegn er åpent etterpå, og ender den i en skallkommentar (da fortsetter en `\` ingenting)? */
function shellState(line: string, open: string): { quote: string; comment: boolean } {
  let quote = open;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "\\" && quote !== "'") i++;
    else if (quote !== "") quote = c === quote ? "" : quote;
    else if (c === "\"" || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1] as string))) return { quote: "", comment: true };
  }
  return { quote, comment: false };
}

/**
 * Logiske linjer: `\`-fortsettelser slått sammen, tomme linjer og rene `#`-kommentarer hoppet over. I en Dockerfile fortsetter linjen forbi dem;
 * med `shell` avslutter de den (som i skallet), og en `\` i en kommentar fortsetter ikke.
 */
export function logicalLines(text: string, shell = false): LogicalLine[] {
  const out: LogicalLine[] = [];
  let buffer: string | null = null;
  let start = 0;
  let quote = "";
  const flush = (): void => {
    if (buffer !== null) out.push({ line: start, text: buffer });
    buffer = null;
    quote = "";
  };
  for (const [index, raw] of rawLines(text).entries()) {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      if (shell) flush();
      continue;
    }
    if (buffer === null) {
      buffer = "";
      start = index + 1;
    }
    const state = shell ? shellState(trimmed, quote) : null;
    quote = state?.quote ?? "";
    const continued = trimmed.endsWith("\\") && state?.comment !== true;
    buffer += `${buffer === "" ? "" : " "}${trimmed.endsWith("\\") ? trimmed.slice(0, -1).trim() : trimmed}`;
    if (!continued) flush();
  }
  flush();
  return out;
}

export interface ImageRef {
  ref: string;
  line: number;
  /** false når referansen inneholder en variabel (kan ikke avgjøres statisk). */
  resolvable: boolean;
}

const imageRef = (ref: string, line: number): ImageRef => ({ ref, line, resolvable: !ref.includes("$") });

/**
 * Eksterne bilder en Dockerfile henter: `FROM`, `COPY --from=` (også bak `ONBUILD`) og `RUN --mount=...,from=` (byggestadier og `scratch` er ikke bilder).
 * `FROM ${X}` løses opp når `ARG X=…@sha256:…` står før første `FROM` (en standard kan overstyres med `--build-arg`; det ser vi ikke her).
 */
export function dockerImageRefs(text: string): ImageRef[] {
  const out: ImageRef[] = [];
  const stages = new Set<string>();
  const args = new Map<string, string>();
  let started = false;
  const external = (ref: string): boolean => ref !== "scratch" && !stages.has(ref.toLowerCase()) && !/^\d+$/.test(ref);
  for (const { line, text: logical } of logicalLines(text)) {
    const arg = started ? null : /^ARG\s+([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|(\S+))$/i.exec(logical);
    if (arg !== null) args.set(arg[1] as string, (arg[2] ?? arg[3] ?? arg[4]) as string);
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(logical);
    if (from !== null) {
      started = true;
      let ref = from[1] as string;
      const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(ref);
      const fallback = variable === null ? undefined : args.get((variable[1] ?? variable[2]) as string);
      if (fallback !== undefined && !fallback.includes("$") && parseImageRef(fallback).digest !== null) ref = fallback;
      if (external(ref)) out.push(imageRef(ref, line));
      if (from[2] !== undefined) stages.add(from[2].toLowerCase());
      continue;
    }
    const copy = /^(?:ONBUILD\s+)?COPY\s+(?:--\S+\s+)*?--from=([^\s,]+)/i.exec(logical);
    if (copy !== null && external(copy[1] as string)) out.push(imageRef(copy[1] as string, line));
    for (const token of logical.split(/\s+/)) {
      if (!/^--mount=/i.test(token)) continue;
      for (const part of token.slice("--mount=".length).split(",")) if (/^from=./i.test(part) && external(part.slice("from=".length))) out.push(imageRef(part.slice("from=".length), line));
    }
  }
  return out;
}

const unquote = (text: string): string => text.replace(/^(["'])(.*)\1$/, "$2");
/** Et navn ingen utenfra kan levere: uten register og navnerom, og med taggen `local`. Bare et navn (`redis`, `nginx:latest`) kan være et offisielt bilde på Docker Hub, og da henter compose det før det bygger. */
const LOCAL_NAME = /^[a-z0-9][a-z0-9._-]*:local$/;

interface ComposeBlock {
  anchor: string | null;
  merges: string[];
  build: boolean;
  pull: string | null;
  images: { line: number; value: string }[];
}

/** Tjenestene og toppnivåets `x-`-felt, med det de selv sier om bygging. */
function composeBlocks(lines: readonly string[]): ComposeBlock[] {
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const meaningful = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.trim() !== "" && !line.trim().startsWith("#"));
  const blocks: ComposeBlock[] = [];
  let section: "services" | "extension" | "other" = "other";
  let serviceIndent = 0;
  let current: { header: string; body: { line: string; index: number }[] } | null = null;
  const close = (): void => {
    if (current === null) return;
    const direct = current.body.reduce((min, { line }) => Math.min(min, indentOf(line)), Infinity);
    const own = current.body.filter(({ line }) => indentOf(line) === direct).map(({ line }) => line.trim());
    blocks.push({
      anchor: /&([\w.-]+)/.exec(current.header)?.[1] ?? null,
      merges: own.filter((l) => /^<<\s*:/.test(l)).flatMap((l) => [...l.matchAll(/\*([\w.-]+)/g)].map((m) => m[1] as string)),
      build: own.some((l) => /^build\s*:/.test(l)),
      pull: own.map((l) => /^pull_policy\s*:\s*["']?(\w+)/.exec(l)?.[1]).find((v) => v !== undefined) ?? null,
      images: current.body.flatMap(({ line, index }) => {
        const m = /^\s*image\s*:\s*(?:&\S+\s+)?(\S+)/.exec(line);
        return m === null ? [] : [{ line: index + 1, value: unquote(m[1] as string) }];
      })
    });
    current = null;
  };
  for (const { line, index } of meaningful) {
    const indent = indentOf(line);
    if (indent === 0) {
      close();
      section = /^services\s*:/.test(line) ? "services" : /^["']?x-/.test(line) ? "extension" : "other";
      serviceIndent = 0;
      if (section === "extension") current = { header: line, body: [] };
      continue;
    }
    if (section === "other") continue;
    if (section === "services") {
      if (serviceIndent === 0) serviceIndent = indent;
      if (indent <= serviceIndent) {
        close();
        current = { header: line, body: [] };
        continue;
      }
    }
    current?.body.push({ line, index });
  }
  close();
  return blocks;
}

/**
 * `image:`-verdiene i en compose-fil som er kilder. En tjeneste (eller et anker) med `build:` lager bildet selv, og `image:` er navnet på resultatet, men bare når ingen utenfra kan levere navnet
 * (`LOCAL_NAME`) eller `pull_policy` er `build`/`never`; ellers prøver compose å hente det først. Samme lokalt bygde navn brukt av en annen tjeneste er samme bygg.
 */
export function composeImageRefs(text: string): ImageRef[] {
  const lines = rawLines(text);
  const blocks = composeBlocks(lines);
  const anchors = new Map(blocks.filter((b) => b.anchor !== null).map((b) => [b.anchor as string, b]));
  const merged = (block: ComposeBlock, seen = new Set<ComposeBlock>()): ComposeBlock[] => {
    if (seen.has(block)) return [];
    seen.add(block);
    return [block, ...block.merges.flatMap((name) => { const other = anchors.get(name); return other === undefined ? [] : merged(other, seen); })];
  };
  const builtBy = new Map<ComposeBlock, { build: boolean; pull: string | null }>(blocks.map((b) => {
    const chain = merged(b);
    return [b, { build: chain.some((x) => x.build), pull: chain.map((x) => x.pull).find((p) => p !== null) ?? null }];
  }));
  const local = new Set(blocks.flatMap((b) => (builtBy.get(b)?.build ? merged(b).flatMap((x) => x.images.map((i) => i.value)).filter((v) => LOCAL_NAME.test(v)) : [])));
  const exempt = new Set<number>();
  for (const block of blocks) {
    const { build, pull } = builtBy.get(block) as { build: boolean; pull: string | null };
    for (const image of block.images) if (local.has(image.value) || (build && (LOCAL_NAME.test(image.value) || pull === "build" || pull === "never"))) exempt.add(image.line);
  }
  const out: ImageRef[] = [];
  for (const [index, line] of lines.entries()) {
    const m = /^\s*image\s*:\s*(?:&\S+\s+)?(\S+)/.exec(line);
    if (m !== null && !exempt.has(index + 1)) out.push(imageRef(unquote(m[1] as string), index + 1));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Former som ikke kan tolkes sikkert

const COMPOSE_UNPARSED: readonly RegExp[] = [
  /["']image["']\s*:/, // sitert nøkkel
  /[{,]\s*image\s*:/, // flytform
  /^\s*(?:-\s+)?image\s*:\s*(?:[>|][+-]?\d*\s*)?$/ // verdien står på neste linje
];
/** `uses` i flytform, eller med verdien på neste linje / som blokk-, flyt- eller kommentarverdi. */
const WORKFLOW_UNPARSED: readonly RegExp[] = [/[{,]\s*["']?uses["']?\s*:/, /^\s*(?:-\s+)?(["']?)uses\1\s*:\s*(?:$|[>|{[])/];

/** Linjene (1-baserte) kontrollen ikke kan tolke sikkert: flytform, sitert nøkkel, verdi på neste linje eller et annet fortsettelsestegn. De blir funn, aldri stille hoppet over. */
export function unparsedLines(kind: BuildFileKind, text: string): number[] {
  return rawLines(text).flatMap((raw, index) => {
    const line = index + 1;
    if (kind === "dockerfile") {
      const escape = /^#\s*escape\s*=(.*)$/i.exec(raw.trim());
      return escape !== null && (escape[1] as string).trim() !== "\\" ? [line] : [];
    }
    if (raw.trim().startsWith("#")) return [];
    const code = raw.replace(/\s#.*$/, "");
    const rules = kind === "compose" ? COMPOSE_UNPARSED : kind === "workflow" ? WORKFLOW_UNPARSED : [];
    return rules.some((re) => re.test(code)) ? [line] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Skall-lesing: ledd, kommentarer og tekst som bare skrives ut

interface ShellSegment {
  /** Leddet uten kommentar. */
  text: string;
  /** Teksten utenom innholdet i anførselstegn (her leses omdirigeringer). */
  bare: string;
  /** Operatoren etter leddet: `&&`, `||`, `;`, `|`, `&` eller "". */
  op: string;
  /** Et anførselstegn er ikke lukket: leddet kan ikke tolkes sikkert. */
  open: boolean;
}

/** Deler linjen i ledd ved operatorer utenfor anførselstegn; `#` først i et ord er en kommentar. Ett gjennomløp. */
function shellSegments(line: string): ShellSegment[] {
  const out: ShellSegment[] = [];
  let text = "";
  let bare = "";
  let quote = "";
  const push = (op: string): void => {
    out.push({ text, bare, op, open: quote !== "" });
    text = "";
    bare = "";
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote !== "") {
      text += c;
      if (c === "\\" && quote === "\"" && i + 1 < line.length) text += line[++i] as string;
      else if (c === quote) {
        bare += c;
        quote = "";
      }
    } else if (c === "\\" && i + 1 < line.length) {
      const pair = c + (line[++i] as string);
      text += pair;
      bare += pair;
    } else if (c === "\"" || c === "'") {
      quote = c;
      text += c;
      bare += c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1] as string))) break;
    else if ((c === "&" && line[i + 1] === "&") || (c === "|" && line[i + 1] === "|")) {
      push(c + c);
      i++;
    } else if (c === ";" || c === "|" || (c === "&" && line[i - 1] !== ">" && line[i + 1] !== ">")) push(c);
    else {
      text += c;
      bare += c;
    }
  }
  push("");
  return out;
}

const LEADING_WORD = /^(?:RUN|CMD|ENTRYPOINT|run:|-|\{|\(|if|while|until|then|else|elif|do|!|sudo|--\S*|[A-Za-z_]\w*=.*)$/;

/** `echo`, `printf`, `fail` og `command -v` som bare skriver til konsollen: teksten kjøres ikke og lagres ingen steder. */
function printsOnly(segment: ShellSegment): boolean {
  if (segment.open || segment.op === "|" || /\$\(|`|<\(/.test(segment.text)) return false;
  if (segment.bare.replace(/\d?>&[\d-]|\d?>>?\s*\/dev\/(?:null|stderr|stdout)(?![\w/])/g, "").includes(">")) return false;
  const words = segment.text.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && LEADING_WORD.test(words[i] as string)) i++;
  const first = (words[i] ?? "").replace(/^[("'@-]+/, "");
  if (first === "printf") return words[i + 1] !== "-v";
  return first === "echo" || first === "fail" || (first === "command" && words[i + 1] === "-v");
}

/** Teksten reglene vurderer: leddene som gjør noe, uten kommentarer. Går linjen inn i et skall (`… | sh`), beholdes alt. */
function effectiveText(line: string): string {
  const segments = shellSegments(line);
  const fedToShell = segments.some((s, i) => i > 0 && segments[i - 1]?.op === "|" && startsShell(s.text));
  return segments.filter((s) => fedToShell || !printsOnly(s)).map((s) => `${s.text} ${s.op}`).join(" ");
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Funn: registry-/speil-overstyring, avslått TLS-/signaturkontroll, upinnet installasjon og bilder. Kun NYE treff (mot basen) blir funn; linjens innhold skrives aldri ut.

export type BuildRuleKind = "registry_override" | "tls_disabled" | "unpinned_install" | "unpinned_action" | "unpinned_image" | "image" | "unparsed";

export interface BuildMatch {
  kind: BuildRuleKind;
  line: number;
  /** Sammenligningsnøkkel (normalisert linje eller bildereferanse). Kan inneholde hemmeligheter: skrives aldri ut. */
  key: string;
  /** Treffet har en URL med bokstavelig innebygd legitimasjon (ikke en `$`-variabel). */
  credential: boolean;
}

/** To ord i samme ledd (`apk … --repository`, `curl … -k`): det første søkes opp og resten av leddet prøves én gang, så tiden er lineær. */
const followedBy = (text: string, first: RegExp, then: RegExp): boolean => text.split(/[|;&]/).some((part) => {
  const m = first.exec(part);
  return m !== null && then.test(part.slice(m.index + m[0].length));
});

const CONFIG_FILE = /(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|pip\.conf)(?![\w.])/;
const REGISTRY_OVERRIDE: readonly ((text: string) => boolean)[] = [
  (t) => [...t.matchAll(/\b(?:npm|pnpm)_config_[\w@./:-]*/gi)].some((m) => /(?:_config_|:)registry(?!\w)/i.test(m[0])),
  (t) => /\bcorepack_(?:npm_(?:registry|token|username|password)|integrity_keys)\b/i.test(t),
  (t) => /\byarn_(?:npm_)?registry(?:_server)?\b/i.test(t),
  (t) => /(?:^|[\s"'=])--(?:registry|index-url|extra-index-url|trusted-host)(?:[=\s"']|$)/.test(t),
  (t) => /\b(?:npm|pnpm|yarn)\s+(?:config|c)\s+set\s+["']?[^\s"']*(?:registry|npmregistryserver|cafile|proxy)/i.test(t),
  (t) => /\bpip_(?:extra_)?index_url\b|\bpip_trusted_host\b|\bpip3?\s+config\s+set\b/i.test(t),
  (t) => /(?<![/\w-])add-apt-repository\b|\bapt-key\s+add\b|\/etc\/apt\/sources\.list\b|\/etc\/apk\/repositories\b/i.test(t),
  (t) => followedBy(t, /\bapk(?=\s)/i, /(?:^|\s)(?:--repository|-X)(?=[=\s]|$)/),
  (t) => /\bgoproxy\b|\bgonosumdb\b|\bgoinsecure\b|\bgosumdb\s*[=:]\s*["']?off\b/i.test(t),
  // en register-innstilling skrevet til en konfigurasjonsfil
  (t) => /\bregistry\s*=\s*["']?https?:\/\//i.test(t),
  (t) => />>?\s*["']?[^\s"';&|<>]*(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|pip\.conf)(?![\w.])/.test(t) || followedBy(t, /\btee\b/, CONFIG_FILE)
];

const TLS_DISABLED: readonly ((text: string) => boolean)[] = [
  (t) => /\bNODE_TLS_REJECT_UNAUTHORIZED\s*[=:]\s*["']?0\b/.test(t),
  (t) => /\b(?:npm_config_)?strict[_-]ssl(?:\s*[=:]\s*|\s+)["']?(?:false|0)\b/i.test(t),
  (t) => /\bsslverify(?:\s*[=:]\s*|\s+)["']?false\b|\bGIT_SSL_NO_VERIFY\b/i.test(t),
  (t) => /--no-check-certificate\b|--allow-untrusted\b|--allow-unauthenticated\b|\btrusted=yes\b/.test(t),
  (t) => followedBy(t, /\bcurl\b/, /\s(?:-(?=[a-zA-Z]*k)[a-zA-Z]+|--insecure)(?=\s|$)/)
];

const DOWNLOADER = /\b(?:curl|wget)\b/;
const SHELL_NAME = /^(?:ba|z|da|k)?sh$/;
const WRAPPER = /^(?:sudo|doas|env|exec|nohup|time|nice|setsid|command|xargs)$/;

/** Starter leddet et skall, evt. bak `sudo -E`, `env X=1`, `/bin/` o.l.? (ordene leses én gang) */
function startsShell(part: string): boolean {
  const words = part.split(/[\s"'`(){}[\],&]+/).filter((w) => w !== "");
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    const name = word.slice(word.lastIndexOf("/") + 1);
    if (SHELL_NAME.test(name)) return true;
    if (WRAPPER.test(name) || /^[A-Za-z_]\w*=/.test(word)) continue;
    if (!word.startsWith("-")) return false;
    if (/^(?:-u|-g|-C|-I|--user|--group)$/.test(word)) i++;
  }
  return false;
}

/** `curl … | sh`: to lineære søk (ett samlet uttrykk ville brukt kvadratisk tid på en fiendtlig, lang linje). */
function pipedToShell(text: string): boolean {
  const downloader = DOWNLOADER.exec(text);
  if (downloader === null) return false;
  const parts = text.slice(downloader.index + downloader[0].length).split("|");
  return parts.some((part, i) => i > 0 && parts[i - 1] !== "" && startsShell(part));
}

/** `bash <(curl …)`, `sh -c "$(curl …)"`, `eval "$(wget …)"`: nedlastingen kjøres av skallet. */
const downloadedAndRun = (text: string): boolean => text.split(/&&|\|\||;|\|/).some((part) => {
  const m = /(?:<\(|\$\(|`)\s*(?:sudo\s+)?(?:\/usr\/bin\/|\/bin\/)?(?:curl|wget)\b/.exec(part);
  return m !== null && /(?:^|[\s"'(/])(?:(?:ba|z|da|k)?sh|source|eval|\.)\s/.test(part.slice(0, m.index));
});

const MANAGER = /^(?:npm|pnpm|yarn|pip3?|cargo|go)$/;
const SUBCOMMAND = /^(?:add|dlx|install|i|in|ins|isntall|exec|x|ci|run|global|install-test|it)$/;
const FROZEN = /--(?:frozen-lockfile|immutable)(?:=true)?(?=[\s"'`)\]},]|$)/;
const UNFROZEN = /--no-(?:frozen-lockfile|immutable)(?![\w-])|--(?:frozen-lockfile|immutable)=(?!true(?![\w-]))/;
const HASHED = /--require-hashes(?:=true)?(?=[\s"'`)\]},]|$)/;
const UNHASHED = /--require-hashes=(?!true(?![\w-]))/;

interface InstallFacts {
  frozen: boolean;
  hashed: boolean;
  /** `@latest` står etter underkommandoen. */
  latest: boolean;
}

/** Henter denne underkommandoen noe uten lockfil eller sjekksum? */
function unpinnedVerb(manager: string, verb: string, facts: InstallFacts): boolean {
  if (manager.startsWith("pip")) return verb === "install" && !facts.hashed;
  if (manager === "cargo") return verb === "install";
  if (manager === "go") return verb === "install" && facts.latest;
  if (verb === "add" || verb === "dlx") return true;
  if (manager === "npm") return /^(?:install|i|in|ins|isntall|exec|x|install-test|it)$/.test(verb);
  return (verb === "install" || verb === "i") && !facts.frozen;
}

/**
 * En installasjon uten lockfil eller sjekksum i ett kommandoledd, uansett hvor i leddet behandleren står (`corepack pnpm add`, `python -m pip install`).
 * Et flagg kan ha en verdi, så ordet etter et flagg vurderes både som verdi og som underkommando; det første sikre posisjonsargumentet avslutter ventingen.
 * `global` er et forledd. Ett gjennomløp med få behandlernavn i venting, så tiden er lineær.
 */
function unpinnedCommand(segment: string): boolean {
  if (/\bnpx\s/.test(segment)) return true;
  const words = segment.split(/[\s"'`()[\]{},]+/).filter((w) => w !== "");
  const frozen = FROZEN.test(segment) && !UNFROZEN.test(segment);
  const hashed = HASHED.test(segment) && !UNHASHED.test(segment);
  const latest = words.map((w) => w.endsWith("@latest")).lastIndexOf(true);
  const waiting = new Set<string>();
  return words.some((word, at) => {
    if (word.startsWith("-") || word === "global") return false;
    const hit = SUBCOMMAND.test(word) && [...waiting].some((manager) => unpinnedVerb(manager, word, { frozen, hashed, latest: latest > at }));
    if (!/^-[^=]*$/.test(words[at - 1] ?? "")) waiting.clear();
    const name = word.replace(/^.*[/=]/, "");
    if (MANAGER.test(name)) waiting.add(name);
    return hit;
  });
}

const unpinnedInstall = (code: string): boolean => pipedToShell(code) || downloadedAndRun(code) || code.split(/&&|\|\||;|\|/).some(unpinnedCommand);

/** `uses:` i en arbeidsflyt. Lokale handlinger (`./…`) er ingen avhengighet; ellers kreves full commit-SHA (handlinger) eller `@sha256` (docker://). */
const ACTION_USES = /^\s*(?:-\s+)?(["']?)uses\1\s*:\s*["']?([^\s"'#>|{[][^\s"'#]*)/;
const PINNED_ACTION = /@[0-9a-f]{40}$/;
const URL_USERINFO = /:\/\/([^/\s"'@]+)@/g;

const literalCredential = (text: string): boolean => [...text.matchAll(URL_USERINFO)].some((m) => !(m[1] as string).includes("$"));
const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

interface Command extends LogicalLine {
  /** Navnet på scriptet i en package.json (en ny kommando under et nytt navn er et nytt treff). */
  name?: string;
}

/** package.json: kun `scripts` kjøres. Kan filen ikke tolkes, vurderes hele teksten. En Dockerfile og en systemd-enhet fortsetter forbi kommentarlinjer; resten er skall. */
function commandsOf(kind: BuildFileKind, text: string): Command[] {
  if (kind !== "manifest") return logicalLines(text, kind !== "dockerfile" && kind !== "unit");
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return logicalLines(text);
  }
  const scripts = typeof doc === "object" && doc !== null ? (doc as { scripts?: unknown }).scripts : null;
  if (typeof scripts !== "object" || scripts === null) return [];
  const lineOf = new Map<string, number>();
  let inScripts = false;
  for (const [index, raw] of rawLines(text).entries()) {
    inScripts ||= raw.includes("\"scripts\"");
    // hver streng leses hel (også verdiene), så neste søk starter etter den og tiden er lineær
    if (inScripts) for (const m of raw.matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?/g)) if (m[2] !== undefined && !lineOf.has(m[1] as string)) lineOf.set(m[1] as string, index + 1);
  }
  return Object.entries(scripts).flatMap(([name, value]) => (typeof value === "string" ? logicalLines(value, true).map((l) => ({ line: lineOf.get(JSON.stringify(name).slice(1, -1)) ?? 1, text: l.text, name })) : []));
}

/** Alle treff i én byggfil (tom når stien ikke er en byggfil). */
export function scanBuildFile(path: string, text: string): BuildMatch[] {
  const kind = buildFileKind(path);
  if (kind === null) return [];
  const out: BuildMatch[] = [];
  const add = (rule: BuildRuleKind, line: number, key: string): void => { out.push({ kind: rule, line, key, credential: literalCredential(key) }); };
  const lines = rawLines(text);
  if (kind === "dockerfile") {
    for (const [index, raw] of lines.entries()) if (/^#\s*syntax\s*=/i.test(raw.trim())) add("registry_override", index + 1, normalize(raw));
  }
  for (const { line, text: logical, name } of commandsOf(kind, text)) {
    const key = normalize(name === undefined ? logical : `${name}: ${logical}`);
    const code = effectiveText(logical);
    if (REGISTRY_OVERRIDE.some((rule) => rule(code))) add("registry_override", line, key);
    if (TLS_DISABLED.some((rule) => rule(code))) add("tls_disabled", line, key);
    if (unpinnedInstall(code)) add("unpinned_install", line, key);
  }
  if (kind === "workflow") {
    // de rå linjene: YAML har ingen `\`-fortsettelse, så et steg etter en skallinje med `\` leses for seg
    for (const [index, raw] of lines.entries()) {
      const uses = ACTION_USES.exec(raw)?.[2];
      if (uses === undefined || uses.startsWith("./")) continue;
      if (!uses.startsWith("docker://")) {
        if (!PINNED_ACTION.test(uses)) add("unpinned_action", index + 1, normalize(raw));
      } else if (parseImageRef(uses.slice("docker://".length)).digest === null) add("unpinned_image", index + 1, normalize(raw));
    }
  }
  for (const line of unparsedLines(kind, text)) add("unparsed", line, normalize(lines[line - 1] as string));
  if (kind === "dockerfile" || kind === "compose") {
    for (const image of kind === "dockerfile" ? dockerImageRefs(text) : composeImageRefs(text)) add(image.resolvable && parseImageRef(image.ref).digest !== null ? "image" : "unpinned_image", image.line, image.ref);
  }
  return out;
}

export interface BuildFinding {
  code: string;
  path: string;
  severity: "rejected" | "owner_review" | "info";
  detail: string;
}

const RULE_TEXT: Readonly<Record<BuildRuleKind, string>> = {
  registry_override: "en ny eller endret registry-/speil-innstilling (den styrer hvor pakker og verktøy hentes fra)",
  tls_disabled: "TLS- eller signaturkontrollen slås av",
  unpinned_install: "en installasjon uten lockfil eller sjekksum",
  unpinned_action: "en GitHub-handling eller gjenbrukt arbeidsflyt uten full commit-SHA (en flyttbar tagg)",
  unpinned_image: "et basebilde uten @sha256-digest",
  image: "et nytt eller endret basebilde (avhengighetsendring, klasse E2)",
  unparsed: "en skrivemåte kontrollen ikke kan tolke sikkert (flytform, sitert nøkkel, verdi på neste linje eller annet fortsettelsestegn); les linjen"
};

const lineSet = (text: string): Set<string> => new Set(rawLines(text).map((l) => l.trim()).filter((l) => l !== ""));

/** En omdøpt fil sammenlignes med sin gamle sti: en fjernet fil av samme slag med likt innhold, ellers med minst halvparten av linjene felles. */
function renamedFrom(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): Map<string, string> {
  const removed = Object.keys(before).filter((p) => !Object.hasOwn(after, p)).sort();
  const added = Object.keys(after).filter((p) => !Object.hasOwn(before, p)).sort();
  const out = new Map<string, string>();
  const used = new Set<string>();
  const take = (path: string, old: string): void => {
    out.set(path, before[old] as string);
    used.add(old);
  };
  const candidates = (path: string): string[] => removed.filter((old) => !used.has(old) && buildFileKind(old) === buildFileKind(path));
  for (const path of added) {
    const same = candidates(path).find((old) => before[old] === after[path]);
    if (same !== undefined) take(path, same);
  }
  if (added.length * removed.length > 2500) return out;
  for (const path of added.filter((p) => !out.has(p))) {
    const lines = lineSet(after[path] as string);
    const similar = candidates(path).find((old) => {
      const other = lineSet(before[old] as string);
      return [...lines].filter((l) => other.has(l)).length * 2 >= Math.max(lines.size, other.size, 1);
    });
    if (similar !== undefined) take(path, similar);
  }
  return out;
}

/** Treff på head som ikke fantes i samme fil i basen (eller i filen den er omdøpt fra); hver forekomst telles én gang. */
export function compareBuildFiles(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): BuildFinding[] {
  const findings: BuildFinding[] = [];
  const renamed = renamedFrom(before, after);
  for (const path of Object.keys(after).sort()) {
    const seen = new Map<string, number>();
    const id = (m: BuildMatch): string => `${m.kind}\u0000${m.key}`;
    const old = Object.hasOwn(before, path) ? before[path] : renamed.get(path);
    for (const m of old === undefined ? [] : scanBuildFile(path, old)) seen.set(id(m), (seen.get(id(m)) ?? 0) + 1);
    for (const m of scanBuildFile(path, after[path] as string)) {
      const left = seen.get(id(m)) ?? 0;
      if (left > 0) {
        seen.set(id(m), left - 1);
        continue;
      }
      const credential = m.kind === "registry_override" && m.credential;
      findings.push({
        code: `build_${credential ? "registry_credential" : m.kind === "image" ? "image_changed" : m.kind}:${path}:${m.line}`,
        path,
        severity: credential ? "rejected" : m.kind === "image" ? "info" : "owner_review",
        detail: credential ? `linje ${m.line}: registeroppsett med innebygd legitimasjon (verdien vises aldri)` : `linje ${m.line}: ${RULE_TEXT[m.kind]}`
      });
    }
  }
  return findings;
}

export interface ParsedImage {
  /** Fullt depot, med registerverten (`docker.io/library/node`). */
  repository: string;
  name: string;
  tag: string | null;
  /** `sha256:<64 hex>` eller null når referansen ikke er pinnet. */
  digest: string | null;
}

export function parseImageRef(ref: string): ParsedImage {
  const at = ref.indexOf("@");
  const digestText = at >= 0 ? ref.slice(at + 1) : null;
  const rest = at >= 0 ? ref.slice(0, at) : ref;
  const colon = rest.lastIndexOf(":");
  const tagged = colon > rest.lastIndexOf("/");
  const path = tagged ? rest.slice(0, colon) : rest;
  const first = path.split("/")[0] as string;
  const hasRegistry = path.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  const repository = hasRegistry ? path : path.includes("/") ? `docker.io/${path}` : `docker.io/library/${path}`;
  return { repository, name: path.slice(path.lastIndexOf("/") + 1), tag: tagged ? rest.slice(colon + 1) : null, digest: digestText !== null && /^sha256:[0-9a-f]{64}$/.test(digestText) ? digestText : null };
}
