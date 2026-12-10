import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IDP_HEALTH_STATES, ORG_SESSION_GRANT_DENIAL_REASONS, ORG_SWITCH_DENIAL_CODES, orgSessionsConfigProblems, switchRequiresStepUp } from "@jarvis/contracts";

/**
 * WP-MC3: dokumentvakt for `docs/runbooks/WPMC3_ORG_SESSIONS.md`. Runbooken er en del av leveransen (utrulling AV -> PÅ, rollback, NAS-trinn, ærlig NOT VERIFIED/DEFERRED/PARTIAL) og skal ikke råtne:
 *  - den har de påkrevde seksjonene i fast rekkefølge,
 *  - hver kode-/skriptsti den nevner finnes, og hver `wpmc3-*`-test den peker på finnes,
 *  - den nevner alle avslagskoder, grunner, IdP-tilstander, revisjonstyper, flagg og ruter som koden faktisk har (en ny verdi i koden uten dokumentasjon feiler),
 *  - den er ærlig (NOT VERIFIED, DEFERRED/PARTIAL, ingen sletteutførelse/MC-13a-kode) og har ingen plassholdere, e-postadresser eller personnavn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC3_ORG_SESSIONS.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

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
  it("har de påkrevde seksjonene i fast rekkefølge (§8 = Rollback, §11 = Mutanter, §12 = begrensninger/NOT VERIFIED)", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(headings.find(([n]) => n === 3)?.[1]).toBe("Sekvenser");
    expect(headings.find(([n]) => n === 4)?.[1]).toMatch(/Step-up-tabellen/);
    expect(headings.find(([n]) => n === 5)?.[1]).toMatch(/IdP-degradert regel/);
    expect(headings.find(([n]) => n === 6)?.[1]).toMatch(/Flagg og oppstart/);
    expect(headings.find(([n]) => n === 7)?.[1]).toMatch(/Utrulling AV -> PÅ/);
    expect(headings.find(([n]) => n === 8)?.[1]).toBe("Rollback");
    expect(headings.find(([n]) => n === 9)?.[1]).toMatch(/MC-13a-kroker/);
    expect(headings.find(([n]) => n === 11)?.[1]).toBe("Mutanter");
    expect(headings.find(([n]) => n === 12)?.[1]).toMatch(/NOT VERIFIED/);
    // migrasjonen peker på runbooken
    expect(read("modules/core/src/db/migrations/162_session_grant_org_binding.sql")).toContain("docs/runbooks/WPMC3_ORG_SESSIONS.md");
  });

  it("er ærlig: status NOT VERIFIED, flagg AV = main, D-64 uberørt, DEFERRED/PARTIAL er navngitt, og ingen plassholdere", () => {
    expect(doc).toMatch(/IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`/);
    expect(doc).toContain("`JARVIS_MC_ORG_SESSIONS`");
    expect(doc).toContain("**flagg AV = main**");
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    for (const text of [
      "**DEFERRED: IdP-helse-wiring**",
      "**DEFERRED: `policy_version`-fylling = MC-7.**",
      "**DEFERRED: IdP-innlogging -> grant**",
      "**PARTIAL: vedlegg/artefakter (K6).**",
      "INGEN MC-13a-kode finnes i denne pakken"
    ]) expect(doc, text).toContain(text);
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(12_000);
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

  it("hver `wpmc3-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc3-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(6);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
  });

  it("nevner ALLE avslagskodene for switch, de tre nye grant-grunnene og de tre IdP-tilstandene", () => {
    for (const code of ORG_SWITCH_DENIAL_CODES) expect(doc, code).toContain(`\`${code}\``);
    // ti fra MC-3 + `company_locked` fra WP-MC4b (Company Lock i `enforce`)
    expect(ORG_SWITCH_DENIAL_CODES).toHaveLength(11);
    for (const reason of ORG_SESSION_GRANT_DENIAL_REASONS) expect(doc, reason).toContain(`\`${reason}\``);
    for (const state of IDP_HEALTH_STATES) expect(doc, state).toContain(`\`${state}\``);
    for (const text of ["`reauthorization_required`", "`switch_denied`", "`step_up_required`", "`idp_degraded`", "`unknown_membership`"]) expect(doc, text).toContain(text);
  });

  it("nevner de tre revisjonstypene, begge rutene, begge flaggene og oppstartsmeldingene", () => {
    for (const text of [
      "`session.org_grant_issued`", "`session.org_switch`", "`session.org_switch_denied`", "`session_grant.denied`",
      "`POST /session/switch-org`", "`GET /me/memberships`", "`JARVIS_MC_ORG_SESSIONS`", "`JARVIS_MC_SWITCH_STEPUP`", "`JARVIS_MC_MEMBERSHIP_V2`",
      "`mc_org_sessions_enabled`", "`mc_org_sessions_config_invalid_refusing_to_start`", "`mc_org_sessions_startup_failed_refusing_to_start`"
    ]) expect(doc, text).toContain(text);
    // konfigurasjonsproblemene koden kan gi er de dokumenterte reglene (PÅ krever medlemskap v2; ukjent step-up-verdi)
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true" })).toEqual(["org_sessions_requires_membership_v2"]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: "alway" })).toEqual(["switch_stepup_value_invalid"]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_SWITCH_STEPUP: "alway" })).toEqual([]);
  });

  it("step-up-tabellen i §4 er det funksjonen faktisk gjør (hver rad)", () => {
    const own = { ownership_relation: "owner_controlled", security_tier: null };
    const active = { auth_strength: "active" };
    const member = { status: "active" };
    expect(switchRequiresStepUp(active, member, own, "always")).toBe(true);
    expect(switchRequiresStepUp(active, null, own)).toBe(true);
    expect(switchRequiresStepUp({ auth_strength: "passive" }, member, own)).toBe(true);
    expect(switchRequiresStepUp({ auth_strength: "bogus" }, member, own)).toBe(true);
    expect(switchRequiresStepUp(active, member, null)).toBe(false);
    expect(switchRequiresStepUp(active, member, { ownership_relation: "external", security_tier: null })).toBe(true);
    expect(switchRequiresStepUp(active, member, { ownership_relation: "something_else", security_tier: null })).toBe(true);
    expect(switchRequiresStepUp(active, member, { ownership_relation: "owner_controlled", security_tier: "" })).toBe(true);
    expect(switchRequiresStepUp(active, member, own)).toBe(false);
    expect(switchRequiresStepUp({ auth_strength: "signed" }, member, own)).toBe(false);
    for (const text of ["`JARVIS_MC_SWITCH_STEPUP=always`", "`passive`", "`external`", "`security_tier`", "`owner_controlled`", "`ownerStepUpDenial`"]) expect(doc, text).toContain(text);
  });

  it("§14.2-tabellen: taket per tilstand og de forbudte radene står i dokumentet", () => {
    for (const text of ["tak **A og B**", "tak **kun A** (lesing)", "nye høyrisiko-sesjoner", "nye brukere/medlemskap", "recovery", "passkey-innrullering", "fail_closed: true", "`class_ceiling`", "`newSessionDecision`", "`orgSessionCapabilities(grant, idpState)`"]) expect(doc, text).toContain(text);
  });

  it("flaggene står i .env.example, compose (api og worker) og service-env; AV-garantiene og rollback er beskrevet", () => {
    const env = read(".env.example");
    expect(env).toContain("# JARVIS_MC_ORG_SESSIONS=true");
    expect(env).toContain("JARVIS_MC_SWITCH_STEPUP");
    const compose = read("infra/local/docker-compose.yml");
    expect(compose.match(/JARVIS_MC_ORG_SESSIONS: "\$\{JARVIS_MC_ORG_SESSIONS:-\}"/g)).toHaveLength(2);
    expect(compose.match(/JARVIS_MC_SWITCH_STEPUP: "\$\{JARVIS_MC_SWITCH_STEPUP:-\}"/g)).toHaveLength(2);
    expect(read("infra/local/service-env.mjs")).toContain("JARVIS_MC_ORG_SESSIONS");
    for (const text of ["en ren slutt-på-bruk", "**Umiddelbar tilbakerulling = flagget AV:**", "Ingen down-migrasjon", "nekter å starte"]) expect(doc, text).toContain(text);
  });

  it("begrunnelsen for «ingen radlås» og at migrasjonen er expand-only står i dokumentet - og stemmer med koden", () => {
    expect(doc).toContain("**Ingen radlås:**");
    expect(doc).toContain("`SELECT ... FOR SHARE` krever UPDATE-rettighet");
    const sql = read("modules/core/src/db/migrations/162_session_grant_org_binding.sql");
    expect(sql).toMatch(/ADD COLUMN membership_epoch bigint,/);
    expect(sql).toMatch(/ADD COLUMN policy_version\s+integer;/);
    expect(doc).toContain("kun to `ADD COLUMN` (nullable, ingen standardverdi) og to `CHECK`");
  });
});
