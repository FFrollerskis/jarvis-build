import { mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AUDIT_DOMAINS, type AuditDomain } from "./hash.ts";
import type { CheckpointRecord, CheckpointSink, SinkListing } from "./types.ts";

/**
 * WP-MC13b: den ENKLE filsinken (test-/enkelvariant): én JSONL-fil pr. (tenant, domene) i en mappe utenfor databasen, kun tilføyelse med fsync. Den beviser en avkorting eller omskriving av databasen som ikke også
 * rører filen. Den beviser IKKE noe mot en angriper som når filsystemet (samme vert, samme bruker eller root), den er ikke uforanderlig (ingen WORM) og ikke på en separat konto. Det krever en ekstern sink (eierbeslutning).
 */
const FILE_PATTERN = /^([A-Za-z0-9_-]+)\.(tenant|platform|security)\.jsonl$/;
const HEX = /^[0-9a-f]{64}$/;
const DIGITS = /^(0|[1-9][0-9]{0,18})$/;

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
    && text(r.genesis_legacy_max) && DIGITS.test(r.genesis_legacy_max) && text(r.created_at) && optional(r.signer_id) && optional(r.signature_alg) && optional(r.signature);
}

export class FileCheckpointSink implements CheckpointSink {
  readonly sinkId = "file";

  constructor(private readonly dir: string) {}

  private path(tenantId: string, domain: AuditDomain): string {
    return join(this.dir, fileName(tenantId, domain));
  }

  async list(tenantId: string, domain: AuditDomain): Promise<SinkListing> {
    let text: string;
    try {
      text = await readFile(this.path(tenantId, domain), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { records: [], unreadable: 0 };
      throw err;
    }
    const records: CheckpointRecord[] = [];
    let unreadable = 0;
    for (const line of text.split("\n")) {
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

  async append(record: CheckpointRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.path(record.tenant_id, record.audit_domain);
    const existing = await this.list(record.tenant_id, record.audit_domain);
    // Idempotent: samme grense skrives én gang. En annen rot for samme grense skrives ALDRI over (verifiseringen melder avviket).
    if (existing.records.some((r) => r.to_seq === record.to_seq)) return;
    const handle = await open(file, "a+", 0o600);
    try {
      const size = (await handle.stat()).size;
      let prefix = "";
      if (size > 0) {
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = "\n";
      }
      await handle.appendFile(`${prefix}${JSON.stringify(record)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async scopes(): Promise<readonly { tenant_id: string; audit_domain: AuditDomain }[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: { tenant_id: string; audit_domain: AuditDomain }[] = [];
    for (const name of names) {
      const match = FILE_PATTERN.exec(name);
      const domain = match?.[2] as AuditDomain | undefined;
      if (!match?.[1] || !domain || !AUDIT_DOMAINS.includes(domain)) continue;
      out.push({ tenant_id: Buffer.from(match[1], "base64url").toString("utf8"), audit_domain: domain });
    }
    return out;
  }

  async checkWritable(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const probe = join(this.dir, `.probe-${process.pid}`);
    await writeFile(probe, "ok\n", { mode: 0o600 });
    await rm(probe, { force: true });
  }
}
