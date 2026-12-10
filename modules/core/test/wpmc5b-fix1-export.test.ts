import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExportRefusal, EXPORT_ALLOWLIST, buildSanitizedExport, validateSanitizedExport, type SanitizedExport } from "../src/index.ts";
import { startMc3Db, type Mc3Db } from "./support/wpmc3-fix1-db.ts";

/**
 * WP-MC5b fiksrunde 1 (testhull G23 og A07, INFO om `table_not_allowlisted`): eksporten kjorer ogsa med en IKKE-superbruker-rolle (RLS-konteksten `jarvis.tenant_id` er det som gir radene, sa en feil tenant i `set_config` gir ingen rader);
 * en rolle utenfor den lukkede listen (`admin`) feller innlasting; og et tabellnavn fra en ubetrodd fil gjengis aldri ubegrenset i avslaget.
 * Rod-forst: mot 4581553a bestod en eksport med feil `set_config` fordi alle tester brukte en superbruker-pool (RLS omgatt).
 */
const SRC_TENANT = "tenant-fix1-kilde";
const OTHER_TENANT = "tenant-fix1-annen";
const SALT = Buffer.alloc(32, 5);
const NOW = new Date("2026-12-01T12:00:00.000Z");
const EXPORT_ID = `exp_${"cd".repeat(16)}`;

let src: Mc3Db;

async function seed(db: Mc3Db): Promise<void> {
  const q = (text: string, params: unknown[] = []) => db.admin.query(text, params);
  await q("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'MARKOR-ORG-EN', 'business'), ($2, 'MARKOR-ORG-TO', 'business')", [SRC_TENANT, OTHER_TENANT]);
  await q("INSERT INTO people (person_id, display_name) VALUES ('p-fix1-a', 'MARKOR-PERSON-A'), ('p-fix1-b', 'MARKOR-PERSON-B'), ('p-fix1-c', 'MARKOR-PERSON-C')");
  await q("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('p-fix1-a', $1, 'owner'), ('p-fix1-b', $1, 'member'), ('p-fix1-c', $2, 'owner')", [SRC_TENANT, OTHER_TENANT]);
  await q("INSERT INTO organizations (org_id, tenant_id, name, legal_name, registration_id, jurisdiction, ownership_relation, owner_person_id) VALUES ('org-fix1', $1, 'MARKOR-ORG-EN', 'MARKOR-JURIDISK', '123456789', 'NO', 'external', 'p-fix1-a')", [SRC_TENANT]);
  await q("INSERT INTO business_units (business_unit_id, tenant_id, name) VALUES ('bu-fix1-1', $1, 'MARKOR-ENHET-1'), ('bu-fix1-2', $1, 'MARKOR-ENHET-2')", [SRC_TENANT]);
}

const input = (over: Partial<Parameters<typeof buildSanitizedExport>[1]> = {}): Parameters<typeof buildSanitizedExport>[1] => ({
  tenant_id: SRC_TENANT, process_environment: "prod", target_environment: "staging", salt: SALT, export_id: EXPORT_ID, now: NOW, ...over
});
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const rowCounts = (a: SanitizedExport): Record<string, number> => Object.fromEntries(Object.entries(a.tables).map(([name, t]) => [name, t.rows.length]));

beforeAll(async () => {
  src = await startMc3Db("mc5b-fix1-exp");
  await seed(src);
}, 300_000);
afterAll(async () => {
  await src?.stop();
}, 120_000);

describe("G23: eksporten med en IKKE-superbruker-rolle (RLS-konteksten er det som gir radene)", () => {
  it("runtime-rollen (NOSUPERUSER, NOBYPASSRLS) gir de samme radene som admin; kun den ene tenantens rader er med", async () => {
    const asAdmin = (await buildSanitizedExport(src.admin, input())).artifact;
    const asRuntime = (await buildSanitizedExport(src.app, input())).artifact;
    expect(rowCounts(asRuntime)).toEqual({ tenants: 1, people: 2, person_tenants: 2, organizations: 1, business_units: 2 });
    expect(rowCounts(asRuntime)).toEqual(rowCounts(asAdmin));
    expect(asRuntime.checksum).toBe(asAdmin.checksum);
    // den andre tenanten er aldri med (heller ikke dens person)
    const text = JSON.stringify(asRuntime);
    expect(text).not.toContain(OTHER_TENANT);
    expect(text).not.toContain("p-fix1-c");
    expect(text).not.toContain("MARKOR");
  });

  it("en tenant som ikke er synlig i RLS-konteksten gir tenant_not_found (ikke en tom eksport)", async () => {
    await expect(buildSanitizedExport(src.app, input({ tenant_id: "tenant-fix1-finnes-ikke" }))).rejects.toMatchObject({ code: "tenant_not_found" });
  });
});

describe("A07: en rolle utenfor den lukkede listen er aldri tillatt (innlasting)", () => {
  const roleColumn = EXPORT_ALLOWLIST.find((t) => t.table === "person_tenants")?.columns.find((c) => c.name === "role");

  it("allowlisten har NOYAKTIG owner|member|delegate for `role` (ingen admin: org-rollene er en egen kolonne med en egen, bredere liste)", () => {
    // databasen har ingen CHECK pa `role` (kolonnen er fri tekst), sa den lukkede listen i allowlisten er den ENE sperren mot en uventet rolle i en innlastet fil
    expect(roleColumn?.treatment).toEqual({ t: "enum", values: ["owner", "member", "delegate"] });
    const orgRoles = EXPORT_ALLOWLIST.find((t) => t.table === "person_tenants")?.columns.find((c) => c.name === "org_roles");
    expect(orgRoles?.treatment).toMatchObject({ t: "enum_array" });
  });

  it("en eksportfil med role = admin (eller en annen verdi) feller innlasting som closed_value_violation (kun tabell.kolonne i meldingen)", async () => {
    const { artifact } = await buildSanitizedExport(src.admin, input());
    for (const bad of ["admin", "Owner", "root", ""]) {
      const doctored = clone(artifact);
      (doctored.tables["person_tenants"]!.rows[0] as Record<string, unknown>)["role"] = bad;
      const raw = JSON.parse(JSON.stringify(doctored)) as Record<string, unknown>;
      // kontrollsummen er beregnet FOR endringen: en riktig sum for den endrede filen kreves for at formkontrollen (ikke summen) skal avgjore
      const err = (() => { try { validateSanitizedExport(raw); } catch (e) { return e as ExportRefusal; } return null; })();
      expect(err, bad).toBeInstanceOf(ExportRefusal);
      expect(["closed_value_violation", "artifact_invalid"]).toContain(err?.code);
      expect(err?.message).not.toContain("admin");
    }
    const adminOnly = clone(artifact);
    (adminOnly.tables["person_tenants"]!.rows[0] as Record<string, unknown>)["role"] = "admin";
    const err = (() => { try { validateSanitizedExport(adminOnly); } catch (e) { return e as ExportRefusal; } return null; })();
    expect(err?.code).toBe("closed_value_violation");
    expect(err?.detail).toEqual(["person_tenants.role"]);
  });
});

describe("INFO: table_not_allowlisted gjengir aldri et ubegrenset tabellnavn fra filen", () => {
  it("navnet kuttes til 40 tegn og kun [A-Za-z0-9_] (resten blir ?), og en hemmelighetsliknende nokkel havner aldri hel i meldingen", async () => {
    const { artifact } = await buildSanitizedExport(src.admin, input());
    const doctored = clone(artifact);
    const canary = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
    (doctored.tables as Record<string, unknown>)[`${canary}-${"x".repeat(5000)} med mellomrom/og\nlinjeskift`] = { rows: [] };
    const err = (() => { try { validateSanitizedExport(doctored); } catch (e) { return e as ExportRefusal; } return null; })();
    expect(err?.code).toBe("table_not_allowlisted");
    expect(err?.detail.length).toBe(1);
    expect(err?.detail[0]!.length).toBeLessThanOrEqual(40);
    expect(err?.detail[0]).toMatch(/^[A-Za-z0-9_?]+$/);
    expect(err?.message.length).toBeLessThan(120);
    expect(err?.message).not.toContain(canary);
    // et kort, vanlig navn er uendret (feilsoking)
    const short = clone(artifact);
    (short.tables as Record<string, unknown>)["extra_tabell"] = { rows: [] };
    const e2 = (() => { try { validateSanitizedExport(short); } catch (e) { return e as ExportRefusal; } return null; })();
    expect(e2?.detail).toEqual(["extra_tabell"]);
  });
});
