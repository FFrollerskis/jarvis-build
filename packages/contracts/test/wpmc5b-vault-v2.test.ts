import { describe, expect, it } from "vitest";
import {
  DAY_MS, DEFAULT_ROTATION_POLICY, MC_VAULT_V2_ENV, RESOLVER_DENIAL_CODES, ROTATION_DUE_SOON_DAYS, ROTATION_MAX_AGE_DAYS, ROTATION_TRIGGERS, SECRET_REF_ACTOR_RE, SECRET_REF_EVENT_TYPES, SECRET_REF_REASON_CODES, SECRET_REF_STATUSES,
  SECRET_REF_TRANSITIONS, VAULT_AUDIT_TYPES, VAULT_CLIENT_DENIAL_REASON, VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, VAULT_LOCATOR_MAX_LENGTH, VAULT_RISK_CLASSES, VAULT_SIGNAL_KINDS, ResolutionScopeSchema, VaultSignalSchema,
  buildVaultLocator, clientSafeVaultReason, effectiveMaxAgeDays, isResolverDenialCode, isRotationTrigger, isSecretRefId, isSecretRefTransition, normalizeRotationPolicy, parseVaultEnvironment, parseVaultLocator, resolutionScopeKey,
  rotationStatus, secretRefEventTypeFor, validateSecretRefRegistration, vaultLocatorHash, vaultLocatorPath, vaultV2ConfigProblems, vaultV2Mode, vaultV2Warnings,
  EXPORT_REFUSAL_CODES, EXPORT_SOURCE_ENVIRONMENT, EXPORT_TARGET_ENVIRONMENT, SANITIZED_EXPORT_SCHEMA, isExportRefusalCode,
  type CalendarRiskClass, type SecretRefStatus
} from "../src/index.ts";

/**
 * WP-MC5b (K2/K3/K4/K6/K8): de rene kontraktene for vault v2. Tabelltester med grenser (+-1 dag/ms), hver tegnklasse i lokatoren og hver rad i rotasjonstabellen. Ingen I/O, ingen verdier som ligner hemmeligheter (id-er er sammensatt ved kjoring).
 */
const NOW = new Date("2026-12-10T12:00:00.000Z");
const REF = `sref_${"abcdefghijklmnopqrstuvwxyz".slice(0, 20)}234567`.slice(0, 31);
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

describe("flagg og miljo (K4/K9)", () => {
  it("navnet er fast", () => {
    expect(MC_VAULT_V2_ENV).toBe("JARVIS_MC_VAULT_V2");
  });

  it.each([
    [undefined, "off"], ["", "off"], ["off", "off"], ["observe", "observe"], ["enforce", "enforce"],
    ["Observe", "off"], ["ENFORCE", "off"], [" enforce", "off"], ["enforce ", "off"], ["true", "off"], ["on", "off"], ["1", "off"], ["observ", "off"]
  ] as const)("vaultV2Mode(%j) = %s", (raw, expected) => {
    expect(vaultV2Mode(raw === undefined ? {} : { JARVIS_MC_VAULT_V2: raw })).toBe(expected);
  });

  it("AV (usatt, tom, off) har aldri konfigurasjonsfeil, uansett miljoet", () => {
    for (const raw of [undefined, "", "off"]) {
      const env = raw === undefined ? { JARVIS_ENV: "ukjent", INFISICAL_ENV: "x" } : { JARVIS_MC_VAULT_V2: raw, JARVIS_ENV: "ukjent", INFISICAL_ENV: "x" };
      expect(vaultV2ConfigProblems(env)).toEqual([]);
    }
  });

  it.each(["Enforce", "ENFORCE", " observe", "observe ", "true", "on", "1", "yes", "enforced"])("en ukjent modus %j er en oppstartsfeil (aldri en stille off)", (raw) => {
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: raw, JARVIS_ENV: "prod" })).toEqual(["vault_mode_invalid"]);
  });

  it.each(["observe", "enforce"])("%s krever et lukket JARVIS_ENV", (mode) => {
    // `INFISICAL_ENV` er satt til prosessmiljoet i hver iterasjon (enforce krever den eksplisitt; observe bryr seg ikke): her males kun JARVIS_ENV-regelen
    for (const env of VAULT_ENVIRONMENTS) expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: mode, JARVIS_ENV: env, INFISICAL_ENV: env })).toEqual([]);
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: mode })).toEqual(["vault_environment_missing"]);
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: mode, JARVIS_ENV: "" })).toEqual(["vault_environment_missing"]);
    for (const bad of ["Prod", "PROD", "production", " prod", "prod ", "test", "development", "local", "dev\n", "prod\u0000"]) {
      expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: mode, JARVIS_ENV: bad })).toEqual(["vault_environment_invalid"]);
    }
  });

  it("enforce krever at INFISICAL_ENV er EKSPLISITT satt og lik prosessmiljoet (B-M2); observe advarer kun", () => {
    const base = { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod" };
    // usatt eller tom: den eldre leseren er `dev` som standard, og enforce ville stille flyttet alle uregistrerte hemmeligheter til et annet miljo
    expect(vaultV2ConfigProblems(base)).toEqual(["vault_infisical_env_missing"]);
    expect(vaultV2ConfigProblems({ ...base, INFISICAL_ENV: "" })).toEqual(["vault_infisical_env_missing"]);
    expect(vaultV2ConfigProblems({ ...base, INFISICAL_ENV: "prod" })).toEqual([]);
    expect(vaultV2ConfigProblems({ ...base, INFISICAL_ENV: "dev" })).toEqual(["vault_infisical_env_mismatch"]);
    expect(vaultV2ConfigProblems({ ...base, INFISICAL_ENV: "PROD" })).toEqual(["vault_infisical_env_mismatch"]);
    expect(vaultV2ConfigProblems({ ...base, INFISICAL_ENV: " prod" })).toEqual(["vault_infisical_env_mismatch"]);
    // hvert av de fire lukkede miljoene: eksplisitt og lik = ok; eksplisitt og annerledes = mismatch; usatt = missing
    for (const env of VAULT_ENVIRONMENTS) {
      expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: env, INFISICAL_ENV: env })).toEqual([]);
      expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: env })).toEqual(["vault_infisical_env_missing"]);
      const other = VAULT_ENVIRONMENTS.find((e) => e !== env) as string;
      expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: env, INFISICAL_ENV: other })).toEqual(["vault_infisical_env_mismatch"]);
    }
    // ugyldig prosessmiljo + usatt/avvikende leverandormiljo: kun miljofeilen (avviket kan ikke avgjores uten et gyldig miljo)
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "x", INFISICAL_ENV: "dev" })).toEqual(["vault_environment_invalid"]);
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "x" })).toEqual(["vault_environment_invalid"]);
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "enforce" })).toEqual(["vault_environment_missing"]);
    // observe: aldri en stopp, kun en forhandsvisning (advarsel) av det enforce ville nektet
    const observe = { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" };
    expect(vaultV2ConfigProblems(observe)).toEqual([]);
    expect(vaultV2Warnings(observe)).toEqual(["infisical_env_differs_from_jarvis_env"]);
    expect(vaultV2Warnings({ ...observe, INFISICAL_ENV: "prod" })).toEqual([]);
    expect(vaultV2Warnings({ ...observe, INFISICAL_ENV: "" })).toEqual(["infisical_env_missing_for_enforce"]);
    expect(vaultV2Warnings({ JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" })).toEqual(["infisical_env_missing_for_enforce"]);
    expect(vaultV2ConfigProblems({ JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "prod" })).toEqual([]);
    // uten et gyldig prosessmiljo kan ingenting forhandsvises; enforce og AV har ingen advarsler (enforce har problemer, AV har ingenting)
    expect(vaultV2Warnings({ JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "x" })).toEqual([]);
    expect(vaultV2Warnings({ JARVIS_MC_VAULT_V2: "observe" })).toEqual([]);
    expect(vaultV2Warnings({ JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" })).toEqual([]);
    expect(vaultV2Warnings({ JARVIS_ENV: "prod", INFISICAL_ENV: "dev" })).toEqual([]);
  });

  it("oppstartskodene har ikke _v2_ i navnet (navnevakten reserverer _v2_ til authority_v2_/class_d_v2_)", () => {
    const seen = new Set<string>();
    for (const env of [{ JARVIS_MC_VAULT_V2: "nei" }, { JARVIS_MC_VAULT_V2: "observe" }, { JARVIS_MC_VAULT_V2: "observe", JARVIS_ENV: "x" }, { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod" }, { JARVIS_MC_VAULT_V2: "enforce", JARVIS_ENV: "prod", INFISICAL_ENV: "dev" }]) {
      for (const code of vaultV2ConfigProblems(env)) seen.add(code);
    }
    expect([...seen].sort()).toEqual(["vault_environment_invalid", "vault_environment_missing", "vault_infisical_env_mismatch", "vault_infisical_env_missing", "vault_mode_invalid"]);
    for (const code of seen) expect(code).not.toContain("_v2_");
  });

  it("miljovokabularet er lukket og parses eksakt", () => {
    expect([...VAULT_ENVIRONMENTS]).toEqual(["dev", "staging", "prod", "recovery"]);
    for (const e of VAULT_ENVIRONMENTS) expect(parseVaultEnvironment(e)).toBe(e);
    for (const bad of [undefined, null, "", "Dev", "production", " dev", 1, {}, ["dev"]]) expect(parseVaultEnvironment(bad)).toBeNull();
  });
});

describe("secret_ref-id (K2)", () => {
  const valid = ["sref_abcdefghijklmnopqrstuvwxyz".slice(0, 31), `sref_${"2".repeat(26)}`, `sref_${"7".repeat(26)}`, `sref_${"a2b3c4d5e6f7g2h3i4j5k6l7m2".slice(0, 26)}`];
  it.each(valid)("gyldig %s", (id) => {
    expect(id.length).toBe(31);
    expect(isSecretRefId(id)).toBe(true);
  });
  it.each([
    ["", "tom"], [`sref_${"a".repeat(25)}`, "for kort"], [`sref_${"a".repeat(27)}`, "for lang"], [`SREF_${"a".repeat(26)}`, "stor prefiks"], [`sref_${"A".repeat(26)}`, "store bokstaver"],
    [`sref_${"0".repeat(26)}`, "siffer 0"], [`sref_${"1".repeat(26)}`, "siffer 1"], [`sref_${"8".repeat(26)}`, "siffer 8"], [`sref_${"9".repeat(26)}`, "siffer 9"], [`ref_${"a".repeat(26)}`, "feil prefiks"],
    [`sref_${"a".repeat(26)}\n`, "etterfolgende linjeskift"], [` sref_${"a".repeat(26)}`, "foranstilt blank"], [`sref-${"a".repeat(26)}`, "bindestrek"], [`sref_${"a".repeat(25)}_`, "understrek"]
  ])("ugyldig %j (%s)", (id) => {
    expect(isSecretRefId(id)).toBe(false);
  });
  it("kun strenger", () => {
    for (const bad of [undefined, null, 1, {}, [REF]]) expect(isSecretRefId(bad)).toBe(false);
  });
});

describe("lokator (K2e/K3e)", () => {
  const ok = "orgs/tenant-a/prod/STRIPE_KEY";
  it("gyldige lokatorer gir delene", () => {
    const r = parseVaultLocator(ok);
    expect(r).toEqual({ ok: true, locator: ok, parts: { tenant_id: "tenant-a", environment: "prod", name: "STRIPE_KEY" } });
    for (const env of VAULT_ENVIRONMENTS) expect(parseVaultLocator(`orgs/t1/${env}/n.a_b-c`).ok).toBe(true);
    expect(parseVaultLocator("orgs/ab/dev/a").ok).toBe(true);
    expect(parseVaultLocator("orgs/a_b-9/dev/N1.2").ok).toBe(true);
  });

  const bad: Array<[string, unknown]> = [
    ["ikke streng (undefined)", undefined], ["ikke streng (tall)", 1], ["ikke streng (null)", null], ["ikke streng (liste)", [ok]], ["tom", ""],
    ["dobbel-punktum i navn", "orgs/tenant-a/prod/a..b"], ["dobbel-punktum som navn", "orgs/tenant-a/prod/.."], ["dobbel-punktum som tenant", "orgs/../prod/x"], ["dobbel-punktum som miljo", "orgs/tenant-a/../x"],
    ["absolutt sti", "/orgs/tenant-a/prod/x"], ["avsluttende skraastrek", "orgs/tenant-a/prod/x/"], ["tomt segment", "orgs//prod/x"], ["tomt navn", "orgs/tenant-a/prod/"], ["prosentkodet punktum", "orgs/tenant-a/prod/%2e%2e"],
    ["prosent i navn", "orgs/tenant-a/prod/a%20b"], ["omvendt skraastrek", "orgs\\tenant-a\\prod\\x"], ["blank i navn", "orgs/tenant-a/prod/a b"], ["tab", "orgs/tenant-a/prod/a\tb"], ["linjeskift", "orgs/tenant-a/prod/a\nb"],
    ["NUL", "orgs/tenant-a/prod/a\u0000b"], ["ikke-ASCII (ae)", "orgs/tenant-a/prod/aæ"], ["ikke-ASCII tenant", "orgs/tænant/prod/x"], ["emoji", "orgs/tenant-a/prod/a😀"], ["fullbredde-skraastrek", "orgs／tenant-a/prod/x"],
    ["for faa segmenter", "orgs/tenant-a/prod"], ["for mange segmenter", "orgs/tenant-a/prod/x/y"], ["feil prefiks", "org/tenant-a/prod/x"], ["stort prefiks", "Orgs/tenant-a/prod/x"], ["annet prefiks", "platform/tenant-a/prod/x"],
    ["stor tenant", "orgs/Tenant-a/prod/x"], ["tenant med punktum", "orgs/tenant.a/prod/x"], ["tenant med ett tegn", "orgs/a/prod/x"], ["tenant starter med bindestrek", "orgs/-ab/prod/x"], ["tenant 65 tegn", `orgs/a${"b".repeat(64)}/prod/x`],
    ["stort miljo", "orgs/tenant-a/Prod/x"], ["ukjent miljo", "orgs/tenant-a/test/x"], ["alias production", "orgs/tenant-a/production/x"], ["miljo med blank", "orgs/tenant-a/prod /x"],
    ["navn starter med punktum", "orgs/tenant-a/prod/.x"], ["navn starter med bindestrek", "orgs/tenant-a/prod/-x"], ["navn starter med understrek", "orgs/tenant-a/prod/_x"], ["navn 65 tegn", `orgs/tenant-a/prod/a${"b".repeat(64)}`],
    ["navn med semikolon", "orgs/tenant-a/prod/a;b"], ["navn med kolon", "orgs/tenant-a/prod/a:b"], ["navn med stjerne", "orgs/tenant-a/prod/a*"], ["navn med sporsmaalstegn", "orgs/tenant-a/prod/a?"], ["navn med hash", "orgs/tenant-a/prod/a#b"],
    ["tre punktum", "orgs/tenant-a/prod/a...b"]
  ];
  it.each(bad)("avvises: %s", (_label, raw) => {
    expect(parseVaultLocator(raw)).toEqual({ ok: false, code: "locator_invalid" });
  });

  it("hver ASCII-tegnklasse: kun [A-Za-z0-9._-] er lov i navnet, kun [a-z0-9_-] i tenant-segmentet, og INGEN tegn kan stå inne i miljøsegmentet (ingen enkeltkategori er glemt)", () => {
    const inName = /[A-Za-z0-9._-]/;
    const inTenant = /[a-z0-9_-]/;
    for (let code = 0; code < 128; code += 1) {
      const c = String.fromCharCode(code);
      expect(parseVaultLocator(`orgs/tenant-a/prod/a${c}b`).ok, `navn med tegn ${code}`).toBe(inName.test(c));
      expect(parseVaultLocator(`orgs/tenant${c}a/prod/x`).ok, `tenant med tegn ${code}`).toBe(inTenant.test(c));
      expect(parseVaultLocator(`orgs/tenant-a/pr${c}od/x`).ok, `miljo med tegn ${code}`).toBe(false);
      expect(parseVaultLocator(`or${c}gs/tenant-a/prod/x`).ok, `prefiks med tegn ${code}`).toBe(false);
    }
    // ikke-ASCII (latin-1, bredt, kombinerende, retningsstyring) er aldri lov, hverken i navn, tenant eller miljo
    for (const cp of [0xa0, 0xe6, 0xf8, 0x2044, 0xff0f, 0x0301, 0x202e, 0x200b]) {
      const c = String.fromCodePoint(cp);
      expect(parseVaultLocator(`orgs/tenant-a/prod/a${c}b`).ok, `navn med kodepunkt ${cp}`).toBe(false);
      expect(parseVaultLocator(`orgs/tenant${c}a/prod/x`).ok, `tenant med kodepunkt ${cp}`).toBe(false);
    }
  });

  it("lengdetaket er noyaktig 200 tegn (grense +-1)", () => {
    // `orgs/` (5) + tenant + `/` + miljo + `/` + navn. 5 + 2 + 1 + 3 + 1 = 12 faste; navn kan maks vaere 64, saa 200 nas aldri via navnet alene: bevis taket via en hjelpe-sjekk av konstanten og en lang streng.
    expect(VAULT_LOCATOR_MAX_LENGTH).toBe(200);
    const maxTenant = "t".repeat(64);
    const longest = `orgs/${maxTenant}/staging/${"n".repeat(64)}`;
    expect(longest.length).toBeLessThanOrEqual(VAULT_LOCATOR_MAX_LENGTH);
    expect(parseVaultLocator(longest).ok).toBe(true);
    expect(parseVaultLocator(`${longest}${"x".repeat(VAULT_LOCATOR_MAX_LENGTH)}`).ok).toBe(false);
    expect(parseVaultLocator("o".repeat(VAULT_LOCATOR_MAX_LENGTH + 1))).toEqual({ ok: false, code: "locator_invalid" });
  });

  it("buildVaultLocator bygger kun gyldige lokatorer og kaster ellers", () => {
    expect(buildVaultLocator({ tenant_id: "tenant-a", environment: "dev", name: "K_1" })).toBe("orgs/tenant-a/dev/K_1");
    expect(() => buildVaultLocator({ tenant_id: "tenant-a", environment: "prod", name: "../x" })).toThrow("locator_invalid");
    expect(() => buildVaultLocator({ tenant_id: "Tenant", environment: "prod", name: "x" })).toThrow("locator_invalid");
    expect(() => buildVaultLocator({ tenant_id: "tenant-a", environment: "production", name: "x" })).toThrow("locator_invalid");
    expect(() => buildVaultLocator({ tenant_id: "tenant-a/prod", environment: "dev", name: "x" })).toThrow("locator_invalid");
  });

  it("leverandorens sti og nokkel, og en kort hash som ikke avslorer lokatoren", () => {
    const parsed = parseVaultLocator(ok);
    if (!parsed.ok) throw new Error("test");
    expect(vaultLocatorPath(parsed.parts)).toEqual({ secretPath: "/orgs/tenant-a/prod", key: "STRIPE_KEY" });
    const h = vaultLocatorHash(ok);
    expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(vaultLocatorHash(ok)).toBe(h);
    expect(vaultLocatorHash("orgs/tenant-a/prod/OTHER")).not.toBe(h);
    expect(h).not.toContain("tenant");
  });
});

describe("opplosningsomfang og avslagskoder (K3/K5)", () => {
  const scope = { tenant_id: "tenant-a", environment: "prod", job_class: "background_job", job_id: "task-1" } as const;
  it("scope er strengt og lukket", () => {
    expect(ResolutionScopeSchema.safeParse(scope).success).toBe(true);
    expect(ResolutionScopeSchema.safeParse({ ...scope, extra: 1 }).success).toBe(false);
    expect(ResolutionScopeSchema.safeParse({ ...scope, environment: "production" }).success).toBe(false);
    expect(ResolutionScopeSchema.safeParse({ ...scope, job_class: "cron" }).success).toBe(false);
    expect(ResolutionScopeSchema.safeParse({ ...scope, tenant_id: "Tenant-A" }).success).toBe(false);
    expect(ResolutionScopeSchema.safeParse({ ...scope, job_id: "a b" }).success).toBe(false);
    expect(ResolutionScopeSchema.safeParse({ tenant_id: "tenant-a", environment: "dev", job_class: "interactive" }).success).toBe(true);
  });

  it("scope-nokkelen skiller ALLE felt (aldri delt mellom to scope)", () => {
    const base = { tenant_id: "tenant-a", environment: "prod", job_class: "background_job", job_id: "j1" } as const;
    const keys = new Set([
      resolutionScopeKey(base), resolutionScopeKey({ ...base, tenant_id: "tenant-b" }), resolutionScopeKey({ ...base, environment: "dev" }), resolutionScopeKey({ ...base, job_class: "scheduled" }),
      resolutionScopeKey({ ...base, job_id: "j2" }), resolutionScopeKey({ tenant_id: base.tenant_id, environment: base.environment, job_class: base.job_class })
    ]);
    expect(keys.size).toBe(6);
    expect(resolutionScopeKey(base)).toBe(resolutionScopeKey({ ...base }));
    // en tenant-id med skilletegn kan ikke forfalske et annet felt
    expect(resolutionScopeKey({ tenant_id: "ab", environment: "dev", job_class: "scheduled", job_id: "x" })).not.toBe(resolutionScopeKey({ tenant_id: "a", environment: "dev", job_class: "scheduled", job_id: "bx" }));
  });

  it("avslagskodene er en lukket liste pa atte, og klienten far alltid den samme eksisterende credential-koden", () => {
    expect([...RESOLVER_DENIAL_CODES]).toEqual([
      "environment_mismatch", "tenant_mismatch", "ref_not_registered", "ref_not_active", "job_class_not_allowed", "locator_invalid", "scope_unavailable", "value_unavailable"
    ]);
    for (const code of RESOLVER_DENIAL_CODES) {
      expect(isResolverDenialCode(code)).toBe(true);
      expect(clientSafeVaultReason(code)).toBe("credential_unavailable");
    }
    expect(VAULT_CLIENT_DENIAL_REASON).toBe("credential_unavailable");
    expect(clientSafeVaultReason("ukjent")).toBe("credential_unavailable");
    expect(clientSafeVaultReason()).toBe("credential_unavailable");
    expect(isResolverDenialCode("credential_unavailable")).toBe(false);
    expect(isResolverDenialCode(undefined)).toBe(false);
  });

  it("jobbklassene er lukket", () => {
    expect([...VAULT_JOB_CLASSES]).toEqual(["interactive", "background_job", "scheduled", "code_job", "ci"]);
  });
});

describe("rotasjonstabellen (K6, HF3 §5.4)", () => {
  it("Day-1-tabellen er A365/B180/C90/D30 og «snart»-vinduet er innenfor fristen", () => {
    expect({ ...ROTATION_MAX_AGE_DAYS }).toEqual({ A: 365, B: 180, C: 90, D: 30 });
    expect({ ...ROTATION_DUE_SOON_DAYS }).toEqual({ A: 30, B: 21, C: 14, D: 7 });
    for (const cls of ["A", "B", "C", "D"] as const) expect(ROTATION_DUE_SOON_DAYS[cls]).toBeLessThan(ROTATION_MAX_AGE_DAYS[cls]);
    expect(DEFAULT_ROTATION_POLICY.stale_factor).toBe(2);
    expect(DEFAULT_ROTATION_POLICY.future_skew_ms).toBe(300_000);
  });

  const classes: CalendarRiskClass[] = ["A", "B", "C", "D"];
  describe.each(classes)("klasse %s: hver grense +-1 ms", (cls) => {
    const maxMs = ROTATION_MAX_AGE_DAYS[cls] * DAY_MS;
    const soonMs = ROTATION_DUE_SOON_DAYS[cls] * DAY_MS;
    const status = (ageMs: number): string => rotationStatus({ risk_class: cls, last_rotated_at: ago(ageMs), now: NOW }).status;
    it("ok fram til vinduet starter", () => {
      expect(status(0)).toBe("ok");
      expect(status(1)).toBe("ok");
      expect(status(maxMs - soonMs - 1)).toBe("ok");
    });
    it("due_soon fra vinduets start til og med fristen", () => {
      expect(status(maxMs - soonMs)).toBe("due_soon");
      expect(status(maxMs - soonMs + 1)).toBe("due_soon");
      expect(status(maxMs - 1)).toBe("due_soon");
      expect(status(maxMs)).toBe("due_soon");
    });
    it("overdue etter fristen og til og med 2 x fristen", () => {
      expect(status(maxMs + 1)).toBe("overdue");
      expect(status(2 * maxMs - 1)).toBe("overdue");
      expect(status(2 * maxMs)).toBe("overdue");
    });
    it("stale over 2 x fristen", () => {
      expect(status(2 * maxMs + 1)).toBe("stale");
      expect(status(50 * maxMs)).toBe("stale");
    });
    it("fristen er siste rotasjon + maks-alder, og alderen males i ms", () => {
      const rotated = ago(10 * DAY_MS);
      const r = rotationStatus({ risk_class: cls, last_rotated_at: rotated, now: NOW });
      expect(r.deadline).toBe(new Date(rotated.getTime() + maxMs).toISOString());
      expect(r.age_ms).toBe(10 * DAY_MS);
      expect(r.max_age_days).toBe(ROTATION_MAX_AGE_DAYS[cls]);
    });
    it("en dato som streng gir samme svar som en Date", () => {
      const rotated = ago(maxMs + 5);
      expect(rotationStatus({ risk_class: cls, last_rotated_at: rotated.toISOString(), now: NOW }).status).toBe("overdue");
    });
  });

  it("special er ALDRI en kalender (uansett dato, manglende dato eller fremtid)", () => {
    for (const rotated of [null, undefined, ago(1), ago(10_000 * DAY_MS), new Date(NOW.getTime() + 10 * DAY_MS), "ikke-en-dato"]) {
      const r = rotationStatus({ risk_class: "special", last_rotated_at: rotated, now: NOW });
      expect(r).toEqual({ status: "special", age_ms: null, max_age_days: null, deadline: null });
    }
    // en rad-frist eller leverandorfrist pa special endrer ingenting
    expect(rotationStatus({ risk_class: "special", last_rotated_at: ago(5 * DAY_MS), now: NOW, row_max_age_days: 1, provider_max_age_days: 1 }).status).toBe("special");
  });

  it("en baseline som ikke kan males er stale (verste antakelse, aldri ok)", () => {
    for (const cls of classes) {
      for (const bad of [null, undefined, "", "ikke-en-dato", "2026-13-45", new Date(Number.NaN)]) expect(rotationStatus({ risk_class: cls, last_rotated_at: bad, now: NOW }).status).toBe("stale");
    }
    for (const cls of [null, undefined, "E", "a", "", "special ", 7]) expect(rotationStatus({ risk_class: cls, last_rotated_at: ago(1), now: NOW }).status).toBe("stale");
  });

  it("klokkeskjev: en baseline frem i tid er ok innenfor 5 minutter og stale utenfor (grense +-1 ms)", () => {
    const skew = DEFAULT_ROTATION_POLICY.future_skew_ms;
    const at = (aheadMs: number): string => rotationStatus({ risk_class: "D", last_rotated_at: new Date(NOW.getTime() + aheadMs), now: NOW }).status;
    expect(at(1)).toBe("ok");
    expect(at(skew - 1)).toBe("ok");
    expect(at(skew)).toBe("ok");
    expect(at(skew + 1)).toBe("stale");
    expect(at(DAY_MS)).toBe("stale");
    expect(rotationStatus({ risk_class: "D", last_rotated_at: new Date(NOW.getTime() + skew), now: NOW }).age_ms).toBe(0);
  });

  it("det KORTESTE kravet vinner: radens frist, leverandorens frist, og aldri lengre enn tabellen", () => {
    const eff = (over: Partial<Parameters<typeof effectiveMaxAgeDays>[0]>): number | null => effectiveMaxAgeDays({ risk_class: "B", ...over });
    expect(eff({})).toBe(180);
    expect(eff({ row_max_age_days: 100 })).toBe(100);
    expect(eff({ row_max_age_days: 500 })).toBe(180);
    expect(eff({ provider_max_age_days: 60 })).toBe(60);
    expect(eff({ provider_max_age_days: 500 })).toBe(180);
    expect(eff({ row_max_age_days: 100, provider_max_age_days: 60 })).toBe(60);
    expect(eff({ row_max_age_days: 40, provider_max_age_days: 60 })).toBe(40);
    expect(eff({ row_max_age_days: 0 })).toBe(180);
    expect(eff({ row_max_age_days: -5 })).toBe(180);
    expect(eff({ row_max_age_days: Number.NaN })).toBe(180);
    expect(eff({ row_max_age_days: null, provider_max_age_days: undefined })).toBe(180);
    expect(effectiveMaxAgeDays({ risk_class: "special" })).toBeNull();
    expect(effectiveMaxAgeDays({ risk_class: "E" })).toBeNull();
    // statusen folger den effektive fristen
    expect(rotationStatus({ risk_class: "B", last_rotated_at: ago(61 * DAY_MS), now: NOW, provider_max_age_days: 60 }).status).toBe("overdue");
    expect(rotationStatus({ risk_class: "B", last_rotated_at: ago(60 * DAY_MS), now: NOW, provider_max_age_days: 60 }).status).toBe("due_soon");
    expect(rotationStatus({ risk_class: "B", last_rotated_at: ago(101 * DAY_MS), now: NOW, row_max_age_days: 100 }).status).toBe("overdue");
    expect(rotationStatus({ risk_class: "B", last_rotated_at: ago(181 * DAY_MS), now: NOW, row_max_age_days: 400 }).status).toBe("overdue");
  });

  it("en policy kan strammes men aldri lempes over tabellen", () => {
    const loose = normalizeRotationPolicy({ max_age_days: { A: 1000, B: 1000, C: 1000, D: 1000 }, due_soon_days: { A: 9999, B: 9999, C: 9999, D: 9999 } });
    expect({ ...loose.max_age_days }).toEqual({ A: 365, B: 180, C: 90, D: 30 });
    for (const cls of classes) expect(loose.due_soon_days[cls]).toBeLessThanOrEqual(loose.max_age_days[cls]);
    const strict = normalizeRotationPolicy({ max_age_days: { A: 100, B: 50, C: 20, D: 10 }, due_soon_days: { A: 5, B: 5, C: 5, D: 5 }, stale_factor: 3, future_skew_ms: 1_000 });
    expect({ ...strict.max_age_days }).toEqual({ A: 100, B: 50, C: 20, D: 10 });
    expect(strict.stale_factor).toBe(3);
    expect(strict.future_skew_ms).toBe(1_000);
    // klokkeskjevet kan strammes (1 s) men aldri lempes over standarden (5 minutter): en lempet verdi klemmes til standarden (testhull RB-C16)
    expect(normalizeRotationPolicy({ future_skew_ms: 3_600_000 }).future_skew_ms).toBe(DEFAULT_ROTATION_POLICY.future_skew_ms);
    expect(normalizeRotationPolicy({ future_skew_ms: DEFAULT_ROTATION_POLICY.future_skew_ms + 1 }).future_skew_ms).toBe(DEFAULT_ROTATION_POLICY.future_skew_ms);
    expect(normalizeRotationPolicy({ future_skew_ms: DEFAULT_ROTATION_POLICY.future_skew_ms }).future_skew_ms).toBe(DEFAULT_ROTATION_POLICY.future_skew_ms);
    expect(normalizeRotationPolicy({ future_skew_ms: 0 }).future_skew_ms).toBe(0);
    expect(rotationStatus({ risk_class: "D", last_rotated_at: ago(11 * DAY_MS), now: NOW, policy: strict }).status).toBe("overdue");
    expect(rotationStatus({ risk_class: "D", last_rotated_at: ago(11 * DAY_MS), now: NOW }).status).toBe("ok");
    // ugyldige tall faller tilbake til tabellen
    const junk = normalizeRotationPolicy({ max_age_days: { A: 0, B: Number.NaN, C: -1, D: Number.POSITIVE_INFINITY }, stale_factor: 0.5, future_skew_ms: -1 });
    expect({ ...junk.max_age_days }).toEqual({ A: 365, B: 180, C: 90, D: 30 });
    expect(junk.stale_factor).toBe(2);
    expect(junk.future_skew_ms).toBe(300_000);
    // en ikke-normalisert, lempet policy sendt rett inn kan likevel aldri gi lengre frist enn tabellen
    const raw = { ...DEFAULT_ROTATION_POLICY, max_age_days: { A: 9999, B: 9999, C: 9999, D: 9999 } };
    expect(rotationStatus({ risk_class: "D", last_rotated_at: ago(31 * DAY_MS), now: NOW, policy: raw }).status).toBe("overdue");
    expect(normalizeRotationPolicy(undefined)).toEqual(DEFAULT_ROTATION_POLICY);
  });

  it("et ugyldig now er en programmeringsfeil (RangeError), aldri en stille ok", () => {
    expect(() => rotationStatus({ risk_class: "A", last_rotated_at: ago(1), now: new Date(Number.NaN) })).toThrow(RangeError);
    expect(() => rotationStatus({ risk_class: "A", last_rotated_at: ago(1), now: "2026-12-10" as unknown as Date })).toThrow(RangeError);
  });
});

describe("registreringsvalidering (K2)", () => {
  const input = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    tenant_id: "tenant-a", environment: "prod", purpose: "payments", connector_id: "stripe", credential_ref: "STRIPE_API_KEY", vault_locator: "orgs/tenant-a/prod/STRIPE_KEY",
    risk_class: "D", allowed_job_classes: ["interactive", "background_job"], last_rotated_at: ago(3 * DAY_MS).toISOString(), ...over
  });
  const problems = (over: Record<string, unknown>): readonly string[] => {
    const r = validateSecretRefRegistration(input(over), NOW);
    return r.ok ? [] : r.problems;
  };

  it("en gyldig registrering far tabellens maks-alder som standard", () => {
    for (const [cls, days] of [["A", 365], ["B", 180], ["C", 90], ["D", 30]] as const) {
      const r = validateSecretRefRegistration(input({ risk_class: cls }), NOW);
      expect(r.ok && r.value.rotation_max_age_days).toBe(days);
    }
    const r = validateSecretRefRegistration(input(), NOW);
    expect(r.ok && r.value).toMatchObject({ tenant_id: "tenant-a", environment: "prod", credential_ref: "STRIPE_API_KEY", connector_id: "stripe", vault_locator: "orgs/tenant-a/prod/STRIPE_KEY" });
  });

  it("lokatoren MA tilhore denne tenanten og dette miljoet", () => {
    expect(problems({ vault_locator: "orgs/tenant-b/prod/X" })).toEqual(["locator_tenant_mismatch"]);
    expect(problems({ vault_locator: "orgs/tenant-a/dev/X" })).toEqual(["locator_environment_mismatch"]);
    expect(problems({ vault_locator: "orgs/tenant-b/dev/X" })).toEqual(["locator_tenant_mismatch", "locator_environment_mismatch"]);
    expect(problems({ vault_locator: "orgs/tenant-a/prod/../x" })).toEqual(["locator_invalid"]);
    expect(problems({ vault_locator: "orgs/tenant-a/prod/%2e" })).toEqual(["locator_invalid"]);
    expect(problems({ vault_locator: 5 })).toEqual(["input_invalid"]);
  });

  it("maks-alder: aldri lengre enn tabellen (grense +-1), special uten kalender", () => {
    expect(problems({ risk_class: "D", rotation_max_age_days: 30 })).toEqual([]);
    expect(problems({ risk_class: "D", rotation_max_age_days: 31 })).toEqual(["max_age_exceeds_class"]);
    expect(problems({ risk_class: "D", rotation_max_age_days: 1 })).toEqual([]);
    expect(problems({ risk_class: "A", rotation_max_age_days: 365 })).toEqual([]);
    expect(problems({ risk_class: "A", rotation_max_age_days: 366 })).toEqual(["input_invalid"]);
    expect(problems({ risk_class: "B", rotation_max_age_days: 181 })).toEqual(["max_age_exceeds_class"]);
    expect(problems({ risk_class: "C", rotation_max_age_days: 91 })).toEqual(["max_age_exceeds_class"]);
    expect(problems({ risk_class: "D", rotation_max_age_days: 0 })).toEqual(["input_invalid"]);
    expect(problems({ risk_class: "special" })).toEqual([]);
    expect(problems({ risk_class: "special", rotation_max_age_days: 365 })).toEqual(["special_has_no_calendar"]);
    expect(problems({ risk_class: "special", rotation_max_age_days: null })).toEqual([]);
    const special = validateSecretRefRegistration(input({ risk_class: "special" }), NOW);
    expect(special.ok && special.value.rotation_max_age_days).toBeNull();
    expect(problems({ risk_class: "E" })).toEqual(["input_invalid"]);
  });

  it("jobbklasser: lukket, ikke tom, unike", () => {
    expect(problems({ allowed_job_classes: [] })).toEqual(["input_invalid"]);
    expect(problems({ allowed_job_classes: ["cron"] })).toEqual(["input_invalid"]);
    expect(problems({ allowed_job_classes: ["interactive", "interactive"] })).toEqual(["job_classes_duplicate"]);
    expect(problems({ allowed_job_classes: [...VAULT_JOB_CLASSES] })).toEqual([]);
    expect(problems({ allowed_job_classes: [...VAULT_JOB_CLASSES, "ci"] })).toEqual(["input_invalid"]);
  });

  it("last_rotated_at: gyldig dato som ikke ligger frem i tid (skjevhet 5 min, grense +-1 ms)", () => {
    const skew = DEFAULT_ROTATION_POLICY.future_skew_ms;
    expect(problems({ last_rotated_at: new Date(NOW.getTime() + skew).toISOString() })).toEqual([]);
    expect(problems({ last_rotated_at: new Date(NOW.getTime() + skew + 1).toISOString() })).toEqual(["last_rotated_in_future"]);
    expect(problems({ last_rotated_at: "ikke-en-dato" })).toEqual(["last_rotated_invalid"]);
    expect(problems({ last_rotated_at: null })).toEqual([]);
    const none = validateSecretRefRegistration(input({ last_rotated_at: undefined }), NOW);
    expect(none.ok && none.value.last_rotated_at).toBeNull();
    const date = validateSecretRefRegistration(input({ last_rotated_at: ago(DAY_MS) }), NOW);
    expect(date.ok && date.value.last_rotated_at?.getTime()).toBe(ago(DAY_MS).getTime());
  });

  it("strengt skjema: ukjente nokler, feil tenant-form, feil kobling og formaal avvises", () => {
    expect(problems({ extra: 1 })).toEqual(["input_invalid"]);
    expect(problems({ secret_value: "x" })).toEqual(["input_invalid"]);
    expect(problems({ tenant_id: "Tenant" })).toEqual(["input_invalid"]);
    expect(problems({ environment: "production" })).toEqual(["input_invalid"]);
    expect(problems({ purpose: "Payments" })).toEqual(["input_invalid"]);
    expect(problems({ purpose: "a" })).toEqual(["input_invalid"]);
    expect(problems({ connector_id: "Stripe!" })).toEqual(["input_invalid"]);
    expect(problems({ credential_ref: "lower_case" })).toEqual(["input_invalid"]);
    expect(problems({ connector_id: null, credential_ref: null })).toEqual([]);
    expect(validateSecretRefRegistration(null, NOW)).toEqual({ ok: false, problems: ["input_invalid"] });
    expect(validateSecretRefRegistration("tekst", NOW)).toEqual({ ok: false, problems: ["input_invalid"] });
  });
});

describe("tilstandsmaskinen og hendelsestyper (K2/K6)", () => {
  const expected: Record<SecretRefStatus, SecretRefStatus[]> = {
    active: ["rotation_required", "rotating", "revoked", "retired"],
    rotation_required: ["rotating", "active", "revoked", "retired"],
    rotating: ["active", "rotation_required", "revoked", "retired"],
    revoked: ["retired"],
    retired: []
  };
  it("alle 25 par: nøyaktig de lovlige overgangene", () => {
    for (const from of SECRET_REF_STATUSES) {
      for (const to of SECRET_REF_STATUSES) expect(isSecretRefTransition(from, to)).toBe(expected[from].includes(to));
      expect([...SECRET_REF_TRANSITIONS[from]]).toEqual(expected[from]);
    }
    // en tilbakekalt eller avviklet ref kommer aldri tilbake til active
    expect(isSecretRefTransition("revoked", "active")).toBe(false);
    expect(isSecretRefTransition("retired", "active")).toBe(false);
    expect(isSecretRefTransition("active", "active")).toBe(false);
  });

  it("hendelsestype per overgang (null = ulovlig)", () => {
    expect(secretRefEventTypeFor(null, "active")).toBe("registered");
    for (const to of SECRET_REF_STATUSES.filter((s) => s !== "active")) expect(secretRefEventTypeFor(null, to)).toBeNull();
    expect(secretRefEventTypeFor("active", "rotation_required")).toBe("rotation_required");
    expect(secretRefEventTypeFor("rotating", "rotation_required")).toBe("rotation_failed");
    expect(secretRefEventTypeFor("rotation_required", "rotating")).toBe("rotation_started");
    expect(secretRefEventTypeFor("active", "rotating")).toBe("rotation_started");
    expect(secretRefEventTypeFor("rotating", "active")).toBe("rotation_completed");
    expect(secretRefEventTypeFor("rotation_required", "active")).toBe("rotation_completed");
    expect(secretRefEventTypeFor("active", "revoked")).toBe("revoked");
    expect(secretRefEventTypeFor("revoked", "retired")).toBe("retired");
    expect(secretRefEventTypeFor("revoked", "active")).toBeNull();
    expect(secretRefEventTypeFor("retired", "retired")).toBeNull();
    for (const from of SECRET_REF_STATUSES) for (const to of SECRET_REF_STATUSES) {
      const type = secretRefEventTypeFor(from, to);
      expect(type === null).toBe(!isSecretRefTransition(from, to));
      if (type !== null) expect(SECRET_REF_EVENT_TYPES).toContain(type);
    }
  });

  it("utloserne og arsakskodene er lukkede lister", () => {
    expect([...ROTATION_TRIGGERS]).toEqual(["leak", "owner_change", "offboarding", "permission_change", "incident_suspected", "tenant_change"]);
    for (const t of ROTATION_TRIGGERS) {
      expect(isRotationTrigger(t)).toBe(true);
      expect(SECRET_REF_REASON_CODES).toContain(t);
    }
    expect(isRotationTrigger("max_age")).toBe(false);
    expect(isRotationTrigger(undefined)).toBe(false);
    expect(SECRET_REF_REASON_CODES.length).toBe(new Set(SECRET_REF_REASON_CODES).size);
    expect(VAULT_RISK_CLASSES).toEqual(["A", "B", "C", "D", "special"]);
    expect(SECRET_REF_STATUSES).toEqual(["active", "rotation_required", "rotating", "revoked", "retired"]);
  });
});

describe("revisjon og signaler (K8)", () => {
  it("de faste revisjonskodene er pinnet", () => {
    expect([...VAULT_AUDIT_TYPES]).toEqual([
      "vault.ref_registered", "vault.ref_revoked", "vault.ref_retired", "vault.resolved", "vault.would_deny", "vault.denied", "vault.rotation_required", "vault.rotation_overdue", "vault.export_run", "vault.export_refused"
    ]);
    expect([...VAULT_SIGNAL_KINDS]).toEqual(["would_deny", "denied", "rotation_required", "rotation_overdue", "export_refused"]);
  });

  it("signalet er strengt (kun koder og id-er) og avviser alt annet", () => {
    const base = { kind: "would_deny", tenant_id: "tenant-a", at_ms: 1 } as const;
    expect(VaultSignalSchema.safeParse(base).success).toBe(true);
    expect(VaultSignalSchema.safeParse({ ...base, code: "tenant_mismatch", secret_ref_id: REF.slice(0, 31).padEnd(31, "a"), environment: "prod", job_class: "interactive", correlation: "task-1" }).success).toBe(true);
    for (const extra of [{ vault_locator: "orgs/a/prod/x" }, { value: "x" }, { message: "tekst" }, { secret_value: "x" }]) expect(VaultSignalSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    expect(VaultSignalSchema.safeParse({ ...base, kind: "export_run" }).success).toBe(false);
    expect(VaultSignalSchema.safeParse({ ...base, code: "Har Blanke" }).success).toBe(false);
    expect(VaultSignalSchema.safeParse({ ...base, at_ms: -1 }).success).toBe(false);
    expect(VaultSignalSchema.safeParse({ ...base, secret_ref_id: "sref_for_kort" }).success).toBe(false);
  });

  it("aktorreferansen er person:<id> eller system:<kilde>", () => {
    for (const ok of ["person:owner-1", "system:vault_cli", "person:a.b:c-d_e"]) expect(SECRET_REF_ACTOR_RE.test(ok)).toBe(true);
    for (const bad of ["owner-1", "person:", "system:Has Space", "system:UPPER", "person: x", "person:\nx", "x:y", "system:", `person:${"a".repeat(129)}`]) expect(SECRET_REF_ACTOR_RE.test(bad)).toBe(false);
  });
});

describe("sanitert eksport-gate: faste koder og miljoer (K7)", () => {
  it("kilden er prod og malet er staging, og filkontrakten er versjonert", () => {
    expect(EXPORT_SOURCE_ENVIRONMENT).toBe("prod");
    expect(EXPORT_TARGET_ENVIRONMENT).toBe("staging");
    expect(SANITIZED_EXPORT_SCHEMA).toBe("sanitized-export/v1");
    expect(VAULT_ENVIRONMENTS).toContain(EXPORT_SOURCE_ENVIRONMENT);
    expect(VAULT_ENVIRONMENTS).toContain(EXPORT_TARGET_ENVIRONMENT);
    expect(EXPORT_SOURCE_ENVIRONMENT).not.toBe(EXPORT_TARGET_ENVIRONMENT);
  });

  it("avslagskodene er en lukket liste: unike, kun a-z og _, uten verdi/lokator/fritekst, og isExportRefusalCode kjenner kun dem", () => {
    expect(new Set(EXPORT_REFUSAL_CODES).size).toBe(EXPORT_REFUSAL_CODES.length);
    for (const code of EXPORT_REFUSAL_CODES) {
      expect(code).toMatch(/^[a-z_]{3,40}$/);
      expect(isExportRefusalCode(code)).toBe(true);
    }
    for (const required of ["source_environment_not_prod", "target_environment_invalid", "import_environment_not_staging", "tenant_not_exportable", "secret_detected", "pii_detected", "closed_value_violation", "target_conflict", "allowlist_stale"]) {
      expect(EXPORT_REFUSAL_CODES as readonly string[]).toContain(required);
    }
    for (const bad of ["", "SECRET_DETECTED", "secret detected", "noe_annet", null, undefined, 5, {}]) expect(isExportRefusalCode(bad)).toBe(false);
  });

  it("eksportrevisjonen og -signalet finnes i de lukkede listene (vault.export_run, vault.export_refused, export_refused)", () => {
    expect(VAULT_AUDIT_TYPES).toContain("vault.export_run");
    expect(VAULT_AUDIT_TYPES).toContain("vault.export_refused");
    expect(VAULT_SIGNAL_KINDS).toContain("export_refused");
  });
});
