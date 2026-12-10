import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { buildVaultLocator, type SecretRefRow } from "@jarvis/contracts";
import { EV17_AGE_MAX_ROWS, PgCredentialAgeSource, SecretRefRegistry, measureCredentialAges, newSecretRefId, type Ev17AgeSubject } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b (K6): kilden for MALT alder til EV-17, implementert over registeret (`secret_refs`). Ren sammenslaing (hver rotasjonsgrense og vindu per klasse, verste-vinner, kun levende rader) og ekte Postgres (runtime-rollen, RLS: kun tenantens egne rader og kun prosessens miljo).
 * Alle fikstur-verdier sammensettes ved kjoring; ingen verdi eller lokator forlater kilden.
 */
const DAY = 86_400_000;
const NOW = new Date("2026-12-01T12:00:00.000Z");
const ago = (days: number, extraMs = 0): string => new Date(NOW.getTime() - days * DAY - extraMs).toISOString();
const A = "tenant-a";
const B = "tenant-b";

let seq = 0;
function row(over: Partial<SecretRefRow> = {}): SecretRefRow {
  seq += 1;
  const base: SecretRefRow = {
    secret_ref_id: newSecretRefId(), tenant_id: A, environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: null, vault_locator: buildVaultLocator({ tenant_id: A, environment: "prod", name: `KEY_${seq}` }),
    risk_class: "C", rotation_max_age_days: null, status: "active", allowed_job_classes: ["interactive"], created_at: ago(500), last_rotated_at: ago(1), last_used_at: null, status_changed_at: ago(500)
  };
  return { ...base, ...over };
}
const subject = (ref: string, creds: string[] = [], connector = ref): Ev17AgeSubject => ({ ref, connector_id: connector, credential_refs: creds });
const one = (r: SecretRefRow, sub: Ev17AgeSubject = subject("stripe")) => measureCredentialAges([r], [sub], NOW).get(sub.ref);

describe("measureCredentialAges: kobling mellom tilkobling og levende rader", () => {
  it("treffer pa connector_id ELLER en av tilkoblingens statiske refs; ingen rad = ingen maling; eksakt likhet (ikke prefiks, ikke store/sma bokstaver)", () => {
    expect(one(row({ connector_id: "stripe" }))?.ref).toBe("stripe");
    expect(one(row({ connector_id: null, credential_ref: "STRIPE_KEY" }), subject("stripe", ["STRIPE_KEY"]))?.ref).toBe("stripe");
    expect(one(row({ connector_id: "vipps" }))).toBeUndefined();
    expect(one(row({ connector_id: "stripe2" }))).toBeUndefined();
    expect(one(row({ connector_id: "Stripe" }))).toBeUndefined();
    expect(one(row({ connector_id: null, credential_ref: "OTHER_KEY" }), subject("stripe", ["STRIPE_KEY"]))).toBeUndefined();
    expect(one(row({ connector_id: null, credential_ref: null }))).toBeUndefined();
    expect(measureCredentialAges([], [subject("stripe")], NOW).size).toBe(0);
    expect(measureCredentialAges([row()], [], NOW).size).toBe(0);
  });

  it("kun LEVENDE rader (active, rotation_required, rotating) males; revoked og retired er ikke i bruk og tas ikke med", () => {
    expect(one(row({ status: "revoked" }))).toBeUndefined();
    expect(one(row({ status: "retired" }))).toBeUndefined();
    for (const status of ["active", "rotation_required", "rotating"] as const) expect(one(row({ status })), status).toBeDefined();
  });

  it("flere tilkoblinger og refs i ett kall: hver far sin egen maling (nokkelen = tilkoblingens ref)", () => {
    const rows = [row({ connector_id: "stripe", risk_class: "D", last_rotated_at: ago(3) }), row({ connector_id: "vipps", risk_class: "B", last_rotated_at: ago(200) }), row({ connector_id: null, credential_ref: "NOTION_KEY", risk_class: "A", last_rotated_at: ago(10) })];
    const out = measureCredentialAges(rows, [subject("stripe"), subject("vipps"), subject("notion", ["NOTION_KEY"]), subject("slack")], NOW);
    expect([...out.keys()].sort()).toEqual(["notion", "stripe", "vipps"]);
    expect(out.get("stripe")?.status).toBe("ok");
    expect(out.get("vipps")?.status).toBe("overdue");
    expect(out.get("notion")?.risk_class).toBe("A");
  });

  it("et ugyldig now gir RangeError (aldri en maling mot NaN)", () => {
    expect(() => measureCredentialAges([row()], [subject("stripe")], new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe("measureCredentialAges: rotasjonstabellen per klasse (A365/B180/C90/D30; vindu 30/21/14/7 dager)", () => {
  const classes = [["A", 365, 30], ["B", 180, 21], ["C", 90, 14], ["D", 30, 7]] as const;
  for (const [cls, max, soon] of classes) {
    describe(`klasse ${cls}`, () => {
      const at = (ageDays: number, extraMs = 0) => one(row({ risk_class: cls, last_rotated_at: ago(ageDays, extraMs) }));
      it(`maks ${max} d, vindu ${soon} d: soon_hours = ${soon * 24}, frist = siste rotasjon + ${max} d`, () => {
        const m = at(1);
        expect(m).toMatchObject({ status: "ok", phase: "none", risk_class: cls, max_age_days: max, soon_hours: soon * 24, rows: 1, age_days: 1 });
        expect(m?.deadline).toBe(new Date(NOW.getTime() - DAY + max * DAY).toISOString());
      });
      it("grensene +-1 ms: ok -> due_soon ved start av vinduet; due_soon t.o.m. maks; overdue etter maks; stale over 2x maks", () => {
        expect(at(max - soon, -1)?.status).toBe("ok"); // 1 ms for vinduet
        expect(at(max - soon)?.status).toBe("due_soon"); // pa vindusgrensen
        expect(at(max - soon, 1)?.status).toBe("due_soon");
        expect(at(max)?.status).toBe("due_soon"); // alder = maks
        expect(at(max, 1)?.status).toBe("overdue"); // 1 ms over
        expect(at(2 * max)?.status).toBe("overdue"); // 2 x maks eksakt
        expect(at(2 * max, 1)?.status).toBe("stale");
      });
      it("radens egen kortere frist vinner, en LENGRE frist gir aldri mer enn tabellen", () => {
        const shorter = one(row({ risk_class: cls, rotation_max_age_days: 10, last_rotated_at: ago(11) }));
        expect(shorter).toMatchObject({ status: "overdue", max_age_days: 10 });
        expect(shorter?.soon_hours).toBe(Math.min(soon, 10) * 24);
        const longer = one(row({ risk_class: cls, rotation_max_age_days: max + 100, last_rotated_at: ago(1) }));
        expect(longer?.max_age_days).toBe(max);
      });
    });
  }

  it("en baseline som mangler er stale (kan ikke males): ingen frist, ingen alder; og en baseline frem i tid (utover skjevheten) likedan", () => {
    expect(one(row({ risk_class: "C", last_rotated_at: null }))).toMatchObject({ status: "stale", deadline: null, age_days: null, max_age_days: 90 });
    expect(one(row({ risk_class: "C", last_rotated_at: new Date(NOW.getTime() + DAY).toISOString() }))).toMatchObject({ status: "stale", deadline: null, age_days: null });
  });

  it("special har ingen kalender: aldri overdue, uansett alder; ingen frist, maks eller alder", () => {
    const m = one(row({ risk_class: "special", last_rotated_at: ago(5000) }));
    expect(m).toMatchObject({ status: "special", phase: "none", risk_class: "special", deadline: null, max_age_days: null, age_days: null, soon_hours: 24 });
    expect(one(row({ risk_class: "special", last_rotated_at: null }))?.status).toBe("special");
  });
});

describe("measureCredentialAges: flere rader bak samme tilkobling (den verste vinner)", () => {
  it("rangering: hendelsesstyrt krav > pagaende rotasjon > stale > overdue > due_soon > ok > special", () => {
    const rank = (worse: Partial<SecretRefRow>, better: Partial<SecretRefRow>) => {
      const m = measureCredentialAges([row(better), row(worse)], [subject("stripe")], NOW).get("stripe");
      const swapped = measureCredentialAges([row(worse), row(better)], [subject("stripe")], NOW).get("stripe");
      expect(swapped).toEqual(m); // rekkefolgen pavirker ikke svaret
      return m;
    };
    const stale = { risk_class: "C", last_rotated_at: ago(500) } as const;
    const overdue = { risk_class: "C", last_rotated_at: ago(100) } as const;
    const soon = { risk_class: "C", last_rotated_at: ago(80) } as const;
    const ok = { risk_class: "C", last_rotated_at: ago(1) } as const;
    const special = { risk_class: "special" } as const;
    expect(rank({ ...ok, status: "rotation_required" }, stale)).toMatchObject({ phase: "rotation_required", status: "ok", rows: 2 });
    expect(rank({ ...ok, status: "rotating" }, stale)).toMatchObject({ phase: "rotating" });
    expect(rank({ ...ok, status: "rotation_required" }, { ...ok, status: "rotating" })).toMatchObject({ phase: "rotation_required" });
    expect(rank(stale, overdue)).toMatchObject({ status: "stale" });
    expect(rank(overdue, soon)).toMatchObject({ status: "overdue" });
    expect(rank(soon, ok)).toMatchObject({ status: "due_soon" });
    expect(rank(ok, special)).toMatchObject({ status: "ok", risk_class: "C" });
  });

  it("likhet: den tidligste fristen vinner (en frist som mangler er tidligst), deretter laveste id; svaret er det samme uansett rekkefolge", () => {
    const early = row({ risk_class: "C", last_rotated_at: ago(95), secret_ref_id: "sref_bbbbbbbbbbbbbbbbbbbbbbbbbb" }); // overdue, frist for 5 d siden
    const later = row({ risk_class: "C", last_rotated_at: ago(91), secret_ref_id: "sref_aaaaaaaaaaaaaaaaaaaaaaaaaa" }); // overdue, frist for 1 d siden
    expect(measureCredentialAges([later, early], [subject("stripe")], NOW).get("stripe")?.age_days).toBe(95);
    expect(measureCredentialAges([early, later], [subject("stripe")], NOW).get("stripe")?.age_days).toBe(95);
    const noBase = row({ risk_class: "C", last_rotated_at: null, secret_ref_id: "sref_cccccccccccccccccccccccccc" });
    const staleWithBase = row({ risk_class: "C", last_rotated_at: ago(500), secret_ref_id: "sref_dddddddddddddddddddddddddd" });
    expect(measureCredentialAges([staleWithBase, noBase], [subject("stripe")], NOW).get("stripe")?.deadline).toBeNull();
    const idLow = row({ risk_class: "C", last_rotated_at: ago(100), purpose: "lowid", secret_ref_id: "sref_aaaaaaaaaaaaaaaaaaaaaaaaaa" });
    const idHigh = row({ risk_class: "C", last_rotated_at: ago(100), purpose: "highid", secret_ref_id: "sref_zzzzzzzzzzzzzzzzzzzzzzzzzz" });
    // samme frist og rang: resultatet er det samme uansett rekkefolge (deterministisk)
    expect(measureCredentialAges([idHigh, idLow], [subject("stripe")], NOW).get("stripe")).toEqual(measureCredentialAges([idLow, idHigh], [subject("stripe")], NOW).get("stripe"));
    // samme rang og samme frist, men ULIKT innhold (klasse A med egen frist pa 30 d mot klasse D): den laveste id-en vinner, uansett rekkefolge (to identiske rader kan ikke vise valget)
    const a30 = (id: string): SecretRefRow => row({ risk_class: "A", rotation_max_age_days: 30, last_rotated_at: ago(40), secret_ref_id: id });
    const d30 = (id: string): SecretRefRow => row({ risk_class: "D", last_rotated_at: ago(40), secret_ref_id: id });
    const lowA = [a30("sref_aaaaaaaaaaaaaaaaaaaaaaaaaa"), d30("sref_zzzzzzzzzzzzzzzzzzzzzzzzzz")];
    const lowD = [a30("sref_zzzzzzzzzzzzzzzzzzzzzzzzzz"), d30("sref_aaaaaaaaaaaaaaaaaaaaaaaaaa")];
    for (const rows of [lowA, [...lowA].reverse()]) expect(measureCredentialAges(rows, [subject("stripe")], NOW).get("stripe")).toMatchObject({ risk_class: "A", soon_hours: 720, status: "overdue" });
    for (const rows of [lowD, [...lowD].reverse()]) expect(measureCredentialAges(rows, [subject("stripe")], NOW).get("stripe")).toMatchObject({ risk_class: "D", soon_hours: 168, status: "overdue" });
  });

  it("rows teller ALLE levende rader bak tilkoblingen (ogsa de som treffer pa statisk ref), ikke bare den verste", () => {
    const out = measureCredentialAges(
      [row({ connector_id: "stripe" }), row({ connector_id: "stripe" }), row({ connector_id: null, credential_ref: "STRIPE_KEY" }), row({ connector_id: "stripe", status: "retired" })], [subject("stripe", ["STRIPE_KEY"])], NOW
    );
    expect(out.get("stripe")?.rows).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Ekte Postgres: runtime-rollen, RLS og prosessens miljo
// ---------------------------------------------------------------------------------------------------------------------------------------------------------
let db: Mc3Db;
let registry: SecretRefRegistry;
let regSeq = 0;
const reg = async (over: Record<string, unknown> = {}) => {
  regSeq += 1;
  const tenant = (over["tenant_id"] as string | undefined) ?? A;
  const environment = (over["environment"] as string | undefined) ?? "prod";
  return registry.register({
    tenant_id: tenant, environment, purpose: "payments", connector_id: "stripe", credential_ref: null, vault_locator: `orgs/${tenant}/${environment}/AGE_KEY_${regSeq}`, risk_class: "D",
    allowed_job_classes: ["interactive"], last_rotated_at: ago(3), ...over
  }, "system:test");
};

describe("PgCredentialAgeSource mot ekte Postgres (runtime-rollen)", () => {
  beforeAll(async () => {
    db = await startMc3Db("mc5b-age");
    await db.admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'A', 'business'), ($2, 'B', 'business')", [A, B]);
    registry = new SecretRefRegistry(db.admin, { now: () => NOW });
    await reg({ connector_id: "stripe", risk_class: "D", last_rotated_at: ago(3) });
    await reg({ connector_id: "vipps", risk_class: "C", last_rotated_at: ago(85) });
    await reg({ connector_id: "fiken", risk_class: "B", last_rotated_at: ago(200) });
    await reg({ connector_id: "github", risk_class: "A", last_rotated_at: ago(2) });
    await reg({ connector_id: "github", risk_class: "A", last_rotated_at: ago(800) });
    await reg({ connector_id: null, credential_ref: "LINEAR_TOKEN", purpose: "tickets", risk_class: "C", last_rotated_at: ago(5) });
    await reg({ connector_id: "slack", risk_class: "special", last_rotated_at: null });
    const revoked = await reg({ connector_id: "notion", risk_class: "C", last_rotated_at: ago(500) });
    await registry.revoke(A, revoked.secret_ref_id, "owner_decision", "system:test");
    const rotating = await reg({ connector_id: "figma", risk_class: "C", last_rotated_at: ago(1) });
    await registry.markRotationRequired(A, rotating.secret_ref_id, "leak", "system:test");
    await reg({ environment: "dev", connector_id: "stripe", risk_class: "C", last_rotated_at: ago(400) }); // annet miljo: aldri med i en prod-maling
    await reg({ tenant_id: B, connector_id: "stripe", risk_class: "C", last_rotated_at: ago(400) }); // annen tenant: aldri med i As maling
  }, 240_000);

  afterAll(async () => {
    await db?.stop();
  }, 120_000);

  const subjects = (): Ev17AgeSubject[] => [subject("stripe"), subject("vipps"), subject("fiken"), subject("github"), subject("linear", ["LINEAR_TOKEN"]), subject("slack"), subject("notion"), subject("figma"), subject("unknown")];

  it("maler tenantens egne levende rader i prosessens miljo, med runtime-rollen (ikke admin)", async () => {
    const source = new PgCredentialAgeSource(db.app, { environment: "prod" });
    const out = await source.measure({ tenant_id: A, subjects: subjects(), now: NOW });
    expect([...out.keys()].sort()).toEqual(["figma", "fiken", "github", "linear", "slack", "stripe", "vipps"]);
    expect(out.get("stripe")).toMatchObject({ status: "ok", risk_class: "D", age_days: 3, max_age_days: 30, rows: 1 });
    expect(out.get("vipps")).toMatchObject({ status: "due_soon", risk_class: "C", age_days: 85 });
    expect(out.get("fiken")).toMatchObject({ status: "overdue", risk_class: "B", age_days: 200 });
    expect(out.get("github")).toMatchObject({ status: "stale", risk_class: "A", age_days: 800, rows: 2 }); // en frisk og en gammel: den gamle vinner
    expect(out.get("linear")).toMatchObject({ status: "ok", risk_class: "C" }); // truffet via statisk ref
    expect(out.get("slack")).toMatchObject({ status: "special", deadline: null });
    expect(out.get("figma")).toMatchObject({ phase: "rotation_required", status: "ok" });
    expect(out.has("notion")).toBe(false); // tilbakekalt
    expect(out.has("unknown")).toBe(false);
  });

  it("er tenant-isolert (RLS): tenant B ser aldri As rader og A ser aldri Bs; en tenant uten rader far en tom maling", async () => {
    const source = new PgCredentialAgeSource(db.app, { environment: "prod" });
    const b = await source.measure({ tenant_id: B, subjects: subjects(), now: NOW });
    expect([...b.keys()]).toEqual(["stripe"]);
    expect(b.get("stripe")).toMatchObject({ risk_class: "C", status: "stale", age_days: 400 });
    const a = await source.measure({ tenant_id: A, subjects: [subject("stripe")], now: NOW });
    expect(a.get("stripe")).toMatchObject({ risk_class: "D", rows: 1 }); // ikke Bs klasse C, og ikke dev-raden
    expect((await source.measure({ tenant_id: "tenant-none", subjects: subjects(), now: NOW })).size).toBe(0);
  });

  it("er miljobundet: en dev-prosess ser kun dev-radene (en prod-ref er ikke i bruk der) og omvendt", async () => {
    const dev = new PgCredentialAgeSource(db.app, { environment: "dev" });
    const out = await dev.measure({ tenant_id: A, subjects: subjects(), now: NOW });
    expect([...out.keys()]).toEqual(["stripe"]);
    expect(out.get("stripe")).toMatchObject({ risk_class: "C", age_days: 400, status: "stale" });
    const staging = new PgCredentialAgeSource(db.app, { environment: "staging" });
    expect((await staging.measure({ tenant_id: A, subjects: subjects(), now: NOW })).size).toBe(0);
  });

  it("ingen tilkoblinger gir ingen databaselesing og et tomt svar", async () => {
    let queries = 0;
    const counting = { connect: async () => { queries += 1; throw new Error("skal ikke kalles"); } } as unknown as pg.Pool;
    expect((await new PgCredentialAgeSource(counting, { environment: "prod" }).measure({ tenant_id: A, subjects: [], now: NOW })).size).toBe(0);
    expect(queries).toBe(0);
  });

  it("runtime-rollen kan KUN lese: en maling skriver ingenting (ingen revisjonsrader, ingen statusendring)", async () => {
    const before = await db.admin.query("SELECT (SELECT count(*) FROM audit_events)::int AS a, (SELECT count(*) FROM secret_ref_events)::int AS e");
    await new PgCredentialAgeSource(db.app, { environment: "prod" }).measure({ tenant_id: A, subjects: subjects(), now: NOW });
    const after = await db.admin.query("SELECT (SELECT count(*) FROM audit_events)::int AS a, (SELECT count(*) FROM secret_ref_events)::int AS e");
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});

describe("PgCredentialAgeSource: radtaket er en FEIL (aldri en stille avkorting) og en ugyldig rad feller malingen", () => {
  const fakePool = (rows: unknown[]): pg.Pool => ({
    connect: async () => ({ query: async (sql: string) => (/FROM secret_refs/.test(sql) ? { rows } : { rows: [] }), release: () => undefined })
  }) as unknown as pg.Pool;
  const rawRow = (i: number): Record<string, unknown> => ({
    secret_ref_id: newSecretRefId(), tenant_id: A, environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: null, vault_locator: buildVaultLocator({ tenant_id: A, environment: "prod", name: `CAP_${i}` }),
    risk_class: "C", rotation_max_age_days: null, status: "active", allowed_job_classes: ["interactive"], created_at: new Date(NOW), last_rotated_at: new Date(NOW), last_used_at: null, status_changed_at: new Date(NOW)
  });

  it("taket er 2000: akkurat 2000 rader males, 2001 gir ev17_age_too_many_rows", async () => {
    expect(EV17_AGE_MAX_ROWS).toBe(2000);
    const ok = await new PgCredentialAgeSource(fakePool(Array.from({ length: 2000 }, (_, i) => rawRow(i))), { environment: "prod" }).measure({ tenant_id: A, subjects: [subject("stripe")], now: NOW });
    expect(ok.get("stripe")?.rows).toBe(2000);
    await expect(new PgCredentialAgeSource(fakePool(Array.from({ length: 2001 }, (_, i) => rawRow(i))), { environment: "prod" }).measure({ tenant_id: A, subjects: [subject("stripe")], now: NOW })).rejects.toThrow("ev17_age_too_many_rows");
  });

  it("en rad med en ukjent verdi (rort utenom tjenesten) feller hele malingen: secret_ref_row_invalid, aldri en stille tolkning", async () => {
    const bad = { ...rawRow(1), risk_class: "Z" };
    await expect(new PgCredentialAgeSource(fakePool([rawRow(0), bad]), { environment: "prod" }).measure({ tenant_id: A, subjects: [subject("stripe")], now: NOW })).rejects.toThrow("secret_ref_row_invalid");
  });
});
