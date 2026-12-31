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
