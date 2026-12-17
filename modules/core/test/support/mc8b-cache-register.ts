import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CacheStore } from "./mc8b-cache-scan.ts";
import { ROOT } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA4): lesing og kontroll av `config/security/cache-register.json`. Ren logikk, slik at selvtestene kan mate den med syntetiske skanneresultater.
 *
 * Registerformatet er enkelt og stabilt (SYS1b og MC13d leser det): `org_dependent[]` (cacher som holder org-/personavhengige data) og `global[]` (grupper av rent globale cacher med felles kode og begrunnelse).
 * Hver rad svarer på revisjonstabellen cache -> nøkkel -> org-avhengig -> dataklasse -> policy-versjon -> miljø -> tiltak.
 *
 * Statuser for org-avhengige cacher:
 *  HELPER            bruker `tenantCacheKey`/`TenantScopedCache` fra `@jarvis/core` (org, dataklasse, policy-versjon og miljø i nøkkelen)
 *  SCOPED_KEY_FN     bruker en egen, eksisterende nøkkelfunksjon som bærer org og versjon (`scoped_key_fn` må kalles i filen)
 *  SCOPE_KEYED       hver skriving har en nøkkel som nevner org/person (`scope_regex` må treffe HVER skrivenøkkel; valgfri `evidence` må treffe filtekstene)
 *  CALLER_KEYED      nøkkelen er en parameter som kalleren bygger (en liten hjelpeklasse som `RepeatDetector`): `evidence` peker på HVER kjent kalleren og viser at nøkkelen starter med org/tenant
 *  INSTANCE_BOUND    forekomsten er bundet til én org ved konstruksjon (konstruktørparameter): `evidence` viser bindingen og `reason` forklarer hvorfor to orger ikke kan dele forekomsten
 *  CREDENTIAL_KEYED  nøkkelen ER legitimasjonen (en annen org kan ikke treffe den uten å eie samme hemmelighet); `scope_regex` som over
 *  DEFERRED          org-avhengig uten noen av de over: krever grunn og oppfølging, og telles av en trapp som kun kan gå NED
 * Rene globale cacher (`global[]`) må oppgi en kode fra `ALLOWED_GLOBAL_CODES` og en begrunnelse, og nøklene deres kan IKKE nevne tenant/org/person/økt (da er de feilklassifisert).
 */
export const ALLOWED_GLOBAL_CODES = [
  "OBJECT_IDENTITY", "STATIC_REGISTRY", "PURE_FUNCTION_MEMO", "RANDOM_NONCE_KEY", "GLOBAL_UNIQUE_ID", "SECURITY_STATE", "OPERATIONAL_HEALTH", "LOG_THROTTLE", "IP_OR_PATH_KEYED",
  "PER_REQUEST_OBJECT", "OWNER_PLATFORM_SCOPE", "TEST_SUPPORT", "SCHEMA_PROBE", "PROCESS_LOCK", "PUBLIC_DATA"
] as const;
/** Koder der nøkkelen er selve objektet (WeakMap/WeakSet/Set av løfter): nøkkelteksten sier ingenting om org, så K5 gjelder ikke. */
const KEY_IS_OBJECT_CODES: readonly string[] = ["OBJECT_IDENTITY"];
export const ORG_STATUSES = ["HELPER", "SCOPED_KEY_FN", "SCOPE_KEYED", "CALLER_KEYED", "INSTANCE_BOUND", "CREDENTIAL_KEYED", "DEFERRED"] as const;
export type OrgStatus = (typeof ORG_STATUSES)[number];
export const POLICY_VERSION_VALUES = ["IN_KEY", "TTL_BOUNDED", "NOT_APPLICABLE", "NOT_IN_KEY"] as const;
export const ENV_VALUES = ["IN_KEY", "PROCESS_LOCAL", "NOT_APPLICABLE"] as const;

/** Et bevismønster: regulært uttrykk som må finnes i `file` (utelatt = filen til selve cachen). */
export interface EvidenceItem {
  file?: string;
  pattern: string;
}

export interface OrgCacheEntry {
  id: string;
  key: string;
  data_class: string;
  policy_version: string;
  env: string;
  action: string;
  status: OrgStatus;
  scoped_key_fn?: string;
  scope_regex?: string;
  evidence?: EvidenceItem[];
  delegates_to?: string;
  reason?: string;
  followup?: string;
  test?: string;
}
export interface GlobalCacheGroup {
  reason_code: string;
  justification: string;
  stores: Array<{ id: string; key: string }>;
}
export interface CacheRegister {
  schema: string;
  wp: string;
  org_dependent: OrgCacheEntry[];
  global: GlobalCacheGroup[];
}

export const CACHE_REGISTER_PATH = "config/security/cache-register.json";
/** Nøkkeluttrykk som nevner tenant/org/person/økt/identitet: en `global`-cache med slike nøkler er feilklassifisert (en rå økt-id er en unik id, ikke en org-dimensjon). */
export const TENANT_WORDS = /tenant|org_?id|orgId|\borg\b|person|identity|session(?!_?[Ii]d)/i;

export function loadCacheRegister(): CacheRegister {
  return JSON.parse(readFileSync(join(ROOT, CACHE_REGISTER_PATH), "utf8")) as CacheRegister;
}

function fileText(file: string): string {
  return existsSync(join(ROOT, file)) ? readFileSync(join(ROOT, file), "utf8") : "";
}
const fileOf = (id: string): string => id.split("::")[0] as string;

function compile(pattern: string | undefined, label: string, problems: string[]): RegExp | undefined {
  if (typeof pattern !== "string" || pattern.length === 0) return undefined;
  try {
    return new RegExp(pattern);
  } catch {
    problems.push(`${label}: ugyldig regulært uttrykk`);
    return undefined;
  }
}

/** Hvert bevismønster må finnes i sin fil (utelatt fil = cachens egen fil); en manglende fil eller et ugyldig uttrykk er et brudd. */
function checkEvidence(entry: OrgCacheEntry, rule: string, problems: string[], read: (file: string) => string): void {
  for (const item of entry.evidence ?? []) {
    const file = item.file ?? fileOf(entry.id);
    const regex = compile(item.pattern, `${rule}: ${entry.id}`, problems);
    if (regex === undefined) continue;
    const body = read(file);
    if (body.length === 0) problems.push(`${rule}: ${entry.id}: bevisfilen ${file} finnes ikke`);
    else if (!regex.test(body)) problems.push(`${rule}: ${entry.id}: bevismønsteret ${item.pattern} finnes ikke i ${file}`);
  }
}

/**
 * Alle brudd (tom liste = grønt). Regler:
 *  K1 skjema, felter og kodeverdier; K2 unike id-er; K3 hver skannet lagring er registrert NØYAKTIG én gang og hver registrert rad finnes i kilden;
 *  K4 global: kode fra listen og begrunnelse; K5 global med en nøkkel som nevner tenant/org/person/økt er feilklassifisert;
 *  K6 HELPER bruker hjelperen (og har en test som nevner cachen); K7 SCOPED_KEY_FN kaller nøkkelfunksjonen; K8 SCOPE_KEYED/CREDENTIAL_KEYED: hver skrivenøkkel treffer `scope_regex` og bevisene finnes;
 *  K9 DEFERRED har grunn og oppfølging; K10 org-avhengige rader har dataklasse, policy-versjon, miljø og tiltak; K11 CALLER_KEYED/INSTANCE_BOUND har begrunnelse og bevis som finnes i kilden.
 */
export function checkCacheRegister(
  register: CacheRegister,
  stores: readonly CacheStore[],
  options: { skipTestFileChecks?: boolean; /** Erstatter filteksten fra disk (selvtester mater muterte kilder). */ files?: Readonly<Record<string, string>> } = {}
): string[] {
  const problems: string[] = [];
  const read = (file: string): string => options.files?.[file] ?? fileText(file);
  if (register.schema !== "jarvis.cache-register/1") problems.push("K1: ukjent skjema");
  const byId = new Map(stores.map((s) => [s.id, s]));
  const registered = new Map<string, string>();
  const claim = (id: string, by: string): void => {
    const previous = registered.get(id);
    if (previous !== undefined) problems.push(`K2: ${id} er registrert to ganger (${previous} og ${by})`);
    registered.set(id, by);
  };

  for (const entry of register.org_dependent) {
    claim(entry.id, "org_dependent");
    if (!(ORG_STATUSES as readonly string[]).includes(entry.status)) problems.push(`K1: ${entry.id}: ugyldig status ${String(entry.status)}`);
    for (const field of ["key", "data_class", "action"] as const) {
      if (typeof entry[field] !== "string" || entry[field].trim().length < 3) problems.push(`K10: ${entry.id}: mangler ${field}`);
    }
    if (!(POLICY_VERSION_VALUES as readonly string[]).includes(entry.policy_version)) problems.push(`K10: ${entry.id}: ugyldig policy_version ${String(entry.policy_version)}`);
    if (!(ENV_VALUES as readonly string[]).includes(entry.env)) problems.push(`K10: ${entry.id}: ugyldig env ${String(entry.env)}`);
    const store = byId.get(entry.id);
    const text = read(fileOf(entry.id));
    if (entry.status === "HELPER") {
      if (!(/tenantCacheKey\(/.test(text) || /new TenantScopedCache\b/.test(text))) problems.push(`K6: ${entry.id}: filen bruker verken tenantCacheKey( eller TenantScopedCache`);
      if (entry.policy_version !== "IN_KEY" || entry.env !== "IN_KEY") problems.push(`K6: ${entry.id}: HELPER skal ha policy_version og env i nøkkelen`);
      if (typeof entry.test !== "string" || entry.test.length === 0) problems.push(`K6: ${entry.id}: HELPER mangler test`);
      else if (!options.skipTestFileChecks) {
        const testText = read(entry.test);
        const name = entry.id.split("::")[1]?.split(".")[0] ?? "";
        if (testText.length === 0) problems.push(`K6: ${entry.id}: testfilen ${entry.test} finnes ikke`);
        else if (!testText.includes(name)) problems.push(`K6: ${entry.id}: testfilen ${entry.test} nevner ikke ${name}`);
      }
    } else if (entry.status === "SCOPED_KEY_FN") {
      if (typeof entry.scoped_key_fn !== "string" || !new RegExp(`(?<!function )\\b${entry.scoped_key_fn}\\(`).test(text)) problems.push(`K7: ${entry.id}: nøkkelfunksjonen ${String(entry.scoped_key_fn)}( kalles ikke i filen`);
    } else if (entry.status === "SCOPE_KEYED" || entry.status === "CREDENTIAL_KEYED") {
      const regex = compile(entry.scope_regex, `K8: ${entry.id}`, problems);
      if (regex === undefined && entry.delegates_to === undefined) problems.push(`K8: ${entry.id}: mangler scope_regex`);
      checkEvidence(entry, "K8", problems, read);
      if (entry.delegates_to !== undefined) {
        const delegate = register.org_dependent.find((e) => e.id === entry.delegates_to);
        if (delegate === undefined || delegate.status !== entry.status) problems.push(`K8: ${entry.id}: delegaten ${entry.delegates_to} finnes ikke i registeret med samme status`);
      } else if (store !== undefined && regex !== undefined) {
        if (store.writes.length === 0) problems.push(`K8: ${entry.id}: ingen skriving funnet, så nøkkelen kan ikke kontrolleres`);
        for (const write of store.writes) if (!regex.test(write)) problems.push(`K8: ${entry.id}: skrivenøkkelen «${write.replace(/\s+/g, " ").slice(0, 80)}» treffer ikke ${String(entry.scope_regex)}`);
      }
    } else if (entry.status === "CALLER_KEYED" || entry.status === "INSTANCE_BOUND") {
      if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) problems.push(`K11: ${entry.id}: ${entry.status} uten begrunnelse`);
      if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) problems.push(`K11: ${entry.id}: ${entry.status} krever minst ett bevismønster`);
      checkEvidence(entry, "K11", problems, read);
    } else if (entry.status === "DEFERRED") {
      if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) problems.push(`K9: ${entry.id}: DEFERRED uten grunn`);
      if (typeof entry.followup !== "string" || entry.followup.trim().length < 10) problems.push(`K9: ${entry.id}: DEFERRED uten oppfølging`);
    }
  }

  for (const group of register.global) {
    if (!(ALLOWED_GLOBAL_CODES as readonly string[]).includes(group.reason_code)) problems.push(`K4: global gruppe: ukjent reason_code ${String(group.reason_code)}`);
    if (typeof group.justification !== "string" || group.justification.trim().length < 20) problems.push(`K4: global gruppe ${group.reason_code}: mangler begrunnelse`);
    for (const item of group.stores) {
      claim(item.id, `global:${group.reason_code}`);
      if (typeof item.key !== "string" || item.key.trim().length === 0) problems.push(`K4: ${item.id}: mangler nøkkelbeskrivelse`);
      const store = byId.get(item.id);
      if (store !== undefined && !KEY_IS_OBJECT_CODES.includes(group.reason_code)) {
        for (const write of store.writes) {
          if (TENANT_WORDS.test(write)) problems.push(`K5: ${item.id} er registrert som global, men en skrivenøkkel nevner tenant/org/person/økt: «${write.replace(/\s+/g, " ").slice(0, 80)}»`);
        }
      }
    }
  }

  for (const store of stores) {
    if (!registered.has(store.id)) problems.push(`K3: NY/uregistrert cache ${store.file}:${store.line} ${store.owner}.${store.name} [${store.kind}] (før den inn i cache-registeret: org-avhengig med nøkkelhjelper, eller global med begrunnelse)`);
  }
  for (const [id, by] of registered) {
    if (!byId.has(id)) problems.push(`K3: ${by} peker på ${id} som ikke finnes i kilden (slettet eller omdøpt)`);
  }
  return problems;
}
