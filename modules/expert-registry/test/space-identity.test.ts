import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serializeMemorySpaces } from "@jarvis/contracts";
import { mapDatabaseError } from "../src/errors.ts";
import { packFacts } from "../src/projections.ts";
import { registerVersion, type RegisterRequest, type RegistryWriteDeps } from "../src/service.ts";
import { insertExpert } from "../src/store.ts";
import { actorMetaOf } from "../src/validate.ts";
import { compiled } from "./support/compile.ts";
import { companyScope, draftPack, privateScope } from "./support/fixtures.ts";
import { P_A, T_A, actorOf, registerOk, startHarness, type Harness } from "./support/harness.ts";
import { asApp, uid } from "./support/seed.ts";

/**
 * WP-EX0b fiksrunde 1 (F2): ekspertidentiteten gjelder på tvers av de to minnerommene. En ekspert-id som allerede finnes i det ANDRE rommet avvises likt av dry-run og ekte kjøring (`expert_identity_mismatch` med detalj `space`), uten at noe
 * skrives og med nøyaktig én avvisningsrevisjon for den ekte kjøringen. Skrivetransaksjonen forblir smal (kun pakkens eget rom i romkonteksten: RLS er grensen); oppslaget er en egen, skrivefri lesetransaksjon med begge rom.
 */
let h: Harness;
beforeAll(async () => {
  h = await startHarness("ex0b-space-identity");
}, 240_000);
afterAll(async () => {
  await h?.stop();
});

const TABLES = ["experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_recall_events", "expert_usage_events", "expert_version_transitions"] as const;

async function snapshot(tenant: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = Number((await h.db.adminPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${t} WHERE tenant_id = $1`, [tenant])).rows[0]?.n);
  out["audit_events"] = Number((await h.db.adminPool.query<{ n: string }>("SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1", [tenant])).rows[0]?.n);
  return out;
}
const withoutAudit = (s: Record<string, number>): Record<string, number> => ({ ...s, audit_events: 0 });

const denialsOf = async (tenant: string): Promise<Array<{ reason: string | null; payload: string }>> =>
  (await h.db.adminPool.query("SELECT reason, payload::text AS payload FROM audit_events WHERE tenant_id = $1 AND type = 'expertise.import_denied' ORDER BY audit_id", [tenant])).rows;

const request = (draft: unknown, over: Partial<RegisterRequest> = {}): RegisterRequest => ({ tenant_id: T_A, draft, ...actorOf(), ...over });
const register = (draft: unknown, over: Partial<RegisterRequest> = {}, deps: RegistryWriteDeps = h.write) => registerVersion(deps, request(draft, over));
const spaceOf = async (expertId: string): Promise<string[]> => (await h.db.adminPool.query<{ memory_space_id: string }>("SELECT memory_space_id FROM experts WHERE tenant_id = $1 AND expert_id = $2", [T_A, expertId])).rows.map((r) => r.memory_space_id);

/** Hva en tilkobling fikk: romkonteksten (`jarvis.memory_spaces`) og alle setningene i rekkefølge. */
interface ClientLog {
  spaces: string[] | null;
  readonly statements: string[];
}
const EMPTY_RESULT = { rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] } as unknown as pg.QueryResult;
const BOTH = ["business", "personal"];
const sorted = (spaces: string[] | null): string[] | null => (spaces === null ? null : [...spaces].sort());

/** En pool som logger hva hver tilkobling får, uten å endre oppførselen. `intercept` kan svare i stedet for databasen (kun for å gjøre et oppslag blindt). */
function spyPool(pool: pg.Pool, intercept?: (sql: string, log: ClientLog) => pg.QueryResult | undefined): { pool: pg.Pool; logs: ClientLog[] } {
  const logs: ClientLog[] = [];
  const proxy = new Proxy(pool, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== "connect") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      return async () => {
        const client = await target.connect();
        const log: ClientLog = { spaces: null, statements: [] };
        logs.push(log);
        return new Proxy(client, {
          get(c, p) {
            const member = Reflect.get(c, p, c) as unknown;
            if (p !== "query") return typeof member === "function" ? (member as (...a: unknown[]) => unknown).bind(c) : member;
            return (...args: unknown[]): unknown => {
              const first = args[0];
              const sql = typeof first === "string" ? first : String((first as { text?: unknown }).text);
              log.statements.push(sql);
              if (sql.includes("jarvis.memory_spaces")) log.spaces = String((args[1] as unknown[])[0]).split(",");
              const faked = intercept?.(sql, log);
              if (faked !== undefined) return Promise.resolve(faked);
              return (member as (...a: unknown[]) => unknown).apply(c, args);
            };
          }
        });
      };
    }
  });
  return { pool: proxy, logs };
}

describe("ekspert-id som finnes i det andre minnerommet", () => {
  const directions: ReadonlyArray<[string, () => Record<string, unknown>, () => Record<string, unknown>]> = [
    ["selskapspakke først, så privat pakke", () => companyScope(T_A), () => privateScope(P_A, T_A)],
    ["privat pakke først, så selskapspakke", () => privateScope(P_A, T_A), () => companyScope(T_A)]
  ];

  it.each(directions)("%s: dry-run og ekte kjøring gir SAMME lukkede avvisning, ingenting skrives, og kun den ekte kjøringen gir en (avvisnings)revisjon", async (_name, first, second) => {
    const expert_id = uid("xspace");
    const base = await registerOk(h, T_A, draftPack({ expert_id, scope: first(), variant: "one" }));
    const before = await snapshot(T_A);
    const dry = await register(draftPack({ expert_id, scope: second(), variant: "two" }), { dry_run: true });
    expect(dry).toMatchObject({ ok: false, code: "expert_identity_mismatch", detail: "space" });
    expect(await snapshot(T_A)).toEqual(before);
    const real = await register(draftPack({ expert_id, scope: second(), variant: "two" }));
    expect(real).toEqual(dry);
    const after = await snapshot(T_A);
    expect(withoutAudit(after)).toEqual(withoutAudit(before));
    expect(after["audit_events"]).toBe((before["audit_events"] ?? 0) + 1);
    const denial = (await denialsOf(T_A)).at(-1);
    expect(denial?.reason).toBe("expert_identity_mismatch");
    expect(denial?.payload).toContain("space");
    // eksperten står uendret i sitt opprinnelige rom, og bare der
    expect(await spaceOf(expert_id)).toEqual([base.plan.memory_space_id]);
    // en oppfølger som peker på forrige versjon (i det andre rommet) får samme svar: identiteten avgjøres først
    const withPrevious = draftPack({ expert_id, scope: second(), variant: "three", previous_version_id: base.plan.version_id });
    expect(await register(withPrevious, { dry_run: true })).toMatchObject({ ok: false, code: "expert_identity_mismatch", detail: "space" });
    expect(await register(withPrevious)).toMatchObject({ ok: false, code: "expert_identity_mismatch", detail: "space" });
    expect(await spaceOf(expert_id)).toEqual([base.plan.memory_space_id]);
  });

  it("samme rom og samme identitet er uendret: gjentakelse er already_registered, en ny versjon registreres, dry-run planlegger den, og en ukjent id er en ny ekspert", async () => {
    for (const scope of [companyScope(T_A), privateScope(P_A, T_A)]) {
      const expert_id = uid("xsame");
      const v1 = draftPack({ expert_id, scope, variant: "one" });
      const first = await register(v1);
      expect(first).toMatchObject({ ok: true, outcome: "registered", plan: { new_expert: true } });
      expect(await register(v1)).toMatchObject({ ok: true, outcome: "already_registered" });
      expect(await register(v1, { dry_run: true })).toMatchObject({ ok: true, outcome: "already_registered" });
      const v2 = draftPack({ expert_id, scope, variant: "two", previous_version_id: first.ok ? first.plan.version_id : "" });
      expect(await register(v2, { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register", plan: { new_expert: false } });
      expect(await register(v2)).toMatchObject({ ok: true, outcome: "registered", plan: { new_expert: false } });
      expect(await register(draftPack({ expert_id: uid("xsame-new"), scope, variant: "one" }), { dry_run: true })).toMatchObject({ ok: true, outcome: "would_register", plan: { new_expert: true } });
    }
  });

  it("samme id registrert samtidig i begge rom: hvert svar er suksess eller expert_identity_mismatch (aldri concurrent_write), og eksperten ligger i nøyaktig ett rom", async () => {
    for (let round = 0; round < 3; round += 1) {
      const expert_id = uid("xrace");
      const company = draftPack({ expert_id, scope: companyScope(T_A), variant: `c${round}` });
      const personal = draftPack({ expert_id, scope: privateScope(P_A, T_A), variant: `p${round}` });
      const results = await Promise.all([company, personal, company, personal, company, personal].map((d) => register(d)));
      const answers = results.map((r) => (r.ok ? r.outcome : `${r.code}:${r.detail}`)).sort();
      expect(answers, JSON.stringify(results.map((r) => (r.ok ? r.outcome : r.code)))).toEqual(["already_registered", "already_registered", "expert_identity_mismatch:space", "expert_identity_mismatch:space", "expert_identity_mismatch:space", "registered"]);
      const spaces = await spaceOf(expert_id);
      expect(spaces).toHaveLength(1);
      const counts = await h.db.adminPool.query<{ versions: string; transitions: string }>(
        "SELECT (SELECT count(*) FROM expert_versions WHERE tenant_id = $1 AND expert_id = $2) AS versions, (SELECT count(*) FROM expert_version_transitions WHERE tenant_id = $1 AND expert_id = $2) AS transitions",
        [T_A, expert_id]
      );
      expect(counts.rows[0]).toEqual({ versions: "1", transitions: "1" });
    }
  }, 120_000);

  it("når oppslaget ikke ser eksperten (kappløp mellom oppslag og skriving) er primærnøkkelen siste skanse og gir samme lukkede svar, uten at noe skrives", async () => {
    const expert_id = uid("xblind");
    await registerOk(h, T_A, draftPack({ expert_id, scope: companyScope(T_A), variant: "one" }));
    const before = await snapshot(T_A);
    // oppslaget (begge rom, leser fra experts) svares med «ingen rad», slik et oppslag som kom FØR den andre registreringen ville gjort
    const blind = spyPool(h.db.appPool, (sql, log) => (sql.includes("FROM experts") && JSON.stringify(sorted(log.spaces)) === JSON.stringify(BOTH) ? EMPTY_RESULT : undefined));
    const real = await register(draftPack({ expert_id, scope: privateScope(P_A, T_A), variant: "two" }), {}, { ...h.write, pool: blind.pool });
    expect(real).toMatchObject({ ok: false, code: "expert_identity_mismatch", detail: "space" });
    // skrivetransaksjonen nådde faktisk helt frem til innsettingen av eksperten, og databasen avviste den
    expect(blind.logs.some((l) => l.statements.some((s) => s.includes("INSERT INTO experts")))).toBe(true);
    const after = await snapshot(T_A);
    expect(withoutAudit(after)).toEqual(withoutAudit(before));
    expect(after["audit_events"]).toBe((before["audit_events"] ?? 0) + 1);
    expect(await spaceOf(expert_id)).toEqual(["business"]);
  });

  it("databasens primærnøkkel på experts heter det feilkartleggingen forventer, og en dobbel innsetting i det andre rommet gir den lukkede koden (ikke concurrent_write)", async () => {
    const key = await h.db.adminPool.query("SELECT conname FROM pg_constraint WHERE conrelid = 'public.experts'::regclass AND contype = 'p'");
    expect(key.rows).toEqual([{ conname: "experts_pkey" }]);
    const expert_id = uid("xpk");
    await registerOk(h, T_A, draftPack({ expert_id, scope: companyScope(T_A), variant: "one" }));
    const facts = packFacts(compiled(draftPack({ expert_id, scope: privateScope(P_A, T_A), variant: "two" })).pack);
    const raw: unknown = await asApp(h.db, T_A, (c) => insertExpert(c, T_A, facts, "personal", actorMetaOf(actorOf())), ["personal"]).catch((e: unknown) => e);
    expect(raw).toMatchObject({ code: "23505", constraint: "experts_pkey" });
    expect(mapDatabaseError(raw)).toMatchObject({ code: "expert_identity_mismatch", detail: "space" });
  });
});

describe("romkonteksten til skrivetransaksjonen (kun pakkens eget rom) og til oppslaget (begge rom, skrivefritt)", () => {
  const cases: ReadonlyArray<[string, () => Record<string, unknown>, string]> = [
    ["selskapspakke", () => companyScope(T_A), "business"],
    ["privat pakke", () => privateScope(P_A, T_A), "personal"]
  ];

  it.each(cases)("%s: tilkoblingen som skriver bærer kun pakkens rom; tilkoblingen som slår opp eksperten bærer begge rom og kjører bare lesing", async (_name, scope, space) => {
    const spy = spyPool(h.db.appPool);
    const result = await register(draftPack({ expert_id: uid("xctx"), scope: scope(), variant: "ctx" }), {}, { ...h.write, pool: spy.pool });
    expect(result).toMatchObject({ ok: true, outcome: "registered" });
    const writers = spy.logs.filter((l) => l.statements.some((s) => /^\s*INSERT\b/i.test(s)));
    expect(writers).toHaveLength(1);
    expect(writers[0]?.spaces).toEqual([space]);
    const readers = spy.logs.filter((l) => !writers.includes(l));
    expect(readers.length).toBeGreaterThanOrEqual(1);
    const lookup = readers.filter((l) => l.statements.some((s) => s.includes("FROM experts")));
    expect(lookup).toHaveLength(1);
    expect(sorted(lookup[0]?.spaces ?? null)).toEqual(BOTH);
    for (const reader of readers) for (const statement of reader.statements) expect(statement).toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK|SELECT)\b/i);
    // SQL-verdien tjenesten setter er den samme som kontrakten serialiserer
    expect(writers[0]?.spaces?.join(",")).toBe(serializeMemorySpaces([space]));
  });

  it("en innsetting i et rom utenfor romkonteksten avvises av databasen (42501), og i riktig rom slipper den gjennom (RLS er grensen, ikke koden)", async () => {
    const insertFor = (space: "personal" | "business", scope: Record<string, unknown>, contextSpaces: string[]): Promise<unknown> => {
      const facts = packFacts(compiled(draftPack({ expert_id: uid("xrls"), scope, variant: "rls" })).pack);
      // forsøket rulles alltid tilbake (en ekspert uten versjon kan uansett ikke committes): det som måles er selve innsettingen
      return asApp(
        h.db,
        T_A,
        async (c) => {
          await insertExpert(c, T_A, facts, space, actorMetaOf(actorOf()));
          throw new Error("rolled_back_on_purpose");
        },
        contextSpaces
      ).catch((e: unknown) => e);
    };
    expect(await insertFor("personal", privateScope(P_A, T_A), ["business"])).toMatchObject({ code: "42501" });
    expect(await insertFor("business", companyScope(T_A), ["personal"])).toMatchObject({ code: "42501" });
    expect(await insertFor("personal", privateScope(P_A, T_A), ["personal"])).toMatchObject({ message: "rolled_back_on_purpose" });
    expect(await insertFor("business", companyScope(T_A), ["business"])).toMatchObject({ message: "rolled_back_on_purpose" });
    expect(await insertFor("business", companyScope(T_A), ["personal", "business"])).toMatchObject({ message: "rolled_back_on_purpose" });
  });
});
