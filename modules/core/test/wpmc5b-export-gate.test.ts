import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { EXPORT_REFUSAL_CODES, isExportRefusalCode } from "@jarvis/contracts";
import { RecordingVaultSignalSink } from "./support/vault-v2-fakes.ts";
import {
  EXPORT_ALLOWLIST, EXPORT_MAX_ROWS_PER_TABLE, ExportRefusal, PSEUDONYM_FORMATS, PSEUDONYM_KINDS, PseudonymCollisionError, Pseudonymizer, allowlistDigest, assertExportEnvironments, assertImportEnvironment,
  auditExportRefusal, auditExportRun, buildSanitizedExport, canonicalJson, describeAllowlist, detectPii, isSyntheticPseudonym, loadSanitizedExport, scanSanitizedExport, validateSanitizedExport,
  type SanitizedExport
} from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b (K7, VT6): det SANITERTE EKSPORT-GATET mot to EKTE Postgres-instanser (kilde = «prod», mal = «staging»). Hvert krav har en test som feller en mutant: miljovakten begge veier, den lukkede allowlisten, deterministisk pseudonymisering med et saltet og forkastet
 * HMAC, at INGEN ekte verdi finnes i filen, fjerning av fritekst, lukkede verdier, skanneren (hemmelighet og PII), kontrollsum og skjema ved innlasting, atomisk innlasting uten overskriving, og revisjon. Alle verdier som skal gjenkjennes sammensettes ved kjoring.
 */
const SRC_TENANT = "tenant-kilde-alfa";
const OTHER_TENANT = "tenant-kilde-beta";
const PERSONAL_TENANT = "tenant-kilde-privat";
const SALT_A = Buffer.alloc(32, 7);
const SALT_B = Buffer.alloc(32, 9);
const NOW = new Date("2026-12-01T12:00:00.000Z");
const EXPORT_ID = `exp_${"ab".repeat(16)}`;

// «Ekte» verdier som ALDRI skal finnes i eksportfilen (markorer, ikke ekte navn).
const REAL = {
  tenantName: "MARKOR-ORG-NAVN-ALFA", personA: "MARKOR-PERSON-AA", personB: "MARKOR-PERSON-BB", personC: "MARKOR-PERSON-CC", legalName: "MARKOR-JURIDISK-NAVN", regId: "987654321", unitName: "MARKOR-ENHET-NAVN",
  reason: "MARKOR-ARSAKSTEKST", limitsKey: "markor_grense_nokkel", budget: "markor-budsjett-profil"
};
/**
 * Sikkerhetsnivået i kilden (integrasjon MC-4b x MC-5b): databasen har et LUKKET vokabular for `organizations.security_tier` (`standard`, `elevated`, `high`; en verdi utenfor avvises av CHECK-en), så nivået kan ikke lenger være en unik markør. «high» er en vokabularverdi som kan stå som lovlig tekst
 * andre steder, og er derfor IKKE med i markørskanningene (`Object.values(REAL)`). At eksporten aldri bærer nivået bevises STRUKTURELT i stedet: kilden har et ikke-null nivå, kolonnen er `remove` (erstatning null), og INGEN rad i noen tabell i filen har et ikke-null `security_tier`.
 */
const SEED_TIER = "high";
const REAL_IDS = { personA: "p-markor-aa", personB: "p-markor-bb", personC: "p-markor-cc", org: "org-markor-alfa", unit1: "bu-markor-en", unit2: "bu-markor-to" };

let src: Mc3Db;
let dst: Mc3Db;

async function seed(db: Mc3Db): Promise<void> {
  const q = (text: string, params: unknown[] = []) => db.admin.query(text, params);
  await q("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $2, 'business'), ($3, $4, 'business'), ($5, $6, 'person')", [SRC_TENANT, REAL.tenantName, OTHER_TENANT, "MARKOR-ANNEN-ORG", PERSONAL_TENANT, "MARKOR-PRIVAT"]);
  await q("INSERT INTO people (person_id, display_name) VALUES ($1, $2), ($3, $4), ($5, $6)", [REAL_IDS.personA, REAL.personA, REAL_IDS.personB, REAL.personB, REAL_IDS.personC, REAL.personC]);
  await q("INSERT INTO person_tenants (person_id, tenant_id, role, org_roles) VALUES ($1, $2, 'owner', ARRAY['owner']::text[]), ($3, $2, 'member', '{}'), ($4, $2, 'delegate', ARRAY['finance','support']::text[])", [REAL_IDS.personA, SRC_TENANT, REAL_IDS.personB, REAL_IDS.personC]);
  await q("UPDATE person_tenants SET status = 'suspended', status_reason = $1, limits = $2::jsonb WHERE person_id = $3 AND tenant_id = $4", [REAL.reason, JSON.stringify({ [REAL.limitsKey]: 5 }), REAL_IDS.personB, SRC_TENANT]);
  // personB er ogsa medlem av en ANNEN tenant: den raden skal aldri vaere med
  await q("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [REAL_IDS.personB, OTHER_TENANT]);
  await q("INSERT INTO people (person_id, display_name) VALUES ('p-markor-dd', 'MARKOR-PERSON-DD')");
  await q("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('p-markor-dd', $1, 'owner')", [OTHER_TENANT]);
  await q(
    `INSERT INTO organizations (org_id, tenant_id, name, legal_name, registration_id, jurisdiction, ownership_relation, owner_person_id, security_tier) VALUES ($1, $2, $3, $4, $5, 'NO', 'external', $6, $7)`,
    [REAL_IDS.org, SRC_TENANT, REAL.tenantName, REAL.legalName, REAL.regId, REAL_IDS.personA, SEED_TIER]
  );
  await q("INSERT INTO business_units (business_unit_id, tenant_id, name, budget_profile) VALUES ($1, $2, $3, $4), ($5, $2, $6, NULL)", [REAL_IDS.unit1, SRC_TENANT, REAL.unitName, REAL.budget, REAL_IDS.unit2, `${REAL.unitName}-2`]);
}

const buildInput = (over: Partial<Parameters<typeof buildSanitizedExport>[1]> = {}): Parameters<typeof buildSanitizedExport>[1] => ({
  tenant_id: SRC_TENANT, process_environment: "prod", target_environment: "staging", salt: SALT_A, export_id: EXPORT_ID, now: NOW, ...over
});
async function build(over: Partial<Parameters<typeof buildSanitizedExport>[1]> = {}) {
  return buildSanitizedExport(src.admin, buildInput(over));
}
const refusal = async (p: Promise<unknown>): Promise<ExportRefusal> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ExportRefusal) return e;
    throw e;
  }
  throw new Error("forventet et avslag, men det gikk gjennom");
};
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
/** En digest som gir ULIKE fulle verdier men SAMME første 48 bit (12 hex-tegn): tvinger frem en kollisjon i de avkortede bitene (en ekte kan ikke fremprovoseres). */
const collidingDigest = (_key: Buffer, _kind: string, value: string): string => `abababababab${Buffer.from(value).toString("hex")}`.padEnd(64, "0").slice(0, 64);
/** Kontrollsummen slik filen beregner den (sha256 over kanonisk JSON av tabellene). */
const checksumOf = (tables: unknown): string => createHash("sha256").update(canonicalJson(tables)).digest("hex");

beforeAll(async () => {
  [src, dst] = await Promise.all([startMc3Db("mc5b-exp-src"), startMc3Db("mc5b-exp-dst")]);
  await seed(src);
}, 300_000);

afterAll(async () => {
  await Promise.all([src?.stop(), dst?.stop()]);
}, 120_000);

describe("miljovakten (begge veier)", () => {
  it("eksport: KUN prod -> staging; alle andre kombinasjoner avvises med riktig kode", () => {
    const processEnvs = [undefined, null, "", "prod", "production", "PROD", " prod", "prod ", "staging", "dev", "recovery", 5, {}];
    const targets = [undefined, "", "staging", "dev", "prod", "recovery", "Staging", " staging", 5];
    for (const p of processEnvs) {
      for (const t of targets) {
        const allowed = p === "prod" && t === "staging";
        if (allowed) expect(() => assertExportEnvironments(p, t)).not.toThrow();
        else {
          const err = (() => { try { assertExportEnvironments(p, t); } catch (e) { return e as ExportRefusal; } return null; })();
          expect(err, `${String(p)} -> ${String(t)}`).toBeInstanceOf(ExportRefusal);
          expect(err?.code).toBe(p !== "prod" ? "source_environment_not_prod" : "target_environment_invalid");
        }
      }
    }
  });

  it("innlasting: KUN staging; prod, dev, recovery og alt annet avvises", () => {
    expect(() => assertImportEnvironment("staging")).not.toThrow();
    for (const p of [undefined, "", "prod", "dev", "recovery", "Staging", " staging", "stage", 5]) {
      const err = (() => { try { assertImportEnvironment(p); } catch (e) { return e as ExportRefusal; } return null; })();
      expect(err?.code, String(p)).toBe("import_environment_not_staging");
    }
  });

  it("biblioteket avviser FOER noen databaselesing: en pool som kaster ved bruk blir aldri rort (feil miljo og feil mal)", async () => {
    const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as unknown as pg.Pool;
    expect((await refusal(buildSanitizedExport(explode, buildInput({ process_environment: "dev" })))).code).toBe("source_environment_not_prod");
    expect((await refusal(buildSanitizedExport(explode, buildInput({ process_environment: "staging" })))).code).toBe("source_environment_not_prod");
    expect((await refusal(buildSanitizedExport(explode, buildInput({ target_environment: "dev" })))).code).toBe("target_environment_invalid");
    expect((await refusal(buildSanitizedExport(explode, buildInput({ target_environment: "prod" })))).code).toBe("target_environment_invalid");
  });

  it("innlasting i feil miljo avvises FOER noen databaseskriving (pool aldri rort), og filen valideres ikke engang", async () => {
    const explode = new Proxy({}, { get: () => () => { throw new Error("pool_touched"); } }) as unknown as pg.Pool;
    const { artifact } = await build();
    for (const env of ["prod", "dev", "recovery", undefined]) {
      expect((await refusal(loadSanitizedExport(explode, artifact, { process_environment: env }))).code).toBe("import_environment_not_staging");
    }
  });
});

describe("den lukkede allowlisten", () => {
  it("har kun tabeller og kolonner med navn som er rene identifikatorer, faste vilkaar (kun $1), og en behandling per kolonne", () => {
    expect(EXPORT_ALLOWLIST.map((t) => t.table)).toEqual(["tenants", "people", "person_tenants", "organizations", "business_units"]);
    for (const t of EXPORT_ALLOWLIST) {
      expect(t.table).toMatch(/^[a-z][a-z_]*$/);
      expect(t.scope).toMatch(/^(tenant_id = \$1|person_id IN \(SELECT person_id FROM person_tenants WHERE tenant_id = \$1\))$/);
      expect(t.scope.match(/\$\d+/g)?.every((p) => p === "$1")).toBe(true);
      expect(t.columns.map((c) => c.name)).toContain(t.order_by);
      expect(new Set(t.columns.map((c) => c.name)).size).toBe(t.columns.length);
      for (const c of t.columns) {
        expect(c.name).toMatch(/^[a-z][a-z_]*$/);
        if (c.treatment.t === "pseudonym") expect(PSEUDONYM_KINDS).toContain(c.treatment.kind);
        if (c.treatment.t === "pattern") expect(c.treatment.max).toBeLessThanOrEqual(8);
        if (c.treatment.t === "enum" || c.treatment.t === "enum_array") expect(c.treatment.values.length).toBeGreaterThan(0);
      }
    }
  });

  it("avtrykket er stabilt, dekker behandlingene, og endres av enhver endring (en eldre eksportfil avvises da ved innlasting)", () => {
    const digest = allowlistDigest();
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(allowlistDigest()).toBe(digest);
    const changed = EXPORT_ALLOWLIST.map((t) => (t.table === "tenants" ? { ...t, columns: t.columns.map((c) => (c.name === "kind" ? { ...c, treatment: { t: "enum" as const, values: ["person", "business", "x"] } } : c)) } : t));
    expect(allowlistDigest(changed)).not.toBe(digest);
    const dropped = EXPORT_ALLOWLIST.map((t) => (t.table === "tenants" ? { ...t, columns: t.columns.slice(0, 2) } : t));
    expect(allowlistDigest(dropped)).not.toBe(digest);
    expect(allowlistDigest(EXPORT_ALLOWLIST.slice(0, 2))).not.toBe(digest);
    // HVERT felt i avtrykket er med (en endring i regulaert uttrykk, nullbarhet, type, pseudonymtype, erstatning, enum-rekkefolge, vilkaar, sortering eller tabellrekkefolge gir et nytt avtrykk)
    type Table = (typeof EXPORT_ALLOWLIST)[number];
    type Column = Table["columns"][number];
    const tweak = (table: string, column: string, patch: (c: Column) => Partial<Column>): Table[] =>
      EXPORT_ALLOWLIST.map((t) => (t.table === table ? { ...t, columns: t.columns.map((c) => (c.name === column ? { ...c, ...patch(c) } : c)) } : t));
    const variants: Array<[string, readonly Table[]]> = [
      ["regulaert uttrykk", tweak("organizations", "jurisdiction", (c) => ({ treatment: { ...c.treatment, re: /^[A-Z]{3}$/ } as never }))],
      ["nullbarhet", tweak("organizations", "jurisdiction", (c) => ({ nullable: !c.nullable }))],
      ["kolonnetype", tweak("tenants", "created_at", () => ({ type: "text" }))],
      ["pseudonymtype", tweak("people", "display_name", () => ({ treatment: { t: "pseudonym", kind: "org_name" } }))],
      ["erstatning", tweak("person_tenants", "status_reason", () => ({ treatment: { t: "remove", replacement: "[annet]" } }))],
      ["enum-rekkefolge", tweak("person_tenants", "role", () => ({ treatment: { t: "enum", values: ["member", "owner", "delegate"] } }))],
      ["vilkaar", EXPORT_ALLOWLIST.map((t) => (t.table === "organizations" ? { ...t, scope: "tenant_id = $1 AND true" } : t))],
      ["sortering", EXPORT_ALLOWLIST.map((t) => (t.table === "organizations" ? { ...t, order_by: "name" } : t))],
      ["tabellrekkefolge", [...EXPORT_ALLOWLIST].reverse()]
    ];
    for (const [name, list] of variants) expect(allowlistDigest(list), name).not.toBe(digest);
    expect(allowlistDigest([...EXPORT_ALLOWLIST])).toBe(digest);
  });

  it("describeAllowlist viser hver kolonne og dens behandling (til eierens oversikt), aldri data", () => {
    const lines = describeAllowlist().join("\n");
    for (const t of EXPORT_ALLOWLIST) expect(lines).toContain(t.table);
    expect(lines).toContain("display_name: pseudonym (person_name)");
    expect(lines).toContain("status_reason: fjernes");
    expect(lines).toContain("lukket sett");
  });

  it("(integrasjon MC-4b x MC-5b) sikkerhetsnivået eksporteres ALDRI: kolonnen er `remove` med erstatning null (nullbar), oversikten sier det, og avtrykket endres hvis behandlingen byttes til et lukket sett (selv det lukkede vokabularet) eller et mønster; ingen annen kolonne bærer nivået", () => {
    const organizations = EXPORT_ALLOWLIST.find((t) => t.table === "organizations");
    expect(organizations).toBeDefined();
    const tier = organizations?.columns.find((c) => c.name === "security_tier");
    expect(tier).toMatchObject({ name: "security_tier", type: "text", nullable: true, treatment: { t: "remove", replacement: null } });
    expect(describeAllowlist()).toContain("  security_tier: fjernes (erstattes av null) [kan være null]");
    // en `remove`-behandling har ingen verdier å slippe gjennom: ingen annen tabell eller kolonne heter (eller peker på) `security_tier`
    expect(EXPORT_ALLOWLIST.flatMap((t) => t.columns.filter((c) => /tier/.test(c.name)).map((c) => `${t.table}.${c.name}`))).toEqual(["organizations.security_tier"]);
    const digest = allowlistDigest();
    const swapped = (treatment: unknown) => EXPORT_ALLOWLIST.map((t) => (t.table === "organizations" ? { ...t, columns: t.columns.map((c) => (c.name === "security_tier" ? { ...c, treatment: treatment as never } : c)) } : t));
    for (const treatment of [{ t: "enum", values: ["standard", "elevated", "high"] }, { t: "enum", values: [SEED_TIER] }, { t: "pattern", re: /^[a-z]{1,8}$/, max: 8 }, { t: "pseudonym", kind: "entity_id" }, { t: "remove", replacement: "[fjernet]" }]) {
      expect(allowlistDigest(swapped(treatment)), JSON.stringify(treatment)).not.toBe(digest);
    }
  });

  it("hver tabell og kolonne finnes i det ekte skjemaet med forventet type (ingen drift mellom allowlist og migrasjoner)", async () => {
    const types: Record<string, string[]> = { text: ["text"], timestamptz: ["timestamp with time zone"], "text[]": ["ARRAY"], jsonb: ["jsonb"] };
    for (const t of EXPORT_ALLOWLIST) {
      const res = await src.admin.query("SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [t.table]);
      const byName = new Map((res.rows as Array<{ column_name: string; data_type: string; is_nullable: string }>).map((r) => [r.column_name, r]));
      for (const c of t.columns) {
        const dbCol = byName.get(c.name);
        expect(dbCol, `${t.table}.${c.name} finnes`).toBeDefined();
        expect(types[c.type], `${t.table}.${c.name}`).toContain((dbCol as { data_type: string }).data_type);
        // en kolonne som kan vaere null i skjemaet MA vaere nullbar i allowlisten (ellers feiler en null-rad som en lukket-verdi-feil)
        if ((dbCol as { is_nullable: string }).is_nullable === "YES") expect(c.nullable, `${t.table}.${c.name} nullbar`).toBe(true);
      }
    }
  });

  it("hver eksporterbar tabell er KLASSIFISERT i skjemaklassifiseringen (MC8a): ORG_OWNED eller USER_OWNED, aldri GLOBAL (en ny tabell er ikke eksporterbar for den er klassifisert)", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const root = resolve(import.meta.dirname, "../src/db");
    const baseline = JSON.parse(readFileSync(resolve(root, "schema-classes.baseline.json"), "utf8")) as { classes: Record<string, string[]> };
    const classOf = new Map<string, string>();
    for (const [cls, tables] of Object.entries(baseline.classes)) for (const t of tables) classOf.set(t, cls);
    for (const f of readdirSync(resolve(root, "migrations")).filter((n) => n.endsWith(".sql"))) {
      for (const m of readFileSync(resolve(root, "migrations", f), "utf8").matchAll(/^-- jarvis-class: ([a-z_]+) ([A-Z_]+)\s*$/gm)) classOf.set(m[1] as string, m[2] as string);
    }
    for (const t of EXPORT_ALLOWLIST) expect(["ORG_OWNED", "USER_OWNED"], t.table).toContain(classOf.get(t.table));
  });

  it("en tabell utenfor allowlisten kan ikke eksporteres: en fil med en ekstra tabell eller kolonne avvises (table_not_allowlisted / column_not_allowlisted)", async () => {
    const { artifact } = await build();
    const withTable = clone(artifact) as SanitizedExport & { tables: Record<string, unknown> };
    withTable.tables["audit_events"] = { rows: [] };
    expect((await refusal(Promise.resolve().then(() => validateSanitizedExport(withTable)))).code).toBe("table_not_allowlisted");
    const withColumn = clone(artifact);
    (withColumn.tables["people"]?.rows[0] as Record<string, unknown>)["email"] = "x";
    expect((await refusal(Promise.resolve().then(() => validateSanitizedExport(withColumn)))).code).toBe("column_not_allowlisted");
  });
});

describe("pseudonymisering", () => {
  it("er deterministisk innen en eksport (samme verdi = samme pseudonym), ulik mellom verdier og typer, og alle har et SYNTETISK format", () => {
    const pz = new Pseudonymizer(SALT_A);
    for (const kind of PSEUDONYM_KINDS) {
      const a = pz.make(kind, "verdi-en");
      expect(pz.make(kind, "verdi-en")).toBe(a);
      expect(pz.make(kind, "verdi-to")).not.toBe(a);
      expect(isSyntheticPseudonym(kind, a), kind).toBe(true);
      expect(PSEUDONYM_FORMATS[kind].re.test(a)).toBe(true);
      expect(a).not.toContain("verdi");
    }
    // samme verdi i to ulike typer er IKKE samme pseudonym (kind er med i HMAC-en)
    expect(pz.make("person_id", "x1")).not.toBe(pz.make("entity_id", "x1").replace("ent-x", "person-x"));
  });

  it("saltet avgjor alt: ulikt salt gir ulike pseudonymer (to eksporter kan ikke kobles), samme salt gir samme", () => {
    const a = new Pseudonymizer(SALT_A).make("person_id", "p1");
    expect(new Pseudonymizer(SALT_A).make("person_id", "p1")).toBe(a);
    expect(new Pseudonymizer(SALT_B).make("person_id", "p1")).not.toBe(a);
  });

  it("syntetiske formater kan aldri vaere ekte: e-post paa example.invalid, telefon med landskode 0, orgnr og kontonr med ledende nuller", () => {
    const pz = new Pseudonymizer(SALT_A);
    expect(pz.make("email", "a@b.no")).toMatch(/@example\.invalid$/);
    expect(pz.make("phone", "+4799999999")).toMatch(/^\+0\d{10}$/);
    expect(pz.make("org_number", "987654321")).toMatch(/^0\d{8}$/);
    expect(pz.make("account_number", "12345678901")).toMatch(/^00000\d{6}$/);
    for (const [kind, real] of [["email", "ola@firma.no"], ["phone", "+4799999999"], ["org_number", "987654321"], ["account_number", "12345678901"], ["tenant_id", "tenant-x"], ["org_name", "Org"]] as const) {
      expect(isSyntheticPseudonym(kind, real), `${kind}: ${real}`).toBe(false);
    }
    expect(isSyntheticPseudonym("person_id", 5)).toBe(false);
    expect(isSyntheticPseudonym("person_id", null)).toBe(false);
  });

  it("saltet krever 32+ byte, og etter destroy() kan ingenting lages (noekkelen er nullstilt)", () => {
    expect(() => new Pseudonymizer(Buffer.alloc(31))).toThrow("pseudonym_salt_too_short");
    expect(() => new Pseudonymizer("x" as unknown as Uint8Array)).toThrow("pseudonym_salt_too_short");
    const pz = new Pseudonymizer(SALT_A);
    expect(pz.destroyed).toBe(false);
    pz.make("person_id", "p1");
    pz.destroy();
    expect(pz.destroyed).toBe(true);
    expect(() => pz.make("person_id", "p1")).toThrow("pseudonymizer_destroyed");
    pz.destroy(); // idempotent
    expect(() => new Pseudonymizer(SALT_A).make("person_id", "")).toThrow("pseudonym_value_invalid");
  });

  it("destroy() NULLSTILLER selve noekkelminnet (ikke bare referansen): bufferen som HMAC-en fikk er nuller etterpaa, og kallerens salt er uberort", () => {
    const callerSalt = Buffer.alloc(32, 9);
    let seen: Buffer | null = null;
    const pz = new Pseudonymizer(callerSalt, { digest: (key, kind, value) => { seen = key; return createHash("sha256").update(kind).update(value).digest("hex"); } });
    pz.make("person_id", "p1");
    expect(seen).not.toBeNull();
    expect((seen as unknown as Buffer).some((b) => b !== 0)).toBe(true);
    expect(seen).not.toBe(callerSalt); // en KOPI: kallerens egen buffer er kallerens ansvar (nullstilles av kallerens finally)
    pz.destroy();
    expect((seen as unknown as Buffer).every((b) => b === 0)).toBe(true);
    expect(callerSalt.every((b) => b === 9)).toBe(true);
  });

  it("en kollisjon (to ulike verdier, samme pseudonym) feller hele eksporten i stedet for aa slaa to sammen", () => {
    const colliding = new Pseudonymizer(SALT_A, { digest: collidingDigest });
    expect(colliding.make("person_id", "a")).toBe(colliding.make("person_id", "a")); // samme verdi er aldri en kollisjon
    expect(() => colliding.make("person_id", "b")).toThrow(PseudonymCollisionError);
    expect(colliding.make("entity_id", "b")).toMatch(/^ent-x/); // en annen type har sitt eget rom
  });

  it("produksjonskoden oppgir aldri test-soemmen `digest` (kun testene): ingen produksjonsfil utenfor eksportmodulen setter den", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const roots = ["../../../apps", "../../../modules", "../../../packages"].map((r) => resolve(import.meta.dirname, r));
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", "dist", "test", ".git"].includes(name)) continue;
        const p = resolve(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|mjs)$/.test(name) && !p.includes("/vault-v2/export/") && /(?:new Pseudonymizer\(|buildSanitizedExport\()[^;]*\bdigest\b/.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    roots.forEach(walk);
    expect(hits).toEqual([]);
  });
});

describe("eksport mot en ekte prod-lignende database", () => {
  it("gir en versjonert fil med nøyaktig tenantens rader (kun medlemmer; aldri en annen tenants) og riktige tellinger", async () => {
    const { artifact, summary } = await build();
    expect(artifact.schema).toBe("sanitized-export/v1");
    expect(artifact.export_id).toBe(EXPORT_ID);
    expect(artifact.created_at).toBe(NOW.toISOString());
    expect(artifact.source_environment).toBe("prod");
    expect(artifact.target_environment).toBe("staging");
    expect(artifact.allowlist_digest).toBe(allowlistDigest());
    expect(Object.keys(artifact.tables)).toEqual(["tenants", "people", "person_tenants", "organizations", "business_units"]);
    expect(summary.tables).toEqual({ tenants: 1, people: 3, person_tenants: 3, organizations: 1, business_units: 2 });
    expect(summary.total_rows).toBe(10);
    expect(summary.checksum).toBe(artifact.checksum);
    expect(summary.bytes).toBe(Buffer.byteLength(JSON.stringify(artifact), "utf8"));
    expect(artifact.checksum).toBe(checksumOf(artifact.tables));
  });

  it("INGEN ekte verdi finnes i filen: ingen id, navn, juridisk navn, organisasjonsnummer, arsakstekst, grensenokkel, budsjettpeker eller sikkerhetsniva (alle som tekst)", async () => {
    const { artifact } = await build();
    const text = JSON.stringify(artifact);
    const forbidden = [SRC_TENANT, OTHER_TENANT, PERSONAL_TENANT, "MARKOR", "markor", REAL.regId, ...Object.values(REAL), ...Object.values(REAL_IDS), "p-markor-dd", "kilde-alfa", "kilde-beta"];
    for (const v of forbidden) expect(text, v).not.toContain(v);
    // sikkerhetsnivået er en VOKABULARVERDI (se SEED_TIER), ikke en unik markør, og bevises derfor STRUKTURELT: kilden HAR et ikke-null nivå (ellers beviser et null i filen ingenting), og INGEN rad i NOEN tabell i filen bærer et ikke-null `security_tier`, verken som parset verdi eller som tekst
    expect((await src.admin.query("SELECT security_tier FROM organizations WHERE org_id = $1", [REAL_IDS.org])).rows[0]).toEqual({ security_tier: SEED_TIER });
    const withTier = Object.entries(artifact.tables).flatMap(([table, data]) => data.rows.filter((r) => r["security_tier"] !== undefined && r["security_tier"] !== null).map(() => table));
    expect(withTier).toEqual([]);
    const tierKeys = [...text.matchAll(/"security_tier":("[^"]*"|[^,}\s]*)/g)].map((m) => m[1] as string);
    expect(tierKeys).toEqual(["null"]);
    // alle ekte tekstverdier fra de allowlistede tabellene (utenom lukkede enumer): ingen er med
    const real = new Set<string>();
    for (const t of EXPORT_ALLOWLIST) {
      const res = await src.admin.query(`SELECT * FROM ${t.table}`);
      for (const row of res.rows as Array<Record<string, unknown>>) {
        for (const c of t.columns) {
          const v = row[c.name];
          if (typeof v === "string" && (c.treatment.t === "pseudonym" || c.treatment.t === "remove")) real.add(v);
        }
      }
    }
    expect(real.size).toBeGreaterThan(15);
    for (const v of real) if (v !== "") expect(text.includes(v), v).toBe(false);
  });

  it("relasjonene holder: samme person har samme pseudonym i people, person_tenants og organizations.owner_person_id; tenant-pseudonymet er det samme overalt", async () => {
    const { artifact } = await build();
    const tenantId = artifact.tables["tenants"]?.rows[0]?.["tenant_id"];
    const people = artifact.tables["people"]?.rows.map((r) => r["person_id"]) as string[];
    const members = artifact.tables["person_tenants"]?.rows.map((r) => r["person_id"]) as string[];
    expect([...people].sort()).toEqual([...members].sort());
    expect(new Set(people).size).toBe(3);
    const org = artifact.tables["organizations"]?.rows[0] as Record<string, unknown>;
    expect(people).toContain(org["owner_person_id"]);
    for (const t of ["person_tenants", "organizations", "business_units"]) for (const r of artifact.tables[t]?.rows ?? []) expect(r["tenant_id"], t).toBe(tenantId);
    // tenant-navnet i `tenants` og `organizations` er samme pseudonym (samme ekte verdi)
    expect(artifact.tables["tenants"]?.rows[0]?.["name"]).toBe(org["name"]);
    for (const p of people) expect(isSyntheticPseudonym("person_id", p)).toBe(true);
  });

  it("lukkede verdier beholdes, fritekst og pekere FJERNES (null forblir null), og tidsstempler og tall beholdes typet", async () => {
    const { artifact } = await build();
    const pts = artifact.tables["person_tenants"]?.rows as Array<Record<string, unknown>>;
    const suspended = pts.find((r) => r["status"] === "suspended") as Record<string, unknown>;
    expect(suspended["status_reason"]).toBe("[fjernet]");
    expect(suspended["limits"]).toEqual({});
    for (const r of pts) {
      expect(r["limits"]).toEqual({});
      if (r["status"] !== "suspended") expect(r["status_reason"]).toBeNull();
      expect(["owner", "member", "delegate"]).toContain(r["role"]);
      expect(Array.isArray(r["org_roles"])).toBe(true);
      // epoken er server-eid og eksporteres ALDRI (fiksrunde 1, A-M2b): hverken som kolonne eller som tekst et sted i filen
      expect(Object.keys(r)).not.toContain("membership_epoch");
      expect(r["valid_from"]).toBeNull();
      expect(String(r["updated_at"])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    const org = artifact.tables["organizations"]?.rows[0] as Record<string, unknown>;
    // kilden har et ikke-null nivå (SEED_TIER, en vokabularverdi), men eksporten bærer ALDRI nivået: kolonnen er med (alltid null), og verdien er fjernet
    expect(Object.keys(org)).toContain("security_tier");
    expect(org["security_tier"]).toBeNull();
    expect(org["security_tier"]).not.toBe(SEED_TIER);
    expect(org["jurisdiction"]).toBe("NO");
    expect(org["ownership_relation"]).toBe("external");
    expect(isSyntheticPseudonym("org_number", org["registration_id"])).toBe(true);
    const units = artifact.tables["business_units"]?.rows as Array<Record<string, unknown>>;
    for (const u of units) expect(u["budget_profile"]).toBeNull();
  });

  it("er DETERMINISTISK gitt samme salt (samme fil, samme kontrollsum) og IKKE koblbar mellom eksporter (ulikt salt gir ulike pseudonymer overalt)", async () => {
    const a1 = (await build({ salt: SALT_A })).artifact;
    const a2 = (await build({ salt: SALT_A })).artifact;
    expect(a2).toEqual(a1);
    const b = (await build({ salt: SALT_B })).artifact;
    expect(b.checksum).not.toBe(a1.checksum);
    const idsOf = (a: SanitizedExport): string[] => ["tenants", "people", "person_tenants", "organizations", "business_units"].flatMap((t) => (a.tables[t]?.rows ?? []).flatMap((r) => Object.values(r).filter((v): v is string => typeof v === "string" && /^(tenant-x|person-x|ent-x|Org |Person |Enhet |0\d{8}$)/.test(v))));
    const shared = idsOf(a1).filter((v) => idsOf(b).includes(v));
    expect(shared).toEqual([]);
  });

  it("saltet finnes ikke i filen i noen kodning (hex, base64, base64url), og er nullstilt av kallerens buffer-lifecycle (biblioteket rorer ikke kallerens buffer, men kopierer og nullstiller sin egen)", async () => {
    const salt = randomBytes(32);
    const copy = Buffer.from(salt);
    const { artifact } = await build({ salt });
    const text = JSON.stringify(artifact);
    for (const enc of ["hex", "base64", "base64url"] as const) expect(text).not.toContain(copy.toString(enc));
    expect(salt.equals(copy)).toBe(true); // kallerens buffer er urort (CLI-en nullstiller den selv)
  });

  it("kilden apnes READ ONLY med tenantens RLS-kontekst, og eksporten skriver aldri noe i kilden (ingen rad, ingen revisjon)", async () => {
    const seen: string[] = [];
    const spy = { connect: async () => { const c = await src.admin.connect(); return { query: (text: string, params?: unknown[]) => { seen.push(text); return c.query(text, params as never); }, release: () => c.release() }; } } as unknown as pg.Pool;
    const before = (await src.admin.query("SELECT (SELECT count(*) FROM audit_events)::int AS a, (SELECT count(*) FROM tenants)::int AS t, (SELECT count(*) FROM people)::int AS p")).rows[0];
    await buildSanitizedExport(spy, buildInput());
    expect(seen[0]).toBe("BEGIN READ ONLY");
    expect(seen[1]).toContain("set_config('jarvis.tenant_id'");
    expect(seen.at(-1)).toBe("COMMIT");
    expect(seen.filter((s) => /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT)\b/i.test(s))).toEqual([]);
    expect((await src.admin.query("SELECT (SELECT count(*) FROM audit_events)::int AS a, (SELECT count(*) FROM tenants)::int AS t, (SELECT count(*) FROM people)::int AS p")).rows[0]).toEqual(before);
  });

  it("eksport-id-en har en fast form (exp_ + 32 hex): en annen form avvises FOR noe leses (den havner i filen, revisjonen og import-bekreftelsen)", async () => {
    for (const bad of ["", "exp_zz", "bad id with spaces", `exp_${"G".repeat(32)}`, `exp_${"a".repeat(31)}`, `exp_${"a".repeat(33)}`, `EXP_${"a".repeat(32)}`]) {
      const r = await refusal(build({ export_id: bad }));
      expect(r.code, bad).toBe("artifact_invalid");
      expect(r.detail, bad).toEqual(["export_id"]);
    }
    expect((await build({ export_id: `exp_${"0123456789abcdef".repeat(2)}` })).summary.export_id).toBe(`exp_${"0123456789abcdef".repeat(2)}`);
  });

  it("en personlig tenant og en ukjent tenant kan ikke eksporteres (tenant_not_exportable / tenant_not_found)", async () => {
    expect((await refusal(build({ tenant_id: PERSONAL_TENANT }))).code).toBe("tenant_not_exportable");
    expect((await refusal(build({ tenant_id: "tenant-finnes-ikke" }))).code).toBe("tenant_not_found");
  });

  it("radtaket er en feil (aldri en stille avkorting): max_rows_per_table = 2 feller tabellen med 3 rader; standardtaket er 20 000", async () => {
    expect(EXPORT_MAX_ROWS_PER_TABLE).toBe(20_000);
    const r = await refusal(build({ max_rows_per_table: 2 }));
    expect(r.code).toBe("row_limit_exceeded");
    expect(r.detail).toEqual(["people"]);
    expect((await build({ max_rows_per_table: 3 })).summary.total_rows).toBe(10);
  });

  it("en lukket verdi utenfor settet feller eksporten med KUN tabell.kolonne i meldingen (aldri verdien): ukjent rolle og ukjent tenant-art", async () => {
    await src.admin.query("UPDATE person_tenants SET role = 'markor_rolle_x' WHERE person_id = $1 AND tenant_id = $2", [REAL_IDS.personC, SRC_TENANT]);
    try {
      const r = await refusal(build());
      expect(r.code).toBe("closed_value_violation");
      expect(r.detail).toEqual(["person_tenants.role"]);
      expect(r.message).not.toContain("markor");
    } finally {
      await src.admin.query("UPDATE person_tenants SET role = 'delegate' WHERE person_id = $1 AND tenant_id = $2", [REAL_IDS.personC, SRC_TENANT]);
    }
    expect((await build()).summary.total_rows).toBe(10);
  });

  it("en pseudonymkollisjon feller eksporten med koden pseudonym_collision og typen i meldingen (to personer kan aldri slaas sammen)", async () => {
    // en konstant digest tvinger to ulike person-id-er til samme pseudonym (en ekte 48-bits kollisjon kan ikke fremprovoseres)
    const r = await refusal(build({ digest: collidingDigest }));
    expect(r.code).toBe("pseudonym_collision");
    expect(r.detail).toEqual(["person_id"]);
    expect(r.message).not.toMatch(/markor/i);
  });
});

describe("skanneren: siste sperre over hele utdata (hemmelighet og PII)", () => {
  const tablesWith = (patch: (rows: Record<string, unknown>[]) => void): Record<string, { rows: Record<string, unknown>[] }> => {
    const t: Record<string, { rows: Record<string, unknown>[] }> = {};
    for (const table of EXPORT_ALLOWLIST) t[table.table] = { rows: [] };
    const row: Record<string, unknown> = {};
    for (const c of (EXPORT_ALLOWLIST.find((x) => x.table === "person_tenants") as (typeof EXPORT_ALLOWLIST)[number]).columns) row[c.name] = null;
    row["status_reason"] = "[fjernet]";
    (t["person_tenants"] as { rows: Record<string, unknown>[] }).rows.push(row);
    patch((t["person_tenants"] as { rows: Record<string, unknown>[] }).rows);
    return t;
  };
  const scan = (value: string): ExportRefusal | null => {
    try {
      scanSanitizedExport(tablesWith((rows) => { (rows[0] as Record<string, unknown>)["status_reason"] = value; }));
    } catch (e) {
      return e as ExportRefusal;
    }
    return null;
  };

  it("en hemmelighet i en tekstkolonne feller eksporten (secret_detected) med kun kolonnen i meldingen", () => {
    const token = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const r = scan(token);
    expect(r?.code).toBe("secret_detected");
    expect(r?.detail.join(",")).toContain("github");
    expect(r?.message).not.toContain(token);
  });

  it("en pseudonymkolonne skannes OGSA nar verdien ikke er et syntetisk pseudonym: en ekte e-post eller et telefonnummer i en id-kolonne feller eksporten; et syntetisk pseudonym gjor det ikke", () => {
    const real = ["ola", "firma.no"].join("@");
    const withColumn = (column: string, value: unknown): ExportRefusal | null => {
      try {
        scanSanitizedExport(tablesWith((rows) => { (rows[0] as Record<string, unknown>)[column] = value; }));
        return null;
      } catch (e) {
        return e as ExportRefusal;
      }
    };
    expect(withColumn("person_id", real)?.code).toBe("pii_detected");
    expect(withColumn("person_id", real)?.detail[0]).toBe("person_tenants.person_id");
    expect(withColumn("tenant_id", "+47 912 34 567")?.code).toBe("pii_detected");
    expect(withColumn("tenant_id", ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_"))?.code).toBe("secret_detected");
    expect(withColumn("person_id", "person-x0123456789ab")).toBeNull();
    expect(withColumn("tenant_id", "tenant-x0123456789ab")).toBeNull();
  });

  it("hver PII-type feller eksporten (pii_detected): e-post, telefon, organisasjonsnummer, personnummer/kontonummer, kortnummer og IBAN", () => {
    const cases: Array<[string, string]> = [
      ["email", ["ola", "firma.no"].join("@")], ["phone", "+47 912 34 567"], ["phone2", "912 34 567"], ["org_number", "987654321"], ["national_id_or_account", "01019912345"], ["card_number", "4111 1111 1111 1111"],
      ["iban", "NO93 8601 1117 947"], ["iban2", "DE89 3704 0044 0532 0130 00"]
    ];
    for (const [name, value] of cases) {
      const r = scan(`kontakt ${value} nå`);
      // et kortnummer fanges allerede av hemmelighetsskanneren (som kjører FOERST); alle andre av PII-detektorene
      expect(r?.code, name).toBe(name === "card_number" ? "secret_detected" : "pii_detected");
      expect(r?.detail[0] === "person_tenants.status_reason" || name === "card_number", name).toBe(true);
      expect(r?.message, name).not.toContain(value.replace(/ /g, ""));
    }
    // detektorene alene gir typene
    expect(detectPii("kort 4111 1111 1111 1111").map((f) => f.kind)).toEqual(["card_number"]);
    expect(detectPii("NO93 8601 1117 947").map((f) => f.kind)).toEqual(["iban"]);
    expect(detectPii("01019912345").map((f) => f.kind)).toEqual(["national_id_or_account"]);
    expect(detectPii("987654321").map((f) => f.kind)).toEqual(["org_number"]);
    expect(detectPii("+47 912 34 567").map((f) => f.kind)).toEqual(["phone"]);
    expect(detectPii(["ola", "firma.no"].join("@")).map((f) => f.kind)).toEqual(["email"]);
    expect(detectPii("ingenting her, bare 12 og 345").map((f) => f.kind)).toEqual([]);
    // grensene: 7 sifre er ingenting, 8 og 12 sifre er telefon (9 og 11 sammenhengende er org.nr./personnummer), 13-19 er kortnummer, 20 sifre er igjen en telefon-/tallrad
    expect(detectPii("1234567").map((f) => f.kind)).toEqual([]);
    expect(detectPii("12345678").map((f) => f.kind)).toEqual(["phone"]);
    expect(detectPii("123456789012").map((f) => f.kind)).toEqual(["phone"]);
    expect(detectPii("1234567890123").map((f) => f.kind)).toEqual(["card_number"]);
    expect(detectPii("1234567890123456789").map((f) => f.kind)).toEqual(["card_number"]);
    expect(detectPii("12345678901234567890").map((f) => f.kind)).toEqual(["phone"]);
  });

  it("syntetiske verdier og typede kolonner gir IKKE falske positive (selv ikke hex-rader som ligner telefonnumre)", () => {
    expect(scan("[fjernet]")).toBeNull();
    expect(detectPii("u0123456789ab@example.invalid")).toEqual([]);
    expect(detectPii("+01234567890")).toEqual([]);
    expect(detectPii("012345678")).toEqual([]);
    expect(detectPii("00000123456")).toEqual([]);
    expect(detectPii("a@b.example").map((f) => f.kind)).toEqual(["email"]);
    // pseudonymer fra en helt ekte kjoring (flere hundre) har aldri gitt et funn
    const pz = new Pseudonymizer(randomBytes(32));
    let made = 0;
    for (let i = 0; i < 600; i += 1) {
      for (const kind of PSEUDONYM_KINDS) {
        let pseudonym: string;
        try {
          pseudonym = pz.make(kind, `verdi-${i}`);
        } catch (err) {
          // kontonummer har kun 10^6 mulige pseudonymer (6 frie sifre): 600 tilfeldige verdier kolliderer i ca. 16 % av kjoringene (bursdagsparadokset). En kollisjon er et AVSLAG (aldri en stille sammenslaing, testet separat), ikke et PII-funn: hopp over
          if (err instanceof PseudonymCollisionError) continue;
          throw err;
        }
        made += 1;
        expect(isSyntheticPseudonym(kind, pseudonym)).toBe(true);
      }
    }
    expect(made).toBeGreaterThan(PSEUDONYM_KINDS.length * 500);
    // tidsstempel-kolonner skannes ikke som tekst (en dato ligner ellers et telefonnummer)
    expect(() => scanSanitizedExport(tablesWith((rows) => { (rows[0] as Record<string, unknown>)["updated_at"] = "2026-12-01T12:00:00.000Z"; }))).not.toThrow();
  });

  it("hele strukturen skannes (ogsa nøkler): en hemmelighet som ligger i en tabellnøkkel feller eksporten", () => {
    const token = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const t = tablesWith(() => undefined) as Record<string, { rows: Record<string, unknown>[] }>;
    t[token] = { rows: [] };
    expect(() => scanSanitizedExport(t)).toThrow(ExportRefusal);
  });
});

describe("validering av en UBETRODD eksportfil", () => {
  let good: SanitizedExport;
  beforeAll(async () => {
    good = (await build()).artifact;
  });
  const code = (mutate: (a: SanitizedExport & Record<string, unknown>) => void): string => {
    const a = clone(good) as SanitizedExport & Record<string, unknown>;
    mutate(a);
    try {
      validateSanitizedExport(a);
    } catch (e) {
      return (e as ExportRefusal).code;
    }
    return "NO_REFUSAL";
  };
  const row = (a: SanitizedExport, table: string, i = 0): Record<string, unknown> => a.tables[table]?.rows[i] as Record<string, unknown>;

  it("den uendrede filen er gyldig", () => {
    expect(validateSanitizedExport(clone(good)).export_id).toBe(EXPORT_ID);
  });

  it("rot, nøkler, skjema og miljoer: hver avvik har sin kode", () => {
    for (const bad of [null, [], "x", 5]) expect(() => validateSanitizedExport(bad)).toThrow(ExportRefusal);
    expect(code((a) => { a["extra"] = 1; })).toBe("artifact_invalid");
    expect(code((a) => { delete (a as Record<string, unknown>)["checksum"]; })).toBe("artifact_invalid");
    expect(code((a) => { a.schema = "sanitized-export/v2" as never; })).toBe("artifact_invalid");
    expect(code((a) => { a.export_id = "exp_zz"; })).toBe("artifact_invalid");
    expect(code((a) => { a.created_at = "2026-12-01"; })).toBe("artifact_invalid");
    expect(code((a) => { a.source_environment = "staging" as never; })).toBe("artifact_environment_mismatch");
    expect(code((a) => { a.target_environment = "dev" as never; })).toBe("artifact_environment_mismatch");
    expect(code((a) => { a.target_environment = "prod" as never; })).toBe("artifact_environment_mismatch");
  });

  it("allowlist-versjon og -avtrykk maa vaere de gjeldende (en eldre fil er allowlist_stale)", () => {
    expect(code((a) => { a.allowlist_version = "v0"; })).toBe("allowlist_stale");
    expect(code((a) => { a.allowlist_digest = "0".repeat(64); })).toBe("allowlist_stale");
  });

  it("tabeller og kolonner: ukjent/manglende tabell, ukjent/manglende kolonne, feil radform", () => {
    expect(code((a) => { (a.tables as Record<string, unknown>)["secret_refs"] = { rows: [] }; })).toBe("table_not_allowlisted");
    expect(code((a) => { delete (a.tables as Record<string, unknown>)["business_units"]; })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables as Record<string, unknown>)["people"] = { rows: [], extra: 1 }; })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables as Record<string, unknown>)["people"] = { rows: "x" }; })).toBe("artifact_invalid");
    expect(code((a) => { row(a, "people")["epost"] = "x"; })).toBe("column_not_allowlisted");
    expect(code((a) => { delete row(a, "people")["display_name"]; })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables["people"] as { rows: unknown[] }).rows.push("x"); })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables["people"] as { rows: unknown[] }).rows.push([]); })).toBe("artifact_invalid");
  });

  it("verdier: en IKKE-syntetisk verdi i en pseudonymkolonne er en lukket-verdi-feil (ingen ekte navn eller id-er slipper inn), lukkede sett og typer haandheves", () => {
    expect(code((a) => { row(a, "people")["display_name"] = "Ola Nordmann"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "people")["person_id"] = "p-ekte-id"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "tenants")["name"] = "Org 1234"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "tenants")["kind"] = "person"; })).toBe("artifact_invalid"); // formen er lovlig, men kontrollsummen fanger endringen
    expect(code((a) => { row(a, "tenants")["kind"] = "annet"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["role"] = "fri-tekst"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["org_roles"] = ["owner", "gud"]; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["org_roles"] = "owner"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["status_reason"] = "ekte begrunnelse"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["limits"] = { a: 1 }; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["limits"] = null; })).toBe("closed_value_violation");
    // epoken er IKKE en eksportkolonne: en fil som bærer den avvises (en import kan aldri skrive en server-eid teller)
    expect(code((a) => { row(a, "person_tenants")["membership_epoch"] = 7; })).toBe("column_not_allowlisted");
    expect(code((a) => { row(a, "person_tenants")["membership_epoch"] = 0; })).toBe("column_not_allowlisted");
    expect(code((a) => { row(a, "person_tenants")["updated_at"] = "2026-12-01"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "person_tenants")["updated_at"] = null; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "organizations")["jurisdiction"] = "Norge"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "organizations")["registration_id"] = "987654321"; })).toBe("closed_value_violation");
    expect(code((a) => { row(a, "organizations")["security_tier"] = "tier_x"; })).toBe("closed_value_violation");
    // (integrasjon MC-4b x MC-5b) også en lovlig VOKABULARVERDI er en lukket-verdi-feil i en fil: sikkerhetsnivået fjernes alltid (en fil som bærer et ekte nivå er ikke laget av dette gatet)
    for (const tier of ["standard", "elevated", "high", "High", ""]) expect(code((a) => { row(a, "organizations")["security_tier"] = tier; }), `security_tier = ${JSON.stringify(tier)}`).toBe("closed_value_violation");
    expect(code((a) => { row(a, "business_units")["budget_profile"] = "peker"; })).toBe("closed_value_violation");
  });

  it("kontrollsummen fanger enhver endring som ellers er gyldig (en annen syntetisk verdi, en slettet rad, en omrokkert rad)", () => {
    expect(code((a) => { row(a, "people")["person_id"] = "person-x000000000000"; })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables["business_units"] as { rows: unknown[] }).rows.pop(); })).toBe("artifact_invalid");
    expect(code((a) => { (a.tables["people"] as { rows: unknown[] }).rows.reverse(); })).toBe("artifact_invalid");
    expect(code((a) => { row(a, "business_units")["status"] = "archived"; })).toBe("artifact_invalid");
  });

  it("nøyaktig en tenant: en blandet fil (to tenant-rader, eller rader som peker pa en annen tenant) avvises, selv med gyldig kontrollsum", () => {
    const withExtraTenant = clone(good);
    (withExtraTenant.tables["tenants"] as { rows: unknown[] }).rows.push({ ...(row(withExtraTenant, "tenants") as object), tenant_id: "tenant-x000000000001" });
    withExtraTenant.checksum = checksumOf(withExtraTenant.tables);
    expect(() => validateSanitizedExport(withExtraTenant)).toThrow(ExportRefusal);
    const wrongRef = clone(good);
    row(wrongRef, "business_units")["tenant_id"] = "tenant-x000000000002";
    wrongRef.checksum = checksumOf(wrongRef.tables);
    expect((() => { try { validateSanitizedExport(wrongRef); } catch (e) { return (e as ExportRefusal).code; } return null; })()).toBe("artifact_invalid");
  });

  it("radtaket gjelder ogsa ved innlasting", () => {
    const big = clone(good);
    const base = row(big, "business_units");
    (big.tables["business_units"] as { rows: unknown[] }).rows = Array.from({ length: EXPORT_MAX_ROWS_PER_TABLE + 1 }, () => ({ ...base }));
    expect((() => { try { validateSanitizedExport(big); } catch (e) { return (e as ExportRefusal).code; } return null; })()).toBe("row_limit_exceeded");
  });

  it("canonicalJson er uavhengig av nokkelrekkefolge og er stabil for tall, null, lister og streng", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: null, c: "x" }] })).toBe('{"a":[2,{"c":"x","d":null}],"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
});

describe("innlasting i staging (egen database): atomisk, uten overskriving, med revisjon", () => {
  let artifact: SanitizedExport;
  beforeAll(async () => {
    artifact = (await build()).artifact;
  });
  const counts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const t of EXPORT_ALLOWLIST) out[t.table] = (await dst.admin.query(`SELECT count(*)::int AS n FROM ${t.table}`)).rows[0].n as number;
    return out;
  };

  it("dry_run utforer alt og RULLER TILBAKE: tallene er de faktiske, men staging er uendret og ingen revisjon er skrevet", async () => {
    const before = await counts();
    const res = await loadSanitizedExport(dst.admin, artifact, { process_environment: "staging", dry_run: true });
    expect(res.tables).toEqual({ tenants: 1, people: 3, person_tenants: 3, organizations: 1, business_units: 2 });
    expect(await counts()).toEqual(before);
    expect((await dst.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'vault.export_run'")).rows[0].n).toBe(0);
  });

  it("innlasting skriver radene i fremmednokkelrekkefolge, i EN transaksjon, med revisjon (kun tellinger, kontrollsum og faste koder)", async () => {
    const res = await loadSanitizedExport(dst.admin, artifact, { process_environment: "staging", actor: "person-eier" });
    expect(res.total_rows).toBe(10);
    expect(await counts()).toEqual({ tenants: 1, people: 3, person_tenants: 3, organizations: 1, business_units: 2 });
    const tenantId = artifact.tables["tenants"]?.rows[0]?.["tenant_id"];
    expect(res.tenant_id).toBe(tenantId);
    const audit = (await dst.admin.query("SELECT decision, reason, payload, person_id FROM audit_events WHERE type = 'vault.export_run'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ decision: "ALLOW", reason: "sanitized_export_loaded", person_id: "person-eier" });
    expect(audit[0].payload).toMatchObject({ phase: "import", export_id: EXPORT_ID, total_rows: 10, checksum: artifact.checksum, source_environment: "prod", target_environment: "staging" });
    expect(JSON.stringify(audit[0].payload)).not.toMatch(/markor|orgs\//i);
    // dataene i staging er filens (syntetiske) verdier
    const people = (await dst.admin.query("SELECT person_id, display_name FROM people ORDER BY person_id")).rows;
    for (const p of people) {
      expect(isSyntheticPseudonym("person_id", p.person_id)).toBe(true);
      expect(isSyntheticPseudonym("person_name", p.display_name)).toBe(true);
    }
    const pt = (await dst.admin.query("SELECT status, status_reason, limits, org_roles FROM person_tenants WHERE status = 'suspended'")).rows[0];
    expect(pt).toMatchObject({ status_reason: "[fjernet]", limits: {}, org_roles: [] });
  });

  it("medlemskapets epoke (server-eid teller) skrives ALDRI av en import: kilden har en epoke over 1, filen har ingen, og staging faar databasens standardverdi for hver rad", async () => {
    const source = (await src.admin.query("SELECT person_id, membership_epoch::int AS e FROM person_tenants WHERE tenant_id = $1 ORDER BY person_id", [SRC_TENANT])).rows as Array<{ person_id: string; e: number }>;
    expect(Math.max(...source.map((r) => r.e)), "kilderaden som ble endret har en hoyere epoke (databasevakten ker den)").toBeGreaterThan(1);
    expect(JSON.stringify(artifact)).not.toContain("epoch");
    // innlastingens faste INSERT-setning bygges av allowlisten og nevner ingen epoke
    for (const t of EXPORT_ALLOWLIST) for (const c of t.columns) expect(c.name).not.toMatch(/epoch/);
    const target = (await dst.admin.query("SELECT membership_epoch::int AS e FROM person_tenants")).rows as Array<{ e: number }>;
    expect(target.length).toBeGreaterThan(0);
    for (const r of target) expect(r.e).toBe(1);
  });

  it("INGEN ekte verdi finnes noe sted i staging-databasen etter innlasting (sok i alle tekstkolonner i alle importerte tabeller)", async () => {
    const forbidden = [...Object.values(REAL), ...Object.values(REAL_IDS), SRC_TENANT, OTHER_TENANT, REAL.regId];
    for (const t of EXPORT_ALLOWLIST) {
      const res = await dst.admin.query(`SELECT row_to_json(x)::text AS j FROM ${t.table} x`);
      for (const r of res.rows as Array<{ j: string }>) for (const f of forbidden) expect(r.j.includes(f), `${t.table}: ${f}`).toBe(false);
    }
  });

  it("fremmednokler og begrensninger holder i staging (organisasjonens eier er medlem; enhetene peker pa tenanten)", async () => {
    const res = await dst.admin.query("SELECT o.owner_person_id, pt.role FROM organizations o JOIN person_tenants pt ON pt.person_id = o.owner_person_id AND pt.tenant_id = o.tenant_id");
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].role).toBe("owner");
  });

  it("en ny innlasting av samme fil er et avslag (target_conflict), og staging er like uendret (ingen delvis innlasting)", async () => {
    const before = await counts();
    const r = await refusal(loadSanitizedExport(dst.admin, artifact, { process_environment: "staging" }));
    expect(r.code).toBe("target_conflict");
    expect(await counts()).toEqual(before);
    expect((await dst.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'vault.export_run'")).rows[0].n).toBe(1);
  });

  it("en ugyldig fil avvises FOER noe skrives (validering foerst), selv i staging-miljo", async () => {
    const before = await counts();
    const bad = clone(artifact);
    (bad.tables["people"]?.rows[0] as Record<string, unknown>)["display_name"] = "Ola Nordmann";
    expect((await refusal(loadSanitizedExport(dst.admin, bad, { process_environment: "staging" }))).code).toBe("closed_value_violation");
    expect(await counts()).toEqual(before);
  });

  it("en feil midt i innlastingen (en tabell som ikke kan skrives) ruller HELE innlastingen tilbake", async () => {
    // en frisk, uavhengig fil (annen tenant via annet salt) der en person-rad bevisst kolliderer med en eksisterende person-id i staging
    const fresh = (await build({ salt: SALT_B, export_id: `exp_${"cd".repeat(16)}` })).artifact;
    const existingPerson = (await dst.admin.query("SELECT person_id FROM people LIMIT 1")).rows[0].person_id as string;
    const tampered = clone(fresh);
    (tampered.tables["people"]?.rows[0] as Record<string, unknown>)["person_id"] = existingPerson;
    tampered.checksum = checksumOf(tampered.tables);
    const before = await counts();
    const r = await refusal(loadSanitizedExport(dst.admin, tampered, { process_environment: "staging" }));
    expect(r.code).toBe("target_conflict");
    expect(await counts()).toEqual(before); // verken tenanten eller noen annen rad fra den nye filen ble igjen
  });
});

describe("revisjon og signal", () => {
  it("vault.export_run skrives i kilden under tenanten (kun faste koder, tellinger og kontrollsum) - og en feil kastes videre (ingen fil uten revisjonsrad)", async () => {
    const { summary } = await build();
    await auditExportRun(src.admin, SRC_TENANT, "person-eier", summary, { source: "prod", target: "staging" });
    const rows = (await src.admin.query("SELECT decision, reason, payload, person_id FROM audit_events WHERE tenant_id = $1 AND type = 'vault.export_run'", [SRC_TENANT])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "ALLOW", reason: "sanitized_export_created", person_id: "person-eier" });
    expect(rows[0].payload).toMatchObject({ phase: "export", export_id: EXPORT_ID, total_rows: 10, checksum: summary.checksum, tables: summary.tables });
    expect(JSON.stringify(rows[0].payload)).not.toMatch(/markor|kilde-alfa|orgs\//i);
    // en databasefeil KASTES videre (aldri en stille «ok»): filen frigis da ikke
    const broken = { connect: async () => { throw new Error("db down"); } } as unknown as pg.Pool;
    await expect(auditExportRun(broken, SRC_TENANT, "person-eier", summary, { source: "prod", target: "staging" })).rejects.toThrow("db down");
  });

  it("vault.export_refused skrives med DENY, den faste koden og KUN gyldige kolonnenavn (aldri en verdi); signal sendes; en feil i mottakeren sluker", async () => {
    const signals = new RecordingVaultSignalSink();
    const r = new ExportRefusal("closed_value_violation", ["person_tenants.role", "Ola Nordmann verdi", "x".repeat(200)]);
    expect(await auditExportRefusal(src.admin, SRC_TENANT, "person-eier", r, { phase: "export", source_environment: "prod", target_environment: "staging" }, signals, 1234)).toBe(true);
    const rows = (await src.admin.query("SELECT decision, reason, payload FROM audit_events WHERE tenant_id = $1 AND type = 'vault.export_refused'", [SRC_TENANT])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "DENY", reason: "closed_value_violation" });
    expect(rows[0].payload).toEqual({ phase: "export", source_environment: "prod", target_environment: "staging", detail: ["person_tenants.role"] });
    expect(signals.signals).toEqual([{ kind: "export_refused", tenant_id: SRC_TENANT, at_ms: 1234, code: "closed_value_violation" }]);
    const throwing = new RecordingVaultSignalSink({ throwOnEmit: true });
    expect(await auditExportRefusal(src.admin, SRC_TENANT, "person-eier", r, { phase: "export", source_environment: "prod", target_environment: "staging" }, throwing)).toBe(true);
  });

  it("et avslag er BEST EFFORT: en databasefeil kaster aldri; funksjonen sier at raden ikke ble skrevet, og signalet sendes likevel", async () => {
    const signals = new RecordingVaultSignalSink();
    const r = new ExportRefusal("source_environment_not_prod");
    const broken = { connect: async () => { throw new Error("db down"); } } as unknown as pg.Pool;
    expect(await auditExportRefusal(broken, SRC_TENANT, "person-eier", r, { phase: "export", source_environment: null, target_environment: "staging" }, signals)).toBe(false);
    expect(signals.signals.map((s) => s.code)).toEqual(["source_environment_not_prod"]);
    // en tenant-id som ikke er en gyldig signal-id sender ikke noe signal (men kaster heller ikke)
    const quiet = new RecordingVaultSignalSink();
    await auditExportRefusal(broken, "ugyldig id med mellomrom", "person-eier", r, { phase: "import", source_environment: null, target_environment: null }, quiet);
    expect(quiet.signals).toEqual([]);
  });

  it("de lukkede avslagskodene er unike, bare a-z og _, og hver kode i koden er i listen", () => {
    expect(new Set(EXPORT_REFUSAL_CODES).size).toBe(EXPORT_REFUSAL_CODES.length);
    for (const c of EXPORT_REFUSAL_CODES) expect(c).toMatch(/^[a-z_]+$/);
    expect(isExportRefusalCode("noe_annet")).toBe(false);
    expect(isExportRefusalCode(5)).toBe(false);
  });
});
