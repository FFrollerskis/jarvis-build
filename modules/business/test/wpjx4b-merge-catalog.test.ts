import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MERGE_MOVES, type MergeEntityType } from "../src/index.ts";
import { startMergeDb, type MergeDb } from "./support/merge-db.ts";

/**
 * WP-JX4b VAKT mot databasekatalogen: HVER referanse til et selskap eller en kontakt (fremmednøkkel, `*company_id`/`*contact_id`-kolonne eller polymorf `subject`-kolonne) er enten flyttet av en merge eller står her med
 * en begrunnelse. En ny tabell uten et valg feller testen. I tillegg: hver flyttet kolonne har databasevakten fra migrasjon 226, og flyttespesifikasjonens nøkkel er tabellens faktiske primærnøkkel.
 */
let db: MergeDb;

beforeAll(async () => {
  db = await startMergeDb("catalog");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const TYPE_BY_PARENT: Record<string, MergeEntityType> = { business_companies: "company", business_contacts: "contact" };

/** Kolonner som BEVISST ikke flyttes, hver med grunn. Nøkkel: `tabell.kolonne`. */
const NOT_MOVED: Readonly<Record<string, string>> = {
  "business_companies.company_id": "radens egen primærnøkkel",
  "business_contacts.contact_id": "radens egen primærnøkkel",
  "business_companies.merged_into_id": "selve tombstone-pekeren (kjeden følges av lesingene)",
  "business_contacts.merged_into_id": "selve tombstone-pekeren (kjeden følges av lesingene)",
  "consent_decisions.contact_id": "merge-bevisst lesing: append-only, flyttes ALDRI; @jarvis/consent løser tilstanden over merge-gruppen fra ledgeren",
  "consent_enforcement_events.contact_id": "merge-bevisst lesing: append-only revisjon av en avgjørelse; hendelsen hører til kontakten den gjaldt",
  "recovery_contacts.contact_id": "gjenopprettingsdomenet (ikke CRM-kontakter)",
  "recovery_contacts.supersedes_contact_id": "gjenopprettingsdomenet (ikke CRM-kontakter)"
};

/** Polymorfe referanser (`subject_kind`/`entity_type` med 'contact'/'company'): flyttes ikke i denne pakken, hver med grunn. */
const POLYMORPHIC_NOT_MOVED: Readonly<Record<string, string>> = {
  commitment_items: "forpliktelsesmotoren (`modules/commitments`) er ukoblet og utenfor denne pakken; den polymorfe subject-pekeren blir stående (rapportert begrensning)",
  experts: "ekspertregisterets omfang (`scope_kind = 'company'` er organisasjonsnivået, ikke et CRM-selskap)",
  expert_version_transitions: "ekspertregisterets målomfang (`target_scope = 'company'` er organisasjonsnivået, ikke et CRM-selskap)",
  knowledge_gap_requests: "kunnskapshullets omfang (`scope = 'company'` er organisasjonsnivået, satt fra minneområdet; tabellen har ingen selskaps- eller kontaktreferanse)",
  business_merge_ledger: "selve ledgeren",
  business_change_log: "endringsloggen (entity_id er raden som ble endret, historikk)"
};

const moveKeys = (): Set<string> => new Set((Object.keys(MERGE_MOVES) as MergeEntityType[]).flatMap((type) => MERGE_MOVES[type].map((m) => `${m.table}.${m.column}`)));

describe("katalogvakten", () => {
  it("hver fremmednøkkel til business_companies/business_contacts er flyttet av riktig merge-type eller begrunnet", async () => {
    const { rows } = await db.admin.query(
      `SELECT child.relname AS tbl, a.attname AS col, parent.relname AS parent
         FROM pg_constraint c
         JOIN pg_class child ON child.oid = c.conrelid
         JOIN pg_class parent ON parent.oid = c.confrelid
         JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.contype = 'f' AND parent.relname IN ('business_companies', 'business_contacts') AND a.attname <> 'tenant_id'`
    );
    const found = rows as Array<{ tbl: string; col: string; parent: string }>;
    expect(found.length).toBeGreaterThanOrEqual(22);
    const unplaced: string[] = [];
    for (const fk of found) {
      const key = `${fk.tbl}.${fk.col}`;
      if (NOT_MOVED[key] !== undefined) continue;
      const type = TYPE_BY_PARENT[fk.parent] as MergeEntityType;
      if (!MERGE_MOVES[type].some((m) => m.table === fk.tbl && m.column === fk.col)) unplaced.push(`${key} -> ${fk.parent}`);
    }
    expect(unplaced, "referanser uten valg: legg dem til i MERGE_MOVES (og databasevakten) eller begrunn dem i NOT_MOVED").toEqual([]);
  });

  it("hver `*company_id`-/`*contact_id`-/`merged_into_id`-kolonne (også uten fremmednøkkel) er flyttet eller begrunnet", async () => {
    const { rows } = await db.admin.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND (column_name LIKE '%company\\_id' OR column_name LIKE '%contact\\_id' OR column_name = 'merged_into_id') ORDER BY 1, 2`
    );
    const columns = (rows as Array<{ table_name: string; column_name: string }>).map((r) => `${r.table_name}.${r.column_name}`);
    const moved = moveKeys();
    expect(columns.filter((key) => !moved.has(key) && NOT_MOVED[key] === undefined), "kolonner uten valg").toEqual([]);
    // Ingen foreldede unntak eller flyttinger: hver står for en kolonne som finnes.
    expect(Object.keys(NOT_MOVED).filter((key) => !columns.includes(key))).toEqual([]);
    expect([...moved].filter((key) => !columns.includes(key))).toEqual([]);
  });

  it("polymorfe referanser til kontakt/selskap (CHECK med 'contact'/'company') er begrunnet", async () => {
    const { rows } = await db.admin.query(
      `SELECT DISTINCT r.relname AS tbl FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace AND n.nspname = 'public'
        WHERE c.contype = 'c' AND pg_get_constraintdef(c.oid) ~ '''(contact|company)''::text' ORDER BY 1`
    );
    const tables = (rows as Array<{ tbl: string }>).map((r) => r.tbl);
    expect(tables).toContain("commitment_items");
    expect(tables.filter((t) => POLYMORPHIC_NOT_MOVED[t] === undefined), "nye polymorfe referanser uten valg").toEqual([]);
  });

  it("hver flyttet kolonne har databasevakten (AFTER-trigger med riktig type), og samtykketabellene har INGEN", async () => {
    const { rows } = await db.admin.query(
      `SELECT r.relname AS tbl, t.tgname, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
         JOIN pg_proc p ON p.oid = t.tgfoid WHERE p.proname = 'business_reference_not_merged' AND NOT t.tgisinternal`
    );
    const triggers = rows as Array<{ tbl: string; tgname: string; def: string }>;
    for (const type of Object.keys(MERGE_MOVES) as MergeEntityType[]) {
      for (const move of MERGE_MOVES[type]) {
        const trigger = triggers.find((t) => t.tbl === move.table && t.def.includes(`('${move.column}', '${type}')`));
        expect(trigger, `${move.table}.${move.column} mangler databasevakten`).toBeDefined();
        expect(trigger?.def).toContain(`AFTER INSERT OR UPDATE OF ${move.column} ON public.${move.table}`);
      }
    }
    expect(triggers).toHaveLength(moveKeys().size);
    expect(triggers.filter((t) => t.tbl.startsWith("consent_"))).toEqual([]);
  });

  it("flyttespesifikasjonens nøkkel er tabellens primærnøkkel (uten tenant), og tabellen har område og opprettelsestid", async () => {
    for (const type of Object.keys(MERGE_MOVES) as MergeEntityType[]) {
      for (const move of MERGE_MOVES[type]) {
        const { rows } = await db.admin.query(
          `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
            WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`,
          [move.table]
        );
        expect((rows as Array<{ attname: string }>).map((r) => r.attname).filter((c) => c !== "tenant_id"), move.table).toEqual([...move.key]);
        const columns = await db.admin.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name IN ('memory_space_id', 'created_at')", [move.table]);
        expect(columns.rows, `${move.table}: memory_space_id og created_at`).toHaveLength(2);
      }
    }
  });
});
