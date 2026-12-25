// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  PLATFORM_CATEGORIES, PLATFORM_ENVIRONMENTS, PLATFORM_ROTATION_REASONS, PLATFORM_SEED_OWNER_CHECKLIST, PLATFORM_STATUSES, PlatformRegistryError, RETIRE_REASONS, applyPlatformSeed, assessRotation, planPlatformSeed,
  redactForLog, registrationDifferences, registrationFromEntry, validateRegistration,
  type MetadataField, type MetadataPatch, type PlatformActorInput, type PlatformEnvironment, type PlatformSecretEntry, type RegistryFilter, type RetireReason
} from "@jarvis/core";
import type { EnvLike } from "./platform-vault-wiring.ts";
import type { PlatformRuntime, PlatformRuntimeResult } from "./platform-secrets-runtime.ts";

/**
 * WP-MC5a (K3/K5/K7/K9): plattform-CLI-ens LOGIKK, skilt fra prosess-inngangen (`platform-secrets-main.ts`) slik at den kan testes uten å starte en prosess. Autoriteten er den samme som for `provision-business-tenant`
 * (D-131): en EKSPLISITT eier-handling på eierens egen maskin, kjørt i `migrate`-tjenesten via `ops/nas/platform-secrets.sh` - ikke en nettverksrute, ikke en agentflate, ingenting kjører automatisk.
 *
 * ALDRI en verdi: CLI-en har INGEN kommando som leser, skriver, sletter eller viser en hemmelighetsverdi (verdiflytting er eierens handling i Infisical, `BLOCKED_EXTERNAL`; sletting/rotasjon er `DEFERRED` til MC9).
 * `mark-migrated` for en vault-oppføring bekrefter KUN at verdien finnes (metadata) før rotasjonsgrunnlaget settes. Skrivende kommandoer som oppretter/endrer/avvikler er TØRRKJØRING uten `--confirm <id>`
 * (seed: `--confirm <miljø>`); fakta-registreringer (mark-migrated, mark-rotated, confirm-legacy-removed, require-rotation, sync-rotation) er revidert metadata og krever ingen ekstra bekreftelse.
 * Alt revideres med aktør (eieren), kilde `platform_cli`, `task_id` = `platform_cli:<kommando>` og en egen `session_id` per kjøring (regel 4).
 *
 * Exit-koder: 0 ok, 2 feil bruk, 3 avvist av registeret (validering/konflikt/ugyldig tilstand), 4 utilgjengelig (database/hvelv), 5 DORMANT eller feilkonfigurert (bryter av / manglende nøkler).
 */
export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CliDeps {
  env: EnvLike;
  open(env: EnvLike): Promise<PlatformRuntimeResult>;
  now(): Date;
  sessionId(): string;
}

export const EXIT = { ok: 0, usage: 2, refused: 3, unavailable: 4, dormant: 5 } as const;

export class PlatformCliUsageError extends Error {}

type FlagKind = "value" | "boolean";
interface Parsed { positional: string[]; flags: Map<string, string | true> }
interface Ctx {
  rt: PlatformRuntime;
  io: CliIo;
  deps: CliDeps;
  parsed: Parsed;
  command: string;
  actor(): PlatformActorInput;
}
interface CommandSpec {
  positional: number;
  flags: Record<string, FlagKind>;
  run(c: Ctx): Promise<number>;
}

const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const PERSON_ID = /^[A-Za-z0-9_.-]{1,80}$/;

const flag = (c: Parsed | Ctx, name: string): string | undefined => {
  const v = ("parsed" in c ? c.parsed : c).flags.get(name);
  return typeof v === "string" ? v : undefined;
};
const has = (c: Ctx, name: string): boolean => c.parsed.flags.has(name);
const need = (c: Ctx, name: string): string => {
  const v = flag(c, name);
  if (v === undefined) throw new PlatformCliUsageError(`--${name} mangler`);
  return v;
};
function pick<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) throw new PlatformCliUsageError(`--${name} må være en av: ${allowed.join(", ")}`);
  return value as T;
}
function parseDate(name: string, value: string): Date {
  const d = new Date(value);
  if (!ISO.test(value) || Number.isNaN(d.getTime())) throw new PlatformCliUsageError(`--${name} må være en ISO-dato (f.eks. 2026-12-01 eller 2026-12-01T10:00:00Z)`);
  return d;
}
function parseInteger(name: string, value: string, min: number, max: number): number {
  if (!/^\d{1,6}$/.test(value) || Number(value) < min || Number(value) > max) throw new PlatformCliUsageError(`--${name} må være et heltall mellom ${min} og ${max}`);
  return Number(value);
}
const isoDay = (d: Date | null): string => (d === null ? "-" : d.toISOString().slice(0, 10));

function parseArgs(args: readonly string[], spec: CommandSpec): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
    const kind = spec.flags[name];
    if (kind === undefined) throw new PlatformCliUsageError(`ukjent flagg --${name} (gyldige: ${Object.keys(spec.flags).map((f) => `--${f}`).join(", ") || "ingen"})`);
    if (flags.has(name)) throw new PlatformCliUsageError(`--${name} er oppgitt flere ganger`);
    if (kind === "boolean") {
      flags.set(name, true);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) throw new PlatformCliUsageError(`--${name} mangler verdi`);
    flags.set(name, value);
    i += 1;
  }
  if (positional.length !== spec.positional) throw new PlatformCliUsageError(spec.positional === 0 ? `uventet argument «${positional[0]}»` : `forventet ${spec.positional} argument (id), fikk ${positional.length}`);
  return { positional, flags };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ utskrift

function describeEntry(io: CliIo, e: PlatformSecretEntry, policy: Parameters<typeof assessRotation>[2], now: Date): void {
  const a = assessRotation(e, now, policy);
  io.out(`${e.platform_secret_id}  (versjon ${e.version})`);
  io.out(`  miljø/kategori:   ${e.environment} / ${e.category}`);
  io.out(`  navn:             ${e.display_name}`);
  io.out(`  formål:           ${e.purpose}`);
  io.out(`  eier-rolle:       ${e.owner_role}`);
  io.out(`  lagring:          ${e.storage}${e.vault_path === null ? "" : ` (${e.vault_path} / ${e.vault_key})`}`);
  io.out(`  gammel kopi:      ${e.legacy_ref === null ? "ingen" : `${e.legacy_ref}${e.legacy_removed_at === null ? " (IKKE bekreftet fjernet)" : ` (fjernet ${isoDay(e.legacy_removed_at)})`}`}`);
  io.out(`  tillatte tjenester: ${e.allowed_services.join(", ")}`);
  io.out(`  risikoklasse:     ${e.risk_class}, rotasjon ${e.rotation_policy}${e.max_age_days_override === null ? "" : ` (maks ${e.max_age_days_override} d)`}, break-glass ${e.break_glass_policy}`);
  io.out(`  status:           ${e.status}${e.rotation_due_reason === null ? "" : ` (${e.rotation_due_reason})`}`);
  // A-L8: en oppføring uten kalenderfrist (special og ikke-kalenderpolicy) sier det eksplisitt; en kalenderfri A-D-oppføring skal ikke se ut som om fristen bare mangler.
  io.out(`  sist rotert:      ${isoDay(e.last_rotated_at)}${a.due_at === null ? (a.basis === "none" ? ", ingen kalenderfrist" : "") : `, frist ${isoDay(a.due_at)}`}${a.due ? `, FORFALT (${a.reason})` : ""}`);
  io.out(`  sist brukt:       ${isoDay(e.last_used_at)}${e.last_used_by_service === null ? "" : ` av ${e.last_used_by_service}`}`);
}

function registryFailure(io: CliIo, err: unknown): number {
  if (err instanceof PlatformRegistryError) {
    io.err(`avvist: ${err.message}`);
    return err.code.startsWith("db_error") ? EXIT.unavailable : EXIT.refused;
  }
  // Aldri feilmeldingen fra en ukjent feil (en pg-/nettverksfeil kan bære tilkoblingsdetaljer): kun navnet.
  io.err(`intern feil: ${err instanceof Error ? err.name : "ukjent"}`);
  return EXIT.unavailable;
}

function needVault(c: Ctx): boolean {
  if (c.rt.vault !== null) return true;
  c.io.err(`hvelvet (platform-vault) er ikke konfigurert: ${c.rt.vaultProblems.join(", ")}`);
  return false;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ kommandoer

const COMMON_REGISTER_FLAGS: Record<string, FlagKind> = {
  category: "value", "display-name": "value", purpose: "value", "owner-role": "value", storage: "value", "vault-path": "value", "vault-key": "value", "legacy-ref": "value", services: "value",
  "risk-class": "value", "rotation-policy": "value", "break-glass": "value", "max-age-days": "value"
};

const PATCH_FLAGS: Record<string, MetadataField> = {
  category: "category", "display-name": "display_name", purpose: "purpose", "owner-role": "owner_role", storage: "storage", "vault-path": "vault_path", "vault-key": "vault_key", "legacy-ref": "legacy_ref",
  services: "allowed_services", "risk-class": "risk_class", "rotation-policy": "rotation_policy", "break-glass": "break_glass_policy", "max-age-days": "max_age_days_override"
};

function patchValue(field: MetadataField, raw: string): unknown {
  if (field === "allowed_services") return raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (field === "max_age_days_override") return parseInteger("max-age-days", raw, 1, 365);
  return raw;
}

const COMMANDS: Record<string, CommandSpec> = {
  status: {
    positional: 0, flags: {},
    async run(c) {
      const entries = await c.rt.registry.list();
      const count = (s: string): number => entries.filter((e) => e.status === s).length;
      const who = (await c.rt.pool.query("SELECT current_user AS u")).rows[0] as { u: string };
      const stale = await c.rt.registry.listStale();
      c.io.out("Plattformregister (kun metadata; ingen verdi finnes i databasen):");
      c.io.out(`  database:   tilkoblet som ${who.u} (medlem av jarvis_platform, ikke jarvis_app)`);
      c.io.out(`  oppføringer: ${entries.length} (aktive ${count("active")}, ikke flyttet ${count("not_migrated")}, rotasjon forfalt ${count("rotation_due")}, avviklet ${count("retired")})`);
      c.io.out(`  stale-funn: ${stale.length}`);
      c.io.out(c.rt.vault === null ? `  hvelv:      IKKE konfigurert (${c.rt.vaultProblems.join(", ")})` : `  hvelv:      konfigurert for miljø ${c.rt.vault.environment} (kjør verify-vault for å teste; ingenting er kontaktet)`);
      return EXIT.ok;
    }
  },

  "verify-vault": {
    positional: 0, flags: {},
    async run(c) {
      if (!needVault(c) || c.rt.provider === null) return EXIT.dormant;
      const r = await c.rt.provider.check();
      if (r.status === "ok") {
        c.io.out(`hvelvet svarer: identitet, prosjekt og miljø (${c.rt.provider.environment}) er gyldige og listing av roten er tillatt. Ingen verdi er lest.`);
        return EXIT.ok;
      }
      c.io.err(`hvelvet er utilgjengelig: ${r.reason}`);
      return EXIT.unavailable;
    }
  },

  reconcile: {
    positional: 0, flags: { json: "boolean" },
    async run(c) {
      if (!needVault(c) || c.rt.vault === null) return EXIT.dormant;
      const r = await c.rt.vault.reconcile();
      if (r.status !== "ok") {
        c.io.err(`avstemming mislyktes: ${r.reason}`);
        return EXIT.unavailable;
      }
      const rep = r.report;
      if (has(c, "json")) {
        c.io.out(JSON.stringify(rep, null, 2));
        return EXIT.ok;
      }
      c.io.out(`Avstemming mot platform-vault (miljø ${rep.environment}): ${rep.checked} oppføringer sjekket. Ingen verdi er lest.`);
      const list = (title: string, items: readonly string[]): void => { c.io.out(`  ${title}: ${items.length === 0 ? "ingen" : items.join(", ")}`); };
      list("mangler i hvelvet (drift)", rep.missing_in_vault);
      list("i hvelvet men ikke bekreftet (kjør mark-migrated)", rep.not_migrated_but_present);
      list("ukjent (hvelvet kunne ikke spørres)", rep.unknown_presence);
      list("skygge-hemmeligheter (i hvelvet, ikke i registeret)", rep.orphans_in_vault.map((o) => `${o.path === "/" ? "" : o.path}/${o.key}`));
      list("mapper som ikke lot seg liste (orphan-sjekken er ufullstendig)", rep.inventory_unavailable_paths);
      if (rep.inventory_skipped > 0) c.io.out(`  elementer som ikke lot seg gjengi eller avkortet: ${rep.inventory_skipped} (orphan-sjekken er ufullstendig)`);
      return EXIT.ok;
    }
  },

  seed: {
    positional: 0, flags: { environment: "value", confirm: "value" },
    async run(c) {
      const environment = pick("environment", need(c, "environment"), PLATFORM_ENVIRONMENTS) as PlatformEnvironment;
      const confirm = flag(c, "confirm");
      if (confirm !== undefined && confirm !== environment) throw new PlatformCliUsageError(`--confirm må være NØYAKTIG miljøet planen viste (${environment})`);
      const plan = await planPlatformSeed(c.rt.registry, environment);
      c.io.out(`Seed av plattformmetadata for miljø ${environment}: ${plan.counts.create} nye, ${plan.counts.unchanged} uendret, ${plan.counts.conflict} i konflikt, ${plan.counts.retired} avviklet. Ingen verdi berøres; alt starter som not_migrated.`);
      for (const e of plan.entries) if (e.action !== "unchanged") c.io.out(`  ${e.action === "create" ? "opprettes" : e.action === "retired" ? "AVVIKLET (registreres ikke paa nytt med samme id)" : "KONFLIKT"}: ${e.platform_secret_id}${e.fields === undefined ? "" : ` (felt: ${e.fields.join(", ")})`}`);
      if (confirm === undefined) {
        c.io.out(`Tørrkjøring: ingenting er skrevet. Kjør igjen med --confirm ${environment} for å registrere.`);
        return EXIT.ok;
      }
      const r = await applyPlatformSeed(c.rt.registry, environment, c.actor());
      c.io.out(`Registrert: ${r.created.length} opprettet, ${r.unchanged.length} fantes fra før (uendret), ${r.conflicts.length} konflikt (aldri overskrevet), ${r.rejected.length} avvist.`);
      for (const x of r.conflicts) c.io.out(`  konflikt: ${x.platform_secret_id} (felt: ${x.fields.join(", ")}) - bruk update for å endre en eksisterende oppføring`);
      for (const x of r.rejected) c.io.out(`  avvist: ${x.platform_secret_id} (${x.code})`);
      c.io.out("");
      c.io.out("Dette må DU gjøre etterpå (ingenting av det skjer automatisk; verdiflyttingen er din handling):");
      for (const s of PLATFORM_SEED_OWNER_CHECKLIST) c.io.out(`  ${s.id}. ${s.title} - ${s.detail}`);
      return r.conflicts.length > 0 || r.rejected.length > 0 ? EXIT.refused : EXIT.ok;
    }
  },

  list: {
    positional: 0, flags: { environment: "value", status: "value", category: "value", json: "boolean" },
    async run(c) {
      const filter: RegistryFilter = {};
      const env = flag(c, "environment");
      const status = flag(c, "status");
      const category = flag(c, "category");
      if (env !== undefined) filter.environment = pick("environment", env, PLATFORM_ENVIRONMENTS);
      if (status !== undefined) filter.status = pick("status", status, PLATFORM_STATUSES);
      if (category !== undefined) filter.category = pick("category", category, PLATFORM_CATEGORIES);
      const [entries, policy] = await Promise.all([c.rt.registry.list(filter), c.rt.registry.getRotationPolicy()]);
      if (has(c, "json")) {
        c.io.out(JSON.stringify(entries.map((e) => ({ ...registrationFromEntry(e), status: e.status, version: e.version, last_rotated_at: e.last_rotated_at, last_used_at: e.last_used_at, legacy_removed_at: e.legacy_removed_at })), null, 2));
        return EXIT.ok;
      }
      c.io.out(`${entries.length} oppføringer (kun metadata):`);
      const now = c.deps.now();
      for (const e of entries) {
        const a = assessRotation(e, now, policy);
        c.io.out(`  ${e.platform_secret_id} | ${e.status} | ${e.risk_class} | ${e.storage} | rotasjon ${e.rotation_policy} | sist rotert ${isoDay(e.last_rotated_at)} | ${a.due ? `FORFALT (${a.reason})` : a.due_at === null ? "ingen kalenderfrist" : `frist ${isoDay(a.due_at)}`}`);
      }
      return EXIT.ok;
    }
  },

  show: {
    positional: 1, flags: { json: "boolean" },
    async run(c) {
      const id = c.parsed.positional[0] as string;
      const entry = await c.rt.registry.get(id);
      if (entry === null) {
        c.io.err(`finnes ikke: ${redactForLog(id, 80)}`);
        return EXIT.refused;
      }
      const [policy, trail] = await Promise.all([c.rt.registry.getRotationPolicy(), c.rt.registry.auditTrail(id, 10)]);
      if (has(c, "json")) {
        c.io.out(JSON.stringify({ entry, audit: trail }, null, 2));
        return EXIT.ok;
      }
      describeEntry(c.io, entry, policy, c.deps.now());
      c.io.out("  siste revisjonsrader:");
      for (const r of trail) c.io.out(`    ${r.at.toISOString()} ${r.event_type}${r.reason_code === null ? "" : ` (${r.reason_code})`} av ${r.actor_kind}:${r.actor_id}${r.service === null ? "" : ` for ${r.service}`}`);
      return EXIT.ok;
    }
  },

  audit: {
    positional: 1, flags: { limit: "value" },
    async run(c) {
      const limit = flag(c, "limit") === undefined ? 50 : parseInteger("limit", flag(c, "limit") as string, 1, 1000);
      const trail = await c.rt.registry.auditTrail(c.parsed.positional[0] as string, limit);
      c.io.out(`${trail.length} revisjonsrader (nyeste først; aldri verdier):`);
      for (const r of trail) {
        c.io.out(`  ${r.at.toISOString()} | ${r.event_type} | ${r.from_status ?? "-"} -> ${r.to_status ?? "-"} | ${r.reason_code ?? "-"} | felt ${r.changed_fields.join(",") || "-"} | v${r.registry_version ?? "-"} | ${r.actor_kind}:${r.actor_id} (${r.source}) | task ${r.task_id ?? "-"} | session ${r.session_id ?? "-"}`);
      }
      return EXIT.ok;
    }
  },

  stale: {
    positional: 0, flags: { json: "boolean" },
    async run(c) {
      const report = await c.rt.registry.staleReport(); // sanert, versjonert (platform-stale-report/v1): kontrakten mot EV-17
      if (has(c, "json")) {
        c.io.out(JSON.stringify(report, null, 2));
        return EXIT.ok;
      }
      c.io.out(`Stale-/forfallsrapport ${report.generated_at}: ${report.counts.stale} av ${report.counts.total} oppføringer har funn (aktive ${report.counts.active}, ikke flyttet ${report.counts.not_migrated}, forfalt ${report.counts.rotation_due}).`);
      for (const f of report.findings) c.io.out(`  [${f.severity}] ${f.platform_secret_id} (klasse ${f.risk_class}): ${f.kind}, ${f.days} dager`);
      c.io.out("Maskinlesbar rapport (til EV-17 når koblingen finnes): kjør stale --json.");
      return EXIT.ok;
    }
  },

  ev17: {
    positional: 0, flags: {},
    async run(c) {
      // Filkontrakten mot EV-17 (platform-ev17-states/v1): alltid JSON, kun referanse + utløp per levende oppføring. Selve koblingen i api er DEFERRED (se runbooken).
      c.io.out(JSON.stringify(await c.rt.registry.ev17Export(), null, 2));
      return EXIT.ok;
    }
  },

  "sync-rotation": {
    positional: 0, flags: {},
    async run(c) {
      const changed = await c.rt.registry.syncRotationStatus(c.actor());
      c.io.out(changed.length === 0 ? "Ingen oppføringer har nådd rotasjonsfristen." : `Rotasjonsfristen er nådd for ${changed.length}: ${changed.join(", ")} (status satt til rotation_due; ingenting er rotert).`);
      return EXIT.ok;
    }
  },

  register: {
    positional: 0, flags: { id: "value", ...COMMON_REGISTER_FLAGS, confirm: "value" },
    async run(c) {
      const id = need(c, "id");
      const environment = id.split(".")[0] ?? "";
      const input: Record<string, unknown> = {
        platform_secret_id: id, environment, category: flag(c, "category"), display_name: flag(c, "display-name"), purpose: flag(c, "purpose"), owner_role: flag(c, "owner-role"), storage: flag(c, "storage"),
        vault_path: flag(c, "vault-path") ?? null, vault_key: flag(c, "vault-key") ?? null, legacy_ref: flag(c, "legacy-ref") ?? null,
        allowed_services: patchValue("allowed_services", flag(c, "services") ?? ""), risk_class: flag(c, "risk-class"), rotation_policy: flag(c, "rotation-policy"), break_glass_policy: flag(c, "break-glass"),
        max_age_days_override: flag(c, "max-age-days") === undefined ? null : patchValue("max_age_days_override", flag(c, "max-age-days") as string), status: "not_migrated"
      };
      const v = validateRegistration(input, { now: c.deps.now() });
      if (!v.ok) {
        c.io.err(`ugyldig registrering: ${v.problems.map((p) => `${p.field}:${p.code}`).join(", ")}`);
        return EXIT.refused;
      }
      const existing = await c.rt.registry.get(id);
      // B-N6: en AVVIKLET id kan aldri registreres paa nytt. `--confirm` feiler med entry_retired FOER metadata sammenlignes, saa toerrkjoeringen skal si noeyaktig det samme (samme linje, samme exit), ikke «idempotent» eller «konflikt».
      if (existing !== null && existing.status === "retired") return registryFailure(c.io, new PlatformRegistryError("entry_retired"));
      const differing = existing === null ? [] : registrationDifferences(existing, v.value);
      if (existing !== null && differing.length > 0) {
        c.io.err(`konflikt: ${id} finnes med annen metadata (felt: ${differing.join(", ")}) - bruk update`);
        return EXIT.refused;
      }
      const confirm = flag(c, "confirm");
      if (confirm !== undefined && confirm !== id) throw new PlatformCliUsageError("--confirm må være NØYAKTIG id-en som skal registreres");
      if (confirm === undefined) {
        c.io.out(existing === null ? `Tørrkjøring: ${id} er gyldig og ville blitt opprettet som not_migrated. Kjør igjen med --confirm ${id}.` : `Tørrkjøring: ${id} finnes allerede med identisk metadata (idempotent, ingenting ville endret seg).`);
        return EXIT.ok;
      }
      const r = await c.rt.registry.register(input, c.actor());
      c.io.out(r.created ? `Registrert: ${id} (not_migrated).` : `${id} fantes allerede med identisk metadata (uendret).`);
      return EXIT.ok;
    }
  },

  update: {
    positional: 1, flags: { ...COMMON_REGISTER_FLAGS, "clear-legacy-ref": "boolean", "clear-max-age": "boolean", "clear-vault-ref": "boolean", "expected-version": "value", confirm: "value" },
    async run(c) {
      const id = c.parsed.positional[0] as string;
      const patch: Record<string, unknown> = {};
      for (const [name, field] of Object.entries(PATCH_FLAGS)) {
        const raw = flag(c, name);
        if (raw !== undefined) patch[field] = patchValue(field, raw);
      }
      if (has(c, "clear-legacy-ref")) patch["legacy_ref"] = null;
      if (has(c, "clear-max-age")) patch["max_age_days_override"] = null;
      if (has(c, "clear-vault-ref")) {
        patch["vault_path"] = null;
        patch["vault_key"] = null;
      }
      if (Object.keys(patch).length === 0) throw new PlatformCliUsageError("ingen endring oppgitt (bruk f.eks. --purpose, --risk-class, --services, --clear-vault-ref)");
      const expected = flag(c, "expected-version") === undefined ? undefined : parseInteger("expected-version", flag(c, "expected-version") as string, 1, 1_000_000);
      const entry = await c.rt.registry.get(id);
      if (entry === null) {
        c.io.err(`finnes ikke: ${redactForLog(id, 80)}`);
        return EXIT.refused;
      }
      const v = validateRegistration({ ...registrationFromEntry(entry), ...patch }, { now: c.deps.now() });
      if (!v.ok) {
        c.io.err(`ugyldig endring: ${v.problems.map((p) => `${p.field}:${p.code}`).join(", ")}`);
        return EXIT.refused;
      }
      const differing = registrationDifferences(entry, v.value);
      const confirm = flag(c, "confirm");
      if (confirm !== undefined && confirm !== id) throw new PlatformCliUsageError("--confirm må være NØYAKTIG id-en som skal endres");
      if (confirm === undefined) {
        c.io.out(differing.length === 0 ? `Tørrkjøring: ingen endring for ${id} (samme metadata).` : `Tørrkjøring: ${id} ville fått endret: ${differing.join(", ")}. Kjør igjen med --confirm ${id}.`);
        return EXIT.ok;
      }
      const next = await c.rt.registry.updateMetadata(id, patch as MetadataPatch, c.actor(), expected);
      c.io.out(next.version === entry.version ? `Ingen endring for ${id}.` : `Endret ${id}: ${differing.join(", ")} (versjon ${next.version}).`);
      return EXIT.ok;
    }
  },

  "mark-migrated": {
    positional: 1, flags: { "owner-confirmed": "boolean", "rotated-at": "value" },
    async run(c) {
      const id = c.parsed.positional[0] as string;
      const entry = await c.rt.registry.get(id);
      if (entry === null) {
        c.io.err(`finnes ikke: ${redactForLog(id, 80)}`);
        return EXIT.refused;
      }
      const rotatedAt = flag(c, "rotated-at") === undefined ? c.deps.now() : parseDate("rotated-at", flag(c, "rotated-at") as string);
      if (entry.storage === "platform_vault") {
        if (has(c, "owner-confirmed")) {
          c.io.err("en oppføring i platform-vault bekreftes av hvelvet, ikke av deg alene: fjern --owner-confirmed (verdien må finnes i hvelvet)");
          return EXIT.refused;
        }
        if (!needVault(c) || c.rt.vault === null) return EXIT.dormant;
        const v = await c.rt.vault.verifyInVault(id);
        if (v.status === "absent") {
          c.io.err(`verdien finnes IKKE i platform-vault på ${entry.vault_path}/${entry.vault_key} (miljø ${c.rt.vault.environment}): flytt den først (se runbook S7)`);
          return EXIT.refused;
        }
        if (v.status !== "present") {
          c.io.err(`kunne ikke verifisere i hvelvet: ${v.status === "unavailable" ? v.reason : v.reason}`);
          return v.status === "unavailable" ? EXIT.unavailable : EXIT.refused;
        }
        const next = await c.rt.registry.markMigrated(id, c.actor(), { rotated_at: rotatedAt, evidence: "vault_verified" });
        c.io.out(`Flyttet og verifisert: ${id} er nå ${next.status} (rotasjonsgrunnlag ${isoDay(next.last_rotated_at)}; hvelvversjon ${v.version ?? "ukjent"}). Ingen verdi er lest.`);
        return EXIT.ok;
      }
      if (!has(c, "owner-confirmed")) {
        c.io.err(`${id} ligger i ${entry.storage} og kan ikke verifiseres i hvelvet: bekreft med --owner-confirmed at verdien er rotert/opprettet og lagret på planlagt sted`);
        return EXIT.refused;
      }
      const next = await c.rt.registry.markMigrated(id, c.actor(), { rotated_at: rotatedAt, evidence: "owner_confirmed" });
      c.io.out(`Bekreftet av eier: ${id} er nå ${next.status} (rotasjonsgrunnlag ${isoDay(next.last_rotated_at)}).`);
      return EXIT.ok;
    }
  },

  "confirm-legacy-removed": {
    positional: 1, flags: {},
    async run(c) {
      const next = await c.rt.registry.confirmLegacyRemoved(c.parsed.positional[0] as string, c.actor());
      c.io.out(`Gammel kopi (${next.legacy_ref}) er bekreftet fjernet ${isoDay(next.legacy_removed_at)}. Verifiser selv at den er borte fra .env og service-env.`);
      return EXIT.ok;
    }
  },

  "mark-rotated": {
    positional: 1, flags: { "rotated-at": "value", "procedure-tested": "boolean", reviewer: "value" },
    async run(c) {
      const reviewerId = flag(c, "reviewer");
      if (reviewerId !== undefined && !PERSON_ID.test(reviewerId)) throw new PlatformCliUsageError("--reviewer må være en person-id (bokstaver, tall, _ . -)");
      const rotatedAt = flag(c, "rotated-at") === undefined ? undefined : parseDate("rotated-at", flag(c, "rotated-at") as string);
      const next = await c.rt.registry.markRotated(c.parsed.positional[0] as string, c.actor(), {
        ...(rotatedAt === undefined ? {} : { rotated_at: rotatedAt }), ...(has(c, "procedure-tested") ? { procedure_tested: true } : {}),
        ...(reviewerId === undefined ? {} : { reviewer: { ...c.actor(), id: reviewerId } })
      });
      c.io.out(`Rotasjon registrert: ${next.platform_secret_id} er ${next.status} med nytt rotasjonsgrunnlag ${isoDay(next.last_rotated_at)}.`);
      return EXIT.ok;
    }
  },

  "require-rotation": {
    positional: 1, flags: { reason: "value" },
    async run(c) {
      const reason = pick("reason", need(c, "reason"), PLATFORM_ROTATION_REASONS.filter((r) => r !== "max_age"));
      const r = await c.rt.registry.requireRotation(c.parsed.positional[0] as string, reason, c.actor());
      const id = r.entry.platform_secret_id;
      if (r.applied) c.io.out(`${id}: rotasjon er PÅKREVD (${reason}); status satt til rotation_due. Ingenting er rotert.`);
      else if (!r.required) c.io.out(`${id}: hendelsen ${reason} er notert (krever ikke rotasjon for denne klassen).`);
      else if (r.entry.status === "not_migrated") c.io.out(`${id}: rotasjon er PÅKREVD (${reason}), men status er uendret (not_migrated): roter verdien nå og kjør deretter mark-migrated med en rotasjonsdato ETTER hendelsen. Funnet vises som migration_pending i stale-rapporten. Ingenting er rotert.`);
      else c.io.out(`${id}: rotasjon er allerede PÅKREVD (${r.entry.rotation_due_reason ?? "ukjent årsak"}); hendelsen ${reason} er notert. Ingenting er rotert.`);
      return EXIT.ok;
    }
  },

  retire: {
    positional: 1, flags: { reason: "value", confirm: "value" },
    async run(c) {
      const id = c.parsed.positional[0] as string;
      const reason = pick("reason", need(c, "reason"), RETIRE_REASONS) as RetireReason;
      const confirm = flag(c, "confirm");
      if (confirm === undefined) {
        c.io.out(`Tørrkjøring: ${id} ville blitt avviklet (${reason}). Det kan ikke angres (samme id gir entry_retired; registrer en NY oppføring med en ny id, som kan gjenbruke vault-referansen). Kjør igjen med --confirm ${id}.`);
        return EXIT.ok;
      }
      if (confirm !== id) throw new PlatformCliUsageError("--confirm må være NØYAKTIG id-en som skal avvikles");
      const next = await c.rt.registry.retire(id, c.actor(), reason);
      c.io.out(`Avviklet: ${next.platform_secret_id} (${reason}). Fjern selve verdien hos leverandøren/i hvelvet selv - CLI-en sletter aldri en verdi.`);
      return EXIT.ok;
    }
  }
};

export const PLATFORM_CLI_COMMANDS: readonly string[] = Object.keys(COMMANDS);

function usage(io: CliIo): void {
  io.err("bruk: ops/nas/platform-secrets.sh <kommando> [argumenter]");
  io.err(`kommandoer: ${Object.keys(COMMANDS).join(", ")}`);
  io.err("ingen kommando leser, skriver eller viser en hemmelighetsverdi; se docs/runbooks/WPMC5A_PLATFORM_SECRETS.md");
  io.err("register, update, retire og seed er tørrkjøring uten --confirm; mark-migrated, mark-rotated, confirm-legacy-removed, require-rotation og sync-rotation registrerer en FAKTA (revidert metadata) uten --confirm");
}

/** Returnerer prosessens exit-kode (se `EXIT`). Kaster aldri: alle feil blir en melding + kode. */
export async function runPlatformSecretsCli(argv: readonly string[], deps: CliDeps, io: CliIo): Promise<number> {
  const command = argv[0];
  const spec = command === undefined ? undefined : Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (command === undefined || spec === undefined) {
    usage(io);
    return EXIT.usage;
  }
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv.slice(1), spec);
  } catch (err) {
    io.err(err instanceof PlatformCliUsageError ? err.message : "ugyldige argumenter");
    return EXIT.usage;
  }
  const ownerId = (deps.env["JARVIS_OWNER_PERSON_ID"] ?? "").trim();
  if (!PERSON_ID.test(ownerId)) {
    io.err("JARVIS_OWNER_PERSON_ID mangler eller er ugyldig (eierens person-id; brukes til å merke revisjonen)");
    return EXIT.usage;
  }
  const opened = await deps.open(deps.env);
  if (!opened.ok) {
    if (opened.problems.includes("JARVIS_PLATFORM_VAULT:off")) {
      io.err("plattformregisteret er DORMANT: JARVIS_PLATFORM_VAULT er ikke `on`. Ingenting er gjort. Se docs/runbooks/WPMC5A_PLATFORM_SECRETS.md.");
    } else if (opened.problems.includes("JARVIS_PLATFORM_VAULT:invalid")) {
      io.err("plattformregisteret er DORMANT: JARVIS_PLATFORM_VAULT har en ugyldig verdi (kun `on`, `off`, tom eller usatt), og api, worker og migrate nekter å starte med den. Ingenting er gjort. Se docs/runbooks/WPSECFIX8_MODE_HYGIENE.md.");
    } else {
      io.err(`plattformregisteret er feilkonfigurert eller utilgjengelig: ${opened.problems.join(", ")}`);
    }
    return opened.problems.some((p) => p.startsWith("platform_db_unavailable")) ? EXIT.unavailable : EXIT.dormant;
  }
  const rt = opened.runtime;
  const sessionId = deps.sessionId();
  const ctx: Ctx = {
    rt, io, deps, parsed, command,
    actor: () => ({ kind: "person", id: ownerId, source: "platform_cli", task_id: `platform_cli:${command}`, session_id: sessionId })
  };
  try {
    return await spec.run(ctx);
  } catch (err) {
    if (err instanceof PlatformCliUsageError) {
      io.err(err.message);
      return EXIT.usage;
    }
    return registryFailure(io, err);
  } finally {
    await rt.close();
  }
}
