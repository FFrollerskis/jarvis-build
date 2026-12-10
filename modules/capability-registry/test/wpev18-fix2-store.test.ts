import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CapabilityRegistryError } from "../src/errors.ts";
import { PgCapabilityRegistryReader } from "../src/reader.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { inTenant, mapDatabaseError } from "../src/store.ts";
import { seedTenants } from "./support/db.ts";
import { DISCOVERY, key, nextSlug, register, specInput, startCtx, type Ctx } from "./support/harness.ts";

/**
 * WP-EV18 fiks-runde 2: DATABASEFEIL gjengis aldri (runbook §9).
 *  A-L2: SQLSTATE-formatet er pinnet (fem tegn, store bokstaver og tall): en Node-kode som `ECONNREFUSED` eller en for lang/for kort/liten-bokstav-kode blir `store_error:unknown`, aldri tekst fra feilen.
 *  A-L3: også LESESTIEN går gjennom oversettelsen (`inTenant` på alle skrive- og lesekall i tjenesten og leseren): en lesing som feiler (for eksempel `permission denied for table ...`) gir en lukket `store_error:<SQLSTATE>`, aldri databasens tekst.
 */
/** Teksten en databasefeil kunne båret (verdier, vert, tilkobling): en nøytral markør som aldri må dukke opp i en registerfeil. */
const DB_TEXT = "DB_ECHO_MARKER_5c1e";
const T = "fx2-store";
let ctx: Ctx;

beforeAll(async () => {
  ctx = await startCtx("ev18-fix2-store", [T]);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});

const messageOf = (e: unknown): string => (e instanceof CapabilityRegistryError ? e.message : `RAW:${String(e)}`);

describe("A-L2: SQLSTATE-formatet er pinnet (mapDatabaseError)", () => {
  it.each([
    ["ECONNREFUSED", { code: "ECONNREFUSED", message: `connect ECONNREFUSED ${DB_TEXT}` }],
    ["ECONNRESET", { code: "ECONNRESET", message: DB_TEXT }],
    ["for lang kode (40 tegn)", { code: "A".repeat(40), message: DB_TEXT }],
    ["seks tegn", { code: "123456", message: DB_TEXT }],
    ["fire tegn", { code: "4000", message: DB_TEXT }],
    ["liten bokstav", { code: "5xx12", message: DB_TEXT }],
    ["liten bokstav i en ellers gyldig kode", { code: "22p02", message: DB_TEXT }],
    ["tom kode", { code: "", message: DB_TEXT }],
    ["tallet 40001 (ikke en streng)", { code: 40001, message: DB_TEXT }],
    ["ingen kode", new Error(DB_TEXT)],
    ["en streng", DB_TEXT],
    ["null", null]
  ])("%s gir store_error:unknown, uten feilens tekst", (_name, error) => {
    const mapped = mapDatabaseError(error);
    expect(messageOf(mapped)).toBe("capability_registry:store_error:unknown");
    expect(messageOf(mapped)).not.toContain(DB_TEXT);
  });

  it.each(["40001", "40P01", "55P03", "57014", "53300", "22P02", "23503", "23502", "0A000", "XX000"])("en gyldig SQLSTATE (%s) gir store_error:<SQLSTATE> og ingenting annet", (code) => {
    const mapped = mapDatabaseError({ code, message: DB_TEXT, detail: DB_TEXT });
    expect(messageOf(mapped)).toBe(`capability_registry:store_error:${code}`);
    expect((mapped as CapabilityRegistryError).detail).toBe(code);
  });

  it("de kjente begrensningene har fortsatt sine lukkede årsaker (uendret)", () => {
    const m = (e: unknown): string => (mapDatabaseError(e) as CapabilityRegistryError).reason;
    expect(m({ code: "23505", constraint: "capability_registry_transitions_approval_once", message: DB_TEXT })).toBe("approval_replayed");
    expect(m({ code: "23505", constraint: "capability_registry_transitions_idempotency_key", message: DB_TEXT })).toBe("idempotency_conflict");
    expect(m({ code: "23505", constraint: "capability_registry_skills_slug_key", message: DB_TEXT })).toBe("slug_taken");
    expect(m({ code: "23505", constraint: "capability_registry_versions_pkey", message: DB_TEXT })).toBe("version_exists");
    expect(m({ code: "23505", constraint: "other", message: DB_TEXT })).toBe("concurrent_transition");
    expect(m({ code: "23514", message: DB_TEXT })).toBe("database_constraint");
    expect(m({ code: "23514", message: "capability_registry:approval_replayed" })).toBe("approval_replayed");
    expect(m({ code: "42501", message: 'new row violates row-level security policy for table "capability_registry_skills"' })).toBe("tenant_mismatch");
    expect(m({ code: "42501", message: DB_TEXT })).toBe("store_error");
  });
});

describe("A-L3: inTenant fører hver databasefeil gjennom oversettelsen, men lar en programmeringsfeil komme høylytt frem", () => {
  it("en feil fra en spørring midt i transaksjonen (22012) blir store_error:22012, uten databasens tekst", async () => {
    await expect(inTenant(ctx.db.appPool, T, async (client) => (await client.query("SELECT 1/0 AS x")).rows)).rejects.toMatchObject({ reason: "store_error", detail: "22012", message: "capability_registry:store_error:22012" });
  });

  it("et kast med en `code`-streng blir lukket (SQLSTATE eller unknown), og en CapabilityRegistryError passerer uendret", async () => {
    await expect(inTenant(ctx.db.appPool, T, async () => { throw Object.assign(new Error(DB_TEXT), { code: "40001" }); })).rejects.toMatchObject({ message: "capability_registry:store_error:40001" });
    await expect(inTenant(ctx.db.appPool, T, async () => { throw Object.assign(new Error(DB_TEXT), { code: "ECONNREFUSED" }); })).rejects.toMatchObject({ message: "capability_registry:store_error:unknown" });
    const own = new CapabilityRegistryError("slug_taken");
    await expect(inTenant(ctx.db.appPool, T, async () => { throw own; })).rejects.toBe(own);
  });

  it("en programmeringsfeil (ingen `code`) maskeres ALDRI som en databasefeil: samme objekt kommer ut", async () => {
    const bug = new TypeError("cannot read properties of undefined");
    await expect(inTenant(ctx.db.appPool, T, async () => { throw bug; })).rejects.toBe(bug);
  });

  it("en vellykket transaksjon returnerer verdien og committer", async () => {
    expect(await inTenant(ctx.db.appPool, T, async (client) => (await client.query("SELECT 7 AS n")).rows[0]?.n)).toBe(7);
  });
});

describe("A-L3: HVER transaksjonsgrense i tjenesten og leseren fører en databasefeil gjennom oversettelsen (den n-te tilkoblingen feiler)", () => {
  /** En pool som oppfører seg som den ekte, men der den n-te `connect()` feiler som en feil fra serveren (SQLSTATE 57P01) med en tekst som aldri må slippe ut. `nth = null` gir en vanlig pool som bare teller. */
  function poolFailingOn(nth: number | null): { pool: pg.Pool; connects: () => number } {
    let n = 0;
    const pool = new Proxy(ctx.db.appPool, {
      get(target, prop) {
        if (prop === "connect") {
          return (...args: unknown[]): Promise<pg.PoolClient> => {
            n += 1;
            if (nth !== null && n === nth) return Promise.reject(Object.assign(new Error(DB_TEXT), { code: "57P01" }));
            return (target.connect as (...a: unknown[]) => Promise<pg.PoolClient>).apply(target, args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
    });
    return { pool, connects: () => n };
  }

  type Run = (service: CapabilityLifecycleService, reader: PgCapabilityRegistryReader) => Promise<unknown>;
  const sandboxInput = async (id: string, version: string, over: Record<string, unknown> = {}): Promise<never> =>
    ({
      tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("n"), ev_capability_id: id, version, to_state: "SANDBOX", expected_prev_hash: (await ctx.reader.get(T, id))!.versions[0]!.head_hash,
      evidence: { kind: "sandbox_run", run_ref: key("run"), credential_scope: "sandbox" }, ...over
    }) as never;
  let tenantN = 0;

  const CASES: ReadonlyArray<{ name: string; connects: number; prepare: () => Promise<Run> }> = [
    { name: "registerSkill (replay-oppslag, så skriving under låsen)", connects: 2, prepare: async () => (s) => s.registerSkill({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("n"), slug: nextSlug("n"), spec: specInput(), source_ref: "radar.1" }) },
    {
      name: "registerVersion (replay-oppslag, så skriving under låsen)",
      connects: 2,
      prepare: async () => {
        const base = await register(ctx, T);
        return (s) => s.registerVersion({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("n"), ev_capability_id: base.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" });
      }
    },
    {
      name: "transition (tidlig lesing, så skriving under låsen)",
      connects: 2,
      prepare: async () => {
        const base = await register(ctx, T);
        const input = await sandboxInput(base.id, base.version);
        return (s) => s.transition(input);
      }
    },
    {
      name: "transition som replay (tidlig lesing, så oppslaget av avviklingen)",
      connects: 2,
      prepare: async () => {
        const base = await register(ctx, T);
        const input = await sandboxInput(base.id, base.version);
        await ctx.service.transition(input);
        return (s) => s.transition(input);
      }
    },
    {
      name: "seedBaseline",
      connects: 1,
      prepare: async () => {
        tenantN += 1;
        const tenant = `fx2-store-seed-${tenantN}`;
        await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
        return (s) => s.seedBaseline({ tenant_id: tenant, source: "ev.test" });
      }
    },
    { name: "verifyChain", connects: 1, prepare: async () => (s) => s.verifyChain(T) },
    { name: "leser.get", connects: 1, prepare: async () => { const base = await register(ctx, T); return (_s, r) => r.get(T, base.id); } },
    { name: "leser.list", connects: 1, prepare: async () => (_s, r) => r.list(T) },
    { name: "leser.stateOf", connects: 1, prepare: async () => { const base = await register(ctx, T); return (_s, r) => r.stateOf(T, base.id); } },
    { name: "leser.head", connects: 1, prepare: async () => (_s, r) => r.head(T) },
    { name: "leser.transitionsSince", connects: 1, prepare: async () => (_s, r) => r.transitionsSince(T, "0") },
    {
      name: "leser.requestReview",
      connects: 1,
      prepare: async () => {
        const base = await register(ctx, T);
        return (_s, r) => r.requestReview({ tenant_id: T, ev_capability_id: base.id, requested_by: { kind: "owner", ref: "user:owner-1" }, reason_code: "owner_attention", source: "ev.test", idempotency_key: key("rr") } as never);
      }
    }
  ];

  const make = (pool: pg.Pool): { service: CapabilityLifecycleService; reader: PgCapabilityRegistryReader } => ({
    service: new CapabilityLifecycleService({ pool, clock: ctx.clock, authority: ctx.authority, catalog: ctx.catalog, ids: ctx.ids, events: ctx.publisher }),
    reader: new PgCapabilityRegistryReader(pool, ctx.ids)
  });

  it.each(CASES.map((c) => ({ ...c })))("$name: på den vellykkede veien brukes nøyaktig $connects tilkoblinger, og hver av dem gir en lukket store_error:57P01 når den feiler", async ({ connects, prepare }) => {
    const counting = poolFailingOn(null);
    const ok = await prepare();
    const used = make(counting.pool);
    await ok(used.service, used.reader);
    expect(counting.connects()).toBe(connects);
    for (let nth = 1; nth <= connects; nth += 1) {
      const run = await prepare();
      const failing = poolFailingOn(nth);
      const made = make(failing.pool);
      let thrown: unknown;
      try {
        await run(made.service, made.reader);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `tilkobling ${nth}`).toBeInstanceOf(CapabilityRegistryError);
      expect((thrown as CapabilityRegistryError).message, `tilkobling ${nth}`).toBe("capability_registry:store_error:57P01");
      expect((thrown as CapabilityRegistryError).message).not.toContain(DB_TEXT);
    }
  });
});

describe("A-L3: en LESING som feiler gir en lukket feil på alle flater (REVOKE SELECT som runtime-rollen)", () => {
  const TABLES = ["capability_registry_skills", "capability_registry_versions", "capability_registry_transitions", "capability_registry_review_requests"] as const;

  async function withoutSelect<R>(tables: readonly string[], fn: () => Promise<R>): Promise<R> {
    for (const t of tables) await ctx.db.adminPool.query(`REVOKE SELECT ON ${t} FROM jarvis_app`);
    try {
      return await fn();
    } finally {
      for (const t of tables) await ctx.db.adminPool.query(`GRANT SELECT ON ${t} TO jarvis_app`);
    }
  }

  const closed = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "RESOLVED";
    } catch (error) {
      if (!(error instanceof CapabilityRegistryError)) return `RAW:${String((error as Error).message).slice(0, 120)}`;
      return error.message;
    }
  };

  it("tjenesten: registrering, versjon, overgang, seeding og verifisering kaster capability_registry:store_error:42501 (aldri `permission denied for table ...`)", async () => {
    const reg = await register(ctx, T);
    const head = (await ctx.reader.get(T, reg.id))!.versions[0]!.head_hash;
    const out = await withoutSelect(TABLES, async () => ({
      registerSkill: await closed(ctx.service.registerSkill({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("s5"), slug: nextSlug("s5"), spec: specInput(), source_ref: "radar.1" })),
      registerVersion: await closed(ctx.service.registerVersion({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("s5"), ev_capability_id: reg.id, version: "2.0.0", spec: specInput(), source_ref: "radar.2" })),
      transition: await closed(
        ctx.service.transition({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("s5"), ev_capability_id: reg.id, version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: head, evidence: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" } } as never)
      ),
      seedBaseline: await closed(ctx.service.seedBaseline({ tenant_id: T, source: "ev.test" })),
      verifyChain: await closed(ctx.service.verifyChain(T))
    }));
    for (const [name, message] of Object.entries(out)) expect(message, name).toBe("capability_registry:store_error:42501");
    // kontroll: rettighetene er tilbake og ingenting ble endret av de avviste kallene
    expect((await ctx.reader.get(T, reg.id))!.versions[0]!.state).toBe("DISCOVERED");
  });

  it("leseren: get, list, stateOf, head, transitionsSince og requestReview kaster den samme lukkede feilen", async () => {
    const reg = await register(ctx, T);
    const out = await withoutSelect(TABLES, async () => ({
      get: await closed(ctx.reader.get(T, reg.id)),
      list: await closed(ctx.reader.list(T)),
      stateOf: await closed(ctx.reader.stateOf(T, reg.id)),
      head: await closed(ctx.reader.head(T)),
      transitionsSince: await closed(ctx.reader.transitionsSince(T, "0")),
      requestReview: await closed(ctx.reader.requestReview({ tenant_id: T, ev_capability_id: reg.id, requested_by: { kind: "owner", ref: "user:owner-1" }, reason_code: "owner_attention", source: "ev.test", idempotency_key: key("rr") } as never))
    }));
    for (const [name, message] of Object.entries(out)) expect(message, name).toBe("capability_registry:store_error:42501");
    // og leseren virker igjen når rettighetene er tilbake
    expect((await ctx.reader.get(T, reg.id))?.ev_capability_id).toBe(reg.id);
  });

  it("avslagsrevisjonen skrives fortsatt når en LESING feilet (revisjonen bruker en egen transaksjon mot audit_events)", async () => {
    const before = Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = 'capability_registry.register_denied'", [T])).rows[0]?.n);
    await withoutSelect(["capability_registry_skills"], () => closed(ctx.service.registerSkill({ tenant_id: T, actor: DISCOVERY, source: "ev.test", idempotency_key: key("s5d"), slug: nextSlug("s5d"), spec: specInput(), source_ref: "radar.1" })));
    const rows = (await ctx.db.adminPool.query("SELECT reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'capability_registry.register_denied' ORDER BY audit_id", [T])).rows;
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1]?.reason).toBe("store_error");
    expect(JSON.stringify(rows[rows.length - 1])).not.toMatch(/permission denied/);
  });
});
