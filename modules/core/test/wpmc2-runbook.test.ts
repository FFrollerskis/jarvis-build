import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ORG_LIFECYCLE_REQUIREMENTS, ORG_LIFECYCLE_STATES, ORG_ROLES, ORG_ROLES_DAY1_ACTIVE, MEMBERSHIP_STATUS_PAIRS, ORG_LIFECYCLE_PAIRS } from "@jarvis/contracts";

/**
 * WP-MC2: dokumentvakt for `docs/runbooks/WPMC2_ORG_SCHEMA.md`. Runbooken er en del av leveransen (utrulling AV -> PÅ, bakfylling, rollback, NAS-trinn, ærlig NOT VERIFIED) og skal ikke råtne:
 *  - den har de påkrevde seksjonene (migrasjonens kommentar peker på §10 = rollback),
 *  - hver kode-/skriptsti den nevner finnes, og hver `wpmc2-*`-test den peker på finnes,
 *  - den nevner alle tilstander, roller, statusoverganger og eier-CLI-kommandoer som koden faktisk har (en ny verdi i koden uten dokumentasjon feiler),
 *  - den er ærlig (NOT VERIFIED, ingen sletteutførelse, kjente begrensninger) og har ingen plassholdere, e-postadresser eller personnavn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC2_ORG_SCHEMA.md"), "utf8");

function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  return m === null ? [path] : (m[2] as string).split(",").flatMap((alt) => expandBraces(`${m[1]}${alt}${m[3]}`));
}

function findTest(name: string): boolean {
  const roots = ["apps", "modules", "packages", "ops"].map((r) => join(ROOT, r));
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (walk(full)) return true;
      } else if (entry === `${name}.test.ts` || entry === `${name}.test.mjs`) return true;
    }
    return false;
  };
  return roots.some(walk);
}

describe("struktur og ærlighet", () => {
  it("har de påkrevde seksjonene i fast rekkefølge, og §10 er rollback (migrasjon 160 peker på den)", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(headings.find(([n]) => n === 10)?.[1]).toBe("Rollback");
    expect(headings.find(([n]) => n === 7)?.[1]).toMatch(/Utrulling AV -> PÅ/);
    expect(headings.find(([n]) => n === 8)?.[1]).toMatch(/Bakfylling/);
    expect(headings.find(([n]) => n === 9)?.[1]).toMatch(/NAS-trinn/);
    expect(headings.find(([n]) => n === 13)?.[1]).toMatch(/NOT VERIFIED/);
    expect(readFileSync(join(ROOT, "modules/core/src/db/migrations/160_org_profile_membership_v2.sql"), "utf8")).toContain("WPMC2_ORG_SCHEMA.md §10");
  });

  it("er ærlig: status NOT VERIFIED, flagg AV = main, ingen sletteutførelse, D-64 uberørt, og ingen plassholdere", () => {
    expect(doc).toMatch(/IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`/);
    expect(doc).toContain("`JARVIS_MC_MEMBERSHIP_V2`");
    expect(doc).toContain("**flagg AV = main**");
    expect(doc).toContain("INGEN sletteutførelse");
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    expect(doc).toContain("Erasure dekker IKKE `org_lifecycle_events`");
    expect(doc).not.toMatch(/PLASSHOLDER|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(8_000);
  });

  it("har ingen e-postadresser, telefonnumre, URL-er med brukernavn eller personnavn (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/);
    expect(doc).not.toMatch(/\+?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}\b(?!\d)/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"));
    expect(doc).not.toMatch(forbidden);
  });
});

describe("dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes)", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThan(15); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it("hver `wpmc2-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc2-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(10);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
  });

  it("nevner alle tilstander, roller (og at kun Day-1 er aktive), medlemskapsoverganger, livssyklusparene og kravene", () => {
    for (const state of ORG_LIFECYCLE_STATES) expect(doc, state).toContain(`\`${state}\``);
    for (const role of ORG_ROLES) expect(doc, role).toContain(`\`${role}\``);
    for (const role of ORG_ROLES_DAY1_ACTIVE) expect(doc, role).toMatch(new RegExp(`\`${role}\`.*Day-1 aktive|Day-1 aktive.*\`${role}\``));
    for (const pair of MEMBERSHIP_STATUS_PAIRS) expect(doc, pair).toContain(`\`${pair}\``);
    expect(ORG_LIFECYCLE_PAIRS).toHaveLength(10);
    expect(doc).toContain("10 par");
    for (const [pair, requirement] of Object.entries(ORG_LIFECYCLE_REQUIREMENTS)) {
      const to = pair.split(">")[1] as string;
      expect(doc, pair).toContain(`\`${to}\``);
      for (const fact of requirement.facts) expect(doc, `${pair}:${fact}`).toContain(`\`${fact}\``);
    }
    expect(doc).toContain("karens (30 dager, beregnet av databasen - aldri attestert)");
  });

  it("dokumenterer alle eier-CLI-kommandoene i skriptet og i kommandolisten, og provisjoneringsflaggene", () => {
    const script = readFileSync(join(ROOT, "ops/nas/org-admin.sh"), "utf8");
    const commands = /status\|backfill\|lifecycle\|member-status\|member-roles\|member-limits\|member-validity/.exec(script)?.[0]?.split("|") ?? [];
    expect(commands).toHaveLength(7);
    for (const command of commands) expect(doc, command).toContain(`ops/nas/org-admin.sh ${command}`);
    for (const flag of ["--tenant-owner", "--tenant-owner-name", "--legal-name", "--registration-id", "--jurisdiction"]) expect(doc, flag).toContain(flag);
    for (const table of ["organizations", "person_tenants", "org_lifecycle_events", "business_units"]) expect(doc, table).toContain(`\`${table}\``);
    for (const migration of ["160_org_profile_membership_v2.sql", "161_org_profile_backfill.sql"]) {
      expect(existsSync(join(ROOT, "modules/core/src/db/migrations", migration)), migration).toBe(true);
      expect(doc, migration).toContain(migration);
    }
  });

  it("flagget står i .env.example, compose og service-env, og runbooken beskriver både AV og PÅ og vakten", () => {
    expect(readFileSync(join(ROOT, ".env.example"), "utf8")).toContain("# JARVIS_MC_MEMBERSHIP_V2=true");
    expect(readFileSync(join(ROOT, "infra/local/docker-compose.yml"), "utf8").match(/JARVIS_MC_MEMBERSHIP_V2: "\$\{JARVIS_MC_MEMBERSHIP_V2:-\}"/g)).toHaveLength(3);
    expect(doc).toContain("external_tenant_in_owner_tenants");
    expect(doc).toContain("mc_membership_v2_enabled");
    expect(doc).toContain("org_write_denied:suspended");
    expect(doc).toContain("`unknown_membership`");
  });
});

describe("fiks-runde 1: dokumentet beskriver det koden faktisk gjør (og det den IKKE gjør)", () => {
  const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

  it("det delte medlemskapsfragmentet, tenant-katalogfilteret og /tasks/submit-porten står i dokumentet - og finnes i koden", () => {
    expect(read("modules/core/src/services/identity-service.ts")).toContain("export const USABLE_MEMBERSHIP_SQL");
    expect(read("modules/core/src/services/tenant-catalog.ts")).toContain("export function setBusinessTenantCatalogFilter");
    expect(read("apps/api/src/server.ts")).toContain("orgWriteGate");
    for (const text of ["USABLE_MEMBERSHIP_SQL", "PgDeviceRegistry.approverFor", "DeviceEnrollmentService", "/tasks/submit", "listBusinessTenantIds", "listAllTenantIds"]) expect(doc, text).toContain(text);
  });

  it("databasevaktene fra fiks-runde 1 (INSERT-vakter, karens, lifecycle_changed_at) står i dokumentet og finnes i migrasjon 160", () => {
    const migration = read("modules/core/src/db/migrations/160_org_profile_membership_v2.sql");
    for (const name of ["organizations_insert_guard", "org_lifecycle_events_insert_guard", "org_cooling_off_not_elapsed", "org_lifecycle_changed_at_not_writable"]) expect(migration, name).toContain(name);
    for (const text of ["organizations_insert_guard", "org_lifecycle_events_insert_guard", "720 timer", "lifecycle_changed_at"]) expect(doc, text).toContain(text);
    // fiks-runde 2: begge INSERT-vaktene har fast search_path (pg_temp sist) og hendelsestidspunktet er innsettingsøyeblikket; dokumentet sier det og migrasjonen gjør det
    expect(migration.match(/LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS/g) ?? []).toHaveLength(2);
    expect(migration).toContain("occurred_at     timestamptz NOT NULL DEFAULT clock_timestamp()");
    expect(migration).toContain("NEW.occurred_at := clock_timestamp();");
    for (const text of ["`pg_temp`-skygging er stengt", "SET search_path = pg_catalog, public, pg_temp", "`clock_timestamp()`", "Hendelsesvakten serialiserer ikke"]) expect(doc, text).toContain(text);
  });

  it("det livssyklusen IKKE stenger er nevnt eksplisitt (DEFERRED, ikke stille): webhooks, chat-/minnepersistens, referanselesere, og eierhandlingen om eksterne organisasjoner før MC-9", () => {
    for (const text of ["IKKE stengt", "webhook", "chat- og minnepersistens", "MC-9", "EIERHANDLING", "EKSTERNE organisasjoner", "`assertMember`", "`isEnrolled`", "`membership_epoch` (MC-7 må vite)"]) expect(doc, text).toContain(text);
    // eierhandlingen står som en HEL setning (ikke bare enkeltord, som også finnes i §13), og referanselesernes TILGANGSKONTROLL (family/service.ts) er beskrevet riktig
    expect(doc).toContain("**EIERHANDLING - ikke slå flagget PÅ for EKSTERNE organisasjoner i produksjon før MC-9 er levert.**");
    expect(doc).toContain("`modules/context/src/family/service.ts` er annerledes:");
    expect(doc).toContain("er en TILGANGSKONTROLL");
    // advarselen om at tilbakerulling (flagg AV) fjerner vakten står både i runbooken og i .env.example
    expect(doc).toContain("ADVARSEL 2 (vakten mot ekstern tenant forsvinner)");
    expect(read(".env.example")).toMatch(/ADVARSEL \(tilbakerulling\)[\s\S]{0,400}JARVIS_OWNER_EXTRA_TENANTS/);
    expect(read(".env.example")).toMatch(/ADVARSEL \(ekstern organisasjon\)[\s\S]{0,200}MC-9/);
  });

  it("kontrollspørringene i §8 har ingen vakuøs HAVING count(*) = 0 (en gruppe har alltid minst én rad)", () => {
    expect(doc).not.toMatch(/HAVING count\(\*\) = 0/);
    expect(doc).toContain("NOT EXISTS (SELECT 1 FROM org_lifecycle_events");
  });

  it("opplysningene om base-SHA er ikke foreldet (ingen hardkodet gammel base i status-linjene)", () => {
    expect(doc).not.toContain("257b06c0");
  });
});
