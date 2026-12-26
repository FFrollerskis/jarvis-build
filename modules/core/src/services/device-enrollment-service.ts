import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import {
  DEVICE_TRUST_AUDIT_TYPES,
  DeviceEnrollmentRequestSchema,
  DeviceKindSchema,
  EnrollableDeviceKindSchema,
  deviceKeyDigestFromPem,
  deviceKindFromLegacyLabel,
  deviceKindHoldsStepUpChannel,
  deviceKindSourceIsVerified,
  displayKindLabel,
  isNewDeviceId,
  type DeviceEnrollmentDenialReason,
  type DeviceEnrollmentRequest,
  type DeviceKind,
  type DeviceKindSource,
  type DeviceTrustDenialReason,
  type EnrollableDeviceKind
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { writeAudit } from "./audit-writer.ts";
import type { ChannelBindingMode } from "./device-authority.ts";
import { trustCheck, writeTrustObservation, type DeviceTrustGate } from "./device-trust-gate.ts";
import {
  InvalidDeviceIdError, RevokedDeviceKeyError, UnsupportedDeviceKeyError, canonicalDeviceKeyPem, fingerprintPem, type DeviceService
} from "./device-service.ts";
import { USABLE_MEMBERSHIP_SQL } from "./identity-service.ts";
import type { SessionGrantService } from "./session-grant-service.ts";

/**
 * D-131b (uavhengig arkitektkontroll av PR #79, HEAD 72c4d0e - TOCTOU-funn):
 * SAMME sårbarhetsklasse som i `device-authority.ts` fantes her også.
 * `verifyChallenge()` (for `device_proof`-innrulleringsveien) kjørte i sin
 * EGEN transaksjon, atskilt i tid fra selve innrulleringstransaksjonen under.
 * Roterte den AUTORISERENDE enhetens nøkkel i vinduet mellom de to, kunne et
 * bevis signert med den GAMLE nøkkelen fortsatt autorisere at en NY enhet ble
 * lagt til (eller at NØKKELEN PÅ SEG SELV ble rotert igjen) - reviewen kalte
 * dette "proof from a just-replaced key can race a new device/key mutation".
 * Lukket identisk med `device-authority.ts`: `enroll()` låser (`FOR UPDATE`)
 * og leser den autoriserende enhetens rad PÅ NYTT som sitt FØRSTE steg inne i
 * innrulleringstransaksjonen, og krever et EKSAKT fingerprint-treff mot det
 * `verifyChallenge()` faktisk beviste FØR billett-konsumering, enhetsskriving
 * eller grant-tilbakekalling.
 */

/**
 * WP-S1 (JARVIS-111, Q-71): ENHETSTYPEN SETTES KUN AV SERVEREN. Kanalbindingen (`device-authority.ts`) er verdiløs hvis en klient selv kan velge typen sin ved innrulling, eller hvis en lavtillits-enhet kan overta en
 * høytillits-enhet. Derfor:
 *   1. Typen (`devices.device_kind`) kommer fra INNRULLINGSBILLETTEN (`device_enrollment_tickets.device_kind`, valgt av eieren når billetten utstedes via CLI-en med `--kind`). Klientens `device.kind` er en
 *      PÅSTÅTT etikett: den er valgfri, aldri autoritet, og en avvikende verdi revideres kun. En billett uten type («ikke angitt») beholder en eksisterende enhets type, ellers `legacy_unknown`.
 *   2. `device_proof` endrer ALDRI typen: en NY enhet blir `legacy_unknown` (ingen step-up-evne), og en eksisterende rad kan ikke berøres av et bevis alene (regel E1, punkt 4). Å endre typen på en eksisterende enhet krever en billett (en eier-handling på
 *      vertsmaskinen med admin-databasetilgang = break-glass-veien; databasevakten `devices_kind_guard` avviser alle andre veier).
 *   3. REGEL R-B (utvidet i fiks-runde 1, A-L2). Å vitne for en ANNEN EKSISTERENDE enhet via `device_proof` krever (a) at den autoriserende enheten selv har en step-up-kanal i typen: en enhet uten (Watch, tale,
 *      Telegram, tjeneste, `legacy_unknown`) kan KUN vitne for seg selv eller for nye enheter (som blir `legacy_unknown`), aldri for noen annen eksisterende enhet, heller ikke de nøkkelløse seed-radene
 *      (`jarvis-core`/talegateway: ellers kunne en kompromittert Watch få en `signed`-økt på `system`/`voice`), og (b) når MÅLET har en step-up-kanal: at den autoriserende enhetens type er VERIFISERT
 *      (`device_kind_source` = `enrollment_ticket`/`trusted_provisioning`, ikke `legacy_label`/`unclassified`: ellers kunne en enhet plantet via hullet før WP-S1, med en klient-oppgitt etikett som ga den en
 *      step-up-type, overta eierens verifiserte iPhone). R-B alene har ingen innvending mot at en enhet vitner for seg selv (regel E1 under avslår det likevel). I `observe` (standard) tillater R-B det og revideres som
 *      `device.enrollment_would_deny`; i `enforce` nektes det (`authorizing_device_kind_not_allowed`); nyttelasten sier hvilken regel (`rule`) og kildene.
 *   4. WP-SECFIX2 (F10-1, regel E1, ALLE moduser; fiksrunde 1: også enhetens EGEN rad): `device_proof` kan KUN opprette en NY enhetsrad. Å bytte nøkkel på en EKSISTERENDE rad (en annen enhets, enhetens egen eller en nøkkelløs seed-rad)
 *      krever eierens billett (`enrollment_ticket_required`), uansett modus: en enhet kan ikke bytte nøkkel uten eierens billett, og tillit (grants, step-up) følger aldri med en ny nøkkel uten eierens handling. En billett bundet
 *      til én rad (`--device`) gjelder bare den raden; en billett uten `--device` gjelder personen (eierens bærer-token) og kan brukes mot enhver rad hos personen. R-B alene (kun `enforce`) var ikke nok i `observe`. Når R-B også
 *      ville nektet, skrives `device.enrollment_would_deny` sammen med avslaget.
 *   5. WP-SECFIX20, ALLE moduser: et bevis oppretter bare en NY enhet når den godkjennende enhetens type har step-up-kanal og typekilden er verifisert (`authorizing_device_kind_not_allowed`). Godkjenneren registreres på
 *      den nye raden (`approved_by_device_id`), og tilbakekalles den, tilbakekalles også enhetene den har godkjent (`DeviceService.revokeDeviceWithDependentsOn`). En ny eierbillett på en slik enhet bryter lenken.
 */

/**
 * D-131 (uavhengig arkitektkontroll av PR #79, funn 2): den betrodde
 * server-side INNRULLERINGS-autoriteten - den ENESTE nettverksnære veien til å
 * skrive nytt nøkkelmateriale for en enhet.
 *
 * PROBLEMET SOM LUKKES: `/devices/register` autoriserte seg selv med
 * `resolveIdentity(body.identity)`. Den funksjonen VERIFISERER EKSISTENS
 * (finnes personen i tenanten? finnes enheten? finnes space-en?), den
 * AUTENTISERER ingenting. Kombinert med `ON CONFLICT (device_id) DO UPDATE SET
 * public_key_pem = ...` betydde det at en nettverksklient som bare kjente
 * gyldige, ikke-hemmelige ID-er kunne skrive sin EGEN offentlige nøkkel inn på
 * en fremmed enhet - og deretter bestå hele challenge-/session-flyten med sin
 * egen private nøkkel. Nøkkelbeviset var sirkulært: enheten «beviste» en
 * nøkkel angriperen nettopp hadde satt. Hele PR-ens proof-of-possession-
 * sikkerhet hvilte derfor på et hull.
 *
 * REGELEN NÅ: innrullering og nøkkelrotasjon krever ETT av to eksplisitte
 * bevis - aldri ingen:
 *
 *   (a) `device_proof` - ferskt proof-of-possession fra en ALLEREDE innrullert
 *       enhet som tilhører SAMME person i SAMME tenant. Dekker KUN «legg til
 *       en ny enhet fra en jeg allerede har» (WP-SECFIX2 fiksrunde 1: en
 *       eksisterende rad, også enhetens egen, kan ikke få ny nøkkel uten
 *       eierens billett). Gjenbruker PRESIS `DeviceService.verifyChallenge()`
 *       - ingen ny kryptomekanisme.
 *
 *   (b) `enrollment_ticket` - en engangs, kortlevd billett fra en EKSPLISITT
 *       lokal eier-handling (`apps/api/src/enroll-ticket-main.ts`). Dette er
 *       den ENESTE veien inn for aller FØRSTE enhet, der det per definisjon
 *       ikke finnes noen tidligere nøkkel å bevise med.
 *
 * HVORFOR BILLETT OG IKKE EN BYPASS: en «tillat første enhet fra localhost»-
 * regel ville vært en hardkodet bypass i produksjonskoden, og den ville stått
 * der lenge etter at bootstrappen var ferdig. Billetten er i stedet en DB-rad:
 * engangs (atomisk test-and-set), utløpende, bundet til tenant/person (og
 * valgfritt én `device_id`), og fullt reviderbar. Den innfører INGEN ny ekstern
 * credential - CLI-en bruker de SAMME admin-DB-credentialene migrasjonene
 * allerede kjører med (`adminConfigFromEnv`, allerede i `.env.example`).
 *
 * EIERSKAP: `DeviceService.registerDeviceOn()` har i tillegg fått en
 * eierskapsgard, slik at en `device_id` som tilhører en annen person/tenant
 * ALDRI kan overtas - heller ikke med gyldig innrullerings-autoritet for en
 * annen prinsipal.
 */
export interface DeviceEnrollmentDeps {
  pool: pg.Pool;
  devices: DeviceService;
  grants: SessionGrantService;
  /** WP-S1: kun eksakt `enforce` nekter en lavtillits-enhet å re-nøkle en høytillits-enhet; alt annet er `observe` (standard). */
  channelBindingMode?: ChannelBindingMode;
  /**
   * WP-MC2 fiks-runde 1 (M1): kun eksakt `true` (`main.ts` spreder `mcMembership.identity`, som er `{}` med flagget AV) = personen må ha et BRUKBART medlemskap (`USABLE_MEMBERSHIP_SQL`: aktiv status, innenfor vinduet, i en organisasjon som
   * tar imot sesjoner) for å registrere eller rotere en enhet; ellers `unknown_membership` FØR noe skrives. Utelatt = ordrett main (kun medlemskapets eksistens).
   */
  membershipV2?: boolean | undefined;
  /**
   * WP-MC4a fiks-runde 1 (B-H1, flagget `JARVIS_MC_DEVICE_TRUST`): `observe`/`enforce`-gaten (SAMME verdi som `SessionGrantService` får; `main.ts` spreder `deviceTrust.grants`). En `device_proof`-innrulling er at en enhet VITNER for en annen (eller for seg selv) med en
   * signert utfordring: det er klasse D (samme styrke som en `signed` sesjon), og den AUTORISERENDE enhetens tillit vurderes derfor under SAMME radlås som nøkkelen. `enforce`: en `limited` (eller posture-svak) enhet kan ikke vitne (`authorizing_device_proof_invalid`,
   * transaksjonen rulles tilbake); `observe`: kun `device.trust_would_deny` (flate `enroll`), alt som før. Billett-innrulling (en eier-handling uten autoriserende enhet) vurderes aldri. UTELATT (flagget AV) = nøyaktig dagens kode (ingen ekstra lesing).
   */
  deviceTrust?: DeviceTrustGate | undefined;
}

export type DeviceEnrollmentResult =
  | { ok: true; device_id: string; rotated: boolean; revoked_grants: number }
  | { ok: false; reason: DeviceEnrollmentDenialReason };

/** Den autoriserende enheten som ble nektet på grunn av tillit (kun intern revisjon; klienten får `authorizing_device_proof_invalid`, som for et ugyldig bevis). */
interface EnrollmentTrustDenial {
  readonly device_id: string;
  readonly reason: DeviceTrustDenialReason;
}

/** Kastes for avslag som først kan avgjøres inne i transaksjonen - tvinger ROLLBACK. */
class EnrollmentDenial extends Error {
  constructor(
    readonly reason: DeviceEnrollmentDenialReason,
    readonly audit?: Record<string, unknown>,
    readonly trust?: EnrollmentTrustDenial,
    /** WP-SECFIX2: i `observe` ville regel R-B også ha nektet (den håndheves først i `enforce`); revideres som `device.enrollment_would_deny` sammen med avslaget. */
    readonly would_deny?: Record<string, unknown>
  ) {
    super(`enrollment_denied: ${reason}`);
    this.name = "EnrollmentDenial";
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Databasen holder KUN hashen (`device_enrollment_tickets.ticket_id`), aldri billetten. */
export function enrollmentTicketId(ticket: string): string {
  return sha256Hex(ticket);
}

export interface EnrollmentKindDecision {
  device_kind: DeviceKind;
  device_kind_source: DeviceKindSource;
}

/**
 * WP-S1: SERVERENS valg av enhetstype ved en innrulling (ren funksjon, én sannhet). Klientens påstått etikett er ikke et argument her: den KAN ikke påvirke utfallet.
 *  - billett med type: typen billetten bærer (`enrollment_ticket`), også for en eksisterende enhet (eieren endrer typen bevisst via billetten);
 *  - billett uten type (`legacy_unknown` = «ikke angitt») og `device_proof`: en eksisterende enhet beholder typen og kilden sin; en NY enhet blir `legacy_unknown`/`unclassified`.
 */
export function decideEnrollmentKind(input: {
  method: "enrollment_ticket" | "device_proof";
  ticket_kind: DeviceKind | null;
  target: { device_kind: DeviceKind; device_kind_source: DeviceKindSource } | null;
}): EnrollmentKindDecision {
  if (input.method === "enrollment_ticket" && input.ticket_kind !== null && input.ticket_kind !== "legacy_unknown") {
    return { device_kind: input.ticket_kind, device_kind_source: "enrollment_ticket" };
  }
  return input.target === null
    ? { device_kind: "legacy_unknown", device_kind_source: "unclassified" }
    : { device_kind: input.target.device_kind, device_kind_source: input.target.device_kind_source };
}

/** Hvilken del av regel R-B som avslo: den autoriserende enheten mangler step-up-kanal (a), eller dens type er ikke verifisert og målet har en step-up-kanal (b). */
export type EnrollmentVouchDenialRule = "authorizer_without_step_up_channel" | "authorizer_source_unverified";

export interface EnrollmentVouchInput {
  authorizing_device_id: string;
  authorizing_kind: DeviceKind;
  /** Hvem som bestemte den autoriserende enhetens type (`devices.device_kind_source`). */
  authorizing_source: DeviceKindSource;
  target_device_id: string;
  /** `null` = målet finnes ikke (en NY enhet). */
  target_kind: DeviceKind | null;
}

/**
 * WP-S1 regel R-B (utvidet i fiks-runde 1, A-L2): kan den autoriserende enheten vitne for en `device_proof`-innrulling av enheten `target`? `null` = tillatt, ellers hvilken del av regelen som avslo.
 *  - R-B har ingen innvending mot at en enhet vitner for seg selv (regel E1 i `enroll()` avslår likevel enhver eksisterende rad uten billett), eller mot en ny enhet (`target_kind === null`): hvem som kan opprette en ny enhet avgjøres av WP-SECFIX20-regelen i `enroll()`.
 *  - (a) En enhet UTEN step-up-kanal kan ikke re-nøkle NOEN eksisterende annen enhet (heller ikke en nøkkelløs seed-rad eller en annen lavtillits-enhet).
 *  - (b) For et mål MED step-up-kanal kreves i tillegg en verifisert kilde hos den autoriserende (`deviceKindSourceIsVerified`; ukjent kilde = uverifisert, fail-closed).
 */
export function enrollmentVouchDenialRule(input: EnrollmentVouchInput): EnrollmentVouchDenialRule | null {
  if (input.authorizing_device_id === input.target_device_id) return null;
  if (input.target_kind === null) return null;
  if (!deviceKindHoldsStepUpChannel(input.authorizing_kind)) return "authorizer_without_step_up_channel";
  if (deviceKindHoldsStepUpChannel(input.target_kind) && !deviceKindSourceIsVerified(input.authorizing_source)) return "authorizer_source_unverified";
  return null;
}

export function authorizingKindMayVouch(input: EnrollmentVouchInput): boolean {
  return enrollmentVouchDenialRule(input) === null;
}

export class DeviceEnrollmentService {
  constructor(private readonly deps: DeviceEnrollmentDeps) {}

  /**
   * `raw` er UBETRODD input fra en HTTP-kropp og typet `unknown` med vilje.
   * `DeviceEnrollmentRequestSchema` er `.strict()`, så et forsøk på å smugle
   * inn `identity`, `auth_strength` eller et ferdig grant gir en parse-feil,
   * ikke stille aksept.
   *
   * Et avslag er et normalt, revidert utfall - metoden kaster aldri på avslag.
   */
  async enroll(raw: unknown, nowMs: number = Date.now()): Promise<DeviceEnrollmentResult> {
    const parsed = DeviceEnrollmentRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, reason: "malformed_request" };
    }
    const request = parsed.data;

    // Valider nøkkelmaterialet FØR noe annet: en ugyldig PEM skal aldri komme
    // så langt som til å konsumere en billett eller en nonce.
    // WP-SECFIX2 (fiksrunde 1, F3): STRENG validering (nøyaktig én offentlig Ed25519-blokk; ingen privat nøkkel, flere blokker, tekst rundt, NUL/kontrolltegn eller uvanlig lengde) og KANONISK tekst. Avtrykkene i revisjonen regnes av den
    // kanoniske teksten, og `registerDeviceOn` lagrer den, så samme nøkkel gir samme avtrykk uansett skrivemåte. Avvist her = `invalid_public_key` (400), aldri en 500.
    let canonicalPem: string;
    try {
      canonicalPem = canonicalDeviceKeyPem(request.device.public_key_pem);
    } catch (err) {
      // JARVIS-051: kun Ed25519 kan verifisere noe som helst - en RSA-enhet skal avvises HER,
      // ikke først som en forvirrende «ugyldig signatur» ved bruk.
      return { ok: false, reason: err instanceof UnsupportedDeviceKeyError ? "unsupported_key_type" : "invalid_public_key" };
    }

    // (a) Enhetsbeviset kjøres FØR transaksjonen, av samme grunn som i
    //     `ChannelSessionAuthority`: nonce-konsumering er tilsiktet og skal
    //     IKKE rulles tilbake ved avslag (en engangs-nonce som «kommer
    //     tilbake» ville vært et replay-hull). `verifyChallenge(..., personId)`
    //     binder beviset til den påståtte personen OG tenanten, og returnerer
    //     `null` for en autoriserende enhet uten registrert nøkkel (tilbakekalt).
    //     D-131b: fingerprinten den FAKTISK beviste besittelse over bæres
    //     videre inn i transaksjonen under, for TOCTOU-lukkingen der.
    let provenAuthorizingFingerprint: string | null = null;
    if (request.enrollment.kind === "device_proof") {
      // WP-SECFIX2 (F1-5): beviset er bundet til formålet `enroll` OG til nøkkelen som innrulleres (SHA-256 av SPKI DER, regnet ut av tjeneren fra forespørselens egen `public_key_pem`, validert Ed25519 over). Signaturen dekker dermed nettopp denne
      // nøkkelen: et bevis kan aldri innrullere en annen nøkkel enn den enheten selv signerte for, og et bevis utstedt for en nettøkt eller en taleøkt gir `authorizing_device_proof_invalid`.
      // Fiksrunde 2 (delta-review 1, M1): avtrykket regnes av den KANONISKE teksten (`canonicalPem`, allerede validert over), aldri av den rå teksten: noen skrivemåter godtas av den strenge validatoren men avvises av OpenSSL (`createPublicKey`),
      // og det ga en ikke-autentisert 500. Samme nøkkel gir samme SPKI DER og dermed samme avtrykk uansett skrivemåte.
      const proven = await this.deps.devices.verifyChallenge(
        request.tenant_id,
        request.enrollment.authorizing_device_id,
        request.enrollment.challenge,
        request.enrollment.signature,
        { purpose: "enroll", enrolled_key_sha256: deviceKeyDigestFromPem(canonicalPem) },
        request.person_id
      );
      if (!proven) {
        await this.auditDenial(request, "authorizing_device_proof_invalid");
        return { ok: false, reason: "authorizing_device_proof_invalid" };
      }
      provenAuthorizingFingerprint = proven;
    }

    try {
      return await withTenantTransaction(this.deps.pool, request.tenant_id, async (client) => {
        const membership = await client.query(
          this.deps.membershipV2 === true
            ? `SELECT 1 FROM person_tenants pt WHERE pt.person_id = $1 AND pt.tenant_id = $2 AND ${USABLE_MEMBERSHIP_SQL}`
            : "SELECT 1 FROM person_tenants WHERE person_id = $1 AND tenant_id = $2",
          [request.person_id, request.tenant_id]
        );
        if (!membership.rowCount) {
          throw new EnrollmentDenial("unknown_membership");
        }

        // D-131b TOCTOU-lukking: lås OG les den AUTORISERENDE enhetens nøkkel
        // PÅ NYTT, inne i DENNE transaksjonen, og krev et EKSAKT treff mot
        // fingerprinten `verifyChallenge()` faktisk beviste - FØR billett-
        // konsumering, enhetsskriving eller grant-tilbakekalling. En rotasjon
        // i vinduet siden beviset gir her samme avslag som om beviset aldri
        // hadde holdt.
        let authorizingKind: DeviceKind | null = null;
        let authorizingSource: DeviceKindSource | null = null;
        if (request.enrollment.kind === "device_proof") {
          // WP-G2c (D-483, JARVIS-113 j): FELLES LÅSREKKEFØLGE. Innrulleringen rører to enhetsrader (den autoriserende og den som skrives/roteres): lås BEGGE i stigende `device_id` FØR noe annet, med samme sortering som
          // fjerningen fra en familiesirkel bruker (`FamilyService.endMembership`), så de aldri kan vente på hverandres rader (40P01). `lockDeviceKeyOn` under låser den autoriserende raden på nytt (allerede holdt) og leser nøkkelen.
          await this.deps.devices.lockDeviceRowsOn(client, { tenant_id: request.tenant_id, person_id: request.person_id }, [request.enrollment.authorizing_device_id, request.device.device_id]);
          const lockedKey = await this.deps.devices.lockDeviceKeyOn(client, {
            tenant_id: request.tenant_id,
            person_id: request.person_id,
            device_id: request.enrollment.authorizing_device_id
          });
          if (!lockedKey || lockedKey.fingerprint !== provenAuthorizingFingerprint) {
            throw new EnrollmentDenial("authorizing_device_proof_invalid");
          }
          // WP-S1: den autoriserende enhetens type OG kilde leses under SAMME lås som nøkkelen (ingen TOCTOU mot en samtidig typeendring).
          authorizingKind = lockedKey.device_kind;
          authorizingSource = lockedKey.device_kind_source;
          // WP-MC4a fiks-runde 1 (B-H1): å VITNE for en enhet er klasse D: den autoriserende enhetens tillit vurderes under SAMME radlås (ingen TOCTOU mot en samtidig nedgradering). Uten gate (flagget AV) skjer ingenting her.
          const trustGate = this.deps.deviceTrust;
          if (trustGate !== undefined) {
            const authorizingId = request.enrollment.authorizing_device_id;
            const facts = await trustGate.readFactsOn(client, { tenant_id: request.tenant_id, device_id: authorizingId });
            const check = trustCheck(trustGate, facts, "signed", nowMs, "enroll");
            if (!check.allowed) {
              // `enforce`: samme avslag som et ugyldig bevis (klienten lærer aldri hvorfor); den interne årsaken står i revisjonen. `observe`: kun en observasjonsrad (best effort), alt annet som før.
              if (trustGate.mode === "enforce") throw new EnrollmentDenial("authorizing_device_proof_invalid", check.payload, { device_id: authorizingId, reason: check.reason });
              await writeTrustObservation(
                client,
                { tenant_id: request.tenant_id, person_id: request.person_id, device_id: authorizingId },
                { type: DEVICE_TRUST_AUDIT_TYPES.would_deny, decision: "ALLOW", reason: check.reason, payload: check.payload }
              );
            }
          }
        }

        // (b) Billetten konsumeres ATOMISK (test-and-set i én UPDATE), aldri
        //     med en les-så-skriv-sekvens to samtidige forespørsler kunne
        //     passere samtidig. WP-S1: billetten BÆRER enhetstypen (`RETURNING device_kind`).
        let ticketKind: DeviceKind | null = null;
        if (request.enrollment.kind === "enrollment_ticket") {
          const consumed = await client.query(
            `UPDATE device_enrollment_tickets
                SET consumed_at = to_timestamp($5 / 1000.0), consumed_device_id = $4
              WHERE ticket_id = $1
                AND tenant_id = $2
                AND person_id = $3
                AND consumed_at IS NULL
                AND expires_at > to_timestamp($5 / 1000.0)
                AND (device_id IS NULL OR device_id = $4)
              RETURNING ticket_id, device_kind`,
            [
              enrollmentTicketId(request.enrollment.ticket),
              request.tenant_id,
              request.person_id,
              request.device.device_id,
              nowMs
            ]
          );
          if (!consumed.rowCount) {
            throw new EnrollmentDenial("enrollment_ticket_invalid");
          }
          // Fail-closed: en type som ikke er i den lukkede listen (kan ikke stå i databasen) regnes som «ikke angitt» (`legacy_unknown`), aldri som en tilfeldig type.
          const parsedKind = DeviceKindSchema.safeParse((consumed.rows[0] as { device_kind: unknown }).device_kind);
          ticketKind = parsedKind.success ? parsedKind.data : "legacy_unknown";
        }

        // JARVIS-050: en tilbakekalt enhet kan ALDRI rulles inn igjen - heller ikke med samme nøkkel
        // under en ny device_id. Sjekkes FØR billett-konsumering skriver noe varig (hele
        // transaksjonen rulles likevel tilbake ved avslag).
        if (await this.deps.devices.isDeviceRevokedOn(client, request.tenant_id, request.device.device_id)) {
          throw new EnrollmentDenial("device_revoked");
        }
        if (await this.deps.devices.isKeyRevokedOn(client, request.tenant_id, request.device.public_key_pem)) {
          throw new EnrollmentDenial("key_revoked");
        }

        // Rotasjon vs. førstegangs-innrullering skilles KUN for revisjon og for
        // svaret - begge krever nøyaktig samme autoritet.
        // WP-S1: målraden LÅSES (`FOR UPDATE`) og leses med type og kilde FØR typen bestemmes, så en samtidig innrulling av samme enhet ikke kan gjøre vurderingen foreldet. I billettstien tas låsen ETTER billett-
        // konsumeringen (samme rekkefølge som `FamilyService.endMembership`: billett før enhetsrad); i `device_proof`-stien er raden allerede låst over. En enhet som ble tilbakekalt i vinduet siden sjekken over avslås her.
        const target = await this.deps.devices.lockEnrollmentTargetOn(client, {
          tenant_id: request.tenant_id, person_id: request.person_id, device_id: request.device.device_id
        });
        if (target?.revoked) {
          throw new EnrollmentDenial("device_revoked");
        }
        const rotated = Boolean(target?.has_key);

        // WP-S1: SERVEREN bestemmer typen. Klientens påståtte etikett (`device.kind`) påvirker ALDRI utfallet; den revideres kun.
        const decided = decideEnrollmentKind({ method: request.enrollment.kind, ticket_kind: ticketKind, target });
        const previousKind = target?.device_kind ?? null;
        const kindChanged = target !== null && target.device_kind !== decided.device_kind;
        const sourceChanged = target !== null && target.device_kind_source !== decided.device_kind_source;
        const claimed = request.device.kind;
        const bindingMode: ChannelBindingMode = this.deps.channelBindingMode === "enforce" ? "enforce" : "observe";

        // WP-S1 regel R-B (se filhodet, utvidet i fiks-runde 1, A-L2): en enhet uten step-up-kanal kan kun re-nøkle seg selv eller opprette nye enheter, og å vitne for et step-up-mål krever en verifisert kilde.
        // Regelen alene tillater re-nøkling av seg selv; men etter WP-SECFIX2 (E1, rett under) avslås ethvert bevis mot en EKSISTERENDE rad uansett (`enrollment_ticket_required`), så via et bevis kan bare en NY enhet lykkes.
        // Hvem som kan opprette en NY enhet (den blir `legacy_unknown`) avgjøres av WP-SECFIX20-regelen lenger ned.
        let wouldDeny: Record<string, unknown> | null = null;
        const vouchRule = request.enrollment.kind === "device_proof" && authorizingKind !== null && authorizingSource !== null
          ? enrollmentVouchDenialRule({
            authorizing_device_id: request.enrollment.authorizing_device_id, authorizing_kind: authorizingKind, authorizing_source: authorizingSource,
            target_device_id: request.device.device_id, target_kind: target?.device_kind ?? null
          })
          : null;
        if (vouchRule !== null) {
          const fact = {
            mode: bindingMode, rule: vouchRule,
            authorizing_device_kind: displayKindLabel(authorizingKind), authorizing_device_kind_source: displayKindLabel(authorizingSource),
            target_device_kind: displayKindLabel(target?.device_kind ?? null), target_device_kind_source: displayKindLabel(target?.device_kind_source ?? null)
          };
          if (bindingMode === "enforce") throw new EnrollmentDenial("authorizing_device_kind_not_allowed", fact);
          wouldDeny = fact;
        }

        // WP-SECFIX2 (F10-1, E1), I ALLE MODUSER: ett enhetsbevis kan KUN opprette en NY enhet. Å bytte nøkkel på en EKSISTERENDE rad (en annen enhets, enhetens egen, eller en nøkkelløs seed-rad som `dev-web`) krever eierens billett:
        // en enhet kan ikke bytte nøkkel uten eierens billett, og tillit (grants, step-up) følger aldri med en ny nøkkel uten eierens handling. En billett bundet til én rad (`--device`) gjelder bare den raden; en billett uten `--device`
        // gjelder personen (eierens bærer-token) og kan brukes mot enhver rad hos personen. R-B håndheves bare i `enforce`, så regelen her gjelder også i `observe` (standard). Avslaget kommer FØR typen vurderes og FØR noe skrives;
        // raden og alle grants står urørt (transaksjonen rulles tilbake).
        if (request.enrollment.kind === "device_proof" && target !== null) {
          throw new EnrollmentDenial("enrollment_ticket_required", {
            rule: "device_proof_existing_row",
            mode: bindingMode,
            authorizing_device_id: request.enrollment.authorizing_device_id,
            authorizing_device_kind: displayKindLabel(authorizingKind),
            target_device_kind: displayKindLabel(target.device_kind),
            target_had_key: target.has_key,
            previous_key_fingerprint: target.key_fingerprint,
            attempted_key_fingerprint: fingerprintPem(canonicalPem)
          }, undefined, wouldDeny ?? undefined);
        }

        // WP-SECFIX20, I ALLE MODUSER: et bevis kan bare opprette en NY enhet når den godkjennende enhetens type har step-up-kanal OG typekilden er verifisert. En enhet som ikke selv kan godkjenne på eierens vegne, kan ikke
        // legge til nye enheter. Avslaget kommer FØR noe skrives. (Regelen leses fra raden som er låst over, aldri fra forespørselen.)
        const vouching = request.enrollment.kind === "device_proof" ? request.enrollment : null;
        if (vouching !== null && !(deviceKindHoldsStepUpChannel(authorizingKind) && deviceKindSourceIsVerified(authorizingSource))) {
          throw new EnrollmentDenial("authorizing_device_kind_not_allowed", {
            rule: deviceKindHoldsStepUpChannel(authorizingKind) ? "authorizer_source_unverified" : "authorizer_without_step_up_channel",
            mode: bindingMode,
            authorizing_device_id: vouching.authorizing_device_id,
            authorizing_device_kind: displayKindLabel(authorizingKind),
            authorizing_device_kind_source: displayKindLabel(authorizingSource)
          });
        }

        // A-M1 (fiks-runde 1): den påståtte etiketten (ubetrodd tekst) sammenlignes FØRST ETTER regel R-B, så et avslått forsøk aldri koster arbeid over den. Selve avbildningen er lineær og etiketten er begrenset til 256
        // tegn i kontrakten, men rekkefølgen er en bevisst andre forsvarslinje: radlåsene er holdt hele tiden her, og et avslag skal slippe dem så fort som mulig.
        const claimedMatches = claimed === undefined ? null : deviceKindFromLegacyLabel(claimed).device_kind === decided.device_kind;

        let written: boolean;
        try {
          // `kind` (den eldre etiketten) er serverens beslutning for en billettinnrulling; en `device_proof`-innrulling av en eksisterende enhet lar etiketten stå uendret (ingenting om enheten er avgjort på nytt). Regel E1 over avslår allerede en
          // `device_proof` mot en eksisterende rad, så denne grenen nås ikke i dag; den står som forsvar i dybden mot at E1 en gang løsnes.
          const label = request.enrollment.kind === "device_proof" && target !== null ? target.label : decided.device_kind;
          written = await this.deps.devices.registerDeviceOn(client, request, {
            device_id: request.device.device_id, kind: label, public_key_pem: request.device.public_key_pem,
            device_kind: decided.device_kind, device_kind_source: decided.device_kind_source,
            // WP-SECFIX20: hvem som godkjente enheten (tilbakekall følger lenken). En billett gir `null`, som også bryter en eldre lenke.
            approved_by_device_id: vouching?.authorizing_device_id ?? null,
            // Enheten fantes ikke da reglene ble vurdert (ingen låst målrad): skrivingen er en ren innsetting. En rad som dukket opp i mellomtiden (samtidig innrulling av samme `device_id`) overskrives ALDRI med en
            // type/nøkkel reglene ikke er vurdert mot (samtidig kappløp kunne ellers omgått «device_proof endrer aldri typen» og «lavtillits-enhet kan ikke re-nøkle høytillits-enhet»); den taper med `device_owned_by_other_principal`.
            ...(target === null ? { insert_only: true } : {})
          });
        } catch (err) {
          if (err instanceof RevokedDeviceKeyError) throw new EnrollmentDenial("key_revoked");
          throw err;
        }
        if (!written) {
          throw new EnrollmentDenial("device_owned_by_other_principal");
        }

        // Nøkkelrotasjon dreper utestående grants for enheten. `verify()` ville
        // uansett avvist dem (fingerprint-sammenligning mot nøkkelen slik den
        // står NÅ) - dette gjør tilbakekallingen SYNLIG og reviderbar, i SAMME
        // transaksjon som rotasjonen.
        const revoked = await this.deps.grants.revokeForDeviceOn(
          client,
          request.tenant_id,
          request.device.device_id,
          nowMs
        );

        const subject = { tenant_id: request.tenant_id, person_id: request.person_id, device_id: request.device.device_id };
        await writeAudit(
          client,
          subject,
          {
            type: "device.enrolled",
            decision: "ALLOW",
            payload: {
              // Hvilken autoritet som ble brukt er selve poenget å kunne revidere.
              // ALDRI billetten/hashen selv, og aldri nøkkelmaterialet.
              enrollment_method: request.enrollment.kind,
              // WP-SECFIX2 (F10-4): hvem som gikk god (`null` = eierens billett, ingen autoriserende enhet), og avtrykkene (SHA-256 av PEM-teksten, aldri nøkkelmaterialet) av nøkkelen raden hadde (`null` = ny eller nøkkelløs rad) og nøkkelen den har nå.
              authorizing_device_id: request.enrollment.kind === "device_proof" ? request.enrollment.authorizing_device_id : null,
              previous_key_fingerprint: target?.key_fingerprint ?? null,
              new_key_fingerprint: fingerprintPem(canonicalPem),
              rotated,
              revoked_grants: revoked,
              // WP-S1: hva serveren bestemte (og hvem som bestemte det), hva som ble endret, og hva klienten PÅSTO (kun revisjon).
              device_kind: decided.device_kind,
              device_kind_source: decided.device_kind_source,
              previous_device_kind: previousKind,
              kind_changed: kindChanged,
              source_changed: sourceChanged,
              claimed_kind: claimed === undefined ? null : displayKindLabel(claimed),
              claimed_kind_matches: claimedMatches
            }
          }
        );
        return { ok: true, device_id: request.device.device_id, rotated, revoked_grants: revoked } as const;
      });
    } catch (err) {
      if (err instanceof EnrollmentDenial) {
        // Transaksjonen er rullet tilbake: ingen billett konsumert, ingen
        // nøkkel skrevet, ingen grant rørt. Avslaget revideres i sin EGEN
        // transaksjon nettopp fordi ingenting annet overlevde.
        await this.auditDenial(request, err.reason, err.audit, err.trust, err.would_deny);
        return { ok: false, reason: err.reason };
      }
      throw err;
    }
  }

  /**
   * Avslags-audit. Skrives «best effort»: tenanten kan være ukjent/ugyldig i
   * et avvist forsøk, og en feilende audit-skriving skal ikke gjøre et avslag
   * om til en 500 (som ville lekket at tenanten ikke finnes).
   */
  private async auditDenial(
    request: DeviceEnrollmentRequest, reason: DeviceEnrollmentDenialReason, payload?: Record<string, unknown>, trust?: EnrollmentTrustDenial, wouldDeny?: Record<string, unknown>
  ): Promise<void> {
    try {
      await withTenantTransaction(this.deps.pool, request.tenant_id, async (client) => {
        await writeAudit(
          client,
          { tenant_id: request.tenant_id, person_id: request.person_id, device_id: request.device.device_id },
          { type: "device.enrollment_denied", decision: "DENY", reason, ...(payload !== undefined ? { payload } : {}) }
        );
        // WP-SECFIX2: i `observe` ville regel R-B (WP-S1) også ha nektet dette forsøket i `enforce`; raden beholdes (eieren gjennomgår dem før `enforce`), nå skrevet sammen med avslaget (forsøket kan ikke lenger lykkes i `observe`).
        if (wouldDeny !== undefined) {
          await writeAudit(
            client,
            { tenant_id: request.tenant_id, person_id: request.person_id, device_id: request.device.device_id },
            { type: "device.enrollment_would_deny", decision: "ALLOW", reason: "authorizing_device_kind_not_allowed", payload: wouldDeny }
          );
        }
        // B-H1: en nektelse på grunn av den autoriserende enhetens TILLIT er også en `device.trust_denied` (MC-13a-kroken for en nedgradert/tilbakekalt enhet som prøver å bruke seg), på den autoriserende enheten.
        if (trust !== undefined && payload !== undefined) {
          await writeAudit(
            client,
            { tenant_id: request.tenant_id, person_id: request.person_id, device_id: trust.device_id },
            { type: DEVICE_TRUST_AUDIT_TYPES.denied, decision: "DENY", reason: trust.reason, payload }
          );
        }
      });
    } catch {
      // Bevisst stille: se doc-kommentaren over.
    }
  }
}

/**
 * Det som trengs for å skrive en billett: en pool (billetten er en egen transaksjon, som eier-CLI-en) ELLER en klient midt i kallerens transaksjon (fiks-runde 1: recovery-fullføringen skriver billetten og fullføringen ATOMISK, så en feil etter billetten aldri etterlater en
 * billett uten fullføring). `pg.Pool` og `pg.PoolClient` oppfyller begge.
 */
export interface EnrollmentTicketWriter {
  query(text: string, values: unknown[]): Promise<unknown>;
}

export interface CreatedEnrollmentTicket {
  /** Vises ÉN gang, på eierens egen terminal. Lagres aldri - databasen har kun SHA-256. */
  ticket: string;
  expires_at: Date;
  /** WP-S1: typen billetten bærer (`legacy_unknown` = ikke angitt: en eksisterende enhet beholder typen sin, en ny enhet får ingen step-up-evne). */
  device_kind: EnrollableDeviceKind | "legacy_unknown";
}

/**
 * Oppretter en engangs innrullerings-billett. Kalles KUN av den lokale
 * eier-CLI-en (`apps/api/src/enroll-ticket-main.ts`) med ADMIN-poolen - altså
 * bak en eksplisitt eier-handling på Tobias sin egen maskin, ikke fra noen
 * nettverksrute. Det er nettopp derfor den er en trygg bootstrap uten
 * hardkodet bypass: autoriteten er «du har admin-tilgang til databasen og
 * kjørte kommandoen», ikke «du klarte å nå en HTTP-port».
 */
export async function createEnrollmentTicket(
  adminPool: EnrollmentTicketWriter,
  input: {
    tenant_id: string; person_id: string; device_id?: string; ttl_minutes?: number;
    /**
     * WP-S1: enhetstypen billetten bærer (eierens valg, `--kind` i CLI-en). Valideres mot den lukkede listen UTEN `legacy_unknown` (kaster ved ugyldig verdi: en skrivefeil skal aldri gi en stille annen type). Utelatt =
     * «ikke angitt» (`legacy_unknown`): ingen step-up-evne for en ny enhet, uendret type for en eksisterende. CLI-en krever alltid en eksplisitt type.
     */
    device_kind?: EnrollableDeviceKind;
  },
  nowMs: number = Date.now()
): Promise<CreatedEnrollmentTicket> {
  // N-H1 (MC-4a fiks-runde 2): en billett innsnevret til en enhets-id som innrullingen avviser (tom, NUL eller over 512 tegn) kunne aldri brukes; avvis den FØR noe skrives (eierens `--device`).
  if (input.device_id !== undefined && !isNewDeviceId(input.device_id)) throw new InvalidDeviceIdError();
  const kind = input.device_kind === undefined ? "legacy_unknown" : EnrollableDeviceKindSchema.parse(input.device_kind);
  const ticket = `enr_${randomBytes(32).toString("base64url")}`;
  const ttlMinutes = input.ttl_minutes ?? 15;
  const expiresAtMs = nowMs + ttlMinutes * 60 * 1000;
  await adminPool.query(
    `INSERT INTO device_enrollment_tickets (ticket_id, tenant_id, person_id, device_id, created_at, expires_at, device_kind)
     VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0), $7)`,
    [enrollmentTicketId(ticket), input.tenant_id, input.person_id, input.device_id ?? null, nowMs, expiresAtMs, kind]
  );
  return { ticket, expires_at: new Date(expiresAtMs), device_kind: kind };
}
