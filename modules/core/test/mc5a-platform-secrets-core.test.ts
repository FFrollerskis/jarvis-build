import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_SERVICES_JOINED_SOURCE,
  DISPLAY_NAME_SOURCE,
  EVENT_ROTATION_REASONS,
  PLAN_MAX_AGE_DAYS,
  PLATFORM_ACTOR_SOURCE,
  PLATFORM_ID_SOURCE,
  PURPOSE_SOURCE,
  VAULT_KEY_SOURCE,
  TENANT_RUNTIME_SERVICE_SOURCE,
  VAULT_PATH_SOURCE,
  assessRotation,
  buildStaleReport,
  effectiveMaxAgeDays,
  eventRequiresRotation,
  isRotationDue,
  listStaleEntries,
  looksLikeSecretValue,
  toEv17CredentialStates,
  validateActor,
  validateRegistration,
  type PlatformSecretEntry
} from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K1/K3/K7): RENE funksjoner - verdi-fri validering av metadata, forfallsberegning (D-MC-36), stale-deteksjon og EV-17-kontrakten. Ingen database.
 * Alle hemmelighetslignende testverdier bygges SAMMENSATT ved kjoering (aldri en ekte-lignende literal i kildefilen).
 */
const DAY = 86_400_000;
const NOW = new Date("2026-12-01T12:00:00.000Z");
const daysAgo = (n: number, from: Date = NOW): Date => new Date(from.getTime() - n * DAY);

function entry(over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry {
  return {
    platform_secret_id: "prod.example-token", environment: "prod", category: "dns", display_name: "Example token", purpose: "Syntetisk testoppforing", owner_role: "platform_owner",
    storage: "platform_vault", vault_path: "/dns", vault_key: "EXAMPLE_TOKEN", legacy_ref: "JARVIS_EXAMPLE_TOKEN", legacy_removed_at: null, allowed_services: ["platform-plane"],
    risk_class: "D", rotation_policy: "max_age", max_age_days_override: null, break_glass_policy: "none", status: "active", rotation_due_reason: null,
    last_rotated_at: daysAgo(1), last_used_at: daysAgo(1), last_used_by_service: "platform-plane", retired_at: null, version: 1,
    created_at: daysAgo(40), updated_at: daysAgo(1), created_by: "system:test", updated_by: "system:test", ...over
  };
}

const valid = {
  platform_secret_id: "prod.example-token", environment: "prod", category: "dns", display_name: "Example token", purpose: "Syntetisk testoppforing", owner_role: "platform_owner",
  storage: "platform_vault", vault_path: "/dns", vault_key: "EXAMPLE_TOKEN", legacy_ref: "JARVIS_EXAMPLE_TOKEN", allowed_services: ["platform-plane"], risk_class: "D", rotation_policy: "max_age",
  break_glass_policy: "none"
};

/** En etikett paa NOYAKTIG n tegn av korte ord (aldri et langt ord), slutter paa en bokstav. */
const label = (n: number): string => "ab ".repeat(Math.ceil(n / 3)).slice(0, n).replace(/ $/, "b");

const fields = (r: ReturnType<typeof validateRegistration>): string[] => (r.ok ? [] : r.problems.map((p) => `${p.field}:${p.code}`));

describe("validateRegistration: gyldig input og normalisering", () => {
  it("godtar en gyldig oppfoering og fyller standarder (status not_migrated, sortert/dedupet allowed_services, null for utelatt)", () => {
    const r = validateRegistration({ ...valid, allowed_services: ["platform-plane", "migrate", "platform-plane"] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ status: "not_migrated", allowed_services: ["migrate", "platform-plane"], max_age_days_override: null, last_rotated_at: null });
    expect(r.value).not.toHaveProperty("legacy_removed_at"); // bekreftelsen av fjernet kopi er en egen, revidert handling - aldri en del av registreringen
  });

  it("en lang beskrivende slug av rene ord er IKKE verdi-lignende (bare ord med siffer/hex er det); 62 tegn er grensen", () => {
    expect(validateRegistration({ ...valid, platform_secret_id: "prod.cloudflare-dns-api-token-for-production-zones-primary" }).ok).toBe(true);
    expect(validateRegistration({ ...valid, platform_secret_id: `prod.${"ab-".repeat(20)}ab` }).ok).toBe(true);
    expect(validateRegistration({ ...valid, platform_secret_id: `prod.${"ab-".repeat(21)}ab` }).ok).toBe(false); // 65 tegn: over moensterets grense
    expect(looksLikeSecretValue("cloudflare-dns-api-token-for-production-zones")).toBe(false);
    expect(looksLikeSecretValue(`${"abcd1234".repeat(4)}`)).toBe(true); // 32 tegn med siffer
  });

  it("aktiv registrering krever last_rotated_at (rotasjonsgrunnlag), ikke i fremtiden; kun status not_migrated/active kan registreres", () => {
    const at = { now: NOW };
    expect(fields(validateRegistration({ ...valid, status: "active" }, at))).toEqual(["last_rotated_at:required_for_active"]);
    expect(validateRegistration({ ...valid, status: "active", last_rotated_at: daysAgo(3) }, at).ok).toBe(true);
    expect(fields(validateRegistration({ ...valid, status: "active", last_rotated_at: new Date(NOW.getTime() + 10 * DAY) }, at))).toEqual(["last_rotated_at:in_future"]);
    expect(fields(validateRegistration({ ...valid, status: "rotation_due" }))).toEqual(["status:not_registrable"]);
    expect(fields(validateRegistration({ ...valid, status: "retired" }))).toEqual(["status:not_registrable"]);
  });

  it("host_env/offline_escrow forbyr vault-peker; platform_vault krever begge", () => {
    expect(validateRegistration({ ...valid, storage: "host_env", vault_path: null, vault_key: null }).ok).toBe(true);
    expect(validateRegistration({ ...valid, storage: "offline_escrow", vault_path: undefined, vault_key: undefined }).ok).toBe(true);
    expect(fields(validateRegistration({ ...valid, storage: "host_env" }))).toEqual(["vault_path:forbidden_for_storage", "vault_key:forbidden_for_storage"]);
    expect(fields(validateRegistration({ ...valid, vault_path: null, vault_key: null }))).toEqual(["vault_path:required_for_storage", "vault_key:required_for_storage"]);
  });

  it("special krever en ikke-kalender rotasjonspolicy; override kun med max_age og aldri over planens verdi for klassen", () => {
    expect(fields(validateRegistration({ ...valid, risk_class: "special", rotation_policy: "max_age" }))).toEqual(["rotation_policy:special_no_calendar"]);
    expect(validateRegistration({ ...valid, risk_class: "special", rotation_policy: "runbook_only", break_glass_policy: "offline_escrow" }).ok).toBe(true);
    expect(fields(validateRegistration({ ...valid, rotation_policy: "event_driven", max_age_days_override: 10 }))).toEqual(["max_age_days_override:requires_max_age_policy"]);
    for (const [cls, ok, tooHigh] of [["A", 365, 366], ["B", 180, 181], ["C", 90, 91], ["D", 30, 31]] as const) {
      expect(validateRegistration({ ...valid, risk_class: cls, max_age_days_override: ok }).ok, `${cls}=${ok}`).toBe(true);
      expect(fields(validateRegistration({ ...valid, risk_class: cls, max_age_days_override: tooHigh })), `${cls}=${tooHigh}`).toEqual(["max_age_days_override:above_plan_ceiling"]);
    }
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(fields(validateRegistration({ ...valid, max_age_days_override: bad })), String(bad)).toEqual(["max_age_days_override:invalid"]);
  });
});

describe("validateRegistration: avvisning (feil rapporteres som felt:kode, ALDRI verdien)", () => {
  it("lukkede mengder, monstre og tenant-runtime-tjenester", () => {
    expect(fields(validateRegistration({ ...valid, category: "tenant" }))).toEqual(["category:invalid_enum"]);
    expect(fields(validateRegistration({ ...valid, environment: "test", platform_secret_id: "test.example-token" }))).toEqual(["environment:invalid_enum", "platform_secret_id:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, environment: "dev" }))).toEqual(["platform_secret_id:environment_mismatch"]);
    expect(fields(validateRegistration({ ...valid, owner_role: "root" }))).toEqual(["owner_role:invalid_enum"]);
    expect(fields(validateRegistration({ ...valid, risk_class: "E" }))).toEqual(["risk_class:invalid_enum"]);
    expect(fields(validateRegistration({ ...valid, vault_path: "/a/../b" }))).toEqual(["vault_path:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, vault_key: "lower_case" }))).toEqual(["vault_key:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, legacy_ref: "NAME=VALUE" }))).toEqual(["legacy_ref:invalid_pattern"]);
    for (const svc of ["api", "worker", "voice", "voice-gateway", "browser", "browser-gateway", "tenant-worker", "tenant-runtime", "jarvis-app", "jarvis-api", "jarvis-worker", "jarvis-runtime"]) {
      expect(fields(validateRegistration({ ...valid, allowed_services: ["platform-plane", svc] })), svc).toEqual(["allowed_services:tenant_runtime_service"]);
    }
    expect(fields(validateRegistration({ ...valid, allowed_services: [] }))).toEqual(["allowed_services:invalid"]);
    expect(fields(validateRegistration({ ...valid, allowed_services: Array.from({ length: 13 }, (_, i) => `svc-${i}`) }))).toEqual(["allowed_services:invalid"]);
    expect(fields(validateRegistration({ ...valid, allowed_services: ["Bad Name"] }))).toEqual(["allowed_services:invalid"]);
    expect(fields(validateRegistration({ ...valid, allowed_services: ["xx|api"] }))).toEqual(["allowed_services:invalid"]);
  });

  it("mangler/feil type: required, aldri en kastet unntak; ikke-objekt avvises", () => {
    expect(validateRegistration(null).ok).toBe(false);
    expect(validateRegistration("x").ok).toBe(false);
    const { display_name: _omit, ...rest } = valid;
    void _omit;
    expect(fields(validateRegistration(rest))).toEqual(["display_name:required"]);
    expect(fields(validateRegistration({ ...valid, display_name: 42 }))).toEqual(["display_name:required"]);
  });

  it("verdi-lignende innhold i en etikett avvises (skanner + form), og feilene baerer ALDRI den avviste teksten", () => {
    const ghToken = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const bearer = ["Bearer", " ", "abcdefghijklmnop", "qrstuvwx1234"].join("");
    const pem = ["-----BEGIN ", "PRIVATE KEY-----", "MIIEvQIBADANBg"].join("");
    const longToken = "Zk3" + "q9Xv2LmN8bT5rY7uW1eC4dF6gH0jA";
    const hex = ["9f86d081884c7d659a2f", "eaa0c55ad015a3bf4f1b"].join("");
    const cases: Array<[string, string]> = [["display_name", ghToken], ["purpose", bearer], ["display_name", pem], ["purpose", longToken], ["display_name", hex], ["purpose", `password is ${"Hunter2Hunter2"}`]];
    for (const [field, text] of cases) {
      const r = validateRegistration({ ...valid, [field]: text });
      expect(r.ok, `${field}`).toBe(false);
      expect(JSON.stringify(r), `${field}: feilen skal ikke inneholde verdien`).not.toContain(text);
      expect(JSON.stringify(r)).not.toContain(text.slice(4, 20));
    }
  });

  it("identifikatorfeltene avviser lange tilfeldige segmenter og verdi-lignende former (vault_key/legacy_ref/id)", () => {
    const rnd = "Q8ZK3M2VX7B4N9TL5RYW"; // 20 tegn, syntetisk, STORE bokstaver og siffer
    expect(fields(validateRegistration({ ...valid, vault_key: `EXAMPLE_${rnd}` }))).toEqual(["vault_key:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, legacy_ref: `JARVIS_${rnd}` }))).toEqual(["legacy_ref:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, platform_secret_id: `prod.${rnd.toLowerCase()}x` }))).toEqual(["platform_secret_id:invalid_pattern"]); // 21 tegn uten skille
    expect(validateRegistration({ ...valid, vault_key: "A".repeat(16) }).ok).toBe(true);
    expect(fields(validateRegistration({ ...valid, vault_key: "A".repeat(17) }))).toEqual(["vault_key:invalid_pattern"]);
  });

  it("etikettene: nordiske bokstaver og tillatt tegnsett virker; = : @ # ' \" < > og linjeskift avvises; lengdegrensene er 80/160; ord over 24 tegn avvises", () => {
    expect(validateRegistration({ ...valid, display_name: "Sikkerhetskopinøkkel (årlig)", purpose: "Brukes av æøå-rutine, kvartalsvis vedlikehold/rotasjon" }).ok).toBe(true);
    for (const bad of ["a=b", "a:b", "a@b", "a#b", "a'b", 'a"b', "a<b", "a>b", "a\nb", " leading", "trailing ", "x"]) {
      expect(validateRegistration({ ...valid, display_name: bad }).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(validateRegistration({ ...valid, display_name: label(80) }).ok).toBe(true);
    expect(validateRegistration({ ...valid, display_name: label(81) }).ok).toBe(false);
    expect(validateRegistration({ ...valid, purpose: label(160) }).ok).toBe(true);
    expect(validateRegistration({ ...valid, purpose: label(161) }).ok).toBe(false);
    expect(validateRegistration({ ...valid, display_name: `Word ${"x".repeat(24)}` }).ok).toBe(true);
    expect(validateRegistration({ ...valid, display_name: `Word ${"x".repeat(25)}` }).ok).toBe(false);
  });
});

describe("looksLikeSecretValue", () => {
  it("fanger kjente tokenformer, lange tilfeldige ord (bokstav+siffer med hoy entropi), lange hex-strenger og PEM; lar vanlige etiketter passere", () => {
    const hits = [
      ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
      ["sk", "-ant-", "api03-abcdefghij1234567890"].join(""),
      ["AK", "IA", "ABCDEFGHIJKLMNOP"].join(""),
      "Zk3q9Xv2LmN8bT5rY7uW",
      ["9f86d081884c7d659a2f", "eaa0c55ad015a3bf4f1b"].join(""),
      ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
      ["postgres", "://admin:", "s3cretPassw0rd@db:5432/x"].join("")
    ];
    for (const h of hits) expect(looksLikeSecretValue(h), h.slice(0, 12)).toBe(true);
    const clean = ["Cloudflare API token", "Sikkerhetskopinokkel", "Databaseadministrator (root)", "Brukes av vedlikeholdsjobb kvartalsvis", "S3 backup bucket", "OAuth2 client", "Ny rotasjon hver 90 dag"];
    for (const c of clean) expect(looksLikeSecretValue(c), c).toBe(false);
  });

  it("lengdegrensene: et ord paa 32+ tegn med et siffer er en token selv med lav entropi og uten hex; 24+ hex-tegn er en token selv uten siffer; ett tegn kortere er et vanlig ord", () => {
    const word = (n: number): string => "zebra".repeat(Math.ceil(n / 5)).slice(0, n);
    // (siffer, ikke hex, lav entropi: ingen annen regel faar tak i dem)
    expect(looksLikeSecretValue(`${word(35)}9`), "36 tegn + ett siffer").toBe(true);
    expect(looksLikeSecretValue(`${word(31)}9`), "32 tegn (grensen) + ett siffer").toBe(true);
    expect(looksLikeSecretValue(`${word(30)}9`), "31 tegn + ett siffer").toBe(false);
    expect(looksLikeSecretValue(word(45)), "45 tegn uten siffer er et beskrivende ord").toBe(false);
    // rene hex-tegn uten siffer (en repeterende, lav-entropi streng): kun hex-regelen
    const hex = (n: number): string => "abc".repeat(Math.ceil(n / 3)).slice(0, n);
    expect(looksLikeSecretValue(hex(30)), "30 hex-tegn").toBe(true);
    expect(looksLikeSecretValue(hex(24)), "24 hex-tegn (grensen)").toBe(true);
    expect(looksLikeSecretValue(hex(23)), "23 hex-tegn").toBe(false);
    expect(looksLikeSecretValue(`${hex(24)}g`), "25 tegn, ikke lenger ren hex").toBe(false);
    // ordene vurderes enkeltvis (mellomrom deler): mange korte ord er aldri en token
    expect(looksLikeSecretValue("abc ".repeat(20)), "mange korte hex-ord").toBe(false);
  });
});

describe("validateActor: alt merket med aktoer (regel 4)", () => {
  it("person/system/service med id, kilde og valgfri task_id/session_id; etikett kind:id; ugyldig avvises uten verdi", () => {
    const ok = validateActor({ kind: "person", id: "p-owner", source: "owner_cli", task_id: "task-1", session_id: "sess-1" });
    expect(ok).toEqual({ ok: true, value: { kind: "person", id: "p-owner", source: "owner_cli", task_id: "task-1", session_id: "sess-1", label: "person:p-owner" } });
    expect(validateActor({ kind: "system", id: "seed", source: "seed" })).toMatchObject({ ok: true, value: { label: "system:seed", task_id: null, session_id: null } });
    for (const bad of [{ kind: "robot", id: "x", source: "s" }, { kind: "person", id: "a b", source: "cli" }, { kind: "person", id: "x", source: "Has Space" }, { kind: "person", id: "", source: "cli" }, { kind: "service", id: "x", source: "cli", task_id: "a b" }, null, "x"]) {
      expect(validateActor(bad as never).ok, JSON.stringify(bad)).toBe(false);
    }
    const r = validateActor({ kind: "person", id: "x".repeat(81), source: "cli" });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("xxxxxxxx");
  });

  it("monsterne er identiske med SQL-CHECKene i migrasjon 172/173 (ingen drift mellom kode og skjema)", () => {
    const sql172 = readFileSync(fileURLToPath(new URL("../src/db/migrations/172_platform_secret_registry.sql", import.meta.url)), "utf8");
    const sql173 = readFileSync(fileURLToPath(new URL("../src/db/migrations/173_platform_secret_audit.sql", import.meta.url)), "utf8");
    for (const [name, source] of Object.entries({ PLATFORM_ID_SOURCE, DISPLAY_NAME_SOURCE, PURPOSE_SOURCE, VAULT_PATH_SOURCE, VAULT_KEY_SOURCE, ALLOWED_SERVICES_JOINED_SOURCE, TENANT_RUNTIME_SERVICE_SOURCE, PLATFORM_ACTOR_SOURCE })) {
      expect(source.length, name).toBeGreaterThan(8);
      expect(sql172.includes(`'${source}'`), `${name} staar ordrett i 172`).toBe(true);
    }
    expect(sql173.includes(`'${PLATFORM_ID_SOURCE}'`)).toBe(true);
  });
});

describe("rotasjon (D-MC-36): planens maksimum A 365 / B 180 / C 90 / D 30 dager", () => {
  it("standardtabellen er planens", () => {
    expect(PLAN_MAX_AGE_DAYS).toEqual({ A: 365, B: 180, C: 90, D: 30 });
  });

  it("forfall paa grensen: IKKE forfalt 1 ms foer fristen, forfalt NAAR fristen er naadd (inklusiv), og overdue_days teller hele dager etter", () => {
    for (const [cls, days] of Object.entries(PLAN_MAX_AGE_DAYS)) {
      const rotated = daysAgo(0, new Date("2026-01-01T00:00:00.000Z"));
      const e = entry({ risk_class: cls as "A", last_rotated_at: rotated });
      const dueAt = new Date(rotated.getTime() + days * DAY);
      expect(isRotationDue(e, new Date(dueAt.getTime() - 1)), `${cls} -1ms`).toBe(false);
      expect(isRotationDue(e, dueAt), `${cls} paa fristen`).toBe(true);
      expect(isRotationDue(e, new Date(dueAt.getTime() + 1)), `${cls} +1ms`).toBe(true);
      const a = assessRotation(e, new Date(dueAt.getTime() + 3 * DAY + 1000));
      expect(a).toMatchObject({ due: true, reason: "max_age", basis: "calendar", max_age_days: days, overdue_days: 3 });
      expect(a.due_at?.toISOString()).toBe(dueAt.toISOString());
    }
  });

  it("override kan bare stramme: effektiv grense er min(klasse, override); en override over klassen (ugyldig rad) gir fortsatt klassens grense", () => {
    expect(effectiveMaxAgeDays(entry({ risk_class: "A", max_age_days_override: 100 }), PLAN_MAX_AGE_DAYS)).toBe(100);
    expect(effectiveMaxAgeDays(entry({ risk_class: "D", max_age_days_override: 10 }), PLAN_MAX_AGE_DAYS)).toBe(10);
    expect(effectiveMaxAgeDays(entry({ risk_class: "D", max_age_days_override: 99 }), PLAN_MAX_AGE_DAYS)).toBe(30);
    expect(effectiveMaxAgeDays(entry({ risk_class: "B" }), { ...PLAN_MAX_AGE_DAYS, B: 60 })).toBe(60);
    // en policytabell som er LEMPET over planen (korrupt) kan aldri gi en lengre frist enn planens tak
    expect(effectiveMaxAgeDays(entry({ risk_class: "B" }), { ...PLAN_MAX_AGE_DAYS, B: 999 })).toBe(180);
    expect(effectiveMaxAgeDays(entry({ risk_class: "special", rotation_policy: "runbook_only" }), PLAN_MAX_AGE_DAYS)).toBeNull();
    expect(effectiveMaxAgeDays(entry({ rotation_policy: "event_driven" }), PLAN_MAX_AGE_DAYS)).toBeNull();
    expect(effectiveMaxAgeDays(entry({ rotation_policy: "provider_specific" }), PLAN_MAX_AGE_DAYS)).toBeNull();
  });

  it("special har ALDRI en kalenderfrist, heller ikke i en (ugyldig) kombinasjon special + max_age (skjemaet avviser den, men den rene funksjonen stoler ikke paa det): ingen frist, ikke forfalt etter 10 aar, ingen uendelig grense", () => {
    const hostile = entry({ risk_class: "special", rotation_policy: "max_age", max_age_days_override: 10, last_rotated_at: daysAgo(3650) });
    expect(effectiveMaxAgeDays(hostile, PLAN_MAX_AGE_DAYS)).toBeNull();
    expect(effectiveMaxAgeDays({ ...hostile, max_age_days_override: null }, PLAN_MAX_AGE_DAYS)).toBeNull();
    expect(assessRotation(hostile, NOW)).toMatchObject({ due: false, basis: "none", max_age_days: null, due_at: null, overdue_days: 0 });
    expect(isRotationDue(hostile, NOW)).toBe(false);
  });

  it("ingen blind kalenderrotasjon: special og ikke-max_age forfaller aldri av alder (selv etter 10 aar); retired/not_migrated vurderes ikke", () => {
    const old = daysAgo(3650);
    for (const e of [entry({ risk_class: "special", rotation_policy: "runbook_only", last_rotated_at: old }), entry({ rotation_policy: "event_driven", last_rotated_at: old }), entry({ rotation_policy: "provider_specific", last_rotated_at: old })]) {
      expect(isRotationDue(e, NOW), `${e.risk_class}/${e.rotation_policy}`).toBe(false);
      expect(assessRotation(e, NOW)).toMatchObject({ due: false, basis: "none", due_at: null });
    }
    expect(assessRotation(entry({ status: "retired", retired_at: daysAgo(1), last_rotated_at: old }), NOW)).toMatchObject({ due: false, basis: "not_applicable" });
    expect(assessRotation(entry({ status: "not_migrated", last_rotated_at: null }), NOW)).toMatchObject({ due: false, basis: "not_applicable" });
  });

  it("hendelsesstyrt: status rotation_due er forfalt uansett alder, med aarsaken fra raden; aktiv uten rotasjonsgrunnlag er ALDRI stille grei (forfalt: baseline_missing)", () => {
    expect(assessRotation(entry({ status: "rotation_due", rotation_due_reason: "leak_suspected", last_rotated_at: daysAgo(1) }), NOW)).toMatchObject({ due: true, reason: "leak_suspected", basis: "event" });
    expect(assessRotation(entry({ status: "rotation_due", rotation_due_reason: "max_age", last_rotated_at: daysAgo(400) }), NOW)).toMatchObject({ due: true, reason: "max_age", basis: "calendar" });
    expect(assessRotation(entry({ status: "rotation_due", rotation_due_reason: "incident", rotation_policy: "runbook_only", risk_class: "special" }), NOW)).toMatchObject({ due: true, reason: "incident", basis: "event" });
    expect(assessRotation(entry({ status: "active", last_rotated_at: null }), NOW)).toMatchObject({ due: true, reason: "baseline_missing", basis: "calendar" });
  });

  it("hendelsesregler per klasse (plan 5.4): lekkasje/kompromittering alltid; A: owner change; B: offboarding/permission change; D: incident/owner change; manuell/provider-varsel alltid", () => {
    for (const cls of ["A", "B", "C", "D", "special"] as const) {
      for (const ev of ["leak_suspected", "compromise_suspected", "manual", "provider_notice"] as const) expect(eventRequiresRotation(cls, ev), `${cls} ${ev}`).toBe(true);
      expect(eventRequiresRotation(cls, "max_age"), `${cls} max_age er kalender, ikke en hendelse`).toBe(false);
    }
    expect(eventRequiresRotation("A", "owner_change")).toBe(true);
    expect(eventRequiresRotation("A", "offboarding")).toBe(false);
    expect(eventRequiresRotation("B", "offboarding")).toBe(true);
    expect(eventRequiresRotation("B", "permission_change")).toBe(true);
    expect(eventRequiresRotation("B", "incident")).toBe(false);
    expect(eventRequiresRotation("C", "owner_change")).toBe(false);
    expect(eventRequiresRotation("D", "incident")).toBe(true);
    expect(eventRequiresRotation("D", "owner_change")).toBe(true);
    expect(eventRequiresRotation("D", "offboarding")).toBe(false);
    expect(eventRequiresRotation("special", "incident")).toBe(true);
    expect([...EVENT_ROTATION_REASONS].sort()).toEqual(["compromise_suspected", "incident", "leak_suspected", "manual", "offboarding", "owner_change", "permission_change", "provider_notice"]);
  });
});

describe("listStaleEntries: forfalt rotasjon, ubrukt og gammel kopi", () => {
  it("rotasjon forfalt: rangert (hoyest alvor foerst, hendelse foer kalender ved likt alvor; lekkasje er alltid hoy), kun aktive/forfalte, aldri retired/not_migrated", () => {
    const entries = [
      entry({ platform_secret_id: "prod.a-fresh", vault_key: "A_FRESH", risk_class: "A", last_rotated_at: daysAgo(10) }),
      entry({ platform_secret_id: "prod.d-late", vault_key: "D_LATE", risk_class: "D", last_rotated_at: daysAgo(45) }),
      entry({ platform_secret_id: "prod.b-late", vault_key: "B_LATE", risk_class: "B", last_rotated_at: daysAgo(200) }),
      entry({ platform_secret_id: "prod.c-event", vault_key: "C_EVENT", risk_class: "C", status: "rotation_due", rotation_due_reason: "leak_suspected" }),
      entry({ platform_secret_id: "prod.retired", vault_key: "RETIRED_X", status: "retired", retired_at: daysAgo(1), last_rotated_at: daysAgo(900) }),
      entry({ platform_secret_id: "prod.pending", vault_key: "PENDING_X", status: "not_migrated", last_rotated_at: null })
    ];
    const rotation = listStaleEntries(entries, NOW).filter((f) => f.kind === "rotation_overdue");
    expect(rotation.map((f) => f.platform_secret_id)).toEqual(["prod.c-event", "prod.d-late", "prod.b-late"]);
    expect(rotation[0]).toMatchObject({ severity: "high", days: 1, risk_class: "C" });
    expect(rotation[1]).toMatchObject({ severity: "high", days: 15, risk_class: "D" });
    expect(rotation[2]).toMatchObject({ severity: "medium", days: 20, risk_class: "B" });
  });

  it("ubrukt: siste bruk (ellers rotasjon/oppretting) eldre enn terskelen; special og backup er unntatt; grensen er streng (>)", () => {
    const base = { last_rotated_at: daysAgo(30), created_at: daysAgo(400) };
    const entries = [
      entry({ platform_secret_id: "prod.u-old", vault_key: "U_OLD", risk_class: "A", last_used_at: daysAgo(181), last_used_by_service: "platform-plane", ...base }),
      entry({ platform_secret_id: "prod.u-edge", vault_key: "U_EDGE", risk_class: "A", last_used_at: daysAgo(180), last_used_by_service: "platform-plane", ...base }),
      entry({ platform_secret_id: "prod.u-never", vault_key: "U_NEVER", risk_class: "A", last_used_at: null, last_used_by_service: null, last_rotated_at: daysAgo(181) }),
      entry({ platform_secret_id: "prod.u-special", vault_key: "U_SPECIAL", risk_class: "special", rotation_policy: "runbook_only", last_used_at: daysAgo(900), ...base }),
      entry({ platform_secret_id: "prod.u-backup", vault_key: "U_BACKUP", risk_class: "A", category: "backup", last_used_at: daysAgo(900), ...base })
    ];
    const unused = listStaleEntries(entries, NOW).filter((f) => f.kind === "unused");
    expect(unused.map((f) => f.platform_secret_id).sort()).toEqual(["prod.u-never", "prod.u-old"]);
    expect(listStaleEntries(entries, NOW, { unusedAfterDays: 365 }).filter((f) => f.kind === "unused")).toEqual([]);
  });

  it("alvor: forfalt kalender A lav / B og C medium / D hoey; special (kun hendelse) er ALLTID hoey; lekkasje, kompromittering og incident er hoeye i alle klasser; en manuell hendelse foelger klassen", () => {
    type Risk = PlatformSecretEntry["risk_class"];
    const severity = (e: PlatformSecretEntry): string | undefined => listStaleEntries([e], NOW).find((f) => f.kind === "rotation_overdue")?.severity;
    const calendar = (risk_class: Risk, age: number): PlatformSecretEntry => entry({ risk_class, last_rotated_at: daysAgo(age), last_used_at: daysAgo(1) });
    expect(severity(calendar("A", 400))).toBe("low");
    expect(severity(calendar("B", 200))).toBe("medium");
    expect(severity(calendar("C", 100))).toBe("medium");
    expect(severity(calendar("D", 40))).toBe("high");
    const event = (risk_class: Risk, reason: NonNullable<PlatformSecretEntry["rotation_due_reason"]>): PlatformSecretEntry =>
      entry({ risk_class, status: "rotation_due", rotation_due_reason: reason, rotation_policy: risk_class === "special" ? "runbook_only" : "max_age", last_rotated_at: daysAgo(1), last_used_at: daysAgo(1) });
    expect(severity(event("special", "manual"))).toBe("high");
    expect(severity(event("special", "provider_notice"))).toBe("high");
    expect(severity(event("special", "owner_change"))).toBe("high");
    expect(severity(event("A", "manual"))).toBe("low");
    expect(severity(event("B", "provider_notice"))).toBe("medium");
    expect(severity(event("C", "manual"))).toBe("medium");
    expect(severity(event("D", "manual"))).toBe("high");
    for (const cls of ["A", "B", "C", "D", "special"] as const) {
      for (const reason of ["leak_suspected", "compromise_suspected", "incident"] as const) expect(severity(event(cls, reason)), `${cls} ${reason}`).toBe("high");
    }
  });

  it("not_migrated og retired er ALDRI stale (en annen tilstand, ikke forfall), uansett alder, bruk eller gammel kopi - mens den samme gamle oppfoeringen er stale naar den er levende", () => {
    const ancient = { created_at: daysAgo(900), updated_at: daysAgo(900), last_rotated_at: daysAgo(900), last_used_at: null, last_used_by_service: null };
    const dormant = [
      entry({ platform_secret_id: "prod.n-pending", vault_key: "N_PENDING", status: "not_migrated", ...ancient }),
      entry({ platform_secret_id: "prod.n-pending-bare", vault_key: "N_PENDING_BARE", status: "not_migrated", ...ancient, last_rotated_at: null }),
      entry({ platform_secret_id: "prod.n-retired", vault_key: "N_RETIRED", status: "retired", retired_at: daysAgo(1), ...ancient })
    ];
    expect(listStaleEntries(dormant, NOW)).toEqual([]);
    const live = listStaleEntries([entry({ platform_secret_id: "prod.n-live", vault_key: "N_LIVE", status: "active", ...ancient })], NOW);
    expect(live.map((f) => f.kind).sort()).toEqual(["legacy_copy_remaining", "rotation_overdue", "unused"]);
  });

  it("alvor for ubrukt (D medium, ellers lav) og gammel kopi (D og special hoey, ellers medium): special er en hoey klasse ogsaa her", () => {
    type Risk = PlatformSecretEntry["risk_class"];
    const kindSeverity = (e: PlatformSecretEntry, kind: string): string | undefined => listStaleEntries([e], NOW).find((f) => f.kind === kind)?.severity;
    const idle = (risk_class: Risk): PlatformSecretEntry => entry({ risk_class, last_rotated_at: daysAgo(30), last_used_at: daysAgo(200), legacy_ref: null });
    expect(kindSeverity(idle("D"), "unused")).toBe("medium");
    for (const cls of ["A", "B", "C"] as const) expect(kindSeverity(idle(cls), "unused"), cls).toBe("low");
    expect(kindSeverity(idle("special"), "unused")).toBeUndefined();
    const copy = (risk_class: Risk): PlatformSecretEntry => entry({ risk_class, rotation_policy: risk_class === "special" ? "runbook_only" : "max_age", last_rotated_at: daysAgo(31), last_used_at: daysAgo(1) });
    expect(kindSeverity(copy("special"), "legacy_copy_remaining")).toBe("high");
    expect(kindSeverity(copy("D"), "legacy_copy_remaining")).toBe("high");
    for (const cls of ["A", "B", "C"] as const) expect(kindSeverity(copy(cls), "legacy_copy_remaining"), cls).toBe("medium");
  });

  it("gammel kopi: migrert (platform_vault, aktiv) men legacy_ref ikke bekreftet fjernet etter 30 dager gir en finding; fjernet/innen frist/host_env gir ingen", () => {
    const e = (over: Partial<PlatformSecretEntry>) => entry({ last_rotated_at: daysAgo(31), last_used_at: daysAgo(1), ...over });
    const entries = [
      e({ platform_secret_id: "prod.l-remaining", vault_key: "L_REMAINING" }),
      e({ platform_secret_id: "prod.l-removed", vault_key: "L_REMOVED", legacy_removed_at: daysAgo(2) }),
      e({ platform_secret_id: "prod.l-recent", vault_key: "L_RECENT", last_rotated_at: daysAgo(30) }),
      e({ platform_secret_id: "prod.l-host", vault_key: null, vault_path: null, storage: "host_env" }),
      e({ platform_secret_id: "prod.l-noref", vault_key: "L_NOREF", legacy_ref: null })
    ];
    const legacy = listStaleEntries(entries, NOW).filter((f) => f.kind === "legacy_copy_remaining");
    expect(legacy.map((f) => f.platform_secret_id)).toEqual(["prod.l-remaining"]);
    expect(legacy[0]).toMatchObject({ severity: "high", days: 31 });
  });
});

describe("EV-17-kontrakt (K7): rene mappere til CredentialState og en SANERT stale-rapport", () => {
  it("toEv17CredentialStates: kun LEVENDE oppforinger (ikke retired/not_migrated); ref = id, rot for special, api_key ellers, utloep = fristen (null uten kalender), forfalt hendelse = utloept", () => {
    const entries = [
      entry({ platform_secret_id: "prod.s-calendar", vault_key: "S_CAL", last_rotated_at: daysAgo(5) }),
      entry({ platform_secret_id: "prod.s-root", vault_key: "S_ROOT", risk_class: "special", rotation_policy: "runbook_only" }),
      entry({ platform_secret_id: "prod.s-event", vault_key: "S_EVENT", status: "rotation_due", rotation_due_reason: "leak_suspected" }),
      entry({ platform_secret_id: "prod.s-retired", vault_key: "S_RET", status: "retired", retired_at: daysAgo(1) }),
      entry({ platform_secret_id: "prod.s-pending", vault_key: "S_PEND", status: "not_migrated", last_rotated_at: null })
    ];
    const states = toEv17CredentialStates(entries, NOW);
    expect(states.map((s) => s.ref)).toEqual(["prod.s-calendar", "prod.s-root", "prod.s-event"]);
    expect(states[0]).toEqual({ ref: "prod.s-calendar", kind: "api_key", expires_at: new Date(daysAgo(5).getTime() + 30 * DAY).toISOString(), last_refresh_ok: null, scopes_granted: [], scopes_required: [], revoked: false });
    expect(states[1]).toMatchObject({ kind: "root", expires_at: null, revoked: false });
    expect(Date.parse(states[2]!.expires_at as string)).toBeLessThan(NOW.getTime());
  });

  it("buildStaleReport: versjonert, tellinger og funn - uten pekere (sti/noekkel/legacy), navn, formaal eller tjenester; deterministisk rekkefoelge", () => {
    const entries = [
      entry({ platform_secret_id: "prod.r-late", vault_key: "R_LATE", vault_path: "/secretpath", legacy_ref: "LEGACY_REF_X", display_name: "Navn som ikke skal ut", purpose: "Formaal som ikke skal ut", allowed_services: ["svc-hemmelig"], risk_class: "D", last_rotated_at: daysAgo(100), legacy_removed_at: daysAgo(50) }),
      entry({ platform_secret_id: "prod.r-pending", vault_key: "R_PEND", status: "not_migrated", last_rotated_at: null }),
      entry({ platform_secret_id: "prod.r-ok", vault_key: "R_OK", risk_class: "A", last_rotated_at: daysAgo(2) })
    ];
    const report = buildStaleReport(entries, NOW);
    expect(report).toMatchObject({ schema: "platform-stale-report/v1", generated_at: NOW.toISOString(), counts: { total: 3, active: 2, not_migrated: 1, rotation_due: 0, retired: 0, stale: 1 } });
    expect(report.findings).toEqual([{ platform_secret_id: "prod.r-late", environment: "prod", category: "dns", risk_class: "D", kind: "rotation_overdue", severity: "high", days: 70 }]);
    const text = JSON.stringify(report);
    for (const forbidden of ["secretpath", "R_LATE", "LEGACY_REF_X", "Navn som ikke", "Formaal som ikke", "svc-hemmelig", "platform-plane"]) expect(text, forbidden).not.toContain(forbidden);
    expect(JSON.stringify(buildStaleReport([...entries].reverse(), NOW))).toBe(text);
  });
});
