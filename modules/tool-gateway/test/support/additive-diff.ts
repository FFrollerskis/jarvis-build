import { execFileSync } from "node:child_process";

/**
 * WP-MC6a: byggeklosser for en differensialvakt mot LITERAL main (`git show <base>:<fil>`, aldri en kopi): hva er forskjellen mellom en fils tekst på main og i arbeidskopien, og består den KUN av tilføyde linjer i merkede blokker? Brukes til å bevise at flagg AV er
 * byte-lik main der pakken berører eksisterende flater: en kjørt kodevei er den samme når alle endringer er tilføyelser bak en `if (this.options?.connections !== undefined)`. Ren LCS-diff på linjer (ingen avhengighet), kun testhjelper.
 */
export interface LineDiff {
  readonly removed: ReadonlyArray<{ readonly base_line: number; readonly text: string }>;
  readonly added_blocks: ReadonlyArray<{ readonly at_line: number; readonly lines: readonly string[] }>;
}

/** Linjediff via LCS med felles prefiks/suffiks avkuttet (filene er ca. 2000 linjer; matrisen er over det som faktisk er ulikt). */
export function lineDiff(base: readonly string[], current: readonly string[]): LineDiff {
  let prefix = 0;
  while (prefix < base.length && prefix < current.length && base[prefix] === current[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < base.length - prefix && suffix < current.length - prefix && base[base.length - 1 - suffix] === current[current.length - 1 - suffix]) suffix += 1;
  const a = base.slice(prefix, base.length - suffix);
  const b = current.slice(prefix, current.length - suffix);
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j] ? (lcs[(i + 1) * width + j + 1] as number) + 1 : Math.max(lcs[(i + 1) * width + j] as number, lcs[i * width + j + 1] as number);
    }
  }
  const removed: Array<{ base_line: number; text: string }> = [];
  const blocks: Array<{ at_line: number; lines: string[] }> = [];
  let open: { at_line: number; lines: string[] } | null = null;
  const close = (): void => {
    if (open !== null) blocks.push(open);
    open = null;
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      close();
      i += 1;
      j += 1;
    } else if (j < m && (i === n || (lcs[i * width + j + 1] as number) >= (lcs[(i + 1) * width + j] as number))) {
      if (open === null) open = { at_line: prefix + j + 1, lines: [] };
      open.lines.push(b[j] as string);
      j += 1;
    } else {
      close();
      removed.push({ base_line: prefix + i + 1, text: a[i] as string });
      i += 1;
    }
  }
  close();
  return { removed, added_blocks: blocks };
}

export interface AdditiveProblem {
  readonly kind: "removed_line" | "unmarked_block" | "unrelated_block";
  readonly at_line: number;
  readonly sample: string;
}

/**
 * Er forskjellen KUN tilføyelser i blokker som er merket med `marker` og som handler om tilkoblinger (`topic`)? Unntak: en ren importlinje fra den nye hjelpefilen trenger ikke merke. En slettet eller endret linje er alltid et problem.
 */
export function additiveOnlyProblems(diff: LineDiff, options: { readonly marker: string; readonly topic: RegExp; readonly allowedLine?: RegExp }): AdditiveProblem[] {
  const problems: AdditiveProblem[] = [];
  for (const r of diff.removed) problems.push({ kind: "removed_line", at_line: r.base_line, sample: r.text.slice(0, 80) });
  for (const block of diff.added_blocks) {
    const text = block.lines.join("\n");
    const allowed = options.allowedLine !== undefined && block.lines.every((l) => options.allowedLine!.test(l.trim()));
    if (allowed) continue;
    if (!text.includes(options.marker)) problems.push({ kind: "unmarked_block", at_line: block.at_line, sample: (block.lines[0] ?? "").slice(0, 80) });
    else if (!options.topic.test(text)) problems.push({ kind: "unrelated_block", at_line: block.at_line, sample: (block.lines[0] ?? "").slice(0, 80) });
  }
  return problems;
}

const GIT_ENV = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

/** Grunnlaget for sammenligningen: flettebasen mellom HEAD og `origin/main` (eller `main`). `null` = ikke tilgjengelig (grunt klon, ingen git): vakten hopper da over og sier hvorfor. */
export function mainBase(root: string): string | null {
  for (const ref of ["origin/main", "main"]) {
    try {
      const base = git(root, ["merge-base", "HEAD", ref]).trim();
      if (/^[0-9a-f]{40}$/.test(base)) return base;
    } catch {
      // prøv neste referanse
    }
  }
  return null;
}

/** Kjører testene i CI? (`CI` satt til noe annet enn tomt, `0` eller `false`; GitHub Actions setter `CI=true`.) */
export function runsInCi(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = (env["CI"] ?? "").trim().toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/**
 * Hva vakten gjør når flettebasen mangler (grunn klon uten `origin/main`, ingen git): lokalt `skip` (med melding; en utvikler uten historikk skal ikke stoppes), i CI `fail` (fiksrunde 1, A-M3): en vakt som hoppes over i stillhet i det eneste miljøet som kjører den
 * automatisk er ingen vakt. CI-jobben henter derfor full historikk (`fetch-depth: 0` i `.github/workflows/ci.yml`).
 */
export function missingBaseOutcome(env: Readonly<Record<string, string | undefined>> = process.env): "skip" | "fail" {
  return runsInCi(env) ? "fail" : "skip";
}

/**
 * Ligger pakkens endring ALLEREDE på flettebasen (main har fått den)? Da er differensialet mot main tomt og vakten ikke lenger noe å måle (ellers ville CI på main bli rød rett etter flettingen: ingen endrede filer, ingen tilføyde blokker). `marker` er pakkens
 * egen merkelapp i en fil pakken har tilføyd kode i; funnet i `base`-versjonen av filen betyr at pakken er en del av main.
 */
export function packageAlreadyOnBase(root: string, base: string, probe: { readonly path: string; readonly marker: string }): boolean {
  return (showAtBase(root, base, probe.path) ?? "").includes(probe.marker);
}

export function showAtBase(root: string, base: string, path: string): string | null {
  try {
    return git(root, ["show", `${base}:${path}`]);
  } catch {
    return null;
  }
}

/** Filene som finnes på main og er endret i arbeidskopien (modified), med antall tilføyde og slettede linjer. Nye filer (added) tas ikke med: de finnes ikke på main. */
export function modifiedFilesSince(root: string, base: string): Array<{ path: string; added: number; deleted: number }> {
  const names = git(root, ["diff", "--no-renames", "--name-status", base]).split("\n").filter((l) => l.startsWith("M\t")).map((l) => l.slice(2));
  const numstat = new Map<string, { added: number; deleted: number }>();
  for (const line of git(root, ["diff", "--no-renames", "--numstat", base]).split("\n")) {
    const [add, del, path] = line.split("\t");
    if (path === undefined || add === "-" || del === "-") continue;
    numstat.set(path, { added: Number(add), deleted: Number(del) });
  }
  return names.map((path) => ({ path, added: numstat.get(path)?.added ?? 0, deleted: numstat.get(path)?.deleted ?? 0 }));
}
