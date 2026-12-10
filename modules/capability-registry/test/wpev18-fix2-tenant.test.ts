import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActivationBindingSchema, CORRELATION_ID_FORMAT, CapabilityReviewRequestSchema } from "@jarvis/contracts";
import { scanStructuredForSecrets } from "@jarvis/core";
import { CapabilityRegistryError } from "../src/errors.ts";
import { CapabilityLifecycleService } from "../src/service.ts";
import { DISCOVERY, key, nextSlug, register, specInput, startCtx, type Ctx } from "./support/harness.ts";
import { ManualClock, SequentialIds } from "./support/fakes.ts";

/**
 * WP-EV18 fiks-runde 2, A-L4 + B-I6: TENANT-ID-en valideres ved inngangen. Avslagsrevisjonen skriver kallerens `tenant_id`, og `audit_events.tenant_id` har ingen fremmednøkkel; en token-formet tenant-id kunne havnet rått i revisjonen (A-L4), og en id
 * utenfor konvoluttens alfabet ga en overgang der HVER hendelse feiler (B-I6). Nå: `CORRELATION_ID_FORMAT` (samme alfabet som `tenant_id` i EventEnvelope v2) og aldri en hemmelighetsformet verdi, avvist som den lukkede årsaken `tenant_invalid`
 * FØR noe annet skjer (ingen database, ingen katalog, ingen port, ingen revisjonsrad). Token-formede verdier bygges ved kjøring (aldri som literal).
 */
const body36 = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const CANDIDATES: Record<string, string> = {
  pat_classic: `${["gh", "p_"].join("")}${body36}`,
  aws_key: `${["AK", "IA"].join("")}ABCDEFGHIJKLMNOP`,
  stripe_live: `${["sk", "_live_"].join("")}abcdefghijklmnopqrstuvwx`,
  slack_bot: `${["xo", "xb-"].join("")}123456789012-123456789012-abcdefghijklmnopqrstuvwx`,
  jwt_like: `${["ey", "J"].join("")}hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV`
};
const detected = (v: string): boolean => scanStructuredForSecrets({ v }).findings.length > 0;
const TOKENS = Object.fromEntries(Object.entries(CANDIDATES).filter(([, v]) => detected(v) && CORRELATION_ID_FORMAT.test(v)));

/** Id-er som er ugyldige som tenant (utenfor alfabetet, for korte eller lange, eller ikke en streng). */
const BAD_SHAPES: unknown[] = ["", " ", "tenant a", " tenant", "tenant ", "tenant/a", "tenant@x.y", "tenønt", "a\nb", "a,b", "a=b", 'a"b', "x".repeat(129), 123, null, undefined, {}, ["a"], true];
const GOOD_IDS = ["a", "tenant-a", "A".repeat(128), "sched:daily-brief:2026-12-01", "t.1_2:x-y"];

/** En pool, en katalog og en port som KASTER hvis noe rører dem: beviser at valideringen skjer FØR alt annet. */
function untouchable(): CapabilityLifecycleService {
  const trap = (name: string) => (): never => {
    throw new Error(`rørt:${name}`);
  };
  const pool = { connect: trap("pool") } as unknown as pg.Pool;
  return new CapabilityLifecycleService({
    pool,
    clock: new ManualClock(),
    authority: { verify: trap("authority") } as never,
    catalog: { entries: trap("catalog"), gaps: trap("catalog") } as never,
    ids: new SequentialIds(),
    events: { publish: trap("events") } as never
  });
}

const registerInput = (tenant: unknown): never =>
  ({ tenant_id: tenant, actor: DISCOVERY, source: "ev.test", idempotency_key: key("t"), slug: nextSlug("tn"), spec: specInput(), source_ref: "radar.1" }) as never;
const versionInput = (tenant: unknown): never =>
  ({ tenant_id: tenant, actor: DISCOVERY, source: "ev.test", idempotency_key: key("t"), ev_capability_id: `cap_${"1".repeat(24)}`, version: "2.0.0", spec: specInput(), source_ref: "radar.1" }) as never;
const transitionInput = (tenant: unknown): never =>
  ({
    tenant_id: tenant, actor: DISCOVERY, source: "ev.test", idempotency_key: key("t"), ev_capability_id: `cap_${"1".repeat(24)}`, version: "1.0.0", to_state: "SANDBOX", expected_prev_hash: "a".repeat(64),
    evidence: { kind: "sandbox_run", run_ref: "run.1", credential_scope: "sandbox" }
  }) as never;
const seedInput = (tenant: unknown): never => ({ tenant_id: tenant, source: "ev.test" }) as never;

type Entry = [string, (svc: CapabilityLifecycleService, tenant: unknown) => Promise<unknown>];
const ENTRIES: Entry[] = [
  ["registerSkill", (svc, t) => svc.registerSkill(registerInput(t))],
  ["registerVersion", (svc, t) => svc.registerVersion(versionInput(t))],
  ["transition", (svc, t) => svc.transition(transitionInput(t))],
  ["seedBaseline", (svc, t) => svc.seedBaseline(seedInput(t))],
  ["verifyChain", (svc, t) => svc.verifyChain(t as string)]
];

describe("tenant-id valideres FØR noe annet (ingen database, katalog, port eller hendelse røres)", () => {
  it("fiksturen er ikke tom: minst tre token-former gjenkjennes av skanneren og passer likevel tenant-alfabetet", () => {
    expect(Object.keys(TOKENS).length).toBeGreaterThanOrEqual(3);
  });

  const bad = [
    ...BAD_SHAPES.map((v) => ({ name: `ugyldig form ${JSON.stringify(v) ?? String(v)}`.slice(0, 60), value: v })),
    ...Object.entries(TOKENS).map(([name, v]) => ({ name: `hemmelighetsformet (${name})`, value: v }))
  ];

  it.each(ENTRIES.flatMap(([entry, call]) => bad.map((b) => ({ entry, call, ...b }))))("$entry avviser $name med tenant_invalid uten å røre noe", async ({ call, value }) => {
    const svc = untouchable();
    let thrown: unknown;
    try {
      await call(svc, value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CapabilityRegistryError);
    const error = thrown as CapabilityRegistryError;
    expect(error.reason).toBe("tenant_invalid");
    expect(error.detail).toBeNull();
    expect(error.message).toBe("capability_registry:tenant_invalid");
    expect(error.code).toBe("DB_DATA.CONSTRAINT_VIOLATION");
    // verdien står ikke i feilen
    if (typeof value === "string" && value.length > 3) expect(error.message).not.toContain(value);
  });

  it("en ugyldig tenant-id har forrang også når andre felt er ugyldige (tenant_invalid, ikke spec_invalid), og en gyldig tenant med et ugyldig annet felt er fortsatt spec_invalid", async () => {
    const svc = untouchable();
    await expect(svc.registerSkill({ ...(registerInput("tenant a") as object), slug: "BAD SLUG" } as never)).rejects.toMatchObject({ reason: "tenant_invalid" });
    await expect(svc.transition({ ...(transitionInput("tenant a") as object), to_state: "NOPE" } as never)).rejects.toMatchObject({ reason: "tenant_invalid" });
    await expect(svc.registerSkill({ ...(registerInput("tenant-a") as object), slug: "BAD SLUG" } as never)).rejects.toMatchObject({ reason: "spec_invalid", detail: "slug" });
  });

  it.each(ENTRIES.flatMap(([entry, call]) => GOOD_IDS.map((id) => ({ entry, call, id }))))("$entry slipper en gyldig tenant-id ($id) forbi valideringen (første berøring er databasen, eller katalogen for seeding)", async ({ call, id }) => {
    const svc = untouchable();
    let thrown: unknown;
    try {
      await call(svc, id);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // seeding leser katalogen FØR databasen: en katalog som kaster gir den lukkede `catalog_unavailable` (ikke `tenant_invalid`); alt annet rører databasen først
    expect((thrown as Error).message).toMatch(/^(rørt:pool|capability_registry:catalog_unavailable)$/);
  });
});

describe("tenant-id i kontraktene (binding og gjennomgangsforespørsel) har samme alfabet", () => {
  const binding = (tenant: string) => ({ tenant_id: tenant, ev_capability_id: `cap_${"1".repeat(24)}`, version: "1.0.0", spec_hash: "a".repeat(64), target_state: "APPROVED" });
  const review = (tenant: string) => ({ tenant_id: tenant, ev_capability_id: `cap_${"1".repeat(24)}`, requested_by: { kind: "owner", ref: "user:owner-1" }, reason_code: "owner_attention", source: "ev.test", idempotency_key: "k.1" });

  it.each(["tenant a", "tenant/a", "tenønt", "", "x".repeat(129), "a\nb"])("avviser %j", (tenant) => {
    expect(ActivationBindingSchema.safeParse(binding(tenant)).success).toBe(false);
    expect(CapabilityReviewRequestSchema.safeParse(review(tenant)).success).toBe(false);
  });

  it.each(GOOD_IDS)("godtar %j", (tenant) => {
    expect(ActivationBindingSchema.safeParse(binding(tenant)).success).toBe(true);
    expect(CapabilityReviewRequestSchema.safeParse(review(tenant)).success).toBe(true);
  });
});

describe("mot en ekte database: avvist tenant gir ingen rad, ingen revisjon (aldri verdien) og ingen hendelse; en ukjent, velformet tenant gir en lukket feil", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await startCtx("ev18-fix2-tenant", ["fx2-tenant-a"]);
  }, 180_000);
  afterAll(async () => {
    await ctx.db.stop();
  });

  const everywhere = async (needle: string): Promise<number> =>
    Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM audit_events a WHERE row_to_json(a)::text LIKE '%' || $1 || '%'", [needle])).rows[0]?.n);
  const rowsOf = async (): Promise<number> =>
    Number(
      (
        await ctx.db.adminPool.query(
          `SELECT (SELECT count(*) FROM capability_registry_skills) + (SELECT count(*) FROM capability_registry_versions) + (SELECT count(*) FROM capability_registry_transitions) AS n`
        )
      ).rows[0]?.n
    );

  it("token-formede tenant-ider (A-L4): tenant_invalid på alle skrivende innganger, 0 revisjonsrader som bærer tokenet, 0 rader, 0 hendelser", async () => {
    const before = await rowsOf();
    for (const [name, token] of Object.entries(TOKENS)) {
      for (const [entry, call] of ENTRIES) {
        await expect(call(ctx.service, token), `${entry}/${name}`).rejects.toMatchObject({ reason: "tenant_invalid" });
      }
      expect(await everywhere(token), name).toBe(0);
    }
    expect(await rowsOf()).toBe(before);
    expect(ctx.publisher.events).toEqual([]);
    // ingen avslagsrevisjon ble skrevet for dem heller (valideringen kommer før revisjonsstien)
    expect(Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM audit_events WHERE type IN ('capability_registry.register_denied', 'capability_registry.transition_denied')")).rows[0]?.n)).toBe(0);
  });

  it("en tenant-id utenfor konvoluttens alfabet (B-I6): avvist ved inngangen i stedet for å gi en overgang der hver hendelse feiler", async () => {
    const odd = "ci0 odd tenant";
    await ctx.db.adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [odd]);
    await expect(ctx.service.registerSkill(registerInput(odd))).rejects.toMatchObject({ reason: "tenant_invalid" });
    expect(Number((await ctx.db.adminPool.query("SELECT count(*)::int AS n FROM capability_registry_skills WHERE tenant_id = $1", [odd])).rows[0]?.n)).toBe(0);
    expect(ctx.publisher.events).toEqual([]);
  });

  it("en velformet, men ukjent tenant: en lukket feil uten databasens tekst (og tenant-id-en er ikke «ugyldig»)", async () => {
    let thrown: unknown;
    try {
      await ctx.service.registerSkill(registerInput("fx2-finnes-ikke"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CapabilityRegistryError);
    const error = thrown as CapabilityRegistryError;
    expect(error.reason).not.toBe("tenant_invalid");
    expect(error.message).not.toMatch(/violates|foreign key|DETAIL|Key \(|relation|constraint|fx2-finnes-ikke/i);
  });

  it("en gyldig tenant fungerer som før (kontroll): registrering, og verifyChain av en tenant uten rader er hel", async () => {
    const r = await register(ctx, "fx2-tenant-a");
    expect(r.id).toMatch(/^cap_[0-9a-f]{24}$/);
    expect(await ctx.service.verifyChain("fx2-tenant-a")).toMatchObject({ ok: true, count: 1 });
    expect(await ctx.service.verifyChain("fx2-ingen-rader")).toMatchObject({ ok: true, count: 0, head: null });
  });
});
