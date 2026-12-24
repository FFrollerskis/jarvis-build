import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_PROMPT_DENIAL_CODES, APPROVAL_PROMPT_EVENT_KINDS, APPROVAL_PROMPT_PATHS, COMPANY_LOCK_AUDIT_TYPES, COMPANY_LOCK_DECISIONS, COMPANY_LOCK_DEFAULT_THRESHOLDS, COMPANY_LOCK_EVENTS, COMPANY_LOCK_REASONS, COMPANY_LOCK_RESUME_AFTER_S,
  COMPANY_LOCK_SIGNAL_KINDS, COMPANY_LOCK_TOUCH_INTERVAL_S, MC_COMPANY_LOCK_ENV, MC_RECOVERY_COOLING_OFF_ENV, MC_RECOVERY_ENV, RECOVERY_APPROVAL_DENIAL_CODES, RECOVERY_APPROVAL_DOMAIN, RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS,
  RECOVERY_APPROVAL_MAX_TTL_MS, RECOVERY_APPROVAL_WINDOW_S, RECOVERY_APPROVER_KINDS, RECOVERY_AUDIT_TYPES, RECOVERY_COMPLETION_ACTIONS, RECOVERY_COMPLETION_RESULTS, RECOVERY_CONTACT_CHANGE_COOLING_OFF_S, RECOVERY_CONTACT_STATES,
  RECOVERY_CONFIRM_WINDOW_DEFAULT_S, RECOVERY_CONFIRM_WINDOW_FLOOR_S, RECOVERY_CONFIRM_WINDOW_MAX_S,
  RECOVERY_COOLING_OFF_DEFAULT_S, RECOVERY_COOLING_OFF_FLOOR_S, RECOVERY_COOLING_OFF_MAX_S, RECOVERY_INITIATION_CHANNELS, RECOVERY_KINDS, RECOVERY_MAX_LIFETIME_S, RECOVERY_RATE_DEFAULTS, RECOVERY_REASON_CODES, RECOVERY_SIGNAL_KINDS,
  RECOVERY_STATES, RECOVERY_TRANSITIONS, RECOVERY_VERIFICATION_STEPS, RISK_CLASS_D_WINDOW_S, RISK_TRUST_WINDOW_S, SECOND_DEVICE_DENIAL_CODES, SECOND_DEVICE_KIND_TABLE, SECOND_DEVICE_MAX_CLOCK_SKEW_MS, SECURITY_TIERS,
  SUCCESSION_APPROVAL_WINDOW_S, SUCCESSION_AUDIT_TYPES, SUCCESSION_CAPABILITIES, SUCCESSION_CAPABILITY_DEFAULT_DAYS, SUCCESSION_CAPABILITY_MAX_DAYS, SUCCESSION_CHECK_CODES, SUCCESSION_COOLING_OFF_DEFAULT_S, SUCCESSION_COOLING_OFF_FLOOR_S,
  SUCCESSION_MIN_CUSTODIANS, SUCCESSION_PROOF_KINDS, SUCCESSION_TRIGGERS, companyLockConfigProblems, companyLockMode, recoveryConfigProblems, recoveryMode
} from "@jarvis/contracts";
import { COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS, RECOVERY_ATTEMPT_RETENTION_HOURS, RECOVERY_IDP_TIMEOUT_MS } from "@jarvis/core";

/**
 * WP-MC4b: dokumentvakt for `docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md`. Runbooken er en del av leveransen (modell, tabeller, flagg, utrulling AV -> observe -> enforce, NAS-trinn, angrepstre, rollback, ærlig NOT VERIFIED/DEFERRED/PARTIAL) og skal ikke råtne:
 *  - den har de påkrevde seksjonene i fast rekkefølge og er ærlig (DORMANT, D-64, BLOCKED_EXTERNAL, NOT VERIFIED, ingen plassholdere),
 *  - hver kode-/skriptsti og hver `wpmc4b-*`-test den peker på finnes,
 *  - tabellene og tallene (terskler, rategrenser, nedkjøling, vinduer, levetider) er det koden faktisk har, og den nevner ALLE lukkede kodelister koden har (en ny verdi i koden uten dokumentasjon feiler),
 *  - flagg, problemkoder og oppstartsmeldinger er koden sine, og flaggene står i `.env.example`, compose og service-env,
 *  - ingen personnavn, e-postadresser, telefonnumre eller token-lignende verdier (offentlig repo).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = readFileSync(join(ROOT, "docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md"), "utf8");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const DAY_S = 86_400;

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

const secondsLabel = (value: number | null): string => (value === null ? "ingen" : `${value} s`);

describe("struktur og ærlighet", () => {
  it("har de påkrevde seksjonene i fast rekkefølge", () => {
    const headings = [...doc.matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2] as string] as const);
    expect(headings.map(([n]) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const title = (n: number): string => headings.find(([k]) => k === n)?.[1] ?? "";
    expect(title(1)).toMatch(/D-64/);
    expect(title(2)).toMatch(/Flagg, oppstart/);
    expect(title(3)).toBe("Company Lock");
    expect(title(4)).toMatch(/Distinct-device/);
    expect(title(5)).toMatch(/Prompt-vern/);
    expect(title(6)).toBe("Recovery");
    expect(title(7)).toMatch(/Succession/);
    expect(title(8)).toBe("Angrepstre");
    expect(title(9)).toMatch(/Utrulling AV -> observe -> enforce/);
    expect(title(10)).toBe("Rollback");
    expect(title(11)).toMatch(/Revisjonskoder og signaler/);
    expect(title(12)).toMatch(/Kjente begrensninger, DEFERRED og PARTIAL/);
    expect(title(13)).toBe("NOT VERIFIED");
    expect(title(14)).toBe("Tester");
    expect(title(15)).toMatch(/Forslag til beslutninger/);
  });

  it("migrasjonene (slått opp på NAVN, aldri nummer) peker på runbooken, og dokumentet nevner de samme numrene som filene har", () => {
    const dir = join(ROOT, "modules/core/src/db/migrations");
    const files = readdirSync(dir);
    const recovery = files.find((f) => /^\d+_recovery_succession\.sql$/.test(f));
    const lock = files.find((f) => /^\d+_company_lock_prompt_ledger\.sql$/.test(f));
    expect(recovery).toBeDefined();
    expect(lock).toBeDefined();
    for (const file of [recovery, lock] as string[]) {
      expect(read(`modules/core/src/db/migrations/${file}`)).toContain("docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md");
      expect(doc, file).toContain(`${file.split("_")[0]}`);
    }
    expect(doc).toMatch(/Migrasjon \d+ legger CHECK-en til `NOT VALID`/);
    expect(doc).toContain(`Migrasjon ${(lock as string).split("_")[0]} legger CHECK-en til \`NOT VALID\``);
  });

  it("er ærlig: DORMANT, D-64 uten kjerneavhengighet, BLOCKED_EXTERNAL for IdP, NOT VERIFIED, DEFERRED/PARTIAL er navngitt, og ingen plassholdere", () => {
    for (const text of [
      "Status: **DORMANT**", "CORE_DEPENDENCY_DECISION_REQUIRED=false", "`BLOCKED_EXTERNAL`", "IdentityRecoveryPort", "`idp_unavailable`", "## 13. NOT VERIFIED",
      "**IdP-passnøkkel-tilbakestilling: `BLOCKED_EXTERNAL`.**", "(`PARTIAL`)", "**Succession-capabilities håndheves ikke ennå (MC9):**", "**Plattformnivå (PLATFORM-scope) recovery/succession og tenant-løs recovery: MC9.**",
      "**Eierhandlinger på NAS-en (alt er NOT VERIFIED til eieren har gjort det):**", "Bygges IKKE her:"
    ]) expect(doc, text).toContain(text);
    expect(doc).not.toMatch(/PLASSHOLDER|ERSTATTES|TODO|TBD|FIXME|XXX/);
    expect(doc.length).toBeGreaterThan(20_000);
  });

  it("har ingen personnavn, e-postadresser, telefonnumre, token- eller nøkkelverdier (offentlig repo)", () => {
    expect(doc).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(doc).not.toMatch(/\+\d{8,}|\b\d{3}[ -]\d{2}[ -]\d{3}\b/);
    expect(doc).not.toMatch(/rct_[0-9a-f]{8,}|rec-[0-9a-f]{8}-|rcn-[0-9a-f]{8}-|ghp_|sk-[A-Za-z0-9]{10,}|BEGIN [A-Z ]*PRIVATE KEY/);
    // navnene bygges ved kjøring: selve vakten skal heller ikke skrive dem ut i et offentlig repo
    const forbidden = new RegExp([["Tob", "ias"], ["tswork", "flow"], ["FFroller", "skis"]].map((parts) => parts.join("")).join("|"), "i");
    expect(doc).not.toMatch(forbidden);
  });

  it("henviser til runbooken fra behandlingsoversikten (og den siden er også en eksisterende sti)", () => {
    expect(read("docs/security/PROCESSING_INVENTORY.md")).toContain("docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md");
  });
});

describe("dokumentet følger koden", () => {
  it("hver sti i backticks finnes (klammeutvidelse støttes)", () => {
    const paths = [...new Set([...doc.matchAll(/`((?:apps|modules|packages|ops|infra|docs|config)\/[A-Za-z0-9_./{},-]+\.[a-z]+)`/g)].map((m) => m[1] as string))].flatMap(expandBraces);
    expect(paths.length).toBeGreaterThanOrEqual(4); // sanity: skanneren finner stiene
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
    for (const p of ["ops/nas/company-lock.sh", "ops/nas/recovery.sh", "ops/nas/security-channel-selftest.sh", "docs/security/PROCESSING_INVENTORY.md"]) expect(paths, p).toContain(p);
  });

  it("hver `wpmc4b-*`-test dokumentet peker på finnes", () => {
    const names = [...new Set([...doc.matchAll(/`(wpmc4b-[a-z0-9-]+)`/g)].map((m) => m[1] as string))];
    expect(names.length).toBeGreaterThanOrEqual(17);
    expect(names.filter((n) => !findTest(n))).toEqual([]);
    expect(names).toContain("wpmc4b-runbook");
  });

  it("nevner ALLE lukkede kodelister koden har (tiers, hendelser, beslutninger, årsaker, avslagskoder, tilstander, steg, handlinger, kontakttilstander, triggere, bevis, capabilities, kontroller)", () => {
    const lists: Array<[string, readonly string[]]> = [
      ["tier", SECURITY_TIERS], ["lock-hendelse", COMPANY_LOCK_EVENTS], ["lock-beslutning", COMPANY_LOCK_DECISIONS], ["lock-årsak", COMPANY_LOCK_REASONS], ["prompt-avslag", APPROVAL_PROMPT_DENIAL_CODES],
      ["prompt-hendelse", APPROVAL_PROMPT_EVENT_KINDS], ["prompt-sti", APPROVAL_PROMPT_PATHS], ["andre-enhet-avslag", SECOND_DEVICE_DENIAL_CODES], ["enhetstype", Object.keys(SECOND_DEVICE_KIND_TABLE)],
      ["recovery-tilstand", RECOVERY_STATES], ["recovery-type", RECOVERY_KINDS], ["recovery-årsak", RECOVERY_REASON_CODES], ["verifiseringssteg", RECOVERY_VERIFICATION_STEPS], ["startkanal", RECOVERY_INITIATION_CHANNELS],
      ["fullføringshandling", RECOVERY_COMPLETION_ACTIONS], ["fullføringsresultat", RECOVERY_COMPLETION_RESULTS], ["kontakttilstand", RECOVERY_CONTACT_STATES], ["godkjennerrolle", RECOVERY_APPROVER_KINDS],
      ["godkjenningsavslag", RECOVERY_APPROVAL_DENIAL_CODES], ["succession-trigger", SUCCESSION_TRIGGERS], ["succession-bevis", SUCCESSION_PROOF_KINDS], ["succession-capability", SUCCESSION_CAPABILITIES],
      ["succession-kontroll", SUCCESSION_CHECK_CODES], ["lock-signal", COMPANY_LOCK_SIGNAL_KINDS], ["recovery-signal", RECOVERY_SIGNAL_KINDS],
      ["revisjon (lock)", Object.values(COMPANY_LOCK_AUDIT_TYPES)], ["revisjon (recovery)", Object.values(RECOVERY_AUDIT_TYPES)], ["revisjon (succession)", Object.values(SUCCESSION_AUDIT_TYPES)]
    ];
    for (const [label, values] of lists) {
      for (const value of values) {
        // revisjonstypene står som `gruppe.a|b|c` i dokumentet: kravet er at HELE typen kan utledes (gruppe + hver del)
        if (label.startsWith("revisjon")) {
          const [group, rest] = value.split(".") as [string, string];
          expect(doc, `${label}: ${value}`).toContain(group);
          expect(doc, `${label}: ${value}`).toMatch(new RegExp(`(?:^|[\`|.])${rest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[\`|\\s,.;:)]|$)`, "m"));
        } else {
          expect(doc, `${label}: ${value}`).toContain(`\`${value}\``);
        }
      }
    }
    // 15 + `risk_source_unavailable` (fiks-runde 1, A-M4: en sviktet risikokilde i `high` er fail closed)
    expect(COMPANY_LOCK_REASONS).toHaveLength(16);
    expect(SECOND_DEVICE_DENIAL_CODES).toHaveLength(20);
    expect(RECOVERY_STATES).toHaveLength(10);
    expect(Object.keys(SECOND_DEVICE_KIND_TABLE)).toHaveLength(10);
    expect(Object.values(RECOVERY_AUDIT_TYPES)).toHaveLength(15);
    expect(RECOVERY_APPROVAL_DENIAL_CODES).toHaveLength(17);
    expect(SUCCESSION_CHECK_CODES).toHaveLength(12);
    // hele revisjonstypene for lock og prompt-vern står uavkortet (de er det eieren søker på i `audit_events.type`)
    for (const type of ["company_lock.would_deny", "company_lock.denied", "company_lock.tier_set", "company_lock.policy_published"]) expect(doc, type).toContain(`\`${type}\``);
  });

  it("§3.2: tersklene i tabellen er `COMPANY_LOCK_DEFAULT_THRESHOLDS`, rad for rad og celle for celle", () => {
    const text = section(3);
    const rows = rowsStartingWith(text, /^\| `?(maks sesjonsalder|inaktivitet før lås|step-up maks alder|ferskt step-up|klasse D-avslag|device\.trust_would_deny|«ny enhet»|prompt-tak)/);
    expect(rows).toHaveLength(8);
    const byLabel = (prefix: string): string[] => rows.find((r) => (r[0] as string).startsWith(prefix)) as string[];
    const tiers = ["standard", "elevated", "high"] as const;
    tiers.forEach((tier, i) => {
      const t = COMPANY_LOCK_DEFAULT_THRESHOLDS[tier];
      const cell = (prefix: string): string => byLabel(prefix)[i + 1] as string;
      expect(cell("maks sesjonsalder"), `${tier}: maks sesjonsalder`).toBe(secondsLabel(t.max_session_s));
      expect(cell("inaktivitet"), `${tier}: inaktivitet`).toBe(secondsLabel(t.idle_lock_s));
      expect(cell("step-up maks alder"), `${tier}: step-up`).toBe(secondsLabel(t.step_up_max_age_s));
      expect(cell("ferskt step-up"), `${tier}: ferskt step-up`).toBe(t.switch_requires_step_up ? "ja" : "nei");
      expect(cell("klasse D-avslag"), `${tier}: klasse D`).toBe(t.risk_class_d_denials === null ? "ingen" : `${t.risk_class_d_denials} (${tier === "high" ? "lås" : "step-up"})`);
      expect(cell("device.trust_would_deny"), `${tier}: trust`).toBe(t.risk_trust_would_deny === null ? "ingen" : `${t.risk_trust_would_deny} (${tier === "high" ? "alltid" : "ved bytte"})`);
      expect(cell("«ny enhet»"), `${tier}: ny enhet`).toBe(t.risk_new_device_window_s === null ? "ingen" : `${t.risk_new_device_window_s / 3600} t (${tier === "high" ? "alltid" : "åpning/bytte"})`);
      expect(cell("prompt-tak"), `${tier}: prompt`).toBe(`${t.prompt_rate_max} / ${t.prompt_rate_window_s} s / ${t.prompt_cooldown_s} s`);
    });
    // radene og vinduene i teksten rundt tabellen
    for (const t of [`siste ${RISK_CLASS_D_WINDOW_S / 60} min`, `siste ${RISK_TRUST_WINDOW_S / 60} min`, `minst ${COMPANY_LOCK_RESUME_AFTER_S} s`, `høyst én gang per ${COMPANY_LOCK_TOUCH_INTERVAL_S} s per grant`]) expect(doc, t).toContain(t);
    expect(RISK_CLASS_D_WINDOW_S).toBe(600);
    expect(RISK_TRUST_WINDOW_S).toBe(3600);
  });

  it("§3: vurderingsrekkefølgen i dokumentet er den koden har (første treff vinner, `>=`), og klientsvarene er de tre handlingsbare", () => {
    const text = section(3);
    for (const t of [
      "1. ugyldig input: `deny` (`invalid_input`)", "2. `standard`: `allow`", "3. enhetens tillit (MC-4a)", "4. åpen recovery for personen", "5. sesjonsalder `>=` maks: `lock`", "6. inaktivitet `>=` grensen: `lock`",
      "7. step-up:", "8. risiko", "9. `allow`", "Grenser er nådd ved LIK ELLER OVER (`>=`)", "`step_up_required`, `reauthorization_required`, `action_not_permitted`", "aldri hvorfor"
    ]) expect(text, t).toContain(t);
    const source = read("packages/contracts/src/company-lock.ts");
    // dokumentets rekkefølge er kodens: de samme ni punktene finnes i `evaluateCompanyLock`
    for (const t of ["// 2. standard", "// 3. Enhetens tillit", "// 4. Åpen recovery", "// 5-6. Sesjonsalder og inaktivitet", "// 7. Step-up.", "// 8. Risiko."]) expect(source, t).toContain(t);
  });

  it("flaggene: eksakt, ukjent verdi nekter oppstart (kun koden), og problemkodene, forutsetningene og oppstartsmeldingene er kodens", () => {
    expect(MC_COMPANY_LOCK_ENV).toBe("JARVIS_MC_COMPANY_LOCK");
    expect(MC_RECOVERY_ENV).toBe("JARVIS_MC_RECOVERY");
    expect(MC_RECOVERY_COOLING_OFF_ENV).toBe("JARVIS_MC_RECOVERY_COOLING_OFF_S");
    for (const name of [MC_COMPANY_LOCK_ENV, MC_RECOVERY_ENV, MC_RECOVERY_COOLING_OFF_ENV]) expect(doc, name).toContain(`\`${name}\``);
    for (const [value, mode] of [[undefined, "off"], ["", "off"], ["off", "off"], ["observe", "observe"], ["enforce", "enforce"], ["Enforce", "off"], [" observe", "off"], ["true", "off"]] as const) {
      expect(companyLockMode({ [MC_COMPANY_LOCK_ENV]: value }), String(value)).toBe(mode);
    }
    for (const [value, mode] of [[undefined, "off"], ["", "off"], ["off", "off"], ["on", "on"], ["ON", "off"], ["true", "off"]] as const) expect(recoveryMode({ [MC_RECOVERY_ENV]: value }), String(value)).toBe(mode);
    expect(companyLockConfigProblems({ [MC_COMPANY_LOCK_ENV]: "Enforce" })).toEqual(["company_lock_mode_invalid"]);
    expect(companyLockConfigProblems({ [MC_COMPANY_LOCK_ENV]: "observe" })).toEqual(["company_lock_requires_org_sessions"]);
    expect(recoveryConfigProblems({ [MC_RECOVERY_ENV]: "ON" })).toEqual(["recovery_mode_invalid"]);
    expect(recoveryConfigProblems({ [MC_RECOVERY_ENV]: "on" })).toEqual(["recovery_requires_membership_v2", "recovery_requires_device_trust"]);
    expect(recoveryConfigProblems({ [MC_RECOVERY_ENV]: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "observe", [MC_RECOVERY_COOLING_OFF_ENV]: String(RECOVERY_COOLING_OFF_FLOOR_S - 1) })).toEqual(["recovery_cooling_off_invalid"]);
    expect(recoveryConfigProblems({ [MC_RECOVERY_ENV]: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "enforce", [MC_RECOVERY_COOLING_OFF_ENV]: String(RECOVERY_COOLING_OFF_MAX_S) })).toEqual([]);
    for (const code of ["company_lock_mode_invalid", "company_lock_requires_org_sessions", "recovery_mode_invalid", "recovery_requires_membership_v2", "recovery_requires_device_trust", "recovery_cooling_off_invalid"]) expect(doc, code).toContain(`\`${code}\``);
    expect(doc).toContain(`valgfritt heltall ${RECOVERY_COOLING_OFF_FLOOR_S} til ${RECOVERY_COOLING_OFF_MAX_S} (standard ${RECOVERY_COOLING_OFF_DEFAULT_S})`);
    const sources = `${read("apps/api/src/company-lock-wiring.ts")}\n${read("apps/api/src/recovery-wiring.ts")}`;
    for (const message of [
      "mc_company_lock_enabled", "mc_company_lock_config_invalid_refusing_to_start", "mc_company_lock_startup_failed_refusing_to_start", "mc_recovery_enabled", "mc_recovery_config_invalid_refusing_to_start",
      "mc_recovery_startup_failed_refusing_to_start", "mc_recovery_sweep", "mc_recovery_sweep_failed", "mc_second_device_denied", "mc_company_lock_signal", "mc_recovery_signal"
    ]) {
      expect(doc, message).toContain(`\`${message}\``);
      expect(sources, message).toContain(message);
    }
  });

  it("flaggene står i .env.example, compose (api og worker) og service-env", () => {
    const env = read(".env.example");
    for (const line of ["# JARVIS_MC_COMPANY_LOCK=observe", "# JARVIS_MC_RECOVERY=on", "# JARVIS_MC_RECOVERY_COOLING_OFF_S=86400"]) expect(env, line).toContain(line);
    const compose = read("infra/local/docker-compose.yml");
    for (const flag of [MC_COMPANY_LOCK_ENV, MC_RECOVERY_ENV, MC_RECOVERY_COOLING_OFF_ENV]) {
      expect(compose.match(new RegExp(`${flag}: "\\$\\{${flag}:-\\}"`, "g")), flag).toHaveLength(2);
      expect(read("infra/local/service-env.mjs"), flag).toContain(flag);
    }
  });

  it("§4: enhetstypene (primære og interim), vinduet og de interne avslagskodene er tabellen i koden", () => {
    const text = section(4);
    const interimLine = text.split("\n").find((l) => l.includes("**INTERIM**")) ?? "";
    for (const [kind, rule] of Object.entries(SECOND_DEVICE_KIND_TABLE)) {
      expect(text, kind).toContain(`\`${kind}\``);
      if (rule.interim) expect(interimLine, `interim: ${kind}`).toContain(`\`${kind}\``);
    }
    const interim = Object.entries(SECOND_DEVICE_KIND_TABLE).filter(([, r]) => r.interim).map(([k]) => k).sort();
    expect(interim).toEqual(["mac", "web_browser", "windows"]);
    const never = Object.entries(SECOND_DEVICE_KIND_TABLE).filter(([, r]) => !r.allowed).map(([k]) => k).sort();
    expect(never).toEqual(["api_client", "legacy_unknown", "service", "telegram_gateway", "voice_gateway"]);
    expect(text).toContain("kan ALDRI være andre enhet");
    expect(text).toContain(`${SECOND_DEVICE_MAX_CLOCK_SKEW_MS / 1000} s klokkeavvik`);
    for (const t of ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)", "(g)", "`PgSecondDeviceEvidenceVerifier`", "`second_device_invalid`", "`second_device_unavailable`", "`initiator_not_distinct`"]) expect(text, t).toContain(t);
  });

  it("§6: tilstandsmaskinen (21 kanter, terminale tilstander), nedkjøling, vinduer, levetid, rategrenser, kontaktbytte og token er kodens tall", () => {
    const text = section(6);
    const edges = Object.values(RECOVERY_TRANSITIONS).reduce((n, to) => n + to.length, 0);
    expect(edges).toBe(21);
    expect(text).toContain(`${edges} lovlige kanter`);
    expect(text).toContain("åpen recovery per (tenant, person)");
    expect(text).toContain(`standard ${RECOVERY_COOLING_OFF_DEFAULT_S / 3600} t; konfigurerbar ${RECOVERY_COOLING_OFF_FLOOR_S / 3600} t til ${RECOVERY_COOLING_OFF_MAX_S / DAY_S} døgn`);
    expect(text).toContain(`levetid nedkjøling + ${RECOVERY_APPROVAL_WINDOW_S / DAY_S} døgn`);
    expect(text).toContain(`gulv (${RECOVERY_COOLING_OFF_FLOOR_S / 3600} time; succession ${SUCCESSION_COOLING_OFF_FLOOR_S / 3600} timer) og tak (${RECOVERY_COOLING_OFF_MAX_S / DAY_S} døgn), en levetid på høyst ${RECOVERY_MAX_LIFETIME_S / DAY_S} døgn`);
    // rategrensene per KLASSE (fiks-runde 1): tabellraden for den uautentiserte klassen er kodens tall celle for celle, og tabellen skiller klassene
    const limits = RECOVERY_RATE_DEFAULTS;
    expect(text).toContain(`| uautentisert (\`unauthenticated_web\`) | ${limits.per_subject.max} per døgn (kun uautentiserte forsøk) | ${limits.per_source.max} per time | ${limits.per_tenant.max} per time | ${limits.platform.max} starter per time (i prosessen) | ${limits.floor_pause_s} s |`);
    expect(text).toContain(`| autentisert sesjon | ingen (kvoten kan ikke brennes av en uautentisert part) | ${limits.per_source.max} per time per sesjon | ingen | ingen | ${limits.floor_pause_s} s |`);
    expect(text).toContain("| operatør (`operator_cli`) og succession | UNNTATT |");
    expect(text).toContain(`høyst \`record_cap\` (${limits.per_tenant.record_cap}) rader per tenant, klasse og kategori i timen`);
    expect(text).toContain(`sveipet sletter rader eldre enn ${RECOVERY_ATTEMPT_RETENTION_HOURS} timer`);
    expect(limits.per_subject.window_s).toBe(DAY_S);
    expect(limits.per_source.window_s).toBe(3600);
    expect(limits.per_tenant.window_s).toBe(3600);
    expect(limits.platform.window_s).toBe(3600);
    expect(text).toContain(`${RECOVERY_CONTACT_CHANGE_COOLING_OFF_S / 3600} timer`);
    // bekreftelsen (fiks-runde 1): fristen og kodene er kodens
    expect(text).toContain(`standard ${RECOVERY_CONFIRM_WINDOW_DEFAULT_S / 3600} t`);
    expect(doc).toContain(`\`JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S\` | valgfritt heltall ${RECOVERY_CONFIRM_WINDOW_FLOOR_S} til ${RECOVERY_CONFIRM_WINDOW_MAX_S} (standard ${RECOVERY_CONFIRM_WINDOW_DEFAULT_S})`);
    expect(doc).toContain("`avbryt-kode: rct_...`");
    expect(doc).toContain("`bekreft-kode: rcf_...`");
    expect(doc).toContain("`POST /recovery/confirm {tenant_id, recovery_id, token}`");
    expect(text).toContain("INGEN autentisert avbruddsvei");
    expect(doc).toContain("hver 192 bit");
    expect(text).toContain(`${RECOVERY_APPROVAL_MAX_TTL_MS / 60_000} minutters levetid`);
    expect(text).toContain(`${RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS / 1000} s klokkeavvik`);
    expect(text).toContain(RECOVERY_APPROVAL_DOMAIN);
    for (const t of ["minst 800 ms", "`202 {\"accepted\": true}`", "`400 malformed_request`", "Rutene finnes KUN med `JARVIS_MC_RECOVERY=on`", "identisk med forrige versjon"]) expect(text, t).toContain(t);
    // terminale tilstander står i dokumentet som uforanderlige
    for (const terminal of ["completed", "denied", "cancelled", "expired", "blocked_notification"]) {
      expect(RECOVERY_TRANSITIONS[terminal as keyof typeof RECOVERY_TRANSITIONS]).toEqual([]);
      expect(text, terminal).toContain(`\`${terminal}\``);
    }
  });

  it("§7: succession-tallene (to custodians, 72 t/24 t, 14 døgn vindu, capabilities 1 til 30 døgn, standard 14) og de tolv kontrollene i øvelsen er kodens", () => {
    const text = section(7);
    expect(text).toContain(`Standard nedkjøling ${SUCCESSION_COOLING_OFF_DEFAULT_S / 3600} t (gulv ${SUCCESSION_COOLING_OFF_FLOOR_S / 3600} t)`);
    expect(text).toContain(`nedkjølingen + ${SUCCESSION_APPROVAL_WINDOW_S / DAY_S} døgn (aldri over ${RECOVERY_MAX_LIFETIME_S / DAY_S} døgn)`);
    expect(text).toContain(`1 til ${SUCCESSION_CAPABILITY_MAX_DAYS} døgn, standard ${SUCCESSION_CAPABILITY_DEFAULT_DAYS}`);
    expect(SUCCESSION_MIN_CUSTODIANS).toBe(2);
    expect(text).toContain("minst to aktive custodians");
    expect(text).toContain("to distinkte custodians (distinkte PERSONER og distinkte NØKLER");
    expect(text).toContain("KLAR");
    expect(text).toContain("TØRRKJØRING");
    expect(text).toContain("Operatøren kan aldri godkjenne en succession");
    for (const code of SUCCESSION_CHECK_CODES) expect(text, code).toContain(`\`${code}\``);
  });

  it("§8: angrepstreet dekker de fem påkrevde angrepene (recovery-løkke, kontaktbytte, token-replay, tidsløp mot tilbakekalling, konto-enumerering) og de øvrige", () => {
    const text = section(8);
    for (const t of [
      "Kompromittert sesjon starter en recovery-løkke", "Kontaktbytte-angrep", "Token-replay / gjetting", "Tidsløp mot tilbakekalling", "Konto-enumerering", "Custodian-samarbeid", "Operatør (plattformeier) misbruker godkjenning", "Kompromittert api/worker",
      "Varselkanalen kompromitteres", "Gjenværende:", "Uautentisert tjenestenekt", "nedgraderer og utløper ALDRI noe", "BEKREFTET"
    ]) expect(text, t).toContain(t);
    expect(rowsStartingWith(text, /^\| [A-ZÆØÅ]/).length).toBeGreaterThanOrEqual(9);
  });

  it("§9-§10: utrullingen har SQL mot kolonner som finnes (audit_events.at, ikke occurred_at), trinnene AV -> observe -> enforce, NAS-trinnene og rollback er beskrevet", () => {
    const rollout = section(9);
    for (const t of [
      "FROM audit_events WHERE type = 'company_lock.would_deny'", "FROM audit_events WHERE type LIKE 'approval_prompt.%'", "JARVIS_MC_COMPANY_LOCK=observe", "JARVIS_MC_COMPANY_LOCK=enforce", "JARVIS_MC_RECOVERY=on", "`succession-enable`", "`set-tier`",
      "**Eierhandlinger på NAS-en", "`RECOVERY_CONTACT_`", "`contact-test`", "`contact-confirm", "NTP", "uten `--confirm` først"
    ]) expect(rollout, t).toContain(t);
    expect(rollout).not.toContain("occurred_at");
    const audit = read("modules/core/src/db/migrations/004_audit_cost.sql");
    for (const column of ["at ", "type ", "reason ", "payload "]) expect(audit, column).toContain(`  ${column}`);
    const rollback = section(10);
    for (const t of ["Sett flaggene tilbake til `off`", "restart api og worker", "Ingen data slettes", "forover-only", "`succession-revoke`"]) expect(rollback, t).toContain(t);
  });

  it("§12-§13: begrensningene og NOT VERIFIED er konkrete (ingenting er kjørt mot NAS, ekte kanal, ekte enhet eller IdP)", () => {
    const limits = section(12);
    for (const t of ["`idp_unavailable`", "MC-5a", "MC9", "MC11", "Tier-1-backupen", "NTP"]) expect(limits, t).toContain(t);
    const notVerified = section(13);
    for (const t of ["`ops/nas/company-lock.sh` og `ops/nas/recovery.sh`", "ekte SMS/Telegram", "hemmelighetsleverandør", "ekte iPhone/Watch", "ekte IdP", "klokkeavvik"]) expect(notVerified, t).toContain(t);
  });

  it("§11: anbefalte MC-13a-kroker og signalene står i dokumentet, og det finnes ingen MC-13a-kode i denne pakken", () => {
    const text = section(11);
    for (const t of ["**Anbefalte MC-13a-kroker", "`recovery_or_passkey`", "`channel_failure`", "`health_alert`", "MC-13a er uendret her"]) expect(text, t).toContain(t);
    for (const file of ["packages/contracts/src/company-lock.ts", "packages/contracts/src/recovery.ts", "apps/api/src/company-lock-wiring.ts", "apps/api/src/recovery-wiring.ts"]) {
      expect(read(file), file).not.toMatch(/from "\.\/security-events|from "\.\.\/.*security-event-recorder|SecurityEventRecorder/);
    }
  });

  it("fiks-runde 2: dokumentet sier det delta-reviewene ba om, og tallene er kodens (minstekrav til autentisert start, ærlig note om uautentisert selvbetjening, SOURCE_KEY som utrullingstrinn, låsrekkefølgen i 168 med forhåndsbygging, døde rader, prompt-vernet også for standard, same_slot, IdP-fristen, struping)", () => {
    const recovery = section(6);
    for (const t of [
      "operatør-, succession- og autentisert (enhetssignert økt, `trusted` enhet) start nedgraderer ved start", "`403 {\"error\": \"step_up_required\"}`", "**Hva kvotene IKKE kan (fiks-runde 2, A-M1, ærlig):**", "kan likevel nektes av en tredjepart som kjenner (tenant, person)",
      "Offerets egen start mens en ubekreftet rad fra en angriper er åpen", "STILLE `already_open`", "`same_slot`", "ALL varsling går i bakgrunnen", "en SUSPENDERT, ikke startet eller utløpt eier", "`expired`", "FRIST på 10 s"
    ]) expect(recovery, t).toContain(t);
    expect(RECOVERY_IDP_TIMEOUT_MS).toBe(10_000);
    expect(COMPANY_LOCK_HEALTH_SIGNAL_INTERVAL_MS).toBe(60_000);
    const rollout = section(9);
    for (const t of [
      "`JARVIS_RECOVERY_SOURCE_KEY` er satt", "nullstilles effektivt ved HVER omstart", "Plattformtelleren (120 starter per time) er ALLTID kun i prosessen", "Låsrekkefølgen i 168", "CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_class_d_deny_idx",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_trust_would_deny_idx", "`indisvalid = true`", "`migration_checksum_mismatch`", "«lag en NY migrasjon»", "IKKE disse to"
    ]) expect(rollout, t).toContain(t);
    // SQL-en i forhåndsbyggingen er NØYAKTIG definisjonene i migrasjonen (ellers hopper migreringen over en indeks med et annet innhold)
    const lock = readdirSync(join(ROOT, "modules/core/src/db/migrations")).find((f) => /^\d+_company_lock_prompt_ledger\.sql$/.test(f)) as string;
    const migration = read(`modules/core/src/db/migrations/${lock}`);
    for (const definition of [
      "audit_events_class_d_deny_idx ON audit_events (tenant_id, person_id, at) WHERE capability_class = 'D' AND decision = 'DENY';", "audit_events_trust_would_deny_idx ON audit_events (tenant_id, device_id, at) WHERE type = 'device.trust_would_deny';"
    ]) {
      expect(migration, definition).toContain(`CREATE INDEX IF NOT EXISTS ${definition}`);
      expect(rollout, definition).toContain(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${definition}`);
    }
    const lockSection = section(3);
    for (const t of ["**† Døde rader (fiks-runde 2, B-L4; ingen kodeendring):**", "**Hva risikoreglene faktisk fanger (fiks-runde 2, B-L4;", "En kompromittert ENHETSNØKKEL kan alltid lage et ferskt signert grant", "Prompt-vernet (5) er IKKE en del av Company Lock-friksjonen og gjelder også `standard`"]) expect(lockSection, t).toContain(t);
    expect(section(5)).toContain("Den gjelder ALLE tier, også `standard` og en organisasjon uten tier");
    expect(section(11)).toContain("høyst ETT per tenant og kode per minutt");
    expect(section(12)).toContain("Porten har en frist på 10 s under en fullføring");
    expect(section(15)).toContain("bør klasse D-avslag telles siden siste step-up i stedet for å nulles av et ferskt step-up?");
    // arbeidslogg og kommentarer som en reviewer pekte på
    expect(read("apps/api/src/main.ts")).toContain("de fire recovery-rutene (`POST /recovery/request`, `/recovery/confirm`, `/recovery/cancel` og `/recovery/contact/cancel`)");
    expect(read("docs/security/PROCESSING_INVENTORY.md")).toContain("to engangskoder: en avbruddskode `rct_` og, for en uautentisert start, en bekreftelseskode `rcf_`");
  });

  it("fiks-runde 3: dokumentet sier det lead-beslutningene D1 til D8 ba om (streng eierdefinisjon, IdP-forutsetningene, slutten av levetiden, indekskontrollene, kvotenes grenser, best effort-varsler, NOT VERIFIED, CLI-teksten), og kodebeskrivelsene i dem stemmer med koden", () => {
    const limits = RECOVERY_RATE_DEFAULTS;
    const recovery = section(6);
    const rollout = section(9);
    const known = section(12);
    const facts = read("modules/core/src/services/recovery-approver-facts.ts");
    const succession = read("modules/core/src/services/succession-service.ts");
    const admin = read("modules/core/src/services/recovery-admin-service.ts");
    const contracts = read("packages/contracts/src/recovery.ts");
    const dir = join(ROOT, "modules/core/src/db/migrations");
    const recoveryMigration = read(`modules/core/src/db/migrations/${readdirSync(dir).find((f) => /^\d+_recovery_succession\.sql$/.test(f)) as string}`);
    const lockMigration = read(`modules/core/src/db/migrations/${readdirSync(dir).find((f) => /^\d+_company_lock_prompt_ledger\.sql$/.test(f)) as string}`);

    // D1: den STRENGE eierdefinisjonen (6.2, punkt 5) er rolle-SQL-en i koden, og succession har fortsatt den eldre og svakere (12)
    for (const t of ["**Eierdefinisjonen er den STRENGE (fiks-runde 3, lead-beslutning D1, B2 N-A):**", "kun en TYPET eierrolle i `org_roles`", "eierpekeren (`organizations.owner_person_id`) mot en brukbar medlemsrad i SAMME tenant", "`role = 'owner'` og TOM `org_roles` kvalifiserer IKKE alene", "eieren bruker operatørveien (`ops/nas/recovery.sh approve`)", "Pinnet av `wpmc4b-fix3-roles`"]) expect(recovery, t).toContain(t);
    expect(facts).toContain("'owner' = ANY(pt.org_roles)");
    expect(facts).toContain("o.tenant_id = pt.tenant_id AND o.owner_person_id = pt.person_id");
    expect(facts).toContain("c.tenant_id = pt.tenant_id AND c.person_id = pt.person_id AND c.status = 'active'");
    expect(facts).toContain("s.tenant_id = pt.tenant_id AND s.enabled");
    for (const t of ["**Eierdefinisjonen i succession er svakere enn i godkjenning og varsling (fiks-runde 3, B2 N-A; INFO, `DEFERRED` til et kode-WP):**", "`subject_is_owner` i `succession-service.ts` har fortsatt den ELDRE, svakere definisjonen", "uten medlemsvindu", "en eierpeker uten krav om en brukbar medlemsrad", "subjektet er ingen godkjenner"]) expect(known, t).toContain(t);
    // den svakere definisjonen er der fortsatt (rettes den, MÅ dokumentet endres): ingen brukbar-rad-krav og ingen medlemsvindu
    expect(succession).toContain("pt.status = 'active' AND 'owner' = ANY(pt.org_roles)");
    expect(succession).toContain("OR EXISTS (SELECT 1 FROM organizations o WHERE o.tenant_id = $1 AND o.owner_person_id = $2)) AS subject_is_owner");
    expect(succession).not.toContain("USABLE_MEMBER_PT_SQL");

    // D2: de fem HARDE forutsetningene for en ekte IdP-adapter står i 12, og porten har i dag ingen frist
    for (const t of ["**IdP-adapterens HARDE forutsetninger (fiks-runde 3, B2 N-B; `BLOCKED_EXTERNAL`, ingen portendring nå):**", "MÅ være bygget (eget WP) FØR en ekte IdP-adapter kobles på", "det er en port, ikke en frivillig forbedring", "(1) tilbakestillingen er idempotent per `recovery_id`", "(2) porten får `deadline_ms` eller et `AbortSignal`", "(3) en revisjonsrad `recovery.blocked` (`idp_unavailable`) ved fristen og en markør `idp_attempted`", "(4) en sen suksess etter at eieren har avbrutt (`cancelByOwner`) avstemmes", "`B2-C1`", "(5) fristen slipper låsene, så samtidige `complete()`-kall kan gi OVERLAPPENDE IdP-kall (`B2-C3`)", "idempotensen i (1) er derfor obligatorisk", "Begge observasjonene (`B2-C1`, `B2-C3`) er pinnet som DAGENS atferd, ikke som ønsket atferd, av `wpmc4b-fix3-complete` (blokk E)"]) expect(known, t).toContain(t);
    const request = /export interface IdentityRecoveryRequest \{[^}]*\}/.exec(contracts)?.[0] ?? "";
    const port = /export interface IdentityRecoveryPort \{[^}]*\}/.exec(contracts)?.[0] ?? "";
    expect(request).toContain("recovery_id");
    expect(port).toContain("resetPasskey(request: IdentityRecoveryRequest)");
    expect(`${request}\n${port}`).not.toMatch(/deadline|AbortSignal|signal/i);
    expect(admin).toContain("Promise.race([call, deadline])");

    // D3: slutten av levetiden ved fullføring (PARTIAL), og triggeren som avviser på VEGGKLOKKEN (Y37) er der
    for (const t of ["**Slutten av levetiden ved fullføring (`PARTIAL`, fiks-runde 3, B2 N-C):**", "`lapsed` (levetiden er passert) leses FØR radlåsen er vunnet og sjekkes ikke på nytt før IdP-kallet", "kun `new_passkey` og `account_recovery`", "(`rejected_by_database`: ingen billett, raden står `approved` til sveipet utløper den)", "`lost_device` har ingen ekstern effekt", "`min(idpTimeoutMs, expires_at - nå)`) er `DEFERRED` til IdP-WP-en", "triggeren avviser på veggklokken, ikke på transaksjonsklokken"]) expect(known, t).toContain(t);
    expect(recoveryMigration).toContain("IF NEW.state IN ('approved', 'completed') AND clock_timestamp() >= OLD.expires_at THEN");

    // D4: kontrollene og forbehold for migrasjon 168 (9, punkt 1); migrasjonen har ingen `lock_timeout` (derfor `DEFERRED`)
    for (const t of ["**Kontroller og forbehold for migreringen (fiks-runde 3, B2 N-D; kun dokumentasjon, ingen migrasjonsendring):**", "(a) Kontroller en forhåndsbygd indeks med `indisvalid = true` OG riktig definisjon", "en UGYLDIG eller feil indeks med riktig NAVN hoppes stille over av `IF NOT EXISTS` og blir stående", "(b) `CREATE INDEX IF NOT EXISTS` tar fortsatt en SHARE-lås på `audit_events` til COMMIT, også når indeksene finnes", "(c) Kjør `migrate` rolig eller med api stoppet", "`deadlock detected` med MIGRERINGEN som offer", "(d) `SET LOCAL lock_timeout` i 168 er `DEFERRED`", "pg_get_indexdef(i.indexrelid) AS definition"]) expect(rollout, t).toContain(t);
    expect(lockMigration).not.toMatch(/lock_timeout/i);
    expect(lockMigration).toContain("CREATE INDEX IF NOT EXISTS audit_events_class_d_deny_idx");

    // D5 og D6: grensene i 6.1/6.2 og 12 er kodens tall (kvotene og `record_cap`)
    // WP-SECFIX6 (R12): subjektkvoten gjelder nå per (subjekt, kilde) for nektede forsøk: et medlem tåler `per_subject.max` forsøk per kilde, så en kilde (`per_source.max` per time) trenger `ceil(per_source.max / per_subject.max)` medlemmer
    const members = Math.ceil(limits.per_source.max / limits.per_subject.max);
    const sources = limits.per_tenant.max / limits.per_source.max;
    const perDay = (limits.per_tenant.max * 24) / limits.per_subject.max;
    expect([members, sources, perDay]).toEqual([2, 12, 480]);
    expect(recovery).toContain(`**Mettet ikke-tellende kategori (fiks-runde 3, A2-L1; \`DEFERRED\`, LOW, ingen kodeendring):** når kategorien for \`membership_unusable\` og \`rate_limited\` er mettet (${limits.per_tenant.record_cap} per time) lagres verken tikk eller revisjonsraden \`recovery.rate_limited\` for nektede forsøk resten av timen`);
    expect(recovery).toContain(`Kvotene (subjekt ${limits.per_subject.max} per døgn, pause, kilde) hviler på de TELLENDE tikkene, som alltid lagres, og signalet \`recovery_rate_limited\` gis likevel`);
    expect(recovery).toContain("unntak: er den ikke-tellende kategorien mettet, lagres det ingen tikk for et nektet forsøk resten av timen, se 6.1, A2-L1");
    const fill = `${members} brukbare medlemmer (${limits.per_subject.max} + ${limits.per_source.max - limits.per_subject.max} forsøk per kilde og time, pause ${limits.floor_pause_s} s) fra ${sources} kilder`;
    expect(recovery).toContain(`**Regnestykket (WP-SECFIX6, R12; \`PARTIAL\`, LOW):** nektede forsøk telles nå per (subjekt, kilde) og ikke mot subjektet alene, så det trengs færre gyldige subjekter enn før for å fylle tenant-taket: ${fill} (${limits.per_source.max} per time hver) = ${limits.per_tenant.max} tellende \`no_contact\`-tikk nekter ALL uautentisert start i tenanten i én time (før R12: 20 medlemmer)`);
    expect(recovery).toContain(`En VARIG sperre krever ca. ${perDay} (subjekt, kilde)-par i døgnet (${limits.per_tenant.max} per time i 24 timer, ${limits.per_subject.max} per par), f.eks. ${members} gyldige id-er fra ca. ${perDay / members} ulike kilder (før R12: ca. 480 gyldige id-er)`);
    expect(known).toContain(`**Tenant-taket kan fylles med GYLDIGE subjekter (\`PARTIAL\`, LOW, fiks-runde 3, A2-L2; tallene endret av WP-SECFIX6, R12):** ${members} brukbare medlemmer (${limits.per_subject.max} + ${limits.per_source.max - limits.per_subject.max} forsøk per kilde og time) fra ${sources} kilder = ${limits.per_tenant.max} tellende \`no_contact\`-tikk nekter ALL uautentisert start i tenanten i én time (før R12: 20 medlemmer); en varig sperre krever ca. ${perDay} (subjekt, kilde)-par i døgnet (før R12: ca. 480 gyldige id-er)`);
    expect(known).toContain(`(A2-L1, \`DEFERRED\`) er den ikke-tellende kategorien mettet (${limits.per_tenant.record_cap} per time)`);

    // D7: best effort-varsler, tomt mottakersett, ikke et orakel, høyst 20 eiere (kodens `LIMIT 20`), og NOT VERIFIED (13)
    for (const t of ["**Best effort (fiks-runde 3, A2-I1; INFO):**", "`notifications_delivered` og `sent: 0` også når ingen mottaker er tilgjengelig", "DENY/`notification_failed`", "uten nytt forsøk og er tapt hvis prosessen dør", "`recovery.contact_confirmed` og `recovery.cancelled` finnes alltid", "**Dette svaret er IKKE et konto- eller enhetsorakel (fiks-runde 3, A2-I3):**", "ingen id i kroppen", "unntatt 800 ms-minstetiden", "begrenset til de 20 første (`LIMIT 20` i `recovery-notifier.ts`)"]) expect(recovery, t).toContain(t);
    expect(read("modules/core/src/services/recovery-notifier.ts")).toContain("ORDER BY person_id LIMIT 20");
    expect(RECOVERY_REASON_CODES).toContain("notifications_delivered");
    expect(RECOVERY_REASON_CODES).toContain("notification_failed");
    const notVerified = section(13);
    for (const t of ["en ekte IdP-ADAPTER", "vranglås (`deadlock detected`)", "byggetiden for de to indeksene på en ekte, stor `audit_events`", "sommertid", "`enforce` med autentiseringsstyrken `signed` og posture-evidens fra ekte enheter"]) expect(notVerified, t).toContain(t);

    // D8: CLI-teksten i koden og i dokumentet (6.3)
    expect(read("apps/api/src/recovery-cli.ts")).toContain("AVVIST: no_free_contact_slot (alle ti plassene er i bruk av ventende eller aktive kontakter, eller av en kontakt som er fjernet siste 24 timer)");
    for (const t of ["Grensen er NØYAKTIG 24 timer", "avviser dry-run med `AVVIST: no_free_contact_slot (...)`", "teksten sier nå også at en kontakt fjernet siste 24 timer opptar en plass (fiks-runde 3, D8: kun teksten er endret, ikke regelen)"]) expect(recovery, t).toContain(t);

    // ledger-linjen DV6-FIKS3 (15) lister de nye DEFERRED/PARTIAL-punktene, og §14 nevner de nye testene
    const proposals = section(15);
    for (const t of ["- **DV6-FIKS3 (fiks-runde 3, delta-reviewene A2 og B2; KUN tester, dokumentasjon og én CLI-tekst, ingen annen produksjonskode):**", "(a) de 13 overlevende mutantene er drept av permanente tester", "**Nye `DEFERRED`/`PARTIAL`-punkter (alle i 12):**", "(i) `subject_is_owner`", "(ii) IdP-adapterens fem HARDE forutsetninger", "(iii) slutten av levetiden ved fullføring (`PARTIAL`", "(iv) migrasjon 168", "(v) en mettet ikke-tellende kategori", "(vi) tenant-taket kan fylles med GYLDIGE subjekter (`PARTIAL`, LOW", "(vii) varslene om bekreftelse og avbrudd er best effort", "(viii) høyst 20 org-eiere varsles per start"]) expect(proposals, t).toContain(t);
    expect(proposals).toContain(`en varig sperre krever ca. ${perDay} gyldige id-er i døgnet, autentisert start og operatør er upåvirket`);
    expect(proposals.indexOf("**DV6-FIKS2 ")).toBeGreaterThan(-1);
    expect(proposals.indexOf("**DV6-FIKS3 ")).toBeGreaterThan(proposals.indexOf("**DV6-FIKS2 "));
    expect(proposals.indexOf("**LG7**")).toBeGreaterThan(proposals.indexOf("**DV6-FIKS3 "));
    const tests = section(14);
    for (const name of ["wpmc4b-fix3-roles", "wpmc4b-fix3-complete", "wpmc4b-fix3-throttle", "wpmc4b-fix3-routes-background"]) expect(tests, name).toContain(`\`${name}\``);
  });

  it("§15: forslagene (D, Q, ledger) står i dokumentet og IKKE i de delte dokumentene (de føres av lead)", () => {
    const text = section(15);
    for (const t of ["**DV2**", "**DV4**", "**DV5**", "**DV6**", "**LG7**", "**Q-forslag", "**Ledger-/matriselinjer:**"]) expect(text, t).toContain(t);
    for (const shared of ["docs/DECISIONS_AND_ASSUMPTIONS.md", "docs/OPEN_QUESTIONS.md", "docs/remediation/FINDINGS_LEDGER.md", "docs/PROJECT_STATUS.md"]) {
      expect(read(shared), shared).not.toContain("WPMC4B_COMPANY_LOCK_RECOVERY");
    }
  });
});
