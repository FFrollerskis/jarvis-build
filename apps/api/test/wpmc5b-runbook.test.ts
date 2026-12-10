import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EXPORT_REFUSAL_CODES, MC_VAULT_V2_ENV, RESOLVER_DENIAL_CODES, ROTATION_DUE_SOON_DAYS, ROTATION_MAX_AGE_DAYS, ROTATION_TRIGGERS, SECRET_REF_STATUSES, VAULT_AUDIT_TYPES, VAULT_JOB_CLASSES, VAULT_SIGNAL_KINDS,
  vaultV2ConfigProblems
} from "@jarvis/contracts";
import { DEFAULT_VAULT_CALL_TIMEOUT_MS, EXPORT_ALLOWLIST, EXPORT_MAX_BYTES, EXPORT_MAX_ROWS_PER_TABLE, PSEUDONYM_KINDS, SWEEP_DEDUPE_MS, SWEEP_FUTURE_SKEW_MS, scanForSecrets, type ExportTreatment } from "@jarvis/core";
import {
  INFISICAL_ORG_VAULT_CAPABILITIES, ORG_IDENTITY_CACHE_MAX_ENTRIES, ORG_IDENTITY_MAX_TOKEN_MS, ORG_IDENTITY_REVOKED_BACKOFF_MS, ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS
} from "@jarvis/tool-gateway";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { runbookSql } from "../../../modules/core/test/support/wpmc5b-runbook-sql.ts";
import { SANITIZED_EXPORT_COMMANDS } from "../src/sanitized-export-cli.ts";
import { VAULT_REFS_COMMANDS } from "../src/vault-refs-cli.ts";
import { VAULT_ROTATION_SWEEP_TIMEOUT_MS } from "../src/vault-v2-wiring.ts";

/**
 * WP-MC5b (K11): runbooken `docs/runbooks/WPMC5B_VAULT_V2.md` er et KONTRAKTSDOKUMENT, ikke prosa: kapabilitetsmatrisen, avslagskodene, rotasjonstabellen, eksport-allowlisten, kommandolistene, revisjonskodene og startproblemene er låst mot koden, hver filsti den
 * nevner finnes, og den påstår aldri noe er `VERIFIED` (kun søkesammendrag og `NOT VERIFIED`). Drifter koden fra dokumentet, blir denne testen rød.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DOC = readFileSync(join(ROOT, "docs/runbooks/WPMC5B_VAULT_V2.md"), "utf8");
const section = (from: string, to: string): string => {
  const a = DOC.indexOf(from);
  const b = DOC.indexOf(to, a + from.length);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return DOC.slice(a, b);
};
/** Tabellrader (uten skille- og overskriftsrader); `\|` i en celle er en vanlig strek. */
const rows = (text: string): string[][] =>
  text.split("\n").filter((l) => l.startsWith("|") && !/^\|[-| ]+\|$/.test(l)).map((l) => l.replace(/\\\|/g, "@@PIPE@@").split("|").slice(1, -1).map((c) => c.trim().replace(/@@PIPE@@/g, "|")));
const codes = (text: string): string[] => [...text.matchAll(/`([a-z][a-z0-9_]+)`/g)].map((m) => m[1] as string);

describe("fiksrunde 1: tallene og faktaene i runbooken er konstantene og atferden i koden", () => {
  it("identitetsbuffer (512), negativ cache (30 s / 5 s), tidsgrenser (10 s, 60 s), dedupe (23 t, 5 min), 5-minuttersgrensen og ENABLE ALWAYS står i dokumentet og er lik koden", () => {
    expect(ORG_IDENTITY_CACHE_MAX_ENTRIES).toBe(512);
    expect(ORG_IDENTITY_REVOKED_BACKOFF_MS).toBe(30_000);
    expect(ORG_IDENTITY_UNAVAILABLE_BACKOFF_MS).toBe(5_000);
    expect(DEFAULT_VAULT_CALL_TIMEOUT_MS).toBe(10_000);
    expect(VAULT_ROTATION_SWEEP_TIMEOUT_MS).toBe(60_000);
    expect(SWEEP_DEDUPE_MS).toBe(23 * 3_600_000);
    expect(SWEEP_FUTURE_SKEW_MS).toBe(5 * 60_000);
    const s5 = section("## 5. Job-scopet identitet", "## 6.");
    for (const needle of ["(512, eldste først)", "30 s", "5 s", "høyst ÉTT forsøk pr vindu", "`#private`"]) expect(s5, needle).toContain(needle);
    const s3 = section("## 3. Register og resolver", "## 4.");
    for (const needle of ["standard 10 s", "`modules/tool-gateway/src/job-scope.ts`", "Ytterste skop vinner", "PARTIAL (ærlig grense)", "`class-d-pipeline.ts:168`", "`watchdog.ts:95`", "Registerfeil i `enforce` (B-L9)"]) expect(s3, needle).toContain(needle);
    const s6 = section("## 6. Rotasjon", "## 7.");
    for (const needle of ["23 timer", "60 s", "`skipped`", "i `finally`"]) expect(s6, needle).toContain(needle);
    const s2 = section("## 2. Modellen", "## 3.");
    for (const needle of ["`ENABLE ALWAYS`", "`session_replication_role = replica`", "ÉN `FOR ALL`-policy per tabell", "`secret_ref_use_invalid`", "5 minutter frem i tid"]) expect(s2, needle).toContain(needle);
    expect(s2).not.toContain("fire policyer");
  });

  it("utrullingen (§10) og eierhandlingene (§13) sier at de eldre hemmelighetene flyttes til Infisical-miljøet = JARVIS_ENV FØR enforce, og at INFISICAL_ENV er eksplisitt", () => {
    const s10 = section("## 10. Utrulling", "## 11.");
    for (const needle of ["flytt/kopier de eldre (uregistrerte) hemmelighetene til Infisical-miljøet = `JARVIS_ENV`", "`infisical_env_missing_for_enforce`", "`legacy_env_from`", "`legacy_env_rebound`", "`vault_infisical_env_missing`", "EKSPLISITT satt"]) expect(s10, needle).toContain(needle);
    const s13 = section("## 13. ", "## 14.");
    expect(s13).toContain("Flytt/kopier de eldre (uregistrerte) hemmelighetene til Infisical-miljøet = `JARVIS_ENV` FØR `enforce`");
    // fiksrunde 1 sier ikke lenger «usatt eller lik»
    expect(DOC).not.toContain("usatt eller lik `JARVIS_ENV`");
  });

  it("CLI-en (§9): dry-run evaluerer utsatte vakter, retire av et navn krever --confirm-name, og revoke peker på revoke_credential", () => {
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const needle of ["`SET CONSTRAINTS ALL IMMEDIATE`", "`--confirm-name <NAVN>`", "`revoke_credential`"]) expect(s9, needle).toContain(needle);
  });

  it("§16 har D-10 til D-14 (fiksrunde 1) og strukturvakten (§8) navngir de nye kopiverktøyene", () => {
    const s16 = DOC.slice(DOC.indexOf("## 16. "));
    for (let i = 10; i <= 14; i += 1) expect(s16, `D-${i}`).toContain(`**D-${i} `);
    const s8 = section("## 8. Sanitert eksport", "## 9.");
    for (const needle of ["`pgcopydb`", "`pgloader`", "`CREATE SUBSCRIPTION`", "`pg_export_snapshot`", "høyst 40 tegn"]) expect(s8, needle).toContain(needle);
  });
});

describe("fiksrunde 2: de nye avsnittene og SQL-blokkene (N-L1 til N-L4) er låst mot koden og migrasjonen", () => {
  const CLI_SOURCE = readFileSync(join(ROOT, "apps/api/src/vault-refs-cli.ts"), "utf8");
  const MIGRATION_174 = readFileSync(join(ROOT, "modules/core/src/db/migrations/174_secret_refs.sql"), "utf8");

  it("bannerlinjen for fiksrunde 2 nevner N-L1 til N-L4", () => {
    const head = DOC.split("\n").slice(0, 10).join("\n");
    expect(head).toContain("**Fiksrunde 2 (2026-12-10, etter delta-reviewen):**");
    for (const needle of ["N-L1", "N-L2", "N-L3", "N-L4"]) expect(head, needle).toContain(needle);
  });

  it("«Rad som ikke lar seg tolke» (§2): advarselen og nødbremsens linje står ordrett som i CLI-en, exit 3, reparasjonen og DEFERRED på vaktnivå er beskrevet, og CLI-en peker på avsnittet", () => {
    const s2 = section("## 2. Modellen", "## 3.");
    expect(s2).toContain("**Rad som ikke lar seg tolke (fiksrunde 2, N-L1).**");
    for (const needle of ["`ADVARSEL`", "`NØDBREMSEN HAR IKKE NÅDD ALLE`", "**exit 3**", "`secret_ref_row_invalid`", "`secret_refs_update_guard`", "**DEFERRED på vaktnivå:**", "de fire `ENABLE ALWAYS`-triggerne røres ikke"]) expect(s2, needle).toContain(needle);
    expect(s2).toContain("-- vault-v2: reparer-rad");
    // CLI-en bruker NØYAKTIG disse linjene og peker på dette avsnittet
    for (const needle of ["ADVARSEL: rader som IKKE lot seg tolke og IKKE er med i dette resultatet:", "NØDBREMSEN HAR IKKE NÅDD ALLE: rader som IKKE lot seg tolke", "Rad som ikke lar seg tolke"]) expect(CLI_SOURCE, needle).toContain(needle);
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const needle of ["`require-rotation`", "exit 3", "`ADVARSEL`", "«Rad som ikke lar seg tolke» i §2"]) expect(s9, needle).toContain(needle);
  });

  it("restore-forbeholdet står i §2 og §11, og SQL-blokkene er de samme fire triggerne som migrasjon 174 gjør ENABLE ALWAYS", () => {
    const s2 = section("## 2. Modellen", "## 3.");
    for (const needle of ["`pg_dump --data-only --disable-triggers`", "`tgenabled = 'A'`", "`tgenabled = 'O'`", "`BackupService.backup`", "`modules/watchdog/test/wpmc5b-fix2-restore.test.ts`", "`docs/runbooks/WPMC13A_SECURITY_EVENT_PLANE.md`"]) expect(s2, needle).toContain(needle);
    const s11 = section("## 11. Rollback", "## 12.");
    for (const needle of ["**Gjenoppretting av databasen (fiksrunde 2, N-L3).**", "`-- vault-v2: kontroll-tgenabled`", "`-- vault-v2: enable-always`", "`--disable-triggers`"]) expect(s11, needle).toContain(needle);
    const fromMigration = [...MIGRATION_174.matchAll(/ALTER TABLE (\w+) ENABLE ALWAYS TRIGGER (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort();
    const fromRunbook = [...runbookSql("enable-always").matchAll(/ALTER TABLE (\w+) ENABLE ALWAYS TRIGGER (\w+);/g)].map((m) => `${m[1]}.${m[2]}`).sort();
    expect(fromMigration).toHaveLength(4);
    expect(fromRunbook).toEqual(fromMigration);
    // kontrollspørringen leser pg_trigger for NØYAKTIG de to tabellene (ikke interne triggere)
    const check = runbookSql("kontroll-tgenabled");
    for (const needle of ["pg_trigger", "tgenabled", "'secret_refs', 'secret_ref_events'", "NOT t.tgisinternal"]) expect(check, needle).toContain(needle);
  });

  it("reparasjonsblokken slår av og på KUN update-vakten (aldri de fire ALWAYS-triggerne) og rører kun created_at/status_changed_at", () => {
    const repair = runbookSql("reparer-rad");
    expect(repair.match(/DISABLE TRIGGER (\w+)/g)).toEqual(["DISABLE TRIGGER secret_refs_update_guard"]);
    expect(repair.match(/ENABLE TRIGGER (\w+)/g)).toEqual(["ENABLE TRIGGER secret_refs_update_guard"]);
    expect(repair).not.toMatch(/ENABLE ALWAYS|DISABLE TRIGGER (ALL|USER)|session_replication_role/);
    expect(repair).toMatch(/SET created_at = [\s\S]*status_changed_at = /);
    expect(repair).not.toMatch(/\b(status|last_rotated_at|last_used_at) =/);
    expect(MIGRATION_174).toContain("CREATE TRIGGER secret_refs_update_guard");
  });

  it("N-L4: jobbklassen er en klassifisering, ikke en tillitsgrense (§3, §13, §15), og Q-F (§16) foreslår skop for løkkene utenfor DailyScheduler", () => {
    const s3 = section("## 3. Register og resolver", "## 4.");
    for (const needle of ["`allowed_job_classes=[interactive]` hindrer ikke api-bakgrunnsløkker", "`apps/api/src/follow-up-push.ts`", "`ChatJobs.sweepDeliveries`", "klassifisering, ikke en tillitsgrense", "`jobContract` (og dermed `background_job`) bygges kun av task-løperne", "(Q-F, §16)"]) expect(s3, needle).toContain(needle);
    expect(s3).not.toContain("det er trygt (fail closed), ikke et hull");
    const s15 = section("## 15. Begrensninger", "## 16.");
    for (const needle of ["`allowed_job_classes=[interactive]` hindrer IKKE api-bakgrunnsløkker", "«Fail closed» gjelder kun refs som KUN tillater `scheduled`", "Q-F i §16"]) expect(s15, needle).toContain(needle);
    expect(section("## 13. ", "## 14.")).toContain("jobbklassen er en klassifisering, ikke en tillitsgrense, N-L4");
    expect(DOC.slice(DOC.indexOf("## 16. "))).toContain("Q-F (fiksrunde 2, N-L4)");
    for (const file of ["apps/api/src/follow-up-push.ts", "apps/api/src/chat-jobs.ts"]) expect(existsSync(join(ROOT, file)), file).toBe(true);
  });

  it("N-L2: §9 sier at migrate-tjenesten får INFISICAL_ENV, og compose-manifestet har den", () => {
    const s9 = section("## 9. CLI-er", "## 10.");
    for (const needle of ["`INFISICAL_ENV` fra `.env` (fiksrunde 2, N-L2)", "falsk `vault_infisical_env_missing`"]) expect(s9, needle).toContain(needle);
    expect(SERVICE_ENV.migrate).toContain("INFISICAL_ENV");
  });
});

describe("struktur og banner", () => {
  it("har statusbanneret øverst: DORMANT, ikke kjørt mot NAS/ekte Infisical, ingenting VERIFIED, D-64 uten kjerneavhengighet, migrasjon 174, flagget", () => {
    const head = DOC.split("\n").slice(0, 8).join("\n");
    for (const needle of ["DORMANT", "IKKE KJØRT MOT NAS-en", "INGENTING ER `VERIFIED`", "CORE_DEPENDENCY_DECISION_REQUIRED=false", "Migrasjon: 174", MC_VAULT_V2_ENV]) expect(head, needle).toContain(needle);
  });

  it("de seksten nummererte seksjonene finnes i rekkefølge", () => {
    let at = -1;
    for (let i = 1; i <= 16; i += 1) {
      const next = DOC.indexOf(`\n## ${i}. `);
      expect(next, `§${i}`).toBeGreaterThan(at);
      at = next;
    }
  });

  it("påstår aldri VERIFIED: kun «NOT VERIFIED», «VERIFIED_OFFICIAL_SEARCH_SNIPPET» og bannerfrasen", () => {
    const stripped = DOC.replace(/NOT VERIFIED/g, "").replace(/VERIFIED_OFFICIAL_SEARCH_SNIPPET/g, "").replace(/INGENTING ER `VERIFIED`/g, "");
    expect(stripped).not.toMatch(/(?<![A-Za-z_])VERIFIED(?![A-Za-z_])/);
  });

  it("ingen hemmelighet i dokumentet (den ene skanneren), og ingen person- eller selskapsnavn-markører", () => {
    expect(scanForSecrets(DOC).findings).toEqual([]);
    expect(DOC).not.toMatch(/MARKOR|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  });

  it("hver filsti dokumentet nevner i kode-spenn finnes (brace-ekspandert; plassholdere hoppes over)", () => {
    const paths = new Set<string>();
    for (const m of DOC.matchAll(/`((?:modules|apps|ops|infra|docs|packages|config)\/[^\s`]+)`/g)) {
      const raw = m[1] as string;
      if (/[<*]/.test(raw)) continue;
      const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(raw);
      if (brace) for (const alt of (brace[2] as string).split(",")) paths.add(`${brace[1]}${alt}${brace[3]}`);
      else paths.add(raw);
    }
    expect(paths.size).toBeGreaterThan(20);
    for (const p of paths) expect(existsSync(join(ROOT, p.replace(/\.$/, ""))) || existsSync(join(ROOT, p.replace(/\/$/, ""))), p).toBe(true);
  });
});

describe("kapabilitetsmatrisen (§12) er låst mot koden", () => {
  it("hver kapabilitet i koden har en rad med samme status, risiko og verifisering (og antallet er likt)", () => {
    const table = rows(section("| Kapabilitet |", "(Matrisen er")).filter((r) => r.length === 4 && r[1] !== "Status");
    expect(table.length).toBe(INFISICAL_ORG_VAULT_CAPABILITIES.length);
    for (const cap of INFISICAL_ORG_VAULT_CAPABILITIES) {
      const row = table.find((r) => r[0] === cap.capability);
      expect(row, cap.capability).toBeDefined();
      expect(row?.slice(1), cap.capability).toEqual([cap.status, cap.risk, cap.verification]);
    }
  });

  it("kun innloggingen og tilgangsstyringen er markert VERIFIED_OFFICIAL_SEARCH_SNIPPET (samme som koden); alt som skriver eller provisjonerer er DEFERRED", () => {
    const verified = INFISICAL_ORG_VAULT_CAPABILITIES.filter((c) => c.verification === "VERIFIED_OFFICIAL_SEARCH_SNIPPET").map((c) => c.capability.split(" ")[0]);
    expect(verified).toEqual(["Innlogging", "Tilgangsstyring"]);
    const lines = section("| Kapabilitet |", "(Matrisen er").split("\n").filter((l) => l.startsWith("|") && l.includes("VERIFIED_OFFICIAL_SEARCH_SNIPPET"));
    expect(lines.length).toBe(2);
    for (const cap of INFISICAL_ORG_VAULT_CAPABILITIES.filter((c) => /^(Skrive|Rotasjon|Provisjonering|Tilgangsstyring)/.test(c.capability))) expect(cap.status, cap.capability).toBe("DEFERRED");
  });

  it("verifiseringsloggen sier at infisical.com ikke var nåbar og at kun søkesammendrag er lest, med datoen", () => {
    const s = section("**Verifisering (2026-12-10):**", "| Kapabilitet |");
    for (const needle of ["ENOTFOUND", "SØKESAMMENDRAG", "universal auth", "unverified", "VERIFIED_OFFICIAL_SEARCH_SNIPPET"]) expect(s, needle).toContain(needle);
  });
});

describe("resolveren, miljøvakten og identiteten (§3-§5)", () => {
  it("avslagskodetabellen (§3) er NØYAKTIG den lukkede listen i koden (tabellen følger regelrekkefølgen), og alle mappes til credential_unavailable", () => {
    const table = rows(section("| Intern avslagskode |", "ALLE åtte mappes")).filter((r) => r[0] !== "Intern avslagskode");
    expect(table.map((r) => r[0]?.replace(/`/g, "")).sort()).toEqual([...RESOLVER_DENIAL_CODES].sort());
    expect(RESOLVER_DENIAL_CODES.length).toBe(8);
    expect(DOC).toContain("ALLE åtte mappes til den ene klientsikre koden `credential_unavailable`");
  });

  it("jobbklassene (§3), statusene (§2) og startproblemene (§4) står i dokumentet", () => {
    const s3 = section("**Jobbklasse:**", "| Intern avslagskode |");
    for (const jc of VAULT_JOB_CLASSES) expect(s3, jc).toContain(`\`${jc}\``);
    const s2 = section("**Status og overganger**", "Skrivetilgang:");
    for (const st of SECRET_REF_STATUSES) expect(s2, st).toContain(`\`${st}\``);
    const s4 = section("## 4. Miljøvakten", "## 5.");
    const problems = new Set([
      ...vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "Enforce" }), ...vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "observe" }), ...vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "production" }),
      ...vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" }), ...vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod" })
    ]);
    expect([...problems].sort()).toEqual(["vault_environment_invalid", "vault_environment_missing", "vault_infisical_env_mismatch", "vault_infisical_env_missing", "vault_mode_invalid"]);
    for (const p of problems) expect(s4, p).toContain(`\`${p}\``);
    expect(s4).toContain("**ingen alias: `production` er ugyldig**");
    for (const w of ["infisical_env_differs_from_jarvis_env", "infisical_env_missing_for_enforce", "vault_unconfigured", "identity_source_not_configured", "legacy_env_rebound"]) expect(s4, w).toContain(`\`${w}\``);
  });

  it("identitetens tak (§5) er konstanten i koden (15 minutter) og kilden er BLOCKED_EXTERNAL", () => {
    expect(ORG_IDENTITY_MAX_TOKEN_MS).toBe(15 * 60_000);
    const s5 = section("## 5. Job-scopet identitet", "## 6.");
    expect(s5).toContain("maks 15 minutter (`ORG_IDENTITY_MAX_TOKEN_MS`)");
    expect(s5).toContain("BLOCKED_EXTERNAL/MC9");
  });

  it("revisjonskodene og signalslagene (§2) er NØYAKTIG listene i koden", () => {
    const s = section("**Revisjon og signaler (K8):**", "## 3.");
    const audit = [...s.matchAll(/`(vault\.[a-z_]+)`/g)].map((m) => m[1]);
    expect([...new Set(audit)].sort()).toEqual([...VAULT_AUDIT_TYPES].sort());
    const signalSentence = s.slice(s.indexOf("Signalporten"));
    const signalKinds = codes(signalSentence.slice(0, signalSentence.indexOf("mottakeren i produksjon"))).filter((c) => (VAULT_SIGNAL_KINDS as readonly string[]).includes(c));
    expect([...new Set(signalKinds)].sort()).toEqual([...VAULT_SIGNAL_KINDS].sort());
  });
});

describe("rotasjonstabellen og utløserne (§6)", () => {
  it("tabellen er NØYAKTIG Day-1-tabellen og varselvinduene i koden (A365/B180/C90/D30; 30/21/14/7), pluss special uten kalender", () => {
    const table = rows(section("| Klasse |", "D er finans")).filter((r) => r[0] !== "Klasse");
    for (const cls of ["A", "B", "C", "D"] as const) {
      const row = table.find((r) => r[0] === cls);
      expect(row?.slice(1), cls).toEqual([String(ROTATION_MAX_AGE_DAYS[cls]), String(ROTATION_DUE_SOON_DAYS[cls])]);
    }
    expect(table.find((r) => r[0] === "special")?.slice(1)).toEqual(["ingen (aldri kalender)", "ingen"]);
    expect(table).toHaveLength(5);
  });

  it("alle seks hendelsesutløsere står i dokumentet", () => {
    const s = section("**Kalenderen er en måling, ikke en sperre**", "Fra `rotation_required`");
    for (const t of ROTATION_TRIGGERS) expect(s, t).toContain(`\`${t}\``);
  });
});

describe("sanitert eksport (§8) er låst mot allowlisten og avslagskodene", () => {
  const label = (t: ExportTreatment): string => {
    switch (t.t) {
      case "pseudonym": return `pseudonym (${t.kind})`;
      case "enum": return `lukket sett (${t.values.join("|")})`;
      case "enum_array": return `lukket sett, liste (${t.values.join("|")})`;
      case "pattern": return `lukket form (${t.re.source})`;
      case "timestamp": return "tidsstempel";
      case "remove": return `fjernes (erstattes av ${typeof t.replacement === "object" && t.replacement !== null ? "{}" : t.replacement === null ? "null" : `"${t.replacement}"`})`;
    }
  };

  it("hver kolonne i allowlisten har NØYAKTIG én rad (tabell, kolonne, behandling) og dokumentet har ingen rader utover dem", () => {
    const table = rows(section("| Tabell | Kolonne | Behandling |", "Avslagskoder (lukket liste")).filter((r) => r.length === 3 && r[0] !== "Tabell");
    const expected = EXPORT_ALLOWLIST.flatMap((t) => t.columns.map((c) => [`\`${t.table}\``, `\`${c.name}\``, label(c.treatment)]));
    expect(table).toEqual(expected);
  });

  it("avslagskodene i dokumentet er NØYAKTIG den lukkede listen i koden", () => {
    const sentence = section("Avslagskoder (lukket liste", "**Strukturvakt**");
    expect(codes(sentence).sort()).toEqual([...EXPORT_REFUSAL_CODES].sort());
  });

  it("pseudonymtypene, takene og saltet er beskrevet likt som i koden", () => {
    expect(EXPORT_MAX_ROWS_PER_TABLE).toBe(20_000);
    expect(EXPORT_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(DOC).toContain("20 000 per tabell og filen til 64 MiB");
    expect(DOC).toContain("32 tilfeldige byte per kjøring");
    expect(PSEUDONYM_KINDS).toContain("email");
    for (const needle of ["example.invalid", "landskode 0", "ingen flagg, ingen miljøvariabel", "`vault.export_run` skrives FØR filen frigis"]) expect(DOC, needle).toContain(needle);
  });
});

describe("kommandoene (§9) er låst mot koden", () => {
  it("hver registerkommando står i kommandotabellen, og ingen kommando i tabellen finnes ikke i koden", () => {
    const table = rows(section("| Kommando | Virkning |", "**Sanitert eksport** (`ops/nas")).filter((r) => r[0] !== "Kommando");
    const documented = table.map((r) => (r[0] as string).replace(/`/g, ""));
    expect(documented).toEqual([...VAULT_REFS_COMMANDS]);
  });

  it("de tre eksportkommandoene er beskrevet, og begge skallene og exit-kodene står i dokumentet", () => {
    const s = section("**Sanitert eksport** (`ops/nas", "## 10.");
    for (const cmd of SANITIZED_EXPORT_COMMANDS) expect(s, cmd).toContain(`\`${cmd}\``);
    for (const code of ["`0` ok/dry-run", "`2` feil bruk/feil bekreftelse", "`3` avvist av reglene eller databasen"]) expect(DOC, code).toContain(code);
    expect(DOC).toContain("ops/nas/vault-refs.sh");
    expect(DOC).toContain("ops/nas/sanitized-export.sh");
  });
});

describe("utrulling, rollback og forslag", () => {
  it("utrullingstabellen (§10) har de fem trinnene AV -> observe -> enforce og sier hva eieren ser i revisjonen", () => {
    const s = section("## 10. Utrulling", "## 11.");
    for (const needle of ["0. AV", "1. Forberedelse", "2. observe", "3. Gjennomgang", "4. enforce", "`vault.would_deny`", "`vault.denied`", "`vault.resolved`", "`JARVIS_ENV=prod` (ikke `production`)"]) expect(s, needle).toContain(needle);
  });

  it("rollback (§11) sier flagg off + restart og at registeret blir liggende", () => {
    const s = section("## 11. Rollback", "## 12.");
    for (const needle of ["`JARVIS_MC_VAULT_V2=off`", "registeret blir liggende", "forover-only"]) expect(s, needle).toContain(needle);
  });

  it("§13 skiller NOT VERIFIED, BLOCKED_EXTERNAL og DEFERRED, og §16 har D-forslag, spørsmål og matriselinjer for VT1, VT3, VT4, VT5 og VT6", () => {
    const s13 = section("## 13. ", "## 14.");
    for (const needle of ["NOT VERIFIED", "BLOCKED_EXTERNAL", "DEFERRED/PARTIAL"]) expect(s13, needle).toContain(needle);
    const s16 = DOC.slice(DOC.indexOf("## 16. "));
    for (let i = 1; i <= 9; i += 1) expect(s16, `D-${i}`).toContain(`**D-${i} `);
    for (const q of ["Q-A", "Q-B", "Q-C", "Q-D", "Q-E"]) expect(s16, q).toContain(q);
    for (const vt of ["VT1", "VT3", "VT4", "VT5", "VT6"]) expect(s16, vt).toContain(vt);
  });

  it("MC13a-krokene (§14) er bare listet (ingen kode): hver signaltype er nevnt", () => {
    const s = section("## 14. ", "## 15.");
    for (const kind of VAULT_SIGNAL_KINDS) expect(s, kind).toContain(`\`${kind}\``);
    expect(s).toContain("ikke bygget");
  });
});
