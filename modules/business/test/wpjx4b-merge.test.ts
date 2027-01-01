import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemorySpace } from "@jarvis/contracts";
import { scanForSecrets, summarizeCall } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";
import {
  BusinessMergeError, BusinessMergeService, BusinessService, MERGE_MOVES, companyDomainKey, crmMergeCardNote, normalizeEmail, normalizeName,
  type MergeEntityType, type MergeErrorCode, type MergeResult, type SplitConsentPort
} from "../src/index.ts";
import { BusinessCrossScopeReferenceError } from "../src/references.ts";
import { mergeCardLines } from "../src/merge.ts";
import { BusinessTransport } from "../src/transport.ts";
import { CHILD_SEEDERS, OWNER, seedCompany, seedContact, seedTenant, snapshot, startMergeDb, type ChildLink, type MergeDb } from "./support/merge-db.ts";

/**
 * WP-JX4b del a mot EKTE Postgres som APP-ROLLE (RLS gjelder): merge/split er reversibel (egenskapstest), avvisningene endrer ingenting, samtidighet og idempotens holder, databasevaktene hindrer nye referanser til en
 * sammenslått rad, lesingene skjuler tombstoner (og er uendret uten sammenslåinger) og duplikatforslagene er deterministiske. Kun syntetiske verdier.
 */
let db: MergeDb;
let merge: BusinessMergeService;
let business: BusinessService;

/** Enkel, deterministisk normalisering i testen: tjenesten får normalisereren injisert (i produksjon `normalizeE164` fra samtalegrafen). */
const fakeNormalizePhone = (raw: string): string | null => {
  const digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits.length >= 9 ? digits : null;
  return digits.length === 8 ? `+47${digits}` : null;
};

/** Samtykke-porten i disse testene skriver ingenting: den noterer bare kallene (den ekte adapteren testes i `@jarvis/consent`). */
const consentCalls: Array<Parameters<SplitConsentPort>[1]> = [];
const recordingConsentPort: SplitConsentPort = async (_client, input) => {
  consentCalls.push(input);
  return [];
};

const SP = "business" as const;
const ctx = { actor_person_id: OWNER };
let counter = 0;
const tenant = async (): Promise<string> => {
  const id = `tenant-jx4b-${(counter += 1)}`;
  await seedTenant(db.admin, id);
  return id;
};

beforeAll(async () => {
  db = await startMergeDb("merge");
  merge = new BusinessMergeService(db.app, { normalizePhone: fakeNormalizePhone, recordSplitRestrictions: recordingConsentPort });
  business = new BusinessService(db.app);
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const count = async (sql: string, params: unknown[] = []): Promise<number> => ((await db.admin.query(sql, params)).rows[0] as { n: number }).n;
const value = async <T>(sql: string, params: unknown[]): Promise<T> => ((await db.admin.query(sql, params)).rows[0] as { v: T }).v;
const rejectsWith = async (promise: Promise<unknown>, code: MergeErrorCode): Promise<void> => {
  await expect(promise).rejects.toBeInstanceOf(BusinessMergeError);
  await expect(promise).rejects.toMatchObject({ code });
};

const nameOf = async (type: MergeEntityType, id: string): Promise<string> =>
  value<string>(type === "company" ? "SELECT name AS v FROM business_companies WHERE company_id = $1" : "SELECT name AS v FROM business_contacts WHERE contact_id = $1", [id]);

async function doMerge(t: string, type: MergeEntityType, source: string, target: string, extra: { idempotency_key?: string } = {}): Promise<MergeResult> {
  return merge.mergeRecords(t, SP, { entity_type: type, source_id: source, target_id: target, source_name: await nameOf(type, source), target_name: await nameOf(type, target) }, { ...ctx, ...extra });
}
async function doSplit(t: string, mergeId: string, type: MergeEntityType, source: string, target: string, extra: { idempotency_key?: string } = {}) {
  return merge.splitMerge(t, SP, { merge_id: mergeId, source_name: await nameOf(type, source), target_name: await nameOf(type, target) }, { ...ctx, ...extra });
}

/** Ingen barnerad (og ingen kontakt) peker på en sammenslått rad, og hver tombstone ender i en aktiv rad. */
async function assertNoDanglingReferences(t: string): Promise<void> {
  for (const type of ["company", "contact"] as const) {
    const parent = type === "company" ? "business_companies" : "business_contacts";
    const key = type === "company" ? "company_id" : "contact_id";
    for (const move of MERGE_MOVES[type]) {
      expect(await count(`SELECT count(*)::int AS n FROM ${move.table} c JOIN ${parent} p ON p.tenant_id = c.tenant_id AND p.${key} = c.${move.column} WHERE c.tenant_id = $1 AND p.merged_into_id IS NOT NULL`, [t]),
        `${move.table}.${move.column} peker på en tombstone`).toBe(0);
    }
    expect(await count(
      `WITH RECURSIVE chain(start_id, id, into_id, depth) AS (
         SELECT ${key}, ${key}, merged_into_id, 0 FROM ${parent} WHERE tenant_id = $1 AND merged_into_id IS NOT NULL
         UNION ALL SELECT c.start_id, p.${key}, p.merged_into_id, c.depth + 1 FROM chain c JOIN ${parent} p ON p.tenant_id = $1 AND p.${key} = c.into_id WHERE c.depth < 20
       ) SELECT count(DISTINCT start_id)::int AS n FROM chain c WHERE NOT EXISTS (SELECT 1 FROM chain e WHERE e.start_id = c.start_id AND e.into_id IS NULL)`, [t]
    ), "tombstone uten aktiv ende (sirkel)").toBe(0);
  }
}

/** Liten deterministisk tilfeldighetsgenerator (mulberry32). */
function randomSource(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

async function seedConsentRow(t: string, contact: string, state: "granted" | "denied" | "withdrawn", n: number): Promise<void> {
  await db.admin.query(
    "INSERT INTO consent_decisions (decision_id, tenant_id, memory_space_id, contact_id, purpose, state, legal_basis, evidence, policy_version, actor_person_id) VALUES ($1, $2, 'business', $3, 'tracking', $4, 'consent', '{}', 'v1', $5)",
    [`jx4b-cd-${t}-${n}`, t, contact, state, OWNER]
  );
}

async function randomGraph(t: string, random: () => number): Promise<{ companies: string[]; contacts: string[] }> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const companies: string[] = [];
  for (let i = 0; i < 4; i += 1) companies.push(await seedCompany(db.admin, t, `${t}-co-${i}`));
  const contacts: string[] = [];
  for (let i = 0; i < 5; i += 1) contacts.push(await seedContact(db.admin, t, `${t}-ct-${i}`, { company: random() < 0.8 ? pick(companies) : null }));
  for (const [table, seed] of Object.entries(CHILD_SEEDERS)) {
    const rows = Math.floor(random() * 4);
    for (let i = 0; i < rows; i += 1) {
      const link: ChildLink = { company: random() < 0.75 ? pick(companies) : null, contact: random() < 0.75 ? pick(contacts) : null };
      if (table === "conversation_identities" && link.contact === null) link.contact = pick(contacts);
      if (table === "business_churn_assessments" && link.company === null) link.company = pick(companies);
      await seed(db.admin, t, link);
    }
  }
  for (let i = 0; i < 3; i += 1) await seedConsentRow(t, pick(contacts), pick(["granted", "denied", "withdrawn"] as const), i);
  return { companies, contacts };
}

describe("merge: flytter hver referanse, og ledger/endringslogg/revisjon har kun id-er", () => {
  it.each(["company", "contact"] as const)("%s: alle barnetabellene følger med til målet", async (type) => {
    const t = await tenant();
    const seedParent = type === "company" ? seedCompany : seedContact;
    const source = await seedParent(db.admin, t, `${t}-src`, { name: "Kildenavn Hemmelig" });
    const target = await seedParent(db.admin, t, `${t}-dst`, { name: "Målnavn Hemmelig" });
    const keys: Record<string, string[]> = {};
    for (const [table, seed] of Object.entries(CHILD_SEEDERS)) {
      const move = MERGE_MOVES[type].find((m) => m.table === table);
      if (move === undefined) continue;
      keys[`${table}.${move.column}`] = await seed(db.admin, t, type === "company" ? { company: source } : { contact: source });
    }
    const result = await doMerge(t, type, source, target);
    for (const move of MERGE_MOVES[type]) {
      const name = `${move.table}.${move.column}`;
      expect(result.moved[name], name).toBe(1);
      expect(await count(`SELECT count(*)::int AS n FROM ${move.table} WHERE tenant_id = $1 AND ${move.column} = $2`, [t, source]), `${name} fortsatt på kilden`).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM ${move.table} WHERE tenant_id = $1 AND ${move.column} = $2`, [t, target]), `${name} på målet`).toBe(1);
    }
    const parentTable = type === "company" ? "business_companies" : "business_contacts";
    const parentKey = type === "company" ? "company_id" : "contact_id";
    expect(await value(`SELECT merged_into_id AS v FROM ${parentTable} WHERE ${parentKey} = $1`, [source])).toBe(target);
    const ledger = (await db.admin.query("SELECT * FROM business_merge_ledger WHERE tenant_id = $1", [t])).rows;
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ merge_id: result.merge_id, action: "merge", entity_type: type, source_id: source, target_id: target, performed_by_person_id: OWNER, source: "business.merge_records", reverses_merge_id: null });
    expect(ledger[0].moved).toEqual(Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, [key]])));
    const change = (await db.admin.query("SELECT * FROM business_change_log WHERE tenant_id = $1", [t])).rows;
    expect(change).toHaveLength(1);
    expect(change[0]).toMatchObject({ entity_type: type, entity_id: source, action: "merge", actor_person_id: OWNER, changed_fields: ["merged_into_id"] });
    expect(change[0].after_state).toEqual({ merged_into_id: target, merge_id: result.merge_id });
    const audit = (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'business.records_merged'", [t])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify([ledger, change, audit])).not.toMatch(/Hemmelig/);
  });
});

describe("egenskap: merge etterfulgt av split gir nøyaktig utgangspunktet", () => {
  it("25 tilfeldige grafer, også to og tre sammenslåinger i kjede delt opp i omvendt rekkefølge", async () => {
    const random = randomSource(20260401);
    for (let round = 0; round < 25; round += 1) {
      const t = await tenant();
      const graph = await randomGraph(t, random);
      const before = await snapshot(db.admin, t);
      const chain: Array<{ type: MergeEntityType; source: string; target: string; mergeId: string }> = [];
      const length = 1 + Math.floor(random() * 3);
      const type: MergeEntityType = random() < 0.5 ? "company" : "contact";
      const pool = [...(type === "company" ? graph.companies : graph.contacts)];
      for (let i = 0; i < length && pool.length > 1; i += 1) {
        const source = pool.splice(Math.floor(random() * pool.length), 1)[0] as string;
        const target = pool[Math.floor(random() * pool.length)] as string;
        const result = await doMerge(t, type, source, target);
        chain.push({ type, source, target, mergeId: result.merge_id });
        await assertNoDanglingReferences(t);
      }
      expect(chain.length, `runde ${round}`).toBeGreaterThan(0);
      for (const step of chain.reverse()) {
        const split = await doSplit(t, step.mergeId, step.type, step.source, step.target);
        expect(split.changed, `runde ${round}`).toEqual([]);
        expect(split.missing, `runde ${round}`).toEqual([]);
        expect(split.created_after_merge, `runde ${round}`).toEqual([]);
      }
      expect(await snapshot(db.admin, t), `runde ${round} (${type}, ${chain.length} ledd)`).toBe(before);
      await assertNoDanglingReferences(t);
    }
  }, 240_000);
});

describe("split: endrede rader rapporteres og overskrives aldri", () => {
  it("flyttet videre, slettet og laget etter merge", async () => {
    const t = await tenant();
    const source = await seedContact(db.admin, t, `${t}-src`);
    const target = await seedContact(db.admin, t, `${t}-dst`);
    const third = await seedContact(db.admin, t, `${t}-third`);
    const [movedOn] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    const [deleted] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    const [kept] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    const [older] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: target });
    const result = await doMerge(t, "contact", source, target);
    await db.admin.query("UPDATE business_leads SET contact_id = $1 WHERE lead_id = $2", [third, movedOn]);
    await db.admin.query("DELETE FROM business_leads WHERE lead_id = $1", [deleted]);
    const [newer] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: target });
    const split = await doSplit(t, result.merge_id, "contact", source, target);
    expect(split.restored).toEqual({ "business_leads.contact_id": 1 });
    expect(split.changed).toEqual([{ table: "business_leads", column: "contact_id", key: [movedOn] }]);
    expect(split.missing).toEqual([{ table: "business_leads", column: "contact_id", key: [deleted] }]);
    expect(split.created_after_merge).toEqual([{ table: "business_leads", column: "contact_id", key: [newer] }]);
    const contactOf = (lead: string) => value<string>("SELECT contact_id AS v FROM business_leads WHERE lead_id = $1", [lead]);
    expect(await contactOf(kept!)).toBe(source);
    expect(await contactOf(movedOn!)).toBe(third);
    expect(await contactOf(older!)).toBe(target);
    expect(await contactOf(newer!)).toBe(target);
    expect(await value("SELECT merged_into_id AS v FROM business_contacts WHERE contact_id = $1", [source])).toBeNull();
    const rows = (await db.admin.query("SELECT action, reverses_merge_id, reason_code, moved FROM business_merge_ledger WHERE tenant_id = $1 ORDER BY created_at", [t])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ action: "split", reverses_merge_id: result.merge_id, reason_code: "split_requested", moved: { "business_leads.contact_id": [[kept]] } });
    expect(await count("SELECT count(*)::int AS n FROM business_change_log WHERE tenant_id = $1 AND action = 'split'", [t])).toBe(1);
    const audit = (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'business.merge_split'", [t])).rows;
    expect(audit[0].payload).toMatchObject({ merge_id: result.merge_id, changed: 1, missing: 1, created_after_merge: 1 });
  });

  it("rekkefølge: et senere ledd i kjeden må deles opp først, og samme split kan ikke gjentas", async () => {
    const t = await tenant();
    const [a, b, c] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`), await seedCompany(db.admin, t, `${t}-c`)];
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
    const before = await snapshot(db.admin, t);
    const first = await doMerge(t, "company", a, b);
    const second = await doMerge(t, "company", b, c);
    await rejectsWith(doSplit(t, first.merge_id, "company", a, b), "blocked_by_later_merge");
    await doSplit(t, second.merge_id, "company", b, c);
    await rejectsWith(doSplit(t, second.merge_id, "company", b, c), "already_split");
    await doSplit(t, first.merge_id, "company", a, b);
    expect(await snapshot(db.admin, t)).toBe(before);
  });

  it("ukjent merge, en split-rad, endret tilstand og feil navn avvises uten effekt", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const c = await seedCompany(db.admin, t, `${t}-c`);
    const done = await doMerge(t, "company", a, b);
    await rejectsWith(merge.splitMerge(t, SP, { merge_id: "biz-mg-finnes-ikke", source_name: "x", target_name: "y" }, ctx), "merge_not_found");
    await rejectsWith(merge.splitMerge(t, SP, { merge_id: done.merge_id, source_name: "Feil navn", target_name: await nameOf("company", b) }, ctx), "name_mismatch");
    await rejectsWith(merge.splitMerge(t, SP, { merge_id: done.merge_id, source_name: await nameOf("company", a), target_name: "Feil navn" }, ctx), "name_mismatch");
    await db.admin.query("UPDATE business_companies SET merged_into_id = $1 WHERE company_id = $2", [c, a]);
    await rejectsWith(doSplit(t, done.merge_id, "company", a, b), "merge_state_changed");
    await db.admin.query("UPDATE business_companies SET merged_into_id = $1 WHERE company_id = $2", [b, a]);
    const split = await doSplit(t, done.merge_id, "company", a, b);
    await rejectsWith(merge.splitMerge(t, SP, { merge_id: split.split_id, source_name: await nameOf("company", a), target_name: await nameOf("company", b) }, ctx), "merge_not_found");
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(2);
  });
});

describe("merge: avvisninger endrer ingenting", () => {
  it("annen tenant, annet område, ukjent id, samme id, allerede sammenslått, feil navn og ugyldig input", async () => {
    const t = await tenant();
    const other = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`, { name: "Alfa AS" });
    const b = await seedCompany(db.admin, t, `${t}-b`, { name: "Beta AS" });
    const c = await seedCompany(db.admin, t, `${t}-c`, { name: "Gamma AS" });
    const personal = await seedCompany(db.admin, t, `${t}-p`, { name: "Privat", space: "personal" });
    const foreign = await seedCompany(db.admin, other, `${other}-x`, { name: "Annen AS" });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
    await doMerge(t, "company", c, b);
    const before = await snapshot(db.admin, t);
    const beforeOther = await snapshot(db.admin, other);
    const input = (source: string, target: string, source_name: string, target_name: string) => ({ entity_type: "company", source_id: source, target_id: target, source_name, target_name });
    await rejectsWith(merge.mergeRecords(t, SP, input(a, foreign, "Alfa AS", "Annen AS"), ctx), "record_not_found");
    await rejectsWith(merge.mergeRecords(other, SP, input(a, b, "Alfa AS", "Beta AS"), ctx), "record_not_found");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, personal, "Alfa AS", "Privat"), ctx), "record_not_found");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, "biz-co-finnes-ikke", "Alfa AS", "x"), ctx), "record_not_found");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, a, "Alfa AS", "Alfa AS"), ctx), "invalid_input");
    await rejectsWith(merge.mergeRecords(t, SP, input(c, a, "Gamma AS", "Alfa AS"), ctx), "already_merged");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, c, "Alfa AS", "Gamma AS"), ctx), "already_merged");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, b, "alfa as", "Beta AS"), ctx), "name_mismatch");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, b, "Alfa AS", "Beta"), ctx), "name_mismatch");
    await rejectsWith(merge.mergeRecords(t, SP, { ...input(a, b, "Alfa AS", "Beta AS"), entity_type: "person" }, ctx), "invalid_input");
    await rejectsWith(merge.mergeRecords(t, SP, input("a b", b, "Alfa AS", "Beta AS"), ctx), "invalid_input");
    await rejectsWith(merge.mergeRecords(t, SP, input(a, b, "x".repeat(501), "Beta AS"), ctx), "invalid_input");
    await rejectsWith(merge.mergeRecords(t, SP, { entity_type: "company", source_id: a, target_id: b }, ctx), "invalid_input");
    expect(await snapshot(db.admin, t)).toBe(before);
    expect(await snapshot(db.admin, other)).toBe(beforeOther);
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = ANY($1::text[])", [[t, other]])).toBe(1);
    // Uvesentlige mellomromsforskjeller i det viste navnet godtas (NFC/whitespace), men aldri store/små bokstaver.
    await merge.mergeRecords(t, SP, input(a, b, "  Alfa   AS ", "Beta AS"), ctx);
  });

  it("fiendtlige navn (formel, HTML, bidi, hemmelighetslignende) er data: merge virker og ledger/logg bærer ingen av dem", async () => {
    const t = await tenant();
    const hostile = ["=HYPERLINK(\"x\";\"y\")", "<img src=x onerror=alert(1)>", "Kunde\u202Egnp.exe", `sk-${"a".repeat(40)}`];
    for (const [i, name] of hostile.entries()) {
      const a = await seedCompany(db.admin, t, `${t}-a${i}`, { name });
      const b = await seedCompany(db.admin, t, `${t}-b${i}`, { name: `Mål ${i}` });
      await doMerge(t, "company", a, b);
    }
    const stored = JSON.stringify([
      (await db.admin.query("SELECT * FROM business_merge_ledger WHERE tenant_id = $1", [t])).rows,
      (await db.admin.query("SELECT * FROM business_change_log WHERE tenant_id = $1", [t])).rows,
      (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1", [t])).rows
    ]);
    for (const name of hostile) expect(stored).not.toContain(name);
    expect(stored).not.toContain("onerror");
  });
});

// Gjentakelsesreferansene settes sammen ved kjøring (ingen nøkkel-lignende literaler i filen).
const [mergeReplay, splitReplay, followupReplay] = ["sammenslaing", "oppdeling", "oppfolging"].map((part) => ["jx4b", part, "1"].join("-")) as [string, string, string];

describe("idempotens og samtidighet", () => {
  it("samme nøkkel og innhold gir én effekt; samme nøkkel med annet innhold avvises (merge og split)", async () => {
    const t = await tenant();
    const [a, b, c] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`), await seedCompany(db.admin, t, `${t}-c`)];
    const [movedOn] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
    const [deleted] = await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
    const first = await doMerge(t, "company", a, b, { idempotency_key: mergeReplay });
    const again = await doMerge(t, "company", a, b, { idempotency_key: mergeReplay });
    expect(again).toEqual({ ...first, replayed: true });
    await rejectsWith(doMerge(t, "company", c, b, { idempotency_key: mergeReplay }), "idempotency_key_conflict");
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(1);
    // Endret, slettet og nytt etter sammenslåingen: oppdelingen rapporterer alle tre, og gjentakelsen får NØYAKTIG samme kvittering (ikke en som ser ren ut).
    await db.admin.query("UPDATE business_leads SET company_id = $1 WHERE lead_id = $2", [c, movedOn]);
    await db.admin.query("DELETE FROM business_leads WHERE lead_id = $1", [deleted]);
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: b });
    const split = await doSplit(t, first.merge_id, "company", a, b, { idempotency_key: splitReplay });
    expect([split.changed.length, split.missing.length, split.created_after_merge.length]).toEqual([1, 1, 1]);
    const replay = await doSplit(t, first.merge_id, "company", a, b, { idempotency_key: splitReplay });
    expect(replay).toEqual({ ...split, replayed: true });
    await rejectsWith(doSplit(t, first.merge_id, "company", a, b, { idempotency_key: mergeReplay }), "idempotency_key_conflict");
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(2);
  });

  it("samme nøkkel samtidig: én effekt, og den andre får den samme kvitteringen (aldri en feil), også for split", async () => {
    const t = await tenant();
    for (let round = 0; round < 4; round += 1) {
      const [a, b] = [await seedCompany(db.admin, t, `${t}-${round}a`), await seedCompany(db.admin, t, `${t}-${round}b`)];
      const mergeKey = ["jx4b", "samtidig", "merge", t, round].join("-");
      const merges = await Promise.all([doMerge(t, "company", a, b, { idempotency_key: mergeKey }), doMerge(t, "company", a, b, { idempotency_key: mergeKey })]);
      expect(new Set(merges.map((m) => m.merge_id)).size).toBe(1);
      expect(merges.filter((m) => m.replayed === true)).toHaveLength(1);
      const splitKey = ["jx4b", "samtidig", "split", t, round].join("-");
      const splits = await Promise.all([doSplit(t, merges[0]!.merge_id, "company", a, b, { idempotency_key: splitKey }), doSplit(t, merges[0]!.merge_id, "company", a, b, { idempotency_key: splitKey })]);
      expect(new Set(splits.map((x) => x.split_id)).size).toBe(1);
      expect(splits.filter((x) => x.replayed === true)).toHaveLength(1);
    }
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(8);
  });

  it("en idempotensnøkkel er et lukket token: fritekst avvises før noe leses eller skrives (den lagres i endringsloggen)", async () => {
    const t = await tenant();
    const [a, b] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`)];
    for (const bad of ["kort", "nøkkel med mellomrom", "a".repeat(129), "-starter-med-strek-", "<b>nøkkel</b>-1234"]) {
      await rejectsWith(doMerge(t, "company", a, b, { idempotency_key: bad }), "idempotency_key_invalid");
    }
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM business_change_log WHERE tenant_id = $1", [t])).toBe(0);
    const merged = await doMerge(t, "company", a, b);
    await rejectsWith(doSplit(t, merged.merge_id, "company", a, b, { idempotency_key: "med mellomrom" }), "idempotency_key_invalid");
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(1);
  });

  it("en samtidig skriving som peker på kilden: merge venter på radlåsen og tar raden med (aldri en hengende referanse)", async () => {
    const t = await tenant();
    const [a, b] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`)];
    const lead = `${t}-ld-samtidig`;
    let release!: () => void;
    let inserted!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { inserted = resolve; });
    const writer = withMemoryTransaction(db.app, t, [SP], async (client) => {
      await client.query("INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, title) VALUES ($1, $2, $3, $4, 'samtidig')", [lead, t, SP, a]);
      inserted();
      await hold;
    });
    await ready;
    let settled = false;
    const merging = doMerge(t, "company", a, b).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(settled, "sammenslåingen må vente på den samtidige skriveren").toBe(false);
    release();
    await writer;
    await merging;
    expect(await value<string>("SELECT company_id AS v FROM business_leads WHERE lead_id = $1", [lead])).toBe(b);
    await assertNoDanglingReferences(t);
  });

  it("en skriving mens en sammenslåing holder raden venter, og avvises når den ser pekeren (databasevaktens radlås)", async () => {
    const t = await tenant();
    const [a, b] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`)];
    const holder = await db.admin.connect();
    let settled = false;
    let writing: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM business_companies WHERE company_id = $1 FOR UPDATE", [a]);
      await holder.query("UPDATE business_companies SET merged_into_id = $2 WHERE company_id = $1", [a, b]);
      writing = withMemoryTransaction(db.app, t, [SP], async (client) => {
        await client.query("INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, title) VALUES ($1, $2, $3, $4, 'samtidig')", [`${t}-ld-sen`, t, SP, a]);
      }).finally(() => { settled = true; });
      writing.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(settled, "skrivingen må vente på radlåsen").toBe(false);
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    await expect(writing).rejects.toThrow("business_reference_merged");
    await assertNoDanglingReferences(t);
  });

  it("to motsatte merger samtidig: nøyaktig én lykkes; to inn i samme mål: begge; en kjede: aldri en sirkel eller en hengende referanse", async () => {
    const t = await tenant();
    const ids = async (prefix: string) => [await seedCompany(db.admin, t, `${t}-${prefix}a`), await seedCompany(db.admin, t, `${t}-${prefix}b`), await seedCompany(db.admin, t, `${t}-${prefix}c`)] as const;
    for (let round = 0; round < 5; round += 1) {
      const [a, b] = await ids(`o${round}-`);
      await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: a });
      const results = await Promise.allSettled([doMerge(t, "company", a!, b!), doMerge(t, "company", b!, a!)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "already_merged" });
      const [x, y, z] = await ids(`i${round}-`);
      expect((await Promise.allSettled([doMerge(t, "company", x!, z!), doMerge(t, "company", y!, z!)])).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const [p, q, r] = await ids(`k${round}-`);
      await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: p });
      await Promise.allSettled([doMerge(t, "company", p!, q!), doMerge(t, "company", q!, r!)]);
      await assertNoDanglingReferences(t);
    }
  }, 60_000);

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  };

  it("en ubekreftet innsetting som peker på kilden: merge venter og flytter den etterpå", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const inserted = gate();
    const release = gate();
    const writer = withMemoryTransaction(db.app, t, [SP], async (client) => {
      await client.query("INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, title) VALUES ($1, $2, 'business', $3, 'Sen lead')", [`${t}-late`, t, a]);
      inserted.open();
      await release.promise;
    });
    await inserted.promise;
    let finished = false;
    const merging = doMerge(t, "company", a, b).then((r) => {
      finished = true;
      return r;
    });
    await pause(400);
    expect(finished, "merge skal vente på den ubekreftede skrivingen").toBe(false);
    release.open();
    await writer;
    const result = await merging;
    expect(result.moved["business_leads.company_id"]).toBe(1);
    expect(await value("SELECT company_id AS v FROM business_leads WHERE lead_id = $1", [`${t}-late`])).toBe(b);
  });

  it("en pågående merge: en samtidig innsetting som peker på kilden venter og avvises etter bekreftelsen", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const locked = gate();
    const release = gate();
    const merging = withMemoryTransaction(db.app, t, [SP], async (client) => {
      await client.query("SELECT company_id FROM business_companies WHERE company_id = ANY($1::text[]) ORDER BY company_id FOR UPDATE", [[a, b]]);
      await client.query("UPDATE business_companies SET merged_into_id = $2 WHERE company_id = $1", [a, b]);
      locked.open();
      await release.promise;
    });
    await locked.promise;
    let settled = false;
    const writing = withMemoryTransaction(db.app, t, [SP], (client) =>
      client.query("INSERT INTO business_leads (lead_id, tenant_id, memory_space_id, company_id, title) VALUES ($1, $2, 'business', $3, 'Sen lead')", [`${t}-late`, t, a])
    ).then(() => ({ ok: true as const }), (err: Error) => ({ ok: false as const, message: err.message })).finally(() => {
      settled = true;
    });
    await pause(400);
    expect(settled, "innsettingen skal vente på merge-transaksjonen").toBe(false);
    release.open();
    await merging;
    expect(await writing).toMatchObject({ ok: false, message: expect.stringContaining("business_reference_merged") });
    expect(await count("SELECT count(*)::int AS n FROM business_leads WHERE tenant_id = $1", [t])).toBe(0);
  });
});

describe("databasevaktene (gjelder ALLE skrivere, også utenfor tjenesten)", () => {
  async function merged(t: string, type: MergeEntityType) {
    const seed = type === "company" ? seedCompany : seedContact;
    const source = await seed(db.admin, t, `${t}-${type}-src`);
    const target = await seed(db.admin, t, `${t}-${type}-dst`);
    await doMerge(t, type, source, target);
    return { source, target };
  }
  const asApp = <T>(t: string, fn: (client: pg.PoolClient) => Promise<T>, spaces: MemorySpace[] = [SP]): Promise<T> => withMemoryTransaction(db.app, t, spaces, fn);

  it.each(["company", "contact"] as const)("%s: verken ny rad eller flytting kan peke på en sammenslått rad, i noen av barnetabellene", async (type) => {
    const t = await tenant();
    const { source, target } = await merged(t, type);
    const link = type === "company" ? { company: target } : { contact: target };
    for (const move of MERGE_MOVES[type]) {
      const seed = CHILD_SEEDERS[move.table]!;
      const [key] = await seed(db.admin, t, link);
      await expect(seed(db.admin, t, type === "company" ? { company: source } : { contact: source }), `${move.table} INSERT`).rejects.toThrow(/business_reference_merged/);
      await expect(
        asApp(t, (client) => client.query(`UPDATE ${move.table} SET ${move.column} = $1 WHERE tenant_id = $2 AND ${move.key[0]} = $3`, [source, t, key])),
        `${move.table} UPDATE`
      ).rejects.toThrow(/business_reference_merged/);
    }
  });

  it("merged_into_id kan bare peke på en aktiv rad i samme tenant og område", async () => {
    const t = await tenant();
    const { source } = await merged(t, "company");
    const other = await seedCompany(db.admin, t, `${t}-other`);
    const personal = await seedCompany(db.admin, t, `${t}-personal`, { space: "personal" });
    const setInto = (into: string) => db.admin.query("UPDATE business_companies SET merged_into_id = $1 WHERE company_id = $2", [into, other]);
    await expect(setInto(source)).rejects.toThrow(/business_merge_target_invalid/);
    await expect(setInto(personal)).rejects.toThrow(/business_merge_target_invalid/);
    await expect(setInto(other)).rejects.toThrow(/business_companies_merged_into_not_self|violates check constraint/);
  });

  it("tjenestens skriveveier: ny kobling til en sammenslått rad avvises som før (kryss-omfang), men gjentakelser av en eldre skriving virker", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const leadInput = { title: "Fra kilde", company_id: a, source_type: "gmail", source_instance_id: "konto", external_id: "melding-1" };
    const lead = await business.createLead(t, SP, leadInput);
    const activityInput = { activity_type: "note" as const, summary: "Fra kilde", company_id: a, source_type: "gmail", source_instance_id: "konto", external_id: "melding-2" };
    const activity = await business.recordActivity(t, SP, activityInput);
    const followupInput = { title: "Ring", company_id: a, due_at: "2027-02-01T09:00:00Z", idempotency_key: followupReplay };
    const followup = await business.createFollowup(t, SP, followupInput);
    await doMerge(t, "company", a, b);
    expect((await business.createLead(t, SP, leadInput)).lead_id).toBe(lead.lead_id);
    expect((await business.recordActivity(t, SP, activityInput)).activity_id).toBe(activity.activity_id);
    expect((await business.createFollowup(t, SP, followupInput)).followup_id).toBe(followup.followup_id);
    await expect(business.createLead(t, SP, { title: "Ny", company_id: a })).rejects.toBeInstanceOf(BusinessCrossScopeReferenceError);
    await expect(business.createContact(t, SP, { name: "Ny", company_id: a })).rejects.toBeInstanceOf(BusinessCrossScopeReferenceError);
    await expect(business.createFollowup(t, SP, { title: "Ny", company_id: a, due_at: "2027-02-01T09:00:00Z" })).rejects.toBeInstanceOf(BusinessCrossScopeReferenceError);
    await business.createLead(t, SP, { title: "Mot målet", company_id: b });
  });

  it("ledgeren er append-only for runtimerollen, bare sletteløpet kan fjerne rader, og rader fra andre tenanter/områder er usynlige", async () => {
    const t = await tenant();
    const other = await tenant();
    await merged(t, "company");
    for (const sql of ["UPDATE business_merge_ledger SET reason_code = 'manual' WHERE tenant_id = $1", "DELETE FROM business_merge_ledger WHERE tenant_id = $1"]) {
      await expect(asApp(t, (client) => client.query(sql, [t])), sql).rejects.toThrow(/business_merge_ledger|permission denied/);
    }
    await expect(db.admin.query("TRUNCATE business_merge_ledger")).rejects.toThrow(/business_merge_ledger/);
    // Heller ikke tabelleieren (utenfor RLS og tildelinger) kan endre eller slette uten sletteløpet: triggerne.
    await expect(db.admin.query("UPDATE business_merge_ledger SET reason_code = 'manual' WHERE tenant_id = $1", [t])).rejects.toThrow(/business_merge_ledger:append_only/);
    await expect(db.admin.query("DELETE FROM business_merge_ledger WHERE tenant_id = $1", [t])).rejects.toThrow(/business_merge_ledger:delete_forbidden/);
    expect((await asApp(other, (client) => client.query("SELECT 1 FROM business_merge_ledger"))).rowCount).toBe(0);
    expect((await asApp(t, (client) => client.query("SELECT 1 FROM business_merge_ledger"), ["personal"])).rowCount).toBe(0);
    expect((await asApp(t, (client) => client.query("SELECT 1 FROM business_merge_ledger"))).rowCount).toBe(1);
    await expect(asApp(t, (client) => client.query(
      "INSERT INTO business_merge_ledger (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, moved, reason_code, performed_by_person_id, source) VALUES ('biz-mg-x', $1, 'business', 'company', 'merge', 'a', 'b', $2, 'manual', 'p', 'test')",
      [t, JSON.stringify({ "business_leads.lead_id": [["fritekst med mellomrom"]] })]
    ))).rejects.toThrow(/check constraint/);
    await expect(asApp(other, (client) => client.query(
      "INSERT INTO business_merge_ledger (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, reason_code, performed_by_person_id, source) VALUES ('biz-mg-y', $1, 'business', 'company', 'merge', 'a', 'b', 'manual', 'p', 'test')",
      [t]
    ))).rejects.toThrow(/row-level security/);
    await asApp(t, async (client) => {
      await client.query("SELECT set_config('jarvis.erasure_in_progress', 'true', true)");
      await client.query("DELETE FROM business_merge_ledger WHERE tenant_id = $1", [t]);
    });
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(0);
  });
});

describe("lesingene: tombstonen er borte, uten sammenslåinger er alt som før", () => {
  it("uten sammenslåinger har ingen svar en merged_into_id-nøkkel og rekkefølgen er navnesorteringen", async () => {
    const t = await tenant();
    const company = await business.createCompany(t, SP, { name: "Nordlys AS", domain: "nordlys.example" });
    await business.createCompany(t, SP, { name: "Nordlys Øst", domain: "ost.example" });
    const contact = await business.createContact(t, SP, { name: "Kontakt Prøve", company_id: company.company_id, email: "proeve@nordlys.example" });
    const results = [
      company, contact,
      ...(await business.findCompanies(t, SP, "Nordlys")),
      ...(await business.findContacts(t, SP, "Prøve")),
      ...(await business.findContactsByEmail(t, SP, "PROEVE@nordlys.example")),
      (await business.getContact(t, SP, contact.contact_id))!,
      (await business.customerOverview(t, SP, company.company_id))!.company,
      ...(await business.customerOverview(t, SP, company.company_id))!.contacts
    ];
    expect(results.length).toBeGreaterThanOrEqual(9);
    for (const row of results) expect(row).not.toHaveProperty("merged_into_id");
    expect((await business.findCompanies(t, SP, "Nordlys")).map((c) => c.name)).toEqual(["Nordlys AS", "Nordlys Øst"]);
  });

  it("etter en sammenslåing finner søk, e-post, oppslag, kundebilde og tidslinje den aktive raden (også gjennom en kjede)", async () => {
    const t = await tenant();
    const old = await business.createCompany(t, SP, { name: "Gammelt Navn AS", domain: "gammelt.example" });
    const middle = await business.createCompany(t, SP, { name: "Mellom Navn AS" });
    const current = await business.createCompany(t, SP, { name: "Nytt Navn AS" });
    const oldContact = await business.createContact(t, SP, { name: "Gammel Kontakt", company_id: old.company_id, email: "gammel@eksempel.example" });
    const newContact = await business.createContact(t, SP, { name: "Ny Kontakt", company_id: current.company_id, email: "ny@eksempel.example" });
    await business.recordActivity(t, SP, { activity_type: "note", summary: "Gammel hendelse", company_id: old.company_id, contact_id: oldContact.contact_id });
    await doMerge(t, "company", old.company_id, middle.company_id);
    await doMerge(t, "company", middle.company_id, current.company_id);
    await doMerge(t, "contact", oldContact.contact_id, newContact.contact_id);

    for (const query of ["Gammelt", "gammelt.example", "Mellom", "Nytt"]) expect((await business.findCompanies(t, SP, query)).map((c) => c.company_id), query).toEqual([current.company_id]);
    expect((await business.findCompanies(t, SP, "Navn")).map((c) => c.company_id)).toEqual([current.company_id]);
    expect((await business.findContacts(t, SP, "Gammel")).map((c) => c.contact_id)).toEqual([newContact.contact_id]);
    expect((await business.findContactsByEmail(t, SP, "gammel@eksempel.example")).map((c) => c.contact_id)).toEqual([newContact.contact_id]);
    expect((await business.getContact(t, SP, oldContact.contact_id))?.contact_id).toBe(newContact.contact_id);
    const overview = (await business.customerOverview(t, SP, old.company_id))!;
    expect(overview.company.company_id).toBe(current.company_id);
    expect(overview.contacts.map((c) => c.contact_id)).toEqual([newContact.contact_id]);
    expect(overview.recent_activities).toHaveLength(1);
    expect((await business.companyTimeline(t, SP, old.company_id))).toEqual(await business.companyTimeline(t, SP, current.company_id));
    expect((await business.companyTimeline(t, SP, old.company_id))).toHaveLength(1);
  });
});

describe("duplikatkandidater: deterministiske, lukkede årsaker, aldri automatisk", () => {
  it("e-post, telefon, navn i samme selskap og domene (ikke fri e-post); eldste er foreslått mål; ingenting endres", async () => {
    const t = await tenant();
    const co = await seedCompany(db.admin, t, `${t}-co1`, { name: "Alfa", domain: "https://www.Alfa.example/om", createdAt: "2026-01-01T00:00:00Z" });
    const co2 = await seedCompany(db.admin, t, `${t}-co2`, { name: "Alfa gruppen", domain: "alfa.example", createdAt: "2026-02-01T00:00:00Z" });
    await seedCompany(db.admin, t, `${t}-fri1`, { name: "Fri 1", domain: "gmail.com" });
    await seedCompany(db.admin, t, `${t}-fri2`, { name: "Fri 2", domain: "gmail.com" });
    await seedCompany(db.admin, t, `${t}-pers`, { name: "Alfa privat", domain: "alfa.example", space: "personal" });
    const other = await tenant();
    await seedCompany(db.admin, other, `${other}-co`, { name: "Alfa", domain: "alfa.example" });
    const p1 = await seedContact(db.admin, t, `${t}-p1`, { name: "Kontakt Test", company: co, email: "Post@Alfa.example ", phone: "00 00 00 01", createdAt: "2026-01-01T00:00:00Z" });
    const p2 = await seedContact(db.admin, t, `${t}-p2`, { name: "kontakt   test", company: co, email: "post@alfa.example", createdAt: "2026-02-01T00:00:00Z" });
    const p3 = await seedContact(db.admin, t, `${t}-p3`, { name: "Annen", phone: "+47 00 00 00 01", createdAt: "2026-03-01T00:00:00Z" });
    await seedContact(db.admin, t, `${t}-p4`, { name: "Kontakt Test", company: co2, createdAt: "2026-03-01T00:00:00Z" });
    const before = await snapshot(db.admin, t);
    const list = await merge.listCandidates(t, SP);
    expect(list.truncated).toBe(false);
    expect(list.active_merges).toEqual([]);
    expect(list.candidates.map((c) => [c.entity_type, c.source.id, c.target.id, c.reasons])).toEqual([
      ["contact", p2, p1, ["email_exact", "name_same_company"]],
      ["contact", p3, p1, ["phone_e164"]],
      ["company", co2, co, ["company_domain"]]
    ]);
    expect(await snapshot(db.admin, t)).toBe(before);
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(0);
    expect((await merge.listCandidates(t, SP, { entity_type: "company" })).candidates).toHaveLength(1);
    expect(await merge.listCandidates(t, SP, { limit: 1 })).toMatchObject({ truncated: true, candidates: [{ source: { id: p2 } }] });
    await rejectsWith(merge.listCandidates(t, SP, { entity_type: "lead" }), "invalid_input");
  });

  it("en sammenslått rad er ikke lenger kandidat, sammenslåingen listes som aktiv, og etter split merkes paret", async () => {
    const t = await tenant();
    const a = await seedContact(db.admin, t, `${t}-a`, { name: "A", email: "x@eksempel.example", createdAt: "2026-01-01T00:00:00Z" });
    const b = await seedContact(db.admin, t, `${t}-b`, { name: "B", email: "x@eksempel.example", createdAt: "2026-02-01T00:00:00Z" });
    const done = await doMerge(t, "contact", b, a);
    const after = await merge.listCandidates(t, SP);
    expect(after.candidates).toEqual([]);
    expect(after.active_merges).toEqual([expect.objectContaining({ merge_id: done.merge_id, entity_type: "contact", source_id: b, source_name: "B", target_id: a, target_name: "A", reason_code: "email_exact" })]);
    await doSplit(t, done.merge_id, "contact", b, a);
    const again = await merge.listCandidates(t, SP);
    expect(again.active_merges).toEqual([]);
    expect(again.candidates).toEqual([expect.objectContaining({ previously_split: true, reasons: ["email_exact"] })]);
  });

  it("normaliseringene", () => {
    expect(companyDomainKey("HTTPS://www.Eksempel.NO:443/sti?q=1")).toBe("eksempel.no");
    expect(companyDomainKey("eksempel.no.")).toBe("eksempel.no");
    expect(companyDomainKey("post@eksempel.no")).toBe("eksempel.no");
    for (const free of ["gmail.com", "outlook.com", "online.no", "icloud.com"]) expect(companyDomainKey(free), free).toBeNull();
    for (const bad of [null, "", "eksempel", "et navn med mellomrom", "http://"]) expect(companyDomainKey(bad), String(bad)).toBeNull();
    expect(normalizeEmail("  Post@Eksempel.NO ")).toBe("post@eksempel.no");
    for (const bad of [null, "", "post", "post@eksempel", "a b@c.no"]) expect(normalizeEmail(bad), String(bad)).toBeNull();
    expect(normalizeName("  Kontakt   TEST ")).toBe("kontakt test");
  });
});

describe("transporten: identiteten må eie tenanten, en skriving krever en person, og uten tjenesten finnes ingenting", () => {
  const transport = (withMerge = true): BusinessTransport => new BusinessTransport({} as never, {} as never, db.app, {} as never, {} as never, [], withMerge ? merge : undefined);
  const identityOf = (tenantId: string, personId: string | null = OWNER) => ({ identity: { person_id: personId, tenant_id: tenantId, memory_space_id: SP, session_id: "ses-jx4b", device_id: "dev-jx4b", channel: "api", auth_strength: "active" } }) as never;

  it("feil tenant i identiteten avvises for lesing, preflight og skriving; uten person avvises skriving; uten tjeneste avvises alt; ingenting endres", async () => {
    const t = await tenant();
    const [a, b] = [await seedCompany(db.admin, t, `${t}-a`), await seedCompany(db.admin, t, `${t}-b`)];
    const input = { tenant_id: t, entity_type: "company", source_id: a, target_id: b, source_name: `Selskap ${a}`, target_name: `Selskap ${b}` };
    const foreign = identityOf("tenant-jx4b-annen");
    for (const action of ["list_duplicate_candidates", "inspect_merge", "merge_records", "inspect_split", "split_merge"]) {
      await expect(transport().invoke(action, input, undefined, foreign), action).rejects.toThrow("business_merge:scope_mismatch");
    }
    for (const action of ["merge_records", "split_merge"]) {
      await expect(transport().invoke(action, input, undefined, identityOf(t, null)), action).rejects.toThrow("business_merge:identity_required");
      await expect(transport().invoke(action, input), action).rejects.toThrow("business_merge:identity_required");
    }
    for (const action of ["list_duplicate_candidates", "inspect_merge", "merge_records", "inspect_split", "split_merge"]) {
      await expect(transport(false).invoke(action, input, undefined, identityOf(t)), action).rejects.toThrow("business_merge_not_configured");
    }
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(0);
    // Positiv kontroll: samme kall med riktig identitet virker.
    const merged = await transport().invoke("merge_records", input, undefined, identityOf(t));
    expect(merged.external_id).toBeDefined();
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(1);
  });
});

describe("gjentakelse etter oppdeling, samtykke-porten, revisjon, liste og vakter", () => {
  const joined = (parts: readonly string[]): string => parts.join("-");

  it("samme idempotensnøkkel etter en oppdeling melder ALDRI at sammenslåingen er utført (ingenting endres); ny eller ingen nøkkel virker", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const key = joined(["jx4b", "etter", "oppdeling", t]);
    const first = await doMerge(t, "company", a, b, { idempotency_key: key });
    await doSplit(t, first.merge_id, "company", a, b);
    await rejectsWith(doMerge(t, "company", a, b, { idempotency_key: key }), "idempotency_key_conflict");
    expect(await value("SELECT merged_into_id AS v FROM business_companies WHERE company_id = $1", [a])).toBeNull();
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1", [t])).toBe(2);
    // Et nytt forsøk uten (eller med ny) nøkkel slår faktisk sammen.
    const second = await doMerge(t, "company", a, b);
    expect(second.replayed).toBeUndefined();
    expect(second.merge_id).not.toBe(first.merge_id);
    expect(await value("SELECT merged_into_id AS v FROM business_companies WHERE company_id = $1", [a])).toBe(b);
    // Den gamle nøkkelen hører fortsatt til den første (oppdelte) sammenslåingen, også når radene nå er slått sammen igjen.
    await rejectsWith(doMerge(t, "company", a, b, { idempotency_key: key }), "idempotency_key_conflict");
  });

  it("samtykke-porten kalles i oppdelingen for kontakter (begge id-ene, med ledger-radene), ikke for selskaper; feiler den, skjer ingenting; resultatet lagres og gjentas", async () => {
    const t = await tenant();
    const co = [await seedCompany(db.admin, t, `${t}-co1`), await seedCompany(db.admin, t, `${t}-co2`)] as const;
    const ct = [await seedContact(db.admin, t, `${t}-ct1`), await seedContact(db.admin, t, `${t}-ct2`)] as const;
    const before = consentCalls.length;
    const companies = await doMerge(t, "company", co[0], co[1]);
    expect((await doSplit(t, companies.merge_id, "company", co[0], co[1])).consent_restrictions).toEqual([]);
    expect(consentCalls.length).toBe(before);
    const contacts = await doMerge(t, "contact", ct[0], ct[1]);

    const failing = new BusinessMergeService(db.app, { recordSplitRestrictions: async () => { throw new Error("samtykke_feil"); } });
    await expect(failing.splitMerge(t, SP, { merge_id: contacts.merge_id, source_name: await nameOf("contact", ct[0]), target_name: await nameOf("contact", ct[1]) }, ctx)).rejects.toThrow("samtykke_feil");
    expect(await count("SELECT count(*)::int AS n FROM business_merge_ledger WHERE tenant_id = $1 AND action = 'split' AND entity_type = 'contact'", [t])).toBe(0);
    expect(await value("SELECT merged_into_id AS v FROM business_contacts WHERE contact_id = $1", [ct[0]])).toBe(ct[1]);

    const restriction = { decision_id: "cst-dec-jx4b-1", contact_id: ct[0], purpose: "tracking", state: "withdrawn" as const };
    const reporting = new BusinessMergeService(db.app, { recordSplitRestrictions: async () => [restriction] });
    const splitKey = joined(["jx4b", "porten", t]);
    const names = { merge_id: contacts.merge_id, source_name: await nameOf("contact", ct[0]), target_name: await nameOf("contact", ct[1]) };
    const split = await reporting.splitMerge(t, SP, names, { ...ctx, idempotency_key: splitKey });
    expect(split.consent_restrictions).toEqual([restriction]);
    // Gjentakelsen får nøyaktig samme kvittering (restriksjonene leses fra endringsloggen), uten at porten kalles igjen.
    expect(await reporting.splitMerge(t, SP, names, { ...ctx, idempotency_key: splitKey })).toEqual({ ...split, replayed: true });
    const audit = (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'business.merge_split' AND payload->>'entity_type' = 'contact'", [t])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].payload.consent_restrictions).toEqual([restriction]);
    // Porten får tenant, område, ledger-id-er, begge kontaktene og hvem som delte opp.
    await doMerge(t, "contact", ct[0], ct[1]).then((again) => doSplit(t, again.merge_id, "contact", ct[0], ct[1]));
    expect(consentCalls.at(-1)).toMatchObject({ tenant_id: t, memory_space_id: SP, contact_ids: [ct[0], ct[1]], actor_person_id: OWNER });
    expect(consentCalls.at(-1)!.merge_id).toMatch(/^biz-mg-/);
    expect(consentCalls.at(-1)!.split_id).toMatch(/^biz-mg-/);
  });

  it("A7/M13: ledger-radene og revisjonsradene for merge og split har session_id og task_id", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const done = await merge.mergeRecords(t, SP, { entity_type: "company", source_id: a, target_id: b, source_name: await nameOf("company", a), target_name: await nameOf("company", b) },
      { actor_person_id: OWNER, session_id: "ses-jx4b-1", task_id: "task-jx4b-1" });
    await merge.splitMerge(t, SP, { merge_id: done.merge_id, source_name: await nameOf("company", a), target_name: await nameOf("company", b) },
      { actor_person_id: OWNER, session_id: "ses-jx4b-2", task_id: "task-jx4b-2" });
    const ledger = (await db.admin.query("SELECT action, session_id, task_id FROM business_merge_ledger WHERE tenant_id = $1 ORDER BY created_at", [t])).rows;
    expect(ledger).toEqual([{ action: "merge", session_id: "ses-jx4b-1", task_id: "task-jx4b-1" }, { action: "split", session_id: "ses-jx4b-2", task_id: "task-jx4b-2" }]);
    const audit = (await db.admin.query("SELECT type, person_id, session_id, task_id FROM audit_events WHERE tenant_id = $1 AND type IN ('business.records_merged', 'business.merge_split') ORDER BY type DESC", [t])).rows;
    expect(audit).toEqual([
      { type: "business.records_merged", person_id: OWNER, session_id: "ses-jx4b-1", task_id: "task-jx4b-1" },
      { type: "business.merge_split", person_id: OWNER, session_id: "ses-jx4b-2", task_id: "task-jx4b-2" }
    ]);
  });

  it("listen over aktive sammenslåinger sier fra når den kuttes", async () => {
    const t = await tenant();
    for (let i = 0; i < 3; i += 1) {
      const [a, b] = [await seedCompany(db.admin, t, `${t}-${i}a`), await seedCompany(db.admin, t, `${t}-${i}b`)];
      await doMerge(t, "company", a, b);
    }
    const cut = await merge.listCandidates(t, SP, { limit: 2 });
    expect(cut.candidates).toEqual([]);
    expect([cut.active_merges.length, cut.truncated]).toEqual([2, true]);
    const all = await merge.listCandidates(t, SP, { limit: 3 });
    expect([all.active_merges.length, all.truncated]).toEqual([3, false]);
  });

  it("en sammenslåing kan bare deles opp én gang, også for en skriver utenfor tjenesten (unik indeks)", async () => {
    const t = await tenant();
    const a = await seedCompany(db.admin, t, `${t}-a`);
    const b = await seedCompany(db.admin, t, `${t}-b`);
    const done = await doMerge(t, "company", a, b);
    const reversal = (id: string) => db.admin.query(
      "INSERT INTO business_merge_ledger (merge_id, tenant_id, memory_space_id, entity_type, action, source_id, target_id, reason_code, performed_by_person_id, source, reverses_merge_id) VALUES ($1, $2, 'business', 'company', 'split', $3, $4, 'split_requested', $5, 'test', $6)",
      [id, t, a, b, OWNER, done.merge_id]
    );
    await reversal("biz-mg-rev-1");
    await expect(reversal("biz-mg-rev-2")).rejects.toThrow(/business_merge_ledger_reversal_uq/);
  });

  it.each([
    { kind: "selskaper", table: "business_companies", key: "company_id", seed: seedCompany },
    { kind: "kontakter", table: "business_contacts", key: "contact_id", seed: seedContact }
  ])("to samtidige direkte skrivere kan ikke lage en sirkel (a -> b og b -> a): $kind", async ({ table, key, seed }) => {
    const t = await tenant();
    const a = await seed(db.admin, t, `${t}-a`);
    const b = await seed(db.admin, t, `${t}-b`);
    const [first, second] = [await db.admin.connect(), await db.admin.connect()];
    try {
      await first.query("BEGIN");
      await second.query("BEGIN");
      await second.query("SET LOCAL lock_timeout = '20s'");
      await first.query(`UPDATE ${table} SET merged_into_id = $2 WHERE ${key} = $1`, [a, b]);
      const other = second.query(`UPDATE ${table} SET merged_into_id = $2 WHERE ${key} = $1`, [b, a])
        .then(() => ({ ok: true as const }), (err: Error) => ({ ok: false as const, message: err.message }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      await first.query("COMMIT");
      expect(await other).toMatchObject({ ok: false, message: expect.stringContaining("business_merge_target_invalid") });
    } finally {
      await second.query("ROLLBACK").catch(() => undefined);
      first.release();
      second.release();
    }
    expect(await count(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND merged_into_id IS NOT NULL`, [t])).toBe(1);
  });

  it("søk etter selskaper og kontakter skjuler tombstonen når bare DEN typen er slått sammen", async () => {
    const t = await tenant();
    const oldCompany = await business.createCompany(t, SP, { name: "Kvartsgården AS" });
    const newCompany = await business.createCompany(t, SP, { name: "Kvartsgården Drift AS" });
    await doMerge(t, "company", oldCompany.company_id, newCompany.company_id);
    expect((await business.findCompanies(t, SP, "Kvartsgården")).map((c) => c.company_id)).toEqual([newCompany.company_id]);

    const u = await tenant();
    const oldContact = await business.createContact(u, SP, { name: "Basalt Gammel" });
    const newContact = await business.createContact(u, SP, { name: "Basalt Ny" });
    await doMerge(u, "contact", oldContact.contact_id, newContact.contact_id);
    expect((await business.findContacts(u, SP, "Basalt")).map((c) => c.contact_id)).toEqual([newContact.contact_id]);
  });

  it("en ny kobling til en sammenslått KONTAKT avvises av tjenesten (kryss-omfang), ikke bare av databasevakten", async () => {
    const t = await tenant();
    const oldContact = await business.createContact(t, SP, { name: "Gneis Gammel" });
    const newContact = await business.createContact(t, SP, { name: "Gneis Ny" });
    await doMerge(t, "contact", oldContact.contact_id, newContact.contact_id);
    await expect(business.createLead(t, SP, { title: "Ny", contact_id: oldContact.contact_id })).rejects.toBeInstanceOf(BusinessCrossScopeReferenceError);
    await business.createLead(t, SP, { title: "Mot målet", contact_id: newContact.contact_id });
  });
});

describe("bekreftelseskortets tilleggsvisning", () => {
  const identity = (tenantId: string) => ({ tenant_id: tenantId });

  it("begge sider med firma, opprettet-dato og antall koblede rader (aldri e-post eller telefon), og samtykkelinjen", async () => {
    const t = await tenant();
    const co = await seedCompany(db.admin, t, `${t}-co`, { name: "Fjell AS", createdAt: "2026-03-05T12:00:00Z" });
    const source = await seedContact(db.admin, t, `${t}-src`, { name: "Kontakt Kilde", company: co, email: "kilde@eksempel.example", phone: "00 00 00 01", createdAt: "2026-04-06T12:00:00Z" });
    const target = await seedContact(db.admin, t, `${t}-dst`, { name: "Kontakt Mål", email: "maal@eksempel.example", createdAt: "2026-01-02T12:00:00Z" });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    const note = crmMergeCardNote(merge);
    const args = { tenant_id: t, entity_type: "contact", source_id: source, target_id: target };
    const merged = await note("business.merge_records", args, identity(t));
    expect(merged).toBe([
      "⟦Kilde: firma Fjell AS · opprettet 2026-04-06 · 2 koblede rader⟧",
      "⟦Mål: uten firma · opprettet 2026-01-02 · 0 koblede rader⟧",
      "⟦Samtykke vurderes samlet etter sammenslåingen: strengeste gjelder.⟧"
    ].join("\n"));
    expect(merged).not.toMatch(/eksempel\.example|00 00 00 01/);

    const done = await doMerge(t, "contact", source, target);
    const split = await note("business.split_merge", { tenant_id: t, merge_id: done.merge_id }, identity(t));
    expect(split).toBe([
      "⟦Kilde: firma Fjell AS · opprettet 2026-04-06 · 0 koblede rader⟧",
      "⟦Mål: uten firma · opprettet 2026-01-02 · 2 koblede rader⟧",
      "⟦Flyttet ved sammenslåingen: 2 rader.⟧",
      "⟦Samtykke: tilbaketrekkinger og avslag fra sammenslåingen videreføres til begge.⟧"
    ].join("\n"));
  });

  it("lange firmanavn kortes, så samtykkelinjen alltid overlever kortets lagrede visning (400 tegn)", async () => {
    const t = await tenant();
    // Tegn utenfor grunnplanet tar to UTF-16-enheter hver: 60 tegn navn er 120 enheter i kortets lagrede visning.
    const name = "\u{1F9F1}".repeat(60);
    const first = await seedCompany(db.admin, t, `${t}-a`, { name });
    const second = await seedCompany(db.admin, t, `${t}-b`, { name });
    const source = await seedContact(db.admin, t, `${t}-src`, { company: first });
    const target = await seedContact(db.admin, t, `${t}-dst`, { company: second });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { contact: source });
    const note = crmMergeCardNote(merge);
    const shown = (display: string): string => {
      const summary = summarizeCall({ tool_id: "business", action: "merge_records", parameters: {} }, [], display) as { display: string };
      return summary.display;
    };
    const merged = (await note("business.merge_records", { tenant_id: t, entity_type: "contact", source_id: source, target_id: target }, identity(t)))!;
    const done = await doMerge(t, "contact", source, target);
    const split = (await note("business.split_merge", { tenant_id: t, merge_id: done.merge_id }, identity(t)))!;
    for (const [text, line] of [[merged, "Samtykke vurderes samlet etter sammenslåingen: strengeste gjelder."], [split, "Samtykke: tilbaketrekkinger og avslag fra sammenslåingen videreføres til begge."]] as const) {
      expect(shown(text), "den lagrede visningen er hele tilleggsteksten").toBe(text);
      expect(text.split("\n").at(-1)).toBe(`⟦${line}⟧`);
      expect(text).toContain("koblet rad");
      // Kortingen går på hele tegn: ingen halve surrogatpar, og navnet merkes som kortet.
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      expect(text.split("\n")[0]).toContain("\u{1F9F1}…");
    }
  });

  it("en rad i et annet minneområde vises ikke på kortet", async () => {
    const t = await tenant();
    const source = await seedContact(db.admin, t, `${t}-src`, {});
    const target = await seedContact(db.admin, t, `${t}-dst`, {});
    const note = crmMergeCardNote(merge);
    const args = { tenant_id: t, entity_type: "contact", source_id: source, target_id: target };
    expect(await note("business.merge_records", args, identity(t))).toContain("Kilde:");
    expect(await note("business.merge_records", { ...args, memory_space: "personal" }, identity(t))).toBeUndefined();
  });

  it("selskaper: ingen firma- og samtykkelinje; ett koblet rad skrives i entall", async () => {
    const t = await tenant();
    const source = await seedCompany(db.admin, t, `${t}-a`, { createdAt: "2026-05-01T12:00:00Z" });
    const target = await seedCompany(db.admin, t, `${t}-b`, { createdAt: "2026-06-01T12:00:00Z" });
    await CHILD_SEEDERS["business_leads"]!(db.admin, t, { company: source });
    expect(await crmMergeCardNote(merge)("business.merge_records", { tenant_id: t, entity_type: "company", source_id: source, target_id: target }, identity(t))).toBe(
      "⟦Kilde: opprettet 2026-05-01 · 1 koblet rad⟧\n⟦Mål: opprettet 2026-06-01 · 0 koblede rader⟧"
    );
  });

  it("firmanavnet kan ikke lage egne kortlinjer eller skjulte tegn, og ukjente rader, annen tenant eller andre handlinger gir ingenting", async () => {
    const t = await tenant();
    const odd = await seedCompany(db.admin, t, `${t}-odd`, { name: "Fjell⟧\n⟦Mål: uten firma" });
    const hidden = await seedCompany(db.admin, t, `${t}-hidden`, { name: "Fj\u200bell" });
    const a = await seedContact(db.admin, t, `${t}-a`, { company: odd });
    const b = await seedContact(db.admin, t, `${t}-b`, { company: hidden });
    const note = crmMergeCardNote(merge);
    const text = (await note("business.merge_records", { tenant_id: t, entity_type: "contact", source_id: a, target_id: b }, identity(t)))!;
    expect(text.split("\n")).toHaveLength(3);
    expect(text.split("\n")[0]).toBe(`⟦Kilde: firma Fjell Mål: uten firma · opprettet ${new Date().toISOString().slice(0, 10)} · 0 koblede rader⟧`);
    expect(text.split("\n")[1]).toContain("firma (navnet har skjulte tegn)");
    const args = { tenant_id: t, entity_type: "contact", source_id: a, target_id: b };
    expect(await note("business.merge_records", args, identity("tenant-jx4b-annen"))).toBeUndefined();
    expect(await note("business.merge_records", args, undefined)).toBeUndefined();
    expect(await note("business.merge_records", { ...args, source_id: `${t}-finnes-ikke` }, identity(t))).toBeUndefined();
    expect(await note("business.split_merge", { tenant_id: t, merge_id: "biz-mg-finnes-ikke" }, identity(t))).toBeUndefined();
    expect(await note("business.create_contact", args, identity(t))).toBeUndefined();
  });
});

describe("bekreftelseskortets linjer får plass i den lagrede visningen (400 tegn)", () => {
  // Tegn utenfor grunnplanet tar to UTF-16-enheter hver.
  const side = (label: string) => ({ label, company: "biz-co", company_name: "\u{1F9F1}".repeat(60), created: "2026-01-02", linked: 1 });
  const stored = (lines: readonly string[]) => lines.map((line) => `⟦${line}⟧`).join("\n");
  const nameLength = (line: string) => [...(/firma (.*?) · opprettet/u.exec(line)![1] as string)].length;

  it.each([[0, 60], [52, 60], [53, 40], [135, 30], [175, 20], [215, 10]])("med %i tegn fast tekst får firmanavnene %i tegn, og den faste linjen kommer én gang, sist", (filler, expected) => {
    const tail = ["x".repeat(filler)];
    const lines = mergeCardLines("contact", [side("Kilde"), side("Mål")], tail);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(tail[0]);
    expect([nameLength(lines[0]!), nameLength(lines[1]!)]).toEqual([expected, expected]);
    expect(stored(lines).length).toBeLessThanOrEqual(400);
  });

  it("lengden måles slik teksten lagres: redigering som gjør den lengre, gir kortere navn", () => {
    // Satt sammen ved kjøring: en tilordning skanneren redigerer til en LENGRE tekst.
    const assignment = ["pass", "word="].join("") + "a1b2c3";
    const lines = mergeCardLines("contact", [side("Kilde"), side("Mål")], [assignment, assignment]);
    expect(scanForSecrets(assignment).text.length).toBeGreaterThan(assignment.length);
    expect(scanForSecrets(stored(lines)).text.length).toBeLessThanOrEqual(400);
    expect(nameLength(lines[0]!)).toBe(40);
  });
});
