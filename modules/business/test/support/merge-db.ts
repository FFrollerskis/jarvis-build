import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/** WP-JX4b: delt oppsett for merge-testene: ekte Postgres, migrasjonene, en NOSUPERUSER/NOBYPASSRLS-runtimerolle (RLS gjelder) og såing av hver barnetabell. Kun syntetiske verdier. */
export interface MergeDb {
  admin: pg.Pool;
  app: pg.Pool;
  stop: () => Promise<void>;
}

export const OWNER = "person-jx4b-owner";

export async function startMergeDb(label: string): Promise<MergeDb> {
  const dir = await mkdtemp(join(tmpdir(), `jarvis-pg-jx4b-${label}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_jx4b_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_jx4b_rt");
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  const app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_jx4b_rt", password: "pw2" });
  return {
    admin,
    app,
    stop: async () => {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}

export async function seedTenant(admin: pg.Pool, tenant: string): Promise<void> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [OWNER, tenant]);
  for (const space of ["personal", "business"]) await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
}

export async function seedCompany(admin: pg.Pool, tenant: string, id: string, fields: { name?: string; domain?: string | null; space?: string; createdAt?: string } = {}): Promise<string> {
  await admin.query(
    "INSERT INTO business_companies (company_id, tenant_id, memory_space_id, name, domain, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()), COALESCE($6, now()))",
    [id, tenant, fields.space ?? "business", fields.name ?? `Selskap ${id}`, fields.domain ?? null, fields.createdAt ?? null]
  );
  return id;
}

export async function seedContact(admin: pg.Pool, tenant: string, id: string, fields: { name?: string; company?: string | null; email?: string | null; phone?: string | null; space?: string; createdAt?: string } = {}): Promise<string> {
  await admin.query(
    "INSERT INTO business_contacts (contact_id, tenant_id, memory_space_id, company_id, name, email, phone, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now()), COALESCE($8, now()))",
    [id, tenant, fields.space ?? "business", fields.company ?? null, fields.name ?? `Kontakt ${id}`, fields.email ?? null, fields.phone ?? null, fields.createdAt ?? null]
  );
  return id;
}

export interface ChildLink {
  company?: string | null;
  contact?: string | null;
  space?: string;
}

let sequence = 0;
const next = (): number => (sequence += 1);

/** Én rad pr barnetabell, koblet til selskapet og kontakten. Returnerer (tabell -> nøkkelen) slik testene kan peke på raden. */
export const CHILD_SEEDERS: Record<string, (admin: pg.Pool, tenant: string, link: ChildLink) => Promise<string[]>> = {
  business_contacts: async (admin, tenant, link) => {
    const id = `jx4b-ct-child-${next()}`;
    await seedContact(admin, tenant, id, { company: link.company ?? null, ...(link.space !== undefined ? { space: link.space } : {}) });
    return [id];
  },
  business_leads: async (admin, tenant, link) => {
    const id = `jx4b-ld-${next()}`;
    await admin.query("INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, contact_id, title) VALUES ($1, $2, $3, $4, $5, 'Lead')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  business_opportunities: async (admin, tenant, link) => {
    const id = `jx4b-op-${next()}`;
    await admin.query("INSERT INTO business_opportunities (opportunity_id, tenant_id, memory_space_id, company_id, contact_id, title) VALUES ($1, $2, $3, $4, $5, 'Mulighet')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  business_activities: async (admin, tenant, link) => {
    const id = `jx4b-ac-${next()}`;
    await admin.query("INSERT INTO business_activities (activity_id, tenant_id, memory_space_id, company_id, contact_id, activity_type, summary) VALUES ($1, $2, $3, $4, $5, 'note', 'Notat')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  business_followups: async (admin, tenant, link) => {
    const id = `jx4b-fu-${next()}`;
    await admin.query("INSERT INTO business_followups (followup_id, tenant_id, memory_space_id, company_id, contact_id, title, due_at) VALUES ($1, $2, $3, $4, $5, 'Oppfolging', now())", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  business_open_loops: async (admin, tenant, link) => {
    const id = `jx4b-ol-${next()}`;
    await admin.query(
      "INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, company_id, contact_id, loop_type, detection_key, reason) VALUES ($1, $2, $3, $4, $5, 'overdue_followup', $1, 'Forfalt')",
      [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]
    );
    return [id];
  },
  support_tickets: async (admin, tenant, link) => {
    const id = `jx4b-tk-${next()}`;
    await admin.query("INSERT INTO support_tickets (ticket_id, tenant_id, memory_space_id, company_id, contact_id, subject) VALUES ($1, $2, $3, $4, $5, 'Sak')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  contracts: async (admin, tenant, link) => {
    const id = `jx4b-co-${next()}`;
    await admin.query("INSERT INTO contracts (contract_id, tenant_id, memory_space_id, company_id, contact_id, title) VALUES ($1, $2, $3, $4, $5, 'Avtale')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  product_items: async (admin, tenant, link) => {
    const id = `jx4b-pi-${next()}`;
    await admin.query("INSERT INTO product_items (item_id, tenant_id, memory_space_id, company_id, contact_id, item_type, title) VALUES ($1, $2, $3, $4, $5, 'bug_report', 'Punkt')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  operations_vendors: async (admin, tenant, link) => {
    const id = `jx4b-vn-${next()}`;
    await admin.query("INSERT INTO operations_vendors (vendor_id, tenant_id, memory_space_id, company_id, contact_id, name) VALUES ($1, $2, $3, $4, $5, 'Leverandor')", [id, tenant, link.space ?? "business", link.company ?? null, link.contact ?? null]);
    return [id];
  },
  product_usage_accounts: async (admin, tenant, link) => {
    const ref = `jx4bacct-${next()}`;
    await admin.query(
      "INSERT INTO product_usage_accounts (tenant_id, memory_space_id, account_ref, company_id, linked_at) VALUES ($1, $2, $3, $4::text, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)",
      [tenant, link.space ?? "business", ref, link.company ?? null]
    );
    return [ref];
  },
  business_churn_assessments: async (admin, tenant, link) => {
    if (link.company === undefined || link.company === null) return [];
    const ref = `jx4bchurn-${next()}`;
    await admin.query("INSERT INTO product_usage_accounts (tenant_id, memory_space_id, account_ref, company_id, linked_at) VALUES ($1, $2, $3, NULL, NULL)", [tenant, link.space ?? "business", ref]);
    await admin.query(
      "INSERT INTO business_churn_assessments (tenant_id, memory_space_id, account_ref, company_id, rule_version, risk_score, risk_level, signals, metrics) VALUES ($1, $2, $3, $4, 'churn_risk_v1', 10, 'low', '[]', '{}')",
      [tenant, link.space ?? "business", ref, link.company]
    );
    return [ref, "churn_risk_v1"];
  },
  conversation_identities: async (admin, tenant, link) => {
    const id = `jx4b-id-${next()}`;
    await admin.query("INSERT INTO conversation_identities (identity_id, tenant_id, memory_space_id, linked_business_contact_id) VALUES ($1, $2, $3, $4)", [id, tenant, link.space ?? "business", link.contact ?? null]);
    return [id];
  }
};

/** Alle radene i alle tabellene en merge kan berøre (samt pekerne), som tekst: merge + split skal gi nøyaktig samme bilde. Ledger, endringslogg og revisjon vokser med vilje og er ikke med. */
export async function snapshot(admin: pg.Pool, tenant: string): Promise<string> {
  const parts: string[] = [];
  for (const table of ["business_companies", ...Object.keys(CHILD_SEEDERS), "consent_decisions"]) {
    const { rows } = await admin.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.tenant_id = $1 ORDER BY to_jsonb(t)::text`, [tenant]);
    parts.push(`${table}:${rows.map((r) => JSON.stringify((r as { row: unknown }).row)).join("\n")}`);
  }
  return parts.join("\n\n");
}
