import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, opendir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { KnowledgeSourceError, type KnowledgeListOptions, type KnowledgeListResult, type KnowledgeRecord, type KnowledgeSource, type KnowledgeUnchangedRecord, type SkippedRecord } from "./source.ts";

/**
 * UA-2 P0 §2: tekstbaserte filtyper vi faktisk kan parse deterministisk.
 * Ingen OCR/bilde/PDF-pipeline i P0 (§14 - Bygges IKKE).
 */
export const DEFAULT_TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".yaml", ".yml",
  ".ts", ".tsx", ".js", ".jsx", ".py", ".sql", ".html", ".css"
]);

export class PathEscapeError extends Error {
  constructor(attemptedPath: string) {
    super(`path_escapes_allowlisted_root: ${attemptedPath}`);
    this.name = "PathEscapeError";
  }
}

/** WP-D1: harde grenser for en katalogvandring - en enorm fil, en enorm katalog eller en løkke skal aldri gi ubegrenset minne/tid. */
export interface WalkLimits {
  /** Filer større enn dette leses ikke (de hoppes over med `too_large`). */
  maxFileBytes: number;
  /** Maks antall filer (lest + for store) før listingen er avkortet (`truncated`). */
  maxFiles: number;
  /** Maks katalogdybde under roten. */
  maxDepth: number;
  /**
   * Gjennomgang av PR #325 (funn 7): maks antall katalogoppføringer vandringen ser på (uavhengig av endelse), slik at en kilde med millioner av filer/kataloger ikke kan holde en synk-plass i timer. Overskrides den, er listingen avkortet
   * (`truncated`, ingenting tombstones).
   */
  maxEntries: number;
}
export const DEFAULT_WALK_LIMITS: WalkLimits = { maxFileBytes: 5 * 1024 * 1024, maxFiles: 20_000, maxDepth: 32, maxEntries: 100_000 };

export interface WalkedFile {
  /** Sti relativt til roten, med `/` som skilletegn. */
  relPath: string;
  /** Symlink-oppløst absolutt sti (alltid innenfor roten). */
  real: string;
  /** Filendelsen slik den står på oppføringen (små bokstaver, med punktum). */
  ext: string;
  size: number;
  mtime: Date;
}
export interface WalkResult {
  files: WalkedFile[];
  /** Filer over `maxFileBytes` - ikke lest. */
  oversized: WalkedFile[];
  /** `true` når listingen er ufullstendig eller ikke kan stoles på som «alt som finnes»: antallsgrensen stoppet vandringen, eller roten var TOM (se `truncated_reason`). Må ikke brukes til å tombstone. */
  truncated: boolean;
  /** Hvorfor `truncated` er satt: `max_files`/`max_entries` (grensene), `empty_listing` (en eksisterende men tom rot - f.eks. en NAS-mappe som ikke er montert - kan ikke skilles fra «alt er slettet»). Kun en kort kode. */
  truncated_reason?: "max_files" | "max_entries" | "empty_listing";
  /** Kataloger som ikke kunne leses eller lå under dybdegrensen (relativ sti + `/`): allerede lagrede dokumenter under dem skal ikke tombstones, resten av treet påvirkes ikke. */
  protected_prefixes: string[];
}

/**
 * Felles, sikker katalogvandring for filsystem-baserte kilder (filsystem, Obsidian, møtetranskripter).
 *
 * KRITISK sikkerhetsgrense: leser KUN filer hvis REELLE (symlink-oppløste) sti ligger innenfor den allowlistede roten. `path.relative` + `..`-sjekk fanger både `../`-traversal og symlinker som peker ut av
 * roten - ingen fil returneres uten denne verifikasjonen. WP-D1-tillegg: hver katalog besøkes høyst én gang (symlink-løkker innenfor roten, f.eks. `a/lenke -> ..`, ga før uendelig rekursjon), hver fil
 * listes høyst én gang selv om den nås via flere stier, og dybde/antall/størrelse er begrenset (se `WalkLimits`).
 */
export async function walkAllowlistedFiles(
  rootPath: string,
  allowedExtensions: ReadonlySet<string>,
  limits: Partial<WalkLimits> = {}
): Promise<WalkResult> {
  const { maxFileBytes, maxFiles, maxDepth, maxEntries } = { ...DEFAULT_WALK_LIMITS, ...limits };
  // Selve roten må kunne oppløses og leses: en rot som mangler (f.eks. en NAS-montering som ikke er oppe) er TOTAL svikt, aldri en tom liste som ville tombstonet alt (§5: ingen tombstoning på en feilet listing).
  let rootResolved: string;
  try {
    rootResolved = await realpath(resolve(rootPath));
    if (!(await stat(rootResolved)).isDirectory()) throw new Error("not_a_directory");
  } catch {
    throw new KnowledgeSourceError("SOURCE_UNAVAILABLE", "filesystem_root_unreadable");
  }
  const result: WalkResult = { files: [], oversized: [], truncated: false, protected_prefixes: [] };
  const visitedDirs = new Set<string>();
  const prefixOf = (dir: string): string => `${relative(rootResolved, dir).split(sep).join("/")}/`;
  const seenFiles = new Set<string>();
  let entriesSeen = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootResolved, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift() as { dir: string; depth: number };
    if (visitedDirs.has(next.dir)) continue;
    visitedDirs.add(next.dir);
    if (next.depth > maxDepth) {
      result.protected_prefixes.push(prefixOf(next.dir));
      continue;
    }
    // opendir strømmer oppføringene (minnet vokser ikke med katalogstørrelsen) og lar oss stoppe ved `maxEntries` uten å ha lest hele katalogen.
    let dir;
    try {
      dir = await opendir(next.dir);
    } catch {
      if (next.depth === 0) throw new KnowledgeSourceError("SOURCE_UNAVAILABLE", "filesystem_root_unreadable");
      result.protected_prefixes.push(prefixOf(next.dir)); // en uleselig undermappe (f.eks. lost+found): ikke bekreftet borte
      continue;
    }
    try {
    for await (const entry of dir) {
      // Skjulte filer og kataloger (.ssh, .aws, .docker, .git, .obsidian, .env-lignende ...) indekseres ALDRI (gjennomgang av PR #325, funn 3): `FORBIDDEN_SEGMENTS` sjekker bare selve rot-stien, og en hemmelighetsmappe
      // INNE i en tillatt rot ble ellers vandret og indeksert.
      // (Navn som starter med «..» er ikke skjulte filer i noen verktøykonvensjon og må fortsatt behandles som vanlige navn - et filnavn som «..notat.md» er ikke et utbrudd; se `realpathWithinRoot`.)
      if (entry.name.startsWith(".") && !entry.name.startsWith("..")) continue;
      entriesSeen += 1;
      if (entriesSeen > maxEntries) {
        result.truncated = true;
        result.truncated_reason = "max_entries";
        return result;
      }
      // En vanlig fil med en endelse vi ikke leser trenger verken realpath eller stat (kostbart ved millioner av oppføringer). Symlinker og kataloger går videre til full sjekk.
      if (entry.isFile() && !allowedExtensions.has(extname(entry.name).toLowerCase())) continue;
      const real = await realpathWithinRoot(rootResolved, join(next.dir, entry.name));
      if (real === null) continue; // finnes ikke, uleselig eller peker ut av roten - ALDRI stopp hele scanningen på én ondsinnet symlink
      let info;
      try {
        info = await stat(real);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        queue.push({ dir: real, depth: next.depth + 1 });
        continue;
      }
      if (!info.isFile()) continue; // sockets/devices/etc - aldri lest
      const ext = extname(entry.name).toLowerCase();
      if (!allowedExtensions.has(ext)) continue;
      const relPath = relative(rootResolved, real).split(sep).join("/");
      if (seenFiles.has(relPath)) continue;
      if (result.files.length + result.oversized.length >= maxFiles) {
        result.truncated = true;
        result.truncated_reason = "max_files";
        return result;
      }
      seenFiles.add(relPath);
      const file: WalkedFile = { relPath, real, ext, size: info.size, mtime: info.mtime };
      if (info.size > maxFileBytes) result.oversized.push(file);
      else result.files.push(file);
    }
    } catch {
      // En lesefeil midt i katalogen (I/O-feil, NAS som detter ut): det vi har sett så langt beholdes, men katalogen er IKKE bekreftet fullstendig -> ingen tombstoning under den.
      if (next.depth === 0) throw new KnowledgeSourceError("SOURCE_UNAVAILABLE", "filesystem_root_unreadable");
      result.protected_prefixes.push(prefixOf(next.dir));
    } finally {
      await dir.close().catch(() => undefined);
    }
  }
  // En eksisterende men TOM rot (ingen filer overhodet) kan ikke skilles fra en NAS-mappe som ikke er montert: listingen regnes som ufullstendig, så ingenting tombstones (gjennomgang av PR #325, funn 6).
  if (!result.truncated && result.files.length === 0 && result.oversized.length === 0) {
    result.truncated = true;
    result.truncated_reason = "empty_listing";
  }
  return result;
}

/** Symlink-oppløst sti hvis den ligger innenfor roten (eller er roten); `null` ellers (finnes ikke / uleselig / peker ut av roten). */
async function realpathWithinRoot(rootResolved: string, candidatePath: string): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(candidatePath);
  } catch {
    return null;
  }
  const rel = relative(rootResolved, real);
  if (rel === "") return real;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null; // (et filnavn som «..notat.md» er IKKE et utbrudd)
  return real;
}

export interface FilesystemSourceOptions {
  allowedExtensions?: ReadonlySet<string>;
  limits?: Partial<WalkLimits>;
  /**
   * WP-UA2a (pkt 4): en fil endret de siste `racy_window_ms` millisekundene får ingen versjonsmarkør (leses i sin helhet, og markøren settes først når filen har vært uendret en stund). Filsystemer og NAS-er har grov tidsstempelnøyaktighet (1-2 sekunder), og en endring i
   * samme tidsstempelsekund som forrige lesing ville ellers ikke endre (størrelse, mtime). Samme tankegang som git sin «racy timestamp»-regel. Standard 5000; 0 slår regelen av (kun tidspunkt i fremtiden nektes en markør).
   */
  racy_window_ms?: number;
}

/** WP-UA2a (pkt 4): standard for `racy_window_ms`. */
export const DEFAULT_RACY_WINDOW_MS = 5_000;

/**
 * WP-UA2a (pkt 4): filens endringsmarkør = størrelse og mtime (ISO-tekst med millisekunder) fra vandringens `stat` (ingen ekstra I/O). Markøren er tatt FØR innholdet leses, så en fil som endres mellom vandring og lesing får en markør som er eldre enn innholdet (aldri nyere): neste synk ser en annen
 * mtime og leser på nytt. Ingen markør når mtime ikke kan brukes eller er for ny (se `racy_window_ms`; en mtime i fremtiden, f.eks. skjev klokke på en NAS, regnes som ny). En endring som holder både størrelse og mtime uendret (verktøy som setter mtime tilbake) er usynlig for markøren og
 * fanges av den tvungne fulle lesingen (`JARVIS_KNOWLEDGE_FULL_RESYNC_HOURS`).
 * mtime er ISO-tekst, ikke et tall: et 13-sifret millisekundtall er et kortnummer-kandidat for hemmelighetsskanneren (Luhn) og ca. hver tiende fil ville fått en markør som aldri lagres.
 */
export function fsSourceVersion(file: { size: number; mtime: Date }, nowMs: number, racyWindowMs: number): string | undefined {
  const mtimeMs = file.mtime.getTime();
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(file.size)) return undefined;
  if (nowMs - mtimeMs < racyWindowMs) return undefined; // for ny (og en mtime i fremtiden: differansen er negativ, også med vindu 0)
  return `fs-v1:${file.size}:${file.mtime.toISOString()}`;
}

/**
 * Leser en fil som er funnet av vandringen. `null` = filen skal hoppes over (vokste forbi grensen siden `stat`, eller har NUL-byte = binærinnhold som Postgres ikke kan lagre som tekst).
 *
 * Gjennomgang av PR #325 (funn 2): vandringen lister først og leser etterpå, så filen kan være byttet ut i mellomtiden (TOCTOU). Derfor åpnes den med `O_NOFOLLOW` (siste ledd kan ikke være en symlink) og `O_NONBLOCK` (en FIFO
 * blokkerer ikke `open`), `fstat` på den ÅPNE filen må vise en vanlig fil (aldri FIFO/enhet/katalog), størrelsen sjekkes på det åpne håndtaket, og den åpne filens sanne sti (`/proc/self/fd/<fd>`, ellers en ny `realpath`) må være
 * NØYAKTIG den vandringen listet - en mellomliggende katalog som er byttet mot en symlink ut av roten gir en annen sti og filen leses ikke. Leses aldri mer enn `maxFileBytes + 1` byte.
 */
export async function readWalkedFile(file: WalkedFile, maxFileBytes: number): Promise<{ text: string } | { skip: "too_large" | "binary_content" | "unreadable" }> {
  let handle;
  try {
    handle = await open(file.real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return { skip: "unreadable" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { skip: "unreadable" };
    if (info.size > maxFileBytes) return { skip: "too_large" };
    if (!(await openedPathIs(handle.fd, file.real))) return { skip: "unreadable" };
    const buf = Buffer.allocUnsafe(Math.min(info.size, maxFileBytes) + 1);
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await handle.read(buf, filled, buf.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > maxFileBytes) return { skip: "too_large" };
    const content = buf.subarray(0, filled);
    if (content.includes(0)) return { skip: "binary_content" };
    return { text: content.toString("utf8") };
  } catch {
    return { skip: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Er den ÅPNE filen (fd) fortsatt filen på den listede, symlink-oppløste stien? Linux: `/proc/self/fd`; ellers (ingen /proc) en ny `realpath` etter åpning. */
async function openedPathIs(fd: number, expected: string): Promise<boolean> {
  try {
    return (await realpath(`/proc/self/fd/${fd}`)) === expected;
  } catch {
    // ingen /proc (ikke-Linux): fall tilbake til en ny sanne-sti-sjekk etter at filen er åpnet
  }
  try {
    return (await realpath(expected)) === expected;
  } catch {
    return false;
  }
}

/**
 * Generell filesystem-kilde - IKKE NAS-spesifikk (§2). En NAS-mount er bare
 * en `rootPath` denne kan lese; ingen egen NAS-domenelogikk noe sted.
 *
 * Sikkerhetsgrensene (rot-allowlist, traversal/symlink-escape, løkker, størrelse) ligger i `walkAllowlistedFiles`. WP-D1: filer over størrelsesgrensen og binærfiler hoppes over som
 * `UNSUPPORTED_CONTENT` (beskyttet mot tombstoning), og en avkortet vandring gir en `partial` listing (ingenting tombstones på grunnlag av en ufullstendig oversikt).
 */
export class FilesystemKnowledgeSource implements KnowledgeSource {
  readonly source_type = "filesystem";
  readonly source_instance_id: string;
  private readonly rootResolved: string;
  private readonly allowedExtensions: ReadonlySet<string>;
  private readonly limits: WalkLimits;
  private readonly racyWindowMs: number;

  constructor(
    private readonly rootPath: string,
    sourceInstanceId?: string,
    allowedExtensionsOrOptions: ReadonlySet<string> | FilesystemSourceOptions = DEFAULT_TEXT_EXTENSIONS
  ) {
    this.rootResolved = resolve(rootPath);
    this.source_instance_id = sourceInstanceId ?? `fs:${this.rootResolved}`;
    const options: FilesystemSourceOptions = allowedExtensionsOrOptions instanceof Set ? { allowedExtensions: allowedExtensionsOrOptions } : (allowedExtensionsOrOptions as FilesystemSourceOptions);
    this.allowedExtensions = options.allowedExtensions ?? DEFAULT_TEXT_EXTENSIONS;
    this.limits = { ...DEFAULT_WALK_LIMITS, ...(options.limits ?? {}) };
    const racy = options.racy_window_ms;
    this.racyWindowMs = typeof racy === "number" && Number.isFinite(racy) && racy >= 0 ? Math.min(Math.floor(racy), 3_600_000) : DEFAULT_RACY_WINDOW_MS;
  }

  /**
   * WP-UA2a (pkt 4): `options.known` (relativ sti -> lagret markør, gitt av synk-tjenesten KUN når synk-tilstanden er på) lar en fil hvis (størrelse, mtime) er byte-lik den lagrede besvares «uendret» UTEN å åpne og lese den. Vandringen (sikkerhetsgrensene, tak, `partial`/
   * `protected_prefixes`) er uendret; en endret fil leses med de samme kontrollene som før, og en fil som mangler i vandringen tombstones som før.
   */
  async list(options: KnowledgeListOptions = {}): Promise<KnowledgeListResult> {
    const walk = await walkAllowlistedFiles(this.rootResolved, this.allowedExtensions, this.limits);
    const records: KnowledgeRecord[] = [];
    const unchanged: KnowledgeUnchangedRecord[] = [];
    const skipped: SkippedRecord[] = walk.oversized.map((f) => ({ external_id: f.relPath, reason: "UNSUPPORTED_CONTENT" as const, detail: "too_large" }));
    const nowMs = Date.now();
    for (const file of walk.files) {
      const version = fsSourceVersion(file, nowMs, this.racyWindowMs);
      if (version !== undefined && options.known?.get(file.relPath) === version) {
        unchanged.push({
          external_id: file.relPath,
          canonical_uri: file.real,
          title: file.relPath,
          content_type: contentTypeFor(file.ext),
          modified_at: file.mtime.toISOString(),
          metadata: { extension: file.ext, size_bytes: file.size },
          source_version: version
        });
        continue;
      }
      const read = await readWalkedFile(file, this.limits.maxFileBytes);
      if ("skip" in read) {
        skipped.push({ external_id: file.relPath, reason: read.skip === "unreadable" ? "SOURCE_UNAVAILABLE" : "UNSUPPORTED_CONTENT", detail: read.skip });
        continue;
      }
      records.push({
        source_type: this.source_type,
        source_instance_id: this.source_instance_id,
        external_id: file.relPath,
        canonical_uri: file.real,
        title: file.relPath,
        content: read.text,
        content_type: contentTypeFor(file.ext),
        content_hash: createHash("sha256").update(read.text).digest("hex"),
        modified_at: file.mtime.toISOString(),
        metadata: { extension: file.ext, size_bytes: file.size },
        ...(version !== undefined ? { source_version: version } : {})
      });
    }
    return {
      records, skipped,
      ...(walk.truncated ? { listing: "partial" as const } : {}),
      ...(walk.protected_prefixes.length > 0 ? { protected_prefixes: walk.protected_prefixes } : {}),
      ...(unchanged.length > 0 ? { unchanged } : {})
    };
  }
}

function contentTypeFor(ext: string): string {
  switch (ext) {
    case ".md":
    case ".markdown":
      return "text/markdown";
    case ".json":
      return "application/json";
    case ".yaml":
    case ".yml":
      return "application/yaml";
    case ".html":
      return "text/html";
    case ".css":
      return "text/css";
    default:
      return "text/plain";
  }
}
