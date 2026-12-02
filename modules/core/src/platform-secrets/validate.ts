import { scanForSecrets } from "../services/secret-scan.ts";
import {
  ACTOR_ID_RE, CORRELATION_ID_RE, DISPLAY_NAME_RE, ID_LONG_RUN_RE, IDENT_LONG_RUN_RE, LONG_WORD_RE, PLATFORM_ID_LONG_RUN_RE, PLATFORM_ID_RE, PURPOSE_RE, SERVICE_RE, SOURCE_RE,
  TENANT_RUNTIME_SERVICE_RE, UUID_RE, VAULT_KEY_RE, VAULT_PATH_RE
} from "./patterns.ts";
import {
  PLATFORM_BREAK_GLASS_POLICIES, PLATFORM_CATEGORIES, PLATFORM_ENVIRONMENTS, PLATFORM_OWNER_ROLES, PLATFORM_RISK_CLASSES, PLATFORM_ROTATION_POLICIES, PLATFORM_SERVICES, PLATFORM_STORAGES,
  type PlatformActor, type PlatformBreakGlassPolicy, type PlatformCategory, type PlatformEnvironment, type PlatformOwnerRole, type PlatformRiskClass, type PlatformRotationPolicy, type PlatformStorage
} from "./types.ts";
import { PLAN_MAX_AGE_DAYS } from "./rotation.ts";

/**
 * WP-MC5a (K1): VERDI-FRI validering. En feil er alltid `{ field, code }` - ALDRI den avviste teksten (den kan vaere en hemmelighet). Rekkefoelgen er fast, og en kode per felt:
 * moenster foerst, SAA verdi-skanning (felles skanner + form), slik at et ugyldig felt ikke gir to meldinger.
 */
export interface ValidationProblem {
  field: string;
  code: string;
}

/**
 * Best-effort-deteksjon av verdi-lignende tekst i et metadatafelt: (1) den FELLES hemmelighetsskanneren (kjente tokenformer, PEM, Bearer, `NAVN=verdi`, URL med passord ...), og (2) form: et ord med bokstaver
 * OG siffer og hoy entropi (tilfeldig token), en lang hex-streng, en sammenhengende bokstav-/sifferrad paa 32 tegn eller mer (med eller uten siffer), eller et veldig langt ord. Ikke en garanti (et kort
 * tilfeldig ord, eller en passfrase av korte ord, kan passere), men ingen kjent kategori slipper gjennom, og moensterne i kolonnene (kort ord, ingen tegn som `=`/`:`, begrenset total lengde) er det egentlige
 * forsvaret: kapasiteten er begrenset, ikke null (fiks-runde 1, A-F2).
 */
export function looksLikeSecretValue(text: string): boolean {
  if (scanForSecrets(text).findings.length > 0) return true;
  for (const word of text.split(/\s+/)) {
    // En ubrutt rad paa 32+ bokstaver/siffer er aldri et beskrivende ord eller navn (rader i navn og slugs brytes av `_`, `-`, `.`), heller ikke uten siffer.
    if ((word.match(/[A-Za-z0-9]+/g) ?? []).some((run) => run.length >= 32)) return true;
    const core = word.replace(/[^A-Za-z0-9]/g, "");
    // Et langt ord med SIFFER er en token (tilfeldig base64/hex har nesten alltid siffer); en lang slug av rene bokstaver er et beskrivende navn (`prod.cloudflare-dns-api-token-for-production-zones`).
    if (core.length >= 32 && /[0-9]/.test(core)) return true;
    if (core.length >= 24 && /^[0-9a-fA-F]+$/.test(core)) return true;
    if (core.length >= 16) {
      const digits = (core.match(/[0-9]/g) ?? []).length;
      const letters = (core.match(/[A-Za-z]/g) ?? []).length;
      if (digits >= 3 && letters >= 3 && shannonEntropy(core) >= 3.3) return true;
    }
  }
  return false;
}

function shannonEntropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    h -= p * Math.log2(p);
  }
  return h;
}

export interface NormalizedRegistration {
  platform_secret_id: string;
  environment: PlatformEnvironment;
  category: PlatformCategory;
  display_name: string;
  purpose: string;
  owner_role: PlatformOwnerRole;
  storage: PlatformStorage;
  vault_path: string | null;
  vault_key: string | null;
  legacy_ref: string | null;
  allowed_services: string[];
  risk_class: PlatformRiskClass;
  rotation_policy: PlatformRotationPolicy;
  max_age_days_override: number | null;
  break_glass_policy: PlatformBreakGlassPolicy;
  status: "not_migrated" | "active";
  last_rotated_at: Date | null;
}

export type RegistrationResult = { ok: true; value: NormalizedRegistration } | { ok: false; problems: ValidationProblem[] };

function pick<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw) ? (raw as T) : undefined;
}

/** Tekstfelt: required -> pattern (alle regex maa passe, ingen negative moenster treffe) -> verdi-lignende. Returnerer verdien kun naar alt er OK. */
function textField(problems: ValidationProblem[], field: string, raw: unknown, positive: RegExp, negative: readonly RegExp[]): string | undefined {
  if (typeof raw !== "string") {
    problems.push({ field, code: "required" });
    return undefined;
  }
  if (!positive.test(raw) || negative.some((n) => n.test(raw))) {
    problems.push({ field, code: "invalid_pattern" });
    return undefined;
  }
  if (looksLikeSecretValue(raw)) {
    problems.push({ field, code: "value_like" });
    return undefined;
  }
  return raw;
}

/** Valgfritt identifikatorfelt (null/utelatt = null). */
function optionalText(problems: ValidationProblem[], field: string, raw: unknown, positive: RegExp, negative: readonly RegExp[]): { present: boolean; value: string | null } {
  if (raw === undefined || raw === null) return { present: false, value: null };
  const v = textField(problems, field, raw, positive, negative);
  return { present: true, value: v ?? null };
}

export function validateRegistration(input: unknown, options: { now?: Date } = {}): RegistrationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, problems: [{ field: "(input)", code: "not_an_object" }] };
  const raw = input as Record<string, unknown>;
  const now = options.now ?? new Date();
  const problems: ValidationProblem[] = [];

  const environment = pick(raw["environment"], PLATFORM_ENVIRONMENTS);
  if (environment === undefined) problems.push({ field: "environment", code: "invalid_enum" });

  const id = textField(problems, "platform_secret_id", raw["platform_secret_id"], PLATFORM_ID_RE, [PLATFORM_ID_LONG_RUN_RE]);
  if (id !== undefined && environment !== undefined && id.split(".")[0] !== environment) problems.push({ field: "platform_secret_id", code: "environment_mismatch" });

  const category = pick(raw["category"], PLATFORM_CATEGORIES);
  if (category === undefined) problems.push({ field: "category", code: "invalid_enum" });
  const display_name = textField(problems, "display_name", raw["display_name"], DISPLAY_NAME_RE, [LONG_WORD_RE]);
  const purpose = textField(problems, "purpose", raw["purpose"], PURPOSE_RE, [LONG_WORD_RE]);
  const owner_role = pick(raw["owner_role"], PLATFORM_OWNER_ROLES);
  if (owner_role === undefined) problems.push({ field: "owner_role", code: "invalid_enum" });
  const storage = pick(raw["storage"], PLATFORM_STORAGES);
  if (storage === undefined) problems.push({ field: "storage", code: "invalid_enum" });

  const path = optionalText(problems, "vault_path", raw["vault_path"], VAULT_PATH_RE, [ID_LONG_RUN_RE]);
  const key = optionalText(problems, "vault_key", raw["vault_key"], VAULT_KEY_RE, [IDENT_LONG_RUN_RE]);
  if (storage !== undefined) {
    const vault = storage === "platform_vault";
    if (vault && !path.present) problems.push({ field: "vault_path", code: "required_for_storage" });
    if (vault && !key.present) problems.push({ field: "vault_key", code: "required_for_storage" });
    if (!vault && path.present) problems.push({ field: "vault_path", code: "forbidden_for_storage" });
    if (!vault && key.present) problems.push({ field: "vault_key", code: "forbidden_for_storage" });
  }
  const legacy = optionalText(problems, "legacy_ref", raw["legacy_ref"], VAULT_KEY_RE, [IDENT_LONG_RUN_RE]);

  const services = validateServices(problems, raw["allowed_services"]);

  const risk_class = pick(raw["risk_class"], PLATFORM_RISK_CLASSES);
  if (risk_class === undefined) problems.push({ field: "risk_class", code: "invalid_enum" });
  const rotation_policy = pick(raw["rotation_policy"], PLATFORM_ROTATION_POLICIES);
  if (rotation_policy === undefined) problems.push({ field: "rotation_policy", code: "invalid_enum" });
  if (risk_class === "special" && rotation_policy === "max_age") problems.push({ field: "rotation_policy", code: "special_no_calendar" });

  let override: number | null = null;
  const rawOverride = raw["max_age_days_override"];
  if (rawOverride !== undefined && rawOverride !== null) {
    if (typeof rawOverride !== "number" || !Number.isInteger(rawOverride) || rawOverride < 1) {
      problems.push({ field: "max_age_days_override", code: "invalid" });
    } else if (rotation_policy !== undefined && rotation_policy !== "max_age") {
      problems.push({ field: "max_age_days_override", code: "requires_max_age_policy" });
    } else if (risk_class !== undefined && risk_class !== "special" && rawOverride > PLAN_MAX_AGE_DAYS[risk_class]) {
      problems.push({ field: "max_age_days_override", code: "above_plan_ceiling" });
    } else {
      override = rawOverride;
    }
  }
  const break_glass_policy = pick(raw["break_glass_policy"], PLATFORM_BREAK_GLASS_POLICIES);
  if (break_glass_policy === undefined) problems.push({ field: "break_glass_policy", code: "invalid_enum" });

  const rawStatus = raw["status"] ?? "not_migrated";
  let status: "not_migrated" | "active" | undefined;
  if (rawStatus === "not_migrated" || rawStatus === "active") status = rawStatus;
  else problems.push({ field: "status", code: pick(rawStatus, ["rotation_due", "retired"] as const) === undefined ? "invalid_enum" : "not_registrable" });
  let last_rotated_at: Date | null = null;
  const rawRotated = raw["last_rotated_at"];
  if (rawRotated !== undefined && rawRotated !== null) {
    if (!(rawRotated instanceof Date) || Number.isNaN(rawRotated.getTime())) problems.push({ field: "last_rotated_at", code: "invalid" });
    else if (rawRotated.getTime() > now.getTime()) problems.push({ field: "last_rotated_at", code: "in_future" });
    else last_rotated_at = rawRotated;
  } else if (status === "active") {
    problems.push({ field: "last_rotated_at", code: "required_for_active" });
  }

  if (problems.length > 0 || id === undefined || display_name === undefined || purpose === undefined || services === undefined) return { ok: false, problems };
  return {
    ok: true,
    value: {
      platform_secret_id: id, environment: environment as PlatformEnvironment, category: category as PlatformCategory, display_name, purpose, owner_role: owner_role as PlatformOwnerRole,
      storage: storage as PlatformStorage, vault_path: path.value, vault_key: key.value, legacy_ref: legacy.value, allowed_services: services,
      risk_class: risk_class as PlatformRiskClass, rotation_policy: rotation_policy as PlatformRotationPolicy, max_age_days_override: override,
      break_glass_policy: break_glass_policy as PlatformBreakGlassPolicy, status: status as "not_migrated" | "active", last_rotated_at
    }
  };
}

/**
 * `allowed_services`: 1-12 navn fra det LUKKEDE vokabularet `PLATFORM_SERVICES` (fiks-runde 1, A-F2: erstatter denylisten, som slapp gjennom alt unntatt tolv navn); dedupet og sortert (deterministisk, idempotent
 * sammenligning). En tenant-runtime-tjeneste gir den egne koden `tenant_runtime_service`, alle andre ukjente navn `unknown_service`; ingen kode gjengir navnet.
 */
export function validateServices(problems: ValidationProblem[], raw: unknown): string[] | undefined {
  const field = "allowed_services";
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12 || raw.some((s) => typeof s !== "string")) {
    problems.push({ field, code: "invalid" });
    return undefined;
  }
  const list = [...new Set(raw as string[])].sort();
  if (list.some((s) => TENANT_RUNTIME_SERVICE_RE.test(s))) {
    problems.push({ field, code: "tenant_runtime_service" });
    return undefined;
  }
  if (list.some((s) => !(PLATFORM_SERVICES as readonly string[]).includes(s))) {
    problems.push({ field, code: "unknown_service" });
    return undefined;
  }
  return list;
}

/** Tjenestenavn i en revisjonsrad (`used`/`use_denied`): tjenestemoenster + radtak (en nektet bruk kan komme fra en tjeneste utenfor vokabularet, f.eks. en tenant-tjeneste, og SKAL kunne revideres). */
export function isAuditableServiceName(service: unknown): service is string {
  return typeof service === "string" && SERVICE_RE.test(service) && !ID_LONG_RUN_RE.test(service) && !looksLikeSecretValue(service);
}

/** Id-lignende felt (aktoer-id, kilde, task-id, session-id): moenster, radtak, og verdi-skanning (en kanonisk UUID er en identifikator og unntatt). */
function idLike(raw: unknown, positive: RegExp): string | undefined {
  if (typeof raw !== "string" || !positive.test(raw) || ID_LONG_RUN_RE.test(raw)) return undefined;
  return UUID_RE.test(raw) || !looksLikeSecretValue(raw) ? raw : undefined;
}

export type ActorResult = { ok: true; value: PlatformActor } | { ok: false; problems: ValidationProblem[] };

/** Aktoeren (regel 4): kind + id + kilde + valgfri task_id/session_id. Etiketten `kind:id` lagres som created_by/updated_by. */
export function validateActor(input: unknown): ActorResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, problems: [{ field: "actor", code: "not_an_object" }] };
  const raw = input as Record<string, unknown>;
  const problems: ValidationProblem[] = [];
  const kind = pick(raw["kind"], ["person", "system", "service"] as const);
  if (kind === undefined) problems.push({ field: "actor.kind", code: "invalid_enum" });
  const id = idLike(raw["id"], ACTOR_ID_RE);
  if (id === undefined) problems.push({ field: "actor.id", code: "invalid_pattern" });
  const source = idLike(raw["source"], SOURCE_RE);
  if (source === undefined) problems.push({ field: "actor.source", code: "invalid_pattern" });
  const correlation = (field: "task_id" | "session_id"): string | null => {
    const v = raw[field];
    if (v === undefined || v === null) return null;
    const ok = idLike(v, CORRELATION_ID_RE);
    if (ok !== undefined) return ok;
    problems.push({ field: `actor.${field}`, code: "invalid_pattern" });
    return null;
  };
  const task_id = correlation("task_id");
  const session_id = correlation("session_id");
  if (problems.length > 0 || kind === undefined || id === undefined || source === undefined) return { ok: false, problems };
  return { ok: true, value: { kind, id, source, task_id, session_id, label: `${kind}:${id}` } };
}
