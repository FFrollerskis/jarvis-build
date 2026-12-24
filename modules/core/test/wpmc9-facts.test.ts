import type pg from "pg";
import { describe, expect, it } from "vitest";
import { ORG_LIFECYCLE_STATES, ORG_OWNERSHIP_RELATIONS, type ConnectionRow, type ProviderVerificationRow } from "@jarvis/contracts";
import { decideFromRegistryRead } from "../src/connections/gate.ts";
import type { ConnectionCandidates, ConnectionReader } from "../src/connections/types.ts";
import { PgOrgFactsReader, type ConnectionFactsQuery } from "../src/index.ts";

/**
 * WP-MC9 del a, fiksrunde 1 (F5c, review B I9): ENHETSTESTER av `PgOrgFactsReader` (`facts.ts`) mot en falsk pool og en falsk MC6a-leser, uten database. Ekte Postgres som runtime-rollen (RLS, grants, låser) dekkes av `wpmc9-planner-db` og `wpmc9-facts-timeout-db`;
 * her låses de små kontraktene som en omskriving ellers kunne brutt uten at en DB-test merket det:
 *  - `readOrg` kaster `org_facts_profile_invalid` for en ukjent eierskapsrelasjon eller livssyklus, og `org_facts_tenant_unreadable` for en ukjent (eller manglende) tenant-art: aldri «personlig tenant, ta med» og aldri en stille korreksjon;
 *  - `readConnections` kaster `org_facts_environment_invalid` for et miljø utenfor de fire, FØR noe leses, og sender `person_id: "system"` og handlingsklasse `A` til MC6a sin leser/avgjørelse (en delegert rad for en annen person er aldri kandidat; en ventende rad er brukbar kun for klasse A), og avgjør med `now` fra spørringen (provider-verifiseringens utløp).
 * Alle feil bærer kun den faste koden (aldri tenant-id, radverdi eller databasetekst).
 */
const TENANT_SET_CONFIG = "SELECT set_config('jarvis.tenant_id', $1, true)";
const KIND_SQL = "SELECT kind FROM tenants WHERE tenant_id = $1";
const PROFILE_SQL = "SELECT ownership_relation, lifecycle_state FROM organizations WHERE tenant_id = $1";
const OWNER_SQL = "SELECT ownership_relation FROM organizations WHERE tenant_id = $1";

interface Call {
  readonly text: string;
  readonly params: readonly unknown[] | undefined;
}

function fakePool(rows: (text: string, params: readonly unknown[] | undefined) => unknown[] | Error): { pool: pg.Pool; calls: Call[]; released: () => number } {
  const calls: Call[] = [];
  let released = 0;
  const client = {
    query: async (text: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }> => {
      calls.push({ text, params });
      const answer = rows(text, params);
      if (answer instanceof Error) throw answer;
      return { rows: answer };
    },
    release: (): void => {
      released += 1;
    }
  };
  const pool = { connect: async (): Promise<unknown> => client, totalCount: 7, idleCount: 3, end: async function (this: unknown): Promise<unknown> { return this; } };
  return { pool: pool as unknown as pg.Pool, calls, released: () => released };
}

const texts = (calls: readonly Call[]): string[] => calls.map((c) => c.text);

/** En MC6a-leser som aldri skal røres (readOrg-testene). */
const untouchedReader: ConnectionReader = {
  candidates: async () => {
    throw new Error("mc6a_reader_touched");
  },
  providerRows: async () => {
    throw new Error("mc6a_reader_touched");
  }
};

/** Hva en feil bærer: meldingen (alltid kun den faste koden). */
async function failureOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return (err as Error).message;
  }
  return "ingen_feil";
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ readOrg

describe("WP-MC9 fakta (F5c): readOrg", () => {
  const orgPool = (kindRows: unknown[], profileRows: unknown[]): ReturnType<typeof fakePool> =>
    fakePool((text) => (text === KIND_SQL ? kindRows : text === PROFILE_SQL ? profileRows : []));
  const readerOver = (f: ReturnType<typeof fakePool>): PgOrgFactsReader => new PgOrgFactsReader(f.pool, untouchedReader);

  it("en forretnings-tenant med profil gir arten business og profilen uendret; begge spørringene bærer tenant-id og går i tenantens egen transaksjon (BEGIN, tenant-kontekst, COMMIT)", async () => {
    const f = orgPool([{ kind: "business" }], [{ ownership_relation: "external", lifecycle_state: "active" }]);
    await expect(readerOver(f).readOrg("t-biz")).resolves.toEqual({ tenant_kind: "business", profile: { ownership_relation: "external", lifecycle_state: "active" } });
    const t = texts(f.calls);
    expect(t[0]).toBe("BEGIN");
    expect(t[t.length - 1]).toBe("COMMIT");
    expect(f.calls.find((c) => c.text === TENANT_SET_CONFIG)?.params).toEqual(["t-biz"]);
    expect(f.calls.find((c) => c.text === KIND_SQL)?.params).toEqual(["t-biz"]);
    expect(f.calls.find((c) => c.text === PROFILE_SQL)?.params).toEqual(["t-biz"]);
    expect(t.indexOf(TENANT_SET_CONFIG)).toBeLessThan(t.indexOf(KIND_SQL));
    expect(f.released()).toBe(1);
  });

  it("en personlig tenant (kind person) gir arten other; uten profilrad er profilen null, for både person og business (ingen profil er IKKE «eierkontrollert»)", async () => {
    await expect(readerOver(orgPool([{ kind: "person" }], [])).readOrg("t-p")).resolves.toEqual({ tenant_kind: "other", profile: null });
    await expect(readerOver(orgPool([{ kind: "business" }], [])).readOrg("t-b")).resolves.toEqual({ tenant_kind: "business", profile: null });
    await expect(readerOver(orgPool([{ kind: "person" }], [{ ownership_relation: "owner_controlled", lifecycle_state: "active" }])).readOrg("t-p")).resolves.toEqual({
      tenant_kind: "other", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" }
    });
  });

  it("alle gyldige kombinasjoner av relasjon og livssyklus leses uendret (livssyklusen er fakta, ikke en avgjørelse i del a)", async () => {
    for (const ownership_relation of ORG_OWNERSHIP_RELATIONS) {
      for (const lifecycle_state of ORG_LIFECYCLE_STATES) {
        const f = orgPool([{ kind: "business" }], [{ ownership_relation, lifecycle_state }]);
        await expect(readerOver(f).readOrg("t-biz"), `${ownership_relation}/${lifecycle_state}`).resolves.toEqual({ tenant_kind: "business", profile: { ownership_relation, lifecycle_state } });
      }
    }
  });

  it.each([["partner"], ["OWNER_CONTROLLED"], ["external "], [""], [null], [undefined], [5]])("en ukjent eierskapsrelasjon (%j) kaster org_facts_profile_invalid, transaksjonen rulles tilbake og klienten frigis", async (relation) => {
    const f = orgPool([{ kind: "business" }], [{ ownership_relation: relation, lifecycle_state: "active" }]);
    expect(await failureOf(readerOver(f).readOrg("t-biz"))).toBe("org_facts_profile_invalid");
    expect(texts(f.calls)).toContain("ROLLBACK");
    expect(texts(f.calls)).not.toContain("COMMIT");
    expect(f.released()).toBe(1);
  });

  it.each([["paused"], ["ACTIVE"], ["active "], [""], [null], [undefined], [7]])("en ukjent livssyklus (%j) kaster org_facts_profile_invalid, også med en gyldig relasjon", async (lifecycle) => {
    for (const relation of ORG_OWNERSHIP_RELATIONS) {
      const f = orgPool([{ kind: "business" }], [{ ownership_relation: relation, lifecycle_state: lifecycle }]);
      expect(await failureOf(readerOver(f).readOrg("t-biz")), relation).toBe("org_facts_profile_invalid");
      expect(texts(f.calls)).toContain("ROLLBACK");
    }
  });

  it.each([["service"], ["BUSINESS"], ["Person"], [""], [null], [undefined], [3]])("en ukjent tenant-art (%j) kaster org_facts_tenant_unreadable (aldri «personlig tenant, ta med»), og profilen leses ikke", async (kind) => {
    const f = orgPool([{ kind }], [{ ownership_relation: "owner_controlled", lifecycle_state: "active" }]);
    expect(await failureOf(readerOver(f).readOrg("t-x"))).toBe("org_facts_tenant_unreadable");
    expect(texts(f.calls)).not.toContain(PROFILE_SQL);
    expect(texts(f.calls)).toContain("ROLLBACK");
    expect(f.released()).toBe(1);
  });

  it("en tenant uten rad i tenants (borte eller ikke synlig under RLS) kaster org_facts_tenant_unreadable, og feilen bærer kun koden (ikke tenant-id)", async () => {
    const f = orgPool([], []);
    const message = await failureOf(readerOver(f).readOrg("t-hemmelig-id"));
    expect(message).toBe("org_facts_tenant_unreadable");
    expect(message).not.toContain("t-hemmelig-id");
    expect(texts(f.calls)).not.toContain(PROFILE_SQL);
  });

  it("en databasefeil kastes videre (aldri tolket som «ingen profil»), og klienten frigis", async () => {
    const f = fakePool((text) => (text === PROFILE_SQL ? new Error("db_nede") : text === KIND_SQL ? [{ kind: "business" }] : []));
    expect(await failureOf(readerOver(f).readOrg("t-biz"))).toBe("db_nede");
    expect(texts(f.calls)).toContain("ROLLBACK");
    expect(f.released()).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ readConnections

const row = (over: Partial<ConnectionRow> = {}): ConnectionRow => ({
  connection_id: "conn-1", tenant_id: "t-1", environment: "prod", mode: "organization_owned", connector_id: "stripe", account_label: "konto", secret_ref_id: null, scopes: [], status: "active",
  data_class: "PUBLIC_OR_LOW_SENSITIVITY", delegated_person_id: null, verification_status: "unverified", verified_at: null, verification_expires_at: null, created_by: "eier",
  created_at: "2026-12-01T00:00:00.000Z", status_changed_at: "2026-12-01T00:00:00.000Z", ...over
});

type CandidateQuery = Parameters<ConnectionReader["candidates"]>[0];

/** En MC6a-leser som svarer det den får beskjed om, og som noterer hva den ble spurt om (kandidatspørringene og antall provider-oppslag). */
function mc6a(answer: ConnectionCandidates | Error, providerRows: readonly ProviderVerificationRow[] = []): { reader: ConnectionReader; candidateQueries: CandidateQuery[]; providerQueries: () => number } {
  const candidateQueries: CandidateQuery[] = [];
  let providerQueries = 0;
  const reader: ConnectionReader = {
    candidates: async (query) => {
      candidateQueries.push(query);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    providerRows: async (): Promise<readonly ProviderVerificationRow[]> => {
      providerQueries += 1;
      return providerRows;
    }
  };
  return { reader, candidateQueries, providerQueries: () => providerQueries };
}

const NOW = new Date("2026-12-01T10:00:00.000Z");
const query = (over: Partial<ConnectionFactsQuery> = {}): ConnectionFactsQuery => ({ tenant_id: "t-1", environment: "prod", connector_ids: ["stripe"], now: NOW, ...over });
const readerWith = (answer: ConnectionCandidates | Error, providerRows: readonly ProviderVerificationRow[] = []): { facts: PgOrgFactsReader; spy: ReturnType<typeof mc6a>; pool: ReturnType<typeof fakePool> } => {
  const spy = mc6a(answer, providerRows);
  const pool = fakePool(() => []);
  return { facts: new PgOrgFactsReader(pool.pool, spy.reader), spy, pool };
};

describe("WP-MC9 fakta (F5c): readConnections sender person_id system og handlingsklasse A til MC6a", () => {
  it.each([["production"], ["PROD"], ["prod "], [""], [null], [undefined], [5]])("et ugyldig miljø (%j) kaster org_facts_environment_invalid FØR noe leses (hverken MC6a-leseren eller poolen røres)", async (environment) => {
    const { facts, spy, pool } = readerWith({ candidates: [{ row: row() }], invalid: 0 });
    expect(await failureOf(facts.readConnections(query({ environment: environment as never })))).toBe("org_facts_environment_invalid");
    expect(spy.candidateQueries).toEqual([]);
    expect(spy.providerQueries()).toBe(0);
    expect(pool.calls).toEqual([]);
  });

  it("alle fire gyldige miljøer sendes uendret til MC6a-leseren (miljøet er en del av oppslaget)", async () => {
    for (const environment of ["dev", "staging", "prod", "recovery"] as const) {
      const { facts, spy } = readerWith({ candidates: [], invalid: 0 });
      await facts.readConnections(query({ environment }));
      expect(spy.candidateQueries.map((q) => q.environment)).toEqual([environment]);
    }
  });

  it("MC6a-leseren får NØYAKTIG tenant, miljø, connectorene i oppgitt rekkefølge og person_id `system` (ingen ekstra felt, ingen annen person)", async () => {
    const { facts, spy } = readerWith({ candidates: [], invalid: 0 });
    await facts.readConnections(query({ tenant_id: "t-9", environment: "staging", connector_ids: ["gmail", "google_calendar"] }));
    expect(spy.candidateQueries).toEqual([{ tenant_id: "t-9", environment: "staging", connector_ids: ["gmail", "google_calendar"], person_id: "system" }]);
  });

  it("en delegert rad for en ANNEN person er aldri kandidat for `system`: selv en tilbakekalt delegert rad gir legacy (ingen registrert tilkobling som styrer sveipet)", async () => {
    const delegated = row({ connection_id: "conn-d", mode: "delegated_user", delegated_person_id: "person-x", status: "revoked", data_class: "PUBLIC_OR_LOW_SENSITIVITY" });
    const { facts } = readerWith({ candidates: [{ row: delegated, facts: { member_usable: true, org_lifecycle_state: "active" } }], invalid: 0 });
    await expect(facts.readConnections(query())).resolves.toEqual({ kind: "legacy" });
    // Kontroll: raden ville stoppet connectoren for personen den tilhører, så filteret er det som slipper den forbi for `system`.
    const own = decideFromRegistryRead({ candidates: [{ row: delegated, facts: { member_usable: true, org_lifecycle_state: "active" } }], invalid: 0, providerRows: [] }, { action_class: "A", person_id: "person-x", now: NOW });
    expect(own).toEqual({ kind: "deny", code: "connection_revoked", connection_id: "conn-d" });
  });

  it("spørringen og avgjørelsen bruker SAMME person (`system`): en delegert rad adressert til `system` binder, så avgjørelsen kan ikke bruke en annen person enn spørringen", async () => {
    const toSystem = row({ connection_id: "conn-s", mode: "delegated_user", delegated_person_id: "system", status: "revoked", data_class: "PUBLIC_OR_LOW_SENSITIVITY" });
    const { facts } = readerWith({ candidates: [{ row: toSystem, facts: { member_usable: true, org_lifecycle_state: "active" } }], invalid: 0 });
    await expect(facts.readConnections(query())).resolves.toEqual({ kind: "deny", code: "connection_revoked" });
  });

  it("`now` fra spørringen styrer provider-verifiseringens utløp: en frist FØR `now` blokkerer, en frist ETTER `now` gjør ikke (verken epoke eller veggklokke)", async () => {
    const aiRow = row({ connection_id: "conn-ai", mode: "ai_provider", connector_id: "provider_x", data_class: "PRIVATE" });
    const verification = (expires_at: string): ProviderVerificationRow => ({
      verification_id: "pver-test", tenant_id: "t-1", provider: "provider_x", kind: "legal", status: "passed", evidence_ref: null, blocks: ["ai_data_egress"], verified_at: "2026-11-01T00:00:00.000Z", expires_at,
      created_by: "eier", created_at: "2026-11-01T00:00:00.000Z", status_changed_at: "2026-11-01T00:00:00.000Z"
    });
    const expired = readerWith({ candidates: [{ row: aiRow }], invalid: 0 }, [verification("2026-11-30T00:00:00.000Z")]);
    await expect(expired.facts.readConnections(query())).resolves.toEqual({ kind: "deny", code: "provider_verification_blocked" });
    expect(expired.spy.providerQueries()).toBe(1);
    const valid = readerWith({ candidates: [{ row: aiRow }], invalid: 0 }, [verification("2026-12-10T00:00:00.000Z")]);
    await expect(valid.facts.readConnections(query())).resolves.toEqual({ kind: "allow" });
  });

  it("handlingsklasse A: en VENTENDE rad er brukbar (allow); samme rad er `connection_pending_write` for klasse C og D (kontroll at raden skiller klassene)", async () => {
    const pending = row({ connection_id: "conn-p", status: "pending" });
    const { facts } = readerWith({ candidates: [{ row: pending }], invalid: 0 });
    await expect(facts.readConnections(query())).resolves.toEqual({ kind: "allow" });
    for (const action_class of ["B", "C", "D"] as const) {
      expect(decideFromRegistryRead({ candidates: [{ row: pending }], invalid: 0, providerRows: [] }, { action_class, person_id: "system", now: NOW }), action_class).toEqual({ kind: "deny", code: "connection_pending_write", connection_id: "conn-p" });
    }
  });

  it("avgjørelsen er MC6a sin: aktiv/degradert gir allow, tilbakekalt/suspendert/avviklet gir deny med MC6a-koden, ingen rad gir legacy, en ulesbar rad gir row_invalid, og deny-wins gjelder", async () => {
    const answer = async (candidates: ConnectionRow[], invalid = 0): Promise<unknown> => readerWith({ candidates: candidates.map((r) => ({ row: r })), invalid }).facts.readConnections(query());
    await expect(answer([row({ status: "active" })])).resolves.toEqual({ kind: "allow" });
    await expect(answer([row({ status: "degraded" })])).resolves.toEqual({ kind: "allow" });
    await expect(answer([row({ status: "revoked" })])).resolves.toEqual({ kind: "deny", code: "connection_revoked" });
    await expect(answer([row({ status: "suspended" })])).resolves.toEqual({ kind: "deny", code: "connection_suspended" });
    await expect(answer([row({ status: "retired" })])).resolves.toEqual({ kind: "deny", code: "connection_retired" });
    await expect(answer([])).resolves.toEqual({ kind: "legacy" });
    await expect(answer([], 1)).resolves.toEqual({ kind: "deny", code: "row_invalid" });
    // deny-wins: en tilgjengelig rad redder ikke en connector med en tilbakekalt rad ved siden av
    await expect(answer([row({ connection_id: "conn-a", status: "active" }), row({ connection_id: "conn-r", status: "revoked" })])).resolves.toEqual({ kind: "deny", code: "connection_revoked" });
  });

  it("en lesefeil fra MC6a-leseren kastes (aldri tolket som «ingen funn» eller legacy)", async () => {
    const { facts } = readerWith(new Error("registeret_nede"));
    expect(await failureOf(facts.readConnections(query()))).toBe("registeret_nede");
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ readExternalOwnerTenants

describe("WP-MC9 fakta (F5c): readExternalOwnerTenants", () => {
  const byTenant = (relations: Record<string, string | null>) => fakePool((text, params) => {
    if (text !== OWNER_SQL) return [];
    const relation = relations[String(params?.[0])];
    return relation === undefined || relation === null ? [] : [{ ownership_relation: relation }];
  });

  it("gir kun de eksterne, i oppgitt rekkefølge og uten duplikater; en tenant uten profilrad og en eierkontrollert tenant er ikke eksterne", async () => {
    const f = byTenant({ "t-own": "owner_controlled", "t-ext": "external", "t-ext2": "external", "t-none": null });
    const reader = new PgOrgFactsReader(f.pool, untouchedReader);
    await expect(reader.readExternalOwnerTenants(["t-own", "t-ext2", "t-none", "t-ext", "t-ext2"])).resolves.toEqual(["t-ext2", "t-ext"]);
    expect(f.released()).toBe(4);
  });

  it("en tom liste leser ingenting, og en databasefeil kastes (aldri tolket som «ingen eksterne»)", async () => {
    const empty = byTenant({});
    await expect(new PgOrgFactsReader(empty.pool, untouchedReader).readExternalOwnerTenants([])).resolves.toEqual([]);
    expect(empty.calls).toEqual([]);
    const broken = fakePool((text) => (text === OWNER_SQL ? new Error("db_nede") : []));
    expect(await failureOf(new PgOrgFactsReader(broken.pool, untouchedReader).readExternalOwnerTenants(["t-1"]))).toBe("db_nede");
  });
});
