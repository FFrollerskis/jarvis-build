import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from "node:crypto";
import type pg from "pg";
import { DEVICE_TRUST_AUDIT_TYPES, DeviceKindSchema, STEP_UP_DEVICE_KINDS, deviceKindFromLegacyLabel, type DeviceKind, type DeviceKindSource, type DeviceTrustFacts, type DeviceTrustPolicy, type IdentityContext } from "@jarvis/contracts";
import type { ApproverDevice, DeviceRegistry } from "@jarvis/policy";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import { TrustAuditDedupe, postureEvidenceAggSql, trustCheck } from "./device-trust-gate.ts";
import { USABLE_MEMBERSHIP_SQL } from "./identity-service.ts";
// N-H1 (fiks-runde 2): egen importlinje (ikke i kontraktimporten over), så en stablet gren som utvider den linjen flettes uten konflikt
import { isNewDeviceId } from "@jarvis/contracts";
// WP-SECFIX2 (F1-5): egen importlinje for formålsbindingen av enhetsbeviset (ÉN delt meldingsbygger i kontraktene, ingen kopi her)
import { buildDeviceProofMessage, isDeviceProofPurpose, type DeviceProofPurpose } from "@jarvis/contracts";

/**
 * D-131b (uavhengig arkitektkontroll av PR #79, HEAD 72c4d0e - TOCTOU-funn):
 * DEN ENE fingerprint-funksjonen, brukt av `DeviceService`,
 * `SessionGrantService` og `DeviceEnrollmentService`. Tidligere fantes
 * identiske `sha256Hex()`-kopier i alle tre filene - harmløst for HASHING,
 * men et upåaktet sted en fremtidig endring kunne latt dem divergere. Delt
 * her (der nøkkelen selv leses) i stedet for i en fjerde fil.
 */
export function fingerprintPem(pem: string): string {
  return createHash("sha256").update(pem, "utf8").digest("hex");
}

/**
 * JARVIS-051: eneste nøkkeltype verifikatoren faktisk kan verifisere er Ed25519. Tidligere
 * ble enhver gyldig PEM akseptert ved innrullering, og en RSA-enhet leste senere som en
 * «ugyldig signatur» - en feil som først viste seg ved bruk. Validert nå, ved innrullering.
 */
export class UnsupportedDeviceKeyError extends Error {
  constructor(readonly keyType: string | undefined) {
    super(`unsupported_key_type:${keyType ?? "unknown"}`);
    this.name = "UnsupportedDeviceKeyError";
  }
}

/**
 * N-H1 (MC-4a fiks-runde 2): kastes av `registerDeviceOn` FØR noe skrives når en NY enhets-id er tom, inneholder NUL eller er lengre enn `DEVICE_ID_MAX_LENGTH` (btree-radgrensen: en lengre inkompressibel id kunne innrulles, men aldri tilbakekalles).
 * Innrullingsforespørselen avviser det samme som `malformed_request` lenge før; dette er forsvar i dybden for ALLE andre skrivere (`registerDeviceTrusted`, seeding, fremtidige kallere).
 */
export class InvalidDeviceIdError extends Error {
  constructor() {
    super("device_id_invalid");
    this.name = "InvalidDeviceIdError";
  }
}

/** Kastes når en tidligere tilbakekalt nøkkel forsøkes rullet inn på nytt (under hvilken som helst device_id). */
export class RevokedDeviceKeyError extends Error {
  constructor() {
    super("key_revoked");
    this.name = "RevokedDeviceKeyError";
  }
}

export function assertEd25519PublicKeyPem(pem: string): KeyObject {
  const key = createPublicKey(pem); // kaster på ugyldig PEM
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new UnsupportedDeviceKeyError(key.asymmetricKeyType);
  }
  return key;
}

/**
 * Enhetsidentitet (fase 8-fundament): enheter registreres server-side med
 * offentlig nøkkel (genereres på enheten - Secure Enclave på iPhone/Watch).
 * Klient-sendt device_id alene stoles aldri på: forhøyet auth_strength og
 * klasse D-godkjenninger krever signatur fra REGISTRERT enhetsnøkkel.
 */
/** Kastes av `issueChallenge()` når antallet utestående nonces er over grensen (JARVIS-063). */
export class ChallengeLimitError extends Error {
  constructor(readonly scope: "global") {
    super(`challenge_limit_exceeded:${scope}`);
    this.name = "ChallengeLimitError";
  }
}

/** WP-SECFIX2 (F1-5): kastes av `issueChallenge()` når formålet mangler eller ikke er i det lukkede settet - en challenge uten formål utstedes aldri (ruten avviser det med 400 før den kommer hit; dette er forsvar i dybden for alle andre kallere). */
export class DeviceProofPurposeError extends Error {
  constructor() {
    super("device_proof_purpose_invalid");
    this.name = "DeviceProofPurposeError";
  }
}

/**
 * WP-SECFIX2 (F1-5): hva forbrukeren av et enhetsbevis oppgir at beviset er til. `purpose` MÅ være det samme formålet challengen ble utstedt for (`/session/authorize` = `session`, `/voice/session/authorize` = `voice_session`,
 * innrullering med enhetsbevis = `enroll`). For `enroll` er `enrolled_key_sha256` SHA-256 (SPKI DER) av nøkkelen som skal innrulleres, og signaturen må være laget over nettopp den.
 */
export interface DeviceProofBinding {
  readonly purpose: DeviceProofPurpose;
  readonly enrolled_key_sha256?: string;
}

/** Øvre grenser for utestående (ikke-forbrukte, ikke-utløpte) nonces. Minnet er aldri ubegrenset. */
const MAX_OUTSTANDING_CHALLENGES = 5_000;
const MAX_OUTSTANDING_CHALLENGES_PER_DEVICE = 10;
const CHALLENGE_TTL_MS = 60_000;

/** Det en innrulling/seeding oppgir om en enhet. `kind` er den eldre fritekst-etiketten (informativ, ALDRI autoritet); typen er `device_kind`. */
export interface RegisterDeviceInput {
  device_id: string;
  kind: string;
  public_key_pem: string;
  /** Typen serveren har bestemt. Uten den utledes typen av etiketten (kun betrodd server-side seeding/tester; `DeviceEnrollmentService` gir alltid en eksplisitt type). */
  device_kind?: DeviceKind;
  device_kind_source?: DeviceKindSource;
  /**
   * WP-S1: kalleren har vurdert innrullingsreglene mot at enheten IKKE fantes (ingen låst målrad), så skrivingen MÅ være en ren innsetting: en rad som dukket opp i mellomtiden (en samtidig innrulling av samme `device_id`)
   * gir 0 rader (`false`) i stedet for å bli overskrevet med en type/nøkkel kalleren aldri vurderte mot den raden. Uten dette kunne et samtidig kappløp omgå «`device_proof` endrer aldri typen» og
   * «lavtillits-enhet kan ikke re-nøkle høytillits-enhet». Utelatt = som før (innsetting eller oppdatering).
   */
  insert_only?: boolean;
}

export interface LockedDeviceKey {
  fingerprint: string;
  device_kind: DeviceKind;
  device_kind_source: DeviceKindSource;
}

export interface EnrollmentTargetRow {
  /** Den eldre fritekst-etiketten (`devices.kind`), uendret. */
  label: string;
  has_key: boolean;
  /** WP-SECFIX2 (F10-4): avtrykket (`fingerprintPem`) av nøkkelen raden har NÅ, `null` for en nøkkelløs rad. Kun til revisjon (aldri nøkkelmaterialet). */
  key_fingerprint: string | null;
  revoked: boolean;
  device_kind: DeviceKind;
  device_kind_source: DeviceKindSource;
}

/** Bestemmer (type, kilde) som skal skrives. Eksplisitt type valideres mot den lukkede listen (kaster ved ugyldig); uten type utledes den av den eldre etiketten (`legacy_label` kun når etiketten er en kjent førstepartsverdi). */
function resolveRegisteredKind(device: RegisterDeviceInput): { device_kind: DeviceKind; device_kind_source: DeviceKindSource } {
  if (device.device_kind !== undefined) {
    const kind = DeviceKindSchema.parse(device.device_kind);
    const source: DeviceKindSource = kind === "legacy_unknown" ? "unclassified" : (device.device_kind_source ?? "trusted_provisioning");
    if (kind !== "legacy_unknown" && source === "unclassified") throw new Error("device_kind_source_inconsistent");
    return { device_kind: kind, device_kind_source: source };
  }
  const derived = deviceKindFromLegacyLabel(device.kind);
  return { device_kind: derived.device_kind, device_kind_source: derived.mapped ? "legacy_label" : "unclassified" };
}

export class DeviceService {
  /** WP-SECFIX2 (F1-5): `purpose` lagres sammen med challengen. En oppføring uten gyldig formål (kan ikke utstedes av denne koden; forsvar mot en eldre/feilaktig skriver) er ugyldig for ALLE forbrukere. */
  private readonly challenges = new Map<string, { device_id: string; purpose: DeviceProofPurpose; expires: number }>();

  constructor(private readonly pool: pg.Pool) {}

  /**
   * D-131 (uavhengig arkitektkontroll av PR #79, funn 2): skriver enhetsraden
   * PÅ EN EKSISTERENDE TRANSAKSJONSKLIENT, og gjør INGEN autorisasjon i det
   * hele tatt. Kalleren MÅ ha bevist innrullerings-autoritet først - se
   * `DeviceEnrollmentService`, som er den ENESTE nettverksnære veien hit.
   *
   * EIERSKAPSGARDEN (`WHERE devices.tenant_id = ... AND devices.person_id = ...`
   * på `DO UPDATE`) er ny og gjelder ALLE kallere, også betrodde: en
   * `device_id` som allerede tilhører en annen person/tenant kan ALDRI
   * overtas ved å skrive en ny `public_key_pem`. Den gamle `ON CONFLICT
   * (device_id) DO UPDATE SET public_key_pem = $5` gjorde nettopp det.
   *
   * Returnerer `false` når garden slo inn (0 rader) - kalleren avgjør om det
   * skal bli et avslag eller en feil.
   */
  async registerDeviceOn(
    client: pg.PoolClient,
    principal: { tenant_id: string; person_id: string },
    device: RegisterDeviceInput
  ): Promise<boolean> {
    if (!isNewDeviceId(device.device_id)) throw new InvalidDeviceIdError(); // N-H1: ingen enhetsrad med en id som ikke kan tilbakekalles (btree-radgrensen), uansett kaller
    assertEd25519PublicKeyPem(device.public_key_pem); // valider PEM OG nøkkeltype før lagring
    if (await this.isKeyRevokedOn(client, principal.tenant_id, device.public_key_pem)) {
      throw new RevokedDeviceKeyError();
    }
    const resolved = resolveRegisteredKind(device);
    let result;
    try {
      // WP-S1: typen (`device_kind`) og hvem som bestemte den skrives KUN herfra. Databasevakten (migrasjon 149, `devices_kind_guard`) avviser enhver annen UPDATE som endrer typen; variabelen settes
      // KUN rett rundt denne ene setningen og nullstilles umiddelbart (den er transaksjonslokal). Kalleren har allerede vurdert innrullingsreglene (`DeviceEnrollmentService`) eller er betrodd (`registerDeviceTrusted`).
      await client.query("SELECT set_config('jarvis.device_kind_change', 'on', true)");
      const conflict = device.insert_only === true
        ? "ON CONFLICT (device_id) DO NOTHING"
        : `ON CONFLICT (device_id) DO UPDATE
           SET public_key_pem = EXCLUDED.public_key_pem, kind = EXCLUDED.kind,
               device_kind = EXCLUDED.device_kind, device_kind_source = EXCLUDED.device_kind_source
         WHERE devices.tenant_id = EXCLUDED.tenant_id AND devices.person_id = EXCLUDED.person_id
           AND devices.revoked_at IS NULL`;
      result = await client.query(
        `INSERT INTO devices (device_id, tenant_id, person_id, kind, public_key_pem, device_kind, device_kind_source)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ${conflict}
         RETURNING device_id`,
        [device.device_id, principal.tenant_id, principal.person_id, device.kind, device.public_key_pem, resolved.device_kind, resolved.device_kind_source]
      );
    } catch (err) {
      // En kolliderende rad i en ANNEN tenant er ikke synlig under RLS, så
      // Postgres avviser `ON CONFLICT DO UPDATE` mot den med en RLS-/unik-feil
      // i stedet for å returnere 0 rader. Begge betyr det SAMME for oss -
      // `device_id` er opptatt av en annen prinsipal - og begge må bli et
      // avslag, aldri en 500 som lekker at ID-en finnes et annet sted.
      const code = (err as { code?: string }).code;
      if (code === "42501" || code === "23505" || code === "23503") {
        return false;
      }
      throw err;
    } finally {
      await client.query("SELECT set_config('jarvis.device_kind_change', '', true)").catch(() => undefined);
    }
    if (!result.rowCount) {
      return false;
    }
    await writeAudit(
      client,
      { tenant_id: principal.tenant_id, person_id: principal.person_id, device_id: device.device_id },
      { type: "device.registered", payload: { device_id: device.device_id, kind: device.kind, device_kind: resolved.device_kind } }
    );
    return true;
  }

  /**
   * BETRODD server-side seeding/provisjonering (tester, `seedOwner()`-lignende
   * oppsett). Gjør INGEN autorisasjon - navnet sier det, slik at ingen
   * fremtidig rute kobler den til nettverket ved et uhell. Nettverksveien er
   * `DeviceEnrollmentService.enroll()`, som krever eksplisitt eier-/bootstrap-
   * autoritet.
   *
   * Kaller BEVISST ikke `SessionGrantService.revokeForDeviceOn()`: den er for
   * NØKKELROTASJON på en enhet som allerede kan ha utestående grants, og den
   * hører hjemme i innrulleringsstien. Utestående grants blir uansett ugyldige
   * strukturelt, fordi `SessionGrantService.verify()` sammenligner mot
   * nøkkelens fingerprint slik den står NÅ.
   */
  async registerDeviceTrusted(identity: IdentityContext, device: RegisterDeviceInput): Promise<void> {
    const written = await withTenantTransaction(this.pool, identity.tenant_id, (client) =>
      this.registerDeviceOn(client, identity, device)
    );
    if (!written) {
      throw new Error(`device_owned_by_other_principal: ${device.device_id}`);
    }
  }

  /**
   * JARVIS-050: PERMANENT tilbakekalling av en enhet, på en eksisterende transaksjonsklient.
   * Raden låses (`FOR UPDATE`), nøkkelen fjernes OG fingerprinten lagres i `revoked_device_keys`
   * (samme nøkkel kan ikke rulles inn igjen under en ny device_id), og `revoked_at` settes
   * (`registerDeviceOn()` nekter å skrive en revokert rad på nytt). Returnerer `false` når enheten
   * ikke finnes i tenanten; er den allerede revokert er kallet idempotent (`true`).
   */
  async revokeDeviceKeyOn(
    client: pg.PoolClient,
    principal: { tenant_id: string; device_id: string },
    reason: string
  ): Promise<boolean> {
    const row = await client.query(
      "SELECT public_key_pem, revoked_at FROM devices WHERE device_id = $1 AND tenant_id = $2 FOR UPDATE",
      [principal.device_id, principal.tenant_id]
    );
    const device = row.rows[0] as { public_key_pem: string | null; revoked_at: Date | null } | undefined;
    if (!device) {
      return false;
    }
    if (device.revoked_at !== null) {
      return true;
    }
    const fingerprint = device.public_key_pem ? fingerprintPem(device.public_key_pem) : null;
    await client.query(
      `UPDATE devices SET revoked_at = now(), revoked_key_fingerprint = $3, revoked_reason = $4, public_key_pem = NULL
        WHERE device_id = $1 AND tenant_id = $2`,
      [principal.device_id, principal.tenant_id, fingerprint, reason]
    );
    if (fingerprint) {
      await client.query(
        `INSERT INTO revoked_device_keys (tenant_id, key_fingerprint, device_id, reason)
         VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, key_fingerprint) DO NOTHING`,
        [principal.tenant_id, fingerprint, principal.device_id, reason]
      );
    }
    return true;
  }

  /** `true` hvis nøkkelen (fingerprint) tidligere er tilbakekalt i denne tenanten. */
  async isKeyRevokedOn(client: pg.PoolClient, tenantId: string, publicKeyPem: string): Promise<boolean> {
    const result = await client.query(
      "SELECT 1 FROM revoked_device_keys WHERE tenant_id = $1 AND key_fingerprint = $2",
      [tenantId, fingerprintPem(publicKeyPem)]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** `true` hvis `device_id` finnes i tenanten og er tilbakekalt. */
  async isDeviceRevokedOn(client: pg.PoolClient, tenantId: string, deviceId: string): Promise<boolean> {
    const result = await client.query(
      "SELECT 1 FROM devices WHERE device_id = $1 AND tenant_id = $2 AND revoked_at IS NOT NULL",
      [deviceId, tenantId]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Challenge-respons: klienten signerer en engangs-nonce med enhetsnøkkelen. WP-SECFIX2 (F1-5): challengen utstedes FOR ET FORMÅL (`session`, `voice_session` eller `enroll`), som lagres sammen med den; det klienten signerer er den domeneskilte
   * meldingen (`buildDeviceProofMessage` i kontraktene), ikke den rå strengen. Mangler formålet eller er det ukjent, utstedes ingenting (`DeviceProofPurposeError`).
   */
  issueChallenge(deviceId: string, purpose: DeviceProofPurpose): string {
    if (!isDeviceProofPurpose(purpose)) throw new DeviceProofPurposeError();
    const now = Date.now();
    // Utløpte nonces ryddes FØR grensen sjekkes - ellers ville en rolig periode
    // etter et flom-forsøk fortsatt vært avvist.
    const mine: string[] = [];
    for (const [nonce, entry] of this.challenges) {
      if (entry.expires < now) {
        this.challenges.delete(nonce);
      } else if (entry.device_id === deviceId) {
        mine.push(nonce);
      }
    }
    // Per enhet EVIKTES den eldste i stedet for å avvise: ellers kunne en
    // uautentisert klient som kjenner en device_id låse eieren ute fra å få
    // en nonce (DoS). Map bevarer innsettingsrekkefølgen, så `mine[0]` er eldst.
    while (mine.length >= MAX_OUTSTANDING_CHALLENGES_PER_DEVICE) {
      this.challenges.delete(mine.shift() as string);
    }
    if (this.challenges.size >= MAX_OUTSTANDING_CHALLENGES) {
      throw new ChallengeLimitError("global");
    }
    const challenge = `chal-${randomUUID()}`;
    this.challenges.set(challenge, { device_id: deviceId, purpose, expires: now + CHALLENGE_TTL_MS });
    return challenge;
  }

  /**
   * Fingerprint av nøkkelen som FAKTISK verifiserte signaturen, eller `null`
   * ved avslag (auth_strength kan heves når resultatet ikke er `null`).
   *
   * D-131b (uavhengig arkitektkontroll av PR #79, HEAD 72c4d0e - TOCTOU-funn):
   * denne metoden kjører i SIN EGEN transaksjon, atskilt i tid fra enhver
   * senere mutasjon (sesjon/grant/innrullering/rotasjon) som stoler på
   * resultatet. Tidligere returnerte den kun `boolean`, og kalleren utstedte
   * et bevis mot HVA ENN NØKKEL SOM STO I RADEN på et SENERE tidspunkt - roterte
   * nøkkelen i mellomtiden, kunne en forespørsel signert med den GAMLE nøkkelen
   * ende opp med et bærer-bevis fingerprintet til den NYE. Ved å returnere
   * fingerprinten av den NØYAKTIGE nøkkelen som ble brukt her, kan kalleren
   * (`authorizeProvenDevice()`/`DeviceEnrollmentService.enroll()`) låse og
   * lese raden PÅ NYTT inne i sin egen mutasjonstransaksjon og kreve et EKSAKT
   * fingerprint-treff FØR noen skriving - se de filene for resten av lukkingen.
   *
   * D-123 (Q-32 punkt 2): valgfri `personId` binder beviset til en PÅSTÅTT
   * eier. Uten den svarer metoden kun på «holder noen den private nøkkelen til
   * enhet X?», og en kaller som holder sin EGEN registrerte enhetsnøkkel kunne
   * derfor bevise enheten mens den påsto en ANNEN persons `person_id`.
   *
   * WP-SECFIX2 (F1-5): `binding` er FORBRUKERENS formål (og for `enroll` nøkkelavtrykket). Challengen forbrukes ved første forsøk fra riktig enhet, og den er kun gyldig for formålet den ble utstedt for: et annet formål (eller en
   * oppføring uten gyldig lagret formål) gir `null` og brenner challengen. Det som verifiseres er den domeneskilte meldingen (`buildDeviceProofMessage`), aldri den rå strengen: en signatur over bare challengen (gammelt format) er ugyldig.
   * `binding` står FØR `personId` med vilje: et gammelt kall `(tenant, device, challenge, signature, person)` kompilerer ikke og gir ved kjøring `null` (aldri en stille aksept).
   */
  async verifyChallenge(
    tenantId: string,
    deviceId: string,
    challenge: string,
    signatureB64: string,
    binding: DeviceProofBinding,
    personId?: string
  ): Promise<string | null> {
    const pending = this.challenges.get(challenge);
    if (!pending || pending.device_id !== deviceId || pending.expires < Date.now()) {
      return null;
    }
    this.challenges.delete(challenge); // engangs - replay av challenge er umulig
    // F1-5: formålet er bestemt ved utstedelsen. Forbrukeren må oppgi det SAMME; ellers er beviset ikke til dette formålet (og er brent).
    if (typeof binding !== "object" || binding === null || !isDeviceProofPurpose(pending.purpose) || pending.purpose !== binding.purpose) {
      return null;
    }
    let message: string;
    try {
      message = buildDeviceProofMessage({ purpose: pending.purpose, challenge, ...(binding.enrolled_key_sha256 !== undefined ? { enrolled_key_sha256: binding.enrolled_key_sha256 } : {}) });
    } catch {
      return null; // en melding som ikke kan bygges entydig (feil nøkkelavtrykk for formålet) er et ugyldig bevis
    }
    const proven = await this.publicKeyFromDb(tenantId, deviceId, personId);
    if (!proven) {
      return null;
    }
    try {
      const ok = verify(null, Buffer.from(message, "utf8"), proven.key, Buffer.from(signatureB64, "base64"));
      return ok ? proven.fingerprint : null;
    } catch {
      return null;
    }
  }

  /**
   * D-131b: lås OG les enhetens registrerte nøkkel PÅ NYTT, INNE I kallerens
   * egen mutasjonstransaksjon - den andre halvparten av TOCTOU-lukkingen over.
   * `FOR UPDATE` holder raden låst til transaksjonen committer eller ruller
   * tilbake, slik at en SAMTIDIG rotasjon/tilbakekalling for SAMME enhet må
   * vente til denne autorisasjonen er avgjort (og omvendt) - de kan aldri
   * interleaves. Returnerer `null` når enheten mangler nøkkel (tilbakekalt)
   * ELLER ikke tilhører den påståtte person/tenant - kalleren skiller ikke på
   * de to, av samme "aldri lekk hvorfor"-grunn som `checkAuthorizationOn()`.
   */
  async lockDeviceKeyOn(
    client: pg.PoolClient,
    principal: { tenant_id: string; person_id: string; device_id: string }
  ): Promise<LockedDeviceKey | null> {
    // WP-S1: enhetstypen leses i SAMME låste lesing som nøkkelen. Autorisasjonskjernen vurderer kanalbindingen mot DENNE verdien (aldri en separat, senere lesing), så en samtidig typeendring serialiseres mot
    // autorisasjonen akkurat som en samtidig nøkkelrotasjon (D-131b).
    const result = await client.query(
      `SELECT public_key_pem, device_kind, device_kind_source FROM devices
        WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 AND revoked_at IS NULL FOR UPDATE`,
      [principal.device_id, principal.tenant_id, principal.person_id]
    );
    const row = result.rows[0] as { public_key_pem: string | null; device_kind: DeviceKind; device_kind_source: DeviceKindSource } | undefined;
    return row?.public_key_pem ? { fingerprint: fingerprintPem(row.public_key_pem), device_kind: row.device_kind, device_kind_source: row.device_kind_source } : null;
  }

  /**
   * WP-S1 (K3): leser OG låser (`FOR UPDATE`) MÅLRADEN en innrulling skal skrive, med typen og kilden, så innrullingsreglene (kan typen endres? kan denne enheten re-nøkles av den autoriserende enheten?) vurderes mot
   * raden slik den står når skrivingen skjer - aldri en ulåst lesing som en samtidig innrulling kan gjøre foreldet. Returnerer `null` hvis enheten ikke finnes for (tenant, person). Kalles ETTER billett-konsumeringen
   * (samme låsrekkefølge som `FamilyService.endMembership`: billett før enhetsrad).
   */
  async lockEnrollmentTargetOn(
    client: pg.PoolClient,
    principal: { tenant_id: string; person_id: string; device_id: string }
  ): Promise<EnrollmentTargetRow | null> {
    const result = await client.query(
      `SELECT kind, public_key_pem, revoked_at, device_kind, device_kind_source FROM devices
        WHERE device_id = $1 AND tenant_id = $2 AND person_id = $3 FOR UPDATE`,
      [principal.device_id, principal.tenant_id, principal.person_id]
    );
    const row = result.rows[0] as { kind: string; public_key_pem: string | null; revoked_at: Date | null; device_kind: DeviceKind; device_kind_source: DeviceKindSource } | undefined;
    return row
      ? {
        label: row.kind, has_key: Boolean(row.public_key_pem), key_fingerprint: row.public_key_pem ? fingerprintPem(row.public_key_pem) : null,
        revoked: row.revoked_at !== null, device_kind: row.device_kind, device_kind_source: row.device_kind_source
      }
      : null;
  }

  /**
   * WP-G2c (D-483, JARVIS-113 j): FELLES, DETERMINISTISK LÅSREKKEFØLGE for alle veier som låser mer enn én enhetsrad i samme transaksjon. Låser (`FOR UPDATE`) de EKSISTERENDE radene i `deviceIds` som tilhører
   * (tenant, person), i STIGENDE `device_id` - i ÉN setning (`LockRows` ligger over `Sort`, så radene låses i den sorterte rekkefølgen), med SAMME `ORDER BY device_id` (databasens kollasjon) som fjerningen fra en familiesirkel bruker når den
   * tilbakekaller personens enheter én for én. Uten en felles rekkefølge kunne en `device_proof`-innrullering som låser den autoriserende enheten D1 og så skriver/roterer en eksisterende enhet D2, mot en fjerning som låser D2 før D1
   * (D2 sorterer før D1), vente på hverandres rader (Postgres 40P01; hele transaksjonen rullet tilbake, men fjerningen - en sikkerhetskontroll - feilet). Radene låses uavhengig av `revoked_at` (kun rekkefølgen er poenget;
   * `lockDeviceKeyOn` leser og verifiserer nøkkelen etterpå). Ingen autentiseringslogikk er endret: dette er kun rekkefølgen radlåsene tas i.
   */
  async lockDeviceRowsOn(
    client: pg.PoolClient,
    principal: { tenant_id: string; person_id: string },
    deviceIds: readonly string[]
  ): Promise<void> {
    const ids = [...new Set(deviceIds)];
    if (ids.length === 0) return;
    await client.query(
      `SELECT device_id FROM devices WHERE tenant_id = $1 AND person_id = $2 AND device_id = ANY($3::text[]) ORDER BY device_id FOR UPDATE`,
      [principal.tenant_id, principal.person_id, ids]
    );
  }

  /**
   * Fiks-runde 1 (A-L3): antall AKTIVE enheter i tenanten med en step-up-type som kun er utledet av en gammel, klient-oppgitt etikett (`device_kind_source = 'legacy_label'`). Vises i `stepup_binding` i `/infra/status`
   * (kun for eieren), og runbooken krever 0 (eller en eksplisitt akseptert liste) FØR `enforce`. WP-SECFIX2: tellingen omfatter også step-up-rader hvis siste innrullering var en annen enhets `device_proof` (se kroppen). Predikatet for `legacy_label`-delen er `isUnreviewedStepUpDevice` i kontraktene (typelisten kommer derfra, aldri en kopi her); en databasetest
   * låser at SQL-en og funksjonen gir samme svar for alle kombinasjoner av type, kilde og tilbakekalling. Tenant-RLS gjelder (`withTenantTransaction`).
   */
  async countUnreviewedStepUpDevices(tenantId: string): Promise<number> {
    // WP-SECFIX2 (F10-1 ledd e): en aktiv step-up-rad telles også når den SISTE innrullingen (`device.enrolled`) av raden var et `device_proof` som IKKE kom fra raden selv (`authorizing_device_id` mangler eller er en annen enhet). Slik
    // skrev koden før WP-SECFIX2 (i `observe`) en rad som var re-nøklet - eller en nøkkelløs seed-rad som var tatt i bruk - av en annen enhets signatur, uten at kilden sa `legacy_label`. En senere billett-innrullering (eierens
    // handling) eller en egen rotasjon blir den siste hendelsen og rydder raden. `DISTINCT ON` leser tenantens `device.enrolled`-hendelser ÉN gang (ingen korrelert delspørring pr enhet).
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `WITH latest_enrollment AS (
           SELECT DISTINCT ON (device_id) device_id, payload FROM audit_events
            WHERE tenant_id = $1 AND type = 'device.enrolled' AND device_id IS NOT NULL
            ORDER BY device_id, audit_id DESC
         )
         SELECT (count(*))::int AS n FROM devices d
           LEFT JOIN latest_enrollment le ON le.device_id = d.device_id
          WHERE d.tenant_id = $1 AND d.revoked_at IS NULL AND d.device_kind = ANY($2::text[])
            AND (
              d.device_kind_source = 'legacy_label'
              OR (le.payload->>'enrollment_method' = 'device_proof' AND COALESCE(le.payload->>'authorizing_device_id', '') <> d.device_id)
            )`,
        [tenantId, [...STEP_UP_DEVICE_KINDS]]
      )
    );
    // Kun et heltall (eller en streng med bare sifre, som pg kan levere) godtas: `Number(null)` er 0, og et uleselig svar skal aldri se ut som «0 uvurderte».
    const raw = (result.rows[0] as { n: unknown } | undefined)?.n;
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("unreviewed_step_up_count_unreadable");
    return n;
  }

  private async publicKeyFromDb(
    tenantId: string,
    deviceId: string,
    personId?: string
  ): Promise<{ key: KeyObject; fingerprint: string } | null> {
    // Tenant-RLS gjelder allerede via `withTenantTransaction`; `person_id`
    // legges på som et EKSPLISITT predikat når kalleren har oppgitt en påstått
    // eier, slik at en enhet i riktig tenant men hos feil person ikke kan
    // bevise seg. En enhet uten `public_key_pem` (tilbakekalt) gir `null`.
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      personId === undefined
        ? client.query("SELECT public_key_pem FROM devices WHERE device_id = $1 AND revoked_at IS NULL", [deviceId])
        : client.query("SELECT public_key_pem FROM devices WHERE device_id = $1 AND person_id = $2 AND revoked_at IS NULL", [
            deviceId,
            personId
          ])
    );
    const pem = (result.rows[0] as { public_key_pem: string | null } | undefined)?.public_key_pem;
    return pem ? { key: createPublicKey(pem), fingerprint: fingerprintPem(pem) } : null;
  }
}

/**
 * DB-basert enhetsregister for Policy Gateway (tenant-RLS gjelder).
 *
 * JARVIS-050/051: oppslaget gjøres MOT DATABASEN ved HVER verifisering - ingen cache. En revokert
 * enhet slutter dermed å kunne godkjenne umiddelbart, i ALLE prosesser (api og worker), uten at
 * noen må huske å kalle `refresh()`. `tenantId`-argumentet beholdes kun for bakoverkompatibilitet;
 * oppslaget er alltid bundet til tenanten i selve forespørselen (flertenant).
 */
export interface PgDeviceRegistryOptions {
  /**
   * WP-MC2 fiks-runde 1 (M1): `true` (kun eksakt; `main.ts` og `worker-main.ts` gir `mcMembership.identity`, som er `{}` med flagget AV) = godkjenneren må ha et BRUKBART medlemskap (`USABLE_MEMBERSHIP_SQL`): et suspendert, tilbakekalt,
   * utløpt eller ikke-startet medlem, og eieren av en organisasjon som ikke tar imot sesjoner, er ikke lenger en gyldig klasse D-godkjenner. Uten opsjonen kjører oppslaget ordrett main-SQL.
   */
  membershipV2?: boolean | undefined;
  /**
   * WP-MC7 (HF3 MC-7, lukker MC-4a sin PARTIAL for `approverFor`): enhetens tillit (MC-4a-tabellen, klasse D = en `signed` handling) for en godkjenner. `enforce` = en enhet som ikke tåler klasse D (`limited`, tilbakekalt, posture mangler/foreldet) er ikke
   * en gyldig godkjenner (`undefined` = ukjent enhet) og avslaget revideres (`device.trust_denied`, overflate `approver`), og `is_owner` er den EFFEKTIVE eieren (typede roller vinner: en revisor med den eldre `owner`-etiketten er ikke eier; B-M4); `observe` = ingen endring, kun
   * `device.trust_would_deny` (høyst én gang pr vindu). Uten opsjonen (flagget `JARVIS_MC_AUTHORITY_V2` AV) kjører oppslaget ordrett main-SQL, og i `observe` er kun tillitskolonnene lagt til. Gjelder v1-godkjenninger; v2 leser tilliten i sitt eget register (`PgApproverRegistryV2`).
   */
  approverTrust?: { readonly mode: "observe" | "enforce"; readonly policy: DeviceTrustPolicy } | undefined;
}

/**
 * WP-MC7: tillitskolonnene `approverFor` leser KUN med `approverTrust` (tilstand, typekilde og lagret evidens, i SAMME setning) og uttrekket av dem. Bevisst utenfor `approverFor`-kroppen: A-I3 (wps1-runbook) fester at selve oppslaget ikke leser enhetens type,
 * og tillitsfaktaene (MC-4a) er ikke typen: `device_kind_source` er kun grunnlaget for den utledede innrullingsmåten (`deriveEnrollmentEvidence`).
 */
const APPROVER_TRUST_COLUMNS = `, d.trust_state, d.device_kind_source, ${postureEvidenceAggSql("d.tenant_id", "d.device_id")} AS posture_evidence`;

function approverTrustFacts(row: Record<string, unknown>): DeviceTrustFacts {
  return { state: row["trust_state"], device_kind_source: row["device_kind_source"], evidence: row["posture_evidence"] };
}

/** `is_owner` ordrett som main: den eldre rolleetiketten alene. Brukes uten `approverTrust` og i `observe` (ingen atferdsendring). */
const LEGACY_OWNER_SQL = "(pt.role = 'owner')";
/**
 * WP-MC7 fiks-runde 1 (B-M4, OS8 på v1-stien): `is_owner` som EFFEKTIV eier, KUN under `approverTrust` i `enforce`. Typede roller (`org_roles`) VINNER (samme regel som `effectiveOrgRoles` og `OWNER_SQL` i medlemskapstjenesten): en person med
 * `org_roles = {viewer_auditor}` og den eldre etiketten `role = 'owner'` (standardverdien) er IKKE eier og kan ikke godkjenne via v1-stien (v2 nekter dem allerede). Uten typede roller (tom liste, rader fra før MC-2) gjelder kun den eldre `owner`-etiketten.
 */
const EFFECTIVE_OWNER_SQL = "('owner' = ANY(pt.org_roles) OR (cardinality(pt.org_roles) = 0 AND pt.role = 'owner'))";

export class PgDeviceRegistry implements DeviceRegistry {
  private readonly membershipV2: boolean;
  private approverTrust: PgDeviceRegistryOptions["approverTrust"];
  private readonly trustDedupe = new TrustAuditDedupe();

  constructor(
    private readonly pool: pg.Pool,
    _legacyTenantId?: string,
    options: PgDeviceRegistryOptions = {}
  ) {
    this.membershipV2 = options.membershipV2 === true;
    this.approverTrust = options.approverTrust;
  }

  /** Bakoverkompatibel no-op: det finnes ingen cache å friske opp. */
  async refresh(): Promise<void> {
    return;
  }

  /**
   * WP-MC7: slår på MC-4a-tilliten for godkjennere ETTER konstruksjonen, så oppstartskoblingen i api og worker beholder konstruktørkallet ordrett (`new PgDeviceRegistry(pool, tenant, mcMembership.identity)`). Kalles ÉN gang ved oppstart, FØR første forespørsel
   * (`authorityV2.applyToDevices`); med flagget AV kalles den aldri.
   */
  setApproverTrust(trust: NonNullable<PgDeviceRegistryOptions["approverTrust"]>): void {
    this.approverTrust = trust;
  }

  async approverFor(deviceId: string, tenantId: string): Promise<ApproverDevice | undefined> {
    const trust = this.approverTrust;
    const result = await withTenantTransaction(this.pool, tenantId, (client) =>
      client.query(
        `SELECT d.public_key_pem, d.tenant_id, d.person_id, ${trust?.mode === "enforce" ? EFFECTIVE_OWNER_SQL : LEGACY_OWNER_SQL} AS is_owner${trust === undefined ? "" : APPROVER_TRUST_COLUMNS}
           FROM devices d
           JOIN person_tenants pt ON pt.person_id = d.person_id AND pt.tenant_id = d.tenant_id
          WHERE d.device_id = $1 AND d.tenant_id = $2 AND d.revoked_at IS NULL AND d.public_key_pem IS NOT NULL${this.membershipV2 ? ` AND ${USABLE_MEMBERSHIP_SQL}` : ""}`,
        [deviceId, tenantId]
      )
    );
    const row = result.rows[0] as
      | ({ public_key_pem: string; tenant_id: string; person_id: string; is_owner: boolean } & Record<string, unknown>)
      | undefined;
    if (!row) {
      return undefined;
    }
    let key: KeyObject;
    try {
      key = assertEd25519PublicKeyPem(row.public_key_pem);
    } catch {
      return undefined;
    }
    if (trust !== undefined) {
      // Klasse D = en `signed` handling: tabellen i MC-4a (`limited` signerer aldri D, `revoked` aldri, posture må finnes og være fersk). Fail closed: manglende fakta er `revoked`.
      const nowMs = Date.now();
      const check = trustCheck(trust, approverTrustFacts(row), "signed", nowMs, "approver");
      if (!check.allowed) {
        const enforce = trust.mode === "enforce";
        if (enforce || this.trustDedupe.shouldWrite(`${tenantId}|${deviceId}|${check.cls}|${check.reason}|approver`, nowMs)) {
          try {
            await withTenantTransaction(this.pool, tenantId, (client) =>
              writeAudit(client, { tenant_id: tenantId, person_id: row.person_id, device_id: deviceId }, {
                type: enforce ? DEVICE_TRUST_AUDIT_TYPES.denied : DEVICE_TRUST_AUDIT_TYPES.would_deny, decision: enforce ? "DENY" : "ALLOW", reason: check.reason, payload: check.payload
              })
            );
          } catch {
            // revisjonen er best-effort: en feil her kan aldri endre avgjørelsen (enforce nekter uansett)
          }
        }
        if (enforce) return undefined;
      }
    }
    return { key, tenant_id: row.tenant_id, person_id: row.person_id, is_owner: row.is_owner };
  }
}

/** Push-varsling bak adapter. APNs krever Apple-miljø - skallet er UVERIFISERT. */
export interface PushAdapter {
  readonly name: string;
  send(deviceId: string, title: string, body: string): Promise<void>;
}

export class FakePushAdapter implements PushAdapter {
  readonly name = "fake-push";
  readonly sent: Array<{ deviceId: string; title: string; body: string }> = [];
  async send(deviceId: string, title: string, body: string): Promise<void> {
    this.sent.push({ deviceId, title, body });
  }
}

export class ApnsPushAdapter implements PushAdapter {
  readonly name = "apns";
  async send(): Promise<void> {
    throw new Error("apns_unverified: krever Apple-utviklerkonto og p8-noekkel (fase 8-klientmiljoe)");
  }
}
