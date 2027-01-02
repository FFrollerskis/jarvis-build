import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC4a K6: STRUKTURVAKT for «logg ut alle enheter». Revoke-all må dekke ALT som er bundet til en enhet. Denne vakten går gjennom det ferdig migrerte skjemaet og krever at HVER tabell med en enhetsbundet kolonne er klassifisert:
 * enten dekket av revoke-all (med kategori), eller bevisst IKKE en autoritet (historikk, revisjon, kontinuitet, nonce-ledger). En NY tabell med en `device`-kolonne feller testen til noen har tatt stilling (ellers ville en ny enhetsbundet
 * autoritet bli stående igjen etter en tilbakekalling). I tillegg: skjemaet har INGEN push-/APNs-/enhetstoken-kolonner (kartlagt: det finnes ingen enhetsbundne token å tilbakekalle utover nøkkelen, grants, bekreftelser og billetter).
 */
let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-oc4a-struct-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await stop?.();
}, 120_000);

/** Dekket: revoke-all endrer tabellen (kategori i `OwnerControlsService.revokeAllDevices`). */
const COVERED: Readonly<Record<string, string>> = {
  devices: "nøkler (revoked_at, nøkkelen fjernes, avtrykket lagres) + trust_state = revoked (databasevakten); WP-SECFIX20: enheter som er rullet inn med bevis fra en tilbakekalt enhet (`approved_by_device_id`) tilbakekalles i samme transaksjon av DEN SAMME primitiven",
  session_grants: "grants (per enhet + sveip over personen/tenanten)",
  action_confirmations: "ventende/godkjente, ubrukte bekreftelser -> expired (enheten som opphav eller godkjenner)",
  device_enrollment_tickets: "ubrukte billetter -> brukt (billetten kan være innsnevret til en enhet)"
};

/** Bevisst IKKE en autoritet som må tilbakekalles: hver med begrunnelsen. */
const NOT_AUTHORITY: Readonly<Record<string, string>> = {
  audit_events: "revisjonsspor (append-only; enhetsraden peker kun på hvem som handlet)",
  device_trust_events: "historikk over tillitsendringer (append-only)",
  device_posture_evidence: "evidens om enheten (følger enheten; en tilbakekalt enhet kan ikke endre eller bruke den)",
  sessions: "samtalekontinuitet (last_device_id), ikke autoritet: grants er beviset (en revoke_device rører den heller ikke)",
  revoked_device_keys: "selve tilbakekallingsledgeren (avtrykkene som aldri kan rulles inn igjen)",
  approvals: "nonce-ledger for FORBRUKTE signerte godkjenninger (replay-vern); en ikke-forbrukt godkjenning er strukturelt død fordi godkjennerens nøkkel er borte (`approverFor`)",
  erasure_requests: "historikk: hvilken enhet som ba om sletting (actor_device_id); ikke en autoritet",
  infra_executions: "append-only journal over kritiske infra-utførelser (aktør-enhet); ikke en autoritet",
  vision_capture_requests: "ventende opptaksforespørsel (engangs, høyst 15 minutter): opplastingen må være signert med enhetens nøkkel og verifiseres mot enhetsregisteret (`approverFor`); en tilbakekalt enhet har ingen godkjenner, så forespørselen er strukturelt død og utløper av seg selv",
  recovery_approvals: "append-only bevis for en signert godkjenning (WP-MC4b, migrasjon 167): `approving_device_id` peker kun på enheten som signerte; evidens, ikke en autoritet revoke-all må endre (runtime har kun SELECT). Tilbakekalling etter godkjenningen håndheves ved FULLFØRING: `RecoveryAdminService.complete` (`approver_device_revoked`) og `SuccessionService.complete` (en tilbakekalt enhets godkjenning teller ikke i kvorumet: `quorum_lost`)",
  expert_version_transitions: "append-only, hash-kjedet overgangslogg for ekspertregisteret (WP-EX0b, migrasjon 190): `approver_device_id` er kun en ugjennomsiktig kopi av enheten som signerte den FORBRUKTE v2-godkjenningen for en `published`-overgang (proveniens); evidens, ikke en autoritet revoke-all må endre (runtime har SELECT/INSERT/DELETE; UPDATE nektes av trigger, og DELETE er kun lov i en slettetransaksjon). Enheten trengs bare i øyeblikket publiseringen skjer; en tilbakekalling etterpå gjør ikke en publisert pakke ugyldig, og en publisert pakke trekkes bare tilbake av en egen `recalled`-overgang (recall-kontrollene hører til EX8, `DEFERRED`)",
  security_events: "append-only sikkerhetshendelser (MC-13a, migrasjon 164): `device_ref` er en ugjennomsiktig referanse til enheten som utløste hendelsen; evidens, ikke en autoritet som revoke-all må endre (tabellen kan heller ikke oppdateres av runtime-rollen)",
  empire_sessions: "engangsposten for et EmpireGrant (WP-MCE2, migrasjon 192): et kortlevd navigasjonsbevis (høyst 5 minutter), ikke en autoritet. Navigasjonen krever et levende sesjonsgrant og en betrodd enhet med samme nøkkelavtrykk som posten bærer, så en tilbakekalt enhet (og revoke-all, som tilbakekaller sesjonsgrantene) gjør posten død i samme øyeblikk; den slettes sammen med sesjonsgrantet"
};

describe("strukturvakt: alt enhetsbundet er dekket eller bevisst ikke en autoritet", () => {
  it("hver tabell med en enhetsbundet kolonne er klassifisert (en ny tabell feller testen), og klassifiseringen har ingen foreldede rader", async () => {
    const result = await admin.query(
      `SELECT c.table_name, array_agg(c.column_name ORDER BY c.column_name) AS columns
         FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name ILIKE '%device%'
        GROUP BY c.table_name ORDER BY c.table_name`
    );
    const found = result.rows.map((r) => r.table_name as string);
    const classified = [...Object.keys(COVERED), ...Object.keys(NOT_AUTHORITY)].sort();
    expect(found, "en tabell med en device-kolonne mangler klassifisering (eller en klassifisert tabell er borte): ta stilling i revoke-all").toEqual(classified);
    for (const table of Object.keys(COVERED)) expect(Object.keys(NOT_AUTHORITY), table).not.toContain(table);
  });

  it("dekningen er ekte: hver `COVERED`-tabell har en kolonne revoke-all faktisk skriver til (revoked_at / status / consumed_at), og tillatelsene tillater det", async () => {
    const writes: Array<[string, string]> = [["devices", "revoked_at"], ["session_grants", "revoked_at"], ["action_confirmations", "status"], ["device_enrollment_tickets", "consumed_at"]];
    // `COVERED` og skrivekolonnene følger hverandre: en tabell kan ikke flyttes til `COVERED` uten at revoke-all faktisk skriver en kolonne i den (og at runtime-rollen har lov til det)
    expect(writes.map(([table]) => table).sort(), "COVERED må være nøyaktig tabellene revoke-all skriver til").toEqual(Object.keys(COVERED).sort());
    for (const [table, column] of writes) {
      const exists = await admin.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [table, column]);
      expect(exists.rowCount, `${table}.${column}`).toBe(1);
      const privilege = await admin.query("SELECT has_table_privilege('jarvis_app', $1, 'UPDATE') AS ok", [table]);
      expect(privilege.rows[0].ok, `${table}: UPDATE for runtime-rollen`).toBe(true);
    }
  });

  it("skjemaet har INGEN push-/APNs-/FCM-/enhetstoken-kolonner (kartleggingen: ingen enhetsbundne token å tilbakekalle), og ingen kolonne med navn som minner om det", async () => {
    const result = await admin.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (column_name ~* '(push|apns|fcm|gcm|webpush)' OR column_name ~* 'device.*(token|secret|credential|password)' OR column_name ~* '(token|secret|credential).*device'
               OR table_name ~* '(push|apns|fcm|webpush)')
        ORDER BY 1, 2`
    );
    expect(result.rows, "en ny enhetsbundet hemmelighet må tilbakekalles av revoke-all (utvid kategoriene og denne vakten)").toEqual([]);
  });
});
