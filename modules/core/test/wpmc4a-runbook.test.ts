import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTION_RISK_CLASSES, DEFAULT_DEVICE_TRUST_POLICY, DEVICE_TRUST_ACTORS, DEVICE_TRUST_AUDIT_TYPES, DEVICE_TRUST_CLASS_TABLE, DEVICE_TRUST_DENIAL_REASONS, DEVICE_TRUST_REASON_CODES, DEVICE_TRUST_SIGNAL_KINDS,
  DEVICE_TRUST_SOURCES, DEVICE_TRUST_STATES, MC_DEVICE_TRUST_ENV, POSTURE_EVIDENCE_KINDS, POSTURE_SOURCES, deviceTrustConfigProblems, deviceTrustMode
} from "@jarvis/contracts";

/**
 * WP-MC4a: dokumentvakt for `docs/runbooks/WPMC4A_DEVICE_TRUST.md`. Runbooken er en del av leveransen (utrulling AV -> observe -> enforce, revoke-all på NAS, rollback, ærlig NOT VERIFIED/DEFERRED/PARTIAL) og skal ikke råtne:
 *  - den har de påkrevde seksjonene i fast rekkefølge,
 *  - hver kode-/skriptsti den nevner finnes, og hver `wpmc4a-*`-test den peker på finnes,
 *  - tabellene (tilstand x klasse, standardpolicy, levetider) er det koden faktisk har, og den nevner alle koder, kilder, årsaker, revisjonstyper, flagget og oppstartsmeldingene koden faktisk har (en ny verdi i koden uten dokumentasjon feiler),
 *  - den er ærlig (NOT VERIFIED, DEFERRED/PARTIAL, ingen MC-13a-kode) og har ingen plassholdere, e-postadresser eller personnavn.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC4A_DEVICE_TRUST.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const DAY_MS = 24 * 60 * 60 * 1000;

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

/** Teksten i seksjon `n` (fra overskriften til neste `## `). */
function section(n: number): string {
  const start = doc.search(new RegExp(`^## ${n}\\. `, "m"));
  expect(start, `seksjon ${n} finnes`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 3);
  const next = rest.search(/^## \d+\. /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Radene i en markdown-tabell som starter med et gitt prefiks, som celler uten backticks. */
function rowsStartingWith(text: string, prefix: RegExp): string[][] {
  return text.split("\n").filter((l) => l.startsWith("|") && prefix.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim().replaceAll("`", "")));
}

describe("struktur og ærlighet", () => {
  it("har de påkrevde seksjonene i fast rekkefølge (§9 = Rollback, §11 = Mutanter, §12 = begrensninger/NOT VERIFIED)", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(headings.find(([n]) => n === 2)?.[1]).toBe("Tilstandsmaskinen");
    expect(headings.find(([n]) => n === 3)?.[1]).toMatch(/limited/);
    expect(headings.find(([n]) => n === 4)?.[1]).toMatch(/Posture-evidens/);
    expect(headings.find(([n]) => n === 5)?.[1]).toMatch(/observe og enforce/);
    expect(headings.find(([n]) => n === 6)?.[1]).toBe("Flagg og oppstart");
    expect(headings.find(([n]) => n === 7)?.[1]).toMatch(/Utrulling AV -> observe -> enforce/);
    expect(headings.find(([n]) => n === 8)?.[1]).toMatch(/revoke-all/);
    expect(headings.find(([n]) => n === 9)?.[1]).toBe("Rollback");
    expect(headings.find(([n]) => n === 10)?.[1]).toMatch(/MC-13a-kroker/);
    expect(headings.find(([n]) => n === 11)?.[1]).toBe("Mutanter");
    expect(headings.find(([n]) => n === 12)?.[1]).toMatch(/NOT VERIFIED/);
    // migrasjonen peker på runbooken
    expect(read("modules/core/src/db/migrations/163_device_trust.sql")).toContain("docs/runbooks/WPMC4A_DEVICE_TRUST.md");
  });

  it("er ærlig: status NOT VERIFIED, flagg AV = main, D-64 uberørt, DEFERRED/PARTIAL er navngitt, og ingen plassholdere", () => {
    expect(doc).toMatch(/IKKE KJØRT MOT NAS-en, INGENTING ER `VERIFIED`/);
    expect(doc).toContain(`\`${MC_DEVICE_TRUST_ENV}\``);
    expect(doc).toContain("**flagg AV = main**");
    expect(doc).toContain("CORE_DEPENDENCY_DECISION_REQUIRED=false");
    for (const text of [
      "**PARTIAL: klasse D-godkjenninger (`approverFor`).**",
      "**PARTIAL: ingen api-rute for posture.**",
      "**DEFERRED: konfigurasjonskilde for minimumsversjoner**",
      "**DEFERRED: plattformattestering og MDM (EXTERNAL).**",
      "**DEFERRED: nøkkelrotasjon rører ikke evidensen.**",
      "**DEFERRED: distinct-device-godkjenning og recovery (MC-4b)**",
      "**DEFERRED: eier-varsel (push) ved nedgradering/tilbakekalling** (MC-13a)",
      "**PARTIAL: kontrollsenteret.**",
      "**DEFERRED: klassifisering av de nye håndhevingsfilene i konstitusjonen (EV0).**",
      "INGEN MC-13a-kode finnes i denne pakken",
      "**EIERHANDLING - ikke slå `enforce` PÅ i produksjon"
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
    expect(paths.length).toBeGreaterThan(30); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });

  it("hver `wpmc4a-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc4a-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(10);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
  });

  it("nevner ALLE tilstander, kilder, årsakskoder, aktører, avslagsgrunner, evidenstyper, evidenskilder, signaler og revisjonstyper koden har", () => {
    const lists: Array<[string, readonly string[]]> = [
      ["tilstand", DEVICE_TRUST_STATES], ["kilde", DEVICE_TRUST_SOURCES], ["årsak", DEVICE_TRUST_REASON_CODES], ["aktør", DEVICE_TRUST_ACTORS], ["avslagsgrunn", DEVICE_TRUST_DENIAL_REASONS],
      ["evidenstype", POSTURE_EVIDENCE_KINDS], ["evidenskilde", POSTURE_SOURCES], ["signal", DEVICE_TRUST_SIGNAL_KINDS], ["revisjonstype", Object.values(DEVICE_TRUST_AUDIT_TYPES)]
    ];
    for (const [label, values] of lists) for (const value of values) expect(doc, `${label}: ${value}`).toContain(`\`${value}\``);
    expect(DEVICE_TRUST_REASON_CODES).toHaveLength(16);
    expect(Object.values(DEVICE_TRUST_AUDIT_TYPES)).toHaveLength(5);
    for (const text of ["`reauthorization_required`", "`switch_denied`", "`target_authorization_failed`", "`device_trust_mode_invalid`", "`session_grant.denied`"]) expect(doc, text).toContain(text);
  });

  it("§2: hver kilde står med de årsakene koden har (kilde -> årsaker)", () => {
    const rows = rowsStartingWith(section(2), /^\| `(default|migration|owner|posture_policy|signal|revocation)` \|/);
    expect(rows.map((r) => r[0])).toEqual([...DEVICE_TRUST_SOURCES]);
    const expected: Record<string, string[]> = {
      default: ["initial_enrollment"], migration: ["backfill_active", "backfill_revoked"], owner: ["owner_downgraded", "owner_restored"],
      posture_policy: ["app_version_below_minimum", "os_version_below_minimum", "posture_restored"], signal: ["recovery_started", "login_anomaly", "stepup_anomaly", "org_tamper_suspected"],
      revocation: ["key_revoked", "legacy_null_key", "owner_revoked", "revoke_all"]
    };
    for (const row of rows) expect((row[2] as string).split(",").map((s) => s.replace(/\s*\([^)]*\)\s*$/, "").trim()), row[0]).toEqual(expected[row[0] as string]);
  });

  it("§3-tabellen (tilstand x klasse) er `DEVICE_TRUST_CLASS_TABLE`, rad for rad og celle for celle", () => {
    const rows = rowsStartingWith(section(3), /^\| `(trusted|limited|revoked)` \|/);
    expect(rows.map((r) => r[0])).toEqual(["trusted", "limited", "revoked"]);
    for (const row of rows) {
      const state = row[0] as keyof typeof DEVICE_TRUST_CLASS_TABLE;
      ACTION_RISK_CLASSES.forEach((cls, i) => expect(row[i + 1], `${state}/${cls}`).toBe(DEVICE_TRUST_CLASS_TABLE[state][cls].decision));
    }
    for (const text of ["`DEVICE_TRUST_CLASS_TABLE`", "`classForAuthStrength`", "`trustDecisionAllowsGrant`", "ukjent styrke = D (fail closed)"]) expect(doc, text).toContain(text);
  });

  it("§4: levetidene og standardpolicyen i tabellene er det koden har (hver evidenstype og hver klasse)", () => {
    const text = section(4);
    for (const row of rowsStartingWith(text, /^\| `(app_version|os_version|attestation|enrollment_method|last_seen)` \|/)) {
      const kind = row[0] as keyof typeof DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms;
      expect(row[3], kind).toBe(`${DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms[kind] / DAY_MS} døgn`);
    }
    const policyRows = rowsStartingWith(text, /^\| [ABCD] \|/);
    expect(policyRows.map((r) => r[0])).toEqual([...ACTION_RISK_CLASSES]);
    for (const row of policyRows) {
      const cls = row[0] as (typeof ACTION_RISK_CLASSES)[number];
      const required = DEFAULT_DEVICE_TRUST_POLICY.required_evidence[cls];
      expect(row[1], `${cls}: krav`).toBe(required.length === 0 ? "ingen" : required.join(", "));
      expect(row[2], `${cls}: kilde`).toBe(DEFAULT_DEVICE_TRUST_POLICY.min_source[cls]);
      expect(row[3], `${cls}: mangler`).toContain(DEFAULT_DEVICE_TRUST_POLICY.on_missing[cls]);
    }
    expect(DEFAULT_DEVICE_TRUST_POLICY.min_app_version).toBeNull();
    expect(Object.keys(DEFAULT_DEVICE_TRUST_POLICY.min_os_version)).toEqual([]);
    for (const t of ["`client_reported` (1) < `server_observed` (2) < `attested` (3)", "6 pr 60 sekunder", "utløpsøyeblikket selv er utløpt", "`min_app_version: null`"]) expect(doc, t).toContain(t);
  });

  it("flagget: usatt/tom/off er AV, observe og enforce er eksakte, en ukjent verdi er en oppstartsfeil med kun problemkoden; meldingene og stegene står i dokumentet og i koden", () => {
    expect(MC_DEVICE_TRUST_ENV).toBe("JARVIS_MC_DEVICE_TRUST");
    for (const [value, mode] of [[undefined, "off"], ["", "off"], ["off", "off"], ["observe", "observe"], ["enforce", "enforce"], ["Enforce", "off"], [" observe", "off"], ["true", "off"]] as const) {
      expect(deviceTrustMode({ [MC_DEVICE_TRUST_ENV]: value }), String(value)).toBe(mode);
    }
    expect(deviceTrustConfigProblems({})).toEqual([]);
    expect(deviceTrustConfigProblems({ [MC_DEVICE_TRUST_ENV]: "" })).toEqual([]);
    expect(deviceTrustConfigProblems({ [MC_DEVICE_TRUST_ENV]: "Enforce" })).toEqual(["device_trust_mode_invalid"]);
    expect(deviceTrustConfigProblems({ [MC_DEVICE_TRUST_ENV]: "true" })).toEqual(["device_trust_mode_invalid"]);
    const wiring = read("apps/api/src/device-trust-wiring.ts");
    for (const message of ["mc_device_trust_enabled", "mc_device_trust_config_invalid_refusing_to_start", "mc_device_trust_startup_failed_refusing_to_start"]) {
      expect(doc, message).toContain(`\`${message}\``);
      expect(wiring, message).toContain(message);
    }
    for (const t of ["`off`, `observe` eller `enforce`", "**nekter å starte**", "ÉN gang per prosess", "**AV betyr:**", "**PÅ**"]) expect(doc, t).toContain(t);
  });

  it("flagget står i .env.example, compose (api og worker) og service-env", () => {
    const env = read(".env.example");
    expect(env).toContain("# JARVIS_MC_DEVICE_TRUST=observe");
    const compose = read("infra/local/docker-compose.yml");
    expect(compose.match(/JARVIS_MC_DEVICE_TRUST: "\$\{JARVIS_MC_DEVICE_TRUST:-\}"/g)).toHaveLength(2);
    expect(read("infra/local/service-env.mjs")).toContain("JARVIS_MC_DEVICE_TRUST");
  });

  it("revoke-all: omfangene, de seks tellingene, verktøyene, bekreftelsesliteralen og NAS-kommandoene i §8 er det koden har", () => {
    const source = read("modules/owner-controls/src/revoke-all.ts");
    const scopes = [...(/REVOKE_ALL_SCOPES = \[([^\]]+)\] as const/.exec(source)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1] as string);
    expect(scopes).toEqual(["person", "person_all_orgs", "tenant"]);
    const counts = [...(/export interface RevokeAllCounts \{([^}]+)\}/.exec(source)?.[1] ?? "").matchAll(/^\s+([a-z_]+): number;/gm)].map((m) => m[1] as string);
    expect(counts).toHaveLength(6);
    const text = section(8);
    for (const scope of scopes) expect(text, scope).toContain(`\`${scope}\``);
    for (const count of counts) expect(text, count).toContain(`\`${count}\``);
    const literal = /REVOKE_ALL_CONFIRM = "([A-Z_]+)"/.exec(source)?.[1];
    expect(literal).toBe("REVOKE_ALL_DEVICES");
    for (const t of [`\`confirm: "${literal}"\``, "`owner_controls.revoke_all_devices`", "`executive.revoke_all_devices`", "`ops/nas/device-trust.sh revoke-all", "Dry-run FØRST", "uten `--confirm`", "`status --tenant", "`set-state --tenant", "--scope person_all_orgs", "--scope tenant", "en tilbakekalt enhet kan aldri gjenopprettes"]) {
      expect(text, t).toContain(t);
    }
    const cli = read("apps/api/src/device-trust-cli.ts");
    for (const command of ["status:", "\"set-state\":", "\"revoke-all\":"]) expect(cli, command).toContain(command);
    const auth2a = read("docs/runbooks/WPAUTH2A_CLASS_C.md");
    expect(auth2a).toContain("revoke_all_devices");
    expect(auth2a).toContain("111");
    expect(doc).toContain("Klasse C-dekningen er 111 med flagget PÅ");
  });

  it("§7: utrullingstrinnene har SQL mot kolonnene som finnes (audit_events.at, ikke occurred_at) og beskriver observe -> enforce -> rollback", () => {
    const text = section(7);
    for (const t of ["FROM audit_events WHERE type = 'device.trust_would_deny'", "FROM audit_events WHERE type = 'device.trust_denied'", "FROM devices GROUP BY 1, 2, 3", "device_kind_source NOT IN ('enrollment_ticket', 'trusted_provisioning')", "FROM device_trust_events WHERE from_state IS NULL", "JARVIS_MC_DEVICE_TRUST=observe", "JARVIS_MC_DEVICE_TRUST=enforce", "Låst ute?"]) {
      expect(text, t).toContain(t);
    }
    expect(text).not.toContain("occurred_at");
    // kolonnene SQL-en bruker finnes i migrasjonene
    const audit = read("modules/core/src/db/migrations/004_audit_cost.sql");
    for (const column of ["at ", "type ", "reason ", "payload ", "device_id "]) expect(audit, column).toContain(`  ${column}`);
    expect(text).toContain("min(at) AS first_at");
  });

  it("rollback og begrensninger: flagget AV er tilbakerullingen, ingen down-migrasjon, advarselen om `limited` og begrunnelsene for PARTIAL/DEFERRED står der", () => {
    const rollback = section(9);
    for (const t of ["**Umiddelbar tilbakerulling = flagget AV:**", "Ingen down-migrasjon", "**ADVARSEL:** med flagget AV håndheves ikke `limited` lenger", "En tilbakekalt enhet forblir tilbakekalt uansett flagg", "mc_device_trust_config_invalid_refusing_to_start"]) expect(rollback, t).toContain(t);
    const limits = section(12);
    for (const t of ["INGENTING er kjørt mot NAS-en", "ingen versjonsbasert nedgradering i drift", "Å la uverifiserte enheter starte som `limited` er en eierbeslutning", "Sesjoner lukkes ikke"]) expect(limits, t).toContain(t);
  });

  it("revisjonsseksjonen (§10) bærer ingen aktør, nøkkel eller fritekst, og nevner at historikken og evidensen er ORG_OWNED med riktige erasure-klasser", () => {
    const text = section(10);
    for (const t of ["aldri token, `grant_id`, nøkkel, nøkkelavtrykk, e-post eller fritekst", "**aldri aktøren**", "`ORG_OWNED`", "`IDENTITY_SCAFFOLD`", "`APPEND_ONLY_EVIDENCE`", "SET search_path = pg_catalog, public, pg_temp"]) expect(text, t).toContain(t);
    const erasure = read("modules/erasure/test/d395-erasure-coverage.test.ts");
    expect(erasure).toContain('device_trust_events: "APPEND_ONLY_EVIDENCE"');
    expect(erasure).toContain('device_posture_evidence: "IDENTITY_SCAFFOLD"');
    const inventory = read("docs/security/PROCESSING_INVENTORY.md");
    expect(inventory).toContain("`device_posture_evidence`, `device_trust_events`");
    const sql = read("modules/core/src/db/migrations/163_device_trust.sql");
    expect(sql).toContain("-- jarvis-class: device_posture_evidence ORG_OWNED");
    expect(sql).toContain("-- jarvis-class: device_trust_events ORG_OWNED");
  });

  it("mutantseksjonen (§11) er konsistent: kategoriradene summerer til det totale antallet, og sluttstatusen er forklart", () => {
    const text = section(11);
    const total = Number(/\*\*(\d+) mutanter kjørt\*\*/.exec(text)?.[1]);
    expect(total).toBeGreaterThanOrEqual(40);
    const rows = rowsStartingWith(text, /^\| [^|]+ \| \d+ \|/);
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(rows.reduce((sum, r) => sum + Number(r[1]), 0)).toBe(total);
    for (const t of ["EKVIVALENT", "0 overlevende uforklart", "S01"]) expect(text, t).toContain(t);
  });
});
