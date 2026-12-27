import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reglene for flaggregisteret `config/system/gates.json` (ren logikk, testet av flags.guard.test.ts). Listen over hva som er et flagg utledes fra KODEN, ikke fra registeret:
 * registrene i produksjonskoden (vernebrytere, modusrader, step-up-bundne flagg, flaggkart), navnemønsteret `_ENABLED`/`_MODE` og lesesteder i kilden som sammenligner med en bryterverdi.
 * Utledningen ser ikke alle flagg, så det registeret fører som konfigurasjon og infrastruktur er i tillegg pinnet (`test/fixtures/non-flag-names.json`).
 */
export interface GateFlag {
  readonly services: readonly string[];
  readonly off: string;
  readonly full?: string;
  readonly waiver?: string;
  readonly note?: string;
  readonly requires?: readonly string[];
}

export interface GateConnector {
  readonly vars: readonly string[];
  readonly fake?: string;
  readonly runtime?: string;
  readonly waiver?: string;
}

export interface GatesFile {
  readonly schema: number;
  readonly description: string;
  readonly flags: Readonly<Record<string, GateFlag>>;
  readonly connectors: Readonly<Record<string, GateConnector>>;
  /** Navn koden viser som bryter, men som bevisst føres som konfigurasjon eller infrastruktur, med grunn. */
  readonly notAFlag: Readonly<Record<string, string>>;
  readonly config: readonly string[];
  readonly infra: readonly string[];
  readonly reserved: readonly string[];
}

export interface GateInput {
  readonly gates: GatesFile;
  /** ALLE tjenester i service-env.mjs (også voice og browser). */
  readonly serviceEnv: Readonly<Record<string, readonly string[]>>;
  readonly vendorIds: readonly string[];
  /** Navn produksjonskodens egne registre lister som brytere (vernebrytere og modusrader). */
  readonly registrySwitches: readonly string[];
  /** Flaggene som er bundet til step-up-kanalbindingen (virker ikke uten `enforce`). */
  readonly stepUpFlags: readonly string[];
  /** Lesesteder i kilden per variabelnavn (uten kommentarlinjer). */
  readonly readSites: ReadonlyMap<string, readonly string[]>;
  /** `full`-profilen: seksjon (`all`, `api`, `worker`, `migrate`) til nøkkel/verdi. */
  readonly full: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Pinnen: de eneste navnene registeret får føre som konfigurasjon eller infrastruktur. */
  readonly pinned: { readonly config: readonly string[]; readonly infra: readonly string[] };
}

/** Tjenestene harnessen kan starte og som profilen derfor må gi flaggene til. */
export const BOOTABLE_SERVICES = ["api", "worker", "migrate"] as const;
export const STEPUP_ENFORCE = "JARVIS_STEPUP_CHANNEL_BINDING=enforce";

const SWITCH_SITE = /(?:===|!==|==|!=)\s*"(?:on|off|true|false|enforce|observe|active|shadow|apply|report)"|(?:flagOn|personalFlagOn|onFlag|isFlagOn|envFlag|flagEnabled)\s*\(|_FLAG(?:_NAME)?\s*=\s*"[A-Z]/;
const SWITCH_NAME = /(?:_ENABLED|_MODE)$/;

/** Flaggnavn slik koden viser dem. */
export function codeDerivedFlags(input: Pick<GateInput, "serviceEnv" | "registrySwitches" | "stepUpFlags" | "readSites">): Set<string> {
  const known = new Set(Object.values(input.serviceEnv).flat());
  const flags = new Set<string>([...input.registrySwitches, ...input.stepUpFlags].filter((name) => known.has(name)));
  for (const name of known) {
    if (SWITCH_NAME.test(name)) flags.add(name);
    if ((input.readSites.get(name) ?? []).some((line) => SWITCH_SITE.test(line))) flags.add(name);
  }
  return flags;
}

/** Lesesteder for hvert navn i `names` under `apps/*`, `modules/*` og `packages/*` sine `src`-kataloger (testfiler og kommentarlinjer holdes utenfor). */
export function collectReadSites(root: string, names: ReadonlySet<string>): Map<string, string[]> {
  const sites = new Map<string, string[]>([...names].map((name) => [name, []]));
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "test") walk(path);
        continue;
      }
      if (!/\.(ts|tsx|mjs|js)$/.test(entry.name) || /\.(test|spec)\./.test(entry.name)) continue;
      for (const raw of readFileSync(path, "utf8").split("\n")) {
        const line = raw.trim();
        if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) continue;
        for (const match of new Set(line.match(/[A-Z][A-Z0-9_]+/g) ?? [])) sites.get(match)?.push(line.slice(0, 200));
      }
    }
  };
  for (const group of ["apps", "modules", "packages"]) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(root, group, entry.name, "src"));
    }
  }
  return sites;
}

/** Verdien profilen gir tjenesten for navnet (seksjonen vinner over `[all]`). */
export function profileValue(full: GateInput["full"], service: string, name: string): string | undefined {
  return full[service]?.[name] ?? full["all"]?.[name];
}

function requiresClosure(gates: GatesFile, name: string, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  if (seen.has(name)) return out;
  seen.add(name);
  for (const req of gates.flags[name]?.requires ?? []) {
    out.add(req);
    for (const deeper of requiresClosure(gates, req.split("=")[0] as string, seen)) out.add(deeper);
  }
  return out;
}

/**
 * Kjøretidsverdiene `full` får utenom profilfilen (per tjeneste): kun runtime-flagg, konfigurasjon, infrastruktur og fakede eller interne koblinger (aldri en waivet kobling eller et fast flagg,
 * som hører hjemme i profilen), og hvert runtime-flagg er satt for tjenesten som leser det.
 */
export function checkRuntimeEnv(gates: GatesFile, env: Readonly<Record<string, Readonly<Record<string, string>>>>): string[] {
  const problems: string[] = [];
  const connectorOf = new Map(Object.values(gates.connectors).flatMap((connector) => connector.vars.map((name) => [name, connector] as const)));
  for (const [service, values] of Object.entries(env)) {
    for (const name of Object.keys(values)) {
      const flag = gates.flags[name];
      const connector = connectorOf.get(name);
      if (flag !== undefined) {
        if (flag.full !== "runtime") problems.push(`runtime_env_sets_static_or_waived_flag:${service}:${name}`);
      } else if (connector !== undefined) {
        if (connector.waiver !== undefined) problems.push(`runtime_env_sets_waived_connector:${service}:${name}`);
      } else if (!gates.config.includes(name) && !gates.infra.includes(name)) problems.push(`runtime_env_unclassified:${service}:${name}`);
    }
  }
  for (const [name, flag] of Object.entries(gates.flags)) {
    if (flag.full !== "runtime") continue;
    for (const service of flag.services) if (env[service] !== undefined && env[service][name] === undefined) problems.push(`runtime_flag_not_set:${service}:${name}`);
  }
  return problems;
}

/** Alle brudd, som korte maskinlesbare strenger. Tom liste = registeret er komplett og stemmer. */
export function checkGates(input: GateInput): string[] {
  const { gates, serviceEnv, full } = input;
  const problems: string[] = [];
  const all = new Set(Object.values(serviceEnv).flat());
  const servicesOf = (name: string): string[] => Object.keys(serviceEnv).filter((service) => serviceEnv[service]?.includes(name)).sort();

  // 1. Hvert navn er klassifisert nøyaktig én gang, og ingen rad er foreldet.
  const categories = new Map<string, string[]>();
  const classify = (name: string, category: string): void => {
    categories.set(name, [...(categories.get(name) ?? []), category]);
  };
  for (const name of Object.keys(gates.flags)) classify(name, "flags");
  for (const [id, connector] of Object.entries(gates.connectors)) for (const name of connector.vars) classify(name, `connectors.${id}`);
  for (const name of gates.config) classify(name, "config");
  for (const name of gates.infra) classify(name, "infra");
  for (const name of gates.reserved) classify(name, "reserved");
  for (const name of all) if (!categories.has(name)) problems.push(`unclassified:${name}`);
  for (const [name, where] of categories) {
    if (where.length > 1) problems.push(`duplicate:${name}:${where.join("+")}`);
    if (!all.has(name)) problems.push(`stale:${name}`);
  }

  // 2. Flaggradene: riktige tjenester, og enten en verdi i `full` eller en begrunnet waiver.
  for (const [name, flag] of Object.entries(gates.flags)) {
    if ([...flag.services].sort().join(",") !== servicesOf(name).join(",")) problems.push(`services_mismatch:${name}:${servicesOf(name).join(",")}`);
    if (typeof flag.off !== "string") problems.push(`off_missing:${name}`);
    if ((flag.full === undefined) === (flag.waiver === undefined)) problems.push(`full_xor_waiver:${name}`);
    if (flag.waiver !== undefined && flag.waiver.trim().length < 20) problems.push(`waiver_reason_too_short:${name}`);
    if (flag.full !== undefined && flag.full === flag.off) problems.push(`full_equals_off:${name}`);
  }

  // 3. Flagg slik koden viser dem skal ikke kunne gjemmes som konfigurasjon.
  const derived = codeDerivedFlags(input);
  for (const name of derived) {
    const where = categories.get(name);
    if (where === undefined || where.includes("flags")) continue;
    if (gates.notAFlag[name] === undefined) problems.push(`flag_classified_as_${where[0]}:${name}`);
  }
  for (const [name, reason] of Object.entries(gates.notAFlag)) {
    if (reason.trim().length < 20) problems.push(`override_reason_too_short:${name}`);
    if (!derived.has(name) || !(gates.config.includes(name) || gates.infra.includes(name))) problems.push(`override_stale:${name}`);
  }

  // Et nytt navn som føres som konfigurasjon eller infrastruktur (også et flagg utledningen ikke ser) krever at pinnen endres med vilje.
  for (const kind of ["config", "infra"] as const) {
    const pinned = new Set(input.pinned[kind]);
    const listed = new Set(gates[kind]);
    for (const name of listed) if (!pinned.has(name)) problems.push(`${kind}_not_pinned:${name}`);
    for (const name of pinned) if (!listed.has(name)) problems.push(`${kind}_pin_stale:${name}`);
  }

  // 4. Profilen `full` gir hvert statisk flagg sin verdi til hver tjeneste som leser det, og setter ingen flagg registeret ikke forventer der.
  for (const [name, flag] of Object.entries(gates.flags)) {
    if (flag.full === undefined || flag.full === "runtime") continue;
    for (const service of BOOTABLE_SERVICES) {
      if (!flag.services.includes(service)) continue;
      if (profileValue(full, service, name) !== flag.full) problems.push(`full_env_missing:${name}:${service}:${flag.full}`);
    }
  }
  for (const [section, values] of Object.entries(full)) {
    for (const [name, value] of Object.entries(values)) {
      const flag = gates.flags[name];
      if (flag === undefined) {
        const where = categories.get(name)?.[0];
        if (where !== "config" && where !== "infra") problems.push(`full_env_not_config:${section}:${name}`);
      } else if (flag.full === undefined || flag.full === "runtime") problems.push(`full_env_sets_waived_or_runtime:${section}:${name}`);
      else if (flag.full !== value) problems.push(`full_env_value_differs:${section}:${name}`);
    }
  }

  // 5. Rekkefølgeavhengigheter: `NAVN=verdi` må holde i full; bare `NAVN` må være et kjent navn (flyten gir verdien ved kjøring).
  for (const [name, flag] of Object.entries(gates.flags)) {
    if (flag.full === undefined) continue;
    for (const req of flag.requires ?? []) {
      const [other, value] = req.split("=") as [string, string | undefined];
      if (!all.has(other)) problems.push(`requires_unknown:${name}:${req}`);
      else if (value !== undefined && gates.flags[other]?.full !== value && profileValue(full, flag.services[0] as string, other) !== value) problems.push(`requires_unmet:${name}:${req}`);
    }
  }
  for (const name of input.stepUpFlags) {
    const flag = gates.flags[name];
    if (flag?.full !== undefined && !requiresClosure(gates, name).has(STEPUP_ENFORCE)) problems.push(`stepup_requirement_missing:${name}`);
  }

  // 6. Connectorer: enten en fake som finnes, en intern kjøretidsverdi eller en begrunnet waiver.
  for (const [id, connector] of Object.entries(gates.connectors)) {
    const kinds = [connector.fake, connector.runtime, connector.waiver].filter((kind) => kind !== undefined);
    if (kinds.length !== 1) problems.push(`connector_needs_exactly_one_kind:${id}`);
    if (connector.fake !== undefined && !input.vendorIds.includes(connector.fake)) problems.push(`connector_unknown_fake:${id}:${connector.fake}`);
    for (const reason of [connector.runtime, connector.waiver]) if (reason !== undefined && reason.trim().length < 20) problems.push(`connector_reason_too_short:${id}`);
  }

  // 7. Reservert betyr at ingen kode leser navnet; alt annet skal ha et lesested.
  for (const name of all) {
    const read = (input.readSites.get(name) ?? []).length > 0;
    if (gates.reserved.includes(name) && read) problems.push(`reserved_is_read:${name}`);
    if (!gates.reserved.includes(name) && !read) problems.push(`not_read_by_any_source:${name}`);
  }
  return problems;
}
