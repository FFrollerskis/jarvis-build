// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { MC_DEVICE_TRUST_ENV, isStoredId } from "@jarvis/contracts";
import { DeviceService, DeviceTrustService, SessionGrantService, postureEvidenceAggSql, redactForLog, withTenantTransaction } from "@jarvis/core";
import { PersonNotFoundError, REVOKE_ALL_SCOPES, RevokeAllInvalidRequest, TenantNotFoundError, revokeAllDevices, type RevokeAllCounts, type RevokeAllDevicesResult, type RevokeAllScope } from "@jarvis/owner-controls";

/**
 * WP-MC4a (HF3 MC-4 del a, K6): EIER-CLI for device trust på NAS, skilt fra prosess-inngangen (`device-trust-main.ts`) slik at den kan testes uten å starte en prosess. Samme autoritet som `org-admin`/`enroll-ticket`: en EKSPLISITT eier-handling på eierens
 * egen maskin med ADMIN-databasetilgang, ikke en nettverksrute. Ingenting kjører automatisk.
 *
 * Kommandoer (første argument):
 *   status      --tenant <id> [--person <id>]                                   les: enhetene (type, tillit, kilde, årsak, posture) - aldri nøkler, aldri token (skriver aldri)
 *   set-state   --tenant <id> --device <id> --to limited|trusted [--confirm <tenant_id>]
 *                                                                               eier nedgraderer (`limited`) eller gjenoppretter (`trusted`) én enhet; årsaken er fast (`owner_downgraded`/`owner_restored`)
 *   revoke-all  --tenant <id> --scope person|person_all_orgs|tenant [--person <id>] --reason <tekst> [--confirm <tenant_id>]
 *                                                                               «logg ut alle enheter»: nøkler, grants, ventende bekreftelser og ubrukte innrullingsbilletter (samme tjeneste som `owner_controls.revoke_all_devices`)
 *
 * Sikkerhet: ALLE skrivende kommandoer er en DRY-RUN uten `--confirm` (revoke-all kjører selve operasjonen i en transaksjon som RULLES TILBAKE, så tallene er de faktiske; ingenting blir værende). `--confirm` må være NØYAKTIG tenant-id-en: typet
 * bekreftelse. Ukjente flagg og duplikater avvises. Ingen hemmeligheter leses, skrives eller skrives ut. En tilbakekalt enhet kan aldri gjenopprettes (ny innrulling med en ny billett: ops/nas/enroll-device.sh).
 */
export interface DeviceTrustCliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface DeviceTrustCliContext {
  /** Den konfigurerte eieren (aktøren i historikk og revisjon). */
  owner: { owner_person_id: string; owner_tenant_id: string };
  /** ADMIN-pool: kommandoene går på tvers av tenants (hver tenant åpnes med sin egen RLS-kontekst). */
  pool: pg.Pool;
  io: DeviceTrustCliIo;
}

export class DeviceTrustCliUsageError extends Error {}

/** Skrives aldri rå til terminalen: styre-, retnings- og usynlige tegn (se `terminalSafe`). Kodepunkter, ikke et regulært uttrykk (ingen kontrolltegn i kildekoden). */
function isUnsafeCodePoint(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || cp === 0x61c || cp === 0x180e || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff || (cp >= 0xfff9 && cp <= 0xfffb) || (cp >= 0xe0000 && cp <= 0xe007f);
}

/**
 * N-L4 (fiks-runde 2): DB-hentede og bruker-oppgitte tekstverdier (enhets-id, person, tenant, årsak, feilmeldinger) skrives ALDRI rå til eierens terminal. Siden A-M2 kan en innrullet enhet ha enhver ikke-tom id; en id med ESC, linjeskift, retningsstyring (U+202E) eller usynlige
 * tegn kunne ellers forfalske eierens utskrift (falske linjer, skjult tekst, farger). Slike tegn vises som `\u{hex}`, og en enslig surrogat (ugyldig UTF-16) også; alt annet, også æøå, vises uendret. Brukes på HVER linje CLI-en skriver (`guardedIo`), så ingen utskrift kan omgå den.
 */
export function terminalSafe(value: string): string {
  let out = "";
  for (let i = 0; i < value.length;) {
    const cp = value.codePointAt(i) as number;
    const width = cp > 0xffff ? 2 : 1;
    const loneSurrogate = cp >= 0xd800 && cp <= 0xdfff;
    out += isUnsafeCodePoint(cp) || loneSurrogate ? `\\u{${cp.toString(16)}}` : value.slice(i, i + width);
    i += width;
  }
  return out;
}

/** Pakker `io` slik at HVER linje går gjennom `terminalSafe` (N-L4): en feilmelding, en statusrad og en plan-linje er like utsatt for en id med styretegn. */
function guardedIo(io: DeviceTrustCliIo): DeviceTrustCliIo {
  return { out: (line) => io.out(terminalSafe(line)), err: (line) => io.err(terminalSafe(line)) };
}

interface Spec {
  flags: readonly string[];
  required: readonly string[];
}

const SPECS: Readonly<Record<string, Spec>> = {
  status: { flags: ["tenant", "person"], required: ["tenant"] },
  "set-state": { flags: ["tenant", "device", "to", "confirm"], required: ["tenant", "device", "to"] },
  "revoke-all": { flags: ["tenant", "scope", "person", "reason", "confirm"], required: ["tenant", "scope", "reason"] }
};

export interface DeviceTrustCliArgs {
  command: string;
  flags: Record<string, string>;
}

export function parseDeviceTrustCliArgs(argv: readonly string[]): DeviceTrustCliArgs {
  const [command, ...rest] = argv;
  if (command === undefined) throw new DeviceTrustCliUsageError(`kommando mangler (${Object.keys(SPECS).join(", ")})`);
  const spec = SPECS[command];
  if (spec === undefined) throw new DeviceTrustCliUsageError(`ukjent kommando «${command.slice(0, 40)}» (${Object.keys(SPECS).join(", ")})`);
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith("--")) throw new DeviceTrustCliUsageError(`uventet argument «${token.slice(0, 40)}»`);
    const key = token.slice(2);
    if (!spec.flags.includes(key)) throw new DeviceTrustCliUsageError(`ukjent flagg --${key.slice(0, 40)} for ${command} (gyldige: ${spec.flags.map((f) => `--${f}`).join(", ")})`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new DeviceTrustCliUsageError(`--${key} mangler verdi`);
    if (key in flags) throw new DeviceTrustCliUsageError(`--${key} er oppgitt flere ganger`);
    flags[key] = value;
    i += 1;
  }
  for (const key of spec.required) {
    if (flags[key] === undefined) throw new DeviceTrustCliUsageError(`--${key} er påkrevd for ${command}`);
  }
  // Fiks-runde 1 (A-M2): tenant, person og enhet SLÅS OPP og valideres som innrullingen godtar dem (ikke-tom): en enhet som finnes kan alltid nedgraderes (en id med mellomrom, æøå eller over 128 tegn er en gyldig id).
  for (const key of ["tenant", "person", "device"]) {
    if (flags[key] !== undefined && !isStoredId(flags[key])) throw new DeviceTrustCliUsageError(`--${key} må være en ikke-tom id`);
  }
  if (command === "set-state" && flags["to"] !== "limited" && flags["to"] !== "trusted") throw new DeviceTrustCliUsageError("--to må være limited eller trusted (en tilbakekalt enhet kan ikke gjenopprettes; bruk revoke-all/ny innrulling)");
  if (command === "revoke-all") {
    const scope = flags["scope"] as string;
    if (!(REVOKE_ALL_SCOPES as readonly string[]).includes(scope)) throw new DeviceTrustCliUsageError(`--scope må være ${REVOKE_ALL_SCOPES.join(", ")}`);
    if (scope === "tenant" && flags["person"] !== undefined) throw new DeviceTrustCliUsageError("--person kan ikke brukes sammen med --scope tenant");
    if (scope !== "tenant" && flags["person"] === undefined) throw new DeviceTrustCliUsageError(`--person er påkrevd for --scope ${scope}`);
  }
  return { command, flags };
}

const iso = (d: Date | null): string => (d === null ? "-" : d.toISOString());
/** N2-L3 (fiks-runde 3): `observe` håndhever ingenting (kun `device.trust_would_deny`); tilstanden håndheves først med `enforce`. */
const NOT_ENFORCED_NOTE = `MERK: tilstanden lagres alltid, men håndheves i utstedelse, verify og org-switch først når api og worker kjører med ${MC_DEVICE_TRUST_ENV}=enforce; observe logger kun (device.trust_would_deny) og nekter ingenting (docs/runbooks/WPMC4A_DEVICE_TRUST.md). Tilbakekalling (revoke-all) virker uansett.`;

/** Returnerer prosessens exit-kode: 0 = ok/dry-run, 2 = feil bruk/ugyldig input/feil bekreftelse, 3 = avvist av reglene eller databasen, eller et UFULLSTENDIG resultat (feilede tenants eller avkortet tenantkatalog i `person_all_orgs`; også for en dry-run). */
export async function runDeviceTrustCli(argv: readonly string[], rawCtx: DeviceTrustCliContext): Promise<number> {
  // N-L4: ALL utskrift (også feilmeldinger og linjer med DB-hentede id-er) går gjennom `terminalSafe`
  const ctx: DeviceTrustCliContext = { ...rawCtx, io: guardedIo(rawCtx.io) };
  const { io } = ctx;
  let args: DeviceTrustCliArgs;
  try {
    args = parseDeviceTrustCliArgs(argv);
  } catch (err) {
    if (!(err instanceof DeviceTrustCliUsageError)) throw err;
    io.err(err.message);
    io.err(`bruk: device-trust-main.ts <${Object.keys(SPECS).join("|")}> --tenant <id> ... (dry-run uten --confirm; se docs/runbooks/WPMC4A_DEVICE_TRUST.md)`);
    return 2;
  }
  switch (args.command) {
    case "status":
      return status(ctx, args.flags["tenant"] as string, args.flags["person"]);
    case "set-state":
      return setState(ctx, args);
    default:
      return revokeAll(ctx, args);
  }
}

interface DeviceRow {
  device_id: string;
  person_id: string;
  device_kind: string;
  device_kind_source: string;
  trust_state: string;
  trust_state_source: string;
  trust_reason_code: string;
  trust_changed_at: Date | null;
  has_key: boolean;
  posture: Array<{ evidence_kind: string; value: string; source: string; expires_at_ms: number }>;
}

const STATUS_MAX = 200;

async function status(ctx: DeviceTrustCliContext, tenant: string, person: string | undefined): Promise<number> {
  const { io, pool } = ctx;
  const rows = await withTenantTransaction(pool, tenant, async (client) =>
    (await client.query(
      `SELECT d.device_id, d.person_id, d.device_kind, d.device_kind_source, d.trust_state, d.trust_state_source, d.trust_reason_code, d.trust_changed_at,
              (d.public_key_pem IS NOT NULL) AS has_key, ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS posture
         FROM devices d WHERE d.tenant_id = $1 AND ($2::text IS NULL OR d.person_id = $2)
        ORDER BY d.person_id, d.device_id LIMIT ${STATUS_MAX + 1}`,
      [tenant, person ?? null]
    )).rows as DeviceRow[]
  );
  io.out("");
  io.out(`Enheter i ${tenant}${person !== undefined ? ` for ${person}` : ""} (${Math.min(rows.length, STATUS_MAX)}${rows.length > STATUS_MAX ? "+" : ""}):`);
  for (const r of rows.slice(0, STATUS_MAX)) {
    const posture = r.posture.length === 0 ? "ingen" : r.posture.map((p) => `${p.evidence_kind}=${p.value} (${p.source}, utløper ${new Date(p.expires_at_ms).toISOString()})`).join("; ");
    io.out(`  ${r.device_id}  person=${r.person_id}  type=${r.device_kind} (${r.device_kind_source})  nøkkel=${r.has_key ? "ja" : "nei"}`);
    io.out(`    tillit=${r.trust_state} (${r.trust_state_source}/${r.trust_reason_code}, endret ${iso(r.trust_changed_at)})  posture: ${posture}`);
  }
  if (rows.length > STATUS_MAX) io.out(`  ... flere enn ${STATUS_MAX}: bruk --person for å avgrense`);
  io.out("");
  return 0;
}

async function setState(ctx: DeviceTrustCliContext, args: DeviceTrustCliArgs): Promise<number> {
  const { io, pool, owner } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const device = f["device"] as string;
  const to = f["to"] as "limited" | "trusted";
  const row = await withTenantTransaction(pool, tenant, async (client) =>
    (await client.query("SELECT device_id, person_id, trust_state, trust_state_source, trust_reason_code, (revoked_at IS NOT NULL) AS revoked FROM devices WHERE tenant_id = $1 AND device_id = $2", [tenant, device])).rows[0] as
      { device_id: string; person_id: string; trust_state: string; trust_state_source: string; trust_reason_code: string; revoked: boolean } | undefined
  );
  if (row === undefined) {
    io.err(`${device} finnes ikke i ${tenant} - ingenting er endret`);
    return 3;
  }
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): ${device} (person ${row.person_id}) i ${tenant}: ${row.trust_state} (${row.trust_state_source}/${row.trust_reason_code}) -> ${to}`);
  if (row.revoked) {
    io.err("vurdering: AVVIST - enheten er tilbakekalt (revoked er terminal; ny innrulling med en ny billett kreves) - ingenting er endret");
    return 3;
  }
  // Fiks-runde 1 (A-M1): en gjenoppretting av en enhet som allerede er `trusted` er ingen endring, men en NY eier-nedgradering av en enhet som allerede er `limited` (av posture eller et signal) REGISTRERES (historikk og revisjon), så posture aldri kan løfte begrensningen.
  if (row.trust_state === to && to === "trusted") {
    io.out(`  vurdering: ingen endring (enheten er allerede ${to})`);
    return 0;
  }
  const reason = to === "limited" ? "owner_downgraded" : "owner_restored";
  const restating = row.trust_state === to;
  io.out(`  vurdering: lovlig (eier-handling, fast årsak ${reason}${restating ? "; enheten er allerede limited: hendelsen registreres som ny begrensende årsak, og posture kan ikke løfte den" : ""}). ${to === "limited" ? "Med enforce gir limited ingen sesjon (alle enhetsbevis gir `signed`) og ingen nye høyrisiko-grants; med observe logges det kun, og ingenting nektes. UNNTAK til MC-7 (PARTIAL), også med enforce: enheten kan fortsatt SIGNERE klasse D-godkjenninger og bildeopplasting; mistenker du den, tilbakekall den (revoke-all) i stedet for bare å nedgradere. NAS-CLI har kun revoke-all (alle enheter i omfanget), ikke en enkelt-enhet-revoke; én enhet tilbakekalles med verktøyet revoke_device." : "trusted = full tillit igjen (posture kan nedgradere på nytt hvis versjonen fortsatt er for gammel)."}`);
  io.out(`  ${NOT_ENFORCED_NOTE}`);
  if (f["confirm"] === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre endringen, kjør samme kommando med  --confirm ${tenant}`);
    return 0;
  }
  if (f["confirm"] !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant}) - ingenting er skrevet`);
    return 2;
  }
  // N2-I4 (fiks-runde 3): et uventet unntak fra tjenesten (en databasefeil, en trigger) skrives ut REDIGERT som en avvisning (exit 3), ikke ubeskyttet til Node; transaksjonen er rullet tilbake
  let outcome: Awaited<ReturnType<DeviceTrustService["transition"]>>;
  try {
    outcome = await new DeviceTrustService(pool, { mode: "observe" }).transition({
      tenant_id: tenant, device_id: device, to, actor: "owner", reason, actor_ref: `person:${owner.owner_person_id}`, correlation: `cli_${randomBytes(6).toString("hex")}`
    });
  } catch (err) {
    return refused(io, err);
  }
  if (!outcome.ok) {
    io.err(`avvist: ${outcome.code} - ingenting er endret`);
    return 3;
  }
  io.out(outcome.changed
    ? `Utført: ${outcome.from} -> ${outcome.to}. Historikk og revisjon (device.trust_changed) er skrevet.`
    : outcome.restated === true
      ? `Registrert: enheten var allerede ${outcome.to}; den nye begrensende årsaken (${reason}) er skrevet til historikk og revisjon (device.trust_changed). Posture kan ikke lenger løfte begrensningen.`
      : `Ingen endring: enheten var allerede ${outcome.to}.`);
  return 0;
}

function describeCounts(c: RevokeAllCounts): string {
  return `nøkler tilbakekalt=${c.devices_revoked} (allerede tilbakekalt=${c.devices_already_revoked}, uten nøkkel=${c.devices_keyless_skipped}), grants=${c.grants_revoked}, bekreftelser utløpt=${c.confirmations_expired}, billetter ugyldiggjort=${c.enrollment_tickets_invalidated}`;
}

function printResult(io: DeviceTrustCliIo, result: RevokeAllDevicesResult): void {
  for (const t of result.tenants) io.out(`  ${t.tenant_id}: ${describeCounts(t)}`);
  io.out(`  sum: ${describeCounts(result.totals)}`);
  if (result.failed_tenants.length > 0) io.out(`  FEILET i ${result.failed_tenants.length} tenant(s): ${result.failed_tenants.join(", ")} - kjør kommandoen på nytt (idempotent)`);
  // Fiks-runde 1 (B-L1): en avkortet katalog er IKKE en vellykket kjøring: organisasjoner utenfor taket er verken tilbakekalt eller meldt.
  if (result.catalog_truncated) io.out("  ADVARSEL: tenantkatalogen nådde taket (1000): organisasjoner utenfor taket er HVERKEN tilbakekalt eller meldt som feilet. Kjør revoke-all --scope person mot hver aktuell tenant (resultatet er ufullstendig).");
}

/** Fiks-runde 1 (B-L1): et ufullstendig resultat (feilede tenants eller avkortet katalog) er aldri kode 0. */
const incomplete = (result: RevokeAllDevicesResult): boolean => result.failed_tenants.length > 0 || result.catalog_truncated;

async function revokeAll(ctx: DeviceTrustCliContext, args: DeviceTrustCliArgs): Promise<number> {
  const { io, pool, owner } = ctx;
  const f = args.flags;
  const tenant = f["tenant"] as string;
  const scope = f["scope"] as RevokeAllScope;
  const deps = { pool, grants: new SessionGrantService(pool), devices: new DeviceService(pool), authority: { owner_person_id: owner.owner_person_id } };
  const base = { tenant_id: tenant, scope, ...(f["person"] !== undefined ? { person_id: f["person"] } : {}), reason: f["reason"] as string, actor_person_id: owner.owner_person_id };
  io.out("");
  io.out(`Plan (ingenting er skrevet ennå): logg ut alle enheter, omfang ${scope}${f["person"] !== undefined ? ` for ${f["person"]}` : ""} i ${tenant}`);
  let planned: RevokeAllDevicesResult;
  try {
    // Selve operasjonen kjøres i en transaksjon som rulles tilbake: tallene er de faktiske, og ingenting blir værende.
    planned = await revokeAllDevices(deps, { ...base, dry_run: true });
  } catch (err) {
    return refused(io, err);
  }
  printResult(io, planned);
  io.out("  Enhetene må rulles inn på nytt etterpå (ny innrullingsbillett: ops/nas/enroll-device.sh); en tilbakekalt nøkkel kan aldri brukes igjen.");
  if (f["confirm"] === undefined) {
    io.out("");
    io.out(`DRY-RUN: ingenting er skrevet. For å utføre, kjør samme kommando med  --confirm ${tenant}`);
    return incomplete(planned) ? 3 : 0;
  }
  if (f["confirm"] !== tenant) {
    io.err(`--confirm må være NØYAKTIG tenant-id-en (${tenant}) - ingenting er skrevet`);
    return 2;
  }
  let done: RevokeAllDevicesResult;
  try {
    done = await revokeAllDevices(deps, base);
  } catch (err) {
    return refused(io, err);
  }
  io.out("");
  io.out(`Utført (korrelasjon ${done.correlation}):`);
  printResult(io, done);
  return incomplete(done) ? 3 : 0;
}

function refused(io: DeviceTrustCliIo, err: unknown): number {
  if (err instanceof PersonNotFoundError) {
    io.err("avvist: personen finnes verken som medlem eller med enheter i tenanten - ingenting er endret");
    return 3;
  }
  if (err instanceof TenantNotFoundError) {
    io.err("avvist: tenanten finnes ikke - ingenting er endret");
    return 3;
  }
  if (err instanceof RevokeAllInvalidRequest) {
    io.err(`avvist: ${err.code} - ingenting er endret`);
    return 3;
  }
  // Fiks-runde 1 (B-I7): en databasefeil kan bære verdier (en rad, en hemmelighet i en melding): skann FØRST, kutt etterpå (aldri `message.slice`).
  io.err(`avvist: ${redactForLog(err instanceof Error ? err.message : String(err), 300)} - ingenting er endret`);
  return 3;
}
