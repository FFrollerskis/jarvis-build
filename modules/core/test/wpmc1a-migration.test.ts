import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC1a K4/K5 (migrasjon 170 + 171): skjemaet for IdP-koblinger og OIDC-forsøk mot EKTE (embedded) Postgres, som runtime-rollen (NOSUPERUSER/NOBYPASSRLS, medlem av `jarvis_app`). Det som bevises er DATABASEN sine egne
 * grenser - uavhengig av tjenestene som bruker tabellene: global unik (issuer, subject), medlemskapskrav (komposit-FK), uforanderlig binding, revokasjonsinvariant, ingen DELETE for appen på koblinger, RLS i begge
 * retninger, atomisk enkeltbruk og TTL-tak på forsøk. (Skjemaklassifiseringen og A/B-isolasjonsmatrisen for de to tabellene kjøres av `pnpm check:schema-classes` og `mc8a-tenant-isolation-matrix.test.ts`.)
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;

const ISSUER = "https://idp.example.test";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc1a-mig-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc1a_app LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc1a_app");
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc1a_app", password: "pw2" });
  app.on("error", () => undefined);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-a', 'A', 'business'), ('t-b', 'B', 'business'), ('t-login', 'Login', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('p-a', 'Person A'), ('p-b', 'Person B'), ('p-both', 'Person Both');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-a', 't-a'), ('p-b', 't-b'), ('p-both', 't-a'), ('p-both', 't-b');`);
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const linkRow = (over: Record<string, unknown> = {}) => ({ link_id: "link-0001", tenant_id: "t-a", person_id: "p-a", issuer: ISSUER, subject: "sub-1", approval_ref: "session:s1:d1", linked_by: "p-a", ...over });
async function insertLink(tenant: string, row: Record<string, unknown>): Promise<void> {
  const r = linkRow(row);
  await withTenantTransaction(app, tenant, (c) =>
    c.query("INSERT INTO identity_provider_links (link_id, tenant_id, person_id, issuer, subject, approval_ref, linked_by) VALUES ($1,$2,$3,$4,$5,$6,$7)", [r.link_id, r.tenant_id, r.person_id, r.issuer, r.subject, r.approval_ref, r.linked_by]));
}
async function attemptsInsert(tenant: string, over: Record<string, unknown> = {}): Promise<void> {
  const r = { attempt_id: "attempt-0000000001", tenant_id: tenant, state_hash: HASH_A, binding_hash: HASH_B, issuer: ISSUER, nonce: "n".repeat(43), code_verifier: "v".repeat(64), redirect_uri: "https://jarvis.example.test/auth/oidc/callback", ttl: "5 minutes", ...over };
  await withTenantTransaction(app, tenant, (c) =>
    c.query(
      `INSERT INTO oidc_login_attempts (attempt_id, tenant_id, state_hash, binding_hash, issuer, nonce, code_verifier, redirect_uri, started_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), now() + $9::interval)`,
      [r.attempt_id, r.tenant_id, r.state_hash, r.binding_hash, r.issuer, r.nonce, r.code_verifier, r.redirect_uri, r.ttl]
    ));
}
const errorOf = async (p: Promise<unknown>): Promise<string> => { try { await p; return "NO_ERROR"; } catch (e) { return (e as Error).message; } };

describe("rettigheter og RLS (strukturelt)", () => {
  it("begge tabellene har ENABLE + FORCE RLS og én policy som er strengt tenant-avgrenset (USING og WITH CHECK)", async () => {
    const rls = await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('identity_provider_links','oidc_login_attempts') ORDER BY 1`);
    expect(rls.rows).toEqual([
      { relname: "identity_provider_links", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "oidc_login_attempts", relrowsecurity: true, relforcerowsecurity: true }
    ]);
    const policies = await admin.query(`SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE tablename IN ('identity_provider_links','oidc_login_attempts') ORDER BY 1`);
    expect(policies.rows).toHaveLength(2);
    for (const p of policies.rows as Array<{ cmd: string; qual: string; with_check: string }>) {
      expect(p.cmd).toBe("ALL");
      expect(p.qual).toBe("(tenant_id = current_setting('jarvis.tenant_id'::text, true))");
      expect(p.with_check).toBe(p.qual);
    }
  });

  it("appen har SELECT/INSERT/UPDATE på koblinger men ALDRI DELETE, TRUNCATE, REFERENCES eller TRIGGER; på forsøk også DELETE (opprydding)", async () => {
    const has = async (table: string, priv: string): Promise<boolean> => (await admin.query("SELECT has_table_privilege('jarvis_mc1a_app', $1, $2) AS ok", [table, priv])).rows[0].ok as boolean;
    for (const p of ["SELECT", "INSERT", "UPDATE"]) expect(await has("identity_provider_links", p), `links ${p}`).toBe(true);
    for (const p of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await has("identity_provider_links", p), `links ${p}`).toBe(false);
    for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE"]) expect(await has("oidc_login_attempts", p), `attempts ${p}`).toBe(true);
    for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await has("oidc_login_attempts", p), `attempts ${p}`).toBe(false);
    await expect(app.query("DELETE FROM identity_provider_links")).rejects.toThrow(/permission denied/);
  });

  it("ingen SECURITY DEFINER-funksjon er lagt til av MC1a (kun trigger-funksjonen finnes, og den er ikke DEFINER)", async () => {
    const fns = await admin.query(`SELECT proname, prosecdef FROM pg_proc WHERE proname LIKE 'identity_provider_links%' OR proname LIKE 'jarvis_idp%' OR proname LIKE 'oidc_%'`);
    expect(fns.rows).toEqual([{ proname: "identity_provider_links_guard", prosecdef: false }]);
  });
});

describe("identity_provider_links: invarianter i databasen", () => {
  it("en kobling for et medlem kan opprettes; defaultene er status active, uten revokasjon", async () => {
    await insertLink("t-a", { link_id: "link-0001" });
    const row = (await admin.query("SELECT status, revoked_at, revoked_by, revoke_reason, linked_at FROM identity_provider_links WHERE link_id = 'link-0001'")).rows[0];
    expect(row).toMatchObject({ status: "active", revoked_at: null, revoked_by: null, revoke_reason: null });
    expect(row.linked_at).toBeInstanceOf(Date);
  });

  it("(issuer, subject) er GLOBALT unikt: samme par i en annen tenant avvises (23505), men samme subject hos en annen utsteder er en annen identitet", async () => {
    const err = await errorOf(insertLink("t-b", { link_id: "link-0002", tenant_id: "t-b", person_id: "p-b", linked_by: "p-b" }));
    expect(err).toMatch(/identity_provider_links_subject_key/);
    await insertLink("t-b", { link_id: "link-0003", tenant_id: "t-b", person_id: "p-b", linked_by: "p-b", issuer: "https://other-idp.example.test" });
    const count = await admin.query("SELECT count(*)::int AS n FROM identity_provider_links WHERE subject = 'sub-1'");
    expect(count.rows[0].n).toBe(2);
  });

  it("personen må ha medlemskap i tenanten (komposit-FK): en person uten medlemskap kan ikke kobles der, selv med en gyldig tenant", async () => {
    expect(await errorOf(insertLink("t-a", { link_id: "link-0004", person_id: "p-b", subject: "sub-nm", linked_by: "p-a" }))).toMatch(/identity_provider_links_membership_fkey/);
    await insertLink("t-a", { link_id: "link-0005", person_id: "p-both", subject: "sub-both", linked_by: "p-a" });
  });

  it("RLS WITH CHECK: en rad for en ANNEN tenant enn konteksten avvises; uten kontekst avvises alt", async () => {
    expect(await errorOf(insertLink("t-b", { link_id: "link-0006", tenant_id: "t-a", subject: "sub-x" }))).toMatch(/row-level security/);
    const noContext = await errorOf(app.query("INSERT INTO identity_provider_links (link_id, tenant_id, person_id, issuer, subject, approval_ref, linked_by) VALUES ('link-0007','t-a','p-a',$1,'sub-y','r','p-a')", [ISSUER]));
    expect(noContext).toMatch(/row-level security/);
  });

  it("RLS lesing/oppdatering i begge retninger: en tenant ser og endrer aldri en annen tenants koblinger", async () => {
    const seenByB = await withTenantTransaction(app, "t-b", (c) => c.query("SELECT link_id FROM identity_provider_links ORDER BY 1"));
    expect(seenByB.rows.map((r) => r.link_id)).toEqual(["link-0003"]);
    const seenByA = await withTenantTransaction(app, "t-a", (c) => c.query("SELECT link_id FROM identity_provider_links ORDER BY 1"));
    expect(seenByA.rows.map((r) => r.link_id)).toEqual(["link-0001", "link-0005"]);
    const touched = await withTenantTransaction(app, "t-b", (c) => c.query("UPDATE identity_provider_links SET status = 'active' WHERE link_id = 'link-0001'"));
    expect(touched.rowCount).toBe(0);
    const none = await app.query("SELECT link_id FROM identity_provider_links");
    expect(none.rowCount).toBe(0);
  });

  it("bindingen er uforanderlig: issuer, subject, person, tenant og link_id kan ikke endres ved UPDATE (heller ikke for admin)", async () => {
    for (const [col, value] of [["issuer", "https://evil.example.test"], ["subject", "sub-evil"], ["person_id", "p-both"], ["tenant_id", "t-b"], ["link_id", "link-9999"]] as const) {
      const viaApp = await errorOf(withTenantTransaction(app, "t-a", (c) => c.query(`UPDATE identity_provider_links SET ${col} = $1 WHERE link_id = 'link-0001'`, [value])));
      expect(viaApp, `${col} via appen`).toMatch(/uforanderlig|row-level security|violates/);
      expect(await errorOf(admin.query(`UPDATE identity_provider_links SET ${col} = $1 WHERE link_id = 'link-0001'`, [value])), `${col} via admin`).toMatch(/uforanderlig|violates|foreign key/);
    }
    const unchanged = (await admin.query("SELECT issuer, subject, person_id, tenant_id FROM identity_provider_links WHERE link_id = 'link-0001'")).rows[0];
    expect(unchanged).toEqual({ issuer: ISSUER, subject: "sub-1", person_id: "p-a", tenant_id: "t-a" });
  });

  it("revokasjonsinvarianten: revoked krever revoked_at og revoked_by; active tillater ingen revokasjonsfelt; revokering og reaktivering går gjennom", async () => {
    const run = (sql: string, params: unknown[] = []) => withTenantTransaction(app, "t-a", (c) => c.query(sql, params));
    expect(await errorOf(run("UPDATE identity_provider_links SET status = 'revoked' WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    expect(await errorOf(run("UPDATE identity_provider_links SET revoked_at = now() WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    expect(await errorOf(run("UPDATE identity_provider_links SET status = 'revoked', revoked_at = now() WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    expect(await errorOf(run("UPDATE identity_provider_links SET status = 'bogus' WHERE link_id = 'link-0005'"))).toMatch(/violates check constraint/);
    await run("UPDATE identity_provider_links SET status = 'revoked', revoked_at = now(), revoked_by = 'p-a', revoke_reason = 'test' WHERE link_id = 'link-0005'");
    expect((await admin.query("SELECT status FROM identity_provider_links WHERE link_id = 'link-0005'")).rows[0].status).toBe("revoked");
    await run("UPDATE identity_provider_links SET status = 'active', revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, linked_by = 'p-a', approval_ref = 'session:s2:d1' WHERE link_id = 'link-0005'");
    expect((await admin.query("SELECT status, approval_ref FROM identity_provider_links WHERE link_id = 'link-0005'")).rows[0]).toEqual({ status: "active", approval_ref: "session:s2:d1" });
  });

  it("B89 (B-L7): en AKTIV kobling kan ikke bære en revokasjonsbegrunnelse (revoke_reason alene, uten revoked_at/revoked_by), og en revokert kobling kan ikke mangle revoked_by - hver gren i CHECK-en har sin egen test", async () => {
    const run = (sql: string, params: unknown[] = []) => withTenantTransaction(app, "t-a", (c) => c.query(sql, params));
    const status = async (): Promise<string> => (await admin.query("SELECT status FROM identity_provider_links WHERE link_id = 'link-0005'")).rows[0].status;
    expect(await status()).toBe("active");
    expect(await errorOf(run("UPDATE identity_provider_links SET revoke_reason = 'x' WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    expect(await errorOf(run("UPDATE identity_provider_links SET status = 'revoked', revoked_at = now(), revoke_reason = 'x' WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    expect(await errorOf(run("UPDATE identity_provider_links SET status = 'revoked', revoked_by = 'p-a' WHERE link_id = 'link-0005'"))).toMatch(/identity_provider_links_revocation_ck/);
    // intet av forsøkene endret raden
    expect(await status()).toBe("active");
    expect((await admin.query("SELECT revoke_reason, revoked_at, revoked_by FROM identity_provider_links WHERE link_id = 'link-0005'")).rows[0]).toEqual({ revoke_reason: null, revoked_at: null, revoked_by: null });
  });

  it("feltgrenser: tomme/for lange verdier avvises (link_id 8..80, subject 1..255, issuer 1..512)", async () => {
    expect(await errorOf(insertLink("t-a", { link_id: "short", subject: "s-len-1" }))).toMatch(/violates check constraint/);
    expect(await errorOf(insertLink("t-a", { link_id: "link-len-0002", subject: "x".repeat(256) }))).toMatch(/violates check constraint/);
    expect(await errorOf(insertLink("t-a", { link_id: "link-len-0003", subject: "" }))).toMatch(/violates check constraint/);
    expect(await errorOf(insertLink("t-a", { link_id: "link-len-0004", subject: "s-len-4", issuer: "i".repeat(513) }))).toMatch(/violates check constraint/);
    expect(await errorOf(insertLink("t-a", { link_id: "link-len-0005", subject: "s-len-5", approval_ref: "" }))).toMatch(/violates check constraint/);
  });

  it("kaskade: fjernes medlemskapet, fjernes koblingen (personens koblinger i ANDRE tenants består); fjernes tenanten, fjernes tenantens forsøk", async () => {
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ('p-c', 'C')");
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-c', 'C', 'business'), ('t-d', 'D', 'business')");
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ('p-c', 't-c'), ('p-c', 't-d')");
    await insertLink("t-c", { link_id: "link-casc-1", tenant_id: "t-c", person_id: "p-c", subject: "sub-casc", linked_by: "p-c" });
    await insertLink("t-d", { link_id: "link-casc-2", tenant_id: "t-d", person_id: "p-c", subject: "sub-casc-2", linked_by: "p-c" });
    await attemptsInsert("t-d", { attempt_id: "attempt-casc-00001", state_hash: "c".repeat(64) });
    await admin.query("DELETE FROM person_tenants WHERE person_id = 'p-c' AND tenant_id = 't-c'");
    const afterMembership = await admin.query("SELECT link_id FROM identity_provider_links WHERE person_id = 'p-c' ORDER BY 1");
    expect(afterMembership.rows.map((r) => r.link_id)).toEqual(["link-casc-2"]);
    await admin.query("DELETE FROM person_tenants WHERE person_id = 'p-c' AND tenant_id = 't-d'");
    await admin.query("DELETE FROM tenants WHERE tenant_id = 't-d'");
    const left = await admin.query("SELECT (SELECT count(*)::int FROM identity_provider_links WHERE tenant_id = 't-d') AS links, (SELECT count(*)::int FROM oidc_login_attempts WHERE tenant_id = 't-d') AS attempts");
    expect(left.rows[0]).toEqual({ links: 0, attempts: 0 });
  });
});

describe("oidc_login_attempts: invarianter i databasen", () => {
  it("et forsøk kan opprettes; hashene må være 64 hex-tegn; TTL er maks 15 minutter og må være fremover", async () => {
    await attemptsInsert("t-login", { attempt_id: "attempt-0000000001", state_hash: HASH_A });
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000002", state_hash: "not-hex" }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000003", state_hash: "c".repeat(63) }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000004", state_hash: "d".repeat(64), binding_hash: "G".repeat(64) }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000005", state_hash: "e".repeat(64), ttl: "16 minutes" }))).toMatch(/oidc_login_attempts_ttl_ck/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000006", state_hash: "f".repeat(64), ttl: "-1 minutes" }))).toMatch(/oidc_login_attempts_ttl_ck/);
    await attemptsInsert("t-login", { attempt_id: "attempt-0000000007", state_hash: "1".repeat(64), ttl: "15 minutes" });
  });

  it("(tenant, state_hash) er unikt innen en tenant; samme hash i en annen tenant er uavhengig (ingen kryss-tenant eksistensorakel)", async () => {
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000008", state_hash: HASH_A }))).toMatch(/oidc_login_attempts_state_key/);
    await attemptsInsert("t-a", { attempt_id: "attempt-0000000009", state_hash: HASH_A });
  });

  it("feltgrenser: for korte/lange nonce, verifier (RFC 7636: 43..128) og tom redirect_uri avvises", async () => {
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000010", state_hash: "2".repeat(64), nonce: "short" }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000011", state_hash: "3".repeat(64), code_verifier: "v".repeat(42) }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000012", state_hash: "4".repeat(64), code_verifier: "v".repeat(129) }))).toMatch(/violates check constraint/);
    expect(await errorOf(attemptsInsert("t-login", { attempt_id: "attempt-0000000013", state_hash: "5".repeat(64), redirect_uri: "" }))).toMatch(/violates check constraint/);
  });

  it("forbruk er atomisk enkeltbruk: den første UPDATE ... WHERE consumed_at IS NULL RETURNING får raden, den andre ingenting", async () => {
    const consume = () => withTenantTransaction(app, "t-login", (c) => c.query("UPDATE oidc_login_attempts SET consumed_at = now() WHERE tenant_id = 't-login' AND state_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING attempt_id", [HASH_A]));
    const [first, second] = [await consume(), await consume()];
    expect([first.rowCount, second.rowCount]).toEqual([1, 0]);
    // to samtidige forbruk gir nøyaktig ett treff
    await attemptsInsert("t-login", { attempt_id: "attempt-0000000020", state_hash: "9".repeat(64) });
    const race = await Promise.all(Array.from({ length: 6 }, () => withTenantTransaction(app, "t-login", (c) => c.query("UPDATE oidc_login_attempts SET consumed_at = now() WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING attempt_id", ["9".repeat(64)]))));
    expect(race.map((r) => r.rowCount).sort()).toEqual([0, 0, 0, 0, 0, 1]);
  });

  it("et utløpt forsøk kan ikke forbrukes, og opprydding sletter kun utløpte rader i EGEN tenant", async () => {
    await admin.query(`INSERT INTO oidc_login_attempts (attempt_id, tenant_id, state_hash, binding_hash, issuer, nonce, code_verifier, redirect_uri, started_at, created_at, expires_at)
      VALUES ('attempt-old-000001', 't-login', $1, $2, $3, $4, $5, 'https://jarvis.example.test/cb', now() - interval '3 hours', now() - interval '3 hours', now() - interval '2 hours 55 minutes'),
             ('attempt-old-000002', 't-a', $6, $2, $3, $4, $5, 'https://jarvis.example.test/cb', now() - interval '3 hours', now() - interval '3 hours', now() - interval '2 hours 55 minutes')`,
      ["7".repeat(64), HASH_B, ISSUER, "n".repeat(43), "v".repeat(64), "8".repeat(64)]);
    const consumed = await withTenantTransaction(app, "t-login", (c) => c.query("UPDATE oidc_login_attempts SET consumed_at = now() WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING attempt_id", ["7".repeat(64)]));
    expect(consumed.rowCount).toBe(0);
    const deleted = await withTenantTransaction(app, "t-login", (c) => c.query("DELETE FROM oidc_login_attempts WHERE tenant_id = 't-login' AND expires_at < now() - interval '1 hour'"));
    expect(deleted.rowCount).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM oidc_login_attempts WHERE attempt_id = 'attempt-old-000002'")).rows[0].n).toBe(1);
    // en annen tenants kontekst kan ikke slette eller se login-tenantens rader
    const foreign = await withTenantTransaction(app, "t-b", (c) => c.query("DELETE FROM oidc_login_attempts"));
    expect(foreign.rowCount).toBe(0);
    expect((await withTenantTransaction(app, "t-b", (c) => c.query("SELECT 1 FROM oidc_login_attempts"))).rowCount).toBe(0);
  });
});
