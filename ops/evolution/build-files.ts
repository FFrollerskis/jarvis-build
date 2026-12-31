// WP-EV7: byggfilene (Dockerfile, compose, skall-skript, arbeidsflyter, env-filer, package.json, Makefile og systemd-enheter): gjenkjenning, logiske linjer og
// containerbildereferanser. Rene funksjoner uten avhengigheter og uten nettverk; brukes av SBOM-en (`ops/supply/sbom.ts`) og av avhengighetsporten.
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

/** Logiske linjer: `\`-fortsettelser slått sammen, tomme linjer og rene `#`-kommentarer (også midt i en fortsettelse) hoppet over. */
export function logicalLines(text: string): LogicalLine[] {
  const out: LogicalLine[] = [];
  let buffer: string | null = null;
  let start = 0;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (buffer === null) {
      buffer = "";
      start = index + 1;
    }
    const continued = trimmed.endsWith("\\");
    buffer += `${buffer === "" ? "" : " "}${continued ? trimmed.slice(0, -1).trim() : trimmed}`;
    if (!continued) {
      out.push({ line: start, text: buffer });
      buffer = null;
    }
  }
  if (buffer !== null) out.push({ line: start, text: buffer });
  return out;
}

export interface ImageRef {
  ref: string;
  line: number;
  /** false når referansen inneholder en variabel (kan ikke avgjøres statisk). */
  resolvable: boolean;
}

const imageRef = (ref: string, line: number): ImageRef => ({ ref, line, resolvable: !ref.includes("$") });

/** Eksterne bilder en Dockerfile henter: `FROM`, `COPY --from=` og `RUN --mount=...,from=` (byggestadier og `scratch` er ikke bilder). */
export function dockerImageRefs(text: string): ImageRef[] {
  const out: ImageRef[] = [];
  const stages = new Set<string>();
  const external = (ref: string): boolean => ref !== "scratch" && !stages.has(ref.toLowerCase()) && !/^\d+$/.test(ref);
  for (const { line, text: logical } of logicalLines(text)) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(logical);
    if (from !== null) {
      if (external(from[1] as string)) out.push(imageRef(from[1] as string, line));
      if (from[2] !== undefined) stages.add(from[2].toLowerCase());
      continue;
    }
    for (const m of logical.matchAll(/(?:^COPY\s+(?:--\S+\s+)*?--from=|--mount=\S*?\bfrom=)([^\s,]+)/gi)) if (external(m[1] as string)) out.push(imageRef(m[1] as string, line));
  }
  return out;
}

const unquote = (text: string): string => text.replace(/^(["'])(.*)\1$/, "$2");

/** `image:`-verdiene i en compose-fil. En tjeneste med `build:` bygger bildet selv, og `image:` er da navnet på resultatet, ikke en kilde. */
export function composeImageRefs(text: string): ImageRef[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const meaningful = (line: string): boolean => line.trim() !== "" && !line.trim().startsWith("#");
  const built = new Set<number>();
  const services = lines.findIndex((l) => /^services:\s*(?:#.*)?$/.test(l));
  if (services >= 0) {
    let serviceIndent: number | null = null;
    let block: number[] = [];
    const close = (): void => {
      const direct = Math.min(...block.map((i) => indentOf(lines[i] as string)));
      if (block.some((i) => indentOf(lines[i] as string) === direct && /^build\s*:/.test((lines[i] as string).trim()))) for (const i of block) built.add(i);
      block = [];
    };
    for (let i = services + 1; i < lines.length; i++) {
      const line = lines[i] as string;
      if (!meaningful(line)) continue;
      if (indentOf(line) === 0) break;
      serviceIndent ??= indentOf(line);
      if (indentOf(line) <= serviceIndent) close();
      else block.push(i);
    }
    close();
  }
  const out: ImageRef[] = [];
  for (const [index, line] of lines.entries()) {
    const m = /^\s*image\s*:\s*(\S+)/.exec(line);
    if (m !== null && !built.has(index)) out.push(imageRef(unquote(m[1] as string), index + 1));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Funn: registry-/speil-overstyring, avslått TLS-/signaturkontroll, upinnet installasjon og bilder. Kun NYE treff (mot basen) blir funn; linjens innhold skrives aldri ut.

export type BuildRuleKind = "registry_override" | "tls_disabled" | "unpinned_install" | "unpinned_action" | "unpinned_image" | "image";

export interface BuildMatch {
  kind: BuildRuleKind;
  line: number;
  /** Sammenligningsnøkkel (normalisert linje eller bildereferanse). Kan inneholde hemmeligheter: skrives aldri ut. */
  key: string;
  /** Treffet har en URL med bokstavelig innebygd legitimasjon (ikke en `$`-variabel). */
  credential: boolean;
}

const REGISTRY_OVERRIDE: readonly RegExp[] = [
  /\b(?:npm|pnpm)_config_(?:[\w@./:-]*:)?registry\b/i,
  /\bcorepack_(?:npm_(?:registry|token|username|password)|integrity_keys)\b/i,
  /\byarn_(?:npm_)?registry(?:_server)?\b/i,
  /(?:^|[\s"'=])--(?:registry|index-url|extra-index-url|trusted-host)(?:[=\s"']|$)/,
  /\b(?:npm|pnpm|yarn)\s+(?:config|c)\s+set\s+["']?[^\s"']*(?:registry|npmregistryserver|cafile|proxy)/i,
  /\bpip_(?:extra_)?index_url\b|\bpip_trusted_host\b|\bpip3?\s+config\s+set\b/i,
  /(?<![/\w-])add-apt-repository\b|\bapt-key\s+add\b|\/etc\/apt\/sources\.list\b|\/etc\/apk\/repositories\b|\bapk\s(?:[^|;&]*\s)?(?:--repository|-X)(?:[=\s]|$)/,
  /\bgoproxy\b|\bgonosumdb\b|\bgoinsecure\b|\bgosumdb\s*[=:]\s*["']?off\b/i
];

const TLS_DISABLED: readonly RegExp[] = [
  /\bNODE_TLS_REJECT_UNAUTHORIZED\s*[=:]\s*["']?0\b/,
  /\b(?:npm_config_)?strict[_-]ssl\s*[=:\s]\s*["']?(?:false|0)\b/i,
  /\bsslverify\s*[=:\s]\s*["']?false\b|\bGIT_SSL_NO_VERIFY\b/i,
  /--no-check-certificate\b|--allow-untrusted\b|--allow-unauthenticated\b|\btrusted=yes\b/,
  /\bcurl\b[^|;&]*?\s(?:-(?=[a-zA-Z]*k)[a-zA-Z]+|--insecure)(?:\s|$)/
];

/** Upinnet installasjon, vurdert per kommandoledd (`&&`, `||`, `;`, `|`). `unless` fritar et ledd som pinner med lockfil/sjekksum. */
const UNPINNED: readonly { match: RegExp; unless?: RegExp }[] = [
  { match: /\b(?:pnpm|npm|yarn)\s+(?:add|dlx)\b|\bnpm\s+(?:install|i|exec)\b|\bnpx\s|\byarn\s+global\s+add\b|\bcargo\s+install\b|\bgo\s+install\b.*@latest\b/ },
  { match: /\bpnpm\s+(?:install|i)\b|\byarn\s+install\b/, unless: /--(?:frozen-lockfile|immutable)\b/ },
  { match: /\bpip3?\s+install\b/, unless: /--require-hashes\b/ }
];
const DOWNLOADER = /\b(?:curl|wget)\b/;
const INTO_SHELL = /\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/;
/** `curl … | sh`: to lineære søk (ett samlet uttrykk ville brukt kvadratisk tid på en fiendtlig, lang linje). */
const pipedToShell = (text: string): boolean => {
  const downloader = DOWNLOADER.exec(text);
  return downloader !== null && INTO_SHELL.test(text.slice(downloader.index + downloader[0].length));
};
/** `uses:` i en arbeidsflyt. Lokale handlinger (`./…`) er ingen avhengighet; ellers kreves full commit-SHA (handlinger) eller `@sha256` (docker://). */
const ACTION_USES = /^(?:-\s+)?uses:\s*["']?([^\s"'#]+)/;
const PINNED_ACTION = /@[0-9a-f]{40}$/;
const URL_USERINFO = /:\/\/([^/\s"'@]+)@/g;

const literalCredential = (text: string): boolean => [...text.matchAll(URL_USERINFO)].some((m) => !(m[1] as string).includes("$"));
const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Alle treff i én byggfil (tom når stien ikke er en byggfil). */
export function scanBuildFile(path: string, text: string): BuildMatch[] {
  const kind = buildFileKind(path);
  if (kind === null) return [];
  const out: BuildMatch[] = [];
  const add = (rule: BuildRuleKind, line: number, key: string): void => { out.push({ kind: rule, line, key, credential: literalCredential(key) }); };
  if (kind === "dockerfile") {
    for (const [index, raw] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) if (/^#\s*syntax\s*=/i.test(raw.trim())) add("registry_override", index + 1, normalize(raw));
  }
  for (const { line, text: logical } of logicalLines(text)) {
    const key = normalize(logical);
    if (REGISTRY_OVERRIDE.some((re) => re.test(logical))) add("registry_override", line, key);
    if (TLS_DISABLED.some((re) => re.test(logical))) add("tls_disabled", line, key);
    if (pipedToShell(logical) || logical.split(/&&|\|\||;|\|/).some((segment) => UNPINNED.some((rule) => rule.match.test(segment) && !(rule.unless?.test(segment) ?? false)))) add("unpinned_install", line, key);
    const uses = kind === "workflow" ? ACTION_USES.exec(logical)?.[1] : undefined;
    if (uses !== undefined && !uses.startsWith("./")) {
      if (!uses.startsWith("docker://")) {
        if (!PINNED_ACTION.test(uses)) add("unpinned_action", line, key);
      } else if (parseImageRef(uses.slice("docker://".length)).digest === null) add("unpinned_image", line, key);
    }
  }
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
  image: "et nytt eller endret basebilde (avhengighetsendring, klasse E2)"
};

/** Treff på head som ikke fantes i samme fil i basen (hver forekomst telles én gang). */
export function compareBuildFiles(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): BuildFinding[] {
  const findings: BuildFinding[] = [];
  for (const path of Object.keys(after).sort()) {
    const seen = new Map<string, number>();
    const id = (m: BuildMatch): string => `${m.kind}\u0000${m.key}`;
    for (const m of Object.hasOwn(before, path) ? scanBuildFile(path, before[path] as string) : []) seen.set(id(m), (seen.get(id(m)) ?? 0) + 1);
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
