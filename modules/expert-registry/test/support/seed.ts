import { createHash } from "node:crypto";
import type pg from "pg";
import { inTenantTx, type RegistryDb } from "./db.ts";

/**
 * WP-EX0b: hjelpere som setter inn rader registeret selv ikke skriver i del a (eval-dossier, godkjenning, tilbakekall, bruk, publisering). Alt går mot de ekte tabellene og de ekte triggerne: kun godkjenningsraden settes inn som admin
 * (godkjenningsporten og signeringsenheten er del b), og den leses av publiseringssperren under invoker-RLS som en vanlig rad. Aldri personnavn, aldri hemmeligheter.
 */
export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const ENVELOPE_DOMAIN = "jarvis.expertise.eval-envelope/v1\n";
export const envelopeDigestOf = (json: string): string => sha256(`${ENVELOPE_DOMAIN}${json}`);

export type Space = "personal" | "business";

export interface VersionRef {
  readonly tenant: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly space: Space;
}

let counter = 0;
/** Unik, mønster-gyldig id (tellerbasert, deterministisk innen en kjøring). */
export const uid = (prefix: string): string => `${prefix}-${(counter += 1).toString(36)}`;

/** Kjører `fn` som `jarvis_app` i en tenant-transaksjon (en egen tilkobling fra poolen). */
export async function asApp<T>(db: RegistryDb, tenant: string | null, fn: (client: pg.PoolClient) => Promise<T>, spaces: readonly string[] | null = ["personal", "business"]): Promise<T> {
  const client = await db.appPool.connect();
  try {
    return await inTenantTx(client, tenant, () => fn(client), spaces);
  } finally {
    client.release();
  }
}

export interface DossierInput {
  readonly eval_id?: string;
  readonly gate_ok?: boolean;
  readonly envelope_json?: string;
  readonly key?: string;
}

export async function insertDossier(client: pg.ClientBase, ref: VersionRef, input: DossierInput = {}): Promise<{ eval_id: string; digest: string }> {
  const eval_id = input.eval_id ?? uid("dossier");
  const json = input.envelope_json ?? JSON.stringify({ kind: "dossier", note: "synthetic", id: eval_id });
  const digest = envelopeDigestOf(json);
  await client.query(
    `INSERT INTO expert_evals (tenant_id, eval_id, expert_id, version_id, memory_space_id, row_kind, envelope_json, envelope_digest, gate_ok, gate_codes, actor_ref, source, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, 'dossier', $6, $7, $8, '{}', 'user:person-a', 'test', $9)`,
    [ref.tenant, eval_id, ref.expert_id, ref.version_id, ref.space, json, digest, input.gate_ok ?? true, input.key ?? `dossier:${eval_id}`]
  );
  return { eval_id, digest };
}

export interface ApprovalInput {
  readonly nonce: string;
  readonly request_digest: string;
  readonly device?: string;
  readonly policy_version?: number;
  readonly tool_id?: string;
  readonly action?: string;
  readonly contract_version?: number | null;
}

/** Godkjenningsraden slik godkjenningsporten ville forbrukt den (v2-bindingen); settes inn som admin (RLS omgås bevisst: porten er del b). */
export async function insertApproval(admin: pg.Pool, tenant: string, input: ApprovalInput): Promise<void> {
  const v2 = input.contract_version === undefined ? 2 : input.contract_version;
  await admin.query(
    `INSERT INTO approvals (nonce, tenant_id, action, parameters, approving_device_id, expires_at, tool_id, contract_version, policy_version, request_digest, approver_epoch)
     VALUES ($1, $2, $3, '{}'::jsonb, $4, now() + interval '1 hour', $5, $6, $7, $8, $9)`,
    [input.nonce, tenant, input.action ?? "publish_version", input.device ?? "device-1", input.tool_id ?? "expertise", v2, v2 === null ? null : (input.policy_version ?? 7), v2 === null ? null : input.request_digest, v2 === null ? null : 1]
  );
}

export async function insertRecall(client: pg.ClientBase, ref: VersionRef, over: { recall_id?: string; reason?: string; key?: string } = {}): Promise<string> {
  const recall_id = over.recall_id ?? uid("recall");
  await client.query(
    `INSERT INTO expert_recall_events (tenant_id, recall_id, expert_id, version_id, memory_space_id, reason, plan_digest, impact_count, actor_ref, source, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'user:person-a', 'test', $8)`,
    [ref.tenant, recall_id, ref.expert_id, ref.version_id, ref.space, over.reason ?? "factual_defect", sha256(`plan:${recall_id}`), over.key ?? `recall:${recall_id}`]
  );
  return recall_id;
}

export async function insertUsage(client: pg.ClientBase, ref: VersionRef, over: { event_id?: string } = {}): Promise<string> {
  const event_id = over.event_id ?? uid("usage");
  await client.query(
    `INSERT INTO expert_usage_events (tenant_id, event_id, expert_id, version_id, memory_space_id, kind, action_class, binding, risk_class, company_ref, occurred_at, audit_ref, actor_ref, source)
     VALUES ($1, $2, $3, $4, $5, 'output', NULL, false, 'low', NULL, '2026-11-26T12:00:00.000Z', $6, 'service:system', 'test')`,
    [ref.tenant, event_id, ref.expert_id, ref.version_id, ref.space, `audit-${event_id}`]
  );
  return event_id;
}

export interface PublishProof {
  readonly nonce: string;
  readonly request_digest: string;
  readonly device: string;
  readonly policy_version: number;
  readonly dossier_digest: string;
  readonly constitution_version?: number;
  readonly constitution_digest?: string;
  readonly target_scope?: string;
  readonly key?: string;
}

/** Den rå `published`-raden (databasen setter seq, hasher og tid selv). */
export async function insertPublished(client: pg.ClientBase, ref: VersionRef, proof: PublishProof): Promise<void> {
  await client.query(
    `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, approval_nonce, request_digest, approver_device_id, policy_version, dossier_digest, constitution_version, constitution_digest, target_scope, actor_ref, source, idempotency_key)
     VALUES ($1, $2, $3, $4, 'published', $5, $6, $7, $8, $9, $10, $11, $12, 'user:person-a', 'test', $13)`,
    [
      ref.tenant, ref.expert_id, ref.version_id, ref.space, proof.nonce, proof.request_digest, proof.device, proof.policy_version, proof.dossier_digest, proof.constitution_version ?? 1,
      proof.constitution_digest ?? sha256("constitution"), proof.target_scope ?? "company", proof.key ?? `publish:${proof.nonce}`
    ]
  );
}

export async function insertRecalled(client: pg.ClientBase, ref: VersionRef, recall_id: string, reason = "factual_defect", key?: string): Promise<void> {
  await client.query(
    `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, recall_reason, recall_id, actor_ref, source, idempotency_key)
     VALUES ($1, $2, $3, $4, 'recalled', $5, $6, 'user:person-a', 'test', $7)`,
    [ref.tenant, ref.expert_id, ref.version_id, ref.space, reason, recall_id, key ?? `recalled:${recall_id}`]
  );
}

export async function insertFreshness(client: pg.ClientBase, ref: VersionRef, outcome: "verified" | "failed" | "source_changed", key?: string): Promise<void> {
  await client.query(
    `INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, freshness_outcome, actor_ref, source, idempotency_key)
     VALUES ($1, $2, $3, $4, 'freshness_checked', $5, 'service:system', 'test', $6)`,
    [ref.tenant, ref.expert_id, ref.version_id, ref.space, outcome, key ?? uid(`fresh-${outcome}`)]
  );
}

/** Hele veien til en publisert versjon (dossier, godkjenning, `published`-rad) i to transaksjoner: godkjenningen settes inn som admin først. Returnerer beviset. */
export async function publishViaGate(db: RegistryDb, ref: VersionRef): Promise<PublishProof> {
  const nonce = uid("nonce-publish").replace("-", "") + "00000000";
  const request_digest = sha256(`request:${ref.version_id}:${nonce}`);
  const dossier = await asApp(db, ref.tenant, (client) => insertDossier(client, ref));
  await insertApproval(db.adminPool, ref.tenant, { nonce, request_digest });
  const proof: PublishProof = { nonce, request_digest, device: "device-1", policy_version: 7, dossier_digest: dossier.digest };
  await asApp(db, ref.tenant, (client) => insertPublished(client, ref, proof));
  return proof;
}

/** Kjører en spørring som admin med triggere og fremmednøkler av (`session_replication_role = replica`): kun for å simulere en administrator som tukler. */
export async function tamper(db: RegistryDb, sql: string, params: unknown[] = []): Promise<number> {
  const admin = await db.connect("admin");
  try {
    await admin.query("SET session_replication_role = replica");
    const r = await admin.query(sql, params);
    return r.rowCount ?? 0;
  } finally {
    await admin.end();
  }
}
