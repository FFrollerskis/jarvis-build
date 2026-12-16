import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BusinessService } from "@jarvis/business";
import { RetrievalGuard, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { superuserPool, violationRowCount, waitForViolationRows } from "../../core/test/support/mc8b-default-wiring.ts";
import { ConversationGraphService } from "../src/service.ts";

/**
 * WP-MC8b DA2 (conversation-graph): negativ org A/B-test av ALLE lesningene i `ConversationGraphService` mot ekte embedded Postgres.
 *  - ÆRLIG RLS (runtime-rollen, NOBYPASSRLS): A ser aldri B (begge retninger), også med IDENTISK nøkkel (samme e-post, samme telefonnummer, samme kilde-id i begge tenanter), med den andres identitets-id,
 *    i feil memory space og med feil/manglende tenant.
 *  - ØDELAGT RLS (simulert med en superuser-pool, som omgår RLS selv med FORCE): (1) en lenke som peker på en ANNEN tenants identitet (FK-sjekker respekterer ikke RLS) gir den fremmede identiteten
 *    i JOIN-en - vakten fjerner den FØR retur; (2) lesninger uten space-filter i SQL-en (en personlig-space-kontekst mot forretnings-space-data) lekker mellom spaces - vakten fjerner dem også.
 *    Hver fjerning gir en revisjonsrad `retrieval_isolation_violation` og en loggkode uten innhold.
 * Skriptede pooler per ledd ligger i `mc8b-conversation-retrieval-legs.test.ts`.
 */
const A = "tenant-cv-a";
const B = "tenant-cv-b";
const SPACE = "business" as const;
const MARK: Record<string, string> = { [A]: "ALFASPOR", [B]: "BETASPOR" };
const SHARED_EMAIL = "delt@example.test";
const SHARED_PHONE = "+4711111199";
const SOURCE = { source_type: "google_contacts", external_id: "people/c-delt" };
const NOW = Date.parse("2026-09-04T12:00:00Z");
const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];

interface Seed {
  identityId: string;
  contactId: string;
  ownEmail: string;
  followupTitle: string;
  loopReason: string;
  activitySummary: string;
}

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
let graph: ConversationGraphService;
const seeds: Record<string, Seed> = {};

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8b-conv-"));
  const leased = await startLeasedEmbeddedPostgres(
    (leasedPort) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "test-superuser-pw", port: leasedPort, persistent: false }),
    { identity: { user: "postgres", password: "test-superuser-pw", database: "postgres" } }
  );
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc8b_conv LOGIN PASSWORD 'rt-pw' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc8b_conv");
  app = createPool({ host: "127.0.0.1", port, database: "jarvis_test", user: "jarvis_mc8b_conv", password: "rt-pw" });
  graph = new ConversationGraphService(app);
  const business = new BusinessService(app);
  for (const t of [A, B]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [t]);
    const company = await business.createCompany(t, SPACE, { name: `Selskap ${MARK[t]}` });
    const ownEmail = `person@${t}.example.test`;
    const contact = await business.createContact(t, SPACE, { name: `Kontakt ${MARK[t]}`, company_id: company.company_id, email: ownEmail });
    const followupTitle = `Oppfølging ${MARK[t]}`;
    await business.createFollowup(t, SPACE, { title: followupTitle, due_at: "2026-12-01T09:00:00Z", contact_id: contact.contact_id, reason: `Grunn ${MARK[t]}`, next_action: `Neste ${MARK[t]}` });
    const activitySummary = `Notat ${MARK[t]}`;
    await business.recordActivity(t, SPACE, { activity_type: "note", summary: activitySummary, contact_id: contact.contact_id });
    const loopReason = `Sløyfe ${MARK[t]}`;
    await admin.query(
      `INSERT INTO business_open_loops (open_loop_id, tenant_id, memory_space_id, contact_id, loop_type, detection_key, detection_method, reason, next_action, priority, status, due_at)
       VALUES ($1, $2, $3, $4, 'stalled_opportunity', $5, 'deterministic', $6, $7, 'high', 'open', '2026-09-01T09:00:00Z')`,
      [`ol-${t}`, t, SPACE, contact.contact_id, `mc8b:${t}`, loopReason, `Ring ${MARK[t]}`]
    );
    const first = await graph.linkChannelIdentity(t, SPACE, { channel: "email", channel_identifier: ownEmail, confidence: 1, match_method: "exact_email", linked_business_contact_id: contact.contact_id, display_name: `Person ${MARK[t]}` });
    const identityId = first.identity_id;
    await graph.linkChannelIdentity(t, SPACE, { identity_id: identityId, channel: "email", channel_identifier: SHARED_EMAIL, confidence: 1, match_method: "exact_email" });
    await graph.linkChannelIdentity(t, SPACE, { identity_id: identityId, channel: "phone", channel_identifier: SHARED_PHONE, confidence: 1, match_method: "exact_phone_e164" });
    await graph.linkChannelIdentity(t, SPACE, { identity_id: identityId, channel: "telegram", channel_identifier: `tg-${t}`, confidence: 1, match_method: "owner_configured", ...SOURCE });
    seeds[t] = { identityId, contactId: contact.contact_id, ownEmail, followupTitle, loopReason, activitySummary };
  }
  // Tenant A: en identitet i personlig space som peker på forretningskontakten (kryss-space-peker, planlagt som admin) med en forretnings-space-lenke - kun en ødelagt RLS-kontekst kan se dem sammen.
  await admin.query(
    `INSERT INTO conversation_identities (identity_id, tenant_id, memory_space_id, display_name, linked_business_contact_id, status) VALUES ('ident-personal-a', $1, 'personal', $2, $3, 'active')`,
    [A, `Personlig ${MARK[A]}`, (seeds[A] as Seed).contactId]
  );
  await admin.query(
    `INSERT INTO conversation_channel_links (link_id, tenant_id, memory_space_id, identity_id, channel, channel_identifier, confidence, match_method, status)
     VALUES ('link-personal-a-biz', $1, $2, 'ident-personal-a', 'email', 'kryss@example.test', 1, 'manual', 'active')`,
    [A, SPACE]
  );
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const seedOf = (tenant: string): Seed => seeds[tenant] as Seed;

describe("ÆRLIG RLS: org A ser aldri org B (begge retninger)", () => {
  it.each(DIRECTIONS)("%s -> %s: oppslag med IDENTISK nøkkel (samme e-post, telefonnummer og kilde-id i begge tenanter) gir kun egne rader", async (from, to) => {
    const byEmail = await graph.resolveIdentityByChannel(from, SPACE, "email", SHARED_EMAIL);
    expect(byEmail?.identity_id).toBe(seedOf(from).identityId);
    expect(byEmail?.tenant_id).toBe(from);
    const byPhone = await graph.resolveIdentityByPhone(from, SPACE, SHARED_PHONE);
    expect(byPhone?.identity_id).toBe(seedOf(from).identityId);
    const bySource = await graph.listLinksBySource(from, SPACE, SOURCE);
    expect(bySource.map((l) => l.identity_id)).toEqual([seedOf(from).identityId]);
    expect(bySource.every((l) => l.tenant_id === from)).toBe(true);
    // den andre tenantens egne nøkler er ukjente
    expect(await graph.resolveIdentityByChannel(from, SPACE, "email", seedOf(to).ownEmail)).toBeNull();
    expect(await graph.resolveIdentityByChannel(from, SPACE, "telegram", `tg-${to}`)).toBeNull();
  });

  it.each(DIRECTIONS)("%s -> %s: den andres identitets-id gir null/tomt på alle lesinger", async (from, to) => {
    const other = seedOf(to).identityId;
    expect(await graph.readIdentity(from, SPACE, other)).toBeNull();
    expect(await graph.resolveEffectiveIdentity(from, SPACE, other)).toBeNull();
    expect(await graph.listChannelLinks(from, SPACE, other)).toEqual([]);
    expect(await graph.crossChannelCommitments(from, SPACE, other)).toEqual([]);
    expect(await graph.identityTimeline(from, SPACE, other)).toEqual([]);
    const view = await graph.crossChannelCommitmentView(from, SPACE, other, NOW);
    expect(view).toMatchObject({ resolution: "identity_not_found", effective_identity_id: null, channels: [], commitments: [] });
  });

  it.each(DIRECTIONS)("%s -> %s: egne lesinger er ikke tomme (kontroll mot vakuøs test) og bærer aldri den andres spor", async (from, to) => {
    const me = seedOf(from);
    const links = await graph.listChannelLinks(from, SPACE, me.identityId);
    expect(links.length).toBe(4);
    const commitments = await graph.crossChannelCommitments(from, SPACE, me.identityId);
    expect(commitments.map((c) => c.title)).toEqual([me.followupTitle]);
    expect(Object.keys(commitments[0] as object).sort()).toEqual(["due_at", "followup_id", "next_action", "priority", "reason", "status", "title"]);
    const timeline = await graph.identityTimeline(from, SPACE, me.identityId);
    expect(timeline.map((e) => e.summary)).toEqual([me.activitySummary]);
    expect(Object.keys(timeline[0] as object).sort()).toEqual(["activity_id", "activity_type", "canonical_uri", "occurred_at", "summary"]);
    const view = await graph.crossChannelCommitmentView(from, SPACE, me.identityId, NOW);
    expect(view.resolution).toBe("resolved");
    expect(view.commitments.length).toBe(2);
    expect(view.channels.length).toBe(4);
    expect(Object.keys(view.channels[0] as object).sort()).toEqual(["channel", "channel_identifier", "confidence", "match_method"]);
    const attention = await graph.crossChannelAttention(from, SPACE, NOW);
    expect(attention.length).toBe(2);
    const everything = JSON.stringify({ links, commitments, timeline, view, attention });
    expect(everything).not.toContain(MARK[to] as string);
    expect(everything).not.toContain(`"${to}"`);
    expect(everything).toContain(MARK[from] as string);
  });

  it("feil space: forretningsdata er usynlig fra personlig space (alle lesinger)", async () => {
    const me = seedOf(A);
    expect(await graph.readIdentity(A, "personal", me.identityId)).toBeNull();
    expect(await graph.resolveIdentityByChannel(A, "personal", "email", SHARED_EMAIL)).toBeNull();
    expect(await graph.resolveIdentityByPhone(A, "personal", SHARED_PHONE)).toBeNull();
    expect(await graph.listChannelLinks(A, "personal", me.identityId)).toEqual([]);
    expect(await graph.listLinksBySource(A, "personal", SOURCE)).toEqual([]);
    expect(await graph.crossChannelAttention(A, "personal", NOW)).toEqual([]);
  });

  it("feil eller manglende tenant gir tomt svar på alle lesinger", async () => {
    const me = seedOf(A);
    for (const tenant of ["tenant-cv-zzz", "", ` ${A}`, A.toUpperCase()]) {
      expect(await graph.readIdentity(tenant, SPACE, me.identityId), JSON.stringify(tenant)).toBeNull();
      expect(await graph.resolveIdentityByChannel(tenant, SPACE, "email", SHARED_EMAIL), JSON.stringify(tenant)).toBeNull();
      expect(await graph.listChannelLinks(tenant, SPACE, me.identityId), JSON.stringify(tenant)).toEqual([]);
      expect(await graph.crossChannelAttention(tenant, SPACE, NOW), JSON.stringify(tenant)).toEqual([]);
    }
  });
});

describe("STANDARDKOBLING (F1): tjenesten bygget UTEN guard-valg på en superuser-pool skriver selv revisjonsraden", () => {
  it.each(DIRECTIONS)("%s -> %s: ConversationGraphService(pool) uten options fjerner den fremmede identiteten og skriver nøyaktig én revisjonsrad i FORESPURT tenants strøm", async (from, to) => {
    const identifier = `gift-default-${from}@example.test`;
    const planter = await admin.connect();
    try {
      await planter.query("BEGIN");
      await planter.query("SET LOCAL session_replication_role = replica"); // FK-laget svikter bevisst (se kryss-tenant-peker-testen)
      await planter.query(
        `INSERT INTO conversation_channel_links (link_id, tenant_id, memory_space_id, identity_id, channel, channel_identifier, confidence, match_method, status)
         VALUES ($1, $2, $3, $4, 'email', $5, 1, 'manual', 'active')`,
        [`link-default-${from}`, from, SPACE, seedOf(to).identityId, identifier]
      );
      await planter.query("COMMIT");
    } finally {
      planter.release();
    }
    const pool = superuserPool(port, "jarvis_test", "postgres", "test-superuser-pw");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const svc = new ConversationGraphService(pool); // ingen `guard`: slik main.ts bygger den
      const before = await violationRowCount(admin, from);
      const beforeForeign = await violationRowCount(admin, to);
      expect(await svc.resolveIdentityByChannel(from, SPACE, "email", identifier)).toBeNull();
      const rows = await waitForViolationRows(admin, from, before);
      expect(rows.length).toBe(1);
      expect(rows[0]?.decision).toBe("DENY");
      expect(String(rows[0]?.payload["entry"])).toBe("conversation-graph:ConversationGraphService.resolveIdentityByChannel");
      expect(await violationRowCount(admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(seedOf(to).identityId);
      expect(everything).not.toContain(MARK[to] as string);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});

describe("ØDELAGT RLS (simulert): superuser-pool omgår RLS, men validering FØR retur holder A utenfor B og business utenfor personal", () => {
  async function bypass(): Promise<{ pool: pg.Pool; guard: RetrievalGuard; svc: ConversationGraphService }> {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
    pool.on("error", () => undefined);
    const guard = RetrievalGuard.forPool(pool);
    return { pool, guard, svc: new ConversationGraphService(pool, { guard }) };
  }
  async function auditedEntries(tenant: string): Promise<{ entries: Set<string>; raw: string }> {
    const audit = await admin.query("SELECT decision, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [tenant]);
    expect(audit.rows.every((r) => (r as { decision: string }).decision === "DENY")).toBe(true);
    return { entries: new Set(audit.rows.map((r) => String((r as { payload: Record<string, unknown> }).payload["entry"]))), raw: JSON.stringify(audit.rows) };
  }

  it("KONTROLL (ikke vakuøst): på superuser-poolen ser rå SQL både den fremmede identiteten via en planlagt kryss-tenant-lenke og forretningsrader fra personlig space-kontekst", async () => {
    const { pool } = await bypass();
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
        expect(((await client.query("SELECT count(*)::int AS n FROM business_followups WHERE tenant_id = $1", [A])).rows[0] as { n: number }).n).toBeGreaterThan(0);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      const honest = await app.connect();
      try {
        await honest.query("BEGIN");
        await honest.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
        expect(((await honest.query("SELECT count(*)::int AS n FROM business_followups WHERE tenant_id = $1", [A])).rows[0] as { n: number }).n).toBe(0);
        await honest.query("ROLLBACK");
      } finally {
        honest.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("kryss-tenant-peker: en lenke i A som peker på Bs identitet gir null (JOIN-en returnerer Bs rad, vakten fjerner den), med revisjonsrad og logg uten innhold", async () => {
    // Migrasjon 078 (D-435) gjør FK-en `(tenant_id, identity_id)` tenant-scopet: selv som superuser avvises pekeren. Her SVIKTER FK-laget bevisst (session_replication_role = replica slår av FK-triggerne i den ene transaksjonen).
    await expect(
      admin.query(
        `INSERT INTO conversation_channel_links (link_id, tenant_id, memory_space_id, identity_id, channel, channel_identifier, confidence, match_method, status)
         VALUES ('link-poison-denied', $1, $2, $3, 'email', 'gift-denied@example.test', 1, 'manual', 'active')`,
        [A, SPACE, seedOf(B).identityId]
      )
    ).rejects.toThrow(/conversation_channel_links_identity_id_tenant_fkey/);
    const planter = await admin.connect();
    try {
      await planter.query("BEGIN");
      await planter.query("SET LOCAL session_replication_role = replica");
      await planter.query(
        `INSERT INTO conversation_channel_links (link_id, tenant_id, memory_space_id, identity_id, channel, channel_identifier, confidence, match_method, status)
         VALUES ('link-poison-a-to-b', $1, $2, $3, 'email', 'gift@example.test', 1, 'manual', 'active')`,
        [A, SPACE, seedOf(B).identityId]
      );
      await planter.query("COMMIT");
    } finally {
      planter.release();
    }
    expect(await graph.resolveIdentityByChannel(A, SPACE, "email", "gift@example.test")).toBeNull(); // ærlig RLS skjuler Bs identitet i JOIN-en
    const { pool, guard, svc } = await bypass();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const control = await pool.query(
        `SELECT ci.* FROM conversation_identities ci JOIN conversation_channel_links l ON l.identity_id = ci.identity_id WHERE l.tenant_id = $1 AND l.channel_identifier = 'gift@example.test'`,
        [A]
      );
      expect(control.rows.map((r) => (r as { tenant_id: string }).tenant_id)).toEqual([B]); // uten vakten ville Bs identitet blitt returnert
      expect(await svc.resolveIdentityByChannel(A, SPACE, "email", "gift@example.test")).toBeNull();
      await guard.drain();
      expect(guard.violations).toBe(1);
      const { entries, raw } = await auditedEntries(A);
      expect(entries.has("conversation-graph:ConversationGraphService.resolveIdentityByChannel")).toBe(true);
      const everything = raw + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(MARK[B] as string);
      expect(everything).not.toContain(seedOf(B).identityId);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it("kryss-space (samme tenant): en personlig-space-kontekst får aldri forretnings-space-rader, på noen av lesingene (hver lesing gir en egen revisjonsrad)", async () => {
    const { pool, guard, svc } = await bypass();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const me = seedOf(A);
      expect(await svc.readIdentity(A, "personal", me.identityId)).toBeNull();
      expect(await svc.resolveIdentityByChannel(A, "personal", "email", SHARED_EMAIL)).toBeNull();
      expect(await svc.resolveIdentityByPhone(A, "personal", SHARED_PHONE)).toBeNull();
      expect(await svc.resolveEffectiveIdentity(A, "personal", me.identityId)).toBeNull();
      expect(await svc.listChannelLinks(A, "personal", me.identityId)).toEqual([]);
      expect(await svc.listLinksBySource(A, "personal", SOURCE)).toEqual([]);
      // den personlige identiteten er egen rad i personlig space; alt den peker på i forretnings-space fjernes
      const personal = await svc.readIdentity(A, "personal", "ident-personal-a");
      expect(personal?.identity_id).toBe("ident-personal-a");
      expect(await svc.listChannelLinks(A, "personal", "ident-personal-a")).toEqual([]);
      expect(await svc.crossChannelCommitments(A, "personal", "ident-personal-a")).toEqual([]);
      expect(await svc.identityTimeline(A, "personal", "ident-personal-a")).toEqual([]);
      const view = await svc.crossChannelCommitmentView(A, "personal", "ident-personal-a", NOW);
      expect(view).toMatchObject({ resolution: "resolved", channels: [], commitments: [] });
      expect(await svc.crossChannelAttention(A, "personal", NOW)).toEqual([]);
      await guard.drain();
      const { entries, raw } = await auditedEntries(A);
      for (const entry of [
        "readIdentity", "resolveIdentityByChannel", "resolveIdentityByPhone", "resolveEffectiveIdentity", "listChannelLinks", "listLinksBySource",
        "crossChannelCommitments", "identityTimeline", "activeChannelReach", "commitmentsForContacts"
      ]) {
        expect(entries.has(`conversation-graph:ConversationGraphService.${entry}`), entry).toBe(true);
      }
      const everything = raw + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(MARK[A] as string);
      expect(everything).not.toContain(SHARED_EMAIL);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: legitime kall på superuser-poolen er uendret (egne rader, ingen overtredelser)", async (from, to) => {
    const { pool, guard, svc } = await bypass();
    try {
      const me = seedOf(from);
      expect((await svc.resolveIdentityByChannel(from, SPACE, "email", me.ownEmail))?.identity_id).toBe(me.identityId);
      expect((await svc.listChannelLinks(from, SPACE, me.identityId)).length).toBe(4);
      expect((await svc.crossChannelCommitmentView(from, SPACE, me.identityId, NOW)).commitments.length).toBe(2);
      expect((await svc.crossChannelAttention(from, SPACE, NOW)).length).toBe(2);
      expect(JSON.stringify(await svc.identityTimeline(from, SPACE, me.identityId))).not.toContain(MARK[to] as string);
      await guard.drain();
      // Tenant A har en planlagt identitet i personlig space som peker på samme kontakt: SQL-en i tverr-kanal-køen har ikke space-filter, så KUN en ødelagt RLS-kontekst ser den - vakten fjerner nøyaktig den ene raden.
      expect(guard.violations).toBe(from === A ? 1 : 0);
    } finally {
      await pool.end();
    }
  });
});
