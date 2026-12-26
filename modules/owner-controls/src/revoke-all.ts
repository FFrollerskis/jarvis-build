import { randomBytes } from "node:crypto";
import type pg from "pg";
import { DEVICE_TRUST_AUDIT_TYPES, isSafeTrustId, isStoredId } from "@jarvis/contracts";
import { CONFIRMATION_IN_FLIGHT_SQL, clipRedacted, fingerprintPem, listAllTenantIds, withTenantTransaction, writeAudit, type DeviceService, type SessionGrantService } from "@jarvis/core";
import { assertOwnerControlAuthorized, type OwnerControlAuthority } from "@jarvis/policy";

/**
 * WP-MC4a (HF3 MC-4 del a, K6): «LOGG UT ALLE ENHETER». Eierens nødknapp for en enhet (eller alle) som ikke lenger er til å stole på: nøkler, grants, sensitive ventende bekreftelser og ubrukte innrullingsbilletter dør i ÉN operasjon, per tenant i
 * ÉN transaksjon, idempotent (en ny kjøring gir nuller og endrer ingenting).
 *
 * OMFANG (aldri et fritt tenant-parameter, D-175):
 *  - `person`: ÉN persons enheter i `tenant_id` (den BETRODDE `identity.tenant_id`; transporten/CLI-en sin jobb). Personen kan være en annen enn eieren (en delegat) så lenge den finnes i DENNE tenanten.
 *  - `person_all_orgs`: eierens EGEN person i ALLE organisasjoner der samme nøkkel er innrullert (org-sesjoner, MC-3): tenantene oppdages via nøkkelavtrykkene til personens enheter i `tenant_id` (levende og tilbakekalte); i hver oppdaget tenant
 *    tilbakekalles personens enheter og grants. Kun egen person: å tilbakekalle ANDRE personers enheter i andre organisasjoner er ikke en eier-flyt denne tjenesten tilbyr (kryss-tenant krever en eksplisitt, egen flyt).
 *  - `tenant`: ALLE enheter i `tenant_id` (alle personer), for eieren av tenanten.
 *
 * KATEGORIER (hver telles og revideres, aldri antatt > 0):
 *  1. nøkler: `DeviceService.revokeDeviceKeyOn` (nøkkelen fjernes og avtrykket lagres, som `revoke_device`); databasevakten (migrasjon 163) setter `trust_state = revoked` med årsaken `revoke_all`, hvem og korrelasjon og skriver `device.trust_changed`.
 *    Enheter UTEN nøkkel som ikke er tilbakekalt (frø-/plassholderrader som aldri kan bevise noe) røres ikke og telles som `devices_keyless_skipped`.
 *  2. grants: `SessionGrantService.revokeForDeviceOn` per enhet, PLUSS en sveip over personens (eller tenantens) gjenværende grants (MC-3 I2: et grant for en annen enhet i samme (tenant, person) overlevde før `startSegmentOn`-lukkingen av sesjonen).
 *  3. ventende bekreftelser (`action_confirmations`): `pending`/`approved` uten forbruk, og kort under behandling (tatt, men uten utfall; WP-MC7b), settes til `expired` (ikke `rejected`: en avvist bekreftelse blokkerer en ny forespørsel) for personen, for enhetene (opphav og godkjenner) eller, for `tenant`, alle.
 *     Signerte godkjenningsobjekter (klasse D) er strukturelt døde: godkjennerens nøkkel er borte, så `approverFor` gir ingen godkjenner og nonce kan aldri forbrukes.
 *  4. ubrukte innrullingsbilletter (`device_enrollment_tickets`): settes som brukt FØRST (før enhetene låses), så en samtidig BILLETT-innrulling enten er ferdig før enhetene leses (og tilbakekalles) eller feiler på billetten. En samtidig `device_proof`-innrulling bruker ingen
 *    billett og fanges av en annen mekanisme (fiks-runde 1, B-M1): enhetene låses i TO omganger (`lockDevices`), se under.
 * Det finnes ingen push-/enhetstoken-kolonner i skjemaet å tilbakekalle (en strukturvakt låser det; se `wpmc4a-revoke-all-structure.test.ts`); sesjoner (samtalekontinuitet) er ikke autoritet og røres ikke, akkurat som `revoke_device`.
 *
 * Autoritet som i dag: kalleren MÅ være den konfigurerte eieren (`assertOwnerControlAuthorized`).
 */
export const REVOKE_ALL_SCOPES = ["person", "person_all_orgs", "tenant"] as const;
export type RevokeAllScope = (typeof REVOKE_ALL_SCOPES)[number];
/** Bokstavelig bekreftelse som verktøyet krever (en modell eller en mistolket forespørsel treffer den aldri ved et uhell). */
export const REVOKE_ALL_CONFIRM = "REVOKE_ALL_DEVICES";

export interface RevokeAllDevicesRequest {
  /** BETRODD `identity.tenant_id` (aldri fra kroppen). */
  tenant_id: string;
  scope: RevokeAllScope;
  /** Påkrevd for `person` og `person_all_orgs`; forbudt for `tenant`. */
  person_id?: string;
  reason: string;
  /** BETRODD `identity.person_id` (D-68): hvem som utfører. */
  actor_person_id: string;
  /** Kort referanse som knytter alle rader (historikk, revisjon) til ÉN operasjon. Standard: ny tilfeldig. */
  correlation?: string;
  /** Kun NAS-CLI-en (dry-run): utfør alt og rull tilbake, slik at tallene er de faktiske og ingenting blir værende. Aldri eksponert i verktøyskjemaet. */
  dry_run?: boolean;
}

export interface RevokeAllCounts {
  devices_revoked: number;
  devices_already_revoked: number;
  devices_keyless_skipped: number;
  grants_revoked: number;
  confirmations_expired: number;
  enrollment_tickets_invalidated: number;
}

export interface RevokeAllTenantResult extends RevokeAllCounts {
  tenant_id: string;
}

export interface RevokeAllDevicesResult {
  scope: RevokeAllScope;
  correlation: string;
  /** `true` = tallene kommer fra en tilbakerullet kjøring (ingenting er endret). */
  dry_run: boolean;
  tenants: RevokeAllTenantResult[];
  totals: RevokeAllCounts;
  /** Tenants der en transaksjon feilet (kun `person_all_orgs`; kjør på nytt, operasjonen er idempotent). Tom ved full gjennomføring. */
  failed_tenants: string[];
  /**
   * Fiks-runde 1 (B-L1): `true` når katalogen over tenants nådde taket (`CATALOG_LIMIT`) i `person_all_orgs`: organisasjoner utenfor taket er HVERKEN tilbakekalt eller meldt i `failed_tenants`, så resultatet er ufullstendig (kjør `revoke-all --scope person` mot hver aktuelle
   * tenant eller en katalog uten tak). Alltid `false` for `person` og `tenant`. CLI-en skriver en advarsel og avslutter med kode 3.
   */
  catalog_truncated: boolean;
}

/** Personen finnes verken som medlem eller med enheter i tenanten: ingen stille nuller (D-175-disiplinen). */
export class PersonNotFoundError extends Error {
  constructor(readonly personId: string) {
    super(`person_not_found:${personId}`);
    this.name = "PersonNotFoundError";
  }
}

/** Fiks-runde 1 (B-L3): omfanget `tenant` mot en tenant som ikke finnes er en feil (kode 3 i CLI-en), aldri et «vellykket» kall med nuller og en permanent revisjonsrad for en ikke-eksisterende tenant. */
export class TenantNotFoundError extends Error {
  constructor(readonly tenantId: string) {
    super(`tenant_not_found:${tenantId}`);
    this.name = "TenantNotFoundError";
  }
}

/** Ugyldig forespørsel (omfang, person, begrunnelse, id-form, korrelasjon). Bærer kun en fast kode. */
export class RevokeAllInvalidRequest extends Error {
  constructor(readonly code: string) {
    super(`revoke_all_invalid_request:${code}`);
    this.name = "RevokeAllInvalidRequest";
  }
}

export interface RevokeAllDeps {
  pool: pg.Pool;
  grants: SessionGrantService;
  devices: DeviceService;
  authority?: OwnerControlAuthority | undefined;
}

const CORRELATION_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const REASON_MAX = 200;
/** Katalogfunksjonen gir aldri mer enn dette (se `listAllTenantIds`). */
const CATALOG_LIMIT = 1000;

const PERSON_KNOWN_SQL = "SELECT (EXISTS (SELECT 1 FROM person_tenants WHERE tenant_id = $1 AND person_id = $2) OR EXISTS (SELECT 1 FROM devices WHERE tenant_id = $1 AND person_id = $2)) AS known";
const PERSON_KEYS_SQL = "SELECT public_key_pem, revoked_key_fingerprint FROM devices WHERE tenant_id = $1 AND person_id = $2";
const HAS_SAME_KEY_SQL = `SELECT 1 FROM devices
   WHERE tenant_id = $1 AND person_id = $2
     AND ((public_key_pem IS NOT NULL AND encode(sha256(convert_to(public_key_pem, 'UTF8')), 'hex') = ANY($3::text[])) OR revoked_key_fingerprint = ANY($3::text[]))
   LIMIT 1`;
const TICKETS_PERSON_SQL = "UPDATE device_enrollment_tickets SET consumed_at = now() WHERE tenant_id = $1 AND person_id = $2 AND consumed_at IS NULL AND expires_at > now()";
const TICKETS_TENANT_SQL = "UPDATE device_enrollment_tickets SET consumed_at = now() WHERE tenant_id = $1 AND consumed_at IS NULL AND expires_at > now()";
const LOCK_PERSON_DEVICES_SQL = "SELECT device_id, (public_key_pem IS NOT NULL) AS keyed, (revoked_at IS NOT NULL) AS revoked FROM devices WHERE tenant_id = $1 AND person_id = $2 ORDER BY device_id FOR UPDATE";
const LOCK_TENANT_DEVICES_SQL = "SELECT device_id, (public_key_pem IS NOT NULL) AS keyed, (revoked_at IS NOT NULL) AS revoked FROM devices WHERE tenant_id = $1 ORDER BY device_id FOR UPDATE";
const TENANT_EXISTS_SQL = "SELECT 1 FROM tenants WHERE tenant_id = $1";
const GRANTS_PERSON_SQL = "UPDATE session_grants SET revoked_at = now() WHERE tenant_id = $1 AND person_id = $2 AND revoked_at IS NULL";
const GRANTS_TENANT_SQL = "UPDATE session_grants SET revoked_at = now() WHERE tenant_id = $1 AND revoked_at IS NULL";
const CONFIRMATIONS_PERSON_SQL = `UPDATE action_confirmations SET status = 'expired'
   WHERE tenant_id = $1 AND ((status IN ('pending', 'approved') AND consumed_at IS NULL) OR (${CONFIRMATION_IN_FLIGHT_SQL}))
     AND (person_id = $2 OR device_id = ANY($3::text[]) OR decided_via_device_id = ANY($3::text[]))`;
const CONFIRMATIONS_TENANT_SQL = `UPDATE action_confirmations SET status = 'expired' WHERE tenant_id = $1 AND ((status IN ('pending', 'approved') AND consumed_at IS NULL) OR (${CONFIRMATION_IN_FLIGHT_SQL}))`;

const zero = (): RevokeAllCounts => ({ devices_revoked: 0, devices_already_revoked: 0, devices_keyless_skipped: 0, grants_revoked: 0, confirmations_expired: 0, enrollment_tickets_invalidated: 0 });
function add(into: RevokeAllCounts, from: RevokeAllCounts): void {
  into.devices_revoked += from.devices_revoked;
  into.devices_already_revoked += from.devices_already_revoked;
  into.devices_keyless_skipped += from.devices_keyless_skipped;
  into.grants_revoked += from.grants_revoked;
  into.confirmations_expired += from.confirmations_expired;
  into.enrollment_tickets_invalidated += from.enrollment_tickets_invalidated;
}

function validate(request: RevokeAllDevicesRequest): { reason: string; correlation: string } {
  if (typeof request.tenant_id !== "string" || request.tenant_id.length === 0) throw new RevokeAllInvalidRequest("tenant_missing");
  if (!(REVOKE_ALL_SCOPES as readonly unknown[]).includes(request.scope)) throw new RevokeAllInvalidRequest("scope_invalid");
  if (!isSafeTrustId(request.actor_person_id)) throw new RevokeAllInvalidRequest("actor_invalid");
  if (request.scope === "tenant") {
    if (request.person_id !== undefined) throw new RevokeAllInvalidRequest("person_not_allowed_for_tenant_scope");
  } else {
    // Fiks-runde 1 (A-M2): MÅL-personen SLÅS OPP (parametrisert SQL) og valideres som innrullingen (ikke-tom); kun aktøren (`person:<id>` i historikken) har den strenge grammatikken.
    if (request.person_id === undefined || !isStoredId(request.person_id)) throw new RevokeAllInvalidRequest("person_invalid");
    // Kryss-tenant er kun eierens EGEN person: aldri en fri person i andre organisasjoner (D-175).
    if (request.scope === "person_all_orgs" && request.person_id !== request.actor_person_id) throw new RevokeAllInvalidRequest("all_orgs_only_for_own_person");
  }
  const reason = typeof request.reason === "string" ? clipRedacted(request.reason.trim(), REASON_MAX).trim() : "";
  if (reason.length === 0) throw new RevokeAllInvalidRequest("reason_missing");
  if (request.dry_run !== undefined && typeof request.dry_run !== "boolean") throw new RevokeAllInvalidRequest("dry_run_invalid");
  const correlation = request.correlation ?? `revoke_all_${randomBytes(8).toString("hex")}`;
  if (typeof correlation !== "string" || !CORRELATION_RE.test(correlation)) throw new RevokeAllInvalidRequest("correlation_invalid");
  return { reason, correlation };
}

interface TenantPlan {
  tenant_id: string;
  /** `null` = alle personer (omfang `tenant`). */
  person_id: string | null;
}

/** Utfører «logg ut alle enheter». Se filhodet for omfang, kategorier og rekkefølge. */
export async function revokeAllDevices(deps: RevokeAllDeps, request: RevokeAllDevicesRequest): Promise<RevokeAllDevicesResult> {
  assertOwnerControlAuthorized(deps.pool, deps.authority, request.actor_person_id);
  const { reason, correlation } = validate(request);
  const personId = request.scope === "tenant" ? null : (request.person_id as string);
  const plans: TenantPlan[] = [{ tenant_id: request.tenant_id, person_id: personId }];
  const results: RevokeAllTenantResult[] = [];
  const failed: string[] = [];

  // 1) Identitets-tenanten først og ALLTID (et avslag her kaster: ingenting annet er forsøkt). Samtidig samler vi nøkkelavtrykkene som finner de andre organisasjonene.
  let fingerprints: string[] = [];
  const dryRun = request.dry_run === true;
  const first = await inTenant(deps.pool, request.tenant_id, dryRun, async (client) => {
    if (personId !== null) {
      const known = await client.query(PERSON_KNOWN_SQL, [request.tenant_id, personId]);
      if ((known.rows[0] as { known: boolean } | undefined)?.known !== true) throw new PersonNotFoundError(personId);
      if (request.scope === "person_all_orgs") fingerprints = await personFingerprints(client, request.tenant_id, personId);
    } else {
      // B-L3: omfanget `tenant` mot en tenant som ikke finnes feiler (ingen «vellykket» kall med nuller og ingen revisjonsrad for en ikke-eksisterende tenant).
      const exists = await client.query(TENANT_EXISTS_SQL, [request.tenant_id]);
      if ((exists.rowCount ?? 0) === 0) throw new TenantNotFoundError(request.tenant_id);
    }
    return revokeInTenant(deps, client, plans[0] as TenantPlan, request, reason, correlation);
  });
  results.push(first);

  // 2) Org-omfang: hver ANNEN tenant der personens nøkkel er innrullert, i sin egen transaksjon. En feil i én tenant stopper ikke de andre (en tilbakekalling skal gjøre mest mulig); den meldes og kan kjøres på nytt (idempotent).
  let catalogTruncated = false;
  if (request.scope === "person_all_orgs" && personId !== null && fingerprints.length > 0) {
    const tenantIds = await listAllTenantIds(deps.pool, CATALOG_LIMIT, { quiet: true });
    // B-L1: katalogfunksjonen gir aldri mer enn taket; er svaret like stort, kan organisasjoner ha falt utenfor og er verken tilbakekalt eller meldt: resultatet merkes (og CLI-en gir kode 3).
    catalogTruncated = tenantIds.length >= CATALOG_LIMIT;
    for (const tenantId of tenantIds.filter((t) => t !== request.tenant_id)) {
      try {
        const outcome = await inTenant(deps.pool, tenantId, dryRun, async (client) => {
          const same = await client.query(HAS_SAME_KEY_SQL, [tenantId, personId, fingerprints]);
          if ((same.rowCount ?? 0) === 0) return null;
          return revokeInTenant(deps, client, { tenant_id: tenantId, person_id: personId }, request, reason, correlation);
        });
        if (outcome !== null) results.push(outcome);
      } catch {
        failed.push(tenantId);
      }
    }
  }

  const totals = zero();
  for (const r of results) add(totals, r);
  return { scope: request.scope, correlation, dry_run: dryRun, tenants: results, totals, failed_tenants: failed, catalog_truncated: catalogTruncated };
}

/** Sentinel som bærer resultatet ut av en transaksjon som SKAL rulles tilbake (dry-run). */
class DryRunRollback<T> extends Error {
  constructor(readonly value: T) {
    super("revoke_all_dry_run_rollback");
    this.name = "DryRunRollback";
  }
}

/**
 * Kjører `fn` i en tenant-transaksjon. Med `dryRun` utføres ALT (samme setninger, samme låser, samme tellinger) og transaksjonen RULLES TILBAKE til slutt: tallene er de faktiske, og ingenting (heller ikke revisjonsrader eller historikk) blir værende.
 * En feil i `fn` (f.eks. `PersonNotFoundError`) går uendret videre.
 */
async function inTenant<T>(pool: pg.Pool, tenantId: string, dryRun: boolean, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!dryRun) return withTenantTransaction(pool, tenantId, fn);
  try {
    return await withTenantTransaction(pool, tenantId, async (client): Promise<never> => {
      throw new DryRunRollback(await fn(client));
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.value as T;
    throw err;
  }
}

async function personFingerprints(client: pg.PoolClient, tenantId: string, personId: string): Promise<string[]> {
  const rows = (await client.query(PERSON_KEYS_SQL, [tenantId, personId])).rows as Array<{ public_key_pem: string | null; revoked_key_fingerprint: string | null }>;
  const out = new Set<string>();
  for (const row of rows) {
    if (typeof row.public_key_pem === "string" && row.public_key_pem.length > 0) out.add(fingerprintPem(row.public_key_pem));
    if (typeof row.revoked_key_fingerprint === "string" && row.revoked_key_fingerprint.length > 0) out.add(row.revoked_key_fingerprint);
  }
  return [...out];
}

interface LockedDevice {
  device_id: string;
  keyed: boolean;
  revoked: boolean;
}

/**
 * Fiks-runde 1 (B-M1): låser enhetene i omfanget i TO omganger og tar UNIONEN. `SELECT ... FOR UPDATE` i READ COMMITTED gir ÉTT øyeblikksbilde fra setningens start: en rad som committer mens setningen VENTER på en annen rads lås (en samtidig `device_proof`-innrulling
 * som har låst den autoriserende enheten, satt inn en ny enhet og committer) er verken sett eller låst, og enheten overlevde nødknappen. Den andre omgangen tar et FERSKT øyeblikksbilde: den ser enhetene som ble committet mens den første ventet, og låser dem (i stigende
 * `device_id`). Senere innrullinger må vente på låsene vi nå holder (den autoriserende enheten er i omfanget) og feiler etterpå fordi nøkkelen er borte. (Alternativ vurdert og forkastet: en delt `pg_advisory_xact_lock` (tenant, person) i innrulling og nødknapp rører den
 * sikkerhetskritiske innrullingsstien og krever at ALLE skrivere av `devices` kjenner låsen; to omganger endrer ingen annen kode.) Resultatet er sortert stigende på `device_id`.
 */
async function lockDevices(client: pg.PoolClient, tenantId: string, personId: string | null): Promise<LockedDevice[]> {
  const pass = async (): Promise<LockedDevice[]> => (personId === null ? await client.query(LOCK_TENANT_DEVICES_SQL, [tenantId]) : await client.query(LOCK_PERSON_DEVICES_SQL, [tenantId, personId])).rows as LockedDevice[];
  const firstPass = await pass();
  const secondPass = await pass();
  const byId = new Map<string, LockedDevice>();
  for (const device of firstPass) byId.set(device.device_id, device);
  for (const device of secondPass) byId.set(device.device_id, device);
  return [...byId.values()].sort((a, b) => (a.device_id < b.device_id ? -1 : a.device_id > b.device_id ? 1 : 0));
}

/** Alt i ÉN tenant, på en åpen tenant-transaksjon. Rekkefølgen er sikkerhetskritisk (se filhodet): billetter, enhetslås (to omganger), nøkler, grants, bekreftelser, revisjon. */
async function revokeInTenant(deps: RevokeAllDeps, client: pg.PoolClient, plan: TenantPlan, request: RevokeAllDevicesRequest, reason: string, correlation: string): Promise<RevokeAllTenantResult> {
  const counts = zero();
  const { tenant_id: tenantId, person_id: personId } = plan;

  // Variablene databasevakten (migrasjon 163) leser når `revoked_at` settes: årsak, hvem og korrelasjon. Transaksjonslokale.
  await client.query("SELECT set_config('jarvis.device_trust_reason', 'revoke_all', true)");
  await client.query("SELECT set_config('jarvis.device_trust_actor', $1, true)", [`person:${request.actor_person_id}`]);
  await client.query("SELECT set_config('jarvis.device_trust_correlation', $1, true)", [correlation]);

  // 1. Billetter FØRST: en samtidig BILLETT-innrulling som har brukt en billett har allerede satt inn enheten sin når denne setningen slipper forbi radlåsen, og den leses av låsingen under (ferskt øyeblikksbilde pr setning). Én som ikke har brukt den feiler på billetten.
  const tickets = personId === null ? await client.query(TICKETS_TENANT_SQL, [tenantId]) : await client.query(TICKETS_PERSON_SQL, [tenantId, personId]);
  counts.enrollment_tickets_invalidated = tickets.rowCount ?? 0;

  // 2. Lås enhetene (stigende device_id: felles låsrekkefølge, ingen vranglås mot samtidige autorisasjoner/rotasjoner), og tilbakekall nøklene.
  const locked = await lockDevices(client, tenantId, personId);
  const deviceIds = locked.map((d) => d.device_id);
  for (const device of locked) {
    if (device.revoked) {
      counts.devices_already_revoked += 1;
    } else if (!device.keyed) {
      counts.devices_keyless_skipped += 1;
    } else {
      // Enheter den har godkjent tas med (WP-SECFIX20); de er i omfanget og telles når løkken kommer til dem. Grants de mister her, telles nå (de er borte når per-enhet-settet under kjører).
      const outcome = await deps.devices.revokeDeviceWithDependentsOn(client, { tenant_id: tenantId, device_id: device.device_id }, reason);
      for (const dependent of outcome.dependents) counts.grants_revoked += dependent.revoked_grants;
      counts.devices_revoked += 1;
    }
  }

  // 3. Grants: den kanoniske primitiven per enhet, så en sveip over resten (andre enheter i samme (tenant, person) eller hele tenanten).
  for (const deviceId of deviceIds) counts.grants_revoked += await deps.grants.revokeForDeviceOn(client, tenantId, deviceId);
  const swept = personId === null ? await client.query(GRANTS_TENANT_SQL, [tenantId]) : await client.query(GRANTS_PERSON_SQL, [tenantId, personId]);
  counts.grants_revoked += swept.rowCount ?? 0;

  // 4. Sensitive ventende/godkjente, ubrukte bekreftelser dør (nonce kan ikke forbrukes: `approveAndTake` krever `pending`, `checkAndConsume` krever `approved`).
  const confirmations = personId === null ? await client.query(CONFIRMATIONS_TENANT_SQL, [tenantId]) : await client.query(CONFIRMATIONS_PERSON_SQL, [tenantId, personId, deviceIds]);
  counts.confirmations_expired = confirmations.rowCount ?? 0;

  // 5. Revisjon (faste koder og tall; aldri nøkkel, token, id-er fra andre organisasjoner eller fritekst utover den rensede begrunnelsen).
  await writeAudit(client, { tenant_id: tenantId, person_id: request.actor_person_id }, {
    type: DEVICE_TRUST_AUDIT_TYPES.devices_revoked_all,
    decision: "ALLOW",
    reason,
    payload: { scope: request.scope, correlation, ...counts }
  });
  // Nullstill variablene (transaksjonen slutter rett etter, men ingen senere setning skal arve dem).
  await client.query("SELECT set_config('jarvis.device_trust_reason', '', true)");
  await client.query("SELECT set_config('jarvis.device_trust_actor', '', true)");
  await client.query("SELECT set_config('jarvis.device_trust_correlation', '', true)");
  return { tenant_id: tenantId, ...counts };
}
