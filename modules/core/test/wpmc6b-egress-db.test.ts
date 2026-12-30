import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AiEgressCheck } from "@jarvis/contracts";
import {
  AI_EGRESS_AUDIT_DB_TIMEOUT_MS, AI_EGRESS_AUDIT_WAIT_MS, AI_EGRESS_GATE_TIMEOUT_MS, AiEgressGate, AiEgressStoreError, PgAiEgressAuditSink, PgAiEgressReader, appendOrgModelPolicy, listAiProviderRegistry, listOrgModelPolicies, listSubprocessors, publishRegistryVersion,
  publishSubprocessorVersion, withTenantTransaction
} from "../src/index.ts";
import { ConnectionsKit } from "./support/connections-db.ts";

/**
 * WP-MC6b: registeret, org-policyen og porten mot EKTE Postgres. Porten kjører med RUNTIME-rollen (RLS FORCE): registeret og underdatabehandlerne er kun lesbare, og org-policyen kan runtime bare gjøre STRENGERE (`deny`).
 */
const A = "tenant-a";
const B = "tenant-b";
const OWNER = "owner-1";

let kit: ConnectionsKit;

beforeAll(async () => {
  kit = await ConnectionsKit.start("mc6b-egress", [A, B]);
}, 240_000);

afterAll(async () => {
  await kit?.stop();
}, 120_000);

let seq = 0;
async function freshTenant(): Promise<string> {
  const tenant = `tenant-e${++seq}`;
  await kit.addTenant(tenant);
  return tenant;
}

const reader = (pool: pg.Pool = kit.db.app) => new PgAiEgressReader(pool);
const gate = (mode: "observe" | "enforce" = "enforce", pool: pg.Pool = kit.db.app, log: string[] = []) =>
  new AiEgressGate({ mode, reader: reader(pool), audit: new PgAiEgressAuditSink(kit.db.app), log: (l) => void log.push(l) });
const llm = (tenant: string, provider: string, over: Partial<AiEgressCheck> = {}): AiEgressCheck => ({ tenant_id: tenant, provider_id: provider, service: "llm", locality: "external", sensitivity: "PRIVATE", ...over });
const verdictReason = async (check: AiEgressCheck, mode: "observe" | "enforce" = "enforce"): Promise<string> => {
  const v = await gate(mode).evaluate(check);
  return v.allowed ? "allowed" : (v.reason ?? "?");
};
const admin = (audit = A, reason = "owner_cli") => ({ actor_person_id: OWNER, audit_tenant_id: audit, change_reason: reason, dry_run: false });

/** Godkjenner (leverandør, llm) i registeret som eier-CLI-en gjør. */
async function verifyProvider(provider: string): Promise<void> {
  await publishRegistryVersion(kit.db.admin, { provider_id: provider, service: "llm", verification: { status: "VERIFIED", evidence_ref: "doc:terms", verification_owner: "platform_owner" } }, admin());
}

const sql = async (pool: pg.Pool, text: string, params: unknown[] = []): Promise<string> => {
  try {
    await pool.query(text, params);
    return "ok";
  } catch (err) {
    return `${(err as { code?: string }).code ?? "?"}`;
  }
};

describe("A: registeret (seed, vakter, rettigheter)", () => {
  it("seed påstår ingen juridisk status utover det eieren har verifisert (kun OpenAI tale, D-226)", async () => {
    const rows = await listAiProviderRegistry(kit.db.app);
    const external = rows.filter((r) => r.locality === "external");
    expect(external.filter((r) => r.verification_status === "VERIFIED").map((r) => `${r.provider_id}:${r.service}:${r.evidence_ref}`).sort()).toEqual(["openai:stt:D-226", "openai:tts:D-226"]);
    expect(external.filter((r) => r.verification_status !== "VERIFIED").every((r) => r.verification_status === "NOT_VERIFIED" && r.evidence_ref === null && r.dpa_status === "NOT_VERIFIED")).toBe(true);
    for (const id of ["openai", "anthropic", "gemini", "gemma_hosted", "kimi", "hermes"]) expect(external.some((r) => r.provider_id === id && r.service === "llm"), id).toBe(true);
    for (const id of ["local_llm", "gemma_local", "ollama", "local_vision"]) expect(rows.find((r) => r.provider_id === id && r.service === "llm")?.locality, id).toBe("local");
    expect(rows.find((r) => r.provider_id === "gemma_hosted")?.max_data_class).toBe("S1");
    expect(external.every((r) => r.max_data_class !== "S3")).toBe(true);
    expect((await listSubprocessors(kit.db.app)).map((s) => s.subprocessor_id).sort()).toEqual(["cloudflare", "telegram"]);
  });

  const insert = (over: Record<string, unknown>) => {
    const row: Record<string, unknown> = { provider_id: "test_ai", service: "llm", registry_version: 1, locality: "external", display_name: "Test", max_data_class: "S2", changed_by: "system:test", change_reason: "seeded", ...over };
    const keys = Object.keys(row);
    return sql(kit.db.admin, `INSERT INTO model_provider_registry (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, keys.map((k) => row[k]));
  };

  it("databasen avviser ekstern S3, VERIFIED uten bevis og en versjon utenfor rekkefølge", async () => {
    expect(await insert({ provider_id: "bad_s3", max_data_class: "S3" })).toBe("23514");
    expect(await insert({ provider_id: "bad_ver", verification_status: "VERIFIED" })).toBe("23514");
    expect(await insert({ provider_id: "bad_ver2", verification_status: "VERIFIED", verified_at: "2026-01-01T00:00:00Z", verification_owner: "platform_owner" })).toBe("23514");
    expect(await insert({ provider_id: "seq_ai", registry_version: 2 })).toBe("23514");
    expect(await insert({ provider_id: "seq_ai" })).toBe("ok");
    expect(await insert({ provider_id: "seq_ai", registry_version: 3 })).toBe("23514");
    expect(await insert({ provider_id: "seq_ai", registry_version: 2 })).toBe("ok");
    expect(await insert({ provider_id: "seq_ai", registry_version: 2 })).toBe("23514");
    // En lokal leverandør kan ha S3.
    expect(await insert({ provider_id: "local_x", locality: "local", max_data_class: "S3" })).toBe("ok");
  });

  it("historikken kan aldri endres eller slettes, heller ikke av admin eller under replika", async () => {
    for (const table of ["model_provider_registry", "subprocessors"]) {
      expect(await sql(kit.db.admin, `UPDATE ${table} SET changed_by = 'system:x'`), `${table} update`).toBe("23514");
      expect(await sql(kit.db.admin, `DELETE FROM ${table}`), `${table} delete`).toBe("23514");
      expect(await sql(kit.db.admin, `TRUNCATE ${table}`), `${table} truncate`).toBe("23514");
      await expect(kit.txn((c) => c.query(`DELETE FROM ${table}`), true), `${table} replica`).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("runtime-rollen leser, men kan verken skrive registeret eller underdatabehandlerne", async () => {
    for (const table of ["model_provider_registry", "subprocessors"]) {
      expect(await sql(kit.db.app, `SELECT 1 FROM ${table} LIMIT 1`)).toBe("ok");
      expect(await sql(kit.db.app, `UPDATE ${table} SET changed_by = 'system:x'`)).toBe("42501");
      expect(await sql(kit.db.app, `DELETE FROM ${table}`)).toBe("42501");
      expect(await sql(kit.db.app, `TRUNCATE ${table}`)).toBe("42501");
    }
    expect(await sql(kit.db.app, "INSERT INTO model_provider_registry (provider_id, service, registry_version, locality, display_name, max_data_class, changed_by, change_reason) VALUES ('rt_ai','llm',1,'external','R','S2','system:x','seeded')")).toBe("42501");
    expect(await sql(kit.db.app, "INSERT INTO subprocessors (subprocessor_id, version, display_name, role, changed_by, change_reason) VALUES ('rt_sub',1,'R','other','system:x','seeded')")).toBe("42501");
  });
});

describe("B: organisasjonens modellpolicy", () => {
  const row = (tenant: string, version: number, over: Record<string, unknown> = {}) => ({ tenant_id: tenant, policy_version: version, provider_id: "anthropic", decision: "deny", reason_code: "owner_decision", changed_by: "person:owner-1", source: "owner_route", ...over });
  const insertAs = async (pool: pg.Pool, tenantContext: string, values: Record<string, unknown>): Promise<string> => {
    const keys = Object.keys(values);
    try {
      await withTenantTransaction(pool, tenantContext, (c) => c.query(`INSERT INTO org_model_policies (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, keys.map((k) => values[k])));
      return "ok";
    } catch (err) {
      return `${(err as { code?: string }).code ?? "?"}`;
    }
  };

  it("runtime kan bare STRAMME INN: deny fra eierruten, aldri allow, aldri annen kilde, aldri annen tenant", async () => {
    const t = await freshTenant();
    expect(await insertAs(kit.db.app, t, row(t, 1))).toBe("ok");
    expect(await insertAs(kit.db.app, t, row(t, 2, { decision: "allow" }))).toBe("42501");
    expect(await insertAs(kit.db.app, t, row(t, 2, { source: "owner_cli" }))).toBe("42501");
    expect(await insertAs(kit.db.app, t, row(t, 2, { changed_by: "system:route" }))).toBe("42501");
    // Versjon 1: under en annen tenants RLS ser vakten ingen rader, så det er RLS sin WITH CHECK (ikke versjonsvakten) som må stoppe raden.
    expect(await insertAs(kit.db.app, A, row(t, 1))).toBe("42501");
    expect(await insertAs(kit.db.admin, t, row(t, 2, { decision: "allow" }))).toBe("ok");
  });

  it("versjonen er fortløpende per tenant og deny har ikke noe tak", async () => {
    const t = await freshTenant();
    expect(await insertAs(kit.db.admin, t, row(t, 2))).toBe("23514");
    expect(await insertAs(kit.db.admin, t, row(t, 1, { max_data_class: "S1" }))).toBe("23514");
    expect(await insertAs(kit.db.admin, t, row(t, 1, { decision: "allow", max_data_class: "S3" }))).toBe("23514");
    expect(await insertAs(kit.db.admin, t, row(t, 1))).toBe("ok");
    expect(await insertAs(kit.db.admin, t, row(t, 3))).toBe("23514");
  });

  it("append-only og RLS: ingen UPDATE/DELETE, og en annen tenant ser ingenting", async () => {
    const t = await freshTenant();
    await appendOrgModelPolicy(kit.db.admin, { tenant_id: t, provider_id: "openai", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    expect(await sql(kit.db.admin, "UPDATE org_model_policies SET decision = 'allow' WHERE tenant_id = $1", [t])).toBe("23514");
    expect(await sql(kit.db.admin, "DELETE FROM org_model_policies WHERE tenant_id = $1", [t])).toBe("23514");
    expect(await sql(kit.db.app, "UPDATE org_model_policies SET decision = 'allow'")).toBe("42501");
    expect(await sql(kit.db.app, "DELETE FROM org_model_policies")).toBe("42501");
    // Vaktene gjelder også under `session_replication_role = replica` (restore-/replikaveien) og ved TRUNCATE.
    for (const statement of ["UPDATE org_model_policies SET decision = 'allow'", "DELETE FROM org_model_policies", "TRUNCATE org_model_policies"]) {
      await expect(kit.txn((c) => c.query(statement), true), `${statement} replica`).rejects.toMatchObject({ code: "23514" });
    }
    expect(await sql(kit.db.admin, "TRUNCATE org_model_policies")).toBe("23514");
    const seen = await withTenantTransaction(kit.db.app, B, (c) => c.query("SELECT count(*)::int AS n FROM org_model_policies WHERE tenant_id = $1", [t]));
    expect((seen.rows[0] as { n: number }).n).toBe(0);
    expect((await listOrgModelPolicies(kit.db.app, t)).map((p) => p.policy_version)).toEqual([1]);
  });

  it("porten og visningen leser KUN tenantens egne policy- og verifiseringsrader, også med en rolle som går utenom RLS (admin/CLI)", async () => {
    const mine = await freshTenant();
    const other = await freshTenant();
    await appendOrgModelPolicy(kit.db.admin, { tenant_id: other, provider_id: "anthropic", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    await appendOrgModelPolicy(kit.db.admin, { tenant_id: other, provider_id: "*", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    await kit.providers.seedForOrganization(other, ["anthropic"], "person:owner-1");
    await kit.passProvider(other, "anthropic");
    const facts = await new PgAiEgressReader(kit.db.admin).facts({ tenant_id: mine, provider_id: "anthropic", service: "llm" });
    expect([facts.org_policy, facts.verification_rows]).toEqual([[], []]);
    expect(await listOrgModelPolicies(kit.db.admin, mine)).toEqual([]);
    const theirs = await new PgAiEgressReader(kit.db.admin).facts({ tenant_id: other, provider_id: "anthropic", service: "llm" });
    expect(theirs.org_policy.map((p) => p.provider_id).sort()).toEqual(["*", "anthropic"]);
    expect(theirs.verification_rows.length).toBeGreaterThan(0);
  });

  it("appendOrgModelPolicy skriver revisjon i samme transaksjon; tørrkjøring etterlater ingenting", async () => {
    const t = await freshTenant();
    const dry = await appendOrgModelPolicy(kit.db.admin, { tenant_id: t, provider_id: "*", decision: "allow", max_data_class: "S1", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli", dry_run: true });
    expect(dry.policy_version).toBe(1);
    expect(await listOrgModelPolicies(kit.db.app, t)).toEqual([]);
    expect(await kit.auditCount(t, "ai_egress.")).toBe(0);
    const stored = await appendOrgModelPolicy(kit.db.app, { tenant_id: t, provider_id: "anthropic", decision: "deny", reason_code: "incident", actor_person_id: OWNER, source: "owner_route", session_id: "s-1" });
    expect(stored).toMatchObject({ policy_version: 1, provider_id: "anthropic", decision: "deny", changed_by: "person:owner-1", source: "owner_route", session_id: "s-1" });
    const audit = await kit.auditRows(t, "ai_egress.policy_changed");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ person_id: OWNER, tool_id: "ai_egress", action: "owner_route", reason: "incident" });
    expect(audit[0]!.payload).toEqual({ policy_version: 1, provider_id: "anthropic", decision: "deny", max_data_class: null });
    await expect(appendOrgModelPolicy(kit.db.app, { tenant_id: t, provider_id: "anthropic", decision: "allow", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_route" })).rejects.toMatchObject({ code: "open_requires_admin" });
  });

  it("en leverandør som ikke finnes i registeret kan ikke få en policyrad (verken admin eller runtime); ingenting skrives", async () => {
    const t = await freshTenant();
    for (const [pool, source] of [[kit.db.admin, "owner_cli"], [kit.db.app, "owner_route"]] as const) {
      await expect(appendOrgModelPolicy(pool, { tenant_id: t, provider_id: "antropic", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source })).rejects.toMatchObject({ code: "unknown_provider" });
    }
    expect(await listOrgModelPolicies(kit.db.app, t)).toEqual([]);
    expect(await kit.auditCount(t, "ai_egress.")).toBe(0);
  });

  it("to samtidige endringer får hver sin versjon (serialisert)", async () => {
    const t = await freshTenant();
    const make = (provider: string) => appendOrgModelPolicy(kit.db.admin, { tenant_id: t, provider_id: provider, decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    const out = await Promise.all(["openai", "anthropic", "gemini", "kimi"].map(make));
    expect(out.map((r) => r.policy_version).sort()).toEqual([1, 2, 3, 4]);
  });
});

describe("C: porten mot databasen (runtime-rollen)", () => {
  it("uverifisert leverandør nekter S2; registergodkjenning alene er ikke nok; org-verifiseringen kreves; en annen tenant påvirkes ikke", async () => {
    const t = await freshTenant();
    expect(await verdictReason(llm(t, "anthropic"))).toBe("provider_terms_not_approved");
    await verifyProvider("anthropic");
    expect(await verdictReason(llm(t, "anthropic"))).toBe("org_verification_missing");
    await kit.providers.seedForOrganization(t, ["anthropic"], "person:owner-1");
    expect(await verdictReason(llm(t, "anthropic"))).toBe("org_verification_not_started");
    await kit.passProvider(t, "anthropic");
    expect(await verdictReason(llm(t, "anthropic"))).toBe("allowed");
    const other = await freshTenant();
    expect(await verdictReason(llm(other, "anthropic"))).toBe("org_verification_missing");
    // S1 (lavsensitivt) trenger kun godkjent leverandør i registeret (ikke org-verifisering); S3 går aldri ut.
    expect(await verdictReason(llm(other, "anthropic", { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }))).toBe("allowed");
    expect(await verdictReason(llm(t, "anthropic", { sensitivity: "SECRET_RESTRICTED" }))).toBe("restricted_never_external");
  });

  it("org-nekt slår inn umiddelbart (ingen cache), også for lavsensitivt, og `*` rammer alle skyleverandører uten egen rad", async () => {
    const t = await freshTenant();
    await verifyProvider("openai");
    await verifyProvider("gemini");
    const low = { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" as const };
    expect(await verdictReason(llm(t, "openai", low))).toBe("allowed");
    await appendOrgModelPolicy(kit.db.app, { tenant_id: t, provider_id: "*", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_route" });
    expect(await verdictReason(llm(t, "openai", low))).toBe("org_policy_deny");
    expect(await verdictReason(llm(t, "gemini", low))).toBe("org_policy_deny");
    expect(await verdictReason({ ...llm(t, "local_llm"), locality: "local" })).toBe("allowed");
    await appendOrgModelPolicy(kit.db.admin, { tenant_id: t, provider_id: "gemini", decision: "allow", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    expect(await verdictReason(llm(t, "gemini", low))).toBe("allowed");
    expect(await verdictReason(llm(t, "openai", low))).toBe("org_policy_deny");
    // Flere versjoner for samme leverandør: den NYESTE gjelder, i begge retninger.
    await appendOrgModelPolicy(kit.db.app, { tenant_id: t, provider_id: "gemini", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_route" });
    expect(await verdictReason(llm(t, "gemini", low))).toBe("org_policy_deny");
    await appendOrgModelPolicy(kit.db.admin, { tenant_id: t, provider_id: "gemini", decision: "allow", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_cli" });
    expect(await verdictReason(llm(t, "gemini", low))).toBe("allowed");
  });

  it("nekt av en hovedleverandør leses også for underproduktet (samme tenant, gatens egen lesing)", async () => {
    const t = await freshTenant();
    await publishRegistryVersion(kit.db.admin, { provider_id: "openai_images", service: "image", verification: { status: "VERIFIED", evidence_ref: "doc:img", verification_owner: "platform_owner" } }, admin());
    const image: AiEgressCheck = { tenant_id: t, provider_id: "openai_images", service: "image", locality: "external", sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" };
    expect(await verdictReason(image)).toBe("allowed");
    await appendOrgModelPolicy(kit.db.app, { tenant_id: t, provider_id: "openai", decision: "deny", reason_code: "owner_decision", actor_person_id: OWNER, source: "owner_route" });
    expect(await verdictReason(image)).toBe("org_policy_deny");
    expect(await verdictReason({ ...image, tenant_id: B })).toBe("allowed");
  });

  it("underdatabehandler for leverandøren må være godkjent; flyttes den til en annen leverandør teller den ikke lenger", async () => {
    const t = await freshTenant();
    await verifyProvider("gemini");
    await kit.providers.seedForOrganization(t, ["gemini"], "person:owner-1");
    await kit.passProvider(t, "gemini");
    expect(await verdictReason(llm(t, "gemini"))).toBe("allowed");
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "gemini_sub", provider_id: "gemini", display_name: "Sub", role: "model_subprocessor" }, admin());
    expect(await verdictReason(llm(t, "gemini"))).toBe("subprocessor_not_approved");
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "gemini_sub", verification: { status: "VERIFIED", evidence_ref: "doc:sub", verification_owner: "platform_owner" } }, admin());
    expect(await verdictReason(llm(t, "gemini"))).toBe("allowed");
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "gemini_sub", provider_id: "kimi", verification: { status: "REVOKED" } }, admin());
    expect(await verdictReason(llm(t, "gemini"))).toBe("allowed");
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "gemini_sub", provider_id: "gemini" }, admin());
    expect(await verdictReason(llm(t, "gemini"))).toBe("subprocessor_not_approved");
  });

  it("underdatabehandler: en leverandør som ikke finnes i registeret (skrivefeil) avvises, og blokkeringen står", async () => {
    const t = await freshTenant();
    await verifyProvider("openai");
    await kit.providers.seedForOrganization(t, ["openai"], "person:owner-1");
    await kit.passProvider(t, "openai");
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "oai_sub", provider_id: "openai", display_name: "Sub", role: "model_subprocessor" }, admin());
    expect(await verdictReason(llm(t, "openai"))).toBe("subprocessor_not_approved");
    for (const change of [{ subprocessor_id: "oai_sub", provider_id: "opneai" }, { subprocessor_id: "oai_new", provider_id: "opneai", display_name: "Ny", role: "other" }]) {
      await expect(publishSubprocessorVersion(kit.db.admin, change, admin()), change.subprocessor_id).rejects.toMatchObject({ code: "unknown_provider" });
    }
    expect(await verdictReason(llm(t, "openai"))).toBe("subprocessor_not_approved");
    expect((await listSubprocessors(kit.db.app)).filter((s) => s.subprocessor_id.startsWith("oai_")).map((s) => [s.subprocessor_id, s.version, s.provider_id])).toEqual([["oai_sub", 1, "openai"]]);
    // rydder for de øvrige testene: godkjent underdatabehandler stopper ingen
    await publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "oai_sub", verification: { status: "VERIFIED", evidence_ref: "doc:sub", verification_owner: "platform_owner" } }, admin());
  });

  it("registeret er en ny versjon per endring, og tilbakekalt verifisering nekter igjen", async () => {
    const t = await freshTenant();
    await verifyProvider("openai");
    await kit.providers.seedForOrganization(t, ["openai"], "person:owner-1");
    await kit.passProvider(t, "openai");
    expect(await verdictReason(llm(t, "openai"))).toBe("allowed");
    const revoked = await publishRegistryVersion(kit.db.admin, { provider_id: "openai", service: "llm", verification: { status: "REVOKED" } }, admin());
    expect(revoked.record).toMatchObject({ verification_status: "REVOKED", evidence_ref: null, verified_at: null });
    expect(await verdictReason(llm(t, "openai"))).toBe("provider_terms_not_approved");
    await publishRegistryVersion(kit.db.admin, { provider_id: "openai", service: "llm", enabled: false }, admin());
    expect(await verdictReason(llm(t, "openai", { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }))).toBe("provider_disabled");
  });

  it("Kimi: en overstyrt vert utenfor registeret nektes", async () => {
    const t = await freshTenant();
    await verifyProvider("kimi");
    const low = { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" as const };
    expect(await verdictReason(llm(t, "kimi", { ...low, endpoint_host: "api.moonshot.ai" }))).toBe("allowed");
    expect(await verdictReason(llm(t, "kimi", { ...low, endpoint_host: "kimi.proxy.example" }))).toBe("endpoint_not_registered");
  });

  it("vert, trening, DPA, region og andre vilkår (eller høyere tak) endret uten ny verifisering nullstiller godkjenningen; uendrede vilkår, aktivering og lavere tak beholder den", async () => {
    type Change = Omit<Parameters<typeof publishRegistryVersion>[1], "provider_id" | "service">;
    const publish = (change: Change) => publishRegistryVersion(kit.db.admin, { provider_id: "runway", service: "video", ...change }, admin());
    const approval = (evidence: string) => ({ status: "VERIFIED" as const, evidence_ref: evidence, verification_owner: "platform_owner" });
    const verify = () => publish({
      verification: approval("doc:terms"), max_data_class: "S1", legal_entity: "Vendor Inc.", regions: ["eu", "us"], dpa_status: "APPROVED", transfer_basis: "EU_PROCESSING", training_use: "NONE",
      retention_terms: "DAYS_30", zero_retention: "AVAILABLE", endpoint_hosts: ["api.vendor.example"]
    });
    await verify();
    const unchanged: Change[] = [{ enabled: false }, { enabled: true }, { endpoint_hosts: ["api.vendor.example"] }, { regions: ["us", "eu"] }, { dpa_status: "APPROVED" }, { training_use: "NONE" }, { legal_entity: "Vendor Inc." }, { max_data_class: "S1" }, { max_data_class: "S0" }];
    for (const change of unchanged) {
      const out = await publish(change);
      expect(out.verification_reset, JSON.stringify(change)).toBe(false);
      expect(out.record, JSON.stringify(change)).toMatchObject({ verification_status: "VERIFIED", evidence_ref: "doc:terms" });
    }
    const changed: Change[] = [
      { endpoint_hosts: ["other.example"] }, { endpoint_hosts: [] }, { regions: ["us"] }, { dpa_status: "NOT_APPLICABLE" }, { transfer_basis: "SCC" }, { training_use: "ALLOWED" }, { retention_terms: "DAYS_90" },
      { zero_retention: "NOT_AVAILABLE" }, { legal_entity: "Other Inc." }, { legal_entity: null }, { max_data_class: "S2" }
    ];
    for (const change of changed) {
      await verify();
      const out = await publish(change);
      expect(out.verification_reset, JSON.stringify(change)).toBe(true);
      expect(out.record, JSON.stringify(change)).toMatchObject({ verification_status: "NOT_VERIFIED", evidence_ref: null, verified_at: null, verification_owner: null, verification_expires_at: null });
    }
    await verify();
    const renewed = await publish({ endpoint_hosts: ["new.example"], verification: approval("doc:new") });
    expect(renewed.verification_reset).toBe(false);
    expect(renewed.record).toMatchObject({ verification_status: "VERIFIED", evidence_ref: "doc:new", endpoint_hosts: ["new.example"] });
    const audit = await kit.auditRows(A, "ai_egress.registry_changed");
    expect(audit.filter((r) => (r.payload as Record<string, unknown>)["verification_reset"] === true)).toHaveLength(changed.length);
  });

  it("underdatabehandler: leverandør, rolle, sted eller overføringsvurdering endret uten ny verifisering nullstiller godkjenningen; navn og uendrede verdier ikke", async () => {
    type Change = Omit<Parameters<typeof publishSubprocessorVersion>[1], "subprocessor_id">;
    const publish = (change: Change) => publishSubprocessorVersion(kit.db.admin, { subprocessor_id: "runway_sub", ...change }, admin());
    const approval = { status: "VERIFIED" as const, evidence_ref: "doc:sub", verification_owner: "platform_owner" };
    const verify = () => publish({ provider_id: "runway", display_name: "Sub", role: "model_subprocessor", processing_location: "eu", transfer_review: "REVIEWED", verification: approval });
    await verify();
    for (const change of [{}, { display_name: "Sub New" }, { processing_location: "eu" }, { provider_id: "runway" }, { role: "model_subprocessor" }] as Change[]) {
      const out = await publish(change);
      expect(out.verification_reset, JSON.stringify(change)).toBe(false);
      expect(out.record.verification_status, JSON.stringify(change)).toBe("VERIFIED");
    }
    for (const change of [{ processing_location: "us" }, { transfer_review: "NOT_VERIFIED" }, { role: "infrastructure" }, { provider_id: null }] as Change[]) {
      await verify();
      const out = await publish(change);
      expect(out.verification_reset, JSON.stringify(change)).toBe(true);
      expect(out.record, JSON.stringify(change)).toMatchObject({ verification_status: "NOT_VERIFIED", evidence_ref: null, verified_at: null });
    }
  });

  it("publisering avviser hemmelighets-lignende evidens, ukjent leverandør og manglende bevis", async () => {
    const run = (change: Parameters<typeof publishRegistryVersion>[1]) => publishRegistryVersion(kit.db.admin, change, admin()).then(() => "ok", (e: AiEgressStoreError) => `${e.code}:${e.problems.join(",")}`);
    const secretLike = ["sk", "live", "x".repeat(40)].join("_");
    expect(await run({ provider_id: "hermes", service: "llm", verification: { status: "VERIFIED", evidence_ref: secretLike, verification_owner: "platform_owner" } })).toBe("invalid_input:evidence_ref_invalid");
    expect(await run({ provider_id: "hermes", service: "llm", verification: { status: "VERIFIED", verification_owner: "platform_owner" } })).toBe("invalid_input:evidence_ref_invalid");
    expect(await run({ provider_id: "hermes", service: "llm", verification: { status: "VERIFIED", evidence_ref: "doc:1", verification_owner: "platform_owner", expires_at: "2000-01-01T00:00:00Z" } })).toBe("invalid_input:expires_invalid");
    expect(await run({ provider_id: "unknown_ai", service: "llm", enabled: false })).toBe("unknown_entry:");
    expect(await run({ provider_id: "hermes", service: "llm", max_data_class: "S3" })).toBe("invalid_input:constraint_violation");
    expect((await listAiProviderRegistry(kit.db.app)).find((r) => r.provider_id === "hermes")?.registry_version).toBe(1);
  });

  it("observe blokkerer aldri, men reviderer «ville nektet»; enforce reviderer nektingen uten innhold", async () => {
    const t = await freshTenant();
    const log: string[] = [];
    const observed = await gate("observe", kit.db.app, log).authorize(llm(t, "hermes"), { tenant_id: t, session_id: "s-9", task_id: "task-9" }, { surface: "model_gateway", purpose: "CHAT" });
    expect(observed).toEqual({ block: false, allowed: false, reason: "provider_terms_not_approved", data_class: "S2" });
    const denied = await gate("enforce", kit.db.app, log).authorize(llm(t, "hermes"), { tenant_id: t, person_id: "p-1", trace_id: "trace-9" }, { surface: "model_gateway" });
    expect(denied).toEqual({ block: true, allowed: false, reason: "provider_terms_not_approved", data_class: "S2" });
    const would = await kit.auditRows(t, "ai_egress.would_deny");
    const hard = await kit.auditRows(t, "ai_egress.denied");
    expect(would.map((r) => [r.decision, r.person_id, r.reason, r.action])).toEqual([["would_deny", "system", "provider_terms_not_approved", "model_gateway"]]);
    expect(hard.map((r) => [r.decision, r.person_id, r.reason, r.action])).toEqual([["deny", "p-1", "provider_terms_not_approved", "model_gateway"]]);
    expect(would[0]!.payload).toEqual({ provider_id: "hermes", service: "llm", data_class: "S2", locality: "external", purpose: "CHAT" });
    // Hver linje er én strukturert JSON-post med kun koder og id-er (SYSFIX1).
    expect(log.map((line) => JSON.parse(line) as unknown)).toEqual(["ai_egress.would_deny", "ai_egress.denied"].map((msg) => ({ msg, surface: "model_gateway", provider: "hermes", service: "llm", data_class: "S2", reason: "provider_terms_not_approved" })));
    // Tillatt = verken revisjon eller logg.
    const before = log.length;
    // (openai/llm er deaktivert av en tidligere test i fila; anthropic godkjennes her.)
    await verifyProvider("anthropic");
    expect((await gate("enforce", kit.db.app, log).authorize(llm(t, "anthropic", { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }), { tenant_id: t }, { surface: "model_gateway" })).allowed).toBe(true);
    expect(log.length).toBe(before);
    expect((await kit.auditRows(t, "ai_egress.denied")).length).toBe(1);
  });

  it("fakta kan ikke leses: enforce nekter eksterne (egress_unavailable), lokale slipper gjennom; observe blokkerer aldri", async () => {
    const t = await freshTenant();
    const broken = new pg.Pool({ host: "127.0.0.1", port: 1, database: "x", user: "x", password: "x", connectionTimeoutMillis: 500 });
    broken.on("error", () => undefined);
    try {
      expect(await gate("enforce", broken).evaluate(llm(t, "openai", { sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" }))).toEqual({ block: true, allowed: false, reason: "egress_unavailable", data_class: "S1" });
      expect(await gate("enforce", broken).evaluate({ ...llm(t, "local_llm"), locality: "local" })).toEqual({ block: false, allowed: true, data_class: "S2" });
      expect((await gate("observe", broken).evaluate(llm(t, "openai"))).block).toBe(false);
    } finally {
      await broken.end();
    }
  });

  it("et tregt oppslag gir tidsavbrudd = nekt i enforce", async () => {
    const slow = new AiEgressGate({ mode: "enforce", reader: { facts: () => new Promise(() => undefined) }, audit: { record: async () => undefined }, timeoutMs: 50, log: () => undefined });
    expect(await slow.evaluate(llm(A, "openai"))).toEqual({ block: true, allowed: false, reason: "egress_unavailable", data_class: "S2" });
  });

  it("en revisjonsfeil endrer ikke avgjørelsen", async () => {
    const t = await freshTenant();
    const log: string[] = [];
    const g = new AiEgressGate({ mode: "enforce", reader: reader(), audit: { record: async () => { throw new Error("boom"); } }, log: (l) => void log.push(l) });
    expect((await g.authorize(llm(t, "hermes"), { tenant_id: t }, { surface: "model_gateway" })).block).toBe(true);
    expect(JSON.parse(log.at(-1)!)).toEqual({ msg: "ai_egress_audit_failed", surface: "model_gateway", provider: "hermes" });
    expect(log.join(" ")).not.toContain("boom");
    const thrower = new AiEgressGate({ mode: "enforce", reader: reader(), audit: { record: () => { throw new Error("boom"); } }, log: (l) => void log.push(l) });
    expect((await thrower.authorize(llm(t, "hermes"), { tenant_id: t }, { surface: "model_gateway" })).block).toBe(true);
  });
});

describe("D: porten holder aldri noen ventende lenge", () => {
  const timed = async <T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> => {
    const started = Date.now();
    const value = await work();
    return { value, ms: Date.now() - started };
  };
  const never = (): Promise<never> => new Promise<never>(() => undefined);

  it("standardfristene: enforce høyst 2 s til sammen (fakta + revisjon), observe høyst 250 ms for hver - også når verken lesing eller skriving svarer", async () => {
    expect(AI_EGRESS_GATE_TIMEOUT_MS + AI_EGRESS_AUDIT_WAIT_MS).toBeLessThanOrEqual(2_000);
    const hung = (mode: "observe" | "enforce") => new AiEgressGate({ mode, reader: { facts: never }, audit: { record: never }, log: () => undefined });
    const enforce = await timed(() => hung("enforce").authorize(llm(A, "openai"), { tenant_id: A }, { surface: "model_gateway" }));
    expect(enforce.value).toMatchObject({ block: true, reason: "egress_unavailable" });
    expect(enforce.ms).toBeGreaterThanOrEqual(1_400);
    expect(enforce.ms).toBeLessThan(2_800);
    const observe = await timed(() => hung("observe").authorize(llm(A, "openai"), { tenant_id: A }, { surface: "model_gateway" }));
    expect(observe.value.block).toBe(false);
    expect(observe.ms).toBeLessThan(1_000);
  }, 30_000);

  it("tabellås i databasen: enforce nekter eksterne innen fristen, observe merkes knapt, og serveren avbryter den ventende lesingen (ingen tilkobling holdes)", async () => {
    const t = await freshTenant();
    const holder = await kit.db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE model_provider_registry IN ACCESS EXCLUSIVE MODE");
      const observed = await timed(() => gate("observe").authorize(llm(t, "openai"), { tenant_id: t }, { surface: "model_gateway" }));
      expect(observed.value.block).toBe(false);
      expect(observed.ms).toBeLessThan(1_000);
      const denied = await timed(() => gate("enforce").authorize(llm(t, "openai"), { tenant_id: t }, { surface: "model_gateway" }));
      expect(denied.value).toMatchObject({ block: true, reason: "egress_unavailable" });
      expect(denied.ms).toBeLessThan(2_800);
      // Lås-/setningsgrensen (lock_timeout 750 ms) har avbrutt lesingene: ingen økt står og venter på låsen.
      await new Promise((r) => setTimeout(r, 1_000));
      const waiting = await kit.db.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      expect(waiting.rows[0]?.n).toBe(0);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }, 60_000);

  it("tabellås på revisjonsloggen: et nei står innen fristen, og serveren avbryter skrivingen (ingen tilkobling holdes)", async () => {
    const t = await freshTenant();
    const holder = await kit.db.admin.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE audit_events IN EXCLUSIVE MODE");
      const write = new PgAiEgressAuditSink(kit.db.app)
        .record({ tenant_id: t }, { type: "ai_egress.denied", surface: "model_gateway", reason: "egress_unavailable", payload: {} })
        .then(() => "written", (e: { code?: string }) => e.code ?? "error");
      // lock_timeout (halve revisjonsfristen) avbryter ventingen; uten serverfrist står skrivingen fortsatt og venter.
      expect(await Promise.race([write, new Promise<string>((r) => setTimeout(() => r("pending"), 6_000))])).toBe("55P03");
      const denied = await timed(() => gate("enforce").authorize(llm(t, "hermes"), { tenant_id: t }, { surface: "model_gateway" }));
      expect(denied.value.block).toBe(true);
      expect(denied.ms).toBeLessThan(2_800);
      await new Promise((r) => setTimeout(r, AI_EGRESS_AUDIT_DB_TIMEOUT_MS));
      const waiting = await kit.db.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      expect(waiting.rows[0]?.n).toBe(0);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }, 60_000);

  it("revisjonskjedens lås tas innenfor serverfristen: en holdt kjedelås avbryter skrivingen (vedtaket står, ingenting henger), og uten lås kjedes raden", async () => {
    const t = await freshTenant();
    const log: string[] = [];
    const record = (): Promise<void> => new PgAiEgressAuditSink(kit.db.app).record({ tenant_id: t }, { type: "ai_egress.denied", surface: "model_gateway", reason: "egress_unavailable", payload: {} });
    const chained = async (): Promise<number> =>
      (await kit.db.admin.query("SELECT count(*)::int AS n FROM audit_events e JOIN audit_event_chain c ON c.audit_id = e.audit_id WHERE e.tenant_id = $1 AND e.type = 'ai_egress.denied'", [t])).rows[0]!.n;
    const holder = await kit.db.admin.connect();
    try {
      await holder.query("BEGIN");
      // Samme advisory-lås som kjedetriggeren tar pr. tenant (migrasjon 180).
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('jarvis_audit_chain:' || $1, 0))", [t]);
      // Låsen tas av en utsatt trigger. Fyrer den først i COMMIT, gjelder ingen `statement_timeout` der, og triggerens egen `lock_timeout` (30 s) lar skrivingen stå.
      const write = record().then(() => "written", (e: { code?: string }) => e.code ?? "error");
      expect(await Promise.race([write, new Promise<string>((r) => setTimeout(() => r("pending"), AI_EGRESS_AUDIT_DB_TIMEOUT_MS + 2_000))])).toBe("57014");
      const denied = await timed(() => gate("enforce", kit.db.app, log).authorize(llm(t, "hermes"), { tenant_id: t }, { surface: "model_gateway" }));
      expect(denied.value).toMatchObject({ block: true, reason: "provider_terms_not_approved" });
      expect(denied.ms).toBeLessThan(2_800);
      await new Promise((r) => setTimeout(r, AI_EGRESS_AUDIT_DB_TIMEOUT_MS + 500));
      expect(JSON.parse(log.at(-1)!)).toEqual({ msg: "ai_egress_audit_failed", surface: "model_gateway", provider: "hermes" });
      const waiting = await kit.db.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      expect(waiting.rows[0]?.n).toBe(0);
      expect(await kit.auditRows(t, "ai_egress.denied")).toEqual([]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    await record();
    expect((await kit.auditRows(t, "ai_egress.denied")).length).toBe(1);
    expect(await chained()).toBe(1);
  }, 60_000);
});
