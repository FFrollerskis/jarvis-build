import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { AUDIT_DOMAINS, type AuditDomain } from "./hash.ts";
import type { CheckpointRecord, CheckpointSink, SinkListing, SinkScopes } from "./types.ts";

/**
 * WP-MC13b: den ENKLE filsinken (test-/enkelvariant): én JSONL-fil pr. (tenant, domene) i en mappe utenfor databasen, kun tilføyelse med fsync, og en kvitteringsfil eieren lager (`SINK_MARKER`). Den beviser en avkorting
 * eller omskriving av databasen som ikke også rører filen. Den beviser IKKE noe mot en angriper som når filsystemet (samme vert, samme bruker eller root), den er ikke uforanderlig (ingen WORM) og ikke på en separat
 * konto. Det krever en ekstern sink (eierbeslutning). Symlenker følges ikke, og en mappe andre kan skrive i brukes ikke.
 */
const FILE_PATTERN = /^([A-Za-z0-9_-]+)\.(tenant|platform|security)\.jsonl$/;
const HEX = /^[0-9a-f]{64}$/;
const DIGITS = /^(0|[1-9][0-9]{0,18})$/;
/** Tegn som aldri hører hjemme i en tenant-id (kontrolltegn og linjeskift): et filnavn som gir slike er ikke skrevet av Jarvis. */
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
export const SINK_MARKER = ".jarvis-audit-sink.json";
const MARKER_FORMAT = "jarvis-audit-sink-v1";

export class SinkUnsafeError extends Error {
  constructor(readonly code: "sink_dir_unsafe" | "sink_file_unsafe") {
    super(code);
    this.name = "SinkUnsafeError";
  }
}

function fileName(tenantId: string, domain: AuditDomain): string {
  return `${Buffer.from(tenantId, "utf8").toString("base64url")}.${domain}.jsonl`;
}

function isRecord(value: unknown, tenantId: string, domain: AuditDomain): value is CheckpointRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string";
  const optional = (v: unknown): boolean => v === null || text(v);
  return r.tenant_id === tenantId && r.audit_domain === domain
    && text(r.from_seq) && DIGITS.test(r.from_seq) && text(r.to_seq) && DIGITS.test(r.to_seq) && text(r.root_hash) && HEX.test(r.root_hash)
    && text(r.genesis_legacy_max) && DIGITS.test(r.genesis_legacy_max) && text(r.genesis_digest) && HEX.test(r.genesis_digest) && text(r.created_at)
    && optional(r.signer_id) && optional(r.signature_alg) && optional(r.signature);
}

/** Åpner en ordinær fil uten å følge en symlenke (og uten å bli hengende på en FIFO). */
async function openRegular(path: string, flags: number, mode?: number): Promise<FileHandle> {
  const handle = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
  try {
    if (!(await handle.stat()).isFile()) throw new SinkUnsafeError("sink_file_unsafe");
  } catch (err) {
    await handle.close();
    throw err;
  }
  return handle;
}

async function readRegular(path: string): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await openRegular(path, constants.O_RDONLY);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export class FileCheckpointSink implements CheckpointSink {
  readonly sinkId = "file";

  constructor(private readonly dir: string) {}

  private path(tenantId: string, domain: AuditDomain): string {
    return join(this.dir, fileName(tenantId, domain));
  }

  /** `false` når mappen ikke finnes; kaster hvis den finnes, men ikke er en mappe kun eieren kan skrive i. */
  private async dirExists(): Promise<boolean> {
    let stats;
    try {
      stats = await lstat(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    if (!stats.isDirectory() || (stats.mode & 0o022) !== 0) throw new SinkUnsafeError("sink_dir_unsafe");
    return true;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.dirExists();
  }

  async list(tenantId: string, domain: AuditDomain): Promise<SinkListing> {
    if (!(await this.dirExists())) return { records: [], unreadable: 0 };
    const text = await readRegular(this.path(tenantId, domain));
    const records: CheckpointRecord[] = [];
    let unreadable = 0;
    for (const line of (text ?? "").split("\n")) {
      if (line === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed, tenantId, domain)) records.push(parsed);
        else unreadable += 1;
      } catch {
        unreadable += 1;
      }
    }
    return { records, unreadable };
  }

  async append(records: readonly CheckpointRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    await this.ensureDir();
    const groups = new Map<string, CheckpointRecord[]>();
    for (const record of records) {
      const key = this.path(record.tenant_id, record.audit_domain);
      groups.set(key, [...(groups.get(key) ?? []), record]);
    }
    let written = 0;
    for (const [file, group] of groups) {
      const first = group[0]!;
      // Idempotent: samme grense skrives én gang. En annen rot for samme grense skrives ALDRI over (verifiseringen melder avviket).
      const seen = new Set((await this.list(first.tenant_id, first.audit_domain)).records.map((r) => r.to_seq));
      const fresh: CheckpointRecord[] = [];
      for (const record of group) {
        if (seen.has(record.to_seq)) continue;
        seen.add(record.to_seq);
        fresh.push(record);
      }
      if (fresh.length === 0) continue;
      const handle = await openRegular(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT, 0o600);
      try {
        const size = (await handle.stat()).size;
        let prefix = "";
        if (size > 0) {
          const last = Buffer.alloc(1);
          await handle.read(last, 0, 1, size - 1);
          if (last[0] !== 0x0a) prefix = "\n";
        }
        await handle.appendFile(`${prefix}${fresh.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      written += fresh.length;
    }
    return written;
  }

  async scopes(): Promise<SinkScopes> {
    if (!(await this.dirExists())) return { scopes: [], rejected: 0 };
    const scopes: { tenant_id: string; audit_domain: AuditDomain }[] = [];
    let rejected = 0;
    for (const name of await readdir(this.dir)) {
      if (name.startsWith(".") || !name.endsWith(".jsonl")) continue;
      const match = FILE_PATTERN.exec(name);
      const domain = match?.[2] as AuditDomain | undefined;
      const tenantId = match?.[1] ? Buffer.from(match[1], "base64url").toString("utf8") : "";
      // kun navn Jarvis selv kan ha skrevet: kanonisk koding, ingen kontrolltegn
      if (!match?.[1] || !domain || !AUDIT_DOMAINS.includes(domain) || fileName(tenantId, domain) !== name || CONTROL_CHARS.test(tenantId)) rejected += 1;
      else scopes.push({ tenant_id: tenantId, audit_domain: domain });
    }
    return { scopes, rejected };
  }

  async isAcknowledged(): Promise<boolean> {
    if (!(await this.dirExists())) return false;
    const text = await readRegular(join(this.dir, SINK_MARKER));
    if (text === null) return false;
    try {
      return (JSON.parse(text) as { format?: unknown }).format === MARKER_FORMAT;
    } catch {
      return false;
    }
  }

  async acknowledge(): Promise<void> {
    await this.ensureDir();
    const handle = await openRegular(join(this.dir, SINK_MARKER), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ format: MARKER_FORMAT, acknowledged_at: new Date().toISOString() })}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async revokeAcknowledgement(): Promise<void> {
    await rm(join(this.dir, SINK_MARKER), { force: true });
  }

  async checkWritable(): Promise<void> {
    await this.ensureDir();
    const probe = join(this.dir, `.probe-${process.pid}`);
    await rm(probe, { force: true });
    const handle = await open(probe, "wx", 0o600);
    try {
      await handle.writeFile("ok\n");
    } finally {
      await handle.close();
    }
    await rm(probe, { force: true });
  }
}
