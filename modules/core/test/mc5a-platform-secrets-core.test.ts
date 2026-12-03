import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTOR_ID_RE,
  CORRELATION_ID_RE,
  DISPLAY_NAME_SOURCE,
  EVENT_ROTATION_REASONS,
  ID_LONG_RUN_SOURCE,
  IDENT_LONG_RUN_SOURCE,
  LONG_WORD_SOURCE,
  PLAN_MAX_AGE_DAYS,
  ROTATION_CLOCK_SKEW_MS,
  PLATFORM_ACTOR_SOURCE,
  PLATFORM_ID_LONG_RUN_SOURCE,
  PLATFORM_ID_SOURCE,
  PLATFORM_SERVICES,
  PURPOSE_SOURCE,
  REASON_CODE_RE,
  SERVICE_SOURCE,
  SOURCE_RE,
  TENANT_RUNTIME_SERVICES,
  UUID_RE,
  VAULT_KEY_SOURCE,
  VAULT_PATH_SOURCE,
  assessRotation,
  buildEv17Export,
  buildStaleReport,
  effectiveMaxAgeDays,
  eventRequiresRotation,
  isAuditableServiceName,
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
    // LUKKET vokabular (A-F2): alt utenfor PLATFORM_SERVICES avvises med en egen kode, aldri gjengitt (ogsaa en hex-40 og et 41-tegns navn)
    for (const unknown of ["Bad Name", "xx|api", "svc-hemmelig", "abcdef0123456789abcdef0123456789abcdef01", "x".repeat(41), "ab", "PLATFORM-PLANE"]) {
      const r = validateRegistration({ ...valid, allowed_services: ["platform-plane", unknown] });
      expect(fields(r), unknown).toEqual(["allowed_services:unknown_service"]);
      expect(JSON.stringify(r), unknown).not.toContain(unknown);
    }
    expect(fields(validateRegistration({ ...valid, allowed_services: [42 as unknown as string] }))).toEqual(["allowed_services:invalid"]);
    const all = validateRegistration({ ...valid, allowed_services: [...PLATFORM_SERVICES].reverse() });
    expect(all.ok && all.value.allowed_services).toEqual([...PLATFORM_SERVICES].sort());
    expect(PLATFORM_SERVICES.every((s) => !(TENANT_RUNTIME_SERVICES as readonly string[]).includes(s))).toBe(true);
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
    // total lengde maks 64 (A-F2: 101 tegn gav 96 tegn fri kapasitet i rader paa 16): 64 er lov, 65 avvises - ogsaa for legacy_ref
    const key = (n: number): string => Array.from({ length: Math.ceil((n + 1) / 17) }, (_, i) => String.fromCharCode(71 + i).repeat(16)).join("_").slice(0, n).replace(/_$/, "Z");
    expect(validateRegistration({ ...valid, vault_key: key(64), legacy_ref: key(64) }).ok).toBe(true);
    expect(fields(validateRegistration({ ...valid, vault_key: key(65) }))).toEqual(["vault_key:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, legacy_ref: key(65) }))).toEqual(["legacy_ref:invalid_pattern"]);
    // vault_path: ingen sammenhengende rad paa 25+ tegn (A-F2); 24 og rader brutt av bindestrek er lov
    expect(fields(validateRegistration({ ...valid, vault_path: `/${"a".repeat(25)}` }))).toEqual(["vault_path:invalid_pattern"]);
    expect(fields(validateRegistration({ ...valid, vault_path: `/dns/${"Zk3q9".repeat(6)}` }))).toEqual(["vault_path:invalid_pattern"]);
    expect(validateRegistration({ ...valid, vault_path: `/${"g".repeat(24)}` }).ok).toBe(true);
    expect(validateRegistration({ ...valid, vault_path: `/${"ab-".repeat(20)}x` }).ok).toBe(true);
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
    // en ubrutt rad paa 32+ tegn er en token ogsaa uten siffer (A-F2, sifferuavhengig); 31 ubrutte bokstaver og lange slugs brutt av bindestrek er beskrivende navn
    expect(looksLikeSecretValue(word(45)), "45 ubrutte bokstaver").toBe(true);
    expect(looksLikeSecretValue(word(32)), "32 ubrutte bokstaver (grensen)").toBe(true);
    expect(looksLikeSecretValue(word(31)), "31 ubrutte bokstaver").toBe(false);
    expect(looksLikeSecretValue(Array.from({ length: 8 }, () => "zebra").join("-") + "-" + Array.from({ length: 8 }, () => "zebra").join("-")), "lang slug brutt av bindestrek").toBe(false);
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
    for (const [name, source] of Object.entries({ PLATFORM_ID_SOURCE, DISPLAY_NAME_SOURCE, PURPOSE_SOURCE, VAULT_PATH_SOURCE, VAULT_KEY_SOURCE, PLATFORM_ACTOR_SOURCE, ID_LONG_RUN_SOURCE, IDENT_LONG_RUN_SOURCE, PLATFORM_ID_LONG_RUN_SOURCE, LONG_WORD_SOURCE })) {
      expect(source.length, name).toBeGreaterThan(8);
      expect(sql172.includes(`'${source}'`), `${name} staar ordrett i 172`).toBe(true);
    }
    expect(sql173.includes(`'${PLATFORM_ID_SOURCE}'`)).toBe(true);
    // revisjonskolonnene (173): samme moenstre som kodens, inkl. radtaket
    for (const [name, source] of Object.entries({ ACTOR_ID: ACTOR_ID_RE.source, SOURCE: SOURCE_RE.source, CORRELATION_ID: CORRELATION_ID_RE.source, REASON_CODE: REASON_CODE_RE.source, SERVICE: SERVICE_SOURCE })) {
      expect(sql173.includes(`'${source}'`), `${name} staar ordrett i 173`).toBe(true);
    }
    expect(sql173.includes(`'${ID_LONG_RUN_SOURCE}'`)).toBe(true);
    // det lukkede tjenestevokabularet staar ordrett (i samme rekkefoelge) i begge CHECKene
    const quoted = PLATFORM_SERVICES.map((s) => `'${s}'`).join(", ");
    expect(sql172.includes(`allowed_services <@ ARRAY[${quoted}]::text[]`), "allowed_services-vokabularet").toBe(true);
    expect(sql172.includes(`last_used_by_service IN (${quoted})`), "last_used_by_service-vokabularet").toBe(true);
    // ingen denylist igjen (det lukkede vokabularet erstatter den), og ingen tenant-tjeneste staar i vokabularet
    for (const tenant of TENANT_RUNTIME_SERVICES) expect(PLATFORM_SERVICES as readonly string[], tenant).not.toContain(tenant);
    expect(sql172.includes("tenant-runtime|")).toBe(false);
  });

  it("aktoerfeltene (A-F2): radtak og verdi-skanning paa aktoer-id, kilde, task-id, session-id og reviewer; en kanonisk UUID er unntatt; tjenestenavn i revisjon har moenster + radtak + skanning", () => {
    const base = { kind: "person", id: "p-owner", source: "owner_cli" };
    const hex40 = "9f86d081884c7d659a2f".concat("eaa0c55ad015a3bf4f1b");
    const jwtPart = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"].join(".");
    for (const [field, value] of [["id", hex40], ["id", "a".repeat(25)], ["id", jwtPart], ["source", "a".repeat(25)], ["task_id", hex40], ["task_id", "t".repeat(25)], ["session_id", jwtPart], ["session_id", `${"b9".repeat(13)}`]] as const) {
      const r = validateActor({ ...base, [field]: value });
      expect(r.ok, `${field}`).toBe(false);
      expect(JSON.stringify(r), `${field}: aldri verdien`).not.toContain(value);
    }
    // en UUID (med bindestreker) er en identifikator, ogsaa selv om den bestaar av hex; grensen er 24 sammenhengende tegn
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    expect(validateActor({ ...base, id: uuid, task_id: uuid, session_id: uuid }).ok).toBe(true);
    expect(validateActor({ ...base, id: "g".repeat(24) }).ok).toBe(true);
    expect(validateActor({ kind: "person", id: uuid.replace(/-/g, ""), source: "owner_cli" }).ok, "kompakt hex-32 er ikke en UUID-form").toBe(false);
    expect(UUID_RE.test(uuid)).toBe(true);
    // tjenestenavn i revisjon: mellom 2 og 41 tegn, radtak 24, ikke verdi-lignende
    for (const ok of ["platform-plane", "api", "tenant-runtime", "g".repeat(24)]) expect(isAuditableServiceName(ok), ok).toBe(true);
    for (const bad of ["a", "API", "x".repeat(25), hex40, "a b", "", 42, null, undefined]) expect(isAuditableServiceName(bad), String(bad)).toBe(false);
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

  it("retired er ALDRI stale; not_migrated gir KUN migration_pending (aldri rotation_overdue/unused/legacy_copy_remaining), uansett alder, bruk eller gammel kopi - mens den samme gamle oppfoeringen er stale i tre funntyper naar den er levende", () => {
    const ancient = { created_at: daysAgo(900), updated_at: daysAgo(900), last_rotated_at: daysAgo(900), last_used_at: null, last_used_by_service: null };
    const retired = entry({ platform_secret_id: "prod.n-retired", vault_key: "N_RETIRED", status: "retired", retired_at: daysAgo(1), ...ancient });
    expect(listStaleEntries([retired], NOW)).toEqual([]);
    const waiting = [
      entry({ platform_secret_id: "prod.n-pending", vault_key: "N_PENDING", status: "not_migrated", ...ancient }),
      entry({ platform_secret_id: "prod.n-pending-bare", vault_key: "N_PENDING_BARE", status: "not_migrated", ...ancient, last_rotated_at: null })
    ];
    expect(listStaleEntries(waiting, NOW).map((f) => [f.platform_secret_id, f.kind])).toEqual([["prod.n-pending", "migration_pending"], ["prod.n-pending-bare", "migration_pending"]]);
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
      entry({ platform_secret_id: "prod.r-pending", vault_key: "R_PEND", status: "not_migrated", last_rotated_at: null, created_at: daysAgo(5) }),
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

describe("B-L1: fail-closed ved ugyldige tidsverdier og ukjent klasse; ugyldig now kaster", () => {
  const live = (over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry => entry({ platform_secret_id: "prod.b-l1", vault_key: "B_L1", ...over });

  it("et ugyldig now (Invalid Date, streng, null, undefined) kaster RangeError i ALLE inngangene - aldri et stille «ingenting forfalt»", () => {
    for (const bad of [new Date(Number.NaN), "2026-12-01" as unknown as Date, null as unknown as Date, undefined as unknown as Date]) {
      const label = String(bad);
      expect(() => assessRotation(live(), bad), `assessRotation ${label}`).toThrow(RangeError);
      expect(() => isRotationDue(live(), bad), `isRotationDue ${label}`).toThrow(RangeError);
      expect(() => listStaleEntries([live()], bad), `listStaleEntries ${label}`).toThrow(RangeError);
      expect(() => buildStaleReport([live()], bad), `buildStaleReport ${label}`).toThrow(RangeError);
      expect(() => toEv17CredentialStates([live()], bad), `toEv17CredentialStates ${label}`).toThrow(RangeError);
      expect(() => buildEv17Export([live()], bad), `buildEv17Export ${label}`).toThrow(RangeError);
    }
  });

  it("ugyldig last_rotated_at (Invalid Date, +/-Infinity fra pg, frem i tid utover skjevheten) er et manglende grunnlag: forfalt (baseline_missing), aldri stille greit; innen skjevheten er det «nylig rotert»", () => {
    const asDate = (v: number): Date => v as unknown as Date;
    for (const bad of [new Date(Number.NaN), asDate(Number.POSITIVE_INFINITY), asDate(Number.NEGATIVE_INFINITY), new Date(NOW.getTime() + 1000 * DAY), new Date(NOW.getTime() + ROTATION_CLOCK_SKEW_MS + 1)]) {
      expect(assessRotation(live({ last_rotated_at: bad }), NOW), String(bad)).toMatchObject({ due: true, reason: "baseline_missing", basis: "calendar", age_days: null, due_at: null });
    }
    expect(assessRotation(live({ last_rotated_at: new Date(NOW.getTime() + ROTATION_CLOCK_SKEW_MS) }), NOW)).toMatchObject({ due: false, age_days: 0 });
    // uten kalender (event_driven) er et manglende grunnlag ikke et forfall
    expect(assessRotation(live({ rotation_policy: "event_driven", last_rotated_at: new Date(Number.NaN) }), NOW)).toMatchObject({ due: false, basis: "none" });
  });

  it("ukjent risikoklasse (korrupt rad) er forfalt for levende oppfoeringer og gir ingen uendelig grense; retired/not_migrated vurderes ikke; en hendelsesforfalt beholder aarsaken", () => {
    const corrupt = "E" as unknown as PlatformSecretEntry["risk_class"];
    expect(effectiveMaxAgeDays(live({ risk_class: corrupt }))).toBeNull();
    expect(assessRotation(live({ risk_class: corrupt }), NOW)).toMatchObject({ due: true, reason: "baseline_missing", basis: "calendar", max_age_days: null });
    expect(assessRotation(live({ risk_class: corrupt, status: "not_migrated" }), NOW)).toMatchObject({ due: false, basis: "not_applicable" });
    expect(assessRotation(live({ risk_class: corrupt, status: "retired", retired_at: daysAgo(1) }), NOW)).toMatchObject({ due: false, basis: "not_applicable" });
    expect(assessRotation(live({ risk_class: corrupt, status: "rotation_due", rotation_due_reason: "leak_suspected" }), NOW)).toMatchObject({ due: true, reason: "leak_suspected", basis: "event" });
    expect(listStaleEntries([live({ risk_class: corrupt })], NOW).map((f) => f.kind)).toContain("rotation_overdue");
  });

  it("stale/EV-17 kaster ikke paa ugyldige tidsverdier (pg infinity, Invalid Date) i noen kolonne; de behandles som manglende", () => {
    const asDate = (v: number): Date => v as unknown as Date;
    const hostile = live({ last_used_at: asDate(Number.POSITIVE_INFINITY), last_rotated_at: asDate(Number.POSITIVE_INFINITY), created_at: new Date(Number.NaN), updated_at: asDate(Number.NEGATIVE_INFINITY) });
    const findings = listStaleEntries([hostile], NOW);
    expect(findings.map((f) => f.kind)).toEqual(["rotation_overdue"]);
    expect(findings[0]).toMatchObject({ severity: "high", days: expect.any(Number) });
    expect(() => buildStaleReport([hostile, live({ platform_secret_id: "prod.b-l1-b", vault_key: "B_L1_B", last_used_at: null, created_at: new Date(Number.NaN), last_rotated_at: daysAgo(1) })], NOW)).not.toThrow();
    expect(toEv17CredentialStates([hostile], NOW)[0]).toMatchObject({ ref: "prod.b-l1" });
  });
});

describe("B-M2: not_migrated er ikke usynlig for rotasjonslogikken (funntype migration_pending) og B-L6 hendelsesdager fra revisjonen", () => {
  const waiting = (over: Partial<PlatformSecretEntry> = {}): PlatformSecretEntry =>
    entry({ platform_secret_id: "prod.m-wait", vault_key: "M_WAIT", status: "not_migrated", last_rotated_at: null, last_used_at: null, last_used_by_service: null, ...over });

  it("alder: strengt over 30 dager fra opprettelse (valgbar terskel); alvor medium for D/special, lav ellers; days = alder", () => {
    expect(listStaleEntries([waiting({ created_at: daysAgo(30) })], NOW)).toEqual([]);
    expect(listStaleEntries([waiting({ created_at: daysAgo(31) })], NOW)).toEqual([{ platform_secret_id: "prod.m-wait", environment: "prod", category: "dns", risk_class: "D", kind: "migration_pending", severity: "medium", days: 31 }]);
    for (const [cls, severity] of [["A", "low"], ["B", "low"], ["C", "low"], ["D", "medium"], ["special", "medium"]] as const) {
      expect(listStaleEntries([waiting({ risk_class: cls, rotation_policy: cls === "special" ? "runbook_only" : "max_age", created_at: daysAgo(100) })], NOW)[0], cls).toMatchObject({ kind: "migration_pending", severity, days: 100 });
    }
    expect(listStaleEntries([waiting({ created_at: daysAgo(10) })], NOW, { migrationPendingAfterDays: 10 })).toEqual([]);
    expect(listStaleEntries([waiting({ created_at: daysAgo(11) })], NOW, { migrationPendingAfterDays: 10 })).toHaveLength(1);
  });

  it("en ubesvart PAAKREVD hendelse paa en ventende oppfoering er et HOEYT funn uansett alder (days fra hendelsen), og rangeres foer andre funn med samme alvor", () => {
    const facts = { pending_event: new Map([["prod.m-wait", { reason: "leak_suspected", at: daysAgo(3) }]]) };
    const findings = listStaleEntries([waiting({ created_at: daysAgo(2) }), entry({ platform_secret_id: "prod.m-late", vault_key: "M_LATE", risk_class: "D", legacy_ref: null, last_rotated_at: daysAgo(60) })], NOW, { facts });
    expect(findings.map((f) => [f.platform_secret_id, f.kind, f.severity, f.days])).toEqual([["prod.m-wait", "migration_pending", "high", 3], ["prod.m-late", "rotation_overdue", "high", 30]]);
    // en hendelse for en oppfoering som IKKE venter (feil status) gir ingen slik funn
    expect(listStaleEntries([entry({ last_rotated_at: daysAgo(1) })], NOW, { facts })).toEqual([]);
  });

  it("buildStaleReport teller migration_pending som stale og er uten pekere; EV-17 tar KUN med ventende oppfoeringer med ubesvart hendelse (som utloept), aldri retired eller ventende uten hendelse", () => {
    const facts = { pending_event: new Map([["prod.m-wait", { reason: "compromise_suspected", at: daysAgo(1) }]]) };
    const entries = [waiting({ created_at: daysAgo(90) }), waiting({ platform_secret_id: "prod.m-quiet", vault_key: "M_QUIET", created_at: daysAgo(1) }), entry({ platform_secret_id: "prod.m-gone", vault_key: "M_GONE", status: "retired", retired_at: daysAgo(1), last_rotated_at: daysAgo(500) })];
    const report = buildStaleReport(entries, NOW, { facts });
    expect(report.counts).toMatchObject({ total: 3, not_migrated: 2, retired: 1, stale: 1 });
    expect(report.findings).toEqual([{ platform_secret_id: "prod.m-wait", environment: "prod", category: "dns", risk_class: "D", kind: "migration_pending", severity: "high", days: 1 }]);
    const states = toEv17CredentialStates(entries, NOW, undefined, facts);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ ref: "prod.m-wait", expires_at: new Date(NOW.getTime() - 1).toISOString() });
    expect(toEv17CredentialStates(entries, NOW)).toEqual([]);
    expect(JSON.stringify(buildEv17Export(entries, NOW, undefined, facts))).not.toContain("compromise_suspected");
  });

  it("B-L6: hendelsesforfall regnes fra siste rotation_required-rad (facts.required_at), ikke fra updated_at som bruk bumper; uten fakta faller det tilbake til updated_at", () => {
    const e = entry({ status: "rotation_due", rotation_due_reason: "leak_suspected", updated_at: daysAgo(1), last_rotated_at: daysAgo(20) });
    expect(listStaleEntries([e], NOW).find((f) => f.kind === "rotation_overdue")).toMatchObject({ days: 1, severity: "high" });
    const withFacts = listStaleEntries([e], NOW, { facts: { required_at: new Map([[e.platform_secret_id, daysAgo(10)]]) } }).find((f) => f.kind === "rotation_overdue");
    expect(withFacts).toMatchObject({ days: 10, severity: "high" });
  });
});

describe("A-F2: korte token-lignende id-er og tjenestenavn (under radtaket, fanget kun av skanneren)", () => {
  // 20 tegn blandet bokstav/siffer: kortere enn radtaket (25) og uten skilletegn, men en typisk tilfeldig token. Bygget sammensatt ved kjoering.
  const mixed20 = ["k3j9", "x2m7", "q1w8", "e4r6", "t5y0"].join("");
  const hex24 = ["a1b2c3", "d4e5f6", "a1b2c3", "d4e5f6"].join("");
  const actorWith = (over: Record<string, unknown>) => ({ kind: "person", id: "owner-1", source: "platform_cli", task_id: "platform_cli:seed", session_id: "cli-session-1", ...over });

  it("validateActor skanner id, kilde, task_id og session_id: en kort token-lignende verdi avvises (feltet navngis, aldri verdien); vanlige id-er og en UUID godtas", () => {
    for (const field of ["id", "source", "task_id", "session_id"] as const) {
      for (const value of [mixed20, hex24]) {
        const r = validateActor(actorWith({ [field]: value }));
        expect(r.ok, `${field}: ${value.length}`).toBe(false);
        if (!r.ok) {
          expect(r.problems.map((p) => p.field)).toContain(`actor.${field}`);
          expect(JSON.stringify(r.problems)).not.toContain(value);
        }
      }
    }
    for (const ok of [{ id: "owner-1" }, { id: "123e4567-e89b-12d3-a456-426614174000" }, { task_id: "platform_cli:mark-migrated" }, { session_id: "cli-session-1" }, { source: "platform_cli" }]) expect(validateActor(actorWith(ok)).ok, JSON.stringify(ok)).toBe(true);
  });

  it("isAuditableServiceName skanner navnet: 24 hex og 20 blandede tegn avvises selv om de er under radtaket; vanlige tjeneste- og tenant-navn godtas (en nektet bruk fra en tenant-tjeneste skal kunne revideres)", () => {
    expect(isAuditableServiceName(hex24)).toBe(false);
    expect(isAuditableServiceName(mixed20)).toBe(false);
    expect(isAuditableServiceName("a".repeat(25))).toBe(false);
    for (const ok of ["platform-plane", "migrate", "api", "voice-gateway", "tenant-service-1"]) expect(isAuditableServiceName(ok), ok).toBe(true);
  });
});

describe("B-L1: klokkeskjevhetens grense er 5 minutter (klartall, ikke via konstanten)", () => {
  const rotatedAt = (offsetMs: number) => entry({ status: "active", last_rotated_at: new Date(NOW.getTime() + offsetMs) });
  it("et rotasjonstidspunkt inntil 5 minutter frem i tid er gyldig (nylig rotert); 6 minutter frem er et ugyldig grunnlag (baseline_missing)", () => {
    expect(ROTATION_CLOCK_SKEW_MS).toBe(300_000);
    expect(assessRotation(rotatedAt(4 * 60_000), NOW)).toMatchObject({ due: false, age_days: 0 });
    expect(assessRotation(rotatedAt(300_000), NOW)).toMatchObject({ due: false, age_days: 0 });
    expect(assessRotation(rotatedAt(300_001), NOW)).toMatchObject({ due: true, reason: "baseline_missing" });
    expect(assessRotation(rotatedAt(6 * 60_000), NOW)).toMatchObject({ due: true, reason: "baseline_missing" });
    expect(assessRotation(rotatedAt(60 * 60_000), NOW)).toMatchObject({ due: true, reason: "baseline_missing" });
  });
});

describe("A-F2/A-L6: verdi-fuzz (deterministisk) - hver verdi-familie avvises i hvert felt, bortsett fra DOKUMENTERT kapasitet", () => {
  /** Deterministisk PRNG (xorshift32): samme verdier hver kjoering. Verdiene bygges ved kjoering (aldri som literaler), og ingen er en ekte credential. */
  const prng = (seed: number): (() => number) => {
    let s = seed >>> 0;
    return () => {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 0x100000000;
    };
  };
  const rnd = prng(0xc0ffee);
  const draw = (alphabet: string, n: number): string => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)] as string).join("");
  const LOW = "abcdefghijklmnopqrstuvwxyz";
  const UP = LOW.toUpperCase();
  const DIGITS = "0123456789";
  const B64U = `${UP}${LOW}${DIGITS}-_`;
  const B64 = `${UP}${LOW}${DIGITS}+/`;
  const B62 = `${UP}${LOW}${DIGITS}`;
  const HEX = "0123456789abcdef";
  const families: Record<string, string> = {
    pem_header_dashes: ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    pem_header_words: `BEGIN PRIVATE KEY ${draw(B64, 20)}`,
    jwt_contiguous: [draw(B64U, 30), draw(B64U, 60), draw(B64U, 40)].join("."),
    jwt_split_on_dots_as_words: [draw(B64U, 30), draw(B64U, 60), draw(B64U, 40)].join(" "),
    key_equals_value: `api_key=${draw(B64U, 24)}`,
    password_colon: `password: ${draw(B64U, 20)}`,
    url_userinfo: `https://user:${draw(B64U, 18)}@host.example/x`,
    base64_contiguous_44: draw(B64, 44),
    hex_contiguous_64: draw(HEX, 64),
    hex_contiguous_40: draw(HEX, 40),
    b62_chunks_15: Array.from({ length: 5 }, () => draw(B62, 15)).join(" "),
    zero_width_split: `${draw(B64U, 12)}\u200b${draw(B64U, 12)}`,
    fullwidth_digits: `１２３４５６${draw(LOW, 10)}`,
    nul_inside: `${draw(B64U, 10)}\u0000${draw(B64U, 10)}`,
    letters_only_20: draw(LOW, 20),
    letters_only_32: draw(LOW, 32),
    letters_only_64: draw(LOW, 64),
    upper_chunks_16_underscore: Array.from({ length: 5 }, () => draw(UP, 16)).join("_"),
    // Lagt til SIST (ingen PRNG-trekk): 20 tegn blandet bokstav/siffer er under radtaket og fanges kun av skanneren (entropi-regelen).
    mixed_alnum_20: ["k3j9", "x2m7", "q1w8", "e4r6", "t5y0"].join("")
  };
  const base = (over: Record<string, unknown>): Record<string, unknown> => ({ ...valid, platform_secret_id: "prod.fuzz-entry", vault_path: "/fuzz", vault_key: "FUZZ_ENTRY", legacy_ref: "FUZZ_LEGACY", allowed_services: ["platform-plane"], ...over });
  const registrationFields: Array<[string, (v: string) => Record<string, unknown>]> = [
    ["display_name", (v) => base({ display_name: v })], ["purpose", (v) => base({ purpose: v })], ["vault_path", (v) => base({ vault_path: `/${v}` })], ["vault_path_as_is", (v) => base({ vault_path: v })],
    ["vault_key", (v) => base({ vault_key: v })], ["legacy_ref", (v) => base({ legacy_ref: v })], ["platform_secret_id", (v) => base({ platform_secret_id: `prod.${v}` })],
    ["allowed_services[0]", (v) => base({ allowed_services: [v] })]
  ];
  const actorFields = ["id", "source", "task_id", "session_id"] as const;
  /**
   * DOKUMENTERT kapasitet (runbook §12 punkt 1, begrenset kapasitet): korte ord og rader UNDER radgrensen kan passere de frie etikettene, navn og id-er. Alt annet (lange rader, hex, base64, JWT, PEM, URL med brukerinfo, nokkel=verdi, NUL, null-bredde,
   * helbredde sifre, 32+ bokstaver) skal avvises i ALLE felt. En innstramming av et dokumentert par bryter ikke testen (kun de listede parene er unntatt); et nytt hull gjoer det.
   */
  const CAPACITY_REGISTRATION = new Set([
    "b62_chunks_15:display_name", "b62_chunks_15:purpose", "letters_only_20:display_name", "letters_only_20:purpose", "letters_only_20:vault_path", "letters_only_20:platform_secret_id"
  ]);
  const CAPACITY_ACTOR = new Set(["letters_only_20:id", "letters_only_20:source", "letters_only_20:task_id", "letters_only_20:session_id", "upper_chunks_16_underscore:task_id", "upper_chunks_16_underscore:session_id"]);

  it("matrisen er ikke vakuoes: grunnregistreringen og grunnaktoeren er gyldige, og minst 12 familier avvises i ALLE registreringsfelt", () => {
    expect(validateRegistration(base({})).ok).toBe(true);
    expect(validateActor({ kind: "person", id: "owner-1", source: "platform_cli", task_id: "platform_cli:seed", session_id: "cli-session-1" }).ok).toBe(true);
    const rejectedEverywhere = Object.entries(families).filter(([, value]) => registrationFields.every(([, make]) => !validateRegistration(make(value)).ok));
    expect(rejectedEverywhere.length).toBeGreaterThanOrEqual(12);
  });

  it("registreringsfelt: ingen verdi-familie aksepteres i noe felt utenfor den dokumenterte kapasiteten (hex-40/64, 32+ bokstaver, JWT, PEM, URL, base64, ... er avvist overalt)", () => {
    const accepted: string[] = [];
    for (const [family, value] of Object.entries(families)) {
      for (const [field, make] of registrationFields) if (validateRegistration(make(value)).ok) accepted.push(`${family}:${field}`);
    }
    expect(accepted.filter((pair) => !CAPACITY_REGISTRATION.has(pair))).toEqual([]);
  });

  it("aktoerfelt (id, kilde, task_id, session_id): samme krav; kun korte rader og understrek-delte rader under radgrensen passerer (dokumentert kapasitet)", () => {
    const accepted: string[] = [];
    for (const [family, value] of Object.entries(families)) {
      for (const field of actorFields) {
        const actor = { kind: "person", id: "owner-1", source: "platform_cli", task_id: "platform_cli:seed", session_id: "cli-session-1", [field]: value };
        if (validateActor(actor).ok) accepted.push(`${family}:${field}`);
      }
    }
    expect(accepted.filter((pair) => !CAPACITY_ACTOR.has(pair))).toEqual([]);
  });

  it("hex-40 i en tjeneste og 64 bokstaver i en vault-sti er avvist (reviewer A: V-serien, stoppet av tjenestevokabularet og radtaket)", () => {
    const hex40 = draw(HEX, 40);
    const letters64 = draw(LOW, 64);
    expect(validateRegistration(base({ allowed_services: [hex40] })).ok).toBe(false);
    expect(validateRegistration(base({ allowed_services: ["platform-plane", hex40] })).ok).toBe(false);
    expect(validateRegistration(base({ vault_path: `/${letters64}` })).ok).toBe(false);
    expect(validateRegistration(base({ vault_path: `/${letters64.slice(0, 24)}/${letters64.slice(24, 48)}` })).ok).toBe(true);
    expect(isAuditableServiceName(hex40)).toBe(false);
    expect(isAuditableServiceName(letters64)).toBe(false);
  });
});

describe("fiks-runde 2 (A-N1): future_dated_event er et funn (ren funksjon)", () => {
  const live = (over: Partial<PlatformSecretEntry>): PlatformSecretEntry => entry({ legacy_ref: null, ...over });
  const waiting = (over: Partial<PlatformSecretEntry>): PlatformSecretEntry => live({ status: "not_migrated", last_rotated_at: null, last_used_at: null, last_used_by_service: null, created_at: daysAgo(1), ...over });
  const at = (ms: number): Date => new Date(NOW.getTime() + ms);

  it("hoey for en rotasjonshendelse, middels ellers; days = hele dager frem i tid (aldri negativ, 0 for en ubrukelig tid); retired og ukjente id-er gir ingenting; gjelder ogsaa en ventende oppfoering", () => {
    const entries = [
      live({ platform_secret_id: "prod.fd-live", vault_key: "FD_LIVE" }),
      waiting({ platform_secret_id: "prod.fd-wait", vault_key: "FD_WAIT" }),
      live({ platform_secret_id: "prod.fd-gone", vault_key: "FD_GONE", status: "retired", retired_at: daysAgo(1) }),
      live({ platform_secret_id: "prod.fd-bad", vault_key: "FD_BAD" })
    ];
    const future_dated = new Map<string, { latest: Date; rotation_event: boolean }>([
      ["prod.fd-live", { latest: at(3 * DAY + 5), rotation_event: true }], ["prod.fd-wait", { latest: at(2 * DAY - 1), rotation_event: false }], ["prod.fd-gone", { latest: at(DAY), rotation_event: true }],
      ["prod.fd-unknown", { latest: at(DAY), rotation_event: true }], ["prod.fd-bad", { latest: Number.POSITIVE_INFINITY as unknown as Date, rotation_event: true }]
    ]);
    const base = { environment: "prod", category: "dns", risk_class: "D", kind: "future_dated_event" } as const;
    expect(listStaleEntries(entries, NOW, { facts: { future_dated } })).toEqual([
      { ...base, platform_secret_id: "prod.fd-live", severity: "high", days: 3 },
      { ...base, platform_secret_id: "prod.fd-bad", severity: "high", days: 0 },
      { ...base, platform_secret_id: "prod.fd-wait", severity: "medium", days: 1 }
    ]);
    expect(listStaleEntries(entries, NOW, { facts: { future_dated: new Map([["prod.fd-live", { latest: at(-DAY), rotation_event: false }]]) } })[0]).toMatchObject({ platform_secret_id: "prod.fd-live", days: 0 });
    expect(listStaleEntries(entries, NOW, { facts: {} })).toEqual([]);
  });

  it("rangering: en ekte forfalt rotasjon (hoey) kommer FOER et fremtidsdatert funn (hoey) for samme oppfoering; counts.stale teller id-en en gang", () => {
    const e = live({ platform_secret_id: "prod.fd-both", vault_key: "FD_BOTH", last_rotated_at: daysAgo(60), last_used_at: daysAgo(1) });
    const future_dated = new Map([["prod.fd-both", { latest: at(4 * DAY), rotation_event: true }]]);
    const findings = listStaleEntries([e], NOW, { facts: { future_dated } });
    expect(findings.map((f) => [f.kind, f.severity])).toEqual([["rotation_overdue", "high"], ["future_dated_event", "high"]]);
    expect(buildStaleReport([e], NOW, { facts: { future_dated } }).counts).toMatchObject({ stale: 1 });
  });
});
