import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capabilityChainHash, capabilityChainRowOfView, verifyCapabilityChain, type CapabilityChainRow } from "@jarvis/contracts";
import { startCtx, nextSlug, register, walkTo, specInput, expectReason, RELEASE, OWNER, versionView, step, key, type Ctx } from "./support/harness.ts";
import { seedTenants } from "./support/db.ts";
import { exportChainRaw, type ChainExportRow } from "./support/raw.ts";

/**
 * WP-EV18 fiks-runde 1, A-M1: HASH-KJEDEN DEKKER TILSTANDEN SOM AVGJØR OM EIEREN MÅ SIGNERE. `entry_hash` binder (i tillegg til radens egne felt) skillens slug, origin og opprettelsestid og versjonens opprettelsestid, risiko- og AKTIVERINGSKLASSE
 * og eval-suite-feltene. Før dette lå klassen utenfor hashen: en stille endring E2 -> E1 av en som kan omgå triggerne ga `verify` = NULL i SQL og TypeScript, og `release_pipeline` kunne aktivere uten eierens signatur. Her:
 *  (1) TypeScript `capabilityChainHash` er byte-lik SQL `capability_registry_entry_hash` over HVER felt-kombinasjon (hvert felt for seg, og tilfeldige kombinasjoner med fast frø), og hvert felt er med i hashen;
 *  (2) minst 14 tampertyper (hvert nytt felt for seg, en slettet skill-/versjonsrad, en omdøpt versjon, en konsistent omskrevet spesifikasjon, rader byttet mot en annen skills) oppdages av BÅDE SQL-verify og TypeScript-verify, ved samme `seq`;
 *  (3) ende-til-ende: nedgraderingen oppdages av `verifyChain`, og aktiveringen avvises likevel (klassen utledes på nytt mot katalogen, B-L2);
 *  (4) en konsument kan verifisere en side fra `transitionsSince` uten databasen, og en endret klasse i en side oppdages.
 */
const T = "chain-bound";
const T2 = "chain-bound-2";
let ctx: Ctx;
let a: { id: string; version: string };
let b: { id: string; version: string };
let g: { id: string; version: string };
let rows: ChainExportRow[] = [];

beforeAll(async () => {
  ctx = await startCtx("ev18-chain-bound", [T, T2]);
  // g: en seedet (grandfathered) skill; a: en E2-skill (eierens skill, skriver notater) i ACTIVE; b: en E1-skill i VERIFIED
  const full = ctx.catalog.catalogEntries;
  ctx.catalog.catalogEntries = full.filter((e) => e.action === "list_notes");
  await ctx.service.seedBaseline({ tenant_id: T, source: "ev.test" });
  ctx.catalog.catalogEntries = full;
  const seeded = (await ctx.reader.list(T, { origin: "grandfathered", limit: 1 })).skills[0]!;
  g = { id: seeded.ev_capability_id, version: "1.0.0" };
  const ra = await register(ctx, T, { slug: "bound.a", spec: specInput({ tool_refs: [{ tool_id: "notes", action: "write_note" }] }), actor: OWNER });
  await walkTo(ctx, T, ra.id, ra.version, "ACTIVE");
  a = { id: ra.id, version: ra.version };
  const rb = await register(ctx, T, { slug: "bound.b" });
  await walkTo(ctx, T, rb.id, rb.version, "VERIFIED");
  b = { id: rb.id, version: rb.version };
  rows = await exportChainRaw(ctx.db.adminPool, T);
}, 180_000);
afterAll(async () => {
  await ctx.db.stop();
});

// ---------------------------------------------------------------------------------------------------- (1) differensialtest TypeScript = SQL

const FIELDS = [
  "prev_hash", "tenant_id", "seq", "ev_capability_id", "version", "from_state", "to_state", "actor_kind", "actor_ref", "source", "task_id", "session_id", "spec_hash", "approval_ref", "idempotency_key", "evidence", "at_text",
  "slug", "origin", "skill_created_at", "version_created_at", "risk_class", "activation_class", "eval_suite_id", "eval_suite_digest"
] as const;
type Field = (typeof FIELDS)[number];
type Params = Record<Field, string | null>;

const BASE: Params = {
  prev_hash: "a".repeat(64), tenant_id: "tenant-x", seq: "7", ev_capability_id: "cap_" + "1".repeat(24), version: "1.2.3", from_state: "VERIFIED", to_state: "APPROVED", actor_kind: "owner", actor_ref: "user:owner-1",
  source: "ev.test", task_id: "task.1", session_id: "session.1", spec_hash: "b".repeat(64), approval_ref: "appr.1", idempotency_key: "idem.1", evidence: '{"kind":"owner_approval"}', at_text: "2026-12-10T10:00:00.123456Z",
  slug: "notes.write_note", origin: "manual", skill_created_at: "2026-12-10T09:00:00.000001Z", version_created_at: "2026-12-10T09:30:00.000002Z", risk_class: "B", activation_class: "E2", eval_suite_id: "golden-suite", eval_suite_digest: "c".repeat(64)
};

const toRow = (p: Params): CapabilityChainRow => ({
  prev_hash: p.prev_hash!, tenant_id: p.tenant_id!, seq: p.seq!, ev_capability_id: p.ev_capability_id!, version: p.version!, from_state: p.from_state, to_state: p.to_state!, actor_kind: p.actor_kind!, actor_ref: p.actor_ref!, source: p.source!,
  task_id: p.task_id, session_id: p.session_id, spec_hash: p.spec_hash!, approval_ref: p.approval_ref, idempotency_key: p.idempotency_key!, evidence: p.evidence!, at_text: p.at_text!,
  bound: {
    slug: p.slug!, origin: p.origin as never, skill_created_at: p.skill_created_at!, version_created_at: p.version_created_at!, risk_class: p.risk_class as never, activation_class: p.activation_class as never,
    eval_suite_id: p.eval_suite_id, eval_suite_digest: p.eval_suite_digest, version_spec_hash: p.spec_hash!
  }
});

async function sqlHash(p: Params): Promise<string> {
  const values = FIELDS.map((f) => p[f]);
  const placeholders = FIELDS.map((f, i) => (f === "seq" ? `$${i + 1}::bigint` : `$${i + 1}::text`)).join(", ");
  const r = await ctx.db.adminPool.query(`SELECT capability_registry_entry_hash(${placeholders}) AS h`, values);
  return (r.rows[0] as { h: string }).h;
}

describe("(1) capabilityChainHash er byte-lik SQL capability_registry_entry_hash, og hvert felt er med i hashen", () => {
  it("grunnraden: TypeScript = SQL", async () => {
    expect(capabilityChainHash(toRow(BASE))).toBe(await sqlHash(BASE));
  });

  it.each(FIELDS)("feltet %s er med: en endring gir en annen hash, og TypeScript = SQL for den endrede raden", async (field) => {
    const changed: Params = { ...BASE, [field]: field === "seq" ? "8" : field === "from_state" || field === "task_id" || field === "session_id" || field === "approval_ref" || field === "eval_suite_id" || field === "eval_suite_digest" ? null : `${BASE[field]}x` };
    const before = capabilityChainHash(toRow(BASE));
    const after = capabilityChainHash(toRow(changed));
    expect(after, field).not.toBe(before);
    expect(after).toBe(await sqlHash(changed));
    expect(await sqlHash(changed)).not.toBe(await sqlHash(BASE));
  });

  it("valgfrie felt: null og tom streng gir samme hash (begge står som tom streng), også for suite-feltene; SQL er enig", async () => {
    for (const field of ["from_state", "task_id", "session_id", "approval_ref", "eval_suite_id", "eval_suite_digest"] as const) {
      const nul: Params = { ...BASE, [field]: null };
      const empty: Params = { ...BASE, [field]: "" };
      expect(capabilityChainHash(toRow(nul)), field).toBe(capabilityChainHash(toRow(empty)));
      expect(capabilityChainHash(toRow(nul))).toBe(await sqlHash(nul));
      expect(await sqlHash(nul)).toBe(await sqlHash(empty));
    }
  });

  it("feltene kan ikke flyttes mellom posisjoner (US-skillet): to forskjellige felt-fordelinger med samme sammenskjøtte tekst gir ulik hash", () => {
    const x = capabilityChainHash(toRow({ ...BASE, slug: "ab", origin: "manual" }));
    const y = capabilityChainHash(toRow({ ...BASE, slug: "a", origin: "bmanual" }));
    expect(x).not.toBe(y);
  });

  it("400 tilfeldige felt-kombinasjoner (fast frø, alle origin-/klasse-/suite-varianter, null og satt): TypeScript = SQL", async () => {
    let t = 20261210;
    const rnd = (): number => {
      t = (t + 0x6d2b79f5) >>> 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)] as X;
    const hex = (n: number): string => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
    const text = (): string => pick(["", "a", "ø", "漢字", "😀", "x y", "a.b", '{"k":"v"}', "tab\tx", "q'uote", 'dq"x']) + hex(Math.floor(rnd() * 4));
    for (let i = 0; i < 400; i += 1) {
      const suite = rnd() < 0.5;
      const p: Params = {
        prev_hash: hex(64), tenant_id: pick(["t", "tenant-æøå", "日本", "a b", "x".repeat(110)]), seq: String(1 + Math.floor(rnd() * 1e9)), ev_capability_id: `cap_${hex(24)}`, version: `${Math.floor(rnd() * 999999)}.${Math.floor(rnd() * 99)}.${Math.floor(rnd() * 9)}`,
        from_state: pick([null, "DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE"]), to_state: pick(["DISCOVERED", "SANDBOX", "VERIFIED", "APPROVED", "ACTIVE", "DEPRECATED"]),
        actor_kind: pick(["discovery", "evolution_pipeline", "release_pipeline", "owner", "system_seed"]), actor_ref: `${pick(["user", "service"])}:${hex(6)}`, source: `ev.${hex(4)}`,
        task_id: pick([null, `task.${hex(5)}`]), session_id: pick([null, `s.${hex(5)}`]), spec_hash: hex(64), approval_ref: pick([null, `appr.${hex(5)}`]), idempotency_key: `k.${hex(8)}`, evidence: JSON.stringify({ kind: "registration", note: text() }),
        at_text: `2026-12-${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")}T10:00:00.${String(Math.floor(rnd() * 999999)).padStart(6, "0")}Z`,
        slug: `${pick(["notes", "mail", "tool"])}.${pick(["a", "b_c", "d-e"])}${hex(2)}`, origin: pick(["grandfathered", "discovered", "manual"]), skill_created_at: `2026-11-01T00:00:00.${String(Math.floor(rnd() * 999999)).padStart(6, "0")}Z`,
        version_created_at: `2026-11-02T00:00:00.${String(Math.floor(rnd() * 999999)).padStart(6, "0")}Z`, risk_class: pick(["A", "B", "C", "D"]), activation_class: pick(["E1", "E2", "E3"]),
        eval_suite_id: suite ? `suite.${hex(4)}` : null, eval_suite_digest: suite ? hex(64) : null
      };
      expect(capabilityChainHash(toRow(p)), JSON.stringify(p)).toBe(await sqlHash(p));
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------- (2) tamper

/** Tukler som superbruker uten triggere (i en transaksjon som rulles tilbake) og returnerer første brudd i SQL-verify og i TypeScript-verify (over en UAVHENGIG eksport). */
async function tamper(sql: string, params: unknown[] = [], tenant = T, after?: (admin: pg.Client) => Promise<void>): Promise<{ sql: string | null; ts: string | null }> {
  const admin = await ctx.db.connect("admin");
  try {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await (params.length > 0 ? admin.query(sql, params) : admin.query(sql));
    if (after !== undefined) await after(admin);
    const sqlBroken = ((await admin.query("SELECT capability_registry_verify($1)::text AS broken", [tenant])).rows[0] as { broken: string | null }).broken;
    const exported = await exportChainRaw(admin, tenant);
    await admin.query("ROLLBACK");
    return { sql: sqlBroken, ts: verifyCapabilityChain(tenant, exported).broken_seq };
  } finally {
    await admin.end();
  }
}

const firstSeq = (id: string, version?: string): string => rows.filter((r) => r.ev_capability_id === id && (version === undefined || r.version === version)).map((r) => r.seq)[0]!;
const V = (id: string): string => `WHERE tenant_id = '${T}' AND ev_capability_id = '${id}'`;

describe("(2) en endring av skill- eller versjonsraden bryter hashen til versjonens overgangsrader (SQL og TypeScript, samme første brudd)", () => {
  const cases: Array<[string, () => string, () => string]> = [
    ["versjonens aktiveringsklasse E2 -> E1 (nedgraderingen som lot release_pipeline aktivere uten eierens signatur)", () => `UPDATE capability_registry_versions SET activation_class = 'E1' ${V(a.id)}`, () => firstSeq(a.id)],
    ["versjonens aktiveringsklasse E1 -> E2 (oppgradering)", () => `UPDATE capability_registry_versions SET activation_class = 'E2' ${V(b.id)}`, () => firstSeq(b.id)],
    ["versjonens aktiveringsklasse -> E3", () => `UPDATE capability_registry_versions SET activation_class = 'E3' ${V(a.id)}`, () => firstSeq(a.id)],
    ["versjonens risikoklasse B -> A", () => `UPDATE capability_registry_versions SET risk_class = 'A' ${V(a.id)}`, () => firstSeq(a.id)],
    ["versjonens eval-suite-digest", () => `UPDATE capability_registry_versions SET eval_suite_digest = '${"9".repeat(64)}' ${V(b.id)}`, () => firstSeq(b.id)],
    ["versjonens eval-suite-id", () => `UPDATE capability_registry_versions SET eval_suite_id = 'other-suite' ${V(b.id)}`, () => firstSeq(b.id)],
    ["versjonens opprettelsestid", () => `UPDATE capability_registry_versions SET created_at = created_at + interval '1 second' ${V(a.id)}`, () => firstSeq(a.id)],
    ["skillens slug", () => `UPDATE capability_registry_skills SET slug = 'forged.slug' ${V(a.id)}`, () => firstSeq(a.id)],
    ["skillens origin (manual -> grandfathered)", () => `UPDATE capability_registry_skills SET origin = 'grandfathered' ${V(a.id)}`, () => firstSeq(a.id)],
    ["skillens origin (grandfathered -> manual)", () => `UPDATE capability_registry_skills SET origin = 'manual' ${V(g.id)}`, () => firstSeq(g.id)],
    ["skillens opprettelsestid", () => `UPDATE capability_registry_skills SET created_at = created_at - interval '1 second' ${V(b.id)}`, () => firstSeq(b.id)],
    ["skill-raden slettet", () => `DELETE FROM capability_registry_skills ${V(b.id)}`, () => firstSeq(b.id)],
    ["versjons-raden slettet", () => `DELETE FROM capability_registry_versions ${V(b.id)}`, () => firstSeq(b.id)],
    ["versjonen omdøpt (overgangene peker på en versjon som ikke finnes)", () => `UPDATE capability_registry_versions SET version = '9.9.9' ${V(b.id)}`, () => firstSeq(b.id)],
    [
      "spesifikasjonen omskrevet KONSISTENT i versjonsraden (tekst og spec_hash; overgangene bærer den gamle hashen)",
      () => `UPDATE capability_registry_versions SET spec = spec || ' ', spec_hash = encode(sha256(convert_to(spec || ' ', 'UTF8')), 'hex') ${V(a.id)}`,
      () => firstSeq(a.id)
    ],
    [
      "klassene BYTTET mellom to skills (a får bs klasser, b får as): «byttet mot en annen skills rad»",
      () => `UPDATE capability_registry_versions v SET activation_class = o.activation_class, risk_class = o.risk_class FROM capability_registry_versions o WHERE v.tenant_id = '${T}' AND o.tenant_id = '${T}' AND ((v.ev_capability_id = '${a.id}' AND o.ev_capability_id = '${b.id}') OR (v.ev_capability_id = '${b.id}' AND o.ev_capability_id = '${a.id}'))`,
      () => (BigInt(firstSeq(a.id)) < BigInt(firstSeq(b.id)) ? firstSeq(a.id) : firstSeq(b.id))
    ],
    [
      "slugene BYTTET mellom to skills",
      () =>
        `UPDATE capability_registry_skills SET slug = 'tmp.swap' ${V(a.id)}; UPDATE capability_registry_skills SET slug = 'bound.a' ${V(b.id)}; UPDATE capability_registry_skills SET slug = 'bound.b' ${V(a.id)}`,
      () => (BigInt(firstSeq(a.id)) < BigInt(firstSeq(b.id)) ? firstSeq(a.id) : firstSeq(b.id))
    ]
  ];

  it("grunnlinjen er hel: ingen tukling gir NULL i SQL og TypeScript, og kjeden har skills av alle tre opphav", () => {
    expect(rows.length).toBe(9); // g: 1 (system_seed), a: 5 (DISCOVERED..ACTIVE), b: 3 (DISCOVERED..VERIFIED)
    expect(rows.every((r) => r.bound.version_spec_hash === r.spec_hash)).toBe(true);
    expect(new Set(rows.map((r) => r.bound.origin))).toEqual(new Set(["grandfathered", "discovered", "manual"]));
    expect(new Set(rows.map((r) => r.bound.activation_class))).toEqual(new Set(["E1", "E2"]));
    expect(verifyCapabilityChain(T, rows).ok).toBe(true);
  });

  it.each(cases.map(([name, sql, expected]) => ({ name, sql, expected })))("oppdages av SQL-verify OG TypeScript-verify ved samme seq: $name", async ({ sql, expected }) => {
    const result = await tamper(sql());
    expect(result.sql).toBe(expected());
    expect(result.ts).toBe(expected());
  });

  it("en tukling med en overgangsrads egne felt oppdages fortsatt ved radens egen seq (det som var dekket fra før)", async () => {
    const result = await tamper(`UPDATE capability_registry_transitions SET source = 'ev.forged' WHERE tenant_id = '${T}' AND seq = 3`);
    expect(result).toEqual({ sql: "3", ts: "3" });
  });

  it("det som FORTSATT ikke oppdages (dokumentert, aldri skjult): et kuttet hale, og en omskriving av HELE kjeden med riktig omregnede hasher", async () => {
    const tail = await tamper(`DELETE FROM capability_registry_transitions WHERE tenant_id = '${T}' AND seq = (SELECT max(seq) FROM capability_registry_transitions WHERE tenant_id = '${T}')`);
    expect(tail).toEqual({ sql: null, ts: null });
    // en annen tenants rader er upåvirket av tuklingen i denne (kjedene er per tenant)
    const other = await tamper(`UPDATE capability_registry_versions SET activation_class = 'E1' ${V(a.id)}`, [], T2);
    expect(other).toEqual({ sql: null, ts: null });
  });
});

// ---------------------------------------------------------------------------------------------------- (2b) en forfalsket (rehashet) kjede

/**
 * Rehasher HELE kjeden i en tenant med SQL-formelen (`capability_registry_entry_hash`), slik en administrator som kan formelen kunne gjort det. En manglende skill- eller versjonsrad gir NULL, som formelen skriver som tom streng (venstrejoin). Må kjøres
 * i replica-modus i en åpen transaksjon.
 */
async function rehashTenantSql(admin: pg.Client, tenant: string): Promise<void> {
  await admin.query(
    `DO $do$
     DECLARE r record; prev text := repeat('0', 64); h text;
     BEGIN
       FOR r IN
         SELECT t.*, public.capability_registry_at_text(t.at) AS at_text, s.slug AS skill_slug, s.origin AS skill_origin, public.capability_registry_at_text(s.created_at) AS skill_created,
                public.capability_registry_at_text(v.created_at) AS version_created, v.risk_class AS version_risk, v.activation_class AS version_class, v.eval_suite_id AS version_suite_id, v.eval_suite_digest AS version_suite_digest
           FROM public.capability_registry_transitions t
           LEFT JOIN public.capability_registry_versions v ON v.tenant_id = t.tenant_id AND v.ev_capability_id = t.ev_capability_id AND v.version = t.version
           LEFT JOIN public.capability_registry_skills s ON s.tenant_id = t.tenant_id AND s.ev_capability_id = t.ev_capability_id
          WHERE t.tenant_id = '${tenant.replace(/'/g, "''")}' ORDER BY t.seq
       LOOP
         h := public.capability_registry_entry_hash(prev, r.tenant_id, r.seq, r.ev_capability_id, r.version, r.from_state, r.to_state, r.actor_kind, r.actor_ref, r.source, r.task_id, r.session_id, r.spec_hash, r.approval_ref,
                r.idempotency_key, r.evidence, r.at_text, r.skill_slug, r.skill_origin, r.skill_created, r.version_created, r.version_risk, r.version_class, r.version_suite_id, r.version_suite_digest);
         UPDATE public.capability_registry_transitions SET prev_hash = prev, entry_hash = h WHERE tenant_id = r.tenant_id AND seq = r.seq;
         prev := h;
       END LOOP;
     END
     $do$`
  );
}

/** Som `rehashTenantSql`, men med TypeScript-speilets reserveverdier for en manglende rad (`boundOf`: `manual`, `A`, `E1`, tomme tekster): en kjede forfalsket slik at TypeScript-hashen stemmer. */
async function rehashTenantTs(admin: pg.Client, tenant: string): Promise<void> {
  let prev = "0".repeat(64);
  for (const row of await exportChainRaw(admin, tenant)) {
    const next = capabilityChainHash({ ...row, prev_hash: prev } as CapabilityChainRow);
    await admin.query("UPDATE capability_registry_transitions SET prev_hash = $1, entry_hash = $2 WHERE tenant_id = $3 AND seq = $4::bigint", [prev, next, tenant, row.seq]);
    prev = next;
  }
}

describe("(2b) A-L1: en slettet skill- eller versjonsrad med HELE kjeden rehashet oppdages fortsatt (de defensive kontrollene er ikke ekvivalente)", () => {
  /**
   * `skill_slug IS NULL` / `version_spec IS NULL` i SQL-verify og reserveverdiene i `boundOf` (TypeScript) ser overflødige ut, og er det for en kjede som IKKE er rehashet (hashen stemmer ikke). For en kjede som er rehashet med en manglende rad er de
   * den ENE kontrollen som slår ut: uten NULL-kontrollene regner SQL-verify den samme tomme strengen som rehashen brukte og svarer «intakt», og uten `?? ""` i `boundOf` regner TypeScript med versjonens egen hash.
   */
  it("F0 kontroll: rehashing uten annen endring beholder en hel kjede (både SQL-formelen og TypeScript-speilet er riktige rehash)", async () => {
    expect(await tamper("SELECT 1", [], T, (admin) => rehashTenantSql(admin, T))).toEqual({ sql: null, ts: null });
    // TypeScript-speilet gir en annen tekst for en manglende rad enn SQL, men er identisk når ingenting mangler
    expect(await tamper("SELECT 1", [], T, (admin) => rehashTenantTs(admin, T))).toEqual({ sql: null, ts: null });
  });

  it("F1 skill-raden for b slettet + kjeden rehashet med SQL-formelens tomme felt: SQL-verify flagger ved bs første seq (`skill_slug IS NULL`), TypeScript-verify likeså", async () => {
    const r = await tamper(`DELETE FROM capability_registry_skills ${V(b.id)}`, [], T, (admin) => rehashTenantSql(admin, T));
    expect(r.sql).toBe(firstSeq(b.id));
    expect(r.ts).toBe(firstSeq(b.id));
  });

  it("F2 versjonsraden for b slettet + rehashet: SQL-verify flagger (`version_spec IS NULL`), TypeScript-verify flagger (versjonens hash er tom, overgangens er ikke det)", async () => {
    const r = await tamper(`DELETE FROM capability_registry_versions ${V(b.id)}`, [], T, (admin) => rehashTenantSql(admin, T));
    expect(r.sql).toBe(firstSeq(b.id));
    expect(r.ts).toBe(firstSeq(b.id));
  });

  it("F3 begge radene for b slettet + rehashet: begge flagger ved bs første seq", async () => {
    const r = await tamper(`DELETE FROM capability_registry_skills ${V(b.id)}; DELETE FROM capability_registry_versions ${V(b.id)}`, [], T, (admin) => rehashTenantSql(admin, T));
    expect(r.sql).toBe(firstSeq(b.id));
    expect(r.ts).toBe(firstSeq(b.id));
  });

  it("F1b/F2b: samme sak gjennom PRODUKSJONENS verifyChain (committed): begge sider flagger ved første seq, og kjeden er ikke ok", async () => {
    for (const [name, table] of [["f1b", "capability_registry_skills"], ["f2b", "capability_registry_versions"]] as const) {
      const tenant = `chain-bound-${name}`;
      await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
      const r = await register(ctx, tenant, { slug: nextSlug(name) });
      await walkTo(ctx, tenant, r.id, r.version, "SANDBOX");
      expect(await ctx.service.verifyChain(tenant)).toMatchObject({ ok: true });
      const first = (await exportChainRaw(ctx.db.adminPool, tenant))[0]!.seq;
      const admin = await ctx.db.connect("admin");
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1 AND ev_capability_id = $2`, [tenant, r.id]);
        await rehashTenantSql(admin, tenant);
        await admin.query("COMMIT");
      } finally {
        await admin.end();
      }
      const after = await ctx.service.verifyChain(tenant);
      expect(after.ok, name).toBe(false);
      expect(after.db_broken_seq, name).toBe(first);
      expect(after.ts_broken_seq, name).toBe(first);
    }
  }, 120_000);

  it("F2c versjonsraden slettet + rehashet med TYPESCRIPT-speilets reserveverdier (committed): TypeScript-verify flagger KUN fordi `version_spec_hash` er tom (ikke overgangens `spec_hash`), og SQL-verify flagger via NULL-kontrollen", async () => {
    const tenant = "chain-bound-f2c";
    await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
    const r = await register(ctx, tenant, { slug: nextSlug("f2c") });
    await walkTo(ctx, tenant, r.id, r.version, "SANDBOX");
    const first = (await exportChainRaw(ctx.db.adminPool, tenant))[0]!.seq;
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("DELETE FROM capability_registry_versions WHERE tenant_id = $1 AND ev_capability_id = $2", [tenant, r.id]);
      await rehashTenantTs(admin, tenant);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    const after = await ctx.service.verifyChain(tenant);
    expect(after.ok).toBe(false);
    expect(after.ts_broken_seq).toBe(first);
    expect(after.db_broken_seq).toBe(first);
  }, 120_000);

  it("F1c skill-raden slettet + rehashet med TypeScript-speilets reserveverdier (committed): SQL-verify flagger (den regner med tom origin, speilet med `manual`), TypeScript-verify godtar speilets egen hash", async () => {
    const tenant = "chain-bound-f1c";
    await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
    const r = await register(ctx, tenant, { slug: nextSlug("f1c") });
    await walkTo(ctx, tenant, r.id, r.version, "SANDBOX");
    const first = (await exportChainRaw(ctx.db.adminPool, tenant))[0]!.seq;
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("DELETE FROM capability_registry_skills WHERE tenant_id = $1 AND ev_capability_id = $2", [tenant, r.id]);
      await rehashTenantTs(admin, tenant);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    const after = await ctx.service.verifyChain(tenant);
    expect(after.ok).toBe(false);
    expect(after.db_broken_seq).toBe(first);
    expect(after.ts_broken_seq).toBeNull();
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------- (3) ende-til-ende

describe("(3) ende-til-ende: en stille nedgradering E2 -> E1 oppdages av verifyChain og gir aldri en aktivering uten eierens signatur", () => {
  it("E2-skill i APPROVED: release_pipeline avvises; etter at klassen er nedgradert utenom triggerne er kjeden BRUTT (SQL og TypeScript), og aktiveringen avvises likevel (klassen utledes på nytt mot katalogen)", async () => {
    const victim = await register(ctx, T2, { slug: nextSlug("f1v"), spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }] }) });
    await walkTo(ctx, T2, victim.id, victim.version, "APPROVED");
    const canary = { kind: "canary", canary_ref: key("canary"), result: "pass" };
    await expectReason(step(ctx, T2, victim.id, victim.version, "ACTIVE", { actor: RELEASE, evidence: canary }), "e2_requires_owner");
    expect((await ctx.service.verifyChain(T2)).ok).toBe(true);
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("UPDATE capability_registry_versions SET activation_class = 'E1' WHERE tenant_id = $1 AND ev_capability_id = $2", [T2, victim.id]);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    const report = await ctx.service.verifyChain(T2);
    expect(report.ok).toBe(false);
    expect(report.db_broken_seq).not.toBeNull();
    expect(report.ts_broken_seq).not.toBeNull();
    expect(report.db_broken_seq).toBe(report.ts_broken_seq);
    // forsvar i dybden: selv om ingen kjører verifyChain, utleder aktiveringen klassen på nytt (B-L2) og krever eierens signatur
    await expectReason(step(ctx, T2, victim.id, victim.version, "ACTIVE", { actor: RELEASE, evidence: { kind: "canary", canary_ref: key("canary"), result: "pass" } }), "e2_requires_owner");
    expect((await ctx.reader.stateOf(T2, victim.id, victim.version))?.state).toBe("APPROVED");
    expect((await versionView(ctx, T2, victim.id, victim.version)).activation_class).toBe("E1");
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------- (3b) produksjonens verifyChain

describe("(3b) CapabilityLifecycleService.verifyChain (produksjonskoden) finner de samme bruddene ved SAMME seq i SQL og TypeScript", () => {
  const SVC_CASES: Array<[string, string]> = [
    ["aktiveringsklasse E2 -> E1", "UPDATE capability_registry_versions SET activation_class = 'E1' WHERE tenant_id = $1"],
    ["risikoklasse -> A", "UPDATE capability_registry_versions SET risk_class = 'A' WHERE tenant_id = $1"],
    ["skillens slug", "UPDATE capability_registry_skills SET slug = 'forged.slug' WHERE tenant_id = $1"],
    ["skillens origin", "UPDATE capability_registry_skills SET origin = 'grandfathered' WHERE tenant_id = $1"],
    ["skillens opprettelsestid", "UPDATE capability_registry_skills SET created_at = created_at + interval '1 second' WHERE tenant_id = $1"],
    ["versjonens opprettelsestid", "UPDATE capability_registry_versions SET created_at = created_at + interval '1 second' WHERE tenant_id = $1"],
    ["eval-suite-digest", `UPDATE capability_registry_versions SET eval_suite_digest = '${"9".repeat(64)}' WHERE tenant_id = $1`],
    ["eval-suite-id", "UPDATE capability_registry_versions SET eval_suite_id = 'other-suite' WHERE tenant_id = $1"],
    ["spesifikasjonen omskrevet KONSISTENT (tekst og spec_hash)", "UPDATE capability_registry_versions SET spec = spec || ' ', spec_hash = encode(sha256(convert_to(spec || ' ', 'UTF8')), 'hex') WHERE tenant_id = $1"],
    ["skill-raden slettet", "DELETE FROM capability_registry_skills WHERE tenant_id = $1"],
    ["versjons-raden slettet", "DELETE FROM capability_registry_versions WHERE tenant_id = $1"]
  ];

  it.each(SVC_CASES.map(([name, sql], i) => ({ name, sql, tenant: `chain-svc-${i}` })))("$name: SQL- og TypeScript-verifiseringen peker på første rad, og kjeden er ikke ok", async ({ sql, tenant }) => {
    await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
    const r = await register(ctx, tenant, { spec: specInput({ tool_refs: [{ tool_id: "mail", action: "send_mail" }] }) });
    await walkTo(ctx, tenant, r.id, r.version, "VERIFIED");
    expect(await ctx.service.verifyChain(tenant)).toMatchObject({ ok: true, db_broken_seq: null, ts_broken_seq: null, spec_problems: [] });
    const admin = await ctx.db.connect("admin");
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query(sql, [tenant]);
      await admin.query("COMMIT");
    } finally {
      await admin.end();
    }
    const report = await ctx.service.verifyChain(tenant);
    expect(report.ok).toBe(false);
    expect(report.db_broken_seq).toBe("1");
    expect(report.ts_broken_seq).toBe("1");
  });

  it("SQL- og TypeScript-verifiseringen er UAVHENGIGE: en endret SQL-hashfunksjon bryter kun SQL-verify, og `ok` er likevel falsk (og kjeden er hel igjen når funksjonen er gjenopprettet)", async () => {
    const tenant = "chain-fn-tamper";
    await seedTenants(ctx.db.adminPool, [{ tenant_id: tenant, person_id: "owner-1" }]);
    const r = await register(ctx, tenant);
    await walkTo(ctx, tenant, r.id, r.version, "SANDBOX");
    expect(await ctx.service.verifyChain(tenant)).toMatchObject({ ok: true });
    const admin = await ctx.db.connect("admin");
    try {
      const found = await admin.query<{ def: string }>("SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'capability_registry_entry_hash'");
      expect(found.rows).toHaveLength(1);
      const original = found.rows[0]!.def;
      const tampered = original.replace("E'\\x1f'", "E'\\x1e'");
      expect(tampered).not.toBe(original);
      await admin.query(tampered);
      try {
        const report = await ctx.service.verifyChain(tenant);
        expect(report.ts_broken_seq).toBeNull();
        expect(report.spec_problems).toEqual([]);
        expect(report.db_broken_seq).toBe("1");
        expect(report.ok).toBe(false);
      } finally {
        await admin.query(original);
      }
    } finally {
      await admin.end();
    }
    expect(await ctx.service.verifyChain(tenant)).toMatchObject({ ok: true, db_broken_seq: null, ts_broken_seq: null });
  });
});

// ---------------------------------------------------------------------------------------------------- (4) konsumenten

describe("(4) en konsument verifiserer en side fra transitionsSince uten databasen, og ser en endret klasse", () => {
  it("visningene bærer tilstanden hashen binder: hele kjeden og en side verifiseres, og en endret klasse i en side bryter hashen", async () => {
    const page = (await ctx.reader.transitionsSince(T, "0", 500)).entries;
    expect(page.length).toBe(rows.length);
    const consumer = page.map((e) => capabilityChainRowOfView(T, e));
    expect(verifyCapabilityChain(T, consumer).ok).toBe(true);
    expect(consumer.map((r) => r.entry_hash)).toEqual(rows.map((r) => r.entry_hash));
    const slice = consumer.slice(4, 9);
    expect(verifyCapabilityChain(T, slice, { prev_hash: consumer[3]!.entry_hash, seq: 5n }).ok).toBe(true);
    // en konsument som får en side der klassen er endret (eller slug, origin, tid) ser et brudd ved raden
    const forged = slice.map((r, i) => (i === 2 ? { ...r, bound: { ...r.bound, activation_class: r.bound.activation_class === "E2" ? ("E1" as const) : ("E2" as const) } } : r));
    expect(verifyCapabilityChain(T, forged, { prev_hash: consumer[3]!.entry_hash, seq: 5n }).broken_seq).toBe(String(7));
    const changes: Array<[string, (bound: CapabilityChainRow["bound"]) => Partial<CapabilityChainRow["bound"]>]> = [
      ["slug", (x) => ({ slug: `${x.slug}x` })],
      ["origin", (x) => ({ origin: x.origin === "manual" ? "discovered" : "manual" })],
      ["skill_created_at", () => ({ skill_created_at: "2026-01-01T00:00:00.000000Z" })],
      ["version_created_at", () => ({ version_created_at: "2026-01-01T00:00:00.000000Z" })],
      ["risk_class", (x) => ({ risk_class: x.risk_class === "D" ? "A" : "D" })],
      ["eval_suite_id", (x) => ({ eval_suite_id: `${x.eval_suite_id ?? ""}z` })],
      ["eval_suite_digest", (x) => ({ eval_suite_digest: x.eval_suite_digest === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64) })],
      ["version_spec_hash", (x) => ({ version_spec_hash: x.version_spec_hash === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64) })]
    ];
    for (const [name, change] of changes) {
      const tampered = slice.map((r, i) => (i === 0 ? { ...r, bound: { ...r.bound, ...change(r.bound) } } : r));
      expect(verifyCapabilityChain(T, tampered, { prev_hash: consumer[3]!.entry_hash, seq: 5n }).broken_seq, name).toBe("5");
    }
  });
});
