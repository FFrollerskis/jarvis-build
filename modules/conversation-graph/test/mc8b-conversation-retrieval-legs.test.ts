import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { ConversationGraphService } from "../src/service.ts";

/**
 * WP-MC8b DA2 (conversation-graph): SKRIPTET POOL - hver spørring i `ConversationGraphService` får fremmede rader (annen tenant, feil space, uten tenant) på kjent posisjon, uten database.
 * Beviset for at HVER lesing er koblet til valideringen (ikke bare leddene som tilfeldigvis har data i DB-testen): identitetsoppslag (kanal, telefon, id, effektiv identitet), lenkelister
 * (per identitet, per kilde), forpliktelser, tidslinje, kanal-nåbarhet og den tenant-brede køen. Legitime kall (kun egne rader) er uendret og gir ingen overtredelser.
 */
const A = "tenant-cvl-a";
const B = "tenant-cvl-b";
const SPACE: MemorySpace = "business";
const NOW = Date.parse("2026-09-04T12:00:00Z");

interface Call {
  sql: string;
  params: unknown[];
}
type Handler = (sql: string, params: unknown[]) => unknown[] | undefined;

function scriptedPool(handler: Handler): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config/.test(sql)) return { rows: [], rowCount: 0 };
      const rows = handler(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, calls };
}

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
  const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

const identityRow = (id: string, tenant: string | undefined, space = "business", extra: Record<string, unknown> = {}) => ({
  identity_id: id, tenant_id: tenant, memory_space_id: space, display_name: `navn-${id}`, linked_business_contact_id: "c-1", linked_person_id: null, status: "active",
  merged_into_identity_id: null, created_by_person_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...extra
});
const linkRow = (id: string, tenant: string | undefined, space = "business") => ({
  link_id: id, tenant_id: tenant, memory_space_id: space, identity_id: "i-own", channel: "email", channel_identifier: `${id}@example.test`, confidence: 1, match_method: "manual",
  source_type: "src", source_instance_id: null, external_id: "ext-1", status: "active", created_by_person_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", revoked_at: null
});
const reachRow = (id: string, tenant: string, space = "business") => ({ channel: "email", channel_identifier: `${id}@example.test`, confidence: 1, match_method: "manual", tenant_id: tenant, memory_space_id: space });
const followupRow = (id: string, tenant: string, space = "business") => ({
  followup_id: id, tenant_id: tenant, memory_space_id: space, contact_id: "c-1", title: `tittel-${id}`, reason: null, next_action: null, due_at: "2026-12-01T09:00:00.000Z", priority: "normal", status: "open"
});
/** `crossChannelCommitments` leser en smalere kolonneliste enn tverr-kanal-køen (ingen `contact_id`): radformen under er den den ekte SQL-en gir. */
const commitmentRow = (id: string, tenant: string, space = "business") => ({
  followup_id: id, tenant_id: tenant, memory_space_id: space, title: `tittel-${id}`, reason: null, next_action: null, due_at: "2026-12-01T09:00:00.000Z", priority: "normal", status: "open"
});
const loopRow = (id: string, tenant: string, space = "business") => ({
  open_loop_id: id, tenant_id: tenant, memory_space_id: space, contact_id: "c-1", loop_type: "stalled_opportunity", reason: `grunn-${id}`, next_action: null, due_at: null, priority: "high", detection_method: "deterministic", canonical_uri: null
});
const activityRow = (id: string, tenant: string, space = "business") => ({
  activity_id: id, tenant_id: tenant, memory_space_id: space, activity_type: "note", summary: `sammendrag-${id}`, canonical_uri: null, occurred_at: "2026-02-01T00:00:00Z"
});

const BY_CHANNEL = /SELECT ci\.\* FROM conversation_identities ci\s+JOIN conversation_channel_links l ON l\.identity_id = ci\.identity_id\s+WHERE/;
const BY_PHONE = /SELECT DISTINCT ci\.\*/;
const IDENTITY_BY_ID = /^SELECT \* FROM conversation_identities WHERE tenant_id = \$1 AND identity_id = \$2$/;
const LINKS_BY_IDENTITY = /FROM conversation_channel_links WHERE tenant_id = \$1 AND identity_id = \$2/;
const LINKS_BY_SOURCE = /FROM conversation_channel_links WHERE tenant_id = \$1 AND source_type = \$2/;
const FOLLOWUPS_BY_CONTACT = /FROM business_followups WHERE tenant_id = \$1 AND contact_id = \$2/;
const FOLLOWUPS_ALL = /FROM business_followups\s+WHERE tenant_id = \$1 AND status = 'open'/;
const OPEN_LOOPS = /FROM business_open_loops/;
const REACH = /SELECT channel, channel_identifier, confidence, match_method, tenant_id, memory_space_id/;
const ATTENTION_IDENTITIES = /SELECT \* FROM conversation_identities\s+WHERE tenant_id = \$1 AND status = 'active' AND linked_business_contact_id = ANY/;
const ACTIVITIES = /FROM business_activities/;

const reasons = (reports: Array<{ violations: readonly RetrievalViolation[] }>): string[] => reports.flatMap((r) => r.violations.map((v) => v.reason)).sort();
const entries = (reports: Array<{ entry: string }>): string[] => [...new Set(reports.map((r) => r.entry))].sort();
const entry = (name: string): string => `conversation-graph:ConversationGraphService.${name}`;

describe("identitetsoppslag: fremmed rad, rad i feil space og rad uten tenant fjernes FØR retur", () => {
  const CASES: Array<{ name: string; match: RegExp; call: (s: ConversationGraphService) => Promise<unknown> }> = [
    { name: "resolveIdentityByChannel", match: BY_CHANNEL, call: (s) => s.resolveIdentityByChannel(A, SPACE, "email", "x@example.test") },
    { name: "resolveIdentityByPhone", match: BY_PHONE, call: (s) => s.resolveIdentityByPhone(A, SPACE, "+4711111101") },
    { name: "readIdentity", match: IDENTITY_BY_ID, call: (s) => s.readIdentity(A, SPACE, "i-own") }
  ];
  it.each(CASES)("$name", async ({ name, match, call }) => {
    // 1) kun fremmede/uautoriserte rader: null (ukjent forblir ukjent), tre ulike årsaker rapportert
    const bad = collectingGuard();
    const { pool } = scriptedPool((sql) => (match.test(sql) ? [identityRow("i-foreign", B), identityRow("i-wrong-space", A, "personal"), identityRow("i-none", undefined)] : undefined));
    expect(await call(new ConversationGraphService(pool, { guard: bad.guard }))).toBeNull();
    expect(reasons(bad.reports)).toEqual(["space_not_authorized", "tenant_mismatch", "tenant_missing"]);
    expect(entries(bad.reports)).toEqual([entry(name)]);
    // 2) en egen rad sammen med fremmede: den egne returneres UENDRET (samme felter), de fremmede er borte
    const mixed = collectingGuard();
    const own = identityRow("i-own", A);
    const { pool: pool2 } = scriptedPool((sql) => (match.test(sql) ? [identityRow("i-foreign", B), own] : undefined));
    expect(await call(new ConversationGraphService(pool2, { guard: mixed.guard }))).toEqual(own);
    expect(reasons(mixed.reports)).toEqual(["tenant_mismatch"]);
    // 3) legitimt kall: ingen overtredelser
    const clean = collectingGuard();
    const { pool: pool3 } = scriptedPool((sql) => (match.test(sql) ? [own] : undefined));
    expect(await call(new ConversationGraphService(pool3, { guard: clean.guard }))).toEqual(own);
    expect(clean.reports).toEqual([]);
  });
});

describe("lenkelister: fremmede og uautoriserte lenker fjernes, rekkefølgen for de egne er uendret", () => {
  const CASES: Array<{ name: string; match: RegExp; call: (s: ConversationGraphService) => Promise<Array<{ link_id: string }>> }> = [
    { name: "listChannelLinks", match: LINKS_BY_IDENTITY, call: (s) => s.listChannelLinks(A, SPACE, "i-own") },
    { name: "listLinksBySource", match: LINKS_BY_SOURCE, call: (s) => s.listLinksBySource(A, SPACE, { source_type: "src", external_id: "ext-1" }) }
  ];
  it.each(CASES)("$name", async ({ name, match, call }) => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => (match.test(sql) ? [linkRow("l1", A), linkRow("l-foreign", B), linkRow("l2", A), linkRow("l-space", A, "personal"), linkRow("l-none", undefined)] : undefined));
    const links = await call(new ConversationGraphService(pool, { guard }));
    expect(links.map((l) => l.link_id)).toEqual(["l1", "l2"]);
    expect(reasons(reports)).toEqual(["space_not_authorized", "tenant_mismatch", "tenant_missing"]);
    expect(entries(reports)).toEqual([entry(name)]);
  });
});

describe("resolveEffectiveIdentity: hvert ledd i merge-kjeden valideres", () => {
  function chain(rows: Record<string, unknown>): { svc: ConversationGraphService; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql, params) => (IDENTITY_BY_ID.test(sql) ? [rows[String(params[1])]].filter((r) => r !== undefined) : undefined));
    return { svc: new ConversationGraphService(pool, { guard }), reports };
  }
  it("en gyldig kjede følges til den aktive identiteten (uendret atferd)", async () => {
    const { svc, reports } = chain({
      "i-1": identityRow("i-1", A, "business", { status: "merged", merged_into_identity_id: "i-2" }),
      "i-2": identityRow("i-2", A)
    });
    expect((await svc.resolveEffectiveIdentity(A, SPACE, "i-1"))?.identity_id).toBe("i-2");
    expect(reports).toEqual([]);
  });
  it("et fremmed ledd avslutter kjeden med null (aldri den fremmede identiteten)", async () => {
    const { svc, reports } = chain({
      "i-1": identityRow("i-1", A, "business", { status: "merged", merged_into_identity_id: "i-2" }),
      "i-2": identityRow("i-2", B)
    });
    expect(await svc.resolveEffectiveIdentity(A, SPACE, "i-1")).toBeNull();
    expect(reasons(reports)).toEqual(["tenant_mismatch"]);
    expect(entries(reports)).toEqual([entry("resolveEffectiveIdentity")]);
  });
  it("et første ledd i feil space eller uten tenant gir null", async () => {
    for (const row of [identityRow("i-1", A, "personal"), identityRow("i-1", undefined)]) {
      const { svc } = chain({ "i-1": row });
      expect(await svc.resolveEffectiveIdentity(A, SPACE, "i-1")).toBeNull();
    }
  });
});

describe("forpliktelser, tidslinje og kanal-nåbarhet: fremmede rader fjernes, utvendig radform er uendret", () => {
  const ownIdentity = identityRow("i-own", A);
  function script(extra: Handler): Handler {
    return (sql, params) => (IDENTITY_BY_ID.test(sql) ? [ownIdentity] : extra(sql, params));
  }

  it("crossChannelCommitments: kun egne oppfølginger, uten interne kolonner", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool(script((sql) => (FOLLOWUPS_BY_CONTACT.test(sql) ? [commitmentRow("f-foreign", B), commitmentRow("f-own", A), commitmentRow("f-space", A, "personal")] : undefined)));
    const result = await new ConversationGraphService(pool, { guard }).crossChannelCommitments(A, SPACE, "i-own");
    expect(result.map((c) => c.followup_id)).toEqual(["f-own"]);
    expect(Object.keys(result[0] as object).sort()).toEqual(["due_at", "followup_id", "next_action", "priority", "reason", "status", "title"]);
    expect(reasons(reports)).toEqual(["space_not_authorized", "tenant_mismatch"]);
    expect(entries(reports)).toEqual([entry("crossChannelCommitments")]);
  });

  it("identityTimeline: kun egne aktiviteter, uten interne kolonner", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool(script((sql) => (ACTIVITIES.test(sql) ? [activityRow("a-foreign", B), activityRow("a-own", A), activityRow("a-space", A, "personal")] : undefined)));
    const result = await new ConversationGraphService(pool, { guard }).identityTimeline(A, SPACE, "i-own");
    expect(result.map((e) => e.activity_id)).toEqual(["a-own"]);
    expect(Object.keys(result[0] as object).sort()).toEqual(["activity_id", "activity_type", "canonical_uri", "occurred_at", "summary"]);
    expect(reasons(reports)).toEqual(["space_not_authorized", "tenant_mismatch"]);
    expect(entries(reports)).toEqual([entry("identityTimeline")]);
  });

  it("crossChannelCommitmentView: kanaler, oppfølginger og åpne løkker fra andre tenanter/spaces forsvinner", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool(
      script((sql) => {
        if (REACH.test(sql)) return [reachRow("k-foreign", B), reachRow("k-own", A), reachRow("k-space", A, "personal")];
        if (FOLLOWUPS_ALL.test(sql)) return [followupRow("f-foreign", B), followupRow("f-own", A)];
        if (OPEN_LOOPS.test(sql)) return [loopRow("o-foreign", B), loopRow("o-own", A), loopRow("o-space", A, "personal")];
        return undefined;
      })
    );
    const view = await new ConversationGraphService(pool, { guard }).crossChannelCommitmentView(A, SPACE, "i-own", NOW);
    expect(view.resolution).toBe("resolved");
    expect(view.channels.map((c) => c.channel_identifier)).toEqual(["k-own@example.test"]);
    expect(Object.keys(view.channels[0] as object).sort()).toEqual(["channel", "channel_identifier", "confidence", "match_method"]);
    expect(view.commitments.map((c) => c.source_id).sort()).toEqual(["f-own", "o-own"]);
    expect(JSON.stringify(view)).not.toContain("foreign");
    expect(entries(reports)).toEqual([entry("activeChannelReach"), entry("commitmentsForContacts")]);
    expect(reasons(reports)).toEqual(["space_not_authorized", "space_not_authorized", "tenant_mismatch", "tenant_mismatch", "tenant_mismatch"]);
  });

  it("crossChannelAttention: den tenant-brede køen, fremmede identiteter og kanaler fjernes", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => {
      if (FOLLOWUPS_ALL.test(sql)) return [followupRow("f-foreign", B), followupRow("f-own", A)];
      if (OPEN_LOOPS.test(sql)) return [loopRow("o-foreign", B)];
      if (ATTENTION_IDENTITIES.test(sql)) return [identityRow("i-foreign", B), identityRow("i-own", A), identityRow("i-space", A, "personal")];
      if (REACH.test(sql)) return [reachRow("k-foreign", B), reachRow("k-own", A)];
      return undefined;
    });
    const queue = await new ConversationGraphService(pool, { guard }).crossChannelAttention(A, SPACE, NOW);
    expect(queue.map((q) => q.commitment.source_id)).toEqual(["f-own"]);
    expect(queue[0]?.identities.map((i) => i.identity_id)).toEqual(["i-own"]);
    expect(queue[0]?.channels.map((c) => c.channel_identifier)).toEqual(["k-own@example.test"]);
    expect(queue[0]?.channel_reachable).toBe(true);
    expect(JSON.stringify(queue)).not.toContain("foreign");
    expect(entries(reports)).toEqual([entry("activeChannelReach"), entry("commitmentsForContacts"), entry("crossChannelAttention")]);
  });

  it("legitime kall (kun egne rader) gir ingen overtredelser og uendret resultat", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => {
      if (IDENTITY_BY_ID.test(sql)) return [ownIdentity];
      if (FOLLOWUPS_ALL.test(sql)) return [followupRow("f-own", A)];
      if (OPEN_LOOPS.test(sql)) return [loopRow("o-own", A)];
      if (ATTENTION_IDENTITIES.test(sql)) return [ownIdentity];
      if (REACH.test(sql)) return [reachRow("k-own", A)];
      if (FOLLOWUPS_BY_CONTACT.test(sql)) return [commitmentRow("f-own", A)];
      if (ACTIVITIES.test(sql)) return [activityRow("a-own", A)];
      return undefined;
    });
    const svc = new ConversationGraphService(pool, { guard });
    expect((await svc.crossChannelAttention(A, SPACE, NOW)).length).toBe(2);
    expect((await svc.crossChannelCommitmentView(A, SPACE, "i-own", NOW)).commitments.length).toBe(2);
    expect((await svc.crossChannelCommitments(A, SPACE, "i-own")).length).toBe(1);
    expect((await svc.identityTimeline(A, SPACE, "i-own")).length).toBe(1);
    expect(reports).toEqual([]);
    expect(guard.violations).toBe(0);
  });
});
